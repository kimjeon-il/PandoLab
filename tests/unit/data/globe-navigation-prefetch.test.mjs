import test from 'node:test';
import assert from 'node:assert/strict';
import {predictGlobeNavigationTargets,createGlobeNavigationPrefetch,rankGlobeNavigationBatches,globeNavigationPredictionRelevant} from '../../../src/rendering/globe-navigation-prefetch.js';
import {globeNavigationMargins,globeNavigationMarginAllowance} from '../../../src/rendering/globe-view-planner.js';
import {createRenderPacketCache,createRenderResidencyBudget} from '../../../src/rendering/render-cache-budget.js';
import {selectGlobeLod} from '../../../src/rendering/globe-lod.js';

const viewport={width:1000,height:800,dpr:1};
const camera=(lon,zoom,lat=0)=>({view:{center:[lon,lat],zoom,bearing:0,pitch:0,roll:0}});
const sample=(lon,zoom,time)=>({camera:camera(lon,zoom),time});
const threshold=()=>{
  let lo=0,hi=20;
  for(let i=0;i<40;i++){const m=(lo+hi)/2;if(selectGlobeLod({zoom:m})===0)lo=m;else hi=m;}
  return hi;
};
test('lookahead follows the shortest antimeridian direction and bounds distance',()=>{
  const rows=predictGlobeNavigationTargets({current:sample(-179,4,100),previous:sample(179,4,60),viewport,now:100});
  const spatial=rows.find(row=>row.kind==='spatial');
  assert.ok(spatial);
  assert.ok(spatial.view.center[0]>-179&&spatial.view.center[0]<-160);
  assert.equal(spatial.lod,selectGlobeLod({zoom:spatial.view.zoom}));
});
test('zoom lookahead prioritizes the next tier without changing the current tier',()=>{
  const boundary=threshold(),current=sample(0,boundary-.1,100);
  const rows=predictGlobeNavigationTargets({current,previous:sample(0,boundary-.3,70),viewport,now:100});
  assert.equal(rows[0].kind,'lod');assert.equal(rows[0].lod,1);
  assert.equal(selectGlobeLod({zoom:current.camera.view.zoom}),0);
  assert.equal(selectGlobeLod({zoom:rows[0].view.zoom}),1);
});
test('idle warm is limited to a nearby boundary and disabled LOD has no speculative tier',()=>{
  const current=sample(0,threshold()-.15,100);
  assert.equal(predictGlobeNavigationTargets({current,viewport,now:100})[0].kind,'lod');
  assert.deepEqual(predictGlobeNavigationTargets({current,viewport,now:100,lodEnabled:false}),[]);
  assert.deepEqual(predictGlobeNavigationTargets({current:sample(0,20,100),viewport,now:100}),[]);
});
test('speculative work is bounded, low priority, and not cancelled by ordinary input',async()=>{
  let time=0,scene={eligible:true,key:'world'},timer=null,release,firstSignal,claims=[],loads=0;
  const cacheBudget={pendingBytes:64*1024*1024,neighborBytes:12*1024*1024};
  const controller=createGlobeNavigationPrefetch({cacheBudget,residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*1024*1024})},
    readScene:()=>scene,now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>({key:'same',base:[],physical:{rows:[]}}),
    warmSelection:(_request,signal,priority,claim)=>{loads++;firstSignal??=signal;assert.ok(priority<0);
      claims.push(claim({decodedBytes:1024*1024,bytes:1024*1024},'mesh'));
      return new Promise(resolve=>{release=()=>resolve({});});},
    warmTerritory:async()=>{},warmPhysical:async()=>{}});
  const z=threshold()-.15;
  controller.observe(camera(0,z),viewport);timer();
  assert.equal(loads,1);assert.equal(firstSignal.aborted,false);
  time=50;controller.observe(camera(1,z),viewport,{gesture:true});
  assert.equal(firstSignal.aborted,false);assert.ok(claims[0]);
  scene={eligible:true,key:'other'};controller.observe(camera(1,z),viewport);
  assert.equal(firstSignal.aborted,true);release();await Promise.resolve();
  controller.dispose();
});
test('memory pressure prevents speculative requests',()=>{
  let timer,loads=0;
  const controller=createGlobeNavigationPrefetch({cacheBudget:{pendingBytes:64*1024*1024,neighborBytes:12*1024*1024},
    residency:{isUnderPressure:()=>true,pressure:()=>({})},readScene:()=>({eligible:true,key:'world'}),now:()=>0,
    setTimer:fn=>{timer=fn;return 1;},clearTimer(){},makeRequest(){loads++;},makePlan(){},warmSelection(){},warmTerritory(){},warmPhysical(){}});
  controller.observe(camera(0,threshold()-.1),viewport);timer();
  assert.equal(loads,0);assert.equal(controller.stats().pressureSkips,1);controller.dispose();
});

