import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobeNavigationFrame,residentLodTransitionPose,residentNavigationPose,GLOBE_NAVIGATION_RECOVERY_MS,globeRecoveryTierEntry,globeRecoveryInterpolator} from '../../../src/rendering/globe-navigation-frame.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
import {selectGlobeLod} from '../../../src/rendering/globe-lod.js';
import {createGlobeFrameRenderer} from '../../../src/rendering/globe-frame-renderer.js';

const viewport={width:1000,height:800};
const camera=(lon,zoom=4)=>createGlobeCamera({center:[lon,0],zoom},viewport);

test('a newer drag pose immediately supersedes the previously blocked pose',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),first=camera(1),latest=camera(3);
  nav.request(first,{gesture:true});
  assert.equal(nav.choose(last),first);
  nav.defer(first);
  nav.request(latest,{gesture:true});
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.stats(last).skippedWaypoints,1);
  assert.deepEqual(nav.accept(latest),{pending:false,settled:true});
});

test('continuous input retains only the latest target and does not replay intermediate poses',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0,7);
  let latest;
  for(let i=1;i<=100;i++){
    latest=camera(i/2,7);
    nav.request(latest,{gesture:true});
    assert.equal(nav.choose(last),latest);
    nav.defer(latest);
  }
  assert.equal(nav.target,latest);
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.stats(last).skippedWaypoints,99);
  assert.equal(nav.stats(last).steps,0);
  assert.equal(nav.accept(latest).pending,false);
  assert.equal(nav.isPending(latest),false);
});

test('unchanged deferred targets are retried without creating new request revisions',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),target=camera(3);
  nav.request(target,{gesture:true});nav.defer(target);
  for(let i=0;i<100;i++){
    nav.request(camera(3),{gesture:true});
    assert.equal(nav.choose(last),target);
    nav.defer(target);
  }
  assert.equal(nav.stats(last).requests,1);
  assert.equal(nav.stats(last).duplicateRequests,100);
  assert.equal(nav.stats(last).skippedWaypoints,0);
  assert.equal(nav.stats(last).reusedPending,100);
});

test('a long drag or pinch across the antimeridian is never subdivided',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(179),target=camera(-160,8);
  nav.request(target,{gesture:true});assert.equal(nav.choose(last),target);
  assert.equal(nav.accept(target).pending,false);
});

test('return to the displayed pose bypasses an obsolete cold target',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),cold=camera(20);
  nav.request(cold,{gesture:true});nav.defer(cold);
  nav.request(last,{gesture:true});assert.equal(nav.choose(last),last);
  assert.equal(nav.isPending(last),false);
  assert.deepEqual(nav.accept(last),{pending:false,settled:true});
});

test('a late publication never acknowledges a newer requested pose',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),first=camera(1),latest=camera(2);
  nav.request(first,{gesture:true});nav.defer(first);nav.request(latest,{gesture:true});
  assert.equal(nav.accept(first).pending,true);
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.accept(latest).pending,false);
});

test('programmatic jumps and fatal deferrals still bypass gesture state',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),jump=camera(130,10);
  nav.request(camera(40),{gesture:true});nav.defer(nav.target);
  nav.request(jump);assert.equal(nav.choose(last),jump);assert.equal(nav.isPending(last),false);
  nav.request(camera(10),{gesture:true});nav.defer(nav.target);nav.abandonWait();
  assert.equal(nav.isPending(last),false);
  assert.equal(nav.choose(last).view.center[0],10);
});

