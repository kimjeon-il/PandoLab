import { catalogCovers } from './globe-view-planner.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';
import { emptyGlobeCost,sumGlobeCosts,estimateGlobePlanCost } from './globe-memory-plan.js';

// Frame assembly owns only the staged draw and its resource/admission diagnostics.
// Canonical publication, readiness and input lifecycle remain with the viewer.
export function createGlobeFrameRenderer({spec,state,geometry,planner,catalog,requests,paint,styles,outlines,labelFont,labelContent,presentation,input,metrics,residency,pressureRecovery,
  optionalFaults,optionalWork,load,readContext,readLabelLimit=()=>768,readOptionalBlocked,setOptionalBlocked,checkViewportFailure,initialViewInteractive,canRetainPublishedWorld,
  bordersNeeded,reportError,reportOptionalError,recoverGeometryPressure,failMapPreparation,reconcileResidency,invalidate,onDraftRendered,onPickingChanged}){
  const {currentGeometryLod,activeCost,admitView,catalogRequest}=planner;
  const {ensure:ensureViewportCatalog}=catalog;
  const {startRequest,requestCurrent,finishRequest,cancelRequest}=requests;
  const graticuleNeeded=()=>state.backgroundSettings?.graticule!==false&&state.resourceCapabilities?.graticule!==false;
  const gridBudgetRows=[{role:'graticule',kind:'stroke',spec:spec.graticule}];
  const lineFailures=createGlobePlanFailures({residency,onRetry:()=>invalidate('three-line-memory-recovered')});
  const navigationStats={coveredFastFrames:0,plannedFrames:0,coverageDeferredFrames:0,stagedReuseFrames:0,gpuDeferredFrames:0};
  let drawnFrame=null,lastAdmission=null,gpuPairPreparing=false,drawCount=0;
  let initialGlobeFrame=null,initialGlobeDrawCount=0,initialGlobeFailureContext=-1;
  const noSlots=Object.freeze([]);
  function ensureLineLayer(surface,name, wanted, has, install, row, label,priority=2) {
    surface.setLayerVisibility(name, wanted);
    if (!wanted) {cancelRequest(name); lineFailures.clear(); return true;}
    if (has())return true;
    if (requests.has(name)||!lineFailures.allow(name,false))return false;
    const controller = startRequest(name);
    load(row,'stroke', {phase:'background', priority, label, signal:controller.signal}).then(packet => {
      if (!requestCurrent(name, controller))return;
      install(packet);lineFailures.clear();invalidate('three-'+name+'-ready');
    }).catch (error => {
      if (!requestCurrent(name, controller))return;
      const result=lineFailures.fail(name,false,error);
      if (result==='permanent')reportError(error, label+'을 불러오지 못했습니다.','PL-THREE-LINE-LAYER-001');
    }).finally(() => {
      const current=requestCurrent(name,controller);
      finishRequest(name,controller);
      if(current)invalidate('three-'+name+'-settled');
    });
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
    const gridWanted=graticuleNeeded()&&!optionalFaults.has('graticule');
    if(surface&&!lost&&!error&&frame.projectGeneration===generation){
      optionalWork('graticule',()=>ensureLineLayer(surface,'graticule',gridWanted,surface.hasGraticule,surface.installGraticule,spec.graticule,'경위선',ready?2:20),false);
      if(!gridWanted)surface.setLayerVisibility('graticule',false);
    }
    function drawDraft(pair,alreadyActive=false){
      if(!pair||ready||error||lost||!initialViewInteractive()||!surface||!camera||!viewport||
        frame.projectGeneration!==generation||initialGlobeFailureContext===contextRevision)return false;
      try{
        paint.refreshPalette(surface);
        if(!alreadyActive){
          if(!surface.prepareGpuPair(pair.territories.view,pair.base.parts,pair.physical)){
            invalidate('three-startup-gpu-pair-pending');return false;
          }
          surface.commitGpuActivations();
        }
        for(const layer of ['lakes','rivers'])surface.setLayerVisibility(layer,state.layerVisibility[layer]!==false);
        const phase=surface.drawInitialGlobe(camera,viewport.width,viewport.height,
          state.layerVisibility.objects===false?noSlots:pair.territories.slots,{gridWanted,optionalFaults});
        if(!phase){
          if(Object.values(surface.gpuFrameStats().deferred).some(Boolean))invalidate('three-startup-gpu-work-pending');
          return false;
        }
        onDraftRendered();
        const spatial=surface.spatialStats();
        initialGlobeFrame={frameId:frame.frameId,generation,contextRevision,camera:camera.view,
          size:{width:viewport.width,height:viewport.height},dpr:viewport.dpr,phase,drawCount:++initialGlobeDrawCount,
          lod:pair.physical.plan.lod,graticuleDrawCalls:spatial.graticuleDrawCalls??0,submittedTriangles:spatial.submittedTriangles};
        if(!surface.reducedMotion())invalidate('three-startup-land-pulse');
        return true;
      }catch(cause){
        initialGlobeFailureContext=contextRevision;surface.releaseInitialGlobe();
        reportOptionalError(cause,'초기 지도 미리보기 준비 실패','PL-THREE-DRAFT');return false;
      }
    }
    const residentDraw=()=>{
      if(!canRetainPublishedWorld()||!surface||!camera||!viewport||frame.projectGeneration!==generation||
        paint.needsUpdate()||!surface.hasActivePair(geometry.publishedBase.parts,geometry.publishedPhysical,geometry.territories.view))return false;
      const keepLabels=prepareFrameLabels(readLabelLimit(),true,!optionalPressureBlocked);
      const keepOutlines=prepareFrameOutlines(lastAdmission,activeCost(geometry.publishedBase.plan,geometry.publishedPhysical.plan),!optionalPressureBlocked);
      const drawn=metrics.run('three.resident-submit',()=>surface.drawResident(camera,viewport.width,viewport.height,geometry.publishedBase.parts,geometry.publishedPhysical,
        keepOutlines,keepLabels,optionalFaults));
      if(!drawn&&Object.values(surface.gpuFrameStats().deferred).some(Boolean))invalidate('three-gpu-frame-work-pending');
      return drawn;
    };
    // Do not paint a newly exposed area with an incomplete old world. Hold
    // the last complete canvas until coverage and resources are verified.
    const defer = (pair=null,alreadyActive=false) => {
      const previewRendered=drawDraft(pair,alreadyActive);
      if(previewRendered)input.onFramePresented();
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
    if (!geometry.features||lost||error||frame.projectGeneration!==generation||requests.has('territory-apply')||!presentation.countrySourceAdmitted(geometry.territories.key))return defer(!ready&&!error&&!lost&&camera&&viewport?geometry.initialPreviewPair():null);
    styles.sync();paint.refreshPalette(surface);
    if (!geometry.physical)return defer();
    const moving=ready&&input.isMoving()&&!framePreserved&&!presentation.temporalPending();
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    const completeFrame=(basePrepared,physical,residentOnly=false)=>{
      const gpuFrame=surface.gpuFrameStats();
      if(Object.values(gpuFrame.deferred).some(Boolean))invalidate('three-gpu-frame-work-pending');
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
      geometry.basePrepared===geometry.publishedBase&&geometry.physical===geometry.publishedPhysical&&
      lastAdmission?.selection===catalog.active&&lastAdmission?.guardPadding>0&&currentGeometryLod()===geometry.publishedPhysical.plan.lod){
      const guard=lastAdmission.guardPadding??0;
      if(catalogCovers(catalog.active,catalogRequest(geometry.territories,geometry.physical.spec.identity,null,guard))){
        const coverage=geometry.publishedCoverage(lastAdmission,guard);
        if(coverage){
          geometry.discardObsoleteViewportPreparation(coverage);
          if(gpuPairPreparing){surface.cancelGpuActivations();gpuPairPreparing=false;}
          const result=publishResident();if(result){navigationStats.coveredFastFrames++;return result;}
        }
      }
    }
    navigationStats.plannedFrames++;
    const selection=metrics.run('three.catalog-plan',()=>ensureViewportCatalog(geometry.territories,geometry.physical.spec.identity));
    if (!selection){navigationStats.coverageDeferredFrames++;return defer();}
    const targetAdmission=metrics.run('three.coverage-plan',()=>admitView(geometry.territories,geometry.physical.spec.identity,null,selection));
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
      if(gpuPairPreparing){surface.cancelGpuActivations();gpuPairPreparing=false;}
      const result=publishResident();if(result)return result;
    }
    // Retain an older complete view while moving, but allow a replacement
    // when the gesture leaves its coverage. Otherwise a long drag would
    // display missing regions until the pointer was released.
    // The usual settled frame has a single preparation/submission path.
    // Only missing resources consume the existing bounded upload allowance.
    const physicalChanged=!surface.hasActivePhysical(renderPhysical);
    gpuPairPreparing=true;
    if(!metrics.run('three.gpu-prepare',()=>surface.prepareGpuPair(geometry.territories.view,renderBase.parts,renderPhysical))){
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
    const pair={base:renderBase,physical:renderPhysical,territories:geometry.territories};
    if(!presentation.canPresentVisualFrame(frame))return defer(pair,true);
    // A fully prepared pair can be shown in loading colors for a frame.
    // Do not delay an accepted canonical map by an artificial timer.
    if(!ready&&initialViewInteractive()&&initialGlobeFailureContext!==contextRevision&&
      (initialGlobeFrame?.generation!==generation||initialGlobeFrame?.contextRevision!==contextRevision)){
      // Under memory pressure the grid remains optional and cannot block publication.
      if(gridWanted&&!surface.hasGraticule()&&requests.has('graticule')&&
        !pressureRecovery.active()&&!residency.isUnderPressure())return defer();
      if(drawDraft(pair,true)){
        invalidate('three-startup-canonical-presentation');input.onFramePresented();
        return {...base,deferred:true,previewRendered:true};
      }
    }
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
        metrics.run('three.label-layout',()=>surface.prepareLabels(camera,viewport.width,viewport.height,false,limit,{moving:motion}));
        return true;
      },false);
    }
    function prepareFrameOutlines(admission,requiredCost,allowed){
      if(!admission||optionalFaults.has('outlines')||optionalFaults.has('draw'))return false;
      const gridCost=gridWanted?estimateGlobePlanCost(gridBudgetRows):emptyGlobeCost();
      return optionalWork('outlines',()=>metrics.run('three.outline-plan',()=>outlines.request(admission,sumGlobeCosts(requiredCost,gridCost),allowed&&!optionalFaults.has('draw'))),false);
    }
    function prepareSurface(){
    const requiredCost=activeCost(renderBase.plan,renderPhysical.plan);
    if(lastCamera!==camera||acceptedTerritories!==geometry.territories||acceptedPhysical!==renderPhysical)onPickingChanged();
    if (paint.needsUpdate())metrics.run('three.paint', () => paint.updatePaint(surface, {activeSlots:geometry.activeSlots, activeSlotByKey:geometry.activeSlotByKey, features:geometry.features, bordersNeeded}));
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    const allowAncillary=ready&&!draftVisible&&!pressureRecovery.active()&&!optionalPressureBlocked&&!optionalFaults.has('draw');
    const allowOptional=!moving&&allowAncillary;
    const labelLimit=allowAncillary&&!optionalFaults.has('labels')?readLabelLimit():0;
    const keepLabels=prepareFrameLabels(labelLimit,moving,allowAncillary);
    if(!keepLabels&&optionalPressureBlocked)labelContent.invalidate({countries:false});
    const keepOutlines=prepareFrameOutlines(admission,requiredCost,allowAncillary);
    return metrics.run('three.prepare-surface',()=>surface.prepareDraw(camera,viewport.width,viewport.height,
      allowOptional,optionalFaults,moving,keepOutlines,keepLabels));
    }
  }
  const detailRowsByPhysical=new WeakMap(),noDetails=Object.freeze([]);
  function detailRows(value,zoom){
    if(!value||state.layerVisibility.rivers===false)return noDetails;
    let index=detailRowsByPhysical.get(value);
    if(!index){
      const rows=value.riverChunks.filter(row=>row.role==='detail');
      index={rows,thresholds:[...new Set(rows.map(row=>row.minZoom))].sort((a,b)=>a-b),band:-1,selected:noDetails};
      detailRowsByPhysical.set(value,index);
    }
    let lo=0,hi=index.thresholds.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(index.thresholds[mid]<=zoom)lo=mid+1;else hi=mid;}
    if(lo!==index.band){index.band=lo;index.selected=lo===index.thresholds.length?index.rows:index.rows.filter(row=>zoom>=row.minZoom);}
    return index.selected;
  }
  // Only estimates from the latest viewport plan belong here. Live residency,
  // actual draw counts and GPU work have their own renderer statistics.
  function memoryPlanStats(){
    const plan=lastAdmission;
    if(!plan)return null;
    return {lod:plan.lod,required:plan.cost,transitionBytes:plan.transitionBytes,byteLimit:plan.limits.bytes,
      memoryOverBudget:plan.memoryOverBudget,guardPadding:plan.guardPadding,margin:plan.margin.cost};
  }
  function retry(){initialGlobeFailureContext=-1;lineFailures.clear();}
  function reset(){lineFailures.clear();drawnFrame=lastAdmission=null;gpuPairPreparing=false;initialGlobeFrame=null;initialGlobeFailureContext=-1;}
  return Object.freeze({renderFrame,retry,reset,discard:()=>{drawnFrame=null;},
    clearAdmission:()=>{lastAdmission=null;},clearGpuPair:()=>{gpuPairPreparing=false;},
    get frame(){return drawnFrame;},get lastAdmission(){return lastAdmission;},get gpuPairPreparing(){return gpuPairPreparing;},
    stats:()=>({drawCount,initialGlobeFrame,renderMemoryPlan:memoryPlanStats(),navigation:{...navigationStats,
      basePending:geometry.pendingView?.base.length??0,physicalPending:geometry.pendingView?.physical.rows.length??0,catalogPending:catalog.pending?.pages.length??0}})});
}