test('unchanged and recently warmed plans do not start additional packet reads',async()=>{
  let timer=null,time=0,warmCalls=0;
  const flush=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
  const controller=createGlobeNavigationPrefetch({cacheBudget:{pendingBytes:64*1024*1024,neighborBytes:12*1024*1024},
    residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*1024*1024})},
    readScene:()=>({eligible:true,key:'world'}),now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>({key:'same',base:[{key:'a',role:'country',kind:'mesh',spec:{decodedBytes:8}}],physical:{rows:[]}}),
    warmSelection:async()=>({}),warmTerritory:async()=>{warmCalls++;},warmPhysical:async()=>{}});
  try{
    const z=threshold()-.1;
    controller.observe(camera(0,z),viewport);const run=timer;timer=null;run();await flush();
    assert.equal(warmCalls,1);
    controller.observe(camera(0,z),viewport);assert.equal(timer,null);
    time=100;controller.observe(camera(.001,z),viewport);const next=timer;timer=null;next();await flush();
    assert.equal(warmCalls,1);assert.ok(controller.stats().duplicatePlans>=1);
  }finally{controller.dispose();}
});

const MiB=1024*1024;
const packet=(key,role='country',extra={})=>({key,role,kind:['border','river'].includes(role)?'stroke':'mesh',
  spec:{sha256:key,decodedBytes:8,estimatedBytes:100},...extra});
const planFor=(base=[],physical={})=>({key:'plan',base,physical:{waters:[],lakes:[],riverChunks:[],...physical}});

test('optional guard scales with screen size and capacity without changing required LOD',()=>{
  const high={totalRenderBytes:320*MiB,neighborBytes:12*MiB},low={totalRenderBytes:120*MiB,neighborBytes:4.5*MiB};
  assert.deepEqual(globeNavigationMargins({width:1024,height:768},high),[416,208,104]);
  assert.ok(globeNavigationMargins({width:1024,height:768},low)[0]<416);
  assert.ok(globeNavigationMargins({width:390,height:844},high)[0]<416);
  assert.equal(globeNavigationMarginAllowance(high),24*MiB);
  assert.equal(globeNavigationMarginAllowance(low),9*MiB);
});

test('directional range contracts with memory headroom and idle motion does not speculate spatially',()=>{
  const current={...sample(1,7,100),gesture:true},previous=sample(0,7,60);
  const target=scale=>predictGlobeNavigationTargets({current,previous,viewport,now:100,rangeScale:scale});
  assert.equal(target(1).length,1);assert.equal(target(1)[0].kind,'spatial');
  assert.ok(target(.5)[0].view.center[0]<target(1)[0].view.center[0]);
  assert.deepEqual(predictGlobeNavigationTargets({current,previous,viewport,now:800}),[]);
});

test('missing groups are ranked by target distance and interleaved; cached and pending groups are not loaded',()=>{
  const a=packet('far','country',{bounds:[-1,0,0,-.9,.1,.1]}),
    b=packet('near','country',{bounds:[.9,0,0,1,.1,.1]}),
    c=packet('cached'),d=packet('pending'),e=packet('group1','country',{cell:'x',gpuBatchKey:'g'}),
    f=packet('group2','country',{cell:'x',gpuBatchKey:'g'}),w=packet('water','water',{id:'ocean'}),line=packet('border','border');
  const fixture=planFor([a,b,c,d,e,f,line],{waters:[w]});
  const states=new Map([['cached','ready'],['pending','pending'],['group1','pending']]);
  const rows=rankGlobeNavigationBatches(fixture,{center:[0,0]},(_role,row)=>states.get(row.key)??'missing');
  assert.deepEqual(rows.map(row=>[row.role,row.rows.map(row=>row.key)]),[
    ['territory',['near']],['water',['water']],['border',['border']],['territory',['far']]]);
  states.set('group1','ready');
  assert.ok(rankGlobeNavigationBatches(fixture,{center:[0,0]},(_role,row)=>states.get(row.key)??'missing')
    .some(row=>row.rows.length===1&&row.rows[0]===f));
});

