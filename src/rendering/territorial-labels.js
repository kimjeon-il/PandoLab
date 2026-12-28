import { bufferedPlaceBounds, placeMarkerAtDate, rankPlaceLabelCandidates, selectPlaceLabelCandidates } from './label-layout.js';
import { isWithinDisplayZoom, placeDisplayMinZoom } from '../map/map-display-zoom.js';

import { createPlaceRuntime } from '../data/place-runtime.js';
import { createVerifiedCoreWorker } from '../runtime/core-wasm-loader.js';
import { projectResourceIndex } from '../document/project-resource-index.js';
import { isBuiltinPlaceId } from '../document/place-contract.js';
import { mapPlaceLabelRowsAtMonth } from '../data/place-name-policy.js';
import { placeMonthEnd } from '../data/place-lifetime-policy.js';

const PLACE_SEARCH_LANGUAGES = Object.freeze({ ko: true, en: true, native: true });
const sameBounds = (a,b) => a===b||Boolean(a&&b&&a.length===b.length&&a.every((value,i)=>value===b[i]));

/** TerritorialLabels: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createTerritorialLabels({ capabilities = {builtinPlaces:true, eagerBuiltinPlaces:true},
  placeCatalog = null, placeLifetimesCatalog = null } = {}) {
  let dependencies;
  let builtinPlaces, activeSource = 'unbound', placeWindow = null, candidateCache=null;
  let capitalRoots = null, capitalOwnerIds = [], capitalOwners = new Set();

  function setProjectSource(source) {
    if (!['builtin','project','new'].includes(source))throw new TypeError('Unknown map source');
    activeSource = source==='builtin'?'builtin':'project';

    placeWindow = null;candidateCache=null;
    builtinPlaces?.resetProject();
  }
  function connect(ports) {
    if (dependencies) throw new Error('territorial-labels already connected');
    dependencies = ports;
  }

  function placeMapDate() {
    const month = dependencies.projectState.state.timelineCursor;
    return typeof month === 'string' && /^\d{4}-\d{2}$/u.test(month)
      ? placeMonthEnd(month) : null;
  }

  function activeCapitalOwners() {
    const roots = dependencies.territorialModel.entityRepository.list({parentId:''});
    if (roots !== capitalRoots) {
      capitalRoots = roots;
      // A continued historical identity may own capital records under its
      // original source entity ID. Only current top-level objects qualify.
      const ids = new Set(roots.flatMap(entity => [entity.id,...(entity.properties.metadata?.legacyRuntimeId?[entity.properties.metadata.legacyRuntimeId]:[]),
        ...(entity.properties.metadata?.historicalTimeline?.sourceEntityIds ?? [])]));
      if (ids.size !== capitalOwners.size || [...ids].some(id => !capitalOwners.has(id))) {
        capitalOwners = ids;
        capitalOwnerIds = [...ids].sort();
      }
    }
    return capitalOwners;
  }

  function placePresentation() {
    activeCapitalOwners();
    return {month:dependencies.projectState.state.timelineCursor, languages:PLACE_SEARCH_LANGUAGES, capitalOwnerIds};
  }

  function placeView() {
    const state = dependencies.projectState.state;
    const view = dependencies.mapHostView.projectionViewSnapshot();
    if (!view.geographicBounds)return null;
    const reuse = placeWindow?.projection===state.projection&&placeWindow.width===state.size.width&&placeWindow.height===state.size.height;
    placeWindow = { projection: state.projection, threshold: view.zoom, mapDate: placeMapDate(), presentation: placePresentation(), width: state.size.width, height: state.size.height,
      bounds:bufferedPlaceBounds(view.geographicBounds, reuse?placeWindow.bounds:null) };
    return placeWindow;
  }

  function preparePlaces({ force = false } = {}) {
    if (activeSource!=='builtin')return Promise.resolve(false);
    if (!capabilities.builtinPlaces || (!capabilities.eagerBuiltinPlaces && !force && builtinPlaces.snapshot().revision === 0)) return Promise.resolve(false);
    if (!force && (dependencies.projectState.state.layerVisibility.labels === false ||
      !dependencies.rendering.mapRenderer.labelZoomVisibility().places)) {
      builtinPlaces.cancelViewport(); return builtinPlaces.settle(null);
    }
    const view = placeView();
    if (!view)return Promise.resolve(false);
    return dependencies.projectState.state.mapMoving?builtinPlaces.prepare(view):builtinPlaces.settle(view);
  }

  function labelById(id) {
    const resources = projectResourceIndex('label', dependencies.projectState.state.labels);
    const user = resources.findById(id);
    if (user)return user;
    if (activeSource!=='builtin')return null;
    // An authored copy hides its source from selection, but does not delete it
    // from the immutable reference library or the pinned place worker store.
    if (resources.isSourceReplaced(id))return null;
    const builtin = builtinPlaces.resolve(id);
    if (builtin) builtinPlaces.retain(builtin);
    return builtin;
  }

  function placeLabelCandidates({zoom,geographicBounds,reuseViewport=false,limit}) {
    const state=dependencies.projectState.state;
    const selectedIds=new Set(dependencies.domains.selectionDomain.snapshot().selection.items.filter(ref=>ref.domain==='label').map(ref=>String(ref.id)));
    const snapshot=activeSource==='builtin'?builtinPlaces.snapshot():null;
    const bounds=placeWindow?.bounds??geographicBounds;
    const showNativeNames=dependencies.preferences.userPreferences.labels.place.showNativeNames===true;
    const enabled=Boolean(state.layerVisibility.labels&&dependencies.rendering.mapRenderer.labelZoomVisibility().places);
    const owners=activeCapitalOwners();
    const key={source:activeSource,snapshot,labels:state.labels,settings:state.labelSettings,month:state.timelineCursor,showNativeNames,enabled,owners};
    // The camera can change which retained places fit without changing their identities or names.
    const prior=candidateCache;
    if(reuseViewport&&prior&&Object.keys(key).every(name=>key[name]===prior.key[name])&&
      selectedIds.size===prior.selected.size&&[...selectedIds].every(id=>prior.selected.has(id))) {
      if (zoom>=prior.lower&&zoom<prior.upper&&limit===prior.limit&&sameBounds(bounds,prior.bounds)&&sameBounds(geographicBounds,prior.geographicBounds)) return prior.result;
      return presentPlaceCandidates(prior,limit,geographicBounds,bounds,zoom);
    }
    const candidates=[];
    const labels=dependencies.projectState.state.labels;
    const resources=projectResourceIndex('label',labels);
    const labelSources=new Map(labels.map(row=>[row.id,row]));
    if(snapshot){
      const presentation=placePresentation();
      const include=row=>{
        if(row&&!labelSources.has(row.id)&&!resources.isSourceReplaced(row.id)&&builtinPlaces.isActive(row,presentation))
          labelSources.set(row.id,row);
      };
      for(const row of snapshot.records)include(row);
      for(const id of selectedIds)include(builtinPlaces.resolve(id));
    }
    const monthEnd = enabled ? placeMapDate() : null;
    if(enabled)for(const label of labelSources.values()){
      const selected = selectedIds.has(String(label.id));
      const settings = (0, dependencies.labelPresentation.automaticLabelSettings)(label.kind, dependencies.projectState.state.labelSettings[(0, dependencies.labelPresentation.labelKey)('label', label.id)] || {});
      // Validated places carry their continuous population/spatial rank from the
      // pinned viewport manifest. Never replace it with a feature-code priority.
      const builtinDisplay = isBuiltinPlaceId(label.id) ? label : null;
      const minZoom = placeDisplayMinZoom(builtinDisplay ? Number(builtinDisplay.minZoom)
        : Math.max(settings.minZoom, Number(label.minZoom || 0)));
      const coordinate = settings.pinned && settings.manualPosition ? settings.manualPosition : label.coordinates;
      if (!Array.isArray(coordinate)||!Number.isFinite(coordinate[0])||!Number.isFinite(coordinate[1])||Math.abs(coordinate[1])>90)continue;
      const priority = builtinDisplay ? Number(builtinDisplay.priority) : (settings.priority ?? (label.kind === 'capital' ? dependencies.labelPresentation.LABEL_PRIORITIES.capital : label.kind === 'city' ? dependencies.labelPresentation.LABEL_PRIORITIES.majorCity : label.kind === 'region' ? dependencies.labelPresentation.LABEL_PRIORITIES.administrative : dependencies.labelPresentation.LABEL_PRIORITIES.place));
      const rows = builtinDisplay
        ? mapPlaceLabelRowsAtMonth(label, dependencies.projectState.state.timelineCursor, { showNativeNames })
        : [{ language: 'ko', text: label.name }];
      if (!rows.length) continue;
      candidates.push({
        key: (0, dependencies.labelPresentation.labelKey)('label', label.id), source: label, rows, coordinate,
        // Only the accepted, dated library overlay has certified this record.
        // Authored labels must still pass the document's lifetime checks.
        activeBuiltin: !resources.findById(label.id),
        priority, marker:placeMarkerAtDate(label,monthEnd,owners), minZoom, maxZoom: settings.maxZoom,
        pinned: settings.pinned, collisionGroup: settings.collisionGroup,
        selected,
      });
    }
    candidateCache={key,selected:selectedIds,ranked:rankPlaceLabelCandidates(candidates)};
    return presentPlaceCandidates(candidateCache,limit,geographicBounds,bounds,zoom);
  }

  function presentPlaceCandidates(cache,limit,geographicBounds,bounds,zoom) {
    // A zoom threshold changes eligibility, not the dated names, priority
    // order or symbol identities of the remaining cities.
    if (!cache.eligible || zoom<cache.lower || zoom>=cache.upper) {
      let lower=-Infinity,upper=Infinity;
      cache.eligible=cache.ranked.filter(({minZoom,maxZoom})=>{
        for(const threshold of [minZoom,maxZoom])if(Number.isFinite(threshold)){
          if(threshold<=zoom)lower=Math.max(lower,threshold);else upper=Math.min(upper,threshold);
        }
        return isWithinDisplayZoom(zoom,minZoom,maxZoom);
      });
      cache.lower=lower;cache.upper=upper;
    }
    const rows=selectPlaceLabelCandidates(cache.eligible,limit,geographicBounds,bounds);
    const previous=cache.result?.rows;
    // Admission uses visible-first order, but the globe sorts admitted symbols
    // by priority. Crossing the viewport edge alone leaves that input intact.
    // Each ranked row is unique and belongs to this presentation snapshot.
    let changed=!previous||previous.length!==rows.length;
    if (!changed&&rows.some((row,i)=>row!==previous[i])) {
      cache.members??=new Set(previous);
      changed=rows.some(row=>!cache.members.has(row));
    }
    if (changed) {
      cache.result={rows,count:cache.eligible.length};
      cache.members=null;
    }else if(cache.result.count!==cache.eligible.length)cache.result={rows:previous,count:cache.eligible.length};
    Object.assign(cache,{limit,geographicBounds,bounds});
    return cache.result;
  }

  function initializePlaceRuntime() {
    const placeManifestRef = '../'+(placeCatalog||'assets/data/places/manifest.json').slice('assets/'.length);
    const placeLifetimeRef = '../'+(placeLifetimesCatalog||'assets/data/places/urban-lifetimes-v1.json').slice('assets/'.length);
    builtinPlaces = createPlaceRuntime({
      getPresentation:placePresentation,
      admitReferences:refs => dependencies.domains.projectDomain.admitSelectionCatalog('placeBuiltin', refs),
      manifestUrl: dependencies.platform.runtimeAssetUrl(placeManifestRef).href,
      urbanLifetimesUrl: dependencies.platform.runtimeAssetUrl(placeLifetimeRef).href,
      createWorker: () => createVerifiedCoreWorker(dependencies.platform.runtimeAssetUrl('workers/place-worker.js'), { type: 'module', name: 'pandolab-places' }),
      getProtectedIds: () => {
        const selection = dependencies.domains.selectionDomain.snapshot().selection;
        const refs = selection.items.filter(ref => ref.domain === 'label');
        return [refs.find(ref => ref.key === selection.primaryKey)?.id, ...refs.map(ref => ref.id)].filter(Boolean);
      },
      onSettled: () => { dependencies.domains.objectSearchController.render(); },
      onSnapshot: () => dependencies.domains.renderingDomain.invalidateLabels('builtin-places-ready'),
      onError: error => dependencies.feedback.reportOperationError(error, '내장 도시를 불러오지 못했습니다.', 'PL-PLACE-LOAD-001'),
    });
  }

  return Object.freeze({
    connect,
    setProjectSource,
    preparePlaces,
    placeLabelCandidates,
    disposePlaces() {


      builtinPlaces?.dispose();
    },
    labelById,
    searchPlaces:query => activeSource==='builtin'?builtinPlaces.search(query):Promise.resolve({records:[], truncated:false}),
    get builtinPlaces() { return builtinPlaces; },
    builtinPlaceSelectionReferences:() => activeSource==='builtin'?builtinPlaces.selectionReferences():[],
    initializePlaceRuntime,
  });
}
