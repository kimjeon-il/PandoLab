import test from 'node:test';
import assert from 'node:assert/strict';
import {collectGlobeGpuLookaheadItems,createGlobeGpuLookahead} from '../../../src/rendering/globe-gpu-lookahead.js';
import {createGlobeGpuFrameBudget} from '../../../src/rendering/globe-gpu-frame-budget.js';
import {createRenderPacketCache,createRenderResidencyBudget} from '../../../src/rendering/render-cache-budget.js';

const descriptor=(key,role='country',extra={})=>({key,role,spec:{sha256:key},...extra});
const plan=(base=[],physical={})=>({key:'plan',base,physical:{waters:[],lakes:[],riverChunks:[],...physical}});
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
  ready.add('b');
  assert.deepEqual(collectGlobeGpuLookaheadItems(fixture,peek,{limit:2}).map(x=>x.rows.map(r=>r.key)),[['a','b'],['w']]);
});
test('GPU queue never competes with movement or staging and does not spin while blocked',()=>{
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
    context:{getContextAttributes:()=>({antialias:false})},palette:{ocean:'#000000',defaultLand:'#ffffff',strokes:{country:{width:1},river:{width:1}}},
    countryCount:1,maxPointTextureSize:2048,cacheBudget:{pendingBytes:32*1024*1024,totalRenderBytes:320*1024*1024},
    cameraUniforms:{},viewport:{},margin:{value:.5},paint:{countryUniforms:{},borderUniforms:{},hydroUniforms:{},hydroStyles:[],
      setHiddenBorders:noop,setWaterMeshes:noop},residency,gpuFrameBudget:budget,
    gpuPreparation:{revision:()=>0,prepare(mesh,_textures,required){uploads.push({mesh,required});return true;}},
    onOptionalError:error=>{throw error;}});
  const make=key=>({...descriptor(key),mesh:{packet:{positions:new Float32Array(9),residuals:new Float32Array(9),
    indices:Uint32Array.of(0,1,2),slots:Uint16Array.of(0,0,0),spatial:{count:1,rootBounds:[0,0,0,1,1,1]}}}});
  const a=make('a'),b=make('b'),physical={waters:[],lakes:[],riverChunks:[]};
  try{
    budget.beginFrame(1);assert.equal(geometry.prepareGpuPair(null,[a],physical),true);
    geometry.commitGpuActivations();geometry.commitGpuPublication();geometry.trimResidency();
    const protectedBefore=residency.pressure().protectedBytes;
    const before=budget.stats(),active=geometry.cacheStats().activeSpatialResources;
    assert.equal(geometry.prepareGpuLookaheadItem({role:'territory',rows:[b]},row=>row,'lod-1'),'ready');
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
