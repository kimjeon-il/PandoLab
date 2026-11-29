import { createGlobeAssetReader } from './globe-asset-reader.js';
import { createGlobeViewerInput } from '../map/globe-viewer-input.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { coordinateBounds } from '../geometry/coordinate-bounds.js';
import { featureGeometryReference } from '../geometry/geometry-version-store.js';
import { layerStyle, territorialNamesVisible } from '../ui/layer-presentation.js';
import { createGlobePresentationInputReader, globeChangedHiddenIds } from './globe-style-state.js';
import { createGlobePaintState } from './globe-paint-state.js';
import { createGlobeLabelContent } from './globe-label-content.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';
import { createGlobeCamera } from './globe-camera.js';
import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { COUNTRY_LABEL_MIN_ZOOM } from './three-globe-labels.js';
import { globeTerritoryKey } from './globe-mesh.js';
import { createGlobeTerritorialAssets, globeViewChunkCuller, globeChunkSetContains, globeChunkPlanKey, createGlobePlanFailures, reuseGlobeTerritorialCoverage, reuseGlobePhysicalCoverage } from './globe-view-mesh-assets.js';
import { createGlobeHistoryIndex, globeHistoryMonthKey, createGlobeNeighborPrefetchKey } from './globe-history-index.js';
import { validateGlobeHistoryDirectory,selectGlobeHistoryPages,collectGlobeHistoryPages } from './globe-history-catalog.js';
import { validateGlobePhysicalCatalog,collectGlobePhysicalPages } from './globe-physical-catalog.js';
import { validateGlobeSpatialCatalog,selectGlobeSpatialPages,collectGlobeSpatialPages } from './globe-spatial-catalog.js';
import { createGlobeTemporalPresentation } from './globe-temporal-presentation.js';
import { createGlobePacketTasks, globePacketWorkerCount } from './globe-packet-tasks.js';
import { createGlobeWorkScheduler, estimateGlobeWorkingBytes } from './globe-work-scheduler.js';
import { createGlobePacketIndex } from './globe-picking.js';
import { createGlobeObjectQuery, sameGlobePickScene, reconcileGlobeFillPickIndex, sameGlobeHoverScene, lazyGlobePickIndex } from './globe-object-query.js';
import { createMapPresentationSession } from './map-presentation-session.js';
import { createThreeGlobeSurface } from './three-globe-surface.js';
import { createRenderingMetrics } from './rendering-metrics.js';
import { createGlobeRiverDetail } from './three-globe-rivers.js';
import { createRenderPacketCache, renderCacheBudget, createRenderResidencyBudget, createRenderLoadGate } from './render-cache-budget.js';
import { createGlobePhysicalAssets } from './three-globe-physical.js';
import { GLOBE_FINE_LOD, globeLodEnabled, selectGlobeLod } from './globe-lod.js';
import { emptyGlobeCost, sumGlobeCosts, globeCostFits, globeBudgetError, globeActiveLimits,
  estimateGlobePlanCost, estimateGlobeTransitionBytes, chooseGlobeActivePlan, admitGlobeOptional,
  reserveGlobeMinimumLimits, globeRenderPixelRatio, createGlobePressureRecovery, isGlobeMemoryPressure } from './globe-active-budget.js';

const copyCamera = (view, backup) => ({...backup, ...view, center:view?.center??(view?.globeRotation&&view.globeRotation.slice(0, 2).map(v => -v))??backup.center});

