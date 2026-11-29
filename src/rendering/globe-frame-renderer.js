import { catalogCovers } from './globe-view-planner.js';
import { emptyGlobeCost,sumGlobeCosts,estimateGlobePlanCost } from './globe-active-budget.js';

// Frame assembly owns only the staged draw and its resource/admission diagnostics.
// Canonical publication, readiness and input lifecycle remain with the viewer.
export function createGlobeFrameRenderer({spec,state,geometry,planner,catalog,requests,paint,styles,outlines,labelFont,labelContent,presentation,input,metrics,residency,pressureRecovery,
  optionalFaults,optionalWork,load,readContext,readOptionalBlocked,setOptionalBlocked,checkViewportFailure,initialViewInteractive,canRetainPublishedWorld,
  bordersNeeded,reportError,reportOptionalError,navigationPrefetch,recoverGeometryPressure,failMapPreparation,reconcileResidency,invalidate,onDraftRendered,onPickingChanged}){
  const {currentGeometryLod,activeCost,admitView,catalogRequest}=planner;
  const {ensure:ensureViewportCatalog}=catalog;
  const {startRequest,requestCurrent,finishRequest,cancelRequest}=requests;
  const graticuleNeeded=()=>state.backgroundSettings?.graticule!==false&&state.resourceCapabilities?.graticule!==false;
  const gridBudgetRows=[{role:'graticule',kind:'stroke',spec:spec.graticule}];
  const failedLineLayers=new Set();
  const navigationStats={coveredFastFrames:0,plannedFrames:0,coverageDeferredFrames:0,stagedReuseFrames:0,gpuDeferredFrames:0};
  let drawnFrame=null,lastAdmission=null,activeBudgetStats=null,gpuPairPreparing=false,drawCount=0;
  let initialGlobeFrame=null,initialGlobeDrawCount=0,initialGlobeFailureContext=-1;
  function prepareInitialPreview({contextRevision,disposed,lost,surface,camera,viewport}){
    if(initialGlobeFailureContext===contextRevision||disposed||lost||!surface||!camera||!viewport)return false;
    try{return surface.prepareInitialGlobe(camera,viewport.width,viewport.height);}
    catch(cause){initialGlobeFailureContext=contextRevision;reportOptionalError(cause,'초기 지도 미리보기 준비 실패','PL-THREE-DRAFT');return false;}
  }
  function ensureLineLayer(surface,name, wanted, has, install, row, label) {
    surface.setLayerVisibility(name, wanted);
    if (!wanted) {cancelRequest(name); failedLineLayers.delete(name); return true;}
    if (has())return true;
    if (failedLineLayers.has(name)||requests.has(name))return false;
    const controller = startRequest(name);
    load(row,'stroke', {phase:'background', priority:2, label, signal:controller.signal}).then(packet => {
      if (!requestCurrent(name, controller))return;
      install(packet); invalidate('three-'+name+'-ready');
    }).catch (error => {
      if (!requestCurrent(name, controller))return;
      failedLineLayers.add(name);
      if (!error?.memoryPressure)reportError(error, label+'을 불러오지 못했습니다.','PL-THREE-LINE-LAYER-001');
    }).finally(() => finishRequest(name, controller));
    return false;
  }
  function renderFrame(frame) {
    try {return renderFrameOnce(frame);}
    catch (cause) {
      if (!readContext().error&&!recoverGeometryPressure(cause)) {
        failMapPreparation(cause);
      } else if (readContext().error) {
        // The fallback itself failed (e.g. shader/context loss). Do not
        // schedule an endless sequence of attempts for the same error.
        reportOptionalError(cause,'초기 지도 표시를 갱신하지 못했습니다.','PL-THREE-DRAFT');
      }
      input.onFrameUnavailable();
      return {frameId:frame.frameId,viewRevision:frame.viewRevision,projectionRevision:frame.projectionRevision,deferred:true};
    }
  }
  function renderFrameOnce(frame) {
    const context=readContext();
    const {surface,camera,viewport,view,generation,contextRevision,lost,ready,error,draftVisible,lastCamera,acceptedTerritories,acceptedPhysical,framePreserved}=context;
    let optionalPressureBlocked=readOptionalBlocked();
    const base = {frameId:frame.frameId, viewRevision:frame.viewRevision, projectionRevision:frame.projectionRevision};
    if(surface&&!lost)surface.beginGpuFrame(frame.frameId);
    const residentDraw=()=>{
      if(!canRetainPublishedWorld()||!surface||!camera||!viewport||frame.projectGeneration!==generation||
        paint.needsUpdate()||!surface.hasActivePair(geometry.publishedBase.parts,geometry.publishedPhysical,geometry.territories.view))return false;
      const keepLabels=prepareFrameLabels(lastAdmission?.limits.labelCandidates??0,true,!optionalPressureBlocked);
      const keepOutlines=prepareFrameOutlines(lastAdmission,activeCost(geometry.publishedBase.plan,geometry.publishedPhysical.plan),!optionalPressureBlocked);
      return metrics.run('three.resident-submit',()=>surface.drawResident(camera,viewport.width,viewport.height,geometry.publishedBase.parts,geometry.publishedPhysical,
        keepOutlines,keepLabels,optionalFaults));
    };
    // Do not paint a newly exposed area with an incomplete old world. Hold
    // the last complete canvas until coverage and resources are verified.
    const defer = () => {
      let previewRendered=false,previewRetained=false;
      if (!ready&&initialViewInteractive()&&surface&&camera&&viewport&&frame.projectGeneration===generation) {
        paint.refreshPalette(surface);
        const phase=prepareInitialPreview(context)?surface.drawInitialGlobe(camera,viewport.width,viewport.height):null;
        if(!phase&&initialGlobeFailureContext!==contextRevision)invalidate('three-initial-globe-pending');
        if(phase==='retained')previewRetained=true;
        else if (phase) {
          onDraftRendered();previewRendered=true;
          initialGlobeFrame={frameId:frame.frameId,camera:camera.view,
            size:{width:viewport.width,height:viewport.height},dpr:viewport.dpr,phase,drawCount:++initialGlobeDrawCount};
        }
      }
      if(previewRendered||previewRetained)input.onFramePresented();
      else if(error||lost||viewportFailure)input.onFrameUnavailable();
      else if((ready||initialViewInteractive())&&camera)input.onFrameDeferred();
      return {...base,deferred:true,previewRendered};
    };
    const viewportFailure=checkViewportFailure();
    if(viewportFailure==='draft')return defer();
    if(viewportFailure==='hold'){
      input.onFrameUnavailable();
      return {...base,deferred:true};
    }
    if (!geometry.features||lost||error||frame.projectGeneration!==generation||requests.has('territory-apply')||!presentation.countrySourceAdmitted(geometry.territories.key))return defer();
    styles.sync();paint.refreshPalette(surface);
    if (!geometry.physical)return defer();
    const gridWanted=graticuleNeeded()&&!optionalFaults.has('graticule');
    optionalWork('graticule',()=>ensureLineLayer(surface,'graticule',gridWanted,surface.hasGraticule,surface.installGraticule,spec.graticule,'경위선'),false);
    if(!gridWanted)surface.setLayerVisibility('graticule',false);
    const moving=ready&&input.isMoving()&&!framePreserved&&!presentation.temporalPending();
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    if(moving&&!optionalPressureBlocked)optionalWork('navigation-prefetch',()=>navigationPrefetch.schedule(input.predict,viewport));
    const completeFrame=(basePrepared,physical,residentOnly=false)=>{
      const gpuFrame=surface.gpuFrameStats();
      if(Object.values(gpuFrame.deferred).some(Boolean))invalidate('three-gpu-frame-work-pending');
      if(!residentOnly)activeBudgetStats={...activeBudgetStats,gpuFrame};
      drawCount++;
      drawnFrame={frame,camera,viewport,territories:geometry.territories,basePrepared,physical,
        visibleSlots:paint.visibleSlots(),riverChunks:detailRows(physical,view.zoom),
        pickTerritoryPlan:basePrepared.plan,pickPhysicalPlan:physical.plan,
        labelHit:surface.labels.hitSnapshot(),lakesVisible:state.layerVisibility.lakes!==false,
        riversVisible:state.layerVisibility.rivers!==false,generation,contextRevision,month:state.timelineCursor,
        hydroVisibilityKey:styles.hydroVisibilityKey(),residentOnly};
      return {...base,succeeded:true,presentationReady:true};
    };
    const publishResident=()=>residentDraw()?completeFrame(geometry.publishedBase,geometry.publishedPhysical,true):null;
    // Steady navigation over a fully resident guard region does not need
    // a replacement admission, transition-cost calculation, or new GPU
    // batch plan. Prove coverage against the complete indexed catalog.
    if(moving&&!optionalPressureBlocked&&canRetainPublishedWorld()&&!paint.needsUpdate()&&
      !geometry.pendingView&&!catalog.pending&&geometry.basePrepared===geometry.publishedBase&&geometry.physical===geometry.publishedPhysical&&
      lastAdmission?.selection===catalog.active&&lastAdmission?.guardPadding>0&&currentGeometryLod()===geometry.publishedPhysical.plan.lod){
      const guard=lastAdmission.guardPadding??0;
      if(catalogCovers(catalog.active,catalogRequest(geometry.territories,geometry.physical.spec.identity,null,guard))){
        const coverage=geometry.publishedCoverage(lastAdmission,guard);
        if(coverage){const result=publishResident();if(result){navigationStats.coveredFastFrames++;return result;}}
      }
    }
    navigationStats.plannedFrames++;
    const selection=ensureViewportCatalog(geometry.territories,geometry.physical.spec.identity);
    if (!selection){navigationStats.coverageDeferredFrames++;return defer();}
    const targetAdmission=admitView(geometry.territories,geometry.physical.spec.identity,null,selection);
    lastAdmission=targetAdmission;
    const retained=geometry.publishedCoverage(targetAdmission);
    const usingPublished=!geometry.ensureViewportGeometry(targetAdmission,retained);
    if(usingPublished&&!retained){navigationStats.coverageDeferredFrames++;return defer();}
    const admission=usingPublished?retained:targetAdmission;
    const renderBase=usingPublished?geometry.publishedBase:geometry.basePrepared;
    const renderPhysical=usingPublished?geometry.publishedPhysical:geometry.physical;
    // Covered motion uses the published resources and current visibility,
    // without allocating a replacement world or preparing optional layers.
    if(moving&&renderBase===geometry.publishedBase&&renderPhysical===geometry.publishedPhysical){
      const result=publishResident();if(result)return result;
    }
    // Retain an older complete view while moving, but allow a replacement
    // when the gesture leaves its coverage. Otherwise a long drag would
    // display missing regions until the pointer was released.
    // The usual settled frame has a single preparation/submission path.
    // Only missing resources consume the existing bounded upload allowance.
    const physicalChanged=!surface.hasActivePhysical(renderPhysical);
    gpuPairPreparing=true;
    // Initialize real paint before first offscreen geometry upload, avoiding a zero-filled texture followed by a full rewrite.
    if(paint.needsUpdate())metrics.run('three.paint',()=>paint.updatePaint(surface,{activeSlots:geometry.activeSlots,activeSlotByKey:geometry.activeSlotByKey,features:geometry.features,bordersNeeded}));
    if(!surface.prepareGpuFrame(camera,viewport.width,viewport.height)||
      !surface.activateTerritorialChunks(geometry.territories.view,renderBase.parts)||
      !surface.activatePhysicalContext(renderPhysical)){
      reconcileResidency({moving});
      invalidate('three-gpu-pair-pending');
      // Stage new CPU-side GPU objects while still displaying the complete
      // resident region. No missing tile or alternate LOD may be published.
      if(retained){const result=publishResident();if(result){navigationStats.stagedReuseFrames++;return result;}}
      navigationStats.gpuDeferredFrames++;return defer();
    }
    surface.commitGpuActivations();
    if(physicalChanged)paint.markHydroStyle();
    gpuPairPreparing=false;
    presentation.markTemporalFrame(frame);
    if(!presentation.canPresentVisualFrame(frame))return defer();
    const prepared=prepareSurface();
    if(!prepared){reconcileResidency({moving});invalidate('three-gpu-frame-work-pending');return defer();}
    const submitted=metrics.run('three.submit-frame',()=>surface.submitPreparedDraw(prepared,camera,viewport.width,viewport.height));
    if(!submitted)return defer();
    return completeFrame(renderBase,renderPhysical);

    function prepareFrameLabels(limit,motion,allowed){
      if(!allowed||optionalFaults.has('labels')||optionalFaults.has('draw'))return false;
      return optionalWork('labels',()=>{
        const needed=labelFont.needed(),fontAvailable=labelFont.ensure(needed);
        labelContent.refreshView({camera,view,moving:motion});
        if(labelContent.needsUpdate())metrics.run('three.label-content',()=>labelContent.update({
          surface,camera,view,features:geometry.features,activeSlots:geometry.activeSlots,fontReady:fontAvailable&&labelFont.ready(),needed}));
        surface.prepareLabels(camera,viewport.width,viewport.height,false,limit,{moving:motion});
        return true;
      },false);
    }
    function prepareFrameOutlines(admission,requiredCost,allowed){
      if(!admission)return false;
      const gridCost=gridWanted?estimateGlobePlanCost(gridBudgetRows):emptyGlobeCost();
      return optionalWork('outlines',()=>outlines.request(admission,sumGlobeCosts(requiredCost,gridCost),allowed&&!optionalFaults.has('draw')),false);
    }
    function prepareSurface(){
    const requiredCost=activeCost(renderBase.plan,renderPhysical.plan);
    if(lastCamera!==camera||acceptedTerritories!==geometry.territories||acceptedPhysical!==renderPhysical)onPickingChanged();
    if (paint.needsUpdate())metrics.run('three.paint', () => paint.updatePaint(surface, {activeSlots:geometry.activeSlots, activeSlotByKey:geometry.activeSlotByKey, features:geometry.features, bordersNeeded}));
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    const allowAncillary=ready&&!draftVisible&&!pressureRecovery.active()&&!optionalPressureBlocked&&!optionalFaults.has('draw');
    const allowOptional=!moving&&allowAncillary;
    const labelLimit=allowAncillary&&!optionalFaults.has('labels')?admission.limits.labelCandidates:0;
    const keepLabels=prepareFrameLabels(labelLimit,moving,allowAncillary);
    if(!keepLabels&&optionalPressureBlocked)labelContent.invalidate({countries:false});
    const keepOutlines=prepareFrameOutlines(admission,requiredCost,allowAncillary);
    activeBudgetStats={requestedLod:targetAdmission.requestedLod,targetLod:targetAdmission.lod,admittedLod:admission.lod,
      moving,usingPublishedCoverage:usingPublished,labelCandidateLimit:labelLimit,memoryOverBudget:admission.memoryOverBudget,memoryRecovery:pressureRecovery.active(),
      limits:admission.limits,
      required:admission.cost,active:requiredCost,transitionBytes:admission.transitionBytes,gpuFrame:surface.gpuFrameStats(),optional:{outlineOmitted:outlines.omitted(),allowed:allowOptional}};
    return metrics.run('three.prepare-surface',()=>surface.prepareDraw(camera,viewport.width,viewport.height,
      allowOptional,optionalFaults,moving,keepOutlines,keepLabels));
    }
  }
  const detailRowsByPhysical=new WeakMap(),noDetails=Object.freeze([]);
  function detailRows(value,zoom){
    if(!value||state.layerVisibility.rivers===false)return noDetails;
    let rows=detailRowsByPhysical.get(value);
    if(!rows){rows=value.riverChunks.filter(row=>row.role==='detail');detailRowsByPhysical.set(value,rows);}
    return rows.every(row=>zoom>=row.minZoom)?rows:rows.filter(row=>zoom>=row.minZoom);
  }
  function measurePublication(planChanged){
    if (activeBudgetStats&&(!input.isMoving()||planChanged)) {
      const {surface}=readContext();
      const measured=residency.pressure(),spatial=surface.spatialStats();
      activeBudgetStats={...activeBudgetStats,measured:{protectedBytes:measured.protectedBytes,workingBytes:measured.workingBytes,
        totalBytes:measured.totalBytes,byteBudget:measured.byteBudget,triangles:spatial.triangles,segments:spatial.segments,drawCalls:surface.drawCalls(),
        memoryOverBudget:measured.protectedBytes+measured.workingBytes>measured.byteBudget}};
    }
  }
  function retry(){initialGlobeFailureContext=-1;failedLineLayers.clear();}
  function reset(){drawnFrame=lastAdmission=activeBudgetStats=null;gpuPairPreparing=false;}
  return Object.freeze({renderFrame,measurePublication,retry,reset,discard:()=>{drawnFrame=null;},
    clearAdmission:()=>{lastAdmission=null;},clearGpuPair:()=>{gpuPairPreparing=false;},
    get frame(){return drawnFrame;},get lastAdmission(){return lastAdmission;},get gpuPairPreparing(){return gpuPairPreparing;},
    stats:()=>({drawCount,initialGlobeFrame,activeRenderBudget:activeBudgetStats,navigation:{...navigationStats,
      basePending:geometry.pendingView?.base.length??0,physicalPending:geometry.pendingView?.physical.rows.length??0,catalogPending:catalog.pending?.pages.length??0}})});
}