test('resident transition advances only within the published canonical tier and keeps the newest target intact',()=>{
  const nav=createGlobeNavigationFrame(),first=camera(10,3.45),anchor=[650,350],target=first.zoomAt(anchor,1);
  const lod=selectGlobeLod({zoom:first.view.zoom});
  assert.notEqual(selectGlobeLod({zoom:target.view.zoom}),lod);
  nav.request(target,{gesture:true});
  const bridge=residentLodTransitionPose({presented:first,target,lod,anchor});
  assert.ok(bridge);assert.ok(bridge.view.zoom>first.view.zoom&&bridge.view.zoom<target.view.zoom);
  assert.equal(selectGlobeLod({zoom:bridge.view.zoom}),lod);
  const coordinate=target.screenToGeo(anchor),point=bridge.projectVisibleCoordinate(coordinate);
  assert.ok(point&&Math.hypot(point[0]-anchor[0],point[1]-anchor[1])<.4);
  assert.equal(nav.choose(first),target);
  assert.equal(residentLodTransitionPose({presented:bridge,target,lod,anchor}),null);
  assert.equal(nav.isPending(first),true);
});
test('resident bridge works in both LOD directions but never substitutes a tier at the requested zoom',()=>{
  for(const [from,to] of [[3,5],[5,3],[5,9],[9,5],[3,9],[9,3]]){
    const first=camera(0,from),target=camera(0,to),lod=selectGlobeLod({zoom:from});
    if(lod===selectGlobeLod({zoom:to}))continue;
    const bridge=residentLodTransitionPose({presented:first,target,lod});
    assert.ok(bridge);
    assert.equal(selectGlobeLod({zoom:bridge.view.zoom}),lod);
    assert.ok(bridge.view.zoom>=Math.min(from,to)&&bridge.view.zoom<=Math.max(from,to));
  }
  assert.equal(residentLodTransitionPose({presented:camera(0,4),target:camera(1,4.01),lod:selectGlobeLod({zoom:4})}),null);
});

