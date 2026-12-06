import { catalogCovers } from './globe-view-planner.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';
import { emptyGlobeCost,sumGlobeCosts,estimateGlobePlanCost } from './globe-memory-plan.js';

// Frame assembly owns only the staged draw and its resource/admission diagnostics.
// Canonical publication, readiness and input lifecycle remain with the viewer.
export function createGlobeFrameRenderer({spec,state,geometry,planner,catalog,requests,paint,styles,outlines,labelFont,labelContent,presentation,input,metrics,residency,pressureRecovery,
  optionalFaults,optionalWork,load,readContext,readLabelLimit=()=>768,readOptionalBlocked,setOptionalBlocked,checkViewportFailure,initialViewInteractive,canRetainPublishedWorld,
  bordersNeeded,reportError,reportOptionalError,recoverGeometryPressure,failMapPreparation,reconcileResidency,invalidate,onDraftRendered,onPickingChanged,
  prepareResidentTransition=()=>null,prepareNavigationRecovery=()=>null,proveRecoveryTarget=()=>null,onRecoveryDrawFailed=()=>{}}){
  const {currentGeometryLod,activeCost,admitView,catalogRequest}=planner;
  const {ensure:ensureViewportCatalog}=catalog;
  const {startRequest,requestCurrent,finishRequest,cancelRequest}=requests;
  const graticuleNeeded=()=>state.backgroundSettings?.graticule!==false&&state.resourceCapabilities?.graticule!==false;
  const gridBudgetRows=[{role:'graticule',kind:'stroke',spec:spec.graticule}];
  const lineFailures=createGlobePlanFailures({residency,onRetry:()=>invalidate('three-line-memory-recovered')});
  const navigationStats={coveredFastFrames:0,plannedFrames:0,coverageDeferredFrames:0,stagedReuseFrames:0,gpuDeferredFrames:0,lodTransitionPreviewFrames:0,lodTransitionHeldFrames:0,spatialTransitionPreviewFrames:0,spatialTransitionHeldFrames:0,recoveryPreviewFrames:0,recoveryResidentFrames:0,recoveryResidentFinishes:0,recoveryDrawFailures:0,eagerLodPreparations:0,exactLodAdmissions:0,eagerSpatialPreparations:0,exactSpatialAdmissions:0,independentResidentFrames:0,retainedGpuStages:0};
  let drawnFrame=null,lastAdmission=null,gpuStagePair=null,recoveryPair=null,drawCount=0;
  let worldCandidate=null,worldReady=false,worldFrames=0,worldReadyAt=null;
  let heldWorld=null;
  function holdTemporalWorld(month,pick){
    if(heldWorld||!worldReady||!worldCandidate)return;
    const {lastCamera,viewport}=readContext();
    heldWorld={pair:worldCandidate,month,pick,camera:lastCamera,viewport};
    geometry.holdWorld(worldCandidate);
  }
  function releaseTemporalWorld(){
    if(!heldWorld)return;
    heldWorld=null;geometry.holdWorld(null);
    readContext().surface?.clearWorldGpu(worldCandidate);
  }
  function clearWorldGpu(keep=null){
    worldCandidate=null;worldReady=false;worldReadyAt=null;
    readContext().surface?.clearWorldGpu?.(keep);
  }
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
  // After an asynchronous required catalog completes, start its exact
  // geometry work without waiting for another requestAnimationFrame.
  // The caller verifies that no unprocessed camera input superseded it.
  // All ordinary geometry admission and error recovery remain in place.
  function prepareRequiredViewportGeometry(selection){
    const {ready,lost,error,disposed,framePreserved,camera,viewport}=readContext();
    if(!ready||lost||error||disposed||framePreserved||!camera||!viewport||
        !input.isMoving()||!geometry.features||!geometry.physical||!geometry.publishedPhysical||
        !canRetainPublishedWorld()||presentation.temporalPending()||requests.has('territory-apply')||
        pressureRecovery.active()||residency.isUnderPressure()||
        catalog.active!==selection||
        !presentation.countrySourceAdmitted(geometry.territories.key))return false;
    const identity=geometry.physical.spec.identity;
    if(!catalogCovers(selection,catalogRequest(geometry.territories,identity,null,0)))return false;
    // The same eager path applies at a spatial boundary within a tier.
    // A completely covered resident view does not need mandatory geometry.
    if(geometry.publishedCoverage({selection}))return false;
    const lodChange=geometry.publishedPhysical.plan.lod!==currentGeometryLod();
    const admission=metrics.run(lodChange?'three.eager-lod-coverage-plan':'three.eager-spatial-coverage-plan',
      ()=>admitView(geometry.territories,identity,null,selection,{requiredOnly:true}));
    if(admission.memoryOverBudget)return false;
    lastAdmission=admission;
    geometry.ensureViewportGeometry(admission,null);
    navigationStats[lodChange?'eagerLodPreparations':'eagerSpatialPreparations']++;return true;
  }
  function renderFrame(frame,timing={}) {
    try {return renderFrameOnce(frame,timing);}
    catch (cause) {
      recoveryPair=null;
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
  function renderFrameOnce(frame,timing) {
    const context=readContext();
    const {surface,camera,viewport,view,generation,contextRevision,lost,ready,error,draftVisible,lastCamera,acceptedTerritories,acceptedPhysical,framePreserved,initialCanvas}=context;
    let optionalPressureBlocked=readOptionalBlocked();
    const base = {frameId:frame.frameId, viewRevision:frame.viewRevision, projectionRevision:frame.projectionRevision};
    if(surface&&!lost)surface.beginGpuFrame(frame.frameId,{startedAt:timing.startedAt,
      moving:ready&&input.isMoving()&&!framePreserved&&!presentation.temporalPending()});
    const gpuWorkDeferred=()=>surface.hasDeferredGpuWork?surface.hasDeferredGpuWork():Object.values(surface.gpuFrameStats().deferred).some(Boolean);
    const gridWanted=graticuleNeeded()&&!optionalFaults.has('graticule');
    // Neither downloading nor warming optional grid geometry may delay
    // the first actual globe. Preserve the user's setting; enable/request
    // its existing layer through the normal ready-frame path below.
    if(!ready&&surface&&!lost&&frame.projectGeneration===generation){
      surface.setLayerVisibility('graticule',false);
    }
    function drawDraft(pair,alreadyActive=false){
      if(!pair||ready||error||lost||!initialViewInteractive()||!surface||!camera||!viewport||
        frame.projectGeneration!==generation||initialGlobeFailureContext===contextRevision)return false;
      try{
        paint.refreshPalette(surface);
        if(!alreadyActive){
          if(!surface.prepareGpuPair(pair.territories.view,pair.base.parts,pair.physical,{direct:initialCanvas})){
            invalidate('three-startup-gpu-pair-pending');return false;
          }
          surface.commitGpuActivations();
        }
        for(const layer of ['lakes','rivers'])surface.setLayerVisibility(layer,state.layerVisibility[layer]!==false);
        const phase=surface.drawInitialGlobe(camera,viewport.width,viewport.height,
          state.layerVisibility.objects===false?noSlots:pair.territories.slots,{optionalFaults});
        if(!phase){
          if(gpuWorkDeferred())invalidate('three-startup-gpu-work-pending');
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
    // Do not compete with the startup viewport. Once it is on screen,
    // prepare a dated, complete globe independently of the moving detail window.
    const dated=ready&&presentation.temporalPending()&&presentation.ticket?.kind==='view';
    const dateSourceReady=dated&&presentation.countrySourceAdmitted(geometry.territories.key)&&!requests.has('territory-apply');
    if(ready&&!lost&&!error&&frame.projectGeneration===generation&&(canRetainPublishedWorld()||dateSourceReady)){
      const pair=geometry.prepareWorld?.()??null;
      if(pair!==worldCandidate){clearWorldGpu(heldWorld?.pair);worldCandidate=pair;}
      if(pair&&!worldReady){
        try{
          worldReady=surface.prepareWorldGpu(pair);
          if(worldReady)worldReadyAt=performance.now();
          else invalidate('three-navigation-world-gpu-pending');
        }catch(cause){
          clearWorldGpu(heldWorld?.pair);geometry.failWorld(cause);
        }
      }
    }
    const residentDraw=({drawCamera=camera,admission=lastAdmission,bridge=false,basePrepared=geometry.publishedBase,physical=geometry.publishedPhysical,admitDate=false}={})=>{
      if((!admitDate&&!canRetainPublishedWorld())||!surface||!drawCamera||!viewport||frame.projectGeneration!==generation||
        paint.needsUpdate()||!surface.hasActivePair(basePrepared.parts,physical,geometry.territories.view))return false;
      const keepLabels=prepareFrameLabels(readLabelLimit(),true,!optionalPressureBlocked,drawCamera);
      const keepOutlines=prepareFrameOutlines(admission,activeCost(basePrepared.plan,physical.plan),!optionalPressureBlocked,
        bridge?{camera:drawCamera,residentOnly:true}:undefined);
      const drawn=metrics.run(bridge?'three.lod-transition-preview':'three.resident-submit',()=>surface.drawResident(drawCamera,viewport.width,viewport.height,basePrepared.parts,physical,
        keepOutlines,keepLabels,optionalFaults,basePrepared===worldCandidate?.base));
      if(!drawn&&gpuWorkDeferred())invalidate('three-gpu-frame-work-pending');
      return drawn;
    };
    function drawWorld(admitDate){
      const {base:worldBase,physical,admission}=worldCandidate;
      const changed=!surface.hasActivePhysical(physical);
      if(!surface.hasActivePair(worldBase.parts,physical,worldCandidate.territories.view))surface.activateWorldGpu(worldCandidate);
      if(changed)paint.markHydroStyle();
      if(paint.needsUpdate())paint.updatePaint(surface,{activeSlots:geometry.activeSlots,
        activeSlotByKey:geometry.activeSlotByKey,features:geometry.features,bordersNeeded});
      if(!residentDraw({basePrepared:worldBase,physical,admission,admitDate}))return null;
      worldFrames++;
      return completeFrame(worldBase,physical,!admitDate,true);
    }
    const previewResult=(pose,lod)=>({camera:pose,viewport,frameId:frame.frameId,generation,contextRevision,lod});
    // A bridge redraws only a fully covered pose in the published tier,
    // whether the target crosses a LOD threshold or a spatial boundary.
    // The latest requested pose remains the only preparation target.
    const defer = (navigationWait=false,pair=null,alreadyActive=false) => {
      recoveryPair=null;
      // Pending detail may never constrain camera motion. Publish the same
      // pose and pick data as the pixels drawn, and leave exact staging intact.
      if(navigationWait&&worldReady&&worldCandidate&&!framePreserved&&!presentation.temporalPending()&&canRetainPublishedWorld()&&
        worldCandidate.territories===geometry.territories&&frame.projectGeneration===generation&&
        presentation.canPresentVisualFrame(frame)){
        const submitted=drawWorld(false);
        if(submitted)return submitted;
      }
      let previewRendered=drawDraft(pair,alreadyActive),transitionPreview=null;
      if(navigationWait&&ready&&!framePreserved&&!presentation.temporalPending()&&!error&&!lost&&geometry.publishedPhysical){
        const lod=geometry.publishedPhysical.plan.lod,lodChange=currentGeometryLod()!==lod;
        if(!optionalPressureBlocked&&canRetainPublishedWorld()&&!paint.needsUpdate()&&
          surface.hasActivePair(geometry.publishedBase.parts,geometry.publishedPhysical,geometry.territories.view)){
          const bridge=metrics.run(lodChange?'three.lod-transition-coverage':'three.spatial-transition-coverage',()=>prepareResidentTransition(camera));
          if(bridge&&residentDraw({drawCamera:bridge.camera,admission:bridge.admission,bridge:true})){
            transitionPreview=previewResult(bridge.camera,lod);
            navigationStats[lodChange?'lodTransitionPreviewFrames':'spatialTransitionPreviewFrames']++;drawCount++;previewRendered=true;
          }
        }
        if(!transitionPreview)navigationStats[lodChange?'lodTransitionHeldFrames':'spatialTransitionHeldFrames']++;
      }
      // Bridge pixels are NOT an accepted target frame; do not advance
      // wheel/inertia on their account or release the real preparation.
      if(transitionPreview)input.onFrameDeferred();
      else if(previewRendered)input.onFramePresented();
      else if(error||lost||viewportFailure)input.onFrameUnavailable();
      else if((ready||initialViewInteractive())&&camera)input.onFrameDeferred();
      return {...base,deferred:true,previewRendered,transitionPreview,navigationDeferred:navigationWait&&ready&&!framePreserved&&!presentation.temporalPending()};
    };
    const viewportFailure=checkViewportFailure();
    if(dated&&(heldWorld||planner.hasWorldLod)&&!lost&&!error&&frame.projectGeneration===generation){
      if(dateSourceReady&&worldReady&&worldCandidate?.territories===geometry.territories){
        presentation.markTemporalFrame(frame);
        if(presentation.canPresentVisualFrame(frame)){
          styles.sync();paint.refreshPalette(surface);
          const draw=drawWorld(true);
          if(draw)return draw;
          invalidate('three-dated-world-paint');
          return defer();
        }
      }
      if(geometry.worldStatus?.()==='failed'&&dateSourceReady){
        // Keep the last coherent date until the timeline owner handles rollback.
        presentation.failTemporalPresentation(Error('Dated navigation world unavailable'));
      }
      if(!heldWorld||heldWorld.camera===camera&&heldWorld.viewport===viewport)return defer();
      // Only move the previously displayed scene. Its label candidates and
      // material textures still belong to the old date until drawWorld commits.
      const held=heldWorld.pair;
      if(!surface.hasActivePair(held.base.parts,held.physical,held.territories.view))surface.activateWorldGpu(held);
      const labels=!optionalFaults.has('labels')&&optionalWork('labels',()=>{
        surface.prepareLabels(camera,viewport.width,viewport.height,false,readLabelLimit(),{moving:true});
        return true;
      },false);
      if(surface.drawResident(camera,viewport.width,viewport.height,held.base.parts,held.physical,true,labels,optionalFaults,true)){
        heldWorld.camera=camera;heldWorld.viewport=viewport;drawCount++;input.onFramePresented();
        const pick=heldWorld.pick;
        const datedPick=pick&&{frame,camera,viewport,generation,contextRevision,month:heldWorld.month,territories:held.territories,
          basePrepared:held.base,physical:held.physical,pickTerritoryPlan:held.base.plan,pickPhysicalPlan:held.physical.plan,
          visibleSlots:pick.visibleSlots,lakesVisible:pick.lakesVisible,riversVisible:pick.riversVisible,
          hydroVisibilityKey:pick.hydroVisibilityKey,riverChunks:noSlots,labelHit:surface.labels.hitSnapshot()};
        return {...base,deferred:true,previewRendered:true,datedPreview:true,datedPick,
          transitionPreview:{...previewResult(camera,0),month:heldWorld.month}};
      }
      if(gpuWorkDeferred())invalidate('three-held-world-paint');
      return defer();
    }
    if(viewportFailure==='draft')return defer(worldReady);
    if(viewportFailure==='hold'){
      input.onFrameUnavailable();
      return {...base,deferred:true};
    }
    if (!geometry.features||lost||error||frame.projectGeneration!==generation||requests.has('territory-apply')||!presentation.countrySourceAdmitted(geometry.territories.key))return defer(false,!ready&&!error&&!lost&&camera&&viewport?geometry.initialPreviewPair():null);
    styles.sync();paint.refreshPalette(surface);
    if (!geometry.physical)return defer();
    if(ready){
      optionalWork('graticule',()=>ensureLineLayer(surface,'graticule',gridWanted,surface.hasGraticule,surface.installGraticule,spec.graticule,'경위선'),false);
      if(!gridWanted)surface.setLayerVisibility('graticule',false);
    }
    const moving=ready&&input.isMoving()&&!framePreserved&&!presentation.temporalPending();
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    function completeFrame(basePrepared,physical,residentOnly=false,worldBase=false){
      recoveryPair=null;
      if(gpuWorkDeferred())invalidate('three-gpu-frame-work-pending');
      drawCount++;
      drawnFrame={frame,camera,viewport,territories:geometry.territories,basePrepared,physical,
        visibleSlots:paint.visibleSlots(),riverChunks:detailRows(physical,view.zoom),
        pickTerritoryPlan:basePrepared.plan,pickPhysicalPlan:physical.plan,
        labelHit:surface.labels.hitSnapshot(),lakesVisible:state.layerVisibility.lakes!==false,
        riversVisible:state.layerVisibility.rivers!==false,generation,contextRevision,month:state.timelineCursor,
        hydroVisibilityKey:styles.hydroVisibilityKey(),residentOnly,worldBase};
      return {...base,succeeded:true,presentationReady:true};
    };
    // Recovery previews use a complete active pair and never publish a
    // synthetic camera or picking snapshot. The final exact target follows
    // the normal canonical path. No preview may wait for more resources.
    function drawRecovery(basePrepared,physical,draw){
      if(worldReady||!moving||optionalPressureBlocked||!canRetainPublishedWorld()||
          !surface.hasActivePair(basePrepared.parts,physical,geometry.territories.view))return null;
      const recovery=metrics.run('three.navigation-recovery-coverage',()=>prepareNavigationRecovery(basePrepared,physical));
      if(!recovery)return null;
      if(!draw(recovery)){
        recoveryPair=null;navigationStats.recoveryDrawFailures++;onRecoveryDrawFailed();return null;
      }
      // Only a successfully submitted preview can retain a recovery pair.
      // CPU owners already retain the prepared/published pair; no extra
      // resource leases, catalog references, or buffer copies are created.
      recoveryPair={camera,viewport,base:basePrepared,physical,generation,contextRevision};
      navigationStats.recoveryPreviewFrames++;drawCount++;
      invalidate('three-navigation-recovery');
      return {...base,deferred:true,previewRendered:true,navigationDeferred:true,recoveryPreview:true,
        transitionPreview:previewResult(recovery.camera,physical.plan.lod)};
    }
    // Subsequent recovery frames share the already active pair. Reprove
    // the exact endpoint using only existing catalog/mesh coverage; skip
    // admission, optional margins, and GPU activation until it changes.
    if(recoveryPair){
      const saved=recoveryPair;
      const isPublished=saved.base===geometry.publishedBase&&saved.physical===geometry.publishedPhysical;
      const isPrepared=saved.base===geometry.basePrepared&&saved.physical===geometry.physical;
      if(moving&&!optionalPressureBlocked&&canRetainPublishedWorld()&&!paint.needsUpdate()&&
        saved.camera===camera&&saved.viewport===viewport&&saved.generation===generation&&saved.contextRevision===contextRevision&&
        (isPublished||isPrepared)&&surface.hasActivePair(saved.base.parts,saved.physical,geometry.territories.view)){
        const proof=metrics.run('three.navigation-recovery-target-proof',()=>proveRecoveryTarget(camera,saved.base,saved.physical));
        if(proof){
          const result=drawRecovery(saved.base,saved.physical,recovery=>residentDraw({
            drawCamera:recovery.camera,admission:recovery.admission,bridge:true,basePrepared:saved.base,physical:saved.physical}));
          if(result){navigationStats.recoveryResidentFrames++;return result;}
          if(residentDraw({admission:proof,bridge:true,basePrepared:saved.base,physical:saved.physical})){
            navigationStats.recoveryResidentFinishes++;
            return completeFrame(saved.base,saved.physical,isPublished);
          }
        }
      }
      recoveryPair=null;
    }
    const publishResident=(residentAdmission=lastAdmission)=>drawRecovery(geometry.publishedBase,geometry.publishedPhysical,
      recovery=>residentDraw({drawCamera:recovery.camera,admission:recovery.admission,bridge:true}))||
      (residentDraw({admission:residentAdmission})?completeFrame(geometry.publishedBase,geometry.publishedPhysical,true):null);
    const lod=currentGeometryLod(),identity=geometry.physical.spec.identity;
    const publishedReady=moving&&!optionalPressureBlocked&&canRetainPublishedWorld()&&!paint.needsUpdate()&&
      geometry.publishedPhysical?.plan.lod===lod&&
      surface.hasActivePair(geometry.publishedBase.parts,geometry.publishedPhysical,geometry.territories.view);
    // A completed ring can reach the GPU while the current view is still
    // covered. Otherwise every moving frame takes the resident shortcut
    // until the first uncovered pixel, then starts the uploads too late.
    const preparedExtension=publishedReady&&
      (geometry.basePrepared!==geometry.publishedBase||geometry.physical!==geometry.publishedPhysical)&&
      geometry.coversPreparedPair?.({context:geometry.publishedBase.context,
        base:geometry.publishedBase.plan,physical:geometry.publishedPhysical.plan});
    // The published GPU pair is independent of the newest CPU candidate
    // and of the active catalog pointer. First try the proven guard.
    // If its coverage has changed, consult only already indexed selections
    // and prove the exact viewport against the published pair.
    let residentCoverage=null;
    const competingPreparation=Boolean(catalog.pending||geometry.pendingView||gpuStagePair||
      geometry.basePrepared!==geometry.publishedBase||geometry.physical!==geometry.publishedPhysical||
      lastAdmission?.selection!==catalog.active);
    function finishResidentCoverage(coverage,counter){
      const result=publishResident(coverage);
      if(!result)return null;
      geometry.discardObsoleteViewportPreparation(coverage);
      // Do not reset compatible, partially uploaded batches just to draw
      // an already complete frame. A later cold target can resume them;
      // incompatible stages are retired through the existing owner.
      if(gpuStagePair){
        if(geometry.coversPreparedPair?.(coverage,gpuStagePair.base,gpuStagePair.physical)){
          navigationStats.retainedGpuStages++;
        }else{
          surface.cancelGpuActivations();gpuStagePair=null;
        }
      }
      navigationStats[counter]++;return result;
    }
    if(publishedReady&&!preparedExtension&&lastAdmission?.selection===catalog.active&&lastAdmission.guardPadding>0){
      const guard=lastAdmission.guardPadding;
      if(catalogCovers(catalog.active,catalogRequest(geometry.territories,identity,null,guard))){
        const coverage=geometry.publishedCoverage(lastAdmission,guard);
        if(coverage){
          const result=finishResidentCoverage(coverage,'coveredFastFrames');if(result)return result;
        }
      }
    }
    if(publishedReady&&planner.limitsForSelection){
      residentCoverage=metrics.run('three.resident-exact-coverage',()=>{
        const needed=catalogRequest(geometry.territories,identity,null,0);
        const selection=catalog.peekSelection?.(needed)??(catalogCovers(catalog.active,needed)?catalog.active:null);
        if(!selection)return null;
        return geometry.publishedCoverage({selection,limits:planner.limitsForSelection(selection)});
      });
      if(residentCoverage&&competingPreparation&&!preparedExtension){
        const result=finishResidentCoverage(residentCoverage,'independentResidentFrames');if(result)return result;
      }
    }
    navigationStats.plannedFrames++;
    // Mandatory coverage loss, at either a spatial boundary or a new
    // tier, admits the exact viewport before optional margins.
    const lodChange=Boolean(geometry.publishedPhysical&&geometry.publishedPhysical.plan.lod!==lod);
    const requiredOnly=Boolean(moving&&geometry.publishedPhysical&&(lodChange||geometry.requiredPending||
      catalog.requiredPending||publishedReady&&!residentCoverage));
    const cacheOnlyMargin=selection=>Boolean(geometry.isRevisitCoverage?.({
      base:planner.territorialPlan(geometry.territories,0,null,lod,selection),
      physical:planner.physicalPlan(identity,0,null,lod,selection),
    }));
    const selection=metrics.run('three.catalog-plan',()=>ensureViewportCatalog(geometry.territories,identity,{requiredOnly,cacheOnlyMargin}));
    if (!selection){
      geometry.noteViewportUnplanned();
      if(residentCoverage){const result=publishResident(residentCoverage);if(result)return result;}
      navigationStats.coverageDeferredFrames++;return defer(true);
    }
    if(requiredOnly)navigationStats[lodChange?'exactLodAdmissions':'exactSpatialAdmissions']++;
    const targetAdmission=metrics.run('three.coverage-plan',()=>admitView(geometry.territories,geometry.physical.spec.identity,null,selection,{requiredOnly}));
    lastAdmission=targetAdmission;
    const retained=geometry.publishedCoverage(targetAdmission);
    const cacheOnlyMargins=geometry.isRevisitCoverage?.(targetAdmission)===true;
    const usingPublished=!geometry.ensureViewportGeometry(targetAdmission,retained,{cacheOnlyMargins});
    if(usingPublished&&!retained){navigationStats.coverageDeferredFrames++;return defer(true);}
    const admission=usingPublished?retained:targetAdmission;
    const renderBase=usingPublished?geometry.publishedBase:geometry.basePrepared;
    const renderPhysical=usingPublished?geometry.publishedPhysical:geometry.physical;
    // Covered motion uses the published resources and current visibility,
    // without allocating a replacement world or preparing optional layers.
    if(moving&&renderBase===geometry.publishedBase&&renderPhysical===geometry.publishedPhysical){
      if(gpuStagePair){surface.cancelGpuActivations();gpuStagePair=null;}
      const result=publishResident(admission);if(result)return result;
    }
    // Retain an older complete view while moving, but allow a replacement
    // when the gesture leaves its coverage. Otherwise a long drag would
    // display missing regions until the pointer was released.
    // The usual settled frame has a single preparation/submission path.
    // Only missing resources consume the existing bounded upload allowance.
    const physicalChanged=!surface.hasActivePhysical(renderPhysical);
    if(gpuStagePair?.base!==renderBase||gpuStagePair.physical!==renderPhysical)
      gpuStagePair={base:renderBase,physical:renderPhysical};
    if(!metrics.run('three.gpu-prepare',()=>surface.prepareGpuPair(geometry.territories.view,renderBase.parts,renderPhysical,{direct:initialCanvas}))){
      reconcileResidency({moving});
      invalidate('three-gpu-pair-pending');
      // Stage new CPU-side GPU objects while still displaying the complete
      // resident region. No missing tile or alternate LOD may be published.
      if(retained){const result=publishResident(retained);if(result){navigationStats.stagedReuseFrames++;return result;}}
      navigationStats.gpuDeferredFrames++;return defer(true);
    }
    surface.commitGpuActivations();
    if(physicalChanged)paint.markHydroStyle();
    gpuStagePair=null;
    presentation.markTemporalFrame(frame);
    const pair={base:renderBase,physical:renderPhysical,territories:geometry.territories};
    if(!presentation.canPresentVisualFrame(frame))return defer(false,pair,true);
    // A fully prepared pair can be shown in loading colors for a frame.
    // Do not delay an accepted canonical map by an artificial timer.
    if(!ready&&initialViewInteractive()&&initialGlobeFailureContext!==contextRevision&&
      (initialGlobeFrame?.generation!==generation||initialGlobeFrame?.contextRevision!==contextRevision)){
      if(drawDraft(pair,true)){
        invalidate('three-startup-canonical-presentation');input.onFramePresented();
        return {...base,deferred:true,previewRendered:true};
      }
    }
    const recovery=drawRecovery(renderBase,renderPhysical,({camera:pose,admission:previewAdmission})=>{
      const prepared=prepareSurface(pose,previewAdmission,true);
      return Boolean(prepared&&metrics.run('three.navigation-recovery-submit',()=>surface.submitPreparedDraw(prepared,pose,viewport.width,viewport.height)));
    });
    if(recovery)return recovery;
    const prepared=prepareSurface();
    if(!prepared){reconcileResidency({moving});invalidate('three-gpu-frame-work-pending');return defer(true);}
    const submitted=metrics.run('three.submit-frame',()=>surface.submitPreparedDraw(prepared,camera,viewport.width,viewport.height));
    if(!submitted)return defer();
    return completeFrame(renderBase,renderPhysical);

    function prepareFrameLabels(limit,motion,allowed,drawCamera=camera){
      if(!allowed||optionalFaults.has('labels')||optionalFaults.has('draw'))return false;
      return optionalWork('labels',()=>{
        const drawView=drawCamera.view,needed=labelFont.needed(drawView),fontAvailable=labelFont.ensure(needed);
        labelContent.refreshView({camera:drawCamera,view:drawView,moving:motion});
        if(labelContent.needsUpdate())metrics.run('three.label-content',()=>labelContent.update({
          surface,camera:drawCamera,view:drawView,features:geometry.features,activeSlots:geometry.activeSlots,fontReady:fontAvailable&&labelFont.ready(),needed}));
        metrics.run('three.label-layout',()=>surface.prepareLabels(drawCamera,viewport.width,viewport.height,false,limit,{moving:motion}));
        return true;
      },false);
    }
    function prepareFrameOutlines(admission,requiredCost,allowed,options){
      if(!admission||optionalFaults.has('outlines')||optionalFaults.has('draw'))return false;
      const gridCost=gridWanted?estimateGlobePlanCost(gridBudgetRows):emptyGlobeCost();
      return optionalWork('outlines',()=>metrics.run('three.outline-plan',()=>outlines.request(admission,sumGlobeCosts(requiredCost,gridCost),allowed&&!optionalFaults.has('draw'),options)),false);
    }
    function prepareSurface(drawCamera=camera,drawAdmission=admission,preview=false){
    const requiredCost=activeCost(renderBase.plan,renderPhysical.plan);
    if(acceptedTerritories!==geometry.territories||acceptedPhysical!==renderPhysical)onPickingChanged();
    if (paint.needsUpdate())metrics.run('three.paint', () => paint.updatePaint(surface, {activeSlots:geometry.activeSlots, activeSlotByKey:geometry.activeSlotByKey, features:geometry.features, bordersNeeded}));
    optionalPressureBlocked=pressureRecovery.active()||residency.isUnderPressure();setOptionalBlocked(optionalPressureBlocked);
    const allowAncillary=ready&&!draftVisible&&!pressureRecovery.active()&&!optionalPressureBlocked&&!optionalFaults.has('draw');
    const allowOptional=!preview&&!moving&&allowAncillary;
    const labelLimit=allowAncillary&&!optionalFaults.has('labels')?readLabelLimit():0;
    const keepLabels=prepareFrameLabels(labelLimit,moving,allowAncillary,drawCamera);
    if(!keepLabels&&optionalPressureBlocked)labelContent.invalidate({countries:false});
    const keepOutlines=prepareFrameOutlines(drawAdmission,requiredCost,allowAncillary,preview?{camera:drawCamera,residentOnly:true}:undefined);
    return metrics.run('three.prepare-surface',()=>surface.prepareDraw(drawCamera,viewport.width,viewport.height,
      allowOptional,optionalFaults,moving||preview,keepOutlines,keepLabels));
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
  function reset(){releaseTemporalWorld();clearWorldGpu();lineFailures.clear();drawnFrame=lastAdmission=null;gpuStagePair=recoveryPair=null;initialGlobeFrame=null;initialGlobeFailureContext=-1;}
  return Object.freeze({renderFrame,clearWorldGpu,holdTemporalWorld,releaseTemporalWorld,prepareRequiredViewportGeometry,retry,reset,discard:()=>{drawnFrame=null;},
    clearAdmission:()=>{lastAdmission=null;recoveryPair=null;},clearGpuPair:()=>{gpuStagePair=recoveryPair=null;},
    get frame(){return drawnFrame;},get lastAdmission(){return lastAdmission;},get gpuPairPreparing(){return Boolean(gpuStagePair);},
    worldStats:()=>({cpu:geometry.worldStatus?.(),gpuReady:worldReady,readyAt:worldReadyAt,memory:worldReady?readContext().surface.worldMemory?.(worldCandidate):null,frames:worldFrames}),
    stats:()=>({drawCount,initialGlobeFrame,renderMemoryPlan:memoryPlanStats(),navigation:{...navigationStats,
      basePending:geometry.pendingView?.base.length??0,physicalPending:geometry.pendingView?.physical.rows.length??0,catalogPending:catalog.pending?.pages.length??0}})});
}
