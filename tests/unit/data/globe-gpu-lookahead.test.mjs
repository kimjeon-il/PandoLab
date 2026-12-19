import test from 'node:test';
import assert from 'node:assert/strict';
import {collectGlobeGpuLookaheadItems,createGlobeGpuLookahead} from '../../../src/rendering/globe-gpu-lookahead.js';
import {createGlobeGpuFrameBudget} from '../../../src/rendering/globe-gpu-frame-budget.js';
import {createRenderPacketCache,createRenderResidencyBudget} from '../../../src/rendering/render-cache-budget.js';

const descriptor=(key,role='country',extra={})=>({key,role,spec:{sha256:key},...extra});
const plan=(base=[],physical={})=>({key:'plan',base,physical:{waters:[],lakes:[],...physical}});
function timerFixture(){
  let time=0,id=0;const pending=new Map();
  return {now:()=>time,setTimer(fn,ms){const key=++id;pending.set(key,{fn,at:time+ms});return key;},
    clearTimer:key=>pending.delete(key),advance(ms){time+=ms;for(const [key,row] of [...pending])if(row.at<=time&&pending.delete(key))row.fn();},count:()=>pending.size};
}
test('GPU lookahead includes only complete cached fixed groups and balances families',()=>{
  const a=descriptor('a','country',{cell:'1',gpuBatchKey:'group'}),b=descriptor('b','country',{cell:'1',gpuBatchKey:'group'}),
    c=descriptor('c'),d=descriptor('d','border'),w=descriptor('w','water',{id:'sea'});
  const ready=new Set(['a','c','d','w']);
  const fixture=plan([a,b,c,d],{waters:[w]});
  const peek=(_role,row)=>ready.has(row.key);
  assert.deepEqual(collectGlobeGpuLookaheadItems(fixture,peek).map(x=>[x.role,x.rows.map(r=>r.key)]),
    [['territory',['c']],['water',['w']],['border',['d']]]);
  const run=Array.from({length:65},(_,i)=>descriptor(String(i),'country',{cell:'1'}));
  assert.deepEqual(collectGlobeGpuLookaheadItems(plan(run),()=>true).map(item=>item.rows.length),[64,1]);
  ready.add('b');
  assert.deepEqual(collectGlobeGpuLookaheadItems(fixture,peek,{limit:2}).map(x=>x.rows.map(r=>r.key)),[['a','b'],['w']]);
});
test('GPU queue waits for a work opportunity and does not spin while blocked',()=>{
  const time=timerFixture(),calls=[];let scene={eligible:true,canWork:false,key:'world',lod:0};
  const owner=createGlobeGpuLookahead({...time,requestIdle:null,readScene:()=>scene,peek:()=>true,
    prepare:(item)=>{calls.push(item.rows[0].key);return 'ready';}});
  const job={plan:plan([descriptor('a'),descriptor('b')]),lod:1,contextKey:'world'};
  try{
    assert.equal(owner.submit(job),true);assert.equal(time.count(),0);
    time.advance(200);assert.deepEqual(calls,[]);
    scene.canWork=true;owner.wake();time.advance(40);assert.deepEqual(calls,['a']);
    scene.canWork=false;time.advance(40);assert.deepEqual(calls,['a']);assert.equal(time.count(),0);
    scene.canWork=true;owner.wake();time.advance(40);assert.deepEqual(calls,['a','b']);
    assert.equal(owner.stats().completed,1);assert.equal(owner.submit(job),false);
  }finally{owner.dispose();}
});
test('new context or target LOD arrival cancels optional GPU work and retry count is bounded',()=>{
  const time=timerFixture(),calls=[];let scene={eligible:true,canWork:true,key:'world',lod:0};
  const owner=createGlobeGpuLookahead({...time,requestIdle:null,readScene:()=>scene,peek:()=>true,prepare:item=>{calls.push(item.rows[0].key);return 'retry';}});
  try{
    owner.submit({plan:plan([descriptor('a')]),lod:1,contextKey:'world'});
    for(let i=0;i<5;i++)time.advance(40);
    assert.deepEqual(calls,['a','a','a']);assert.equal(owner.stats().pending,false);
    owner.submit({plan:{...plan([descriptor('b')]),key:'next'},lod:1,contextKey:'world'});
    scene.lod=1;time.advance(40);assert.deepEqual(calls,['a','a','a']);
    assert.equal(owner.stats().pending,false);
    scene.lod=0;owner.submit({plan:{...plan([descriptor('c')]),key:'other'},lod:1,contextKey:'world'});
    scene.key='new-date';time.advance(40);assert.equal(owner.stats().pending,false);
  }finally{owner.dispose();}
});
test('speculative admission cannot consume foreground quota, set deferred flags or use oversize exceptions',()=>{
  const budget=createGlobeGpuFrameBudget({totalRenderBytes:320*1024*1024});
  budget.beginFrame(1);
  assert.equal(budget.admitCreate(100),true);
  const before=budget.stats();
  budget.runSpeculative(()=>{
    assert.equal(budget.admitCreate(4*1024*1024,1,{required:true}),false);
    assert.equal(budget.admitCreate(100),true);
    assert.equal(budget.admitCreate(100),false);
    assert.equal(budget.admitUpload(4*1024*1024,1,{required:true}),false);
    assert.equal(budget.admitUpload(100),true);
  });
  assert.deepEqual(budget.stats(),before);assert.equal(budget.hasDeferred(),false);
  assert.equal(budget.speculativeStats().creates,1);assert.equal(budget.speculativeStats().uploads,1);
  assert.equal(budget.admitCreate(100),true);
});
test('packet peek cannot start a read, expose a pending value or resurrect an evicted packet',async()=>{
  const cache=createRenderPacketCache({byteBudget:1024,entryLimit:1});
  let reads=0,resolve;
  const value=new Uint8Array(4);
  try{
    assert.equal(cache.peek('a'),undefined);
    const p=cache.read('a',()=>{reads++;return new Promise(done=>{resolve=done;});});
    await Promise.resolve();assert.equal(cache.peek('a'),undefined);assert.equal(reads,1);
    resolve(value);await p;assert.equal(cache.peek('a'),value);
    const before=cache.stats();for(let i=0;i<10;i++)assert.equal(cache.peek('a'),value);
    assert.deepEqual(cache.stats(),before);
    await cache.read('b',async()=>new Uint8Array(4));
    assert.equal(cache.peek('a'),undefined);assert.equal(reads,1);
  }finally{cache.dispose();}
});
test('speculative mesh preparation shares the exact foreground GPU cache entry without activation',async()=>{
  const THREE=await import('three');
  const {createThreeGlobeGeometry}=await import('../../../src/rendering/three-globe-geometry.js');
  const residency=createRenderResidencyBudget(320*1024*1024),scene=new THREE.Scene(),noop=()=>{};
  const budget=createGlobeGpuFrameBudget(),uploads=[];
  const geometry=createThreeGlobeGeometry(THREE,{scene,renderer:{info:{memory:{geometries:0,textures:0}}},
    context:{getContextAttributes:()=>({antialias:false})},palette:{ocean:'#000000',defaultLand:'#ffffff',strokes:{country:{width:1}}},
    countryCount:1,maxPointTextureSize:2048,cacheBudget:{pendingBytes:32*1024*1024,totalRenderBytes:320*1024*1024},
    cameraUniforms:{},viewport:{},margin:{value:.5},paint:{countryUniforms:{},borderUniforms:{},hydroUniforms:{},
      setBorderChanges:noop,setWaterMeshes:noop},residency,gpuFrameBudget:budget,
    gpuPreparation:{revision:()=>0,prepare(mesh,_textures,required){uploads.push({mesh,required});return true;}},
    onOptionalError:error=>{throw error;}});
  const make=key=>({...descriptor(key),mesh:{packet:{positions:new Float32Array(9),residuals:new Float32Array(9),
    indices:Uint32Array.of(0,1,2),slots:Uint16Array.of(0,0,0),spatial:{count:1,rootBounds:[0,0,0,1,1,1]}}}});
  const a=make('a'),b=make('b'),physical={waters:[],lakes:[]};
  try{
    budget.beginFrame(1);assert.equal(geometry.prepareGpuPair(null,[a],physical),true);
    geometry.commitGpuActivations();geometry.commitGpuPublication();geometry.trimResidency();
    const protectedBefore=residency.pressure().protectedBytes;
    const before=budget.stats(),active=geometry.cacheStats().activeSpatialResources;
    const oversized=make('oversized');
    oversized.mesh.packet.positions=new Float32Array(22000*3);
    oversized.mesh.packet.residuals=new Float32Array(22000*3);
    assert.equal(geometry.prepareGpuLookaheadItem({role:'territory',rows:[oversized]},row=>row,'lod-1',{moving:true,frameId:1}),'idle-only');
    assert.equal(uploads.length,1);
    assert.equal(geometry.prepareGpuLookaheadItem({role:'territory',rows:[b]},row=>row,'lod-1',{moving:true,frameId:1}),'ready');
    assert.equal(budget.speculativeStats().motionRuns,1);
    assert.equal(uploads.length,2);assert.equal(uploads[1].required,false);
    assert.equal(geometry.cacheStats().activeSpatialResources,active);assert.equal(residency.pressure().protectedBytes,protectedBefore);
    assert.deepEqual(budget.stats(),before);
    const stats=geometry.cacheStats().meshCache;assert.equal(stats.prefetchCreates,1);assert.equal(stats.prefetchReady,1);
    budget.beginFrame(2);assert.equal(geometry.prepareGpuPair(null,[b],physical),true);
    assert.equal(uploads.length,2,'already prepared GPU buffers and program are reused');
    assert.equal(budget.stats().creates,0);
    assert.equal(geometry.cacheStats().meshCache.prefetchReadyHits,1);
    geometry.commitGpuActivations();geometry.commitGpuPublication();geometry.trimResidency();
    assert.equal(geometry.cacheStats().gpuLookahead.entries,0);
    assert.equal(geometry.cacheStats().meshCache.evictions,0);
  }finally{geometry.dispose();residency.dispose();}
});