test('LOD bridge submits the resident pose but never certifies it or cancels the target GPU stage',()=>{
  const first=camera(10,3.45),target=camera(10,4.45),lod=selectGlobeLod({zoom:first.view.zoom}),targetLod=selectGlobeLod({zoom:target.view.zoom});
  const bridge=residentLodTransitionPose({presented:first,target,lod});
  const noop=()=>{},events=[],publishedBase={parts:[],plan:[]},publishedPhysical={plan:{lod,rows:[]},spec:{identity:'water'}};
  const nextBase={parts:[{}],plan:[]},nextPhysical={plan:{lod:targetLod,rows:[]},spec:{identity:'water'}};
  const territories={key:'base',view:null},selection={key:'next',context:{identity:'water'},historical:[],territorial:[],physical:[]},admission={lod:targetLod,selection,limits:{bytes:1000},cost:{bytes:0},margin:{cost:{bytes:0}},guardPadding:0};
  let catalogReady=false,cpuReady=false,gpuReady=false,activePhysical=publishedPhysical,allowBridge=true,pressure=false,recovery=null;
  let requestedLod=targetLod,residentProof=null,compatibleStage=false,standby=null,temporal=false,ensureCalls=0,discardCalls=0;
  const cpuPreparations=[],admissionOptions=[];
  const surface={beginGpuFrame:noop,setLayerVisibility:noop,hasGraticule:()=>false,installGraticule:noop,
    hasActivePair:(_rows,parts)=>parts===activePhysical,hasActivePhysical:parts=>parts===activePhysical,hasDeferredGpuWork:()=>false,
    prepareLabels:noop,labels:{hitSnapshot:()=>null},drawResident(pose){events.push(['preview',pose]);return true;},
    prepareGpuPair(_view,rows,parts){events.push(['stage',rows,parts]);return gpuReady;},
    cancelGpuActivations(){events.push(['cancel']);},commitGpuActivations(){activePhysical=nextPhysical;events.push(['activate']);},
    prepareDraw(pose){events.push(['prepare',pose]);return {};},submitPreparedDraw(){events.push(['submit']);return true;}};
  const geometry={features:new Map(),territories,publishedBase,publishedPhysical,basePrepared:nextBase,physical:nextPhysical,
    activeSlots:new Set(),publishedCoverage:()=>residentProof,ensureViewportGeometry:plan=>{cpuPreparations.push(plan);return cpuReady;},noteViewportUnplanned:noop,
    discardObsoleteViewportPreparation:()=>{discardCalls++;},coversPreparedPair:()=>compatibleStage};
  const context={surface,camera:target,viewport:{...viewport,dpr:1},view:target.view,generation:1,contextRevision:0,ready:true,lastCamera:first,
    acceptedTerritories:territories,acceptedPhysical:publishedPhysical};
  const frame=createGlobeFrameRenderer({spec:{},state:{timelineCursor:'2026-11',layerVisibility:{},backgroundSettings:{graticule:false}},geometry,
    planner:{currentGeometryLod:()=>requestedLod,activeCost:()=>({bytes:0}),catalogRequest:()=>selection,limitsForSelection:()=>({bytes:1000}),
      admitView:(_t,_i,_v,_s,options)=>{admissionOptions.push(options);return admission;}},
    catalog:{ensure:()=>{ensureCalls++;return catalogReady?selection:null;},peekSelection:()=>standby,get active(){return catalogReady?selection:null;}},requests:{has:()=>false,cancelRequest:noop},
    paint:{needsUpdate:()=>false,refreshPalette:noop,markHydroStyle:noop,visibleSlots:()=>new Set()},styles:{sync:noop,hydroVisibilityKey:()=>''},
    labelFont:{ensure:()=>true,ready:()=>true},labelContent:{refreshView:()=>({names:false,places:false}),needsUpdate:()=>false},
    presentation:{temporalPending:()=>temporal,countrySourceAdmitted:()=>true,markTemporalFrame:noop,canPresentVisualFrame:()=>true},
    input:{isMoving:()=>true,onFrameDeferred:()=>events.push(['deferred']),onFramePresented:()=>events.push(['accepted']),onFrameUnavailable:noop},
    metrics:{run:(_name,work)=>work()},residency:{isUnderPressure:()=>pressure,onChange:()=>noop},pressureRecovery:{active:()=>false},
    optionalFaults:new Map(),optionalWork:(_name,work)=>work(),readContext:()=>context,readOptionalBlocked:()=>pressure,setOptionalBlocked:noop,
    checkViewportFailure:()=>null,initialViewInteractive:()=>false,canRetainPublishedWorld:()=>true,
    reportError:assert.fail,reportOptionalError:assert.fail,recoverGeometryPressure:()=>false,failMapPreparation:assert.fail,
    reconcileResidency:noop,invalidate:noop,onDraftRendered:noop,onPickingChanged:noop,
    prepareResidentTransition:()=>allowBridge?{camera:bridge,admission:{lod,limits:{bytes:1000}}}:null,
    prepareNavigationRecovery:()=>recovery,proveRecoveryTarget:()=>admission});
  const run=id=>frame.renderFrame({frameId:id,projectGeneration:1});
  let result=run(1);
  assert.equal(result.deferred,true);assert.equal(result.transitionPreview.camera,bridge);assert.equal(frame.frame,null);
  assert.deepEqual(events.map(x=>x[0]),['preview','deferred']);
  assert.equal(frame.prepareRequiredViewportGeometry(selection),false);
  catalogReady=true;allowBridge=false;events.length=0;
  context.framePreserved=true;assert.equal(frame.prepareRequiredViewportGeometry(selection),false);context.framePreserved=false;
  pressure=true;assert.equal(frame.prepareRequiredViewportGeometry(selection),false);pressure=false;
  assert.equal(frame.prepareRequiredViewportGeometry(selection),true);
  assert.deepEqual(cpuPreparations,[admission]);assert.deepEqual(admissionOptions,[{requiredOnly:true}]);
  assert.deepEqual(events,[],'early CPU preparation cannot draw, activate, or certify a frame');
  assert.equal(frame.frame,null);assert.equal(frame.lastAdmission,admission);
  result=run(2);assert.equal(result.deferred,true);assert.equal(result.transitionPreview,null);assert.equal(frame.lastAdmission,admission);
  cpuReady=true;allowBridge=true;events.length=0;
  result=run(3);assert.equal(result.deferred,true);assert.equal(frame.gpuPairPreparing,true);
  assert.deepEqual(events.map(x=>x[0]),['stage','preview','deferred']);
  assert.equal(frame.frame,null);assert.equal(frame.lastAdmission,admission);
  pressure=true;events.length=0;result=run(4);assert.equal(result.transitionPreview,null);
  assert.deepEqual(events.map(x=>x[0]),['stage','deferred']);
  pressure=false;gpuReady=true;events.length=0;
  const recoveryCamera=camera(10,4.3);
  recovery={camera:recoveryCamera,admission};
  result=run(5);assert.equal(result.deferred,true);assert.equal(result.recoveryPreview,true);
  assert.equal(result.transitionPreview.camera,recoveryCamera);assert.equal(frame.frame,null);
  assert.deepEqual(events.map(x=>x[0]),['stage','activate','prepare','submit']);
  assert.equal(events.find(x=>x[0]==='prepare')[1],recoveryCamera);
  assert.equal(frame.lastAdmission,admission);
  // The ready pair remains active for the remaining presentation frames.
  // No catalog call, CPU preparation, or GPU activation is needed.
  const beforeRecoveryEnsures=ensureCalls,beforeRecoveryPlans=admissionOptions.length;
  const nextRecoveryCamera=camera(10,4.4);
  recovery={camera:nextRecoveryCamera,admission};events.length=0;
  result=run(51);assert.equal(result.recoveryPreview,true);
  assert.equal(result.transitionPreview.camera,nextRecoveryCamera);
  assert.deepEqual(events.map(x=>x[0]),['preview']);
  assert.equal(frame.frame,null);
  recovery=null;events.length=0;
  result=run(6);assert.equal(result.succeeded,true);assert.equal(frame.frame.camera,target);
  assert.deepEqual(events.map(x=>x[0]),['preview']);
  assert.equal(frame.frame.residentOnly,false,'the new pair still requires canonical publication');
  assert.equal(ensureCalls,beforeRecoveryEnsures);
  assert.equal(admissionOptions.length,beforeRecoveryPlans);
  assert.equal(frame.stats().navigation.recoveryPreviewFrames,2);
  assert.equal(frame.stats().navigation.recoveryResidentFrames,1);
  assert.equal(frame.stats().navigation.recoveryResidentFinishes,1);
  assert.equal(frame.gpuPairPreparing,false);assert.equal(frame.stats().navigation.lodTransitionPreviewFrames,2);
  assert.equal(frame.stats().navigation.eagerLodPreparations,1);
  assert.ok(admissionOptions.every(options=>options.requiredOnly===true));

  // A late candidate must not require admission or GPU staging before
  // publishing the complete resident target. The cached selection is not
  // activated, and the candidate remains separate from the visible pair.
  frame.reset();activePhysical=publishedPhysical;requestedLod=lod;
  context.camera=first;context.view=first.view;standby=selection;
  residentProof={...admission,lod};catalogReady=false;events.length=0;
  const before=ensureCalls,plansBefore=admissionOptions.length;
  result=run(7);
  assert.equal(result.succeeded,true);assert.equal(frame.frame.camera,first);
  assert.equal(frame.frame.residentOnly,true);
  assert.equal(ensureCalls,before);assert.equal(admissionOptions.length,plansBefore);
  assert.equal(discardCalls,1);assert.equal(frame.stats().navigation.independentResidentFrames,1);

  // A truly uncovered same-tier viewport still requires the normal path.
  frame.reset();residentProof=null;events.length=0;allowBridge=false;
  result=run(8);assert.equal(result.deferred,true);
  assert.equal(ensureCalls,before+1);
  assert.equal(frame.frame,null);

  // Catalog completion can now start exact preparation within the same tier.
  catalogReady=true;
  assert.equal(frame.prepareRequiredViewportGeometry(selection),true);
  assert.equal(frame.stats().navigation.eagerSpatialPreparations,1);
  assert.equal(admissionOptions.at(-1).requiredOnly,true);
  residentProof={...admission,lod};
  assert.equal(frame.prepareRequiredViewportGeometry(selection),false);

  // A temporal transition may not publish an older resident pair.
  frame.reset();temporal=true;catalogReady=false;
  const beforeTemporal=ensureCalls;events.length=0;
  result=run(9);assert.equal(result.deferred,true);
  assert.equal(ensureCalls,beforeTemporal+1);assert.equal(frame.frame,null);
  temporal=false;

  // A useful completed margin stages on the next covered draw. Until
  // that upload finishes the old GPU pair still owns the displayed pose.
  frame.reset();catalogReady=true;gpuReady=false;compatibleStage=true;
  nextPhysical.plan.lod=lod;admission.lod=lod;events.length=0;
  result=run(10);
  assert.equal(result.succeeded,true);assert.equal(frame.gpuPairPreparing,true);
  assert.equal(frame.frame.residentOnly,true);assert.equal(activePhysical,publishedPhysical);
  assert.deepEqual(events.map(event=>event[0]),['stage','preview']);
  gpuReady=true;events.length=0;result=run(11);
  assert.equal(result.succeeded,true);assert.equal(frame.gpuPairPreparing,false);
  assert.equal(activePhysical,nextPhysical);assert.equal(frame.frame.residentOnly,false);
  assert.deepEqual(events.map(event=>event[0]),['stage','activate','prepare','submit']);

  // Exact detail can take arbitrarily long. A complete, dated world publishes
  // the latest requested camera and owns its pick geometry in the meantime.
  const worldBase={plan:[],parts:[]},worldWater={plan:{lod:0,rows:[]},spec:publishedPhysical.spec};
  const world={base:worldBase,physical:worldWater,territories,admission};
  geometry.prepareWorld=()=>world;
  surface.prepareWorldGpu=()=>true;
  surface.activateWorldGpu=()=>{activePhysical=worldWater;};
  catalogReady=false;residentProof=null;events.length=0;
  for(const longitude of [35,128,-179]){
    context.camera=camera(longitude,7);context.view=context.camera.view;
    assert.equal(run(12+longitude).succeeded,true);
    assert.equal(frame.frame.camera,context.camera);
    assert.equal(frame.frame.worldBase,true);
    assert.equal(frame.frame.pickTerritoryPlan,worldBase.plan);
    assert.equal(frame.frame.pickPhysicalPlan,worldWater.plan);
    assert.equal(events.at(-1)[1],context.camera);
  }
  context.framePreserved=true;temporal=true;
  assert.equal(run(200).deferred,true);
  context.framePreserved=false;temporal=false;
  catalogReady=true;cpuReady=true;gpuReady=true;events.length=0;
  assert.equal(run(201).succeeded,true);
  assert.equal(frame.frame.worldBase,false);
  assert.equal(frame.frame.camera,context.camera);
  assert.equal(frame.frame.pickPhysicalPlan,nextPhysical.plan);

  // Visiting a distant camera may leave resident memory above the
  // prefetch recovery threshold. The visible label pass must still run.
  let labelPose;
  surface.prepareLabels=pose=>{labelPose=pose;};
  pressure=true;
  assert.equal(run(202).succeeded,true);
  assert.equal(labelPose,context.camera);
});

