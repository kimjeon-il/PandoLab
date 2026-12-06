import { createGlobeAssetReader } from './globe-asset-reader.js';
import { createGlobeViewerInput } from '../map/globe-viewer-input.js';
import { createGlobeSceneGeometry, globeFeatureRefs } from './globe-scene-geometry.js';
import { globeFeatureBounds } from '../geometry/coordinate-bounds.js';
import { layerStyle } from '../ui/layer-presentation.js';
import { createGlobePresentationSync } from './globe-presentation-sync.js';
import { createGlobeNeighborPrefetch } from './globe-neighbor-prefetch.js';
import { createGlobeNavigationPrefetch } from './globe-navigation-prefetch.js';
import { createGlobeGpuLookahead } from './globe-gpu-lookahead.js';
import { createGlobeOutlinePresentation } from './globe-outline-presentation.js';
import { createGlobeLabelFont } from './globe-label-font.js';
import { createGlobePaintState } from './globe-paint-state.js';
import { createGlobeLabelContent } from './globe-label-content.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';
import { createGlobeCamera } from './globe-camera.js';
import { createGlobeViewPlanner, catalogCovers, globeNavigationMarginAllowance } from './globe-view-planner.js';
import { createGlobeNavigationFrame, residentNavigationPose, residentLodTransitionPose } from './globe-navigation-frame.js';
import { createGlobeCatalogReader, createGlobeHistorySource } from './globe-catalog-reader.js';
import { COUNTRY_LABEL_MIN_ZOOM } from './three-globe-labels.js';
import { createGlobeTerritorialAssets, createGlobePlanFailures, globeChunkSetContains } from './globe-view-mesh-assets.js';
import { globeHistoryMonthKey } from './globe-history-index.js';
import { validateGlobePhysicalCatalog } from './globe-physical-catalog.js';
import { validateGlobeSpatialCatalog } from './globe-spatial-catalog.js';
import { createGlobePacketTasks, globePacketWorkerCount } from './globe-packet-tasks.js';
import { createGlobeWorkScheduler, GLOBE_INITIAL_NAVIGATION_PRIORITY } from './globe-work-scheduler.js';
import { createGlobeObjectQuery,createGlobePickSnapshotBuilder,sameGlobePickScene,sameGlobeHoverScene } from './globe-object-query.js';
import { createMapPresentationSession } from './map-presentation-session.js';
import { createThreeGlobeSurface } from './three-globe-surface.js';
import { createRenderingMetrics } from './rendering-metrics.js';
import { createRenderPacketCache, renderCacheBudget, createRenderResidencyBudget, createRenderLoadGate } from './render-cache-budget.js';
import { createGlobePhysicalAssets } from './three-globe-physical.js';
import { GLOBE_FINE_LOD, globeLodEnabled, selectGlobeLod } from './globe-lod.js';
import { createGlobePressureRecovery } from './globe-memory-plan.js';
import { createGlobeFrameRenderer } from './globe-frame-renderer.js';
import { createGlobeFramePreservation, createGlobeAsyncFrameReadback, globeRenderPixelRatio } from './globe-frame-preservation.js';

const copyCamera = (view, backup) => ({...backup, ...view, center:view?.center??(view?.globeRotation&&view.globeRotation.slice(0, 2).map(v => -v))??backup.center});