function idleFixture(){
  let id=0;const pending=new Map();
  return {requestIdle(fn){const key=++id;pending.set(key,fn);return key;},cancelIdle:key=>pending.delete(key),
    run(ms=8){const first=pending.entries().next().value;if(!first)return false;pending.delete(first[0]);first[1]({timeRemaining:()=>ms});return true;},
    count:()=>pending.size};
}
const sampleFrame=(owner,scene,options={})=>owner.noteFrame({frameId:scene.frameId,accepted:true,moving:true,durationMs:3,intervalMs:20,...options});

test('motion preparation requires a fresh accepted frame, an idle deadline and a separate rate limit',()=>{
  const time=timerFixture(),idle=idleFixture(),calls=[];
  const scene={eligible:true,canWork:true,key:'world',lod:0,moving:true,frameId:1};
  const owner=createGlobeGpuLookahead({...time,...idle,readScene:()=>scene,peek:()=>true,
    prepare:(item,_key,options)=>{calls.push([item.rows[0].key,options]);return 'ready';}});
  try{
    owner.submit({plan:plan(['a','b','c','d'].map(key=>descriptor(key))),lod:1,contextKey:'world'});
    assert.equal(idle.count(),0);assert.equal(time.count(),0);
    sampleFrame(owner,scene,{accepted:false});assert.equal(idle.count(),0);
    sampleFrame(owner,scene,{durationMs:8});assert.equal(idle.count(),0);
    sampleFrame(owner,scene,{intervalMs:70});assert.equal(idle.count(),0);
    sampleFrame(owner,scene);assert.equal(idle.count(),1);
    idle.run(4);assert.deepEqual(calls,[]);assert.equal(idle.count(),0);assert.equal(time.count(),0);
    scene.frameId++;sampleFrame(owner,scene);idle.run();
    assert.deepEqual(calls,[['a',{moving:true,frameId:2}]]);
    scene.frameId++;time.advance(40);sampleFrame(owner,scene);assert.equal(idle.count(),0);
    time.advance(40);scene.frameId++;sampleFrame(owner,scene);idle.run();
    assert.equal(calls.length,2);
    time.advance(80);scene.frameId++;sampleFrame(owner,scene);time.advance(41);idle.run();
    assert.equal(calls.length,2,'an expired permit cannot authorize work');
    scene.frameId++;sampleFrame(owner,scene);scene.canWork=false;idle.run();assert.equal(calls.length,2);
    scene.canWork=true;scene.frameId++;sampleFrame(owner,scene);sampleFrame(owner,scene,{accepted:false});assert.equal(idle.count(),0);
    assert.equal(owner.stats().motionReady,2);assert.ok(owner.stats().motionFrameSkips>=4);
  }finally{owner.dispose();}
});
test('motion-only oversize groups return to idle; a slow slice suspends motion work and reversal cancels the job',()=>{
  const time=timerFixture(),idle=idleFixture(),calls=[];let relevant=true;
  const scene={eligible:true,canWork:true,key:'world',lod:0,moving:true,frameId:1};
  const owner=createGlobeGpuLookahead({...time,...idle,readScene:()=>scene,peek:()=>true,
    prepare:(item,_key,options)=>{
      const key=item.rows[0].key;calls.push([key,options.moving]);
      if(key==='large'&&options.moving)return 'idle-only';
      if(key==='slow'&&options.moving)time.advance(4);
      return 'ready';
    }});
  try{
    owner.submit({plan:plan(['large','slow','other'].map(key=>descriptor(key))),lod:1,contextKey:'world',relevant:()=>relevant});
    sampleFrame(owner,scene);idle.run();assert.deepEqual(calls,[['large',true]]);
    time.advance(80);scene.frameId++;sampleFrame(owner,scene);idle.run();
    assert.deepEqual(calls,[['large',true],['slow',true]]);assert.equal(owner.stats().motionSlowStops,1);
    time.advance(80);scene.frameId++;sampleFrame(owner,scene);assert.equal(idle.count(),0);
    time.advance(320);scene.frameId++;sampleFrame(owner,scene);idle.run();
    assert.deepEqual(calls,[['large',true],['slow',true],['other',true]]);
    scene.moving=false;owner.wake();time.advance(40);idle.run();
    assert.deepEqual(calls.at(-1),['large',false]);assert.equal(owner.stats().pending,false);
    scene.moving=true;scene.frameId++;time.advance(80);
    owner.submit({plan:{...plan([descriptor('reverse')]),key:'reverse'},lod:1,contextKey:'world',relevant:()=>relevant});
    sampleFrame(owner,scene);assert.equal(idle.count(),1);relevant=false;idle.run();
    assert.equal(owner.stats().stalePlans,1);assert.equal(owner.stats().pending,false);
  }finally{owner.dispose();}
});
test('motion never falls back to a timer when idle callbacks are unavailable',()=>{
  const time=timerFixture(),scene={eligible:true,canWork:true,key:'world',lod:0,moving:true,frameId:1};
  let calls=0;
  const owner=createGlobeGpuLookahead({...time,requestIdle:null,readScene:()=>scene,peek:()=>true,prepare:()=>{calls++;return 'ready';}});
  try{
    owner.submit({plan:plan([descriptor('a')]),lod:1,contextKey:'world'});
    sampleFrame(owner,scene);time.advance(1000);assert.equal(calls,0);assert.equal(time.count(),0);
    scene.moving=false;owner.wake();time.advance(40);assert.equal(calls,1);
  }finally{owner.dispose();}
});
test('GPU offers augment an existing or recently completed plan without repeating complete groups',()=>{
  const time=timerFixture(),calls=[],scene={eligible:true,canWork:true,key:'world',lod:0},ready=new Set(['a']);
  const a=descriptor('a'),b=descriptor('b'),c=descriptor('c'),p=plan([a,b,c]);
  const owner=createGlobeGpuLookahead({...time,requestIdle:null,readScene:()=>scene,peek:(_role,row)=>ready.has(row.key),
    prepare:item=>{calls.push(item.rows[0].key);return 'ready';}});
  try{
    const submit=items=>owner.submit({plan:p,lod:1,contextKey:'world',items});
    assert.equal(submit(null),true);
    ready.add('b');assert.equal(submit([{role:'territory',rows:[b]}]),true);
    assert.equal(submit(null),false);
    time.advance(40);time.advance(40);assert.deepEqual(calls,['a','b']);
    ready.add('c');assert.equal(submit(null),true);time.advance(40);
    assert.deepEqual(calls,['a','b','c']);assert.equal(submit(null),false);
  }finally{owner.dispose();}
});
test('motion GPU budgets are limited by foreground headroom, one slice per frame and no oversize exception',()=>{
  const budget=createGlobeGpuFrameBudget({limits:{createBytes:1024*1024,createOperations:8,maxSingleCreateBytes:4*1024*1024,
    uploadBytes:1024*1024,uploadOperations:6,maxSingleUploadBytes:4*1024*1024}});
  budget.beginFrame(1);budget.admitCreate(900*1024);budget.admitUpload(700*1024);
  const before=budget.stats();
  assert.equal(budget.canRunMotionSpeculative(0),false);
  assert.equal(budget.canRunMotionSpeculative(1),true);
  budget.runSpeculative(()=>{
    assert.equal(budget.admitCreate(125*1024,1,{required:true}),false);
    assert.equal(budget.admitCreate(124*1024),true);
    assert.equal(budget.admitUpload(325*1024,1,{required:true}),false);
    assert.equal(budget.admitUpload(324*1024),true);
  },{moving:true,frameId:1});
  assert.deepEqual(budget.stats(),before);assert.equal(budget.hasDeferred(),false);
  assert.equal(budget.canRunMotionSpeculative(1),false);
  assert.equal(budget.runSpeculative(()=>assert.fail('second slice'),{moving:true,frameId:1}),'idle-only');
  assert.equal(budget.speculativeStats().motionCreateBytes,124*1024);
  assert.equal(budget.speculativeStats().motionUploadBytes,324*1024);
  budget.beginFrame(2);assert.equal(budget.motionLimits().createBytes,512*1024);
  assert.equal(budget.motionLimits().uploadBytes,768*1024);
  assert.equal(budget.admitCreate(1024*1024),true);assert.equal(budget.admitCreate(1),false);
  assert.equal(budget.canRunMotionSpeculative(2),false);
});