const makeCamera=view=>createGlobeCamera(view,viewport);
test('same-tier spatial bridge advances within resident coverage without changing the target',()=>{
  const first=camera(0,7),target=camera(8,7),lod=selectGlobeLod({zoom:7}),nav=createGlobeNavigationFrame();
  nav.request(target,{gesture:true});nav.defer(target);
  const probes=[],admission={lod};
  const bridge=residentNavigationPose({presented:first,target,lod,makeCamera,covers:pose=>{
    probes.push(pose.view.center[0]);return pose.view.center[0]<=4?admission:null;
  }});
  assert.deepEqual(probes,[8,6,4]);
  assert.equal(bridge.camera.view.center[0],4);assert.equal(bridge.admission,admission);
  assert.equal(nav.choose(first),target);
  const narrow=residentNavigationPose({presented:first,target,lod,makeCamera,covers:pose=>
    pose.view.center[0]<=.8?admission:null});
  assert.ok(narrow&&narrow.camera.view.center[0]>0&&narrow.camera.view.center[0]<=.8);
  assert.equal(residentNavigationPose({presented:first,target,lod,makeCamera,covers:()=>null}),null);
});
test('recovery starts only after a wait, stays on the shortest path and never admits a waypoint',()=>{
  const nav=createGlobeNavigationFrame(),first=camera(179,7),target=camera(-177,7),pair={};
  const args={presented:first,makeCamera,covers:()=>({lod:2}),pair};
  nav.request(target,{gesture:true});
  assert.equal(nav.recoveryPose({...args,now:0}),null);
  nav.defer(target);
  const a=nav.recoveryPose({...args,now:10});
  assert.ok(a);assert.ok(a.camera.view.center[0]>179&&a.camera.view.center[0]<179.5);
  const b=nav.recoveryPose({...args,now:60,presented:a.camera});
  assert.ok(b);assert.ok(b.camera.view.center[0]<-178.5);
  assert.equal(nav.choose(first),target);
  assert.equal(nav.recoveryPose({...args,now:10+GLOBE_NAVIGATION_RECOVERY_MS}),null);
  assert.deepEqual(nav.accept(target),{pending:false,settled:true});
  assert.equal(nav.stats(target).recoveryStarts,1);
});
test('recovery skips uncovered samples, aborts on a later coverage gap and is interruptible',()=>{
  const nav=createGlobeNavigationFrame(),first=camera(0,7),target=camera(8,7),latest=camera(9,7),pair={};
  nav.request(target,{gesture:true});nav.defer(target);
  const args={presented:first,makeCamera,pair};
  const preview=nav.recoveryPose({...args,now:0,covers:pose=>pose.view.center[0]>=4?{}:null});
  assert.ok(preview.camera.view.center[0]>=4&&preview.camera.view.center[0]<4.5);
  assert.equal(nav.recoveryPose({...args,now:25,covers:()=>null}),null);
  assert.equal(nav.recoveryPose({...args,now:30,covers:()=>({})}),null,'do not restart a failed preview');
  nav.request(latest,{gesture:true});
  assert.equal(nav.choose(first),latest);
  assert.equal(nav.recoveryPose({...args,now:35,covers:()=>({})}),null);
  nav.defer(latest);
  assert.ok(nav.recoveryPose({...args,now:40,covers:()=>({})}));
  nav.request(target,{gesture:true});
  assert.equal(nav.recoveryPose({...args,now:45,covers:()=>({})}),null,'new input supersedes recovery');
});
test('recovery does not render an intermediate pose when the ready pair cannot cover one',()=>{
  const nav=createGlobeNavigationFrame(),first=camera(0,3),target=camera(0,9);
  nav.request(target,{gesture:true});nav.defer(target);
  let probes=0;
  assert.equal(nav.recoveryPose({presented:first,makeCamera,now:0,covers:()=>{probes++;return null;}}),null);
  assert.equal(probes,4);
  assert.equal(nav.recoveryPose({presented:first,makeCamera,now:1,covers:()=>{probes++;return {};}}),null);
  assert.equal(probes,4);
  assert.deepEqual(nav.accept(target),{pending:false,settled:true});
});

