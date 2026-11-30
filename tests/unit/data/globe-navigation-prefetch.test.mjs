import test from 'node:test';
import assert from 'node:assert/strict';
import {predictGlobeNavigationTargets,createGlobeNavigationPrefetch} from '../../../src/rendering/globe-navigation-prefetch.js';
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