test('frame timing reduces optional preparation first and restores quotas gradually',()=>{
  const budget=createGlobeGpuFrameBudget(),base=budget.stats().baseLimits;
  budget.beginFrame(1,{moving:true});
  assert.equal(budget.noteFrame({frameId:1,durationMs:34,cadenceMs:34,painted:true,moving:true}),true);
  assert.deepEqual(budget.stats().limits,base,'current frame quota is immutable');
  budget.beginFrame(2,{moving:true});
  let stats=budget.stats();
  assert.equal(stats.limits.createBytes,Math.floor(base.createBytes*.65));
  assert.equal(stats.optionalLimits.createBytes,Math.floor(base.createBytes*.65**2));
  assert.ok(stats.optionalLimits.uploadBytes<stats.limits.uploadBytes);
  assert.equal(budget.canRunMotionSpeculative(2),false);
  assert.equal(budget.admitCreate(stats.optionalLimits.createBytes+1),false);
  assert.equal(budget.admitCreate(stats.limits.createBytes,1,{required:true}),true);
  assert.equal(budget.noteFrame({frameId:2,durationMs:6,cadenceMs:17,painted:true,moving:true}),false);
  assert.equal(budget.noteFrame({frameId:2,durationMs:100,painted:true,moving:true}),false,'duplicate sample ignored');
  for(let i=3;i<=9;i++){
    budget.beginFrame(i,{moving:true});
    budget.noteFrame({frameId:i,durationMs:6,cadenceMs:17,painted:true,moving:true});
  }
  budget.beginFrame(10,{moving:true});
  stats=budget.stats();
  assert.ok(stats.limits.createBytes>Math.floor(base.createBytes*.65));
  assert.ok(stats.limits.createBytes<base.createBytes);
  assert.equal(stats.timing.downshifts,1);assert.equal(stats.timing.upshifts,1);
});
test('resource waits and hidden frames do not masquerade as GPU overload or fast frames',()=>{
  const budget=createGlobeGpuFrameBudget(),base=budget.stats().baseLimits;
  for(let i=1;i<=12;i++){
    budget.beginFrame(i,{moving:true});
    budget.noteFrame({frameId:i,durationMs:2,cadenceMs:1000,painted:false,moving:true});
  }
  budget.beginFrame(13,{moving:true});
  assert.deepEqual(budget.stats().limits,base);
  assert.equal(budget.stats().timing.ignored,12);
  budget.admitUpload(1,1,{required:true});
  budget.noteFrame({frameId:13,durationMs:35,cadenceMs:1000,painted:false,moving:true});
  budget.beginFrame(14,{moving:true});
  assert.equal(budget.stats().timing.lastCadenceMs,0);
  assert.equal(budget.stats().timing.lastCostMs,35);
  const next=budget.stats().timing.nextScale;
  budget.noteFrame({frameId:14,durationMs:1000,painted:true,moving:true,suspended:true});
  assert.equal(budget.stats().timing.nextScale,next);
});
test('a late moving frame defers extra work but cannot starve required indivisible progress',()=>{
  let time=0;
  const budget=createGlobeGpuFrameBudget({now:()=>time});
  budget.beginFrame(1,{moving:true,startedAt:0});
  time=14;
  assert.equal(budget.admitCreate(100),false);
  assert.equal(budget.admitCreate(40*1024*1024,1,{required:true}),true);
  assert.equal(budget.admitCreate(1,1,{required:true}),false);
  assert.equal(budget.admitUpload(40*1024*1024,1,{required:true}),true);
  assert.equal(budget.admitUpload(1),false);
  assert.equal(budget.stats().timing.timeDeferredCreate,2);
  assert.equal(budget.stats().timing.timeDeferredUpload,1);
  budget.noteFrame({frameId:1,durationMs:50,painted:false,moving:true});
  budget.beginFrame(2,{moving:false,startedAt:0});
  assert.equal(budget.admitUpload(12*1024*1024),true,'settled optional indivisible upload may run alone');
  budget.resetTiming();budget.beginFrame(3,{moving:true,startedAt:time});
  assert.deepEqual(budget.stats().limits,budget.stats().baseLimits);
});
test('continuous slow cadence triggers reduction while short CPU submit alone does not',()=>{
  const budget=createGlobeGpuFrameBudget();
  for(let i=1;i<=2;i++){
    budget.beginFrame(i,{moving:true});
    budget.noteFrame({frameId:i,durationMs:5,cadenceMs:23,painted:true,moving:true});
  }
  budget.beginFrame(3,{moving:true});
  assert.equal(budget.stats().timing.nextScale,.8);
  assert.equal(budget.stats().timing.downshifts,1);
});