test('a changed territorial or physical pair ends recovery rather than restarting it',()=>{
  for(const changed of ['base','pair']){
    const nav=createGlobeNavigationFrame(),first=camera(0,7),target=camera(8,7);
    nav.request(target,{gesture:true});nav.defer(target);
    const args={presented:first,makeCamera,pair:{},base:{},covers:()=>({})};
    assert.ok(nav.recoveryPose({...args,now:0}));
    assert.equal(nav.recoveryPose({...args,[changed]:{},now:25}),null);
    assert.equal(nav.recoveryPose({...args,now:40}),null);
    assert.equal(nav.choose(first),target);
  }
});

test('recovery enters the prepared LOD at its exact boundary in both directions',()=>{
  for(const [fromZoom,toZoom] of [[3.45,4.45],[4.45,3.45],[5,9],[9,5]]){
    const first=camera(0,fromZoom),target=camera(0,toZoom),lod=selectGlobeLod({zoom:toZoom});
    if(selectGlobeLod({zoom:fromZoom})===lod)continue;
    const entry=globeRecoveryTierEntry(first,target,lod);
    assert.ok(entry>0&&entry<1);
    const nav=createGlobeNavigationFrame(),probes=[];
    nav.request(target,{gesture:true});nav.defer(target);
    const preview=nav.recoveryPose({presented:first,makeCamera,lod,now:1000,covers:pose=>{
      probes.push(pose);return {lod};
    }});
    assert.ok(preview);assert.equal(selectGlobeLod({zoom:preview.camera.view.zoom}),lod);
    assert.ok(Math.abs(preview.camera.view.zoom-(fromZoom+(toZoom-fromZoom)*Math.max(entry,2/27)))<1e-5);
    assert.equal(probes.length,1);
    assert.equal(nav.choose(first),target);
  }
});
test('recovery keeps a common wheel anchor when its projection is stable',()=>{
  const first=camera(10,5),anchor=[560,380],target=first.zoomAt(anchor,.7);
  const coordinate=target.screenToGeo(anchor),interpolate=globeRecoveryInterpolator(first,target,makeCamera,anchor);
  assert.ok(coordinate);
  const pose=interpolate(.5),point=pose.projectVisibleCoordinate(coordinate);
  assert.ok(point&&Math.hypot(point[0]-anchor[0],point[1]-anchor[1])<=1);
  assert.equal(interpolate(0),first);assert.equal(interpolate(1),target);
});
test('a failed recovery draw does not retry an unpresented interpolation',()=>{
  const nav=createGlobeNavigationFrame(),first=camera(0,7),target=camera(8,7);
  nav.request(target,{gesture:true});nav.defer(target);
  const args={presented:first,makeCamera,covers:()=>({})};
  assert.ok(nav.recoveryPose({...args,now:10}));
  nav.recoveryDrawFailed();
  assert.equal(nav.recoveryPose({...args,now:30}),null);
  assert.equal(nav.stats(first).recoveryDrawFailures,1);
  assert.equal(nav.choose(first),target);
  assert.equal(nav.accept(target).pending,false);
});