test('direction reversal and stopping retire stale spatial work without invalidating the in-flight packet',async()=>{
  const snapshot={...sample(0,7,100),gesture:true,viewport};
  const target={kind:'spatial',view:{...snapshot.camera.view,center:[1,0]}};
  const current={...sample(.1,7,150),gesture:true,viewport};
  assert.equal(globeNavigationPredictionRelevant(snapshot,target,current,snapshot,150),true);
  assert.equal(globeNavigationPredictionRelevant(snapshot,target,{...sample(-1,7,170),gesture:true,viewport},current,170),false);
  assert.equal(globeNavigationPredictionRelevant(snapshot,target,{...current,gesture:false},current,170),false);
  let time=0,timer=null,release,signal;
  const calls=[],cacheBudget={pendingBytes:64*MiB,neighborBytes:12*MiB};
  const owner=createGlobeNavigationPrefetch({cacheBudget,residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*MiB})},
    readScene:()=>({eligible:true,key:'world'}),now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>planFor([packet('a'),packet('b')]),
    warmSelection:async()=>({}),warmTerritory:(rows,options)=>{
      calls.push(rows[0].key);signal=options.signal;assert.equal(options.claim(rows[0].spec,'mesh'),true);
      return new Promise(resolve=>{release=resolve;});
    },warmPhysical:async()=>{}});
  try{
    owner.observe(camera(0,7),viewport,{gesture:true});
    time=50;owner.observe(camera(1,7),viewport,{gesture:true});
    const start=timer;timer=null;start();
    for(let i=0;i<10;i++)await Promise.resolve();
    assert.equal(calls.length,1);
    time=100;owner.observe(camera(-1,7),viewport,{gesture:true});
    assert.equal(signal.aborted,false);release(true);
    for(let i=0;i<20;i++)await Promise.resolve();
    assert.equal(calls.length,1);assert.equal(owner.stats().staleStops,1);
  }finally{owner.dispose();}
});

test('optional residency ceiling never evicts visited packets and promotion releases speculative allowance',async()=>{
  const ledger=createRenderResidencyBudget(1024);
  const cache=createRenderPacketCache({byteBudget:8,entryLimit:1,residency:ledger,sharedStandby:true,
    speculativeByteBudget:16,speculativeEntryLimit:2});
  const signal=new AbortController().signal;let reads=0;
  const read=(key,priority)=>cache.read(key,async()=>{reads++;return new Uint8Array(8);},signal,{priority});
  try{
    await read('visited',20);await read('a',-8);await read('b',-8);
    assert.equal(cache.stats().speculativeBytes,16);assert.equal(cache.canSpeculate(8),false);
    const count=reads;await read('a',25);assert.equal(reads,count);
    assert.equal(cache.stats().speculativePromotions,1);assert.equal(cache.canSpeculate(8),true);
    await read('c',-8);await read('d',-8); // already-admitted overlapping work may exceed the estimate
    assert.equal(cache.has('visited'),true);assert.equal(cache.has('a'),true);
    assert.equal(cache.stats().speculativeBytes,16);assert.equal(cache.stats().speculativeEntries,2);
    assert.equal(cache.stats().speculativeEvictions,1);
  }finally{cache.dispose();ledger.dispose();}
});