export function createThreeViewerRenderer(deps, {meta, initialCamera, presentMapPreparation, onMapPreparationStatus, readSafeInsets, onWorldFitChange}) {
  const {state} = deps.projectState;
  const spec=meta.globePreview,lodEnabled=globeLodEnabled(spec.lodVersion);
  const cacheBudget=renderCacheBudget(),residency=createRenderResidencyBudget(cacheBudget.totalRenderBytes);
  const history=createGlobeHistorySource({spec,residency,load:(...args)=>load(...args),
    onChanged:()=>{clearViewPlans();residencyDirty=true;}});
  const {baseSlots,baseTerritories,countryCount,slots,refs,labelsBySlot,
    requireTerritorial:requireTerritorialGeometry}=history;
  const packetWorkerCount = globePacketWorkerCount();
  // Overlap more cold packet requests on devices that can run three packet
  // workers. The same pending-byte and residency limits still apply.
  const startupConcurrency = packetWorkerCount===3 ? 8 : cacheBudget.concurrentLoads;
  const loadGate = createRenderLoadGate({concurrency:startupConcurrency,byteBudget:cacheBudget.pendingBytes,residency,overflowAllowance:cacheBudget.pendingBytes});
  const workScheduler = createGlobeWorkScheduler({maxConcurrent:packetWorkerCount, residency});
  const hydroMetadataCache = createRenderPacketCache({byteBudget:16*1024*1024, entryLimit:1});
  let refreshHydroLedger = () => {};
  let acceptedPick = null, residencyDirty = true;
  const requestScopes = new Map();
  const viewFailures=createGlobePlanFailures({residency,onRetry:()=>invalidate('three-geometry-memory-recovered')});
  let publishedMonth=null,monthDirection=0;
  const invalidate = reason => deps.domains.renderingDomain.invalidateView(reason);
  const lifetime = new AbortController();
  const metrics = createRenderingMetrics(), packetTasks = createGlobePacketTasks({scheduler:workScheduler});
  let host, canvas, surface, camera, viewport, pending,framePreserver, disposed = false, lost = false, loaded = false, ready = false, error;
  let generation = 0, contextRevision = 0, revision = 0, lastFrame = null, lastCamera = null;
  let acceptedTerritories = baseTerritories,worldDisplayed=false,firstMapAt=null;
  let pickingRevision = 0, pickingChanged = false;
  let qualityKey = null;
  let framePreserved = false, initialLoading = true, unsupported = false, firstCanonicalFrame=false;
  const optionalFaults=new Map();
  let failedViewport=null,lastFailureCode=null,pickingFailure=null,draftVisible=false,navigationFallback=false;
  let acceptedPhysical = null;
  let acceptedRiverChunks = [], hydroMetadata = null;
  const hydroSlots = new Map();
  const paint = createGlobePaintState({
    state, refs, hydroSlots, readPalette:() => deps.preferences.mapPalette(),
    territorialColor:row => deps.colorModel.territorialEntityColor(row),
    objectRefVisible:ref => deps.objectRefVisible(ref), highlightCandidates:() => deps.highlightCandidates(),
    onPickingChanged:() => {pickingChanged = true;},
    onOutlineRolesChanged:() => outlines.invalidatePaint(),
  });
  const labelContent = createGlobeLabelContent({
    state, refs, labelsBySlot, territorialName:(row, options) => deps.objectPresentation.territorialEntityName(row, options),
    readPreferences:() => deps.preferences.userPreferences, objectRefVisible:ref => deps.objectRefVisible(ref),
    isLayerItemVisible:(group, id) => deps.layerPresentation.isLayerItemVisible(group, id),
    placeLabelCandidates:options => deps.countryLabelModel.placeLabelCandidates(options),
  });
  let view = {center:[15, 12], zoom:2, bearing:0, pitch:0, roll:0};
  const navigation=createGlobeNavigationFrame();
  const isNavigationMoving=()=>input.isMoving()||navigation.isPending(lastCamera);
  let settleNavigation=false,transitionPreview=null,transitionPoseProbe=null,visitEpoch=0;
  const readyState = () => ({mapReady:ready&&!draftVisible, status:error||failedViewport?'error':ready&&!draftVisible?'ready':'loading'});
  const presentation = createMapPresentationSession({getGeneration:() => generation, getContextRevision:() => contextRevision,
    isDisposed:() => disposed, getReadiness:readyState, invalidateFrame:invalidate, prepareContentKey:async(rows, isCurrent) => {
      const month = state.timelineCursor, match = await requireTerritorialGeometry(month, globeFeatureRefs(rows), lifetime.signal);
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
  const cancelNeighborPrefetch = () => neighbor.cancel();
  function clearPreparation() {
    surface?.clearLodRetention();navigationPrefetch.cancel();lookaheadPlanner.clear();cancelNeighborPrefetch();
    for (const name of ['country-prefetch','physical-prefetch','territory-apply','view-geometry','initial-navigation','neighbor-prefetch','pick-click','pick-hover'])cancelRequest(name);
    geometry.clearPending();viewFailures.clear();
    catalog.cancel();drawing.clearGpuPair();surface?.cancelGpuActivations();geometry.retainCpuResources();
  }
  const cancelOutlines = () => outlines.cancel();
  function beginTemporalViewTransition(...args) {drawing.holdTemporalWorld(publishedMonth,acceptedPick);framePreserver?.cancelScheduled();if(navigation.target){applyFrameCamera(navigation.target);navigation.reset(camera);}input.resetFrameWait();clearPreparation(); return presentation.beginTemporalViewTransition(...args);}
  function finishTemporalViewTransition(token) {
    const current = presentation.ticket?.token===token;
    const accepted = presentation.ticket?.presented;
    const result = presentation.finishTemporalViewTransition(token);
    if (current&&!accepted)clearPreparation();
    if (current&&accepted)schedulePressureRecovery();
    return result;
  }
  function notify(status, label) {
    const value = {status, label, mapReady:ready&&!draftVisible, retry:status==='error'&&loaded&&!!geometry.features&&!presentation.temporalPending()};
    presentMapPreparation(value, {retry:retryMapPreparation}); onMapPreparationStatus?.(value, generation);
  }
  const canRetainPublishedWorld=()=>ready&&!!geometry.publishedBase&&!!geometry.publishedPhysical&&!!lastFrame&&
    lastFrame.projectGeneration===generation&&publishedMonth===state.timelineCursor&&
    acceptedTerritories===geometry.territories&&geometry.publishedPhysical.spec.identity===geometry.physical?.spec.identity&&!framePreserved&&!presentation.temporalPending()&&!lost;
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
    try {metrics.run('three.after-'+kind,work);}catch (cause) {disableOptionalResource(kind,cause);}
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
    error=null;failedViewport=null;lastFailureCode=null;optionalFaults.clear();pickingFailure=null;drawing.retry();
    if(geometry.worldStatus()==='failed')geometry.clearWorld();
    navigationFallback=draftVisible;
    resetGeometryPressure();clearViewPlans();catalog.clearFailure();surface?.labels.cancelPending();
    viewFailures.clear();labelFont.retry();
    outlines.retry();labelContent.invalidate();
    return invalidate('map-retry');
  }
  function applyFrameCamera(next) {
    if(!next||next===camera)return;
    camera=next;view=next.view;
    if (failedViewport&&failedViewport.key!==pressureViewKey()) {
      failedViewport=null;navigationFallback=true;viewFailures.clear();clearViewPlans();
      notify('loading','지도 갱신 중');
    }
  }
  function setCamera(next,{invalidateFrame=true,gesture=false}={}) {
    if(next!==navigation.target)framePreserver?.cancelScheduled();
    if(!input.isMoving())cancelNeighborPrefetch();
    navigation.request(next,{gesture});
    if(!gesture){
      if(ready&&camera&&[...next.view.center,next.view.zoom,next.view.bearing,next.view.pitch,next.view.roll].some((value,i)=>
        value!==[...camera.view.center,camera.view.zoom,camera.view.bearing,camera.view.pitch,camera.view.roll][i]))visitEpoch++;
      navigationPrefetch.cancel();applyFrameCamera(next);
    }
    else optionalWork('navigation-prefetch',()=>navigationPrefetch.observe(next,viewport,{gesture:true}));
    if(invalidateFrame)invalidate('three-camera');
  }
  function prepareNavigationFrame(){
    if(!camera||!viewport)return;
    // Select the latest pose before immutable frame construction. All
    // coverage and LOD checks remain in the normal renderer path; there
    // is no speculative second culling/admission pass on the main thread.
    applyFrameCamera(navigation.choose(lastCamera));
  }
  function renderNavigationFrame(frame,timing){
    const result=drawing.renderFrame(frame,timing);
    // An opaque WebGL buffer can be black before its first real draw.
    // Reveal the existing canvas only after actual geometry submission;
    // until then the canonical map-stage ocean background is visible.
    // Opacity does not disable the existing input surface.
    if((result.succeeded||result.previewRendered)&&canvas.style.opacity==='0')canvas.style.removeProperty('opacity');
    if(result.previewRendered&&!result.transitionPreview)transitionPreview=null;
    if(result.transitionPreview){
      transitionPreview=result.transitionPreview;
      framePreserver?.clear();
      // A pick index for the previous accepted pose cannot describe these
      // pixels. Keep canonical readiness/picking certification separate.
      cancelRequest('pick-click');cancelRequest('pick-hover');pickingRevision++;
    }
    if(result.datedPreview){
      if(result.datedPick)publishPickSnapshot(result.datedPick);
      navigation.accept(camera);return result;
    }
    if(result.navigationDeferred){if(!result.recoveryPreview)navigation.defer(camera);}
    else if(result.deferred){
      navigation.abandonWait();
      if(settleNavigation&&!input.isMoving())finishNavigationInteraction();
    }
    return result;
  }
  function finishNavigationInteraction(){
    settleNavigation=false;
    onWorldFitChange();labelContent.invalidate({countries:false});
    deps.domains.renderingDomain.endInteraction('three-move-end');
    invalidate('three-motion-refine');schedulePressureRecovery();
  }
  const input = createGlobeViewerInput({
    getCamera:() => navigation.target??camera,
    getPresentedCamera:()=>validTransitionPreview()&&transitionPreview.month?transitionPreview.camera:canRetainPublishedWorld()&&lastFrame?.size.width===viewport?.width&&lastFrame?.size.height===viewport?.height&&lastFrame?.dpr===viewport?.dpr?(validTransitionPreview()?transitionPreview.camera:lastCamera):null,
    getViewport:() => viewport, setCamera:(next,options)=>setCamera(next,{...options,gesture:true}), invalidate,
    beforeMovement:()=>{visitEpoch++;gpuLookahead.pause();framePreserver?.cancelScheduled();cancelPressureRecoveryTimer();cancelNeighborPrefetch();},
    onMovementStart:() => {settleNavigation=false;deps.domains.renderingDomain.beginInteraction('three-move');},
    onMovementEnd:() => {
      // The last input can be accepted after the wheel/pointer ends. Wait
      // for that complete pose before requesting the settled place viewport.
      if(navigation.isPending(lastCamera)){settleNavigation=true;invalidate('three-motion-refine');}
      else finishNavigationInteraction();
    },
    signal:lifetime.signal,
  });

  function attach(element) {
    host = element; canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;opacity:0';
    host.appendChild(canvas);input.attach(canvas);
    const captureRecoveryBitmap=createGlobeAsyncFrameReadback({readContext:()=>canvas.getContext('webgl2')});
    framePreserver=createGlobeFramePreservation({canvas,host,residency,maxBytes:Math.floor(cacheBudget.totalRenderBytes*.08),
      captureBitmap:(element,options)=>metrics.track('three.recovery-readback',()=>captureRecoveryBitmap(element,options)),
      requestCaptureFrame:()=>invalidate('three-idle-recovery-frame'),
      canCapture:()=>!disposed&&!lost&&ready&&!draftVisible&&!error&&!failedViewport&&!framePreserved&&
        !presentation.temporalPending()&&!isNavigationMoving()&&globalThis.document?.hidden!==true});
    const listen = (type, fn) => canvas.addEventListener(type, fn, {signal:lifetime.signal});
    listen('webglcontextlost', event => {
      event.preventDefault();framePreserver.cancelScheduled();cancelPressureRecoveryTimer();navigationPrefetch.cancel();navigation.reset(camera);transitionPreview=null;transitionPoseProbe=null;surface?.clearLodRetention();lost=true;contextRevision++;
      framePreserver.show(generation);input.onFrameUnavailable();ready=false;
      cancelRequest('pick-click');cancelRequest('pick-hover');notify('loading','그래픽 연결 복구 중');
    });
    listen('webglcontextrestored',()=>{
      const epoch=contextRevision;
      // Three's own restore listener is registered later on this canvas.
      // Do not touch its GL resource owners until that listener has run.
      queueMicrotask(()=>{
        if(disposed||!lost||epoch!==contextRevision)return;
        drawing.releaseTemporalWorld();drawing.clearWorldGpu();surface?.restoreCountryPaint();lost=false;contextRevision++;pickingChanged=true;
        presentation.rebaseContext();verifyLayout();invalidate('three-context-restored');
      });
    });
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
  const bordersNeeded = () => state.layerVisibility.objects!==false&&layerStyle(state.layerPresentation,'objects').boundaryVisible!==false;
  validateGlobePhysicalCatalog(spec.physical,spec.lodVersion);
  const physicalAssets = createGlobePhysicalAssets({
    loadMesh, loadStroke:(row, signal, priority = 20, descriptor = null) => descriptor?.sources
      ?loadTerritorialStroke(row,signal,priority,descriptor,'하천')
      :load(row,'stroke',{signal,priority}),
    byteBudget:cacheBudget.physicalCpuBytes, strokeBatchBytes:Math.floor(cacheBudget.borderBatchBytes/2), residency,
    speculativeByteBudget:Math.floor(cacheBudget.neighborBytes*.35),
  });
  let labelTier='medium',maxFramebufferWidth=Infinity,maxFramebufferHeight=Infinity;
  const labelCandidateLimit=()=>Math.floor(768*(labelTier==='coarse'?.65:labelTier==='high'?1.2:1)*Math.max(.25,Math.min(1,cacheBudget.totalRenderBytes/(320*1024*1024))));
  const pixelRatio=(width,height)=>globeRenderPixelRatio(width,height,window.devicePixelRatio,maxFramebufferWidth,maxFramebufferHeight);
  let optionalPressureBlocked=false;
  const pressureRecovery=createGlobePressureRecovery();
  let pressureRecoveryTimer=null;
  function cancelPressureRecoveryTimer() {
    if (pressureRecoveryTimer!==null)clearTimeout(pressureRecoveryTimer);
    pressureRecoveryTimer=null;
  }
  function resetGeometryPressure() {cancelPressureRecoveryTimer();pressureRecovery.reset();}
  const pressureViewKey=()=>JSON.stringify([generation,state.timelineCursor,geometry.territories.key,
    geometry.physical?.spec.identity??null,view.center,view.zoom,view.bearing,view.pitch,view.roll,
    viewport?.width,viewport?.height,viewport?.dpr,state.layerVisibility.objects,state.layerVisibility.lakes,state.layerVisibility.rivers,bordersNeeded()]);
  const canRestoreGeometry=()=>ready&&!disposed&&!lost&&!error&&!isNavigationMoving()&&!framePreserved&&!presentation.temporalPending()&&
    !requestScopes.has('territory-apply')&&!requestScopes.has('view-geometry')&&!catalog.pending;
  function schedulePressureRecovery() {
    if (!pressureRecovery.active()||pressureRecoveryTimer!==null||!canRestoreGeometry())return;
    const delay=pressureRecovery.nextDelay(pressureViewKey(),residency.pressure());
    if (delay===null)return;
    const expectedGeneration=generation;
    pressureRecoveryTimer=setTimeout(()=>{
      pressureRecoveryTimer=null;
      if (generation!==expectedGeneration||!canRestoreGeometry())return;
      if (!pressureRecovery.restore(pressureViewKey(),residency.pressure())) {schedulePressureRecovery();return;}
      cancelNeighborPrefetch();viewFailures.clear();
      clearViewPlans();outlines.retry();labelContent.invalidate();
      invalidate('three-refine-after-memory-recovery');
    },delay);
  }
  function recoverGeometryPressure(cause) {
    if (!pressureRecovery.enter(cause))return false;
    cancelPressureRecoveryTimer();optionalPressureBlocked=true;
    cancelRequest('initial-navigation');
    navigationPrefetch.cancel();cancelNeighborPrefetch();cancelOutlines();surface?.clearLodRetention();
    drawing.clearGpuPair();surface?.labels.cancelPending();surface?.cancelGpuActivations();labelContent.invalidate();
    // Release unpublished refinement packets without replacing the current
    // document's accepted geometry or reviving a previous historical scene.
    if (ready&&!framePreserved&&!presentation.temporalPending()&&acceptedTerritories===geometry.territories&&
        publishedMonth===state.timelineCursor&&acceptedPick?.generation===generation&&
        geometry.publishedBase&&geometry.publishedPhysical&&geometry.physical?.spec.identity===geometry.publishedPhysical.spec.identity) {
      cancelRequest('view-geometry');geometry.clearPendingView();catalog.cancel();
      geometry.restorePublished();
    }
    viewFailures.clear();clearViewPlans();
    catalog.cancelUnused();territorialAssets.cancelUnused();physicalAssets.cancelUnused();
    territorialAssets.releaseWarm();physicalAssets.releaseWarm();
    surface?.trimResidency({trimLabels:false});
    const needed=Number(cause?.requestedBytes);
    residency.reclaim(Number.isFinite(needed)&&needed>0?Math.min(needed,cacheBudget.pendingBytes):0);
    invalidate('three-same-lod-memory-recovery');return true;
  }
  let pressureWakeQueued=false;
  const offBudgetPressure=residency.onChange(()=>{
    if (pressureRecovery.active())schedulePressureRecovery();
    if (!optionalPressureBlocked||pressureWakeQueued||disposed||!ready)return;
    if(residency.isUnderPressure())return;
    pressureWakeQueued=true;
    queueMicrotask(()=>{
      pressureWakeQueued=false;
      if(!disposed&&ready&&optionalPressureBlocked&&!residency.isUnderPressure()&&!pressureRecovery.active()){
        optionalPressureBlocked=false;invalidate('three-active-budget-recovered');
      }
    });
  });
  const initialViewInteractive=()=>loaded&&!lost&&(initialLoading&&!firstCanonicalFrame||!!error||navigationFallback);
  const plannerOptions={spec,state,territorialAssets,physicalAssets,cacheBudget,paint,bordersNeeded,
    readView:()=>({camera,viewport,view}),readHistory:()=>history.directory,
    readAdmissionState:()=>({historyCatalogBytes:history.bytes,hydroMetadataBytes:hydroMetadata?spec.hydroMetadata.decodedBytes*2+hydroSlots.size*64:0,
      publishedBase:geometry.publishedBase,publishedPhysical:geometry.publishedPhysical,publishedPlanRevision:geometry.publishedPlanRevision,recovering:pressureRecovery.active(),preparing:!ready||framePreserved||presentation.temporalPending()})};
  const planner=createGlobeViewPlanner(plannerOptions);
  // A separate bounded memoization domain prevents speculative culling
  // from displacing the current frame's coverage proofs.
  let lookaheadView=null;
  const lookaheadPlanner=createGlobeViewPlanner({...plannerOptions,readView:()=>lookaheadView});
  function atLookahead(pose,size,work){
    const predicted=pose?.view&&pose?.frame?pose:createGlobeCamera(pose,size);
    lookaheadView={camera:predicted,viewport:size,view:predicted.view};
    try{return work();}finally{lookaheadView=null;}
  }
  // Warm the first turn's horizon reserve after the mandatory frame is drawn.
  async function warmInitialNavigation(territories,identity,requiredCatalog){
    if(!camera||!viewport||disposed||lost||residency.isUnderPressure())return;
    const pose=camera,size=viewport,controller=startRequest('initial-navigation'),signal=controller.signal;
    let remaining=Math.min(globeNavigationMarginAllowance(cacheBudget),cacheBudget.neighborBytes);
    const claim=spec=>{
      // Cap the sum of decoded input. The load gate separately charges
      // concurrent transport, worker scratch and restored buffers.
      const bytes=spec.decodedBytes;
      if(signal.aborted||disposed||lost||residency.isUnderPressure()||bytes>remaining)return false;
      remaining-=bytes;return true;
    };
    // Below mandatory coverage and ordinary viewport margins.
    const priority=GLOBE_INITIAL_NAVIGATION_PRIORITY;
    async function warmPackets(selection,padding){
      if(!selection||signal.aborted||!remaining)return;
      const {land,water}=atLookahead(pose,size,()=>{
        const lod=lookaheadPlanner.currentGeometryLod();
        const territoryAt=p=>lookaheadPlanner.territorialPlan(territories,p,null,lod,selection);
        const physicalAt=p=>lookaheadPlanner.physicalPlan(identity,p,null,lod,selection).rows;
        const extra=(rows,exact,owner)=>rows.filter(row=>!globeChunkSetContains(exact,[row])&&owner.packetState(row)==='missing');
        return {land:extra(territoryAt(padding),territoryAt(0),territorialAssets),
          water:extra(physicalAt(padding),physicalAt(0),physicalAssets)};
      });
      const options={signal,priority,claim};
      await Promise.all([
        ...water.map(row=>physicalAssets.warm({rows:[row]},options)),
        ...land.map(row=>territorialAssets.warm([row],options)),
      ]);
    }
    async function warmRing(padding){
      const request=atLookahead(pose,size,()=>lookaheadPlanner.catalogRequest(territories,identity,null,padding));
      const selection=await catalog.warmSelection(request,signal,priority,claim);
      if(selection&&!signal.aborted&&ready)invalidate('three-navigation-catalog-ready');
      await warmPackets(selection,padding);
    }
    try{
      const margins=planner.navigationMargins(),near=margins.at(-1),far=margins[1]??near;
      // Required pages already describe nearby offscreen packets. Start
      // those reads without waiting for the last optional catalog page.
      await Promise.all([warmPackets(requiredCatalog,near),warmRing(near)]);
      if(far!==near&&!signal.aborted&&remaining>0)await warmRing(far);
    }catch(cause){
      if(!signal.aborted&&!cause?.memoryPressure)reportOptionalError(cause,'첫 회전 주변 자료 준비 실패','PL-THREE-NAVIGATION-PREFETCH');
    }finally{controller.abort();finishRequest('initial-navigation',controller);}
  }
  const {currentGeometryLod,clear:clearViewPlans}=planner;
  const catalog=createGlobeCatalogReader({spec,cacheBudget,residency,load,territorialAssets,physicalAssets,planner,
    readHistory:()=>history.directory,readScene:()=>({generation,ready,temporalPending:presentation.temporalPending(),territories:geometry.territories,identity:geometry.physical?.spec.identity,recovering:pressureRecovery.active()}),
    onChanged:()=>{residencyDirty=true;planner.clearCatalogSelectionPlans();drawing?.clearAdmission();outlines.invalidatePlan();},
    onRequiredReady:(selection,scene)=>{
      // Do not start I/O for a stale processed pose while a newer raw
      // pointer/wheel event is still queued for the next frame.
      if(scene.generation!==generation||scene.territories!==geometry.territories||
          failedViewport||navigation.target!==camera||input.hasPendingCameraInput())return;
      optionalWork('eager-viewport-preparation',()=>drawing.prepareRequiredViewportGeometry(selection));
    },
    onRequiredError:cause=>{if(!recoverGeometryPressure(cause))failMapPreparation(cause);},
    onOptionalError:cause=>reportOptionalError(cause,'추가 지도 범위를 불러오지 못했습니다.','PL-THREE-CATALOG-PREFETCH'),invalidate});
  const requests={startRequest,requestCurrent,finishRequest,cancelRequest,has:name=>requestScopes.has(name),get:name=>requestScopes.get(name)};
  const geometry=createGlobeSceneGeometry({state,history,physicalResources:deps.physicalResources,territorialAssets,physicalAssets,planner,catalog,requests,viewFailures,paint,labelContent,
    initialize,readGeneration:()=>generation,isDisposed:()=>disposed,readVisitEpoch:()=>visitEpoch,
    readFrame:()=>({ready,acceptedTerritories,framePreserved,temporalPending:presentation.temporalPending(),publishedMonth,lastAdmission:drawing?.lastAdmission??null}),
    cancelNeighborPrefetch,recoverGeometryPressure,failMapPreparation,reportOptionalError,invalidate,
    onPickingChanged:()=>{pickingChanged=true;},onOutlineChanged:()=>outlines.invalidatePlan(),onRetentionChanged:()=>{residencyDirty=true;gpuLookahead.wake();}});
  const neighbor=createGlobeNeighborPrefetch({spec,history,catalog,planner,territorialAssets,physicalAssets,cacheBudget,residency,
    requests,
    readScene:()=>({disposed,lost,moving:isNavigationMoving(),framePreserved,temporalPending:presentation.temporalPending(),ready,
      pendingView:geometry.pendingView,physical:geometry.physical,recovering:pressureRecovery.active(),lastAdmission:drawing?.lastAdmission??null,publishedPhysical:geometry.publishedPhysical,monthDirection,basePrepared:geometry.basePrepared,generation}),
    readMonth:()=>state.timelineCursor});
  function readLookaheadScene(){
      const identity=geometry.physical?.spec.identity,territories=geometry.territories;
      const eligible=!!identity&&!disposed&&!lost&&!error&&!failedViewport&&ready&&!framePreserved&&
        !presentation.temporalPending()&&!pressureRecovery.active()&&publishedMonth===state.timelineCursor&&acceptedTerritories===territories;
      return {eligible,identity,territories,key:JSON.stringify([generation,contextRevision,state.timelineCursor,territories.key,identity,
        state.layerVisibility.objects,bordersNeeded(),state.layerVisibility.lakes,state.layerVisibility.rivers,viewport?.width,viewport?.height,viewport?.dpr])};
  }
  const peekLookahead=(role,row)=>role==='territory'||role==='border'?territorialAssets.peek(row):physicalAssets.peek(row);
  const gpuLookahead=createGlobeGpuLookahead({
    readScene:()=>{
      const scene=readLookaheadScene(),pressure=residency.isUnderPressure();
      const lod=geometry.publishedPhysical?.plan.lod,moving=isNavigationMoving(),frameId=lastFrame?.frameId;
      const free=!!surface&&!drawing?.gpuPairPreparing&&!requests.has('territory-apply')&&globalThis.document?.hidden!==true;
      // A requested tier different from the published tier already needs
      // foreground preparation. No optional upload may race that handover.
      const motionFree=moving&&selectGlobeLod({zoom:navigation.target?.view.zoom??view.zoom,enabled:lodEnabled})===lod&&
        !transitionPreview&&!geometry.requiredPending&&!catalog.requiredPending&&
        surface?.canRunMotionGpuLookahead(frameId)===true;
      return {...scene,eligible:scene.eligible&&!pressure,lod,moving,frameId,
        canWork:free&&(moving?motionFree:!geometry.pendingView&&!catalog.pending)};
    },
    peek:peekLookahead,
    prepare:(item,key,options)=>metrics.run(options?.moving?'three.gpu-lookahead-motion':'three.gpu-lookahead',
      ()=>surface.prepareGpuLookaheadItem(item,row=>peekLookahead(item.role,row),key,options)),
  });
  const navigationPrefetch=createGlobeNavigationPrefetch({cacheBudget,residency,lodEnabled,
    readScene:readLookaheadScene,onLodPlan:job=>gpuLookahead.submit(job),onCancel:()=>gpuLookahead.cancel(),
    makeRequest:(pose,size,scene)=>atLookahead(pose,size,()=>lookaheadPlanner.catalogRequest(scene.territories,scene.identity,null,0)),
    makePlan:(pose,size,scene,selection)=>atLookahead(pose,size,()=>{
      const lod=lookaheadPlanner.currentGeometryLod();
      const base=lookaheadPlanner.territorialPlan(scene.territories,0,null,lod,selection);
      const physical=lookaheadPlanner.physicalPlan(scene.identity,0,null,lod,selection);
      const publishedBase=geometry.publishedBase,publishedPhysical=geometry.publishedPhysical;
      if(publishedBase?.context===lookaheadPlanner.territorialContext(scene.territories,null,lod)&&
        globeChunkSetContains(publishedBase.plan,base)&&physicalAssets.covers(publishedPhysical?.plan,physical))return null;
      // A drag can give work already queued for the surrounding ring a
      // direction. Promote shared reads above that ring but below the
      // current viewport. This starts no new loads or GPU work.
      if(lod===publishedPhysical?.plan.lod){
        territorialAssets.promote(base,8);physicalAssets.promote(physical,8);
      }
      return {base,physical,key:JSON.stringify([scene.key,lookaheadPlanner.basePlanKey(base),physical.key])};
    }),
    warmSelection:catalog.warmSelection,cachedSelection:catalog.warmCachedSelection,
    useCachedOnly:(snapshot,prior,target,scene)=>{
      // Do not let a covered repeat drag fetch a hypothetical viewport.
      // Preserve directional warming for a genuinely new adjacent tier.
      const zooming=snapshot.gesture&&prior&&Math.abs(snapshot.camera.view.zoom-prior.camera.view.zoom)>.025;
      if(target.kind==='lod'&&zooming&&!geometry.hasPublishedLod(target.lod))return false;
      return atLookahead(snapshot.camera,snapshot.viewport,()=>{
        const request=lookaheadPlanner.catalogRequest(scene.territories,scene.identity,null,0),selection=catalog.peekSelection(request);
        if(!selection)return false;
        const lod=lookaheadPlanner.currentGeometryLod();
        return geometry.isRevisitCoverage({
          base:lookaheadPlanner.territorialPlan(scene.territories,0,null,lod,selection),
          physical:lookaheadPlanner.physicalPlan(scene.identity,0,null,lod,selection),
        });
      });
    },
    warmTerritory:territorialAssets.warm,warmPhysical:physicalAssets.warm,
    packetState:(role,row)=>role==='territory'||role==='border'?territorialAssets.packetState(row):physicalAssets.packetState(row)});
  const reportError=(...args)=>deps.feedback.reportOperationError(...args);
  const outlines=createGlobeOutlinePresentation({paint,territorialAssets,planner,readScene:()=>({ready,camera,viewport,surface,disposed}),residency,invalidate,reportError});
  const styles=createGlobePresentationSync({state,readPreferences:()=>deps.preferences.userPreferences,readActiveSlots:()=>geometry.activeSlotByKey,paint,labelContent});
  const labelFont=createGlobeLabelFont({state,readView:()=>view,isDisposed:()=>disposed,labelContent,invalidate,reportError});

  function initialize() {
    if (pending)return pending;
    pending = (async() => {
      notify('loading','지도 불러오는 중');
      const context = canvas.getContext('webgl2', {alpha:false, antialias:true});
      if (!context) {unsupported = true; throw Error('Three.js requires WebGL2');}
       const dimensions=context.getParameter(context.MAX_VIEWPORT_DIMS),bufferLimit=context.getParameter(context.MAX_RENDERBUFFER_SIZE);
       if(dimensions&&bufferLimit>0){maxFramebufferWidth=Math.min(dimensions[0],bufferLimit);maxFramebufferHeight=Math.min(dimensions[1],bufferLimit);}
      const threeUrl = new URL(spec.moduleUrl, document.baseURI);
      const [THREE, restored] = await Promise.all([import(threeUrl.href), initialCamera]);
      lifetime.signal.throwIfAborted();
      const palette = paint.initializePalette();
      surface = createThreeGlobeSurface(THREE, {canvas, context, palette, countryCount, hydroCount:spec.hydroCount, cacheBudget, residency, workScheduler,measure:metrics.run,
        onBeforeResize:()=>{if(firstCanonicalFrame)framePreserver.show(generation);},
        onOptionalError:(kind,cause)=>disableOptionalResource(kind,cause),onOutlineReady:()=>invalidate('three-outline-gpu-memory-recovered'),onOutlineEvicted:key=>outlines.onEvicted(key),
        onLabelReady:() => invalidate('three-label-sdf-ready'), onLabelError:(cause, {terminal = false} = {}) => deps.feedback.reportOperationError(cause, terminal?'지도 지명 SDF 계산에 실패하여 자동 재시도를 중단했습니다.':'지도 지명 SDF Worker를 사용할 수 없어 로컬 계산으로 전환했습니다.',terminal?'PL-THREE-SDF-002':'PL-THREE-SDF-001'), packets:{
        borderGroupCount:spec.borderOwners.length,
      }});
      // Each resident detail packet has a CPU copy and one GPU copy of its arrays.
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
    const width = host.clientWidth, height = host.clientHeight, dpr = pixelRatio(width,height), safe = readSafeInsets();
    if (!width||!height)return;
    const next = {width, height, dpr, ...safe};
    if (viewport&&Object.keys(next).every(key => viewport[key]===next[key]))return;
    framePreserver?.cancelScheduled();
    if (!viewport||viewport.width!==width||viewport.height!==height||viewport.dpr!==dpr)surface.resize(width, height, dpr);
    navigationPrefetch.cancel();lookaheadPlanner.clear();transitionPreview=null;transitionPoseProbe=null;viewport = next; camera = createGlobeCamera(navigation.target?.view??view, viewport);view=camera.view;navigation.reset(camera);input.resetFrameWait();
  }
  function syncCameraFromState(next = state.view) {
    if (!viewport)return;
    input.resetFrameWait();setCamera(createGlobeCamera(copyCamera(next, navigation.target?.view??view), viewport));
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
    const bounds = globeFeatureBounds(feature);
    return Boolean(bounds) && fitMapBounds(bounds);
  }
  // The frame renderer may hold the accepted bitmap or draw an uncertified initial preview.
  function checkViewportFailure(){
    if(failedViewport&&failedViewport.key===pressureViewKey())return navigationFallback?'draft':'hold';
    if(failedViewport){failedViewport=null;navigationFallback=true;viewFailures.clear();clearViewPlans();}
    return null;
  }
  function validTransitionPreview(){
    return !!transitionPreview&&ready&&!draftVisible&&!lost&&!disposed&&transitionPreview.generation===generation&&transitionPreview.contextRevision===contextRevision&&transitionPreview.viewport===viewport;
  }
  function canPreviewNavigation(){
    return navigation.isPending(lastCamera)&&canRetainPublishedWorld()&&!pressureRecovery.active()&&
      !residency.isUnderPressure()&&!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches&&
      lastFrame?.size.width===viewport.width&&lastFrame?.size.height===viewport.height&&lastFrame?.dpr===viewport.dpr;
  }
  // The preview planner is independent from the real target admission.
  // Cache-only proofs cannot fetch pages, activate a catalog, acquire a CPU
  // lease, cancel a pending pair, or change the exact requested camera.
  function previewCoverage(pose,preparedBase,preparedPhysical){
    const lod=preparedPhysical.plan.lod;
    if(selectGlobeLod({zoom:pose.view.zoom,enabled:lodEnabled})!==lod)return null;
    return atLookahead(pose,viewport,()=>{
      const identity=preparedPhysical.spec.identity,territories=geometry.territories;
      const needed=lookaheadPlanner.catalogRequest(territories,identity,null,0);
      const selection=catalog.peekSelection(needed);
      if(!selection||!catalogCovers(selection,needed))return null;
      const context=lookaheadPlanner.territorialContext(territories,null,lod);
      const base=lookaheadPlanner.territorialPlan(territories,0,null,lod,selection);
      const water=lookaheadPlanner.physicalPlan(identity,0,null,lod,selection);
      if(context!==preparedBase.context||!globeChunkSetContains(preparedBase.plan,base)||!physicalAssets.covers(preparedPhysical.plan,water))return null;
      return {lod,selection,limits:lookaheadPlanner.limitsForSelection(selection)};
    });
  }
  const makePreviewCamera=pose=>createGlobeCamera(pose,viewport);
  const presentedNavigationCamera=()=>validTransitionPreview()?transitionPreview.camera:lastCamera;
  function prepareResidentTransition(target){
    if(!canPreviewNavigation())return null;
    const base=geometry.publishedBase,physical=geometry.publishedPhysical,lod=physical.plan.lod;
    const presented=presentedNavigationCamera(),anchor=input.transitionAnchor();
    // An unchanged blocked target can receive many GPU/data wakeups.
    // Keep the prior boundary solve even when no intermediate pose is
    // covered yet; repeat only cache-only coverage proofs as data arrives.
    let boundaryGoal;
    if(selectGlobeLod({zoom:target.view.zoom,enabled:lodEnabled})!==lod){
      if(transitionPoseProbe?.presented!==presented||transitionPoseProbe.target!==target||
        transitionPoseProbe.viewport!==viewport||transitionPoseProbe.lod!==lod||transitionPoseProbe.anchor!==anchor){
        transitionPoseProbe={presented,target,viewport,lod,anchor,goal:residentLodTransitionPose({presented,target,lod,enabled:lodEnabled,anchor})};
      }
      boundaryGoal=transitionPoseProbe.goal;
    }
    return residentNavigationPose({presented,target,lod,enabled:lodEnabled,anchor,boundaryGoal,
      makeCamera:makePreviewCamera,covers:pose=>previewCoverage(pose,base,physical)});
  }
  function prepareNavigationRecovery(base,physical){
    if(!navigation.recoveryNeeded||!canPreviewNavigation())return null;
    // Pair identity is stable while it is active. If preparation replaces
    // that pair mid-animation, prefer the exact target instead of restarting.
    return navigation.recoveryPose({presented:presentedNavigationCamera(),makeCamera:makePreviewCamera,
      covers:pose=>previewCoverage(pose,base,physical),pair:physical,base,lodEnabled,anchor:input.transitionAnchor()});
  }
  const drawing=createGlobeFrameRenderer({spec,state,geometry,planner,catalog,requests,paint,styles,outlines,labelFont,labelContent,presentation,input:{...input,isMoving:isNavigationMoving},metrics,residency,pressureRecovery,readLabelLimit:labelCandidateLimit,
    optionalFaults,optionalWork,load,readContext:()=>({surface,camera,viewport,view,generation,contextRevision,lost,ready,error,disposed,draftVisible,lastCamera,acceptedTerritories,acceptedPhysical,framePreserved,
      initialCanvas:initialLoading&&!firstCanonicalFrame}),
    readOptionalBlocked:()=>optionalPressureBlocked,setOptionalBlocked:value=>{optionalPressureBlocked=value;},
    checkViewportFailure,initialViewInteractive,canRetainPublishedWorld,prepareResidentTransition,prepareNavigationRecovery,
    proveRecoveryTarget:(pose,base,physical)=>previewCoverage(pose,base,physical),onRecoveryDrawFailed:navigation.recoveryDrawFailed,bordersNeeded,reportError,reportOptionalError ,
    recoverGeometryPressure,failMapPreparation,reconcileResidency,invalidate,onDraftRendered:()=>{draftVisible=true;},onPickingChanged:()=>{pickingChanged=true;}});
  function detailStats(){
    const rows=acceptedRiverChunks,segments=rows.reduce((sum,row)=>sum+row.packet.count,0);
    return {requestedChunks:rows.length,visibleChunks:rows.length,activeSegments:segments};
  }
  const buildPickSnapshot=createGlobePickSnapshotBuilder();
  function publishPickSnapshot(draw){
    const previous=acceptedPick,next=buildPickSnapshot(previous,draw,pickingChanged);
    if(next===previous)return;
    if(!sameGlobePickScene(previous,next))cancelRequest('pick-click');
    if(!sameGlobeHoverScene(previous,next)){cancelRequest('pick-hover');pickingRevision++;}
    acceptedPick=next;pickingChanged=false;
  }
  let cleanupTicket=null;
  function cancelPublicationCleanup(){
    if(!cleanupTicket)return;
    const ticket=cleanupTicket;cleanupTicket=null;
    if(ticket.idle)globalThis.cancelIdleCallback?.(ticket.handle);else clearTimeout(ticket.handle);
  }
  function schedulePublicationCleanup(){
    if(cleanupTicket||disposed||!surface?.hasDeferredCleanup())return;
    const ticket={generation,idle:typeof globalThis.requestIdleCallback==='function',handle:null};
    cleanupTicket=ticket;
    const run=()=>{
      if(cleanupTicket!==ticket)return;
      cleanupTicket=null;
      if(disposed||lost||ticket.generation!==generation||isNavigationMoving())return;
      afterPublication('idle-cache-retirement',()=>reconcileResidency({moving:false}));
    };
    ticket.handle=ticket.idle?globalThis.requestIdleCallback(run,{timeout:250}):setTimeout(run,0);
  }
  const publicationWork={residentLedgerSkips:0};
  function reconcileResidency({moving=isNavigationMoving(),first=false,postPublish=false,residentOnly=false}={}){
    if(postPublish){
      // Skip only when all owner and GPU ledgers are already synchronized.
      // Actual memory pressure always goes through the existing reclaim path.
      if(residentOnly&&!residencyDirty&&!residency.isUnderPressure()&&
        residency.hasDirtyOwners()===false&&surface.hasPendingGeometryResidency()===false){
        const pressure=residency.pressure();
        if(pressure.totalBytes<=pressure.byteBudget){publicationWork.residentLedgerSkips++;return;}
      }
      // Protection/ledger updates remain synchronous. Optional batch/page
      // retirement may leave the rAF only while there is real headroom.
      surface.trimResidency({trimLabels:false});
      residency.syncOwners();residencyDirty=false;
      const pressure=residency.pressure();
      if(pressure.totalBytes>pressure.byteBudget||residency.isUnderPressure()){
        cancelPublicationCleanup();surface.trimResidency({trimLabels:true});residency.reclaim();
      }else if(!moving)schedulePublicationCleanup();
      return;
    }
    const surfaceChanged=surface.trimResidency({trimLabels:!moving});
    if(first||residencyDirty||surfaceChanged||residency.isUnderPressure()){
      residencyDirty=false;residency.reclaim();
    }
  }
  function commitVisualFrame(frame) {
    const draw = drawing.frame;
    if (!draw||draw.frame!==frame)return false;
    const first = !ready;
    let planChanged=false;
    if (!presentation.commitVisualFrame(frame, () => {
      ready = true;draftVisible=false;navigationFallback=false;lastFrame = frame; lastCamera = draw.camera;transitionPreview=null;transitionPoseProbe=null;
      acceptedTerritories = draw.territories; acceptedPhysical = draw.physical; acceptedRiverChunks = draw.riverChunks;
      // Pixel publication and picking are different responsibilities. If
      // an index fails, withdraw picking; never certify stale hit coverage.
      try {metrics.run('three.pick-publication',()=>publishPickSnapshot(draw));pickingFailure=null;}
      catch (cause) {
        acceptedPick=null;pickingChanged=true;cancelRequest('pick-click');cancelRequest('pick-hover');
        if (!pickingFailure)reportOptionalError(cause,'지도를 표시했지만 객체 선택 색인을 준비하지 못했습니다.','PL-THREE-PICK-INDEX');
        pickingFailure=cause;
      }
      drawing.discard();
      if(!draw.worldBase||!draw.residentOnly)planChanged=geometry.publish(draw,first);
    })) {drawing.discard(); return false;}
    const firstCanonical = !firstCanonicalFrame;
    firstCanonicalFrame = true;
    if(firstCanonical)loadGate.setConcurrency(cacheBudget.concurrentLoads);
    firstMapAt??=performance.now();worldDisplayed=draw.worldBase===true;
    drawing.releaseTemporalWorld();
    const motion=navigation.accept(draw.camera);
    if(motion.pending)invalidate('three-navigation-next-pose');
    else if(settleNavigation&&!input.isMoving())afterPublication('navigation-settled',finishNavigationInteraction);
    afterPublication('frame-preservation',()=>{
      framePreserver.hide();
      const moving=isNavigationMoving(),eligible=!framePreserved&&!presentation.temporalPending()&&!error&&!failedViewport;
      const pose=moving||!eligible?null:JSON.stringify([draw.month,frame.viewRevision,geometry.publishedPlanRevision,surface.appearanceRevision()]);
      framePreserver.observe(generation,frame.frameId,{moving,eligible,pose});
    });
    const lodState={enabled:lodEnabled&&!pressureRecovery.active(),lod:draw.physical.plan.lod,zoom:draw.camera.view.zoom,
      context:JSON.stringify([generation,contextRevision,draw.month,draw.territories.key,draw.physical.spec.identity,
        state.layerVisibility.objects,bordersNeeded(),draw.lakesVisible,draw.riversVisible])};
    if(draw.residentOnly){
      if(!draw.worldBase)afterPublication('lod-retention',()=>surface.observeLodPublication(lodState));
      afterPublication('cache-retirement',()=>reconcileResidency({moving:true,postPublish:true,residentOnly:true}));
      if(!draw.worldBase&&!isNavigationMoving())optionalWork('navigation-prefetch',()=>navigationPrefetch.observe(draw.camera,viewport));
      revision++;optionalWork('render-observer',()=>metrics.run('three.render-observer',()=>input.emit('render')));input.onFramePresented({caughtUp:!motion.pending});gpuLookahead.wake();return true;
    }
    // GPU disposal/cache cleanup follows publication. A cleanup exception
    // cannot retroactively reject the successfully displayed frame.
    if(planChanged)afterPublication('gpu-retirement',()=>surface.commitGpuPublication(lodState));
    else {
      afterPublication('lod-retention',()=>surface.observeLodPublication(lodState));
      if(!drawing.gpuPairPreparing)afterPublication('gpu-stage-release',surface.cancelGpuActivations);
    }
    afterPublication('draft-retirement',()=>surface.releaseInitialGlobe());
    if(planChanged)afterPublication('packet-retention',geometry.retainCpuResources);
    afterPublication('cache-retirement',()=>reconcileResidency({first,postPublish:true}));
    if (first) {
      optionalWork('metrics',()=>metrics.publish());
      notify('ready','지도 표시 준비 완료');invalidate('three-adjacent-viewport-chunks');
      if(firstCanonical&&catalog.active.key)warmInitialNavigation(draw.territories,draw.physical.spec.identity,catalog.active)
        .catch(cause=>reportOptionalError(cause,'첫 회전 주변 자료 준비 실패','PL-THREE-NAVIGATION-PREFETCH'));
    } else if (lastFailureCode&&!error) {
      lastFailureCode=null;failedViewport=null;notify('ready','지도 표시 준비 완료');
    }
    const month = state.timelineCursor, monthChanged = publishedMonth!==null&&month!==publishedMonth;
    if (monthChanged)monthDirection = Math.sign(globeHistoryMonthKey(month)-globeHistoryMonthKey(publishedMonth));
    publishedMonth = month;
    if (monthChanged)invalidate('three-adjacent-viewport-chunks');
    if (pressureRecovery.active())schedulePressureRecovery();
    else {
      if(!isNavigationMoving())optionalWork('navigation-prefetch',()=>navigationPrefetch.observe(draw.camera,viewport));
      // An adjacent-date prediction is not a reason to download more
      // geometry after a cached spatial revisit. Actual date changes and
      // first visits retain their existing neighbor preparation path.
      if(monthChanged||!geometry.isRevisitCoverage({base:draw.basePrepared.plan,physical:draw.physical.plan}))
        optionalWork('prefetch',()=>neighbor.schedule(month));
    }
    revision++;optionalWork('render-observer',()=>metrics.run('three.render-observer',()=>input.emit('render')));input.onFramePresented({caughtUp:!motion.pending});gpuLookahead.wake();return true;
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
  function invalidateCountryColors() {paint.markCountryInputs(); styles.sync(true); invalidate('three-country-colors');}
  function invalidatePalette() {paint.markPalette(); invalidate('three-palette');}
  function invalidatePhysicalStyle() {paint.markPhysicalStyle(); invalidate('three-physical-style');}
  function invalidateHydroVisibility() {paint.markHydroInputs(); styles.sync(true); paint.markLayers(); invalidate('three-hydro-visibility');}
  function invalidatePresentationStyle() {const placesChanged = styles.sync(true); paint.markPalette(); invalidate('three-presentation-style'); return placesChanged;}
  function setRenderQuality(value) {
    const key=value?.tier??'medium';
    if (key===qualityKey)return;
    qualityKey=key;labelTier=key;
    invalidate('three-label-quality');
  }
  const canPickFrame = () => !!acceptedPick&&(!transitionPreview||transitionPreview.month===state.timelineCursor&&acceptedPick.camera===transitionPreview.camera)&&ready&&!draftVisible&&!disposed&&!lost&&!framePreserved&&acceptedPick.generation===generation&&acceptedPick.viewport===viewport;
  const objectQuery = createGlobeObjectQuery({
    getAcceptedPick:() => acceptedPick, canPickFrame, cancelNeighborPrefetch, startRequest, finishRequest, refs,
    hydroFeaturesForSlots,
    isHydroFeatureVisible:feature => deps.physicalServices.isHydroFeatureVisible(feature),
    hydroFeatureById:id => deps.hydroModel.hydroFeatureById(id),
    admitHydroFeatures:(rows, options) => deps.physicalResources.admitHydroFeatures(rows, options),
  });
  const displayCamera = () => validTransitionPreview()?transitionPreview.camera:!draftVisible&&acceptedPick?.generation===generation?acceptedPick.camera:camera;
  const projection = Object.freeze({projectCoordinate:coord => displayCamera()?.projectCoordinate(coord)??null,
    projectVisibleCoordinate:(coord, options) => displayCamera()?.projectVisibleCoordinate(coord, options)??null,
    screenToGeo:point => canPickFrame()?acceptedPick.camera.screenToGeo(point):null, geographicBounds:() => camera?.geographicBounds()??null});
  const getRuntimeState = () => ({renderer:unsupported?'failed':'three', mapReady:ready&&!draftVisible, webglContextLost:lost, projectRenderBlocked:Boolean(error), moving:isNavigationMoving(),
    temporalPresentationPending:presentation.temporalPending(), temporalSourceAdmitted:presentation.ticket?.sourceAdmitted!==false,
    initialViewInteractive:initialViewInteractive(),
    memoryPressure:residency.isUnderPressure()});
  return Object.freeze({kind:'three', projection, get loaded() {return loaded;}, inputElement:() => canvas, subscribeInput:input.subscribeInput, isMoving:isNavigationMoving, attach, initialize,
    cameraSnapshot:() => camera?.view??null, getRenderPixelRatio:() => viewport?.dpr??pixelRatio(host?.clientWidth??1,host?.clientHeight??1), verifyLayout, syncCameraFromState, fitWorld, fitMapBounds, fitGeometry,
    isAtWorldView:() => Boolean(viewport&&Math.abs(view.zoom-worldFit().zoom)<0.01&&Math.abs(view.center[0]-15)<0.1&&Math.abs(view.center[1]-12)<0.1),
    panBy:input.panBy,
    setTerritorialFeatures:geometry.setTerritorialFeatures, preparePhysicalContext:geometry.preparePhysicalContext,
    prepareDatedTerritories:geometry.prepareDatedTerritories, releasePreparedStartupResources:geometry.releasePreparedStartupResources,
    setSelection(value) {labelContent.setSelection(value); paint.setSelection(value);},
    setInteractionStyle(value) {paint.setInteractionStyle(value); invalidate('three-interaction-style');},
    invalidateCountryColors, invalidateCountryPalette:invalidatePalette, invalidatePhysicalStyle, invalidateHydroVisibility, invalidatePresentationStyle, setRenderQuality,
    labelZoomVisibility:() => ({country:Boolean(camera&&camera.view.zoom>=COUNTRY_LABEL_MIN_ZOOM),
      places:Boolean(camera&&camera.view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR)}),
    invalidateLabelContent:labelContent.invalidate, getPickingRevision:() => pickingRevision, canPickFrame, queryObjectRefs:objectQuery.queryObjectRefs,
    setInitialMapLoading(value) {initialLoading = value;}, isStyleReady:() => loaded, flushInput:input.flushInput, prepareNavigationFrame, renderFrame:renderNavigationFrame, commitVisualFrame,
    canPresentVisualFrame:presentation.canPresentVisualFrame, prepareTemporalCountrySource:presentation.prepareTemporalCountrySource,
    beginTemporalViewTransition, admitTemporalViewTransition:presentation.admitTemporalViewTransition,
    finishTemporalViewTransition, waitForMapPresentation:presentation.waitForMapPresentation,
    waitForTemporalPresentation:presentation.waitForTemporalPresentation, getProjectGeneration:() => generation,
    preserveTemporalFrame() {surface?.clearLodRetention();framePreserver?.cancelScheduled();navigationPrefetch.cancel();cancelNeighborPrefetch(); framePreserved = true;}, isFramePreserved:() => framePreserved,
    resetProjectRenderState(options) {transitionPreview=null;transitionPoseProbe=null;cancelPublicationCleanup();framePreserver?.clear();input.resetFrameWait();navigation.reset(camera);drawing.clearGpuPair();generation = options.generation; geometry.clearWorld();geometry.clearFeatures(); ready = false; error = null;
        failedViewport=null;lastFailureCode=null;optionalFaults.clear();pickingFailure=null;navigationFallback=false;
        drawing.reset();worldDisplayed=false;firstMapAt=null;surface?.releaseInitialGlobe(); surface?.labels.cancelPending(); clearPreparation(); neighbor.reset(); publishedMonth = null; monthDirection = 0; cancelOutlines(); territorialAssets.releaseWarm(); physicalAssets.releaseWarm(); geometry.resetTemporal(); paint.resetProject(); labelContent.resetProject(); styles.reset(); outlines.reset();optionalPressureBlocked=false;resetGeometryPressure();catalog.reset();clearViewPlans();presentation.resetForProject(options);},
    noteNavigationFrameSample:sample=>{
       optionalWork('gpu-frame-timing',()=>surface?.noteGpuFrame(sample));
       optionalWork('gpu-lookahead-scheduling',()=>gpuLookahead.noteFrame(sample));
     },
    measureWork:metrics.track, measureSyncWork:metrics.run, failMapPreparation,
    reportAncillaryError:reportOptionalError,
    retryMapPreparation, getRuntimeState,
    getStats:() => ({...getRuntimeState(),gpuPairPreparing:drawing.gpuPairPreparing,...drawing.stats(),navigationWorld:{...drawing.worldStats(),displayed:worldDisplayed,firstMapAt},preservedScreen:framePreserver?.stats()??null,inputWork:input.frameStats(),navigationMotion:navigation.stats(lastCamera),mapReadiness:readyState(), displayedRevision:ready&&!draftVisible?revision:0, sourceRevision:revision,
      generation, certifiedRevision:ready&&!transitionPreview&&!draftVisible&&!lost&&!presentation.temporalPending()?revision:null,
      transitionPreview:validTransitionPreview()?{frameId:transitionPreview.frameId,lod:transitionPreview.lod,camera:transitionPreview.camera.view,month:transitionPreview.month??null}:null,
      frameId:lastFrame?.frameId,
      presentedFrame:ready&&!draftVisible&&lastFrame&&lastCamera&&lastFrame.projectGeneration===generation?{frameId:lastFrame.frameId, viewRevision:lastFrame.viewRevision,
        generation:lastFrame.projectGeneration, month:publishedMonth, camera:lastCamera.view, size:lastFrame.size, dpr:lastFrame.dpr,
        territorialSlots:acceptedTerritories.slots, riverDetailChunks:acceptedRiverChunks.length,
        riverDetailSegments:acceptedRiverChunks.reduce((count,row) => count+row.packet.count,0)}:null,
      drawCalls:surface?.drawCalls()??0,spatialRendering:surface?.spatialStats()??null,gpuFrame:surface?.gpuFrameStats()??null,performance:metrics.snapshot(),pickPublication:buildPickSnapshot.stats(),publicationWork:{...publicationWork},
      geometryLod:{requested:currentGeometryLod(),displayed:acceptedPhysical?.plan.lod??null,finest:GLOBE_FINE_LOD,enabled:lodEnabled},
      geometryPressureRecovery:pressureRecovery.stats(),
      draftVisible,errorCode:lastFailureCode,viewportError:failedViewport?.cause?.message??null,optionalErrors:[...optionalFaults].map(([kind,cause])=>({kind,code:cause?.code??null,message:cause?.message??String(cause)})),pickingError:pickingFailure?.message??null,
      countrySlotCount:acceptedTerritories.slots.length, activeHistoricalTerritories:acceptedTerritories.slots.filter(slot => slot>=baseSlots.length).length,
      physicalWaterIds:acceptedPhysical?.spec.waters.map(row => row.id)??[], visibleWaterChunks:acceptedPhysical?.waters.length??0,
      baseChunks:geometry.publishedBase?.parts.filter(row => row.role==='country'&&row.historySlot===undefined).length??0, territorialChunks:geometry.publishedBase?.parts.length??0, neighborPrefetch:neighbor.stats(),navigationPrefetch:navigationPrefetch.stats(),gpuLookahead:{...gpuLookahead.stats(),budget:surface?.gpuLookaheadStats()??null},navigationRequests:geometry.navigationRequestStats(),
      countryLabelCount:surface?.labels.visibleCount(false)??0,
      placeLabelCount:surface?.labels.visibleCount(true)??0, riverDetail:detailStats(),
      labelAtlasEntries:surface?.labels.atlasEntryCount()??0,
      territorialChunkCache:territorialAssets.stats(), historyCatalog:history.stats(),spatialCatalog:catalog.stats(), historicalMetadata:history.index.stats(), temporalPresentation:geometry.temporalStats(), paintWork:{...paint.stats(), ...outlines.stats(), ...labelContent.stats()}, physicalCache:physicalAssets.stats(), residentCache:surface?.cacheStats()??null,
      labelAtlas:surface?.labels.cacheStats()??null, hydroTextureUploads:surface?.hydroUploadStats()??null, packetWorker:packetTasks.stats(), workScheduler:workScheduler.stats(), residency:residency.stats(), persistence:assetReader.stats(), loadGate:loadGate.stats(), errorMessage:error?.message??null, initialLoading}),
    dispose() {navigationPrefetch.dispose();gpuLookahead.dispose();lookaheadPlanner.clear();cancelPublicationCleanup();drawing.clearGpuPair();cancelNeighborPrefetch();cancelPressureRecoveryTimer(); disposed = true;offBudgetPressure(); viewFailures.clear(); input.dispose(); lifetime.abort(); for (const name of requestScopes.keys())cancelRequest(name); cancelOutlines(); presentation.dispose();drawing.reset();geometry.dispose(); history.dispose();catalog.dispose(); territorialAssets.dispose(); physicalAssets.dispose(); hydroMetadataCache.dispose(); loadGate.dispose(); packetTasks.dispose(); surface?.dispose();framePreserver?.dispose(); workScheduler.dispose(); residency.dispose(); canvas?.remove();
      acceptedPick = acceptedPhysical = hydroMetadata = null;
      acceptedRiverChunks = []; hydroSlots.clear(); paint.dispose(); labelContent.dispose(); clearViewPlans(); surface=null;},
  });
}