test('startup displays only the real pair and does not wait for optional graticule preparation',()=>{
  const noop=()=>{},events=[],pose=camera(10,3),lod=selectGlobeLod({zoom:pose.view.zoom});
  const pair={base:{parts:[]},physical:{plan:{lod}},territories:{view:null,slots:[0]}};
  let cpuReady=false,gpuReady=false;
  const surface={beginGpuFrame:noop,setLayerVisibility:(layer,value)=>events.push(['layer',layer,value]),
    hasDeferredGpuWork:()=>false,hasGraticule:()=>false,
    prepareWorldGpu(value){assert.equal(value,pair);events.push(['prewarm']);return true;},
    prepareGpuPair(_view,rows,physical){
      assert.equal(rows,pair.base.parts);assert.equal(physical,pair.physical);
      events.push(['stage']);return gpuReady;
    },
    commitGpuActivations:()=>events.push(['activate']),
    drawInitialGlobe(_pose,_w,_h,slots,options){
      assert.equal(_pose,pose);assert.equal(slots,pair.territories.slots);
      assert.equal(Object.hasOwn(options,'gridWanted'),false);
      events.push(['real-draw']);return 'globe';
    },
    spatialStats:()=>({submittedTriangles:42,graticuleDrawCalls:0}),reducedMotion:()=>true};
  const owner=createGlobeFrameRenderer({
    spec:{graticule:{}},state:{timelineCursor:'2026-11',layerVisibility:{},backgroundSettings:{graticule:true}},
    geometry:{features:null,initialWorld:()=>cpuReady?pair:null,initialPreviewPair:()=>cpuReady?pair:null},
    planner:{},catalog:{},requests:{has:()=>false,cancelRequest:noop,startRequest:()=>assert.fail('startup must not request grid')},
    paint:{refreshPalette:noop},presentation:{temporalPending:()=>false},
    input:{isMoving:()=>false,onFramePresented:()=>events.push(['input-presented']),onFrameDeferred:noop,onFrameUnavailable:noop},
    metrics:{run:(_name,work)=>work()},residency:{onChange:()=>noop,isUnderPressure:()=>false},
    pressureRecovery:{active:()=>false},optionalFaults:new Map(),optionalWork:(_name,work)=>work(),
    load:()=>assert.fail('startup must not load grid'),readContext:()=>({surface,camera:pose,viewport:{...viewport,dpr:1},
      generation:1,contextRevision:0,ready:false,lost:false}),readOptionalBlocked:()=>false,setOptionalBlocked:noop,
    checkViewportFailure:()=>null,initialViewInteractive:()=>true,canRetainPublishedWorld:()=>false,
    reportError:assert.fail,reportOptionalError:assert.fail,recoverGeometryPressure:()=>false,failMapPreparation:assert.fail,
    reconcileResidency:noop,invalidate:noop,onDraftRendered:()=>events.push(['draft']),onPickingChanged:noop});
  const run=id=>owner.renderFrame({frameId:id,projectGeneration:1});
  assert.equal(run(1).previewRendered,false);assert.equal(owner.stats().initialGlobeFrame,null);
  cpuReady=true;assert.equal(run(2).previewRendered,false);
  assert.equal(owner.stats().initialGlobeFrame,null);
  gpuReady=true;const result=run(3);
  assert.equal(result.previewRendered,true);assert.equal(result.deferred,true);
  assert.equal(owner.frame,null,'uncertified startup draw cannot publish picking/readiness');
  assert.equal(owner.stats().initialGlobeFrame.phase,'globe');
  assert.equal(owner.stats().initialGlobeFrame.submittedTriangles,42);
  assert.equal(owner.stats().initialGlobeFrame.graticuleDrawCalls,0);
  assert.equal(events.filter(row=>row[0]==='prewarm').length,1);
  assert.deepEqual(events.filter(row=>row[0]==='real-draw'),[['real-draw']]);
});