export function createThreeViewerRenderer(deps, {meta, initialCamera, presentMapPreparation, onMapPreparationStatus, readSafeInsets, onWorldFitChange}) {
  const {state} = deps.projectState;
  const spec = meta.globePreview, baseSlots = spec.countrySlots, lodEnabled=globeLodEnabled(spec.lodVersion);
  const slots = [...baseSlots];
  const slotByKey = new Map(slots.map(({id, geometry}, slot) => [globeTerritoryKey(id, geometry), slot]));
  const labelsBySlot = baseSlots.map(row => spec.countryLabels[row.id]);
  const refs = slots.map(({id}) => normalizeObjectRef({domain:'territorial', type:'entity', id}));
  let historyIndex = createGlobeHistoryIndex({version:1, stride:32, rows:[]}, baseSlots.length);
  let historyLoaded = false, historyCatalogBytes = 0, historyDirectory=null;
  const baseCatalogSelection=Object.freeze({key:null,pages:[],territorialSource:null,physicalSource:null,bytes:0});
  let activeCatalogSelection=baseCatalogSelection,catalogViewKey=null,catalogViewRequest=null;
  let detailCatalogSelection=null,detailCatalogPendingKey=null,detailCatalogFailedKey=null;
  const activeCatalogKey={},detailCatalogKey={};
  const historyCatalogKey = {};
  if (!Number.isSafeInteger(spec.historySlotCount)||spec.historySlotCount<0||!spec.historyCatalog)throw Error('Missing Three.js history catalog');
  const countryCount = baseSlots.length+spec.historySlotCount;
  const baseTerritories = historyIndex.base;
  const cacheBudget = renderCacheBudget();
  const residency = createRenderResidencyBudget(cacheBudget.totalRenderBytes, {groups:{
    mesh:{byteBudget:cacheBudget.residentMeshBytes,entryLimit:512},
    outline:{byteBudget:cacheBudget.outlineBytes},
    outlinePacket:{entryLimit:128},
    outlineChunk:{byteBudget:Math.floor(cacheBudget.outlineBytes/4),entryLimit:64,standbyOnly:true},
  }});
  const historyCatalogCache = createRenderPacketCache({byteBudget:Infinity, entryLimit:1});
  const catalogPages=createRenderPacketCache({byteBudget:cacheBudget.neighborBytes,entryLimit:64,residency,
    estimateExtraBytes:value=>value.estimatedBytes});
  const loadGate = createRenderLoadGate({concurrency:cacheBudget.concurrentLoads,byteBudget:cacheBudget.pendingBytes,residency,overflowAllowance:cacheBudget.pendingBytes});
  const workScheduler = createGlobeWorkScheduler({maxConcurrent:globePacketWorkerCount(), residency});
  const hydroMetadataCache = createRenderPacketCache({byteBudget:16*1024*1024, entryLimit:1});
  let refreshHydroLedger = () => {};
  let acceptedPick = null, drawnFrame = null, residencyDirty = true;
  const temporalInputs = createGlobeTemporalPresentation();
  let temporalStats = {};
  const temporalReuse = {countryPreparationsSkipped:0, physicalPreparationsSkipped:0, unchangedGeometryTransitions:0};
  const pendingOutlines = new Map(), requestScopes = new Map();
  let prefetchTerritoryPlan = null, prefetchPhysical = null, visiblePhysicalPlan = null, publishedPhysical = null;
  let basePrepared = null, basePreparing = null, publishedBase = null, baseJobRequired = false, physicalJobRequired = false;
  const baseFailures = createGlobePlanFailures({residency, onRetry:() => invalidate('three-territory-memory-recovered')});
  const physicalFailures = createGlobePlanFailures({residency, onRetry:() => invalidate('three-physical-memory-recovered')});
  let neighborTimer = null, neighborIdleOff = null, publishedMonth = null, monthDirection = 0;
  const neighborKey = createGlobeNeighborPrefetchKey();
  const neighborStats = {runs:0, completed:0, cancelled:0, claimedBytes:0, idleWaits:0, pressureSkips:0};
  let fontReady = false, fontPending = null, fontFailed = false, lastLabelsNeeded = false;
  const failedLineLayers = new Set();
  const invalidate = reason => deps.domains.renderingDomain.invalidateView(reason);
  const lifetime = new AbortController();
  const metrics = createRenderingMetrics(), packetTasks = createGlobePacketTasks({scheduler:workScheduler});
  let host, canvas, surface, camera, viewport, pending, disposed = false, lost = false, loaded = false, ready = false, error;
  let generation = 0, contextRevision = 0, revision = 0, lastFrame = null, lastCamera = null, features = null;
  let territories = baseTerritories, acceptedTerritories = baseTerritories, activeSlots = new Set(baseTerritories.slots);
  let activeSlotByKey = new Map(baseTerritories.slots.map(slot => [refs[slot].key, slot]));
  let pickingRevision = 0, pickingChanged = false;
  let outlineTargets = new Map(), outlinePlanDirty = true, lastOutlineCamera = null, lastOutlineLod = null, outlinePaintDirty = true;
  let presentationInputs = null, qualityKey = null;
  const readPresentationInputs = createGlobePresentationInputReader();
  const outlineStats = {outlinePlans:0, outlineDownloads:0};
  const outlineFailed = new Set();
  let framePreserved = false, initialLoading = true, drawCount = 0, unsupported = false;
  let firstCanonicalFrame=false,initialGlobeFrame=null,initialGlobeDrawCount=0;
  const optionalFaults=new Map();
  let failedViewport=null,lastFailureCode=null,pickingFailure=null,draftVisible=false,navigationFallback=false;
  let riverDetail, riverCamera = null, riverVisible = null, riverContext = null;
  let physical = null, acceptedPhysical = null;
  let acceptedRiverChunks = [], hydroMetadata = null;
  const hydroSlots = new Map();
  const paint = createGlobePaintState({
    state, refs, hydroSlots, readPalette:() => deps.preferences.mapPalette(),
    territorialColor:row => deps.colorModel.territorialEntityColor(row),
    objectRefVisible:ref => deps.objectRefVisible(ref), highlightCandidates:() => deps.highlightCandidates(),
    onPickingChanged:() => {pickingChanged = true;},
    onOutlineRolesChanged:() => {outlinePlanDirty = outlinePaintDirty = true;},
  });
  const labelContent = createGlobeLabelContent({
    state, refs, labelsBySlot, territorialName:(row, options) => deps.objectPresentation.territorialEntityName(row, options),
    readPreferences:() => deps.preferences.userPreferences, objectRefVisible:ref => deps.objectRefVisible(ref),
    isLayerItemVisible:(group, id) => deps.layerPresentation.isLayerItemVisible(group, id),
    placeLabelCandidates:options => deps.countryLabelModel.placeLabelCandidates(options),
  });
  let view = {center:[15, 12], zoom:2, bearing:0, pitch:0, roll:0};
  const readyState = () => ({mapReady:ready&&!draftVisible, status:error||failedViewport?'error':ready&&!draftVisible?'ready':'loading'});
  const presentation = createMapPresentationSession({getGeneration:() => generation, getContextRevision:() => contextRevision,
    isDisposed:() => disposed, getReadiness:readyState, invalidateFrame:invalidate, prepareContentKey:async(rows, isCurrent) => {
      const month = state.timelineCursor, match = await requireTerritorialGeometry(month, featureRefs(rows), lifetime.signal);
      return isCurrent()&&month===state.timelineCursor?match.key:null;
    },
    isProjectBlocked:() => Boolean(error), isRecoveryFrameAdmissible:() => !lost,
    waitForCanonicalFrame:() => presentation.waitForMapPresentation(generation), onTemporalRetired:() => {framePreserved = false;}});

  function startRequest(name) {
    const previous = requestScopes.get(name), controller = new AbortController();
    requestScopes.set(name, controller); if (previous)queueMicrotask(() => previous.abort()); return controller;
  }
  const requestCurrent = (name, controller) => requestScopes.get(name)===controller&&!controller.signal.aborted&&!disposed;
  function finishRequest(name, controller) {if (requestScopes.get(name)===controller)requestScopes.delete(name);}
  function cancelRequest(name) {
    const controller = requestScopes.get(name); requestScopes.delete(name); controller?.abort();
  }
  function cancelNeighborPrefetch() {
    if (neighborIdleOff) {neighborIdleOff(); neighborIdleOff = null; neighborKey.clear();}
    if (neighborTimer!==null) {clearTimeout(neighborTimer); neighborTimer = null; neighborKey.clear();}
    if (requestScopes.has('neighbor-prefetch')) {cancelRequest('neighbor-prefetch'); neighborKey.clear(); neighborStats.cancelled++;}
  }
  function clearPreparation() {
    cancelNeighborPrefetch();
    for (const name of ['country-prefetch','physical-prefetch','territory-apply','physical-view','base-view','catalog-view','neighbor-prefetch','pick-click','pick-hover'])cancelRequest(name);
    prefetchTerritoryPlan = null; prefetchPhysical = null; visiblePhysicalPlan = null; basePreparing = null; baseFailures.clear(); physicalFailures.clear();
    catalogViewKey=catalogViewRequest=null;gpuPairStage=surfacePreparation=null;clearDetailCatalog();surface?.cancelGpuActivations();retainCpuResources();
  }
  function cancelOutlines() {
    for (const controller of pendingOutlines.values())controller.abort();
    pendingOutlines.clear(); outlineTargets = new Map(); outlineFailed.clear(); outlinePlanDirty = outlinePaintDirty = true; lastOutlineCamera = null;
  }
  function beginTemporalViewTransition(...args) {clearPreparation(); return presentation.beginTemporalViewTransition(...args);}
  function finishTemporalViewTransition(token) {
    const current = presentation.ticket?.token===token;
    const accepted = presentation.ticket?.presented;
    const result = presentation.finishTemporalViewTransition(token);
    if (current&&!accepted)clearPreparation();
    if (current&&accepted)schedulePressureRecovery();
    return result;
  }
  function notify(status, label) {
    const value = {status, label, mapReady:ready&&!draftVisible, retry:status==='error'&&loaded&&!!features&&!presentation.temporalPending()};
    presentMapPreparation(value, {retry:retryMapPreparation}); onMapPreparationStatus?.(value, generation);
  }
  const canRetainPublishedWorld=()=>ready&&!!publishedBase&&!!publishedPhysical&&!!lastFrame&&
    lastFrame.projectGeneration===generation&&publishedMonth===state.timelineCursor&&
    acceptedTerritories===territories&&publishedPhysical.spec.identity===physical?.spec.identity&&!framePreserved&&!presentation.temporalPending()&&!lost;
  function reportOptionalError(cause,message,code) {
    // Diagnostic/notification work must never own the map's readiness.
    try {deps.feedback.reportOperationError(cause,message,code);}catch (reportError) {console.error(code,cause,reportError);}
  }
  function disableOptionalResource(kind,cause) {
    if (optionalFaults.has(kind))return;
    optionalFaults.set(kind,cause);
    reportOptionalError(cause,'지도 부가 표시를 일시 중지했습니다.','PL-THREE-OPTIONAL-'+kind.toUpperCase());
  }
  function optionalWork(kind,work,fallback) {
    if (optionalFaults.has(kind))return fallback;
    try {return work();}catch (cause) {disableOptionalResource(kind,cause);return fallback;}
  }
  function afterPublication(kind,work) {
    try {work();}catch (cause) {disableOptionalResource(kind,cause);}
  }
  function failMapPreparation(cause) {
    if (disposed)return;
    if (error===cause||failedViewport?.cause===cause)return;
    lastFailureCode=cause?.code??'PL-THREE-001';
    if (ready&&canRetainPublishedWorld()) {
      // A failed new viewport/refinement cannot invalidate an already
      // certified document and freeze every subsequent camera request.
      failedViewport={key:pressureViewKey(),cause};
      if (camera!==lastCamera)navigationFallback=true;
      notify('error','추가 지도 형상 불러오기 실패 ('+lastFailureCode+')');
      reportOptionalError(cause,'기존 지도는 유지합니다. 추가 형상을 불러오지 못했습니다.',lastFailureCode);
      if(navigationFallback)invalidate('three-viewport-draft');
      return;
    }
    error = cause; ready = false;
    notify('error','지도 불러오기 실패 ('+lastFailureCode+')');
    presentation.rejectMapPresentationWaiters(cause); presentation.failTemporalPresentation(cause);
    reportOptionalError(cause,'Three.js 지도를 표시하지 못했습니다.',lastFailureCode);
    // Even a real admission error leaves a navigable, explicitly
    // uncertified land surface; it is not reported as a completed map.
    if(loaded&&!lost)invalidate('three-error-view');
  }
  function retryMapPreparation() {
    error=null;failedViewport=null;lastFailureCode=null;optionalFaults.clear();pickingFailure=null;initialGlobeFailureContext=-1;
    navigationFallback=draftVisible;
    resetGeometryPressure();clearViewPlans();detailCatalogFailedKey=null;surface?.labels.cancelPending();
    baseFailures.clear();physicalFailures.clear();failedLineLayers.clear();fontFailed=false;
    outlineFailed.clear();outlinePlanDirty=true;labelContent.invalidate();riverCamera=null;
    return invalidate('map-retry');
  }
  function setCamera(next) {
    cancelNeighborPrefetch();camera=next;view=next.view;
    if (failedViewport&&failedViewport.key!==pressureViewKey()) {
      failedViewport=null;navigationFallback=true;baseFailures.clear();physicalFailures.clear();clearViewPlans();
      notify('loading','지도 갱신 중');
    }
    invalidate('three-camera');
  }
  const input = createGlobeViewerInput({
    getCamera:() => camera, getViewport:() => viewport, setCamera, invalidate,
    beforeMovement:()=>{cancelPressureRecoveryTimer();cancelNeighborPrefetch();clearDetailCatalog();},
    onMovementStart:() => deps.domains.renderingDomain.beginInteraction('three-move'),
    onMovementEnd:() => {
      onWorldFitChange();labelContent.invalidate();
      deps.domains.renderingDomain.endInteraction('three-move-end');
      invalidate('three-motion-refine');schedulePressureRecovery();
    },
    signal:lifetime.signal,
  });

  function attach(element) {
    host = element; canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none';
    host.appendChild(canvas); input.attach(canvas);
    const listen = (type, fn) => canvas.addEventListener(type, fn, {signal:lifetime.signal});
    listen('webglcontextlost', event => {event.preventDefault(); cancelPressureRecoveryTimer(); lost = true; ready = false; notify('loading','그래픽 연결 복구 중');});
    listen('webglcontextrestored', () => {lost = false; contextRevision++; surface?.restoreCountryPaint(); pickingChanged = true; presentation.rebaseContext(); invalidate('three-context-restored');});
  }
  const assetReader = createGlobeAssetReader({
    dataRevision:meta.dataRevision, cacheBudget, residency, loadGate, packetTasks, metrics, lifetime,
    resolveUrl:row => new URL(row.url, document.baseURI).href,
  });
  const {load, loadTerritorialStroke} = assetReader;
  const loadMesh = async(row, signal, priority = 20) => ({packet:await load(row,'mesh', {signal, priority})});
  validateGlobeSpatialCatalog(spec.territorialCatalog,spec.lodVersion,['country','border','outline']);
  const territorialAssets = createGlobeTerritorialAssets(spec, {
    baseSlots, cacheBudget, residency, loadMesh, loadStroke:loadTerritorialStroke, load, slotCount:() => slots.length,
  });
  const graticuleNeeded = () => state.backgroundSettings?.graticule!==false&&state.resourceCapabilities?.graticule!==false;
  const bordersNeeded = () => state.layerVisibility.objects!==false&&layerStyle(state.layerPresentation,'objects').boundaryVisible!==false;
  validateGlobePhysicalCatalog(spec.physical,spec.lodVersion);
  const physicalAssets = createGlobePhysicalAssets({
    loadMesh, loadStroke:(row, signal, priority = 20, descriptor = null) => descriptor?.sources
      ?loadTerritorialStroke(row,signal,priority,descriptor,'하천')
      :load(row,'stroke',{signal,priority}),
    byteBudget:cacheBudget.physicalCpuBytes, strokeBatchBytes:Math.floor(cacheBudget.borderBatchBytes/2), residency,
  });
  let geometryLod=null, budgetTier='medium', framePressure=false, lastAdmission=null, activeBudgetStats=null, outlineBudgetKey=null, riverBudgetKey=null;
  let publishedPlanRevision=0;
  let outlineBudgetCost=emptyGlobeCost(),outlineBudgetOmitted=0,detailBudgetOmitted=0,optionalPressureBlocked=false;
  const pressureRecovery=createGlobePressureRecovery();
  let pressureRecoveryTimer=null;
  let gpuPairStage=null,surfacePreparation=null,initialGlobeJob=null,initialGlobeFailureContext=-1,motionPreview=false;
  let preparationRevision=0;
  function noteFrameInvalidation(reason){
    if(!['three-camera','three-inertia','three-gpu-pair-ready','three-surface-prepared','three-initial-globe-prepared'].includes(reason))preparationRevision++;
  }
  // At most one preparation slice per browser frame. Superseded work of
  // the same kind is replaced, not accumulated behind camera input.
  const preparationQueue=new Map();let preparationQueued=false;
  function schedulePreparation(){
    if(preparationQueued||!preparationQueue.size||disposed)return;
    preparationQueued=true;
    requestAnimationFrame(()=>setTimeout(()=>{
      preparationQueued=false;if(disposed){preparationQueue.clear();return;}
      const kind=preparationQueue.keys().next().value;
      const work=preparationQueue.get(kind);preparationQueue.delete(kind);
      work?.();schedulePreparation();
    },0));
  }
  function afterVisibleFrame(kind,work){preparationQueue.set(kind,work);schedulePreparation();}
  function prepareInitialPreview(){
    if(initialGlobeJob||initialGlobeFailureContext===contextRevision||disposed||lost||!surface||!camera||!viewport)return;
    const job={generation,context:contextRevision};initialGlobeJob=job;
    afterVisibleFrame('initial',()=>{
      if(initialGlobeJob!==job)return;
      initialGlobeJob=null;
      if(disposed||lost||job.generation!==generation||job.context!==contextRevision||!initialViewInteractive())return;
      try{
        surface.beginGpuFrame({});
        if(surface.prepareInitialGlobe(camera,viewport.width,viewport.height))invalidate('three-initial-globe-prepared');
        else prepareInitialPreview();
      }catch(cause){initialGlobeFailureContext=contextRevision;reportOptionalError(cause,'초기 지도 미리보기 준비 실패','PL-THREE-DRAFT');}
    });
  }
  // WebGL calls still belong to the main thread. Run mandatory allocation and
  // upload in a separate task after the presentation callback, never as a
  // prerequisite of a resident camera-only draw. The old pair remains active.
  function stageGpuPair(base,parts) {
    if(gpuPairStage?.base===base&&gpuPairStage.parts===parts&&gpuPairStage.territories===territories&&gpuPairStage.generation===generation&&gpuPairStage.context===contextRevision)return gpuPairStage.ready;
    if(ready&&publishedBase===base&&publishedPhysical===parts&&surface.hasWarmActivePair(base.parts,parts,territories.view)){
      if(gpuPairStage){gpuPairStage=surfacePreparation=null;surface.cancelGpuActivations();}
      return true;
    }
    surfacePreparation=null;
    if(gpuPairStage)surface.cancelGpuActivations();
    const stage={base,parts,territories,generation,context:contextRevision,ready:false};gpuPairStage=stage;
    const current=()=>gpuPairStage===stage&&!disposed&&!lost&&!error&&stage.generation===generation&&stage.context===contextRevision&&stage.territories===territories;
    function queue(){afterVisibleFrame('pair',work);}
    function work(){
      if(!current()){if(gpuPairStage===stage){gpuPairStage=null;surface?.cancelGpuActivations();}return;}
      try{
        surface.beginGpuFrame({});
        if(!surface.prepareGpuFrame(camera,viewport.width,viewport.height)||!surface.prepareStaticGpuResources(false)||
          !surface.activateTerritorialChunks(stage.territories.view,stage.base.parts)||!surface.activatePhysicalContext(stage.parts)){
          surface.trimResidency();residency.trim();queue();return;
        }
        stage.ready=true;invalidate('three-gpu-pair-ready');
      }catch(cause){gpuPairStage=null;if(!recoverGeometryPressure(cause))failMapPreparation(cause);}
    }
    queue();return false;
  }
  const gridBudgetRows=[{role:'graticule',kind:'stroke',spec:spec.graticule}];
  function cancelPressureRecoveryTimer() {
    if (pressureRecoveryTimer!==null)clearTimeout(pressureRecoveryTimer);
    pressureRecoveryTimer=null;
  }
  function resetGeometryPressure() {cancelPressureRecoveryTimer();pressureRecovery.reset();}
  const pressureViewKey=()=>JSON.stringify([generation,state.timelineCursor,territories.key,
    physical?.spec.identity??null,view.center,view.zoom,view.bearing,view.pitch,view.roll,
    viewport?.width,viewport?.height,viewport?.dpr,state.layerVisibility.objects,state.layerVisibility.lakes,state.layerVisibility.rivers,bordersNeeded()]);
  const canRestoreGeometry=()=>ready&&!disposed&&!lost&&!error&&!input.isMoving()&&!framePreserved&&!presentation.temporalPending()&&
    !requestScopes.has('territory-apply')&&!requestScopes.has('base-view')&&!requestScopes.has('physical-view')&&!requestScopes.has('catalog-view');
  function schedulePressureRecovery() {
    if (!pressureRecovery.active()||pressureRecoveryTimer!==null||!canRestoreGeometry())return;
    const delay=pressureRecovery.nextDelay(pressureViewKey(),residency.pressure());
    if (delay===null)return;
    const expectedGeneration=generation;
    pressureRecoveryTimer=setTimeout(()=>{
      pressureRecoveryTimer=null;
      if (generation!==expectedGeneration||!canRestoreGeometry())return;
      if (!pressureRecovery.restore(pressureViewKey(),residency.pressure())) {schedulePressureRecovery();return;}
      cancelNeighborPrefetch();baseFailures.clear();physicalFailures.clear();
      clearViewPlans();outlinePlanDirty=true;labelContent.invalidate();
      invalidate('three-refine-after-memory-recovery');
    },delay);
  }
  function recoverGeometryPressure(cause) {
    if (!pressureRecovery.enter(cause))return false;
    cancelPressureRecoveryTimer();optionalPressureBlocked=true;
    cancelNeighborPrefetch();clearDetailCatalog();cancelOutlines();riverDetail?.update([]);
    gpuPairStage=surfacePreparation=null;surface?.labels.cancelPending();surface?.cancelGpuActivations();labelContent.invalidate();
    // Release unpublished refinement packets without replacing the current
    // document's accepted geometry or reviving a previous historical scene.
    if (ready&&!framePreserved&&!presentation.temporalPending()&&acceptedTerritories===territories&&
        publishedMonth===state.timelineCursor&&acceptedPick?.generation===generation&&
        publishedBase&&publishedPhysical&&physical?.spec.identity===publishedPhysical.spec.identity) {
      cancelRequest('base-view');cancelRequest('physical-view');cancelRequest('catalog-view');
      basePreparing=null;visiblePhysicalPlan=null;catalogViewKey=catalogViewRequest=null;
      basePrepared=publishedBase;physical=publishedPhysical;paint.markHydroStyle();retainCpuResources();
    }
    baseFailures.clear();physicalFailures.clear();clearViewPlans();
    residency.trim();invalidate('three-minimum-coverage-recovery');return true;
  }
  let pressureWakeQueued=false;
  const offBudgetPressure=residency.onChange(()=>{
    if (pressureRecovery.active())schedulePressureRecovery();
    if (!optionalPressureBlocked||pressureWakeQueued||disposed||!ready)return;
    const pressure=residency.pressure();
    if (pressure.protectedBytes+pressure.workingBytes>pressure.byteBudget*.75)return;
    pressureWakeQueued=true;
    queueMicrotask(()=>{
      pressureWakeQueued=false;
      if (!disposed&&ready&&optionalPressureBlocked)invalidate('three-active-budget-recovered');
    });
  });
  // Use the input controller's actual gesture/inertia lifetime, not a
  // separate settle timer. Initial and temporal frames keep their normal LOD.
  const movingGeometry = () => ready&&input.isMoving()&&!framePreserved&&!presentation.temporalPending();
  const initialViewInteractive=()=>loaded&&!lost&&(initialLoading&&!firstCanonicalFrame||!!error||navigationFallback);
  function currentGeometryLod() {
    const options={zoom:view.zoom,pitch:view.pitch??0,dpr:viewport?.dpr??1,enabled:lodEnabled,previous:geometryLod};
    geometryLod=selectGlobeLod(options);
    return movingGeometry()?selectGlobeLod({...options,previous:geometryLod,moving:true}):geometryLod;
  }
  let planCamera = null, planViewport = null; const cullCache = new Map(), territoryPlans = new Map(), physicalPlans = new Map(), admissions = new Map(), planKeys = new WeakMap();
  const stableTerritoryPlans=new Map(),stablePhysicalPlans=new Map(),catalogRequests=new Map();
  const zoomThresholds=new WeakMap();
  function zoomBand(source,rows,extra=null){
    let thresholds=zoomThresholds.get(source);
    if(!thresholds){thresholds=[...new Set([...rows.map(row=>row.minZoom),extra].filter(Number.isFinite))].sort((a,b)=>a-b);zoomThresholds.set(source,thresholds);}
    let lo=0,hi=thresholds.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(view.zoom>=thresholds[mid])lo=mid+1;else hi=mid;}
    return lo;
  }
  function stableViewQuery(cache,key,build){
    const prior=cache.get(key);
    if(prior&&prior.cullers.every(cull=>cull.stableFor(camera.frame,viewport.width,viewport.height)))return prior.value;
    const byPadding=new Map();
    const cullAt=padding=>{
      if(!byPadding.has(padding))byPadding.set(padding,createGlobeRangeCuller(camera.frame,viewport.width,viewport.height,padding,{track:true}));
      return byPadding.get(padding);
    };
    const value=build(cullAt);
    if(cache.size>=24&&!cache.has(key))cache.delete(cache.keys().next().value);
    cache.set(key,{value,cullers:[...byPadding.values()]});return value;
  }
  function internPlan(cache,key,value) {
    if(cache.has(key))return cache.get(key);
    if(cache.size>=24)cache.delete(cache.keys().next().value);
    cache.set(key,value);return value;
  }
  function clearViewPlans() {planCamera = null; planViewport = null; cullCache.clear(); territoryPlans.clear(); physicalPlans.clear(); catalogRequests.clear(); admissions.clear();stableTerritoryPlans.clear();stablePhysicalPlans.clear();}
  function syncViewPlans() {
    if (planCamera===camera&&planViewport===viewport)return;
    // Only visibility queries depend on the precise camera. Preserve the
    // identities and admission costs of unchanged chunk sets across motion.
    cullCache.clear();planCamera = camera; planViewport = viewport;
  }
  const viewCull = (padding = 0) => {
    syncViewPlans(); let cull = cullCache.get(padding);
    if (!cull) {cull = globeViewChunkCuller(camera, viewport, padding); cullCache.set(padding, cull);}return cull;
  };
  const strokePadding = () => {
    const palette = paint.currentPalette();
    let width = Math.max(1, Number(palette.strokes.country.width)||1, (Number(palette.strokes.river.width)||1)*3);
    for (const row of paint.roleStyles())width = Math.max(width, row?.width??0);
    return Math.max(5, Math.ceil(width+2*(0.5/(viewport?.dpr||1))+2));
  };
  function physicalPlan(identity, padding = 0, visibility = null, lod = currentGeometryLod(),selection=activeCatalogSelection,aggregationLevel=0,essentialOnly=false) {
    syncViewPlans(); const extra = strokePadding(), lakesVisible = !essentialOnly&&(visibility?.lakesVisible??state.layerVisibility.lakes!==false),
      riversVisible = !essentialOnly&&(visibility?.riversVisible??state.layerVisibility.rivers!==false);
    const source=selection.physicalSource;
    const key=JSON.stringify([identity,lod,aggregationLevel,essentialOnly,padding,extra,lakesVisible,riversVisible,zoomBand(source,source.meshes.rows,source.spec.riverMinZoom),selection.key]);
    return stableViewQuery(physicalPlans,key,cullAt=>{
      const plan={...physicalAssets.plan(source,{zoom:view.zoom,lod,aggregationLevel,cull:cullAt(padding),strokeCull:cullAt(padding+extra),lakesVisible,riversVisible}),essentialOnly};
      return internPlan(stablePhysicalPlans,JSON.stringify([selection.key,essentialOnly,plan.key]),plan);
    });
  }
  const territorialContext = (prepared, visibility = null, lod = currentGeometryLod(),aggregationLevel=0) => prepared.key+'|'+lod+'|'+aggregationLevel+'|'+Number(visibility?.objectsVisible??state.layerVisibility.objects!==false)+'|'+Number(visibility?.bordersVisible??bordersNeeded());
  function territorialPlan(prepared = territories, padding = 0, visibility = null, lod = currentGeometryLod(),selection=activeCatalogSelection,aggregationLevel=0) {
    syncViewPlans(); const extra = strokePadding(), objectsVisible = visibility?.objectsVisible??state.layerVisibility.objects!==false,
      boundariesVisible = visibility?.bordersVisible??bordersNeeded(), key = territorialContext(prepared,visibility,lod,aggregationLevel)+'|'+padding+'|'+extra+'|'+selection.key;
    return stableViewQuery(territoryPlans,key,cullAt=>{
    if (!objectsVisible)return internPlan(stableTerritoryPlans,key,[]);
    const selectedSlots = new Set(prepared.slots), hidden = new Set(prepared.view?.hiddenBorders??[]);
    const cull = cullAt(padding);
    const rows = territorialAssets.plan(cullAt(padding+extra), row => {
      if (row.role==='country')return (!row.bounds||cull(row.bounds))&&
        (row.historySlot!==undefined?selectedSlots.has(row.historySlot):!row.slots?.length||row.slots.some(slot => selectedSlots.has(slot)));
      if (!boundariesVisible)return false;
      return row.baseBorder&&(!row.slots?.length||row.slots.some(group => !hidden.has(group)));
    },lod,selection.territorialSource,aggregationLevel);
    if (boundariesVisible&&prepared.view)
      rows.push(...territorialAssets.planHistoryBorders(prepared.view, cullAt(padding+extra),lod,selection.territorialSource,aggregationLevel));
    return internPlan(stableTerritoryPlans,JSON.stringify([key,basePlanKey(rows)]),rows);
    });
  }
  const combinedCosts=new WeakMap();
  function activeCost(basePlan,physicalTarget){
    let costs=combinedCosts.get(basePlan);
    if(!costs){costs=new WeakMap();combinedCosts.set(basePlan,costs);}
    let cost=costs.get(physicalTarget.rows);
    if(!cost){cost=sumGlobeCosts(estimateGlobePlanCost(basePlan),estimateGlobePlanCost(physicalTarget.rows));costs.set(physicalTarget.rows,cost);}
    return cost;
  }
  function admitView(prepared,identity,visibility = null,selection=activeCatalogSelection) {
    syncViewPlans();
    const requestedLod=currentGeometryLod(),preferTarget=movingGeometry()&&framePressure;
    // Include fixed framebuffers and pinned metadata in the common budget.
    // Browser/driver memory remains estimated, never presented as an exact
    // hardware allocation count.
    const fixedBytes=historyCatalogBytes+selection.bytes+(hydroMetadata?spec.hydroMetadata.decodedBytes*2+hydroSlots.size*64:0)
      +Math.ceil((viewport?.width??0)*(viewport?.height??0)*(viewport?.dpr??1)**2*12);
    const key=JSON.stringify([territorialContext(prepared,visibility,requestedLod),identity,
      visibility?.lakesVisible??state.layerVisibility.lakes!==false,visibility?.riversVisible??state.layerVisibility.rivers!==false,
      strokePadding(),budgetTier,fixedBytes,publishedPlanRevision,selection.key,pressureRecovery.active(),preferTarget]);
    const cached=admissions.get(key);
    if(cached?.camera===camera&&cached.viewport===viewport)return cached.result;
    const probe=(lod,padding,aggregationLevel,essentialOnly)=>({
      lod,padding,aggregationLevel,essentialOnly,
      base:territorialPlan(prepared,padding,visibility,lod,selection,aggregationLevel),
      physical:physicalPlan(identity,padding,visibility,lod,selection,aggregationLevel,essentialOnly),
    });
    if(cached&&cached.probes.every(prior=>{
      const next=probe(prior.lod,prior.padding,prior.aggregationLevel,prior.essentialOnly);
      return next.base===prior.base&&next.physical===prior.physical;
    })){cached.camera=camera;cached.viewport=viewport;return cached.result;}
    const probes=[];
    const ordinaryLimits=globeActiveLimits(cacheBudget,{tier:budgetTier,otherBytes:fixedBytes});
    const build=(lod,padding=0,aggregationLevel=0,essentialOnly=false)=>{
      const candidate=probe(lod,padding,aggregationLevel,essentialOnly),{base,physical}=candidate;
      probes.push(candidate);
      const transitionBytes=estimateGlobeTransitionBytes(publishedBase?.plan,publishedPhysical?.plan.rows,base,physical.rows);
      return {base,physical,context:territorialContext(prepared,visibility,lod,aggregationLevel),cost:activeCost(base,physical),transitionBytes,aggregationLevel,essentialOnly};
    };
    const selected=chooseGlobeActivePlan({requestedLod,minLod:lodEnabled?0:GLOBE_FINE_LOD,limits:ordinaryLimits,
      aggregateLevels:lodEnabled?[1,2,3,4]:[],reserveMinimum:true,
      forceEssential:pressureRecovery.active(),preferTarget,build});
    const limits=selected.limits??ordinaryLimits;
    // Keep the existing margin prefetch only if the complete combined margin
    // (not each layer in isolation) fits the soft active workload target.
    let margin=selected;
    if (!selected.targetExceeded&&!selected.transitionReserved&&!selected.minimumReserved) {
      const padded=build(selected.lod,96,selected.aggregationLevel??0,selected.essentialOnly===true);
      if (globeCostFits(padded.cost,limits.target)&&padded.transitionBytes<=limits.transitionBytes)margin=padded;
    }
    const result={...selected,requestedLod,limits,margin,selection};
    if (admissions.size>=6&&!admissions.has(key))admissions.delete(admissions.keys().next().value);
    admissions.set(key,{result,probes,camera,viewport}); return result;
  }
  function memoCoverage(check){
    const candidates=new WeakMap();
    return (candidate,admission)=>{
      if(!candidate)return false;
      let cache=candidates.get(candidate);if(!cache){cache=new WeakMap();candidates.set(candidate,cache);}
      if(!cache.has(admission))cache.set(admission,check(candidate,admission));
      return cache.get(admission);
    };
  }
  const baseWithinAdmission=memoCoverage((candidate,admission)=>candidate.context===admission.context&&
    globeChunkSetContains(candidate.plan,admission.base)&&globeChunkSetContains(admission.margin.base,candidate.plan));
  const physicalWithinAdmission=memoCoverage((candidate,admission)=>physicalAssets.covers(candidate.plan,admission.physical)&&
    physicalAssets.covers(admission.margin.physical,candidate.plan));
  // A pending view/LOD plan may reuse only a complete, coherent pair from
  // the last published frame. Re-evaluate coverage at its actual LOD and
  // current viewport; never mix land/water tiers or historical contexts.
  function publishedCoverage(admission) {
    if (!ready||framePreserved||presentation.temporalPending()||publishedMonth!==state.timelineCursor||
        acceptedTerritories!==territories||!publishedBase||!publishedPhysical||
        publishedPhysical.spec.identity!==physical?.spec.identity)return null;
    const lod=publishedPhysical.plan.lod,aggregationLevel=publishedPhysical.plan.aggregationLevel??0;
    const context=territorialContext(territories,null,lod,aggregationLevel);
    const base=territorialPlan(territories,0,null,lod,admission.selection,aggregationLevel);
    const essentialOnly=publishedPhysical.plan.essentialOnly===true;
    const water=physicalPlan(publishedPhysical.spec.identity,0,null,lod,admission.selection,aggregationLevel,essentialOnly);
    if (publishedBase.context!==context||!globeChunkSetContains(publishedBase.plan,base)||
        !physicalAssets.covers(publishedPhysical.plan,water))return null;
    const cost=activeCost(publishedBase.plan,publishedPhysical.plan);
    let limits=admission.limits,minimumReserved=admission.minimumReserved||essentialOnly;
    if (!globeCostFits(cost,limits.hard)) {
      // A coherent published minimum frame remains available while refining.
      // Do not expand the budget of a newly requested high-detail frame.
      if (lod!==(lodEnabled?0:GLOBE_FINE_LOD))return null;
      limits=reserveGlobeMinimumLimits(limits,cost);minimumReserved=true;
    }
    return {...admission,limits,minimumReserved,lod,aggregationLevel,aggregateFallback:aggregationLevel>0,essentialOnly,context,base,physical:water,cost,
      budgetLimited:lod!==admission.requestedLod||aggregationLevel>0||essentialOnly,targetExceeded:!globeCostFits(cost,limits.target)};
  }
  function installHistoryCatalog(catalog) {
    if (historyLoaded)return;
    validateGlobeHistoryDirectory(catalog,{lodVersion:spec.lodVersion,slotCount:countryCount-baseSlots.length});
    if (catalog.physicalContexts.some(row=>row.identity===spec.physical.identity))throw Error('Duplicate base physical context');
    const index = createGlobeHistoryIndex(catalog.history, baseSlots.length, {timeline:catalog.historyTimeline,
      physicalIdentities:[spec.physical, ...catalog.physicalContexts].map(row => row.identity)});
    const keys = new Set(slotByKey.keys()), identities = catalog.historicalCountries.map(row => {
      const key = globeTerritoryKey(row.id, row.geometry), ref = normalizeObjectRef({domain:'territorial', type:'entity', id:row.id});
      if (keys.has(key)||!ref)throw Error('Invalid or duplicate historical territory identity');
      keys.add(key); return {row, key, ref};
    });
    historyDirectory=catalog;
    for (const {row, key, ref} of identities) {
      const slot = slots.length; slots.push(row); slotByKey.set(key, slot);
      labelsBySlot.push(row.label); refs.push(ref);
    }
    clearViewPlans();
    historyIndex = index; historyLoaded = true;
    historyCatalogBytes = spec.historyCatalog.decodedBytes*3;
    residency.set(historyCatalogKey, {protected:true, extraBytes:historyCatalogBytes}); residencyDirty = true;
  }
  async function ensureHistoryCatalog(signal = lifetime.signal, priority = 20) {
    if (historyLoaded)return true;
    await historyCatalogCache.read('history-catalog', async(readSignal, readPriority) => {
      const catalog = await load(spec.historyCatalog,'catalog', {signal:readSignal, priority:readPriority});
      readSignal.throwIfAborted(); installHistoryCatalog(catalog); return true;
    }, signal, {priority});
    signal?.throwIfAborted(); return historyLoaded;
  }
  const physicalDirectoryFor=identity=>identity===spec.physical.identity?spec.physical:
    historyDirectory?.physicalContexts.find(row=>row.identity===identity);
  const hasPhysicalSource=identity=>Boolean(physicalDirectoryFor(identity));
  function catalogRequest(prepared,identity,visibility=null) {
    const context=physicalDirectoryFor(identity);
    if (!context||prepared.view&&!historyDirectory)throw Error('Missing globe catalog directory');
    const padding=96+strokePadding()+32,maxLod=pressureRecovery.active()&&lodEnabled?0:Math.max(currentGeometryLod(),publishedPhysical?.plan.lod??0);
    const objectsVisible=visibility?.objectsVisible??state.layerVisibility.objects!==false;
    const bordersVisible=objectsVisible&&(visibility?.bordersVisible??bordersNeeded());
    const territoryRoles=objectsVisible?(pressureRecovery.active()?['country']:['country','outline']):[];if (bordersVisible)territoryRoles.push('border');
    const roles=['water'];
    if (!pressureRecovery.active()&&(visibility?.lakesVisible??state.layerVisibility.lakes!==false))roles.push('lake');
    if (!pressureRecovery.active()&&(visibility?.riversVisible??state.layerVisibility.rivers!==false))roles.push('river');
    const key=JSON.stringify([prepared.key,identity,!!historyDirectory,padding,maxLod,territoryRoles,roles,zoomBand(context.catalog,context.catalog.pages)]);
    return stableViewQuery(catalogRequests,key,cullAt=>{
    const cull=cullAt(padding);
    const historical=historyDirectory&&objectsVisible?selectGlobeHistoryPages(historyDirectory,prepared,{baseCount:baseSlots.length,cull}):[];
    const territorial=selectGlobeSpatialPages(spec.territorialCatalog,{cull,roles:territoryRoles,maxLod});
    const physical=selectGlobeSpatialPages(context.catalog,{cull,roles,zoom:view.zoom,maxLod});
    const pages=[...historical.map(id=>({kind:'catalog-page',id,spec:historyDirectory.pages[id].spec})),
      ...territorial.map(id=>({kind:'spatial-catalog-page',id,spec:spec.territorialCatalog.pages[id].spec})),
      ...physical.map(id=>({kind:'spatial-catalog-page',id,spec:context.catalog.pages[id].spec}))];
    return {key:JSON.stringify([identity,historical,territorial,physical]),historical,territorial,physical,context,pages};
    });
  }
  async function readCatalogPage(page,signal,priority) {
    const row=page.spec,key=page.kind+':'+row.sha256;
    return catalogPages.read(key,async(readSignal,readPriority)=>({
      value:await load(row,page.kind,{signal:readSignal,priority:readPriority}),estimatedBytes:row.decodedBytes*3,
    }),signal,{priority});
  }
  const catalogBytes=pages=>pages.reduce((sum,page)=>sum+page.spec.decodedBytes*3,0);
  const catalogPageSets=new WeakMap();
  function catalogCovers(have,needed){
    if(!have?.context||have.context.identity!==needed.context.identity)return false;
    if(have.key===needed.key)return true;
    let sets=catalogPageSets.get(have);
    if(!sets){sets=['historical','territorial','physical'].map(kind=>new Set(have[kind]));catalogPageSets.set(have,sets);}
    return ['historical','territorial','physical'].every((kind,i)=>needed[kind].every(id=>sets[i].has(id)));
  }
  async function readCatalogSelection(request,signal,priority=20,claim=null) {
    if(catalogCovers(activeCatalogSelection,request))return activeCatalogSelection;
    const bytes=catalogBytes(request.pages);
    if (bytes>cacheBudget.totalRenderBytes/4) {
      if (claim)return null;
      throw Object.assign(new RangeError('Required spatial descriptor catalog exceeds active memory allowance'),
        {code:'PL-THREE-CATALOG-BUDGET',requestedBytes:bytes});
    }
    if (claim)for (const page of request.pages)
      if (!catalogPages.has(page.kind+':'+page.spec.sha256)&&!claim(page.spec,page.kind))return null;
    const results=await Promise.all(request.pages.map(page=>readCatalogPage(page,signal,priority)));
    signal?.throwIfAborted();
    const n=request.historical.length,m=n+request.territorial.length;
    const historical=n?collectGlobeHistoryPages(historyDirectory,request.historical,results.slice(0,n).map(row=>row.value)):null;
    const territorial=collectGlobeSpatialPages(spec.territorialCatalog,request.territorial,results.slice(n,m).map(row=>row.value));
    const physical=collectGlobePhysicalPages(request.context,request.physical,results.slice(m).map(row=>row.value));
    return {...request,territorialSource:territorialAssets.createSelection(territorial,historical),
      physicalSource:physicalAssets.createDescriptor(request.context,physical),bytes};
  }
  async function prepareCatalogSelection(prepared,identity,signal,priority=20,claim=null,visibility=null) {
    for (;;) {
      const request=catalogRequest(prepared,identity,visibility),selection=await readCatalogSelection(request,signal,priority,claim);
      signal.throwIfAborted();
      if (!selection||catalogCovers(selection,catalogRequest(prepared,identity,visibility)))return selection;
      if (claim)return null;
    }
  }
  function activateCatalogSelection(selection) {
    if (selection===activeCatalogSelection)return;
    activeCatalogSelection=selection;
    // The indexed active selection owns its metadata independently of the
    // reclaimable decoded page cache. Conservatively charge both lifetimes.
    if (selection.bytes)residency.set(activeCatalogKey,{protected:true,extraBytes:selection.bytes});
    else residency.remove(activeCatalogKey);
    residencyDirty=true;clearViewPlans();lastAdmission=null;outlinePlanDirty=true;riverCamera=null;
  }
  function currentCatalogSelection(prepared,identity) {
    const request=catalogRequest(prepared,identity);
    return catalogCovers(activeCatalogSelection,request)?activeCatalogSelection:null;
  }
  function ensureViewportCatalog(prepared,identity) {
    const request=catalogRequest(prepared,identity);
    if(catalogCovers(activeCatalogSelection,request)){
      // A smaller camera footprint is already covered. Do not rebuild the
      // descriptor hierarchy or cancel a useful adjacent-page request.
      return activeCatalogSelection;
    }
    if(catalogViewRequest&&catalogCovers(catalogViewRequest,request))return null;
    const controller=startRequest('catalog-view'),epoch=generation;
    catalogViewKey=request.key;catalogViewRequest=request;
    readCatalogSelection(request,controller.signal).then(selection=>{
      if (!requestCurrent('catalog-view',controller)||generation!==epoch)return;
      if(physical){const needed=catalogRequest(territories,physical.spec.identity);
        if(!catalogCovers(activeCatalogSelection,needed)&&catalogCovers(selection,needed))activateCatalogSelection(selection);}
      invalidate('three-catalog-pages-ready');
    }).catch(cause=>{
      if (!requestCurrent('catalog-view',controller)||generation!==epoch)return;
      if (physical&&catalogCovers(request,catalogRequest(territories,physical.spec.identity))&&!catalogCovers(activeCatalogSelection,catalogRequest(territories,physical.spec.identity))) {
        if (!recoverGeometryPressure(cause))failMapPreparation(cause);
      }
      else invalidate('three-catalog-pages-superseded');
    }).finally(()=>{
      if (requestScopes.get('catalog-view')===controller)catalogViewKey=catalogViewRequest=null;
      controller.abort();finishRequest('catalog-view',controller);
    });
    return null;
  }
  function clearDetailCatalog() {
    cancelRequest('detail-catalog');detailCatalogPendingKey=detailCatalogFailedKey=null;
    if (detailCatalogSelection) {detailCatalogSelection=null;residency.remove(detailCatalogKey);residencyDirty=true;}
  }
  function detailCatalogRequest(context,lod) {
    const ids=selectGlobeSpatialPages(context.catalog,{cull:viewCull(strokePadding()),roles:['detail'],zoom:view.zoom,lod});
    const ranked=ids.map(id=>({kind:'spatial-catalog-page',id,spec:context.catalog.pages[id].spec,
      bounds:context.catalog.pages[id].bounds})).sort((a,b)=>optionalDistance(a)-optionalDistance(b));
    const pages=[];let bytes=0;
    for (const page of ranked) {
      const cost=page.spec.decodedBytes*3;
      if (bytes+cost>cacheBudget.neighborBytes)continue;
      pages.push(page);bytes+=cost;
    }
    pages.sort((a,b)=>a.id-b.id);
    return {context,pages,ids:pages.map(page=>page.id),bytes,omitted:ids.length-pages.length,
      key:JSON.stringify([context.identity,lod,pages.map(page=>page.id)])};
  }
  function ensureDetailCatalog(request) {
    if (!request) {clearDetailCatalog();return null;}
    if (detailCatalogSelection?.key===request.key) {
      if (detailCatalogPendingKey!==null) {cancelRequest('detail-catalog');detailCatalogPendingKey=null;}
      return detailCatalogSelection;
    }
    if (detailCatalogPendingKey===request.key||detailCatalogFailedKey===request.key)return null;
    clearDetailCatalog();
    if (!request.pages.length) {
      detailCatalogSelection={...request,index:physicalAssets.createDetailDescriptor([])};
      return detailCatalogSelection;
    }
    const controller=startRequest('detail-catalog'),epoch=generation;
    detailCatalogPendingKey=request.key;
    Promise.all(request.pages.map(page=>readCatalogPage(page,controller.signal,5))).then(results=>{
      if (!requestCurrent('detail-catalog',controller)||generation!==epoch)return;
      const rows=collectGlobePhysicalPages(request.context,request.ids,results.map(row=>row.value));
      detailCatalogSelection={...request,index:physicalAssets.createDetailDescriptor(rows)};
      residency.set(detailCatalogKey,{protected:true,extraBytes:request.bytes});residencyDirty=true;
      invalidate('three-detail-catalog-ready');
    }).catch(cause=>{
      if (!requestCurrent('detail-catalog',controller)||generation!==epoch)return;
      detailCatalogFailedKey=request.key;
      deps.feedback.reportOperationError(cause,'상세 하천 카탈로그를 불러오지 못했습니다.','PL-THREE-DETAIL-CATALOG');
    }).finally(()=>{
      if (requestScopes.get('detail-catalog')===controller)detailCatalogPendingKey=null;
      controller.abort();finishRequest('detail-catalog',controller);
    });
    return null;
  }
  const basePlanKey = rows => {let key = planKeys.get(rows); if (key===undefined) {key = globeChunkPlanKey(rows); planKeys.set(rows, key);}return key;};
  function initialize() {
    if (pending)return pending;
    pending = (async() => {
      notify('loading','지도 불러오는 중');
      const context = canvas.getContext('webgl2', {alpha:false, antialias:true});
      if (!context) {unsupported = true; throw Error('Three.js requires WebGL2');}
      const threeUrl = new URL(spec.moduleUrl, document.baseURI);
      const [THREE, restored] = await Promise.all([import(threeUrl.href), initialCamera]);
      lifetime.signal.throwIfAborted();
      const palette = paint.initializePalette();
      surface = createThreeGlobeSurface(THREE, {canvas, context, palette, countryCount, baseCountryCount:baseSlots.length, hydroCount:spec.hydroCount, initialLandMask:spec.initialLandMask, cacheBudget, residency, workScheduler,
        onOptionalError:(kind,cause)=>disableOptionalResource(kind,cause),
        onLabelReady:() => invalidate('three-label-sdf-ready'), onLabelError:(cause, {terminal = false} = {}) => deps.feedback.reportOperationError(cause, terminal?'지도 지명 SDF 계산에 실패하여 자동 재시도를 중단했습니다.':'지도 지명 SDF Worker를 사용할 수 없어 로컬 계산으로 전환했습니다.',terminal?'PL-THREE-SDF-002':'PL-THREE-SDF-001'), packets:{
        borderGroupCount:spec.borderOwners.length,
      }});
      // Each resident detail packet has a CPU copy and one GPU copy of its arrays.
      riverDetail = createGlobeRiverDetail({byteBudget:cacheBudget.hydroBytes,
        load:physicalAssets.readDetail,
        attach:surface.attachRiverDetail,deferGpuAttach:true,residency, invalidate:() => {residencyDirty = true; invalidate('three-river-detail');},
        onError:cause => deps.feedback.reportOperationError(cause,'상세 하천을 불러오지 못했습니다.','PL-THREE-RIVER-001'),
      });
      refreshHydroLedger = residency.register(() => hydroMetadata?[{protected:true, extraBytes:Math.max(0, Number(spec.hydroMetadata.decodedBytes)||0)*2+hydroSlots.size*64}]:[]);
      verifyLayout(); if (restored)syncCameraFromState(restored); else fitWorld();
      // Launch optional visible lines independently of the required land/water plan.
      // Required land, border and water reservations are made first by the
      // temporal/view plan. Graticule starts on the first eligible render.
      loaded = true;
      invalidate('three-initial-globe');
      return true;
    })(); pending.catch (failMapPreparation); return pending;
  }
  function verifyLayout() {
    if (!surface)return;
    const width = host.clientWidth, height = host.clientHeight, dpr = globeRenderPixelRatio(cacheBudget,width,height,window.devicePixelRatio), safe = readSafeInsets();
    if (!width||!height)return;
    const next = {width, height, dpr, ...safe};
    if (viewport&&Object.keys(next).every(key => viewport[key]===next[key]))return;
    if (!viewport||viewport.width!==width||viewport.height!==height||viewport.dpr!==dpr)surface.resize(width, height, dpr);
    viewport = next; camera = createGlobeCamera(view, viewport);
  }
  function syncCameraFromState(next = state.view) {
    if (!viewport)return;
    setCamera(createGlobeCamera(copyCamera(next, view), viewport));
    if (loaded&&!input.isMoving())deps.domains.renderingDomain.invalidateViewport('three-camera-jump');
  }
  function worldFit() {
    const {width, height, left = 0, right = 0, top = 0, bottom = 0} = viewport, focal = height*1.5;
    const radius = Math.min(width-left-right, height-top-bottom)*0.43;
    const distance = Math.hypot(1, focal/Math.max(radius,1))-1;
    return {center:[15, 12], zoom:Math.log2(2*Math.PI*focal/(512*distance)),bearing:0,pitch:0,roll:0};
  }
  function fitWorld() {if (!viewport)return false; syncCameraFromState(worldFit()); onWorldFitChange(); return true;}
  function fitMapBounds(bounds) {
    if (!viewport)return false;
    const [[west, south], [east, north]] = bounds, longitudeWidth = east>=west?east-west:east+360-west;
    const extent = Math.max(longitudeWidth, north-south);
    syncCameraFromState({center:[west+longitudeWidth/2,(south+north)/2],zoom:extent?Math.log2(Math.min(viewport.width,viewport.height)*0.65*360/(512*extent)):view.zoom});
    return true;
  }
  function fitGeometry(feature) {
    const boxes = [];
    const visit = row => {if (row?.type==='FeatureCollection')row.features.forEach(visit); else if (row?.type==='Feature')visit(row.geometry);
      else if (row?.type==='GeometryCollection')row.geometries.forEach(visit); else if (row?.coordinates)boxes.push(coordinateBounds(row.coordinates));};
    visit(feature);
    const valid = boxes.filter(box => box.every(Number.isFinite));
    return Boolean(valid.length)&&fitMapBounds([[Math.min(...valid.map(box => box[0])), Math.min(...valid.map(box => box[1]))],
      [Math.max(...valid.map(box => box[2])), Math.max(...valid.map(box => box[3]))]]);
  }
  // Keep the published resources preferred over an unpublished margin plan
  // so an unchanged date does not replace GPU groups or repeat packet reads.
  const reuseTerritories = admission => reuseGlobeTerritorialCoverage(admission.context,admission.base,
    ...[publishedBase,basePrepared].filter(candidate=>baseWithinAdmission(candidate,admission)));
  const reusePhysical = admission => reuseGlobePhysicalCoverage(admission.physical,physicalAssets.covers,
    ...[publishedPhysical,physical].filter(candidate=>physicalWithinAdmission(candidate,admission)));
  async function requirePhysicalSource(month, identity, signal) {
    if (!hasPhysicalSource(identity))await ensureHistoryCatalog(signal);
    if (!hasPhysicalSource(identity))
      throw Object.assign(Error(`${month}에 준비된 Three.js 물리 지도가 없습니다.`), {code:'PL-THREE-MONTH'});
    return identity;
  }
  // Resolve the physical source independently of Core/territorial references.
  // Actual packet downloads wait for the joint active-plan admission below.
  async function preparePhysicalContext(month, {isCurrent = () => true} = {}) {
    const controller=startRequest('physical-prefetch');
    try {
      await initialize();
      if (!requestCurrent('physical-prefetch',controller)||!isCurrent())throw new DOMException('Physical preparation superseded','AbortError');
      const identity=await requirePhysicalSource(month,deps.physicalResources.physicalSourceIdentityAtMonth(month),controller.signal);
      if (!requestCurrent('physical-prefetch',controller)||!isCurrent())throw new DOMException('Physical preparation superseded','AbortError');
      return identity;
    }finally {controller.abort();finishRequest('physical-prefetch',controller);}
  }
  async function requireTerritorialGeometry(month, references, signal = lifetime.signal) {
    const find = () => {
      const active = [];
      for (const [id, reference] of references) {
        const slot = slotByKey.get(globeTerritoryKey(id, reference));
        if (slot===undefined||!reference||(reference.contentSha256!==undefined&&reference.contentSha256!==slots[slot].geometry.contentSha256))return null;
        active.push(slot);
      }
      return historyIndex.find(active.sort((a, b) => a-b));
    };
    let match = find();
    if (!match&&!historyLoaded) {await ensureHistoryCatalog(signal); match = find();}
    if (!match)throw Object.assign(Error(`${month}에 준비된 Three.js 영토 형상이 없습니다.`), {code:'PL-THREE-IDENTITY'});
    return match;
  }
  function featureRefs(rows) {return new Map(rows.map(row => [String(row.id), featureGeometryReference(row)]));}
  let retainedTerritoryPlans=[],retainedPhysicalPlans=[];
  function retainCpuResources() {
    if(disposed)return;
    const territorial=[prefetchTerritoryPlan,basePrepared?.plan,basePreparing,publishedBase?.plan].filter(Boolean);
    const water=[prefetchPhysical,visiblePhysicalPlan,physical?.plan,publishedPhysical?.plan].filter(Boolean);
    const same=(a,b)=>a.length===b.length&&a.every((row,i)=>row===b[i]);
    if(!same(retainedTerritoryPlans,territorial)){retainedTerritoryPlans=territorial;territorialAssets.retain(territorial);residencyDirty=true;}
    if(!same(retainedPhysicalPlans,water)){retainedPhysicalPlans=water;physicalAssets.retain(water);residencyDirty=true;}
  }
  // Warm only verified neighboring geometry/physical states after a
  // committed stable frame. No speculative result changes the active scene.
  function scheduleNeighborPrefetch(month) {
    if (disposed||lost||input.isMoving()||framePreserved||presentation.temporalPending()||!ready||basePreparing||visiblePhysicalPlan||catalogViewKey!==null||!physical||pressureRecovery.active()||lastAdmission?.targetExceeded||lastAdmission?.transitionReserved||lastAdmission?.lod!==publishedPhysical?.plan.lod||residency.pressure().protectedBytes>cacheBudget.totalRenderBytes*.75)return;
    const interval = historyLoaded?historyIndex.intervalKey(month):'catalog';
    const key = interval+'|'+Math.sign(monthDirection)+'|'+basePlanKey(basePrepared?.plan??[])+'|'+physical.plan.key;
    if (neighborKey.has(key)||neighborTimer!==null||neighborIdleOff||requestScopes.has('neighbor-prefetch'))return;
    const keyClaim = neighborKey.claim(key);
    const epoch = generation;
    const valid = () => !disposed&&!lost&&!input.isMoving()&&!framePreserved&&!presentation.temporalPending()&&generation===epoch&&ready&&
      (!historyLoaded||historyIndex.intervalKey(state.timelineCursor)===interval||interval==='catalog');
    const begin = () => {
      neighborTimer = null;
      if (!valid()) {neighborKey.clear(keyClaim); return;}
      const gate = loadGate.stats();
      if (gate.active||gate.queued||gate.reservedBytes) {
        neighborStats.idleWaits++;
        neighborIdleOff = loadGate.onIdle(() => {
          const off = neighborIdleOff; neighborIdleOff = null; off?.();
          if (!valid()) {neighborKey.clear(keyClaim); return;}
          neighborTimer = setTimeout(begin, 100);
        });
        return;
      }
      const controller = startRequest('neighbor-prefetch'), signal = controller.signal;
      let remaining = Math.min(24*1024*1024, Math.floor(cacheBudget.pendingBytes/2));
      const holdBytes = cacheBudget.neighborBytes;
      const claim = (row, kind = 'mesh') => {
        if (!requestCurrent('neighbor-prefetch', controller)||!valid())return false;
        const bytes = estimateGlobeWorkingBytes(row, kind);
        if (bytes>remaining)return false;
        remaining-=bytes; neighborStats.claimedBytes+=bytes; return true;
      };
      neighborStats.runs++;
      let completed = false;
      (async() => {
        if (!historyLoaded) {
          const catalogEstimate = estimateGlobeWorkingBytes(spec.historyCatalog,'catalog');
          // Catalog acquisition is independently bounded; a large one is
          // deliberately left to a required history request.
          if (catalogEstimate>cacheBudget.pendingBytes/2) {completed = true; return;}
          neighborStats.claimedBytes+=catalogEstimate;
          await ensureHistoryCatalog(signal, -15);
        }
        const targets = historyIndex.neighbors(state.timelineCursor, monthDirection);
        // Hold a bounded portion of each cache against ordinary local LRU,
        // but leave speculative results reclaimable by the global budget.
        const territorialHold = Math.floor(holdBytes*.65), physicalHold = holdBytes-territorialHold;
        for (const target of targets) {
          signal.throwIfAborted(); if (!valid())break;
          // The nearest state in the travel direction receives most of the
          // available transfer/work budget; cached hits require no reservation.
          if (!hasPhysicalSource(target.physicalIdentity))continue;
          let admitted;
          try {
            const selection=await prepareCatalogSelection(target.territories,target.physicalIdentity,signal,-20,claim);
            if (!selection||!valid())continue;
            admitted=admitView(target.territories,target.physicalIdentity,null,selection);
          }
          catch (cause) {if (cause.code==='PL-THREE-ACTIVE-BUDGET')continue;throw cause;}
          await territorialAssets.warm(admitted.base,{signal,priority:-20,claim,holdBytes:territorialHold});
          await physicalAssets.warm(admitted.physical,{signal,priority:-20,claim,holdBytes:physicalHold});
          if (remaining<=0)break;
        }
        if (requestCurrent('neighbor-prefetch', controller)&&valid()) {residency.trim(); neighborStats.completed++; completed = true;}
      })().catch (cause => {if (cause?.memoryPressure)neighborStats.pressureSkips++;})
        .finally(() => {
          const current = requestCurrent('neighbor-prefetch', controller)&&valid();
          finishRequest('neighbor-prefetch', controller);
          // Failed or superseded preparation must not certify an interval,
          // including when the catalog was loaded before a later failure.
          if (!current||!completed)neighborKey.clear(keyClaim);
          else if (historyLoaded&&interval==='catalog') {
            neighborKey.complete(keyClaim, historyIndex.intervalKey(state.timelineCursor)+'|'+Math.sign(monthDirection)+'|'+basePlanKey(basePrepared?.plan??[])+'|'+physical.plan.key);
          }else neighborKey.complete(keyClaim);
        });
    };
    neighborTimer = setTimeout(begin, 180);
  }
  function releasePreparedStartupResources() {
    for (const name of ['country-prefetch','physical-prefetch'])cancelRequest(name);
    prefetchTerritoryPlan = null; prefetchPhysical = null;
    retainCpuResources();
  }
  async function prepareDatedTerritories(month,references,options={}) {
    const epoch=generation;
    try {return await prepareDatedTerritoriesOnce(month,references,options);}
    catch (cause) {
      if (epoch!==generation||options.isCurrent?.()===false||!recoverGeometryPressure(cause))throw cause;
      return prepareDatedTerritoriesOnce(month,references,options);
    }
  }
  async function prepareDatedTerritoriesOnce(month, references, {isCurrent = () => true, includeAllObjects = false} = {}) {
    const controller = startRequest('country-prefetch');
    let plan, physicalTarget;
    try {
      // Establish the initial camera/viewport before spatially selecting the
      // startup chunks; a null camera would otherwise admit the whole catalog.
      await initialize();
      if (!requestCurrent('country-prefetch', controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const [prepared,identity]=await Promise.all([
        requireTerritorialGeometry(month,references,controller.signal),
        requirePhysicalSource(month,deps.physicalResources.physicalSourceIdentityAtMonth(month),controller.signal),
      ]);
      if (!requestCurrent('country-prefetch', controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const visibility=includeAllObjects?{objectsVisible:true,bordersVisible:true,lakesVisible:true,riversVisible:true}:null;
      const selection=await prepareCatalogSelection(prepared,identity,controller.signal,20,null,visibility);
      if (!requestCurrent('country-prefetch',controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const admission=admitView(prepared,identity,visibility,selection);
      plan=admission.base;physicalTarget=admission.physical;
      const baseHit=reuseTerritories(admission),physicalHit=reusePhysical(admission);
      if (baseHit)temporalReuse.countryPreparationsSkipped++;
      if (physicalHit)temporalReuse.physicalPreparationsSkipped++;
      prefetchTerritoryPlan=plan;prefetchPhysical=physicalTarget;retainCpuResources();
      // Both geometry owners may now load concurrently within the same
      // admitted precision and combined active-work budget.
      await Promise.all([
        baseHit??territorialAssets.prepare(plan,{signal:controller.signal}),
        physicalHit??physicalAssets.prepare(physicalTarget,{signal:controller.signal}),
      ]);
      if (!requestCurrent('country-prefetch', controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      return true;
    }catch (error) {
      if (requestCurrent('country-prefetch',controller)) {
        if (prefetchTerritoryPlan===plan)prefetchTerritoryPlan=null;
        if (prefetchPhysical===physicalTarget)prefetchPhysical=null;
        retainCpuResources();
      }
      throw error;
    }finally {controller.abort(); finishRequest('country-prefetch', controller);}
  }
  let territorialRequest = 0;
  async function setTerritorialFeatures(rows,options={}) {
    const epoch=generation,month=state.timelineCursor;
    try {return await setTerritorialFeaturesOnce(rows,options);}
    catch (cause) {
      if (epoch!==generation||month!==state.timelineCursor||!recoverGeometryPressure(cause))throw cause;
      return setTerritorialFeaturesOnce(rows,options);
    }
  }
  async function setTerritorialFeaturesOnce(rows, {sourceRows = rows} = {}) {
    cancelNeighborPrefetch();
    const request = ++territorialRequest, requestGeneration = generation;
    const month = state.timelineCursor;
    const controller = startRequest('territory-apply');
    try {
      const [identity, prepared] = await Promise.all([
        requirePhysicalSource(month, deps.physicalResources.physicalSourceIdentity, controller.signal),
        requireTerritorialGeometry(month, featureRefs(rows), controller.signal),
      ]);
      if (!requestCurrent('territory-apply', controller)||requestGeneration!==generation||month!==state.timelineCursor)return false;
      const selection=await prepareCatalogSelection(prepared,identity,controller.signal);
      if (!requestCurrent('territory-apply',controller)||requestGeneration!==generation||month!==state.timelineCursor)return false;
      const admission=admitView(prepared,identity,null,selection),target=admission.physical,baseTarget=admission.base,context=admission.context;
      const oldPhysical = requestScopes.get('physical-view'), oldBase = requestScopes.get('base-view');
      const reusedBase = reuseTerritories(admission), reusedPhysical = reusePhysical(admission);
      const unchangedGeometry = Boolean(ready&&features&&prepared.key===acceptedTerritories.key&&
        reusedBase===publishedBase&&reusedPhysical===publishedPhysical&&reusedBase&&reusedPhysical);
      visiblePhysicalPlan = null; basePreparing = reusedBase?null:baseTarget; baseFailures.clear(); physicalFailures.clear();
      let nextBase = reusedBase, nextPhysical = reusedPhysical;
      if (!reusedBase||!reusedPhysical) {
        prefetchTerritoryPlan = reusedBase?.plan??baseTarget; prefetchPhysical = reusedPhysical?.plan??target;
        retainCpuResources();
        const nextBaseTask = reusedBase??territorialAssets.prepare(baseTarget, {signal:controller.signal}).then(parts => ({plan:baseTarget, parts, context}));
        const nextPhysicalTask = reusedPhysical??physicalAssets.prepare(target, {signal:controller.signal});
        if (oldPhysical&&oldPhysical===requestScopes.get('physical-view'))cancelRequest('physical-view');
        if (oldBase&&oldBase===requestScopes.get('base-view'))cancelRequest('base-view');
        [nextPhysical, nextBase] = await Promise.all([nextPhysicalTask, nextBaseTask]);
      }else {
        if (oldPhysical&&oldPhysical===requestScopes.get('physical-view'))cancelRequest('physical-view');
        if (oldBase&&oldBase===requestScopes.get('base-view'))cancelRequest('base-view');
      }
      if (!requestCurrent('territory-apply', controller)||request!==territorialRequest||requestGeneration!==generation||month!==state.timelineCursor)return false;
      activateCatalogSelection(selection);
      if (unchangedGeometry)temporalReuse.unchangedGeometryTransitions++;
      // Even the reuse path must apply the accepted Core property changes,
      // including dated names, territorial visibility and paint.
      const delta = temporalInputs.advance(sourceRows, month);
      const previousSlots = activeSlots, geometryChanged = prepared.key!==territories.key||!features;
      if (geometryChanged) {
        paint.markCountryRoles(); outlinePlanDirty = true;
        territories = prepared; activeSlots = new Set(prepared.slots);
        activeSlotByKey = new Map(prepared.slots.map(slot => [refs[slot].key, slot])); pickingChanged = true;
        for (const slot of previousSlots)if (!activeSlots.has(slot)) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
        for (const slot of activeSlots)if (!previousSlots.has(slot)) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
      }
      if (basePrepared!==nextBase) {basePrepared = nextBase; pickingChanged = true;}
      if (physical!==nextPhysical) {physical = nextPhysical; paint.markHydroInputs();}
      if (!features||geometryChanged)features = new Map(rows.map(row => [String(row.id), row]));
      else for (const id of delta.changedIds) {
        const row = temporalInputs.get(id);
        if (row?.properties?.entityKind==='general')features.set(id, row); else features.delete(id);
      }
      for (const id of delta.dirtyIds) {
        const key = normalizeObjectRef({domain:'territorial', type:'entity', id}).key, slot = activeSlotByKey.get(key);
        if (slot!==undefined) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
      }
      if (delta.first) {paint.markCountryBase(); labelContent.invalidate({places:false});}
      if (delta.dirtyIds.size||paint.pendingCountrySlots())paint.markCountryRoles();
      paint.markHydroRoles();
      temporalStats = {unchangedGeometry, reusedTerritories:!!reusedBase, reusedPhysical:!!reusedPhysical,
        examinedRows:delta.examined, receipt:delta.receipt, changedRows:delta.changedIds.size, dirtyPaintSlots:paint.pendingCountrySlots(), dirtyCountryLabels:labelContent.pendingCountrySlots()};
      labelContent.invalidate({countries:false}); return true;
    }catch (error) {
      if (controller.signal.aborted)return false;
      throw error;
    }finally {
      if (requestScopes.get('territory-apply')===controller) {
        prefetchTerritoryPlan = null; prefetchPhysical = null; basePreparing = null; retainCpuResources();
      }
      controller.abort(); finishRequest('territory-apply', controller);
    }
  }
  function ensureVisibleBase(admission, retainedCoverage = null) {
    const required=admission.base,context=admission.context;
    const covered=baseWithinAdmission(basePrepared,admission);
    if (covered&&(!ready||framePreserved||presentation.temporalPending()))return true;
    // During motion, keep common requests and warm a margin rather than
    // waiting until the next missing chunk enters the viewport.
    const target = covered?admission.margin.base:required, key = context+'|'+basePlanKey(target);
    if (covered&&basePlanKey(basePrepared.plan)===basePlanKey(target)) {
      baseFailures.clear();
      if (basePreparing&&!requestScopes.has('territory-apply')) {cancelRequest('base-view'); basePreparing = null; retainCpuResources();}
      return true;
    }
    if (basePreparing&&basePlanKey(basePreparing)===basePlanKey(target)&&(!covered?baseJobRequired:true))return covered;
    if (!baseFailures.allow(key, !covered&&!retainedCoverage))return covered;
    const controller = startRequest('base-view'), expectedGeneration = generation, expectedTerritories = territories;
    basePreparing = target; baseJobRequired = !covered; retainCpuResources();
    territorialAssets.prepare(target, {signal:controller.signal, priority:covered?5:20}).then(parts => {
      if (!requestCurrent('base-view', controller)||generation!==expectedGeneration||territories!==expectedTerritories)return;
      basePrepared = {plan:target, parts, context}; baseFailures.clear(); pickingChanged = true; invalidate('three-territory-chunks-ready');
    }).catch (error => {
      if (!requestCurrent('base-view', controller))return;
      let current;
      try {const selection=physical&&currentCatalogSelection(territories,physical.spec.identity);current=selection&&admitView(territories,physical.spec.identity,null,selection);}catch {invalidate('three-active-budget-recheck');return;}
      const sameRequired=current&&context===current.context&&basePlanKey(current.base)===basePlanKey(target);
      const requiredFailure=!covered&&sameRequired&&!publishedCoverage(current);
      const failure = baseFailures.fail(key, requiredFailure, error);
      if (!covered&&sameRequired&&isGlobeMemoryPressure(error)&&recoverGeometryPressure(error))return;
      if (requiredFailure)failMapPreparation(error);
      else if (current&&!sameRequired&&!baseWithinAdmission(basePrepared,current))invalidate('three-required-territory-retry');
      else if (failure==='permanent')deps.feedback.reportOperationError(error,'추가 영토·국경선 형상을 불러오지 못했습니다.','PL-THREE-BASE-CHUNK-001');
    }).finally(() => {
      if (requestScopes.get('base-view')===controller) {basePreparing = null; retainCpuResources();}
      controller.abort(); finishRequest('base-view', controller);
    });
    return covered;
  }
  function ensureVisiblePhysical(admission, retainedCoverage = null) {
    if (!physical)return false;
    const required=admission.physical,covered=physicalWithinAdmission(physical,admission);
    if (covered&&(!ready||framePreserved||presentation.temporalPending()))return true;
    const target = covered?admission.margin.physical:required;
    if (physical.plan.key===target.key) {
      physicalFailures.clear();
      if (visiblePhysicalPlan) {cancelRequest('physical-view'); visiblePhysicalPlan = null; retainCpuResources();}
      return true;
    }
    if (visiblePhysicalPlan?.key===target.key&&(!covered?physicalJobRequired:true))return covered;
    if (!physicalFailures.allow(target.key, !covered&&!retainedCoverage))return covered;
    const controller = startRequest('physical-view'), requestedGeneration = generation;
    visiblePhysicalPlan = target; physicalJobRequired = !covered; retainCpuResources();
    physicalAssets.prepare(target, {signal:controller.signal, priority:covered?5:20}).then(next => {
      if (!requestCurrent('physical-view', controller)||generation!==requestedGeneration||physical?.spec.identity!==target.spec.identity)return;
      physical = next; physicalFailures.clear(); paint.markHydroStyle(); pickingChanged = true; invalidate('three-physical-chunks-ready');
    }).catch (error => {
      if (!requestCurrent('physical-view', controller))return;
      let current;
      try {const selection=physical&&currentCatalogSelection(territories,physical.spec.identity);current=selection&&admitView(territories,physical.spec.identity,null,selection);}catch {invalidate('three-active-budget-recheck');return;}
      const sameRequired=current?.physical.key===target.key;
      const requiredFailure=!covered&&sameRequired&&!publishedCoverage(current);
      const failure = physicalFailures.fail(target.key, requiredFailure, error);
      if (!covered&&sameRequired&&isGlobeMemoryPressure(error)&&recoverGeometryPressure(error))return;
      if (requiredFailure)failMapPreparation(error);
      else if (current&&!sameRequired&&!physicalWithinAdmission(physical,current))invalidate('three-required-physical-retry');
      else if (failure==='permanent')deps.feedback.reportOperationError(error,'추가 수계 형상을 불러오지 못했습니다.','PL-THREE-HYDRO-TIER-001');
    }).finally(() => {
      if (requestScopes.get('physical-view')===controller) {visiblePhysicalPlan = null; retainCpuResources();}
      controller.abort(); finishRequest('physical-view', controller);
    });
    return covered;
  }
  function ensureLineLayer(name, wanted, has, install, row, label) {
    surface.setLayerVisibility(name, wanted);
    if (!wanted) {cancelRequest(name); failedLineLayers.delete(name); return true;}
    if (has())return true;
    if (failedLineLayers.has(name)||requestScopes.has(name))return false;
    const controller = startRequest(name);
    load(row,'stroke', {phase:'background', priority:5, label, signal:controller.signal}).then(packet => {
      if (!requestCurrent(name, controller))return;
      install(packet); invalidate('three-'+name+'-ready');
    }).catch (error => {
      if (!requestCurrent(name, controller))return;
      failedLineLayers.add(name);
      if (!error?.memoryPressure)deps.feedback.reportOperationError(error, label+'을 불러오지 못했습니다.','PL-THREE-LINE-LAYER-001');
    }).finally(() => finishRequest(name, controller));
    return false;
  }
  function labelsNeeded() {
    return view.zoom>=COUNTRY_LABEL_MIN_ZOOM&&territorialNamesVisible(state)||view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR&&state.layerVisibility.labels!==false;
  }
  function ensureLabelFont(wanted = labelsNeeded()) {
    if (wanted!==lastLabelsNeeded) {lastLabelsNeeded = wanted; labelContent.invalidate({countries:false});}
    if (!wanted||fontReady)return true;
    if (fontPending||fontFailed)return false;
    fontPending = Promise.all([document.fonts.load('800 56px "Pretendard Variable"','대한민국'), document.fonts.load('600 56px "Pretendard Variable"','대한민국')]).then(() => {
      if (disposed)return;
      fontReady = true; labelContent.invalidate({countries:false}); invalidate('three-label-font-ready');
    }).catch (error => {
      if (disposed)return;
      fontFailed = true;
      deps.feedback.reportOperationError(error,'지도 글꼴을 불러오지 못했습니다.','PL-THREE-FONT-001');
    }).finally(() => {fontPending = null;});
    return false;
  }
  function optionalDistance(row) {
    const bounds=row.bounds,eye=camera.frame.eye;
    return bounds?eye.reduce((sum,value,axis)=>sum+(value-(bounds[axis]+bounds[axis+3])/2)**2,0):Infinity;
  }
  function requestOutlines(admission,requiredCost,allowOptional) {
    if (!ready||!camera||!surface)return emptyGlobeCost();
    const lod=admission.lod,key=JSON.stringify([requiredCost,admission.limits.optional,allowOptional]);
    if (lastOutlineCamera!==camera||lastOutlineLod!==lod||outlinePlanDirty||outlineBudgetKey!==key) {
      const cull = viewCull(strokePadding()+32), targets = new Map();
      const roleStyles = paint.roleStyles();
      for (const [slot, code] of paint.countryRoles()) {
        if (!(roleStyles[code]?.width>0&&roleStyles[code]?.alpha>0))continue;
        for (const descriptor of territorialAssets.outlineDescriptors(slot,lod,admission.selection.territorialSource)) {
          if (descriptor.bounds&&!cull(descriptor.bounds))continue;
          let target = targets.get(descriptor.key);
          if (!target) {target = {descriptor, roles:new Map()}; targets.set(descriptor.key, target);}
          target.roles.set(slot, code);
        }
      }
      const ranked=[...targets.values()].sort((a,b)=>Math.max(...b.roles.values())-Math.max(...a.roles.values())||
        optionalDistance(a.descriptor)-optionalDistance(b.descriptor));
      const admitted=admitGlobeOptional(allowOptional?ranked.map(row=>row.descriptor):[],{required:requiredCost,limits:admission.limits});
      const kept=new Set(admitted.rows.map(row=>row.key));
      outlineBudgetCost=admitted.cost;outlineBudgetOmitted=targets.size-kept.size;outlineBudgetKey=key;
      for (const id of targets.keys())if (!kept.has(id))targets.delete(id);
      const changed = targets.size!==outlineTargets.size||[...targets].some(([key, row]) => {
        const previous = outlineTargets.get(key);
        return !previous||previous.roles.size!==row.roles.size||[...row.roles].some(([slot, code]) => previous.roles.get(slot)!==code);
      });
      if (changed) {
        for (const key of outlineFailed)if (!targets.has(key))outlineFailed.delete(key);
        outlineTargets = targets; outlinePaintDirty = true;
      }
      lastOutlineCamera = camera; lastOutlineLod=lod; outlinePlanDirty = false; outlineStats.outlinePlans++;
      for (const [key, controller] of pendingOutlines)if (!outlineTargets.has(key)) {pendingOutlines.delete(key); controller.abort();}
      for (const [key, {descriptor}] of outlineTargets) {
        if (pendingOutlines.has(key)||surface.hasOutlines(key)||outlineFailed.has(key))continue;
        const controller = new AbortController(); pendingOutlines.set(key, controller); outlineStats.outlineDownloads++;
        territorialAssets.loadOutlines(descriptor, controller.signal).then(data => {
          if (disposed||controller.signal.aborted||pendingOutlines.get(key)!==controller||!outlineTargets.has(key))return;
          surface.installOutlines(key, data, descriptor); outlinePaintDirty = true; invalidate('three-outlines-ready');
        }).catch (cause => {
          if (disposed||controller.signal.aborted)return;
          outlineFailed.add(key);
          if (!cause?.memoryPressure)deps.feedback.reportOperationError(cause,'선택 윤곽선을 불러오지 못했습니다.','PL-THREE-OUTLINE-001');
        }).finally(() => {if (pendingOutlines.get(key)===controller)pendingOutlines.delete(key);});
      }
    }
    if (outlinePaintDirty) {
      surface.setOutlinePaint(new Map([...outlineTargets].map(([key, row]) => [key, row.roles])), paint.roleStyles(), paint.outlineColor());
      outlinePaintDirty = false;
    }
    return outlineBudgetCost;
  }
  function syncPresentationInputs(force = false) {
    const next = readPresentationInputs(state, deps.preferences.userPreferences, {force}), old = presentationInputs;
    presentationInputs = next;
    if (!old||old.objects!==next.objects||old.colors!==next.colors||old.objectStyles!==next.objectStyles) {
      paint.markCountryInputs(); labelContent.invalidate({places:false});
    }else if (old.objectItems!==next.objectItems) {
      for (const id of globeChangedHiddenIds(old.objectItems, next.objectItems)) {
        const slot = activeSlotByKey.get(normalizeObjectRef({domain:'territorial', type:'entity', id})?.key);
        if (slot!==undefined) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
      }
      paint.markCountryRoles(); labelContent.invalidate({countries:false, places:false});
    }
    if (!old||old.lakes!==next.lakes||old.rivers!==next.rivers||old.hydroItems!==next.hydroItems||old.hydroLayers!==next.hydroLayers||old.builtinHydro!==next.builtinHydro)paint.markHydroInputs();
    if (!old||old.borders!==next.borders||old.lakes!==next.lakes||old.rivers!==next.rivers||old.objects!==next.objects) {
      paint.markLayers(); paint.markPalette();
    }
    if (!old||old.names!==next.names||old.nameItems!==next.nameItems||old.countryLabelSettings!==next.countryLabelSettings||old.nativeNames!==next.nativeNames)
      labelContent.invalidate({places:false});
    const placesChanged = !old||old.places!==next.places||old.placeItems!==next.placeItems||old.builtinPlaces!==next.builtinPlaces||old.nativeNames!==next.nativeNames||old.placeLabelSettings!==next.placeLabelSettings;
    if (placesChanged)labelContent.invalidate({countries:false});
    return placesChanged;
  }
  function renderFrame(frame) {
    try {return renderFrameOnce(frame);}
    catch (cause) {
      if (!error&&!recoverGeometryPressure(cause)) {
        failMapPreparation(cause);
      } else if (error) {
        // The fallback itself failed (e.g. shader/context loss). Do not
        // schedule an endless sequence of attempts for the same error.
        reportOptionalError(cause,'초기 지도 표시를 갱신하지 못했습니다.','PL-THREE-DRAFT');
      }
      return {frameId:frame.frameId,viewRevision:frame.viewRevision,projectionRevision:frame.projectionRevision,deferred:true};
    }
  }
  function renderFrameOnce(frame) {
    const base = {frameId:frame.frameId, viewRevision:frame.viewRevision, projectionRevision:frame.projectionRevision};
    const residentDraw=(canonical=false)=>{
      if(!canRetainPublishedWorld()||!surface||!camera||!viewport||frame.projectGeneration!==generation)return false;
      if(canonical&&(paint.needsUpdate()||!surface.hasActivePair(publishedBase.parts,publishedPhysical,territories.view)))return false;
      const drawn=metrics.run('three.resident-submit',()=>surface.drawResident(camera,viewport.width,viewport.height,publishedBase.parts,publishedPhysical));
      if(drawn){motionPreview=true;}
      return drawn;
    };
    // Deferred uploads/downloads must not leave inertia waiting for a draw.
    const defer = (territorial=false) => {
      let previewRendered=false;
      if (camera!==lastCamera&&residentDraw()) {
        previewRendered=true;
        // A provisional view is responsive even when newly visible chunks
        // have not arrived. It is not a canonical frame or a picking receipt.
      } else if (initialViewInteractive()&&surface&&camera&&viewport&&frame.projectGeneration===generation) {
        paint.refreshPalette(surface);
        const phase=surface.drawInitialGlobe(camera,viewport.width,viewport.height);
        if(!phase)prepareInitialPreview();
        if (phase) {
          draftVisible=true;previewRendered=true;
          initialGlobeFrame={frameId:frame.frameId,camera:camera.view,
            size:{width:viewport.width,height:viewport.height},dpr:viewport.dpr,phase,drawCount:++initialGlobeDrawCount};
        }
      }
      if ((ready||initialViewInteractive())&&!lost&&camera)input.advanceInertia();
      return {...base,deferred:true,previewRendered};
    };
    if (failedViewport&&failedViewport.key===pressureViewKey()) {
      // Keep the accepted bitmap for the unchanged view. A new camera
      // request will retry instead of being permanently blocked.
      if (navigationFallback)return defer();
      if (!lost&&camera)input.advanceInertia();
      return {...base,deferred:true};
    }
    if (failedViewport) {failedViewport=null;navigationFallback=true;baseFailures.clear();physicalFailures.clear();clearViewPlans();}
    if (!features||lost||error||frame.projectGeneration!==generation||requestScopes.has('territory-apply')||!presentation.countrySourceAdmitted(territories.key))return defer();
    syncPresentationInputs();paint.refreshPalette(surface);
    if (!physical)return defer();
    const selection=ensureViewportCatalog(territories,physical.spec.identity);
    if (!selection)return defer();
    const targetAdmission=admitView(territories,physical.spec.identity,null,selection);
    lastAdmission=targetAdmission;
    const moving=movingGeometry();
    const retained=(!baseWithinAdmission(basePrepared,targetAdmission)||!physicalWithinAdmission(physical,targetAdmission))?
      publishedCoverage(targetAdmission):null;
    const baseReady = ensureVisibleBase(targetAdmission,retained), physicalReady = ensureVisiblePhysical(targetAdmission,retained);
    const usingPublished=!baseReady||!physicalReady;
    if (usingPublished&&!retained)return defer();
    let admission=usingPublished?retained:targetAdmission;
    const renderBase=usingPublished?publishedBase:basePrepared;
    const renderPhysical=usingPublished?publishedPhysical:physical;
    // A covered moving view never waits for allocations, label preparation,
    // per-leaf compaction or speculative GPU uploads.
    if(moving&&renderBase===publishedBase&&renderPhysical===publishedPhysical&&residentDraw(true)){
      drawnFrame={frame,camera,viewport,territories,basePrepared:renderBase,physical:renderPhysical,
        visibleSlots:paint.visibleSlots(),riverChunks:[],pickTerritoryPlan:admission.base,pickPhysicalPlan:admission.physical,
        labelHit:surface.labels.hitSnapshot(),lakesVisible:!admission.essentialOnly&&state.layerVisibility.lakes!==false,
        riversVisible:!admission.essentialOnly&&state.layerVisibility.rivers!==false,generation,contextRevision,month:state.timelineCursor,
        hydroVisibilityKey:JSON.stringify([presentationInputs.hydroItems,presentationInputs.hydroLayers,presentationInputs.builtinHydro]),residentOnly:true};
      drawCount++;input.advanceInertia();return {...base,succeeded:true,presentationReady:true};
    }
    // The visible callback never allocates a replacement mesh or prepares
    // optional GPU resources. Every canonical frame consumes a staged receipt.
    if(!stageGpuPair(renderBase,renderPhysical))return defer();
    const matches=job=>job&&job.generation===generation&&job.context===contextRevision&&job.territories===territories&&
      job.month===state.timelineCursor&&job.base===renderBase&&job.parts===renderPhysical&&job.viewport===viewport&&
      job.moving===moving&&(moving||job.camera===camera)&&job.revision===preparationRevision;
    if(!matches(surfacePreparation)||!surfacePreparation.prepared){
      if(!matches(surfacePreparation)){
        const job={generation,context:contextRevision,territories,month:state.timelineCursor,base:renderBase,parts:renderPhysical,
          viewport,camera,moving,stage:gpuPairStage,revision:preparationRevision,prepared:null};
        surfacePreparation=job;
        afterVisibleFrame('surface',()=>{
          if(surfacePreparation!==job)return;
          if(disposed||lost||error||job.stage!==gpuPairStage||!matches(job)||moving!==movingGeometry()||(!moving&&job.camera!==camera)){
            surfacePreparation=null;if(!disposed&&!lost&&!error)invalidate('three-surface-prepared');return;
          }
          try{
            surface.beginGpuFrame({});
            surface.commitGpuActivations();
            const prepared=prepareSurface();
            job.revision=preparationRevision;
            if(!prepared){surfacePreparation=null;surface.trimResidency();residency.trim();invalidate('three-surface-prepared');return;}
            job.prepared=prepared;invalidate('three-surface-prepared');
          }catch(cause){
            surfacePreparation=null;gpuPairStage=null;surface.cancelGpuActivations();
            if(!recoverGeometryPressure(cause))failMapPreparation(cause);
          }
        });
      }
      return defer();
    }
    const prepared=surfacePreparation.prepared;
    surfacePreparation=null;
    presentation.markTemporalFrame(frame);
    if(!presentation.canPresentVisualFrame(frame))return defer();
    const submitted=metrics.run('three.submit-frame',()=>surface.submitPreparedDraw(prepared,camera,viewport.width,viewport.height));
    if(!submitted)return defer();
    gpuPairStage=null;
    const gpuDeferred=surface.gpuFrameStats().deferred;
    if(gpuDeferred.create||gpuDeferred.upload||gpuDeferred.compaction)invalidate('three-gpu-frame-work-pending');
    activeBudgetStats={...activeBudgetStats,gpuFrame:surface.gpuFrameStats()};
    drawCount++;
    drawnFrame = {frame, camera, viewport, territories, basePrepared:renderBase, physical:renderPhysical, visibleSlots:paint.visibleSlots(), riverChunks:riverDetail.activeEntries(),
      pickTerritoryPlan:admission.base, pickPhysicalPlan:admission.physical,transitionReserved:admission.transitionReserved===true,
      labelHit:surface.labels.hitSnapshot(), lakesVisible:!admission.essentialOnly&&state.layerVisibility.lakes!==false,
      riversVisible:!admission.essentialOnly&&state.layerVisibility.rivers!==false,generation,
      contextRevision, month:state.timelineCursor, hydroVisibilityKey:JSON.stringify([presentationInputs.hydroItems,presentationInputs.hydroLayers,presentationInputs.builtinHydro])};
    input.advanceInertia();
    return {...base,succeeded:true,presentationReady:true};

    function prepareSurface(){
    const requiredCost=activeCost(renderBase.plan,renderPhysical.plan);
    if (requiredCost!==admission.cost&&!globeCostFits(requiredCost,admission.limits.hard)) {
      if (!admission.minimumReserved)throw globeBudgetError(requiredCost,admission.limits.hard);
      admission={...admission,limits:reserveGlobeMinimumLimits(admission.limits,requiredCost,admission.transitionBytes)};
    }
    pickingChanged||=lastCamera!==camera||acceptedTerritories!==territories||acceptedPhysical!==renderPhysical;
    if (paint.needsUpdate())metrics.run('three.paint', () => paint.updatePaint(surface, {activeSlots, activeSlotByKey, features, bordersNeeded}));
    const pressure=residency.pressure(),protectedAndWorking=pressure.protectedBytes+pressure.workingBytes;
    optionalPressureBlocked=optionalPressureBlocked?protectedAndWorking>pressure.byteBudget*.75:protectedAndWorking>=pressure.byteBudget*.9;
    const allowOptional=!moving&&ready&&!draftVisible&&!admission.minimumReserved&&!admission.transitionReserved&&!pressureRecovery.active()&&!optionalPressureBlocked&&!optionalFaults.has('draw');
    const grid=admitGlobeOptional(allowOptional&&!optionalFaults.has('graticule')&&graticuleNeeded()?gridBudgetRows:[],
      {required:requiredCost,limits:admission.limits});
    optionalWork('graticule',()=>ensureLineLayer('graticule',grid.rows.length>0,surface.hasGraticule,surface.installGraticule,spec.graticule,'경위선'),false);
    if(!allowOptional||optionalFaults.has('graticule'))surface.setLayerVisibility('graticule',false);
    const allowLabels=allowOptional&&!optionalFaults.has('labels');
    let labelLimit=allowLabels?(moving?Math.max(1,Math.floor(admission.limits.labelCandidates/2)):admission.limits.labelCandidates):0;
    if (allowLabels) {
      optionalWork('labels',()=>{
        const fontAvailable=ensureLabelFont(labelsNeeded());
        if (labelContent.needsUpdate())metrics.run('three.label-content',()=>labelContent.update({
          surface,camera,view,features,activeSlots,fontReady:fontAvailable&&fontReady,needed:labelsNeeded()}));
        surface.prepareLabels(camera,viewport.width,viewport.height,false,labelLimit);
      });
    } else {
      ensureLabelFont(false);
      labelContent.invalidate();
    }
    if (!allowLabels||optionalFaults.has('labels')) {
      labelLimit=0;surface.labels.suppress();
    }
    const outlineCost=optionalWork('outlines',
      ()=>requestOutlines(admission,sumGlobeCosts(requiredCost,grid.cost),allowOptional&&!optionalFaults.has('outlines')),emptyGlobeCost());
    if (!allowOptional||optionalFaults.has('outlines')) {
      if (outlineTargets.size||pendingOutlines.size)cancelOutlines();
      // The surface hides optional outlines without rebuilding their cache.
    }
    const usedOutline=sumGlobeCosts(grid.cost,outlineCost);
    const showRivers=state.layerVisibility.rivers!==false,
      detailAllowed=showRivers&&!moving&&!usingPublished&&allowOptional&&!optionalFaults.has('rivers');
    const detailRequest=optionalWork('rivers',()=>detailAllowed?detailCatalogRequest(renderPhysical.spec,admission.lod):null,null);
    const detailCatalog=optionalWork('rivers',()=>ensureDetailCatalog(detailRequest),null);
    optionalWork('rivers',()=>{
      const detailKey=JSON.stringify([requiredCost,usedOutline,admission.limits.optional,allowOptional,detailAllowed,detailRequest?.key,detailCatalog?.key]);
      if (riverCamera!==camera||riverVisible!==showRivers||riverContext!==renderPhysical||riverBudgetKey!==detailKey||riverDetail.retryDue()) {
        riverCamera=camera;riverVisible=showRivers;riverContext=renderPhysical;riverBudgetKey=detailKey;
        const candidates=detailCatalog?physicalAssets.detailPlan(detailCatalog.index,{zoom:view.zoom,lod:admission.lod,strokeCull:viewCull(strokePadding())}):[];
        const ranked=detailAllowed?[...candidates].sort((a,b)=>optionalDistance(a)-optionalDistance(b)):[];
        const selected=admitGlobeOptional(ranked,{required:requiredCost,limits:admission.limits,optionalUsed:usedOutline});
        const keys=new Set(selected.rows.map(row=>row.key));
        detailBudgetOmitted=candidates.length-keys.size;
        if (riverDetail.update(candidates.filter(row=>keys.has(row.key))))residencyDirty=true;
      }
      if (!riverDetail.prepareGpuUploads())invalidate('three-river-gpu-stage');
    });
    if (!detailAllowed||optionalFaults.has('rivers')) {
      clearDetailCatalog();if(riverDetail.update([]))residencyDirty=true;
    }
    activeBudgetStats={requestedLod:targetAdmission.requestedLod,targetLod:targetAdmission.lod,admittedLod:admission.lod,
      moving,usingPublishedCoverage:usingPublished,labelCandidateLimit:labelLimit,detailDeferred:showRivers&&(!detailAllowed||!detailCatalog),detailCatalogOmitted:detailRequest?.omitted??0,
      budgetLimited:admission.budgetLimited,targetExceeded:admission.targetExceeded,aggregationLevel:admission.aggregationLevel??0,
       minimumReserved:admission.minimumReserved===true,essentialOnly:admission.essentialOnly===true,memoryRecovery:pressureRecovery.active(),transitionReserved:admission.transitionReserved===true,
      spatialAggregation:!!admission.aggregateFallback,limits:admission.limits,
      required:admission.cost,active:requiredCost,transitionBytes:admission.transitionBytes,gpuFrame:surface.gpuFrameStats(),optional:{outlineOmitted:outlineBudgetOmitted,detailOmitted:detailBudgetOmitted,allowed:allowOptional}};
    return metrics.run('three.prepare-surface',()=>surface.prepareDraw(camera,viewport.width,viewport.height,
      admission.limits.hard,allowOptional,admission.minimumReserved===true,optionalFaults,moving));
    }
  }
  const pickCountryRows=new WeakMap();
  function countryRows(plan){let rows=pickCountryRows.get(plan);if(!rows){rows=plan.filter(row=>row.role==='country');pickCountryRows.set(plan,rows);}return rows;}
  function publishPickSnapshot(draw) {
    const previous = acceptedPick, riverChunks = draw.riverChunks;
    const sameRivers = previous&&riverChunks.length===previous.riverChunks.length&&riverChunks.every((row, i) => row.packet===previous.riverChunks[i].packet);
    const sameCountries = previous&&draw.basePrepared===previous.basePrepared&&draw.pickTerritoryPlan===previous.pickTerritoryPlan;
    const samePhysical = previous&&draw.physical===previous.physical&&draw.pickPhysicalPlan===previous.pickPhysicalPlan;
    const sameScene = sameGlobePickScene(previous,draw);
    if (!pickingChanged&&sameScene&&sameCountries&&samePhysical&&sameRivers&&previous.labelHit===draw.labelHit)return;
    const active = draw.physical;
    const countryCoverage=sameCountries?previous.countryCoverage:
      reconcileGlobeFillPickIndex(previous?.countryCoverage,countryRows(draw.pickTerritoryPlan),draw.basePrepared.parts);
    const waterCoverage = reconcileGlobeFillPickIndex(previous?.waterCoverage, draw.pickPhysicalPlan.waters, active.waters);
    const lakeCoverage = reconcileGlobeFillPickIndex(previous?.lakeCoverage, draw.pickPhysicalPlan.lakes, active.lakes);
    const next = {...draw, countryCoverage, waterCoverage, lakeCoverage,
      countryIndex:countryCoverage.index, waterIndex:waterCoverage.index, lakeIndex:lakeCoverage.index,
      riverIndex:previous&&draw.physical===previous.physical&&sameRivers?previous.riverIndex:lazyGlobePickIndex(()=>createGlobePacketIndex([
        ...active.riverChunks.filter(row=>row.pickable!==false).map(row => ({packet:row.packet, minZoom:row.minZoom})),
        ...riverChunks.filter(row=>row.row?.pickable!==false).map(row => ({packet:row.packet, minZoom:row.row.minZoom})),
      ].flatMap(row => row.packet.spatialParts.map(part => ({...part, minZoom:row.minZoom}))), row => row.index.rootBounds)),
    };
    if (!sameScene)cancelRequest('pick-click');
    // The input controller also uses this revision to supersede pending
    // hover work. Label, outline and optional river arrivals do not affect it.
    if (!sameGlobeHoverScene(previous,next)) {cancelRequest('pick-hover'); pickingRevision++;}
    acceptedPick = next; pickingChanged = false;
  }
  function commitVisualFrame(frame) {
    const draw = drawnFrame;
    if (!draw||draw.frame!==frame)return false;
    const first = !ready;
    let planChanged=false;
    if (!presentation.commitVisualFrame(frame, () => {
      ready = true;draftVisible=false;motionPreview=false;navigationFallback=false;lastFrame = frame; lastCamera = draw.camera;
      acceptedTerritories = draw.territories; acceptedPhysical = draw.physical; acceptedRiverChunks = draw.riverChunks;
      // Pixel publication and picking are different responsibilities. If
      // an index fails, withdraw picking; never certify stale hit coverage.
      try {publishPickSnapshot(draw);pickingFailure=null;}
      catch (cause) {
        acceptedPick=null;pickingChanged=true;cancelRequest('pick-click');cancelRequest('pick-hover');
        if (!pickingFailure)reportOptionalError(cause,'지도를 표시했지만 객체 선택 색인을 준비하지 못했습니다.','PL-THREE-PICK-INDEX');
        pickingFailure=cause;
      }
      drawnFrame = null;
      if (publishedPhysical!==draw.physical||publishedBase!==draw.basePrepared||first) {
        publishedPhysical = draw.physical; publishedBase = draw.basePrepared;publishedPlanRevision++;planChanged=true;
        prefetchTerritoryPlan = null;
        if (prefetchPhysical?.key===publishedPhysical?.plan.key)prefetchPhysical = null;
      }
    })) {drawnFrame = null; return false;}
    if (!firstCanonicalFrame)firstCanonicalFrame=true;
    if(draw.residentOnly){revision++;optionalWork('render-observer',()=>input.emit('render'));return true;}
    // GPU disposal/cache cleanup follows publication. A cleanup exception
    // cannot retroactively reject the successfully displayed frame.
    if(planChanged)afterPublication('gpu-retirement',()=>surface.commitGpuPublication());
    else afterPublication('gpu-stage-release',()=>{surface.cancelGpuActivations();surface.refreshPublishedReplay();});
    afterPublication('draft-retirement',()=>surface.releaseInitialGlobe());
    if(planChanged)afterPublication('packet-retention',retainCpuResources);
    afterPublication('cache-retirement',()=>{
      const riverChanged=riverDetail.commit(acceptedRiverChunks),surfaceChanged=surface.trimResidency(),riverTrimmed=riverDetail.trim();
      if(first||residencyDirty||riverChanged||surfaceChanged||riverTrimmed){residencyDirty=false;residency.trim();}
    });
    if (activeBudgetStats) {
      const measured=residency.pressure(),spatial=surface.spatialStats();
      activeBudgetStats={...activeBudgetStats,measured:{protectedBytes:measured.protectedBytes,workingBytes:measured.workingBytes,
        totalBytes:measured.totalBytes,byteBudget:measured.byteBudget,triangles:spatial.triangles,segments:spatial.segments,drawCalls:surface.drawCalls(),
        memoryOverBudget:measured.protectedBytes+measured.workingBytes>measured.byteBudget}};
    }
    if (first) {
      optionalWork('metrics',()=>metrics.publish());
      notify('ready','지도 표시 준비 완료');invalidate('three-adjacent-viewport-chunks');
    } else if (lastFailureCode&&!error) {
      lastFailureCode=null;failedViewport=null;notify('ready','지도 표시 준비 완료');
    }
    const month = state.timelineCursor, monthChanged = publishedMonth!==null&&month!==publishedMonth;
    if (monthChanged)monthDirection = Math.sign(globeHistoryMonthKey(month)-globeHistoryMonthKey(publishedMonth));
    publishedMonth = month;
    if (monthChanged)invalidate('three-adjacent-viewport-chunks');
    if (planChanged&&draw.transitionReserved)invalidate('three-release-transition-headroom');
    if (pressureRecovery.active())schedulePressureRecovery();
    else optionalWork('prefetch',()=>scheduleNeighborPrefetch(month));
    revision++;optionalWork('render-observer',()=>input.emit('render'));return true;
  }
  async function hydroFeaturesForSlots(slots, waterFeatures, signal) {
    if (!slots.size)return waterFeatures;
    const items = hydroMetadata??await hydroMetadataCache.read('hydro-metadata', async readSignal => {
      const rows = await load(spec.hydroMetadata,'hydro', {phase:'background', priority:30, identityCount:spec.hydroCount, signal:readSignal});
      readSignal.throwIfAborted();
      hydroMetadata = rows; rows.forEach((row, slot) => hydroSlots.set(row.id, slot)); refreshHydroLedger(); paint.markHydroRoles(); residencyDirty = true; invalidate('three-hydro-identities');
      return rows;
    }, signal);
    signal?.throwIfAborted();
    return [...waterFeatures, ...[...slots].map(slot => items[slot]).filter(Boolean)];
  }
  function invalidateCountryColors() {paint.markCountryInputs(); syncPresentationInputs(true); invalidate('three-country-colors');}
  function invalidatePalette() {paint.markPalette(); invalidate('three-palette');}
  function invalidatePhysicalStyle() {paint.markPhysicalStyle(); invalidate('three-physical-style');}
  function invalidateHydroVisibility() {paint.markHydroInputs(); syncPresentationInputs(true); paint.markLayers(); invalidate('three-hydro-visibility');}
  function invalidatePresentationStyle() {const placesChanged = syncPresentationInputs(true); paint.markPalette(); invalidate('three-presentation-style'); return placesChanged;}
  function setRenderQuality(value) {
    const key=JSON.stringify([value?.tier,value?.phase,value?.revision,value?.framePressure===true]);
    if (key===qualityKey)return;
    qualityKey=key;budgetTier=value?.tier??'medium';framePressure=value?.framePressure===true;
    admissions.clear();invalidate('three-quality');
  }
  const canPickFrame = () => !!acceptedPick&&ready&&!draftVisible&&!motionPreview&&!disposed&&!lost&&!framePreserved&&acceptedPick.generation===generation&&acceptedPick.viewport===viewport;
  const objectQuery = createGlobeObjectQuery({
    getAcceptedPick:() => acceptedPick, canPickFrame, cancelNeighborPrefetch, startRequest, finishRequest, refs,
    hydroFeaturesForSlots,
    isHydroFeatureVisible:feature => deps.physicalServices.isHydroFeatureVisible(feature),
    hydroFeatureById:id => deps.hydroModel.hydroFeatureById(id),
    admitHydroFeatures:(rows, options) => deps.physicalResources.admitHydroFeatures(rows, options),
  });
  const displayCamera = () => !draftVisible&&!motionPreview&&acceptedPick?.generation===generation?acceptedPick.camera:camera;
  const projection = Object.freeze({projectCoordinate:coord => displayCamera()?.projectCoordinate(coord)??null,
    projectVisibleCoordinate:(coord, options) => displayCamera()?.projectVisibleCoordinate(coord, options)??null,
    screenToGeo:point => canPickFrame()?acceptedPick.camera.screenToGeo(point):null, geographicBounds:() => camera?.geographicBounds()??null});
  const getRuntimeState = () => ({renderer:unsupported?'failed':'three', mapReady:ready&&!draftVisible, webglContextLost:lost, projectRenderBlocked:Boolean(error), moving:input.isMoving(),
    temporalPresentationPending:presentation.temporalPending(), temporalSourceAdmitted:presentation.ticket?.sourceAdmitted!==false,
    initialViewInteractive:initialViewInteractive(),
    memoryPressure:(()=>{const value=residency.pressure();return value.protectedBytes+value.workingBytes>value.byteBudget*.9;})()});
  return Object.freeze({kind:'three', projection, get loaded() {return loaded;}, inputElement:() => canvas, subscribeInput:input.subscribeInput, isMoving:input.isMoving, attach, initialize,
    cameraSnapshot:() => camera?.view??null, getRenderPixelRatio:() => viewport?.dpr??globeRenderPixelRatio(cacheBudget,host?.clientWidth??1,host?.clientHeight??1,window.devicePixelRatio), verifyLayout, syncCameraFromState, fitWorld, fitMapBounds, fitGeometry,
    isAtWorldView:() => Boolean(viewport&&Math.abs(view.zoom-worldFit().zoom)<0.01&&Math.abs(view.center[0]-15)<0.1&&Math.abs(view.center[1]-12)<0.1),
    panBy:input.panBy,
    setTerritorialFeatures, preparePhysicalContext, prepareDatedTerritories, releasePreparedStartupResources,
    setSelection(value) {labelContent.setSelection(value); paint.setSelection(value);},
    setInteractionStyle(value) {paint.setInteractionStyle(value); invalidate('three-interaction-style');},
    invalidateCountryColors, invalidateCountryPalette:invalidatePalette, invalidatePhysicalStyle, invalidateHydroVisibility, invalidatePresentationStyle, setRenderQuality,
    labelZoomVisibility:() => ({country:Boolean(camera&&camera.view.zoom>=COUNTRY_LABEL_MIN_ZOOM),
      places:Boolean(camera&&camera.view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR)}),
    invalidateLabelContent:labelContent.invalidate, getPickingRevision:() => pickingRevision, canPickFrame, queryObjectRefs:objectQuery.queryObjectRefs,
    setInitialMapLoading(value) {initialLoading = value;}, isStyleReady:() => loaded, noteFrameInvalidation, renderFrame, commitVisualFrame,
    canPresentVisualFrame:presentation.canPresentVisualFrame, prepareTemporalCountrySource:presentation.prepareTemporalCountrySource,
    beginTemporalViewTransition, admitTemporalViewTransition:presentation.admitTemporalViewTransition,
    finishTemporalViewTransition, waitForMapPresentation:presentation.waitForMapPresentation,
    waitForTemporalPresentation:presentation.waitForTemporalPresentation, getProjectGeneration:() => generation,
    preserveTemporalFrame() {cancelNeighborPrefetch(); framePreserved = true;}, isFramePreserved:() => framePreserved,
    resetProjectRenderState(options) {gpuPairStage=surfacePreparation=initialGlobeJob=null;motionPreview=false;generation = options.generation; features = null; ready = false; error = null;
        failedViewport=null;lastFailureCode=null;optionalFaults.clear();pickingFailure=null;navigationFallback=false;
        drawnFrame = null; riverDetail?.update([]); riverCamera = null; surface?.labels.cancelPending(); clearPreparation(); neighborKey.clear(); publishedMonth = null; monthDirection = 0; cancelOutlines(); territorialAssets.releaseWarm(); physicalAssets.releaseWarm(); temporalInputs.reset(); paint.resetProject(); labelContent.resetProject(); presentationInputs = null; lastAdmission=activeBudgetStats=null;outlineBudgetKey=riverBudgetKey=null;outlineBudgetCost=emptyGlobeCost();outlineBudgetOmitted=detailBudgetOmitted=0;optionalPressureBlocked=false;resetGeometryPressure();activateCatalogSelection(baseCatalogSelection);clearViewPlans();presentation.resetForProject(options);},
    measureWork:metrics.track, measureSyncWork:metrics.run, failMapPreparation,
    reportAncillaryError:reportOptionalError,
    retryMapPreparation, getRuntimeState,
    getStats:() => ({...getRuntimeState(), motionPreview,gpuPairPreparing:!!gpuPairStage&&!gpuPairStage.ready,mapReadiness:readyState(), displayedRevision:ready&&!draftVisible?revision:0, sourceRevision:revision,
      generation, certifiedRevision:ready&&!draftVisible&&!lost&&!presentation.temporalPending()?revision:null,
      frameId:lastFrame?.frameId,
      presentedFrame:ready&&!draftVisible&&lastFrame&&lastCamera&&lastFrame.projectGeneration===generation?{frameId:lastFrame.frameId, viewRevision:lastFrame.viewRevision,
        generation:lastFrame.projectGeneration, month:publishedMonth, camera:lastCamera.view, size:lastFrame.size, dpr:lastFrame.dpr,
        territorialSlots:acceptedTerritories.slots, riverDetailChunks:acceptedRiverChunks.length,
        riverDetailSegments:acceptedRiverChunks.reduce((count,row) => count+row.packet.count,0)}:null,
      drawCount,drawCalls:surface?.drawCalls()??0,spatialRendering:surface?.spatialStats()??null,gpuFrame:surface?.gpuFrameStats()??null,performance:metrics.snapshot(),
      geometryLod:{requested:currentGeometryLod(),displayed:acceptedPhysical?.plan.lod??null,finest:GLOBE_FINE_LOD,enabled:lodEnabled},
      activeRenderBudget:activeBudgetStats,geometryPressureRecovery:pressureRecovery.stats(),initialGlobeFrame,
      draftVisible,errorCode:lastFailureCode,viewportError:failedViewport?.cause?.message??null,optionalErrors:[...optionalFaults].map(([kind,cause])=>({kind,code:cause?.code??null,message:cause?.message??String(cause)})),pickingError:pickingFailure?.message??null,
      countrySlotCount:acceptedTerritories.slots.length, activeHistoricalTerritories:acceptedTerritories.slots.filter(slot => slot>=baseSlots.length).length,
      physicalWaterIds:acceptedPhysical?.spec.waters.map(row => row.id)??[], visibleWaterChunks:acceptedPhysical?.waters.length??0,
      baseChunks:publishedBase?.parts.filter(row => row.role==='country'&&row.historySlot===undefined).length??0, territorialChunks:publishedBase?.parts.length??0, neighborPrefetch:{...neighborStats},
      countryLabelCount:surface?.labels.visibleCount(false)??0,
      placeLabelCount:surface?.labels.visibleCount(true)??0, riverDetail:riverDetail?.stats()??null,
      labelAtlasEntries:surface?.labels.atlasEntryCount()??0,
      territorialChunkCache:territorialAssets.stats(), historyCatalog:{loaded:historyLoaded,estimatedBytes:historyCatalogBytes,totalPages:historyDirectory?.pages.length??0},spatialCatalog:{cache:catalogPages.stats(),activePages:activeCatalogSelection.pages.length,activeBytes:activeCatalogSelection.bytes,detailPages:detailCatalogSelection?.pages.length??0,detailBytes:detailCatalogSelection?.bytes??0}, historicalMetadata:historyIndex.stats(), temporalPresentation:{...temporalStats, ...temporalReuse}, paintWork:{...paint.stats(), ...outlineStats, ...labelContent.stats()}, physicalCache:physicalAssets.stats(), residentCache:surface?.cacheStats()??null,
      labelAtlas:surface?.labels.cacheStats()??null, hydroTextureUploads:surface?.hydroUploadStats()??null, packetWorker:packetTasks.stats(), workScheduler:workScheduler.stats(), residency:residency.stats(), persistence:assetReader.stats(), loadGate:loadGate.stats(), errorMessage:error?.message??null, initialLoading}),
    dispose() {gpuPairStage=surfacePreparation=initialGlobeJob=null;preparationQueue.clear();cancelNeighborPrefetch();cancelPressureRecoveryTimer(); disposed = true;offBudgetPressure(); baseFailures.clear(); physicalFailures.clear(); input.dispose(); lifetime.abort(); for (const name of requestScopes.keys())cancelRequest(name); cancelOutlines(); presentation.dispose(); historyCatalogCache.dispose();clearDetailCatalog();catalogPages.dispose();activateCatalogSelection(baseCatalogSelection);historyDirectory=null; territorialAssets.dispose(); physicalAssets.dispose(); hydroMetadataCache.dispose(); riverDetail?.dispose(); loadGate.dispose(); packetTasks.dispose(); surface?.dispose(); workScheduler.dispose(); residency.dispose(); canvas?.remove();
      acceptedPick = drawnFrame = features = basePrepared = publishedBase = basePreparing = physical = acceptedPhysical = publishedPhysical = hydroMetadata = null;
      acceptedRiverChunks = []; hydroSlots.clear(); paint.dispose(); temporalInputs.reset(); labelContent.dispose(); clearViewPlans(); surface = riverDetail = null;},
  });
}
