import { createWorkerRpcClient } from '../runtime/worker-rpc.js';
import { createLatestWorkerJobScheduler, createWorkerCancellationError } from '../runtime/worker-job-scheduler.js';
import { isBuiltinPlaceId, normalizePlace, PLACE_LIMITS } from '../document/place-contract.js';
import { resourceKey, resourceUpdate, retainViewportItems } from '../runtime/resource-dependency-policy.js';
import { placeLabelRowsAtMonth } from './place-name-policy.js';
import { indexPlaceUrbanLifetimes, placeUrbanLabelActiveAtMonth } from './place-lifetime-policy.js';
import { createExternalRuntimeDataFetch } from './external-runtime-data.js';
import { readPlaceResponse } from './place-worker-store.js';
const EMPTY = Object.freeze({ revision: 0, signature: 'empty', records: Object.freeze([]) });

/** Canonical owner of the builtin label snapshot and Worker lifecycle. */
export function createPlaceRuntime({ manifestUrl = new URL('../../data/places/manifest.json', import.meta.url).href, createWorker = null, rpc = null, onSnapshot = () => {}, onError = () => {}, onSettled = () => {}, getProtectedIds = () => [], getPresentation = () => null, admitReferences, urbanLifetimes = null, loadUrbanLifetimes = null, urbanLifetimesUrl = new URL('../../data/places/urban-lifetimes-v1.json', import.meta.url).href } = {}) {
  if (typeof manifestUrl !== 'string' || !manifestUrl) throw new TypeError('Place manifest URL must be a nonempty string');
  if (typeof admitReferences!=='function')throw new TypeError('Place publication requires its accepted identity admission boundary.');
  let snapshot = EMPTY, revision = 0, projectEpoch = 0, moving = false, closed = false, desired = null, desiredKey = null, snapshotDependencies = null, referenceSequence = 0;
  let admittedReferenceKey = null, snapshotMonth = null;
  let viewportTask = null, viewportContext = null, displaySearchGeneration = 0;
  let lifetimeIndex = urbanLifetimes?indexPlaceUrbanLifetimes(urbanLifetimes):null;
  let lifetimeTask = null;
  const lifetimeUrl = urbanLifetimesUrl;
  async function ensureUrbanLifetimes() {
    if (lifetimeIndex)return lifetimeIndex;
    // Synthetic RPCs run without a mounted external library; tests injecting
    // urbanLifetimes/loadUrbanLifetimes still exercise the exact product rules.
    if (rpc&&!loadUrbanLifetimes)return null;
    if (!lifetimeTask)lifetimeTask = (async() => {
      const value = loadUrbanLifetimes?await loadUrbanLifetimes():await(async() => {
        const response = await createExternalRuntimeDataFetch({meta:globalThis.PANDOLAB_BUILD_META})(lifetimeUrl);
        if (!response.ok)throw new Error('Place-lifetime library HTTP '+response.status);
        const bytes = await readPlaceResponse(response, PLACE_LIMITS.lifetimeBytes);
        return JSON.parse(new TextDecoder().decode(bytes));
      })();
      lifetimeIndex = indexPlaceUrbanLifetimes(value);
      return lifetimeIndex;
    })().catch (error => {lifetimeTask = null; throw error;});
    return lifetimeTask;
  }
  const retained = new Map(), bySnapshotId = new Map();
  const activity = new WeakMap();
  let acceptedWindow = null;
  let publication = Promise.resolve();
  // A Worker can finish the next request while the previous C++ admission is
  // pending. Commit its identity catalog and resource snapshot as one ordered
  // publication, so a later search cannot overwrite a newly retained result.
  function publishAccepted(action) {
    const operation = publication.then(action);
    publication = operation.catch (() => {});
    return operation;
  }
  // Worker startup includes module loading, Core instantiation and the pinned
  // manifest. Share that work across view changes and time actual queries separately.
  let workerReady = null;
  const createClient = () => createWorkerRpcClient({createWorker, defaultTimeoutMs:15_000,
    onCrash:() => {workerReady = null;}});
  let client = rpc||createClient();
  function prepareWorker() {
    if (rpc)return null;
    if (!workerReady) {
      const startingClient = client;
      workerReady = startingClient.request('place.prepare', {manifestUrl, lifetimeIndex}, {timeoutMs:60_000}).catch (error => {
        if (!closed&&client===startingClient) {
          workerReady = null;
          // A module-load failure can be cached by this Worker for its lifetime.
          startingClient.stop();
          client = createClient();
        }
        throw error;
      });
    }
    return workerReady;
  }
  const scheduler = createLatestWorkerJobScheduler({
    async execute(entry) {
      const signal = entry.metadata.controller.signal;
      signal.throwIfAborted();
      await prepareWorker();
      signal.throwIfAborted();
      const response = await client.request(entry.jobKey==='viewport'?'place.viewport':'place.search',
        {...entry.payload, manifestUrl}, {signal});
      return response.result;
    },
    cancelRunning: entry => entry.metadata.controller.abort(),
    isCurrent: entry => !closed && (entry.jobKey !== 'viewport' || entry.targetRevision === revision),
  });
  function rememberInto(cache, record) {
    if (!record || !isBuiltinPlaceId(record.id)) return;
    cache.delete(record.id); cache.set(record.id, record);
    if(cache.size<=PLACE_LIMITS.retainedRecords)return;
    const protectedIds = new Set(getProtectedIds());
    while (cache.size > PLACE_LIMITS.retainedRecords) {
      const oldest = [...cache.keys()].find(id => !protectedIds.has(id));
      // Selection can be arbitrarily large; the primary is first in protectedIds.
      cache.delete(oldest || [...cache.keys()].find(id => id !== protectedIds.values().next().value));
    }
  }
  const remember = record => rememberInto(retained, record);
  // External place names are resolved at the accepted project cursor.
  // Without certified ancient place evidence the source remains in the
  // library, but is not published as a selectable active project reference.
  const sourceActive = (record, presentation = getPresentation()) => {
    if (!record)return false;
    const month = presentation?.month;
    if(!month)return true;
    const known=activity.get(record);
    if(known?.month===month&&known.index===lifetimeIndex)return known.active;
    const active=placeUrbanLabelActiveAtMonth(record, month, lifetimeIndex)
      &&placeLabelRowsAtMonth(record, month, {ko:true, en:true, native:true}).length>0;
    if(Object.isFrozen(record))activity.set(record,{month,index:lifetimeIndex,active});
    return active;
  };
  function references(records = snapshot.records, cache = retained, presentation = getPresentation()) {
    return [...new Map([...cache.values(), ...records].filter(record => sourceActive(record, presentation)).map(record => [record.id,
      Object.freeze({domain:'placeBuiltin', type:record.kind, id:record.id})])).values()];
  }
  function covers(view, requested, range=view) {
    return view?.area===requested.area&&(view.threshold===requested.threshold||
      requested.threshold>=range.lower&&requested.threshold<range.upper);
  }
  function viewportCurrent(current, view, viewKey, result) {
    if (closed||current!==revision||!desiredKey||!covers(viewKey,desiredKey,result))return false;
    const presentation = getPresentation();
    return !view.presentation||!presentation||resourceKey(view.presentation)===resourceKey(presentation);
  }
  function prepare(view) {
    if (closed)return Promise.resolve(false);
    const context = resourceKey([view?.mapDate??null, view?.presentation??null]);
    const {threshold,...window}=view;
    const area=resourceKey(window);
    const viewKey = desiredKey?.area===area&&desiredKey.threshold===threshold?desiredKey:{area,threshold};
    if (viewportTask&&viewportContext!==context)cancelViewport();
    desired = view; desiredKey = viewKey;
    if (viewportTask)return viewportTask;
    if(covers(acceptedWindow,viewKey))return Promise.resolve(false);
    viewportContext = context;
    const task = prepareViewport(view, viewKey); viewportTask = task;
    const finish = () => {if (viewportTask!==task)return; viewportTask = null; viewportContext = null;
      if (!closed&&desired&&desiredKey!==viewKey)void prepare(desired);
    };
    task.then(finish, finish); return task;
  }
  async function prepareViewport(view, viewKey) {
    if (closed) return false;
    const current = ++revision;
    try {
      await ensureUrbanLifetimes();
      if (!viewportCurrent(current, view, viewKey))return false;
      const job = scheduler.enqueue({ jobKey: 'viewport', targetRevision: current, payload: { view }, metadata: { controller: new AbortController() } });
      const result = await job.promise;
      if (!viewportCurrent(current, view, viewKey, result)) return false;
      if (!Array.isArray(result.records) || result.records.length > PLACE_LIMITS.candidates) throw new RangeError('Place snapshot candidate budget exceeded');
      // The worker returns spatial candidates; the accepted source snapshot
      // contains only identities eligible at the project's selected month.
      const month = view.presentation?.month??null;
      // Source identity is fixed for this runtime. Rank can vary by month.
      const currentRecords = [];
      let deadline=performance.now()+4;
      for (const raw of result.records) {
        // Normalization and dated name checks can span several input frames.
        // Never publish part of the viewport or resume a superseded query.
        if (performance.now()>=deadline) {
          if (typeof globalThis.scheduler?.yield==='function') await globalThis.scheduler.yield();
          else await new Promise(resolve=>setTimeout(resolve,0));
          if (!viewportCurrent(current,view,viewKey,result))return false;
          deadline=performance.now()+4;
        }
        const prior=bySnapshotId.get(raw.id);
        const record=prior&&prior.source===raw.source&&prior.sourceId===raw.sourceId&&prior.kind===raw.kind&&
          prior.minZoom===raw.minZoom&&prior.priority===raw.priority&&prior.population===raw.population?prior:normalizePlace(raw);
        if (sourceActive(record,view.presentation))currentRecords.push(record);
      }
      return await publishAccepted(async() => {
        if (!viewportCurrent(current, view, viewKey, result))return false;
        // The worker returns highest priority first. Keep those records
        // longest when an entire view becomes inactive at once.
        const currentIds = new Set(currentRecords.map(record => record.id).reverse());
        const byId = new Map(snapshot.records.filter(record => snapshotMonth===month||sourceActive(record, view.presentation))
          .map(record => [record.id, record]));
        const ids = retainViewportItems(byId.keys(), currentIds, PLACE_LIMITS.retainedRecords);
        for (const record of currentRecords)byId.set(record.id, record);
        const records = Object.freeze([...ids].map(id => byId.get(id)));
        // Retain canonical normalized rows from the pinned manifest. The
        // position in this bounded list encodes the current viewport order.
        const same=snapshotDependencies&&records.length===snapshot.records.length&&
          records.every((record,i)=>record===snapshot.records[i]);
        const next = {source:manifestUrl, content:same?snapshotDependencies.content:String(current), preparation:'place-normalization-v1', context:null,
          presentation:resourceKey([month,view.presentation?.capitalOwnerIds??[]])};
        const change = resourceUpdate(snapshotDependencies, next);
        const activeKey = JSON.stringify(references(records, retained, view.presentation));
        const referenceChanged = activeKey!==admittedReferenceKey;
        if (referenceChanged)
          await admitReferences(() => references(records, retained, view.presentation));
        if (!viewportCurrent(current, view, viewKey, result)) {
          if (!closed)await admitReferences(() => references());
          return false;
        }
        snapshotMonth = month;
        if (change.present) {
          if(change.input){
            bySnapshotId.clear();
            for(const record of records)bySnapshotId.set(record.id,record);
          }
          snapshot = Object.freeze({ ...result, revision: current, records:change.input?records:snapshot.records });
          snapshotDependencies = next;
          onSnapshot(snapshot);
        }
        admittedReferenceKey = activeKey;
        acceptedWindow={...viewKey,lower:result.lower,upper:result.upper};
        return change.present||referenceChanged;
      });
    } catch (error) {
      if (!closed && current===revision && !error.cancelled && error.name!=='AbortError' && error.code!=='PL-CORE-STALE')onError(error);
      return false;
    }
  }
  function cancelViewport() { desired = null; desiredKey = null; viewportTask = null; viewportContext = null; revision++; scheduler.cancelKey('viewport'); }
  function cancelSearch() { displaySearchGeneration++; return scheduler.cancelKey('search'); }
  function endInteraction() {
    const wasMoving = moving;
    moving = false;
    if (wasMoving)onSettled();
  }
  function settle(view = desired) {
    endInteraction();
    if (!view)return Promise.resolve(false);
    const task = prepare(view);
    const settledKey = desiredKey;
    // A drag query may still be running. Its completion starts the coalesced
    // final viewport before this continuation runs.
    return task.then(result => desiredKey===settledKey&&viewportTask&&viewportTask!==task?viewportTask:result);
  }
  function resetProject() {
    if (closed)return;
    projectEpoch++; revision++; moving = false; desired = null; desiredKey = null;
    viewportTask = null; viewportContext = null;
    scheduler.cancelAll('project-replaced');
    retained.clear(); bySnapshotId.clear(); acceptedWindow=null; snapshot = EMPTY; admittedReferenceKey = null; snapshotMonth = null;
    snapshotDependencies = null;
  }
  return Object.freeze({
    prepare,
    cancelViewport,
    resetProject,
    beginInteraction() { moving = true; },
    endInteraction, settle,
    snapshot: () => snapshot,
    selectionReferences: () => references(),
    isActive: sourceActive,
    resolve: id => {
      const record = bySnapshotId.get(String(id)) || retained.get(String(id));
      return sourceActive(record)?record:null;
    },
    retain: remember,
    async capitals(countryId) {
      const epoch = projectEpoch;
      await ensureUrbanLifetimes();
      await prepareWorker();
      if (closed || epoch !== projectEpoch) throw createWorkerCancellationError('Project source changed','project-replaced');
      const {result} = await client.request('place.capitals', {manifestUrl, countryId});
      return result;
    },
    async search(query, { scope = 'display', mapDate = null, signal = null } = {}) {
      const requestEpoch = projectEpoch;
      if (!['display', 'reference'].includes(scope)) throw new TypeError('Unknown place search scope.');
      const reference = scope === 'reference';
      if (closed || (moving && !reference)) throw createWorkerCancellationError('지도 이동 중에는 도시 조회를 보류합니다.', 'interaction');
      signal?.throwIfAborted();
      const generation = reference ? null : ++displaySearchGeneration;
      function checkCurrent() {
        signal?.throwIfAborted();
        if (closed || requestEpoch!==projectEpoch)throw createWorkerCancellationError('Project source changed','project-replaced');
        if (!reference && generation!==displaySearchGeneration)
          throw createWorkerCancellationError('도시 검색 요청이 취소되었습니다.', 'superseded');
      }
      await ensureUrbanLifetimes();
      checkCurrent();
      const job = scheduler.enqueue({ jobKey: reference ? `reference:${++referenceSequence}` : 'search', signal,
        payload: { query, scope, mapDate, presentation:reference ? null : getPresentation() }, metadata: { controller: new AbortController() } });
      const result = await job.promise;
      checkCurrent();
      if (result.records.length > PLACE_LIMITS.searchResults) throw new RangeError('Place search result budget exceeded');
      const records = result.records.map(normalizePlace);
      if (reference) return { ...result, records };
      const displayed = records.filter(record => sourceActive(record));
      return publishAccepted(async() => {
        checkCurrent();
        const candidate = new Map(retained);
        displayed.forEach(record => rememberInto(candidate, record));
        await admitReferences(() => { checkCurrent(); return references(snapshot.records, candidate); });
        try { checkCurrent(); } catch (error) {
          if (!closed)await admitReferences(() => references());
          throw error;
        }
        retained.clear(); for (const [id, record]of candidate)retained.set(id, record);
        return { ...result, records:displayed };
      });
    },
    cancelSearch,
    isSearchOpen: () => !closed && !moving,
    stats: () => ({ ...scheduler.stats(), snapshotRecords: snapshot.records.length, retainedRecords: retained.size, moving }),
    dispose() { if (closed) return; closed = true; revision++; scheduler.close(); client.stop(); retained.clear(); bySnapshotId.clear(); snapshot = EMPTY; admittedReferenceKey = null; },
  });
}