test('adjacent LOD GPU offers start with ready groups and add newly complete groups before all CPU warming ends',async()=>{
  let time=0,timer=null,release,signal;
  const a=packet('a'),b=packet('b'),c=packet('c');
  const states=new Map([['a','ready'],['b','missing'],['c','missing']]),offers=[],loads=[];
  const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  const owner=createGlobeNavigationPrefetch({cacheBudget:{pendingBytes:64*MiB,neighborBytes:12*MiB},
    residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*MiB})},
    readScene:()=>({eligible:true,key:'world'}),now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>planFor([a,b,c]),warmSelection:async()=>({}),
    packetState:(_role,row)=>states.get(row.key),onLodPlan:offer=>offers.push(offer),
    warmTerritory:(rows,options)=>{
      loads.push(rows.map(row=>row.key));signal=options.signal;
      for(const row of rows)assert.equal(options.claim(row.spec,row.kind),true);
      return new Promise(resolve=>{release=()=>{for(const row of rows)states.set(row.key,'ready');resolve(true);};});
    },warmPhysical:async()=>true});
  try{
    const z=threshold()-.15;
    owner.observe(camera(0,z),viewport);const run=timer;timer=null;run();await flush();
    assert.equal(offers.length,1);assert.equal(offers[0].items,null);
    assert.deepEqual(loads,[['b']]);
    release();await flush();assert.equal(offers.length,2);
    assert.deepEqual(offers[1].items.map(item=>item.rows.map(row=>row.key)),[['b']]);
    assert.deepEqual(loads,[['b'],['c']]);
    assert.equal(offers[1].relevant(),true);
    time=100;owner.observe(camera(0,z-.2),viewport,{gesture:true});
    assert.equal(offers[1].relevant(),false);assert.equal(signal.aborted,false);
    release();await flush();assert.equal(offers.length,2,'stale groups must not enter GPU queue');
  }finally{owner.dispose();}
});


test('revisit prediction skips fresh spatial requests and offers cached adjacent LOD groups without loading missing packets',async()=>{
  let time=0,timer=null,reads=0,cacheLookups=0,warms=0;
  const offers=[],cacheBudget={pendingBytes:64*MiB,neighborBytes:12*MiB};
  const owner=createGlobeNavigationPrefetch({cacheBudget,
    residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*MiB})},
    readScene:()=>({eligible:true,key:'world'}),now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>planFor([packet('ready'),packet('missing')]),
    warmSelection:async()=>{reads++;return {};},cachedSelection:()=>{cacheLookups++;return {};},useCachedOnly:()=>true,
    packetState:(_role,row)=>row.key==='ready'?'ready':'missing',
    warmTerritory:async()=>{warms++;},warmPhysical:async()=>{warms++;},onLodPlan:offer=>offers.push(offer)});
  const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  try{
    owner.observe(camera(0,7),viewport,{gesture:true});
    time=50;owner.observe(camera(1,7),viewport,{gesture:true});
    let run=timer;timer=null;run();await flush();
    assert.equal(owner.stats().revisitSpatialSkips,1);assert.equal(reads,0);assert.equal(cacheLookups,0);
    time=100;owner.observe(camera(0,threshold()-.15),viewport);
    run=timer;timer=null;run();await flush();
    assert.equal(owner.stats().revisitCacheOnlyRuns,1);assert.equal(reads,0);assert.equal(cacheLookups,1);assert.equal(warms,0);
    assert.equal(owner.stats().claimedBytes,0);
    assert.ok(offers.length>=1,'already cached adjacent groups are still offered to the GPU owner');
  }finally{owner.dispose();}
});

test('a cold prediction stops admitting new optional groups when the latest pose becomes a revisit',async()=>{
  let time=0,timer=null,release,signal;
  const calls=[],cacheBudget={pendingBytes:64*MiB,neighborBytes:12*MiB};
  const owner=createGlobeNavigationPrefetch({cacheBudget,
    residency:{isUnderPressure:()=>false,pressure:()=>({protectedBytes:0,workingBytes:0,totalBytes:0,byteBudget:320*MiB})},
    readScene:()=>({eligible:true,key:'world'}),now:()=>time,setTimer:fn=>{timer=fn;return 1;},clearTimer:()=>{timer=null;},
    makeRequest:pose=>pose,makePlan:()=>planFor([packet('a'),packet('b')]),warmSelection:async()=>({}),
    useCachedOnly:snapshot=>snapshot.camera.view.center[0]>=1.05,
    warmTerritory:(rows,options)=>{calls.push(rows[0].key);signal=options.signal;assert.equal(options.claim(rows[0].spec,'mesh'),true);
      return new Promise(resolve=>{release=resolve;});},warmPhysical:async()=>true});
  try{
    owner.observe(camera(0,7),viewport,{gesture:true});
    time=50;owner.observe(camera(1,7),viewport,{gesture:true});
    const run=timer;timer=null;run();
    for(let i=0;i<10;i++)await Promise.resolve();assert.equal(calls.length,1);
    time=100;owner.observe(camera(1.06,7),viewport,{gesture:true});
    assert.equal(signal.aborted,false);release(true);
    for(let i=0;i<30;i++)await Promise.resolve();
    assert.equal(calls.length,1);assert.equal(signal.aborted,false);
  }finally{owner.dispose();}
});