test('adjacent LOD retention has no effect on canonical zoom thresholds',async()=>{
  const {selectGlobeLod,nearGlobeLodBoundary}=await import('../../../src/rendering/globe-lod.js');
  for(const [from,to] of [[0,1],[1,2]]){
    let lo=-2,hi=22;
    for(let i=0;i<48;i++){const mid=(lo+hi)/2;if(selectGlobeLod({zoom:mid})<to)lo=mid;else hi=mid;}
    const boundary=hi;
    assert.equal(selectGlobeLod({zoom:boundary-.1}),from);
    assert.equal(selectGlobeLod({zoom:boundary+.1}),to);
    assert.equal(nearGlobeLodBoundary({zoom:boundary-.1,lod:from,adjacentLod:to}),true);
    assert.equal(nearGlobeLodBoundary({zoom:boundary+.1,lod:to,adjacentLod:from}),true);
    assert.equal(nearGlobeLodBoundary({zoom:boundary+.1,lod:to,adjacentLod:from,enabled:false}),false);
    assert.equal(nearGlobeLodBoundary({zoom:boundary-.8,lod:from,adjacentLod:to}),false);
  }
});
test('temporary LOD standby priority expires and never prevents required reclaim',()=>{
  let time=0;
  const ledger=createRenderResidencyBudget(100,{now:()=>time}),victims=[];
  const row=(key,extraBytes,lastUsed,retentionUntil=0)=>ledger.set(key,{extraBytes,lastUsed,evictionPriority:2,
    retentionPriority:3,retentionUntil,evict:()=>victims.push(key)});
  ledger.set('active',{extraBytes:40,protected:true});
  row('adjacent',20,0,2000);row('ordinary',20,1);row('other',20,2);
  const a=ledger.reserve(20,{kind:'required'});
  assert.deepEqual(victims,['ordinary']);a();
  time=2001;
  const b=ledger.reserve(20,{kind:'required'});assert.deepEqual(victims,['ordinary']);b();
  const c=ledger.reserve(40,{kind:'required'});assert.deepEqual(victims,['ordinary','adjacent']);c();
  row('adjacent-again',20,3,4000);
  const full=ledger.reserve(60,{kind:'required'});
  assert.ok(victims.includes('adjacent-again'));assert.equal(ledger.pressure().protectedBytes,40);
  full();ledger.dispose();
});
test('published adjacent GPU batches stay reclaimable and reverse without creation or upload',async()=>{
  const THREE=await import('three');
  const {createThreeGlobeGeometry}=await import('../../../src/rendering/three-globe-geometry.js');
  const {selectGlobeLod}=await import('../../../src/rendering/globe-lod.js');
  let time=0,lo=-2,hi=22;
  for(let i=0;i<48;i++){const mid=(lo+hi)/2;if(selectGlobeLod({zoom:mid})===0)lo=mid;else hi=mid;}
  const boundary=hi;
  const residency=createRenderResidencyBudget(320*1024*1024,{now:()=>time}),scene=new THREE.Scene(),noop=()=>{};
  const budget=createGlobeGpuFrameBudget(),uploads=[];
  const geometry=createThreeGlobeGeometry(THREE,{scene,renderer:{info:{memory:{geometries:0,textures:0}}},
    context:{getContextAttributes:()=>({antialias:false})},palette:{ocean:'#000000',defaultLand:'#ffffff',strokes:{country:{width:1}}},
    countryCount:1,maxPointTextureSize:2048,cacheBudget:{pendingBytes:32*1024*1024,totalRenderBytes:320*1024*1024},
    cameraUniforms:{},viewport:{},margin:{value:.5},paint:{countryUniforms:{},borderUniforms:{},hydroUniforms:{},
      setBorderChanges:noop,setWaterMeshes:noop},residency,gpuFrameBudget:budget,now:()=>time,
    gpuPreparation:{revision:()=>0,prepare(mesh){uploads.push(mesh);return true;}},onOptionalError:assert.fail});
  const make=(key,lod)=>[{...descriptor(key),lod,mesh:{packet:{positions:new Float32Array(9),residuals:new Float32Array(9),
    indices:Uint32Array.of(0,1,2),slots:Uint16Array.of(0,0,0),spatial:{count:1,rootBounds:[0,0,0,1,1,1]}}}}];
  const a=make('a',0),b=make('b',1),physical={waters:[],lakes:[]};
  const state=(lod,context='world')=>({enabled:true,lod,context,zoom:boundary+(lod===0?-.1:.1)});
  function publish(id,rows,lod,context='world'){
    budget.beginFrame(id);assert.equal(geometry.prepareGpuPair(null,rows,physical),true);
    geometry.commitGpuActivations();geometry.commitGpuPublication(state(lod,context));geometry.trimResidency();
  }
  try{
    publish(1,a,0);const protectedBefore=residency.pressure().protectedBytes;
    publish(2,b,1);
    assert.equal(geometry.cacheStats().lodRetention.entries,1);
    assert.equal(geometry.cacheStats().lodRetention.lod,0);
    assert.equal(residency.pressure().protectedBytes,protectedBefore,'old tier is not pinned');
    assert.equal(geometry.cacheStats().activeSpatialResources,1);
    time=100;publish(3,a,0);
    assert.equal(budget.stats().creates,0);assert.equal(uploads.length,2);
    assert.equal(geometry.cacheStats().lodRetention.hits,1);
    assert.equal(geometry.cacheStats().lodRetention.lod,1);
    time=2200;geometry.trimResidency();
    assert.equal(geometry.cacheStats().lodRetention.entries,0);
    publish(4,b,1);
    assert.equal(geometry.cacheStats().lodRetention.hits,1,'expired preference is not a retention hit');
    geometry.observeLodPublication({...state(1),zoom:boundary+.8});
    assert.equal(geometry.cacheStats().lodRetention.entries,0);
    publish(5,a,0,'different-history');
    assert.equal(geometry.cacheStats().lodRetention.entries,0);
    geometry.clearLodRetention();
    assert.equal(geometry.cacheStats().lodRetention.entries,0);
  }finally{geometry.dispose();residency.dispose();}
});
