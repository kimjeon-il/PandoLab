import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobePickSnapshotBuilder,sameGlobeHoverScene} from '../../../src/rendering/globe-object-query.js';
import {createGlobePresentationInputReader} from '../../../src/rendering/globe-style-state.js';
import {createGlobePresentationSync} from '../../../src/rendering/globe-presentation-sync.js';
import {collectGlobeLabelRuns} from '../../../src/rendering/three-globe-labels.js';
import {createGlobeGpuFrameBudget} from '../../../src/rendering/globe-gpu-frame-budget.js';
import {createGlobeGpuResidency} from '../../../src/rendering/globe-gpu-resources.js';
import {createRenderResidencyBudget} from '../../../src/rendering/render-cache-budget.js';
import {createMapInputPresentation} from '../../../src/map/map-input-presentation.js';

const row=key=>({key,role:'country',mesh:{packet:{spatialBounds:[-1,-1,-1,1,1,1]}}});
function fixture(){
  const a=row('a'),empty=[],countries=[a],physical={spec:{identity:'water'},waters:empty,lakes:empty,riverChunks:empty};
  return {a,draw:{camera:{view:{zoom:5}},viewport:{width:800,height:600},generation:1,contextRevision:0,month:'2026-11',
    territories:{key:'base'},visibleSlots:new Set([0]),lakesVisible:true,riversVisible:false,hydroVisibilityKey:'all',
    basePrepared:{parts:countries},pickTerritoryPlan:countries,physical,pickPhysicalPlan:physical,riverChunks:empty,labelHit:()=>null}};
}
test('motion publication defers fill coverage, shares handles, and resolves the current packet on first pick',()=>{
  const build=createGlobePickSnapshotBuilder(),{draw,a}=fixture();
  let previous=build(null,draw,false);
  for(let i=0;i<20;i++)previous=build(previous,{...draw,camera:{view:{zoom:5+i/10}}},false);
  assert.equal(build.stats().coverageBuilds,0);
  assert.equal(sameGlobeHoverScene(previous,previous),true);
  assert.equal(build.stats().coverageBuilds,0);
  assert.equal(previous.countryIndex.query(()=>true)[0],a);
  assert.equal(build.stats().coverageBuilds,1);
  const replacement=row('a');
  const next=build(previous,{...draw,camera:{view:{zoom:7}},basePrepared:{parts:[replacement]}},false);
  assert.equal(build.stats().coverageBuilds,1);
  assert.equal(next.countryIndex.query(()=>true)[0],replacement);
  assert.notEqual(next.countryIndex,previous.countryIndex);
});
test('fixed-pose margin changes preserve exact hover coverage identity',()=>{
  const build=createGlobePickSnapshotBuilder(),{draw,a}=fixture();
  const first=build(null,draw,false),next=build(first,{...draw,basePrepared:{parts:[a,row('margin')]}},true);
  assert.equal(sameGlobeHoverScene(first,next),true);
  assert.equal(first.countryIndex,next.countryIndex);
});
test('presentation inputs and hydro fingerprints remain stable until the source changes',()=>{
  const state={layerVisibility:{},itemVisibility:{hydro:{lake:false}},layerPresentation:{},labelSettings:{},physicalSettings:{hydroLayers:{}},resourceCapabilities:{}};
  const read=createGlobePresentationInputReader(),prefs={};
  const first=read(state,prefs);
  assert.equal(read(state,prefs),first);
  state.itemVisibility.hydro={other:false};
  assert.notEqual(read(state,prefs),first);
  const calls=[];
  const paint=new Proxy({}, {get:(_t,k)=>()=>calls.push(k)});
  const sync=createGlobePresentationSync({state,readPreferences:()=>prefs,readActiveSlots:()=>new Map(),paint,labelContent:{invalidate(){},markCountrySlot(){}}});
  sync.sync();const initial=sync.hydroVisibilityKey(),count=calls.length;
  for(let i=0;i<20;i++){assert.equal(sync.sync(),false);assert.equal(sync.hydroVisibilityKey(),initial);}
  assert.equal(calls.length,count);
  state.itemVisibility.hydro.other=true;sync.sync(true);
  assert.notEqual(sync.hydroVisibilityKey(),initial);assert.ok(calls.includes('markHydroInputs'));
});
test('one label atlas pass preserves order, duplicate label keys, misses and exact instance data',()=>{
  const layout=[{key:'a',atlasKey:'x',left:1},{key:'b',atlasKey:'missing'},{key:'c',atlasKey:'x',left:2},{key:'d',atlasKey:'missing'}];
  const run={uv:[0,0,1,1],page:{id:1}},lookup=key=>key==='x'?run:null;let reads=0;
  const result=collectGlobeLabelRuns(layout,key=>{reads++;return lookup(key);});
  assert.equal(reads,layout.length);
  assert.deepEqual(result.placed,layout.filter(row=>lookup(row.atlasKey)));
  assert.deepEqual(result.readyRows,result.placed.map(row=>({...row,...lookup(row.atlasKey)})));
  assert.deepEqual([...result.desired],['x','missing']);
  assert.equal(result.missingCount,2);assert.equal(result.missing.get('missing'),layout[3]);
});
test('GPU deferral flag matches the detailed diagnostics and resets on the next frame',()=>{
  const gpu=createGlobeGpuFrameBudget({limits:{createBytes:10,createOperations:1,maxSingleCreateBytes:10,uploadBytes:10,uploadOperations:1,maxSingleUploadBytes:10}});
  gpu.beginFrame(1);assert.equal(gpu.hasDeferred(),false);
  assert.equal(gpu.admitCreate(10),true);assert.equal(gpu.admitCreate(1),false);
  assert.equal(gpu.hasDeferred(),true);assert.ok(gpu.stats().deferred.create);
  gpu.beginFrame(2);assert.equal(gpu.hasDeferred(),false);
  assert.equal(gpu.admitUpload(10),true);assert.equal(gpu.admitUpload(1),false);
  assert.equal(gpu.hasDeferred(),true);assert.ok(gpu.stats().deferred.upload);
});
test('dirty resource and owner signals never hide pending memory accounting',()=>{
  const residency=createRenderResidencyBudget(1024),ledger=createGlobeGpuResidency(residency),buffer=new ArrayBuffer(64),resource={};
  const owner=residency.register(()=>[{key:'row',protected:true,extraBytes:16}]);
  assert.equal(residency.hasDirtyOwners(),true);residency.syncOwners();assert.equal(residency.hasDirtyOwners(),false);
  ledger.track(resource,()=>({buffers:new Set([buffer]),extraBytes:0}));
  assert.equal(ledger.hasDirty(),true);ledger.flush();assert.equal(ledger.hasDirty(),false);
  assert.equal(residency.pressure().protectedBytes,80);
  ledger.protect(resource,false);assert.equal(ledger.hasDirty(),true);ledger.flush();
  assert.equal(residency.pressure().protectedBytes,16);
  owner();assert.equal(residency.hasDirtyOwners(),true);
  residency.syncOwners();assert.equal(residency.hasDirtyOwners(),false);
  ledger.remove(resource);owner.dispose();residency.dispose();
});
test('hover is postponed during visual catch-up even after raw input has stopped',async()=>{
  const handlers=new Map();let moving=true,picks=0;
  const noop=()=>{},renderer={subscribeInput:(type,fn)=>{handlers.set(type,fn);return noop;},
    inputElement:()=>({addEventListener:noop,removeEventListener:noop}),isFramePreserved:()=>false,isMoving:()=>moving,
    canPickFrame:()=>true,getPickingRevision:()=>1,projection:{screenToGeo:()=>[0,0]}};
  const owner=createMapInputPresentation({renderer,initialized:Promise.resolve(),ports:{
    feedback:{reportOperationError:assert.fail},surfaces:{isMobile:()=>false},projectState:{state:{mapMoving:false,projectReplacing:false}},
    pointerInteraction:{queueCountryHoverPick:()=>{picks++;},cancelCountryHoverPick:()=>Promise.resolve()}}});
  try{
    owner.bindMapEvents();await Promise.resolve();
    handlers.get('mousemove')({point:[400,300]});handlers.get('render')();assert.equal(picks,0);
    moving=false;handlers.get('render')();assert.equal(picks,1);
    handlers.get('render')();assert.equal(picks,1);
  }finally{owner.dispose();}
});
