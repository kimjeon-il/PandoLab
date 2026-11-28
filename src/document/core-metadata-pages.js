import { fields } from './core-read-contract.js';

export const CORE_METADATA_PAGE_ROWS = 256;
export const CORE_METADATA_PAGE_EVENT = 'core.document-metadata-page';
const schema = 'pando-core-metadata-pages-v1';
const pageError = message => Object.assign(new Error(message), {code:'PL-CORE-METADATA-PAGES'});
const paths = [
  ...Object.values(fields).map(field => 'project.'+field),
  'project.geometryResources',
  ...['project','delta'].flatMap(root => ['lifetimes','geometryBindings','parentRelations','propertyBindings']
    .map(field => root+'.timelineRecords.'+field)),
  'world.entities', 'entities', 'delta.objects',
  ...Object.keys(fields).map(domain => 'delta.orders.'+domain),
  'worldDelta.upserts', 'worldDelta.removed', 'worldDelta.retainedOrder',
  'state.dirtyTerritorialIds',
];
const allowed = new Set(paths);
const owned = new WeakSet(), parents = new WeakSet();
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const readPath = (value, path) => path.split('.').reduce((node, key) => node?.[key], value);
const yieldTask = () => typeof globalThis.scheduler?.yield==='function'
  ?globalThis.scheduler.yield():new Promise(resolve => setTimeout(resolve, 0));

function ownMetadata(value) {
  if (value && typeof value === 'object' && !owned.has(value)) {
    for (const child of Object.values(value)) ownMetadata(child);
    Object.freeze(value);
    owned.add(value);
  }
  return value;
}

// Each page was independently structured-cloned by the Worker transport.
// Its sealed values can become read-model metadata without another deep copy.
export function copyCoreMetadata(value) {
  if (value && typeof value === 'object') {
    if (owned.has(value)) return value;
    if (parents.has(value)) return copyCoreMetadataRecord(value);
  }
  return structuredClone(value);
}
export function copyCoreMetadataRecord(value) {
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copyCoreMetadata(child)]));
}

function replacePath(header, path, value, {copy = false, mark = false} = {}) {
  const keys = path.split('.');
  let parent = header;
  for (const key of keys.slice(0,-1)) {
    if (!record(parent) || !record(parent[key])) throw pageError('Missing Core metadata page parent: '+path);
    if (mark) parents.add(parent);
    if (copy) parent[key] = {...parent[key]};
    parent = parent[key];
  }
  const key = keys.at(-1);
  if (!record(parent) || !Object.hasOwn(parent,key)) throw pageError('Missing Core metadata page field: '+path);
  if (mark) parents.add(parent);
  parent[key] = value;
}

// No partial native state is exposed. The operation receipt is sent only
// after all bounded metadata messages have been issued in request order.
export async function streamCoreMetadataResponse(result, context) {
  if (!record(result)) return result;
  const collections = paths.flatMap(path => {
    const rows = readPath(result,path);
    return Array.isArray(rows) && rows.length > CORE_METADATA_PAGE_ROWS ? [{path,rows}] : [];
  });
  if (!collections.length) return result;
  const header = {...result};
  for (const {path} of collections) replacePath(header,path,null,{copy:true});
  let sent = 0;
  for (const {path,rows} of collections) {
    for (let offset=0; offset<rows.length; offset+=CORE_METADATA_PAGE_ROWS) {
      context.throwIfCancelled();
      try {
        context.emitEvent(CORE_METADATA_PAGE_EVENT, {
          requestId:context.requestId, requestOperation:context.operation,
          path, offset, total:rows.length, rows:rows.slice(offset,offset+CORE_METADATA_PAGE_ROWS),
        }, {projectRevision:context.projectRevision});
      } catch (cause) {
        throw Object.assign(pageError('Core metadata page transmission failed: '+path),{cause});
      }
      if (++sent%8===0) await yieldTask();
    }
  }
  return {coreMetadataPages:schema, header,
    fields:collections.map(({path,rows})=>({path,total:rows.length}))};
}

// The receiver lives inside one RPC request; cancelled, timed-out or stale
// requests cannot add pages to another request's candidate.
export function createCoreMetadataPageReceiver(operation) {
  const pages = new Map();
  let failure = null, started = false;
  function accept(event) {
    if (event.operation!==CORE_METADATA_PAGE_EVENT) return false;
    started = true;
    if (failure) return false;
    try {
      const {requestOperation,path,offset,total,rows} = event.payload||{};
      if (requestOperation!==operation || !allowed.has(path) ||
          !Number.isSafeInteger(total) || total<=CORE_METADATA_PAGE_ROWS ||
          !Number.isSafeInteger(offset) || offset<0 || offset>=total ||
          !Array.isArray(rows) || rows.length!==Math.min(CORE_METADATA_PAGE_ROWS,total-offset))
        throw pageError('Invalid Core metadata page.');
      let entry = pages.get(path);
      if (!entry) {entry={total,rows:[]};pages.set(path,entry);}
      if (entry.total!==total || offset!==entry.rows.length)
        throw pageError('Noncontiguous Core metadata page: '+path);
      for (const row of rows) entry.rows.push(ownMetadata(row));
      return true;
    } catch (error) {
      failure = error;
      pages.clear();
      return false;
    }
  }
  function finish(result) {
    if (failure) throw failure;
    if (!record(result) || !Object.hasOwn(result,'coreMetadataPages')) {
      if (started) throw pageError('Core metadata page manifest is missing.');
      return result;
    }
    const {coreMetadataPages,header,fields:manifest} = result;
    if (coreMetadataPages!==schema || !record(header) || !Array.isArray(manifest) ||
        !manifest.length || manifest.length!==pages.size)
      throw pageError('Invalid Core metadata page manifest.');
    const matched = new Set();
    for (const item of manifest) {
      const {path,total} = item||{}, entry = pages.get(path);
      if (!allowed.has(path) || matched.has(path) || !entry || entry.total!==total ||
          entry.rows.length!==total || readPath(header,path)!==null)
        throw pageError('Incomplete or invalid Core metadata collection: '+path);
      matched.add(path);
      // The array itself is sealed now; its rows were sealed per message.
      Object.freeze(entry.rows);
      owned.add(entry.rows);
      replacePath(header,path,entry.rows,{mark:true});
    }
    pages.clear();
    return header;
  }
  return Object.freeze({accept,finish,started:()=>started});
}

export function finishCoreMetadataSteps(steps) {
  for (;;) {
    const step=steps.next();
    if (step.done) return step.value;
  }
}
export async function prepareCoreMetadataSteps(steps, {isCurrent=()=>true, pause=null} = {}) {
  const now=()=>globalThis.performance?.now?.()??Date.now();
  let sliceStarted=now();
  try {
    for (;;) {
      if (!isCurrent()) throw Object.assign(new Error('Core metadata preparation is stale.'),
        {code:'PL-CORE-STALE',name:'AbortError',cancelled:true});
      const step=steps.next();
      if (step.done) return step.value;
      // Check at bounded row boundaries, but avoid thousands of timer tasks
      // when many small pages fit inside the same browser work slice.
      if (pause || now()-sliceStarted>=4) {
        await (pause||yieldTask)();
        sliceStarted=now();
      }
    }
  } finally {steps.return?.();}
}
