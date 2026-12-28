import test from 'node:test';
import assert from 'node:assert/strict';
import {Blob} from 'node:buffer';

test('startup catalog packs share verified bytes and fall back to individual pages',async()=>{
  const {createHash}=await import('node:crypto');
  const {createGlobeAssetReader}=await import('../../../src/rendering/globe-asset-reader.js');
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const specFor=(url,bytes)=>({url,encoding:'identity',sha256:createHash('sha256').update(bytes).digest('hex'),
    compressedBytes:bytes.length,decodedBytes:bytes.length});
  const data=[Buffer.from('first'),Buffer.from('second')],stored=Buffer.concat(data);
  const rows=data.map((bytes,i)=>specFor(`page-${i}`,bytes)),spec=specFor('pack',stored);
  const catalogPacks=new Map(rows.map((row,i)=>[row.sha256,{spec,start:i?data[0].length:0,end:i?stored.length:data[0].length}]));
  for(const corrupt of [false,true]){
    const files=new Map(rows.map((row,i)=>[row.url,data[i]]));
    files.set(spec.url,corrupt?Buffer.alloc(stored.length):stored);
    const urls=new Map([...files].map(([key,bytes])=>[key,URL.createObjectURL(new Blob([bytes]))]));
    const reads=[],lifetime=new AbortController(),loadGate=createRenderLoadGate({concurrency:1,byteBudget:1024*1024});
    try{
      const {load,loadTerritorialStroke}=createGlobeAssetReader({dataRevision:'pack-test',catalogPacks,cacheBudget:{persistenceBytes:0},lifetime,loadGate,
        resolveUrl:row=>{reads.push(row.url);return urls.get(row.url);},metrics:{track:(_key,work)=>work()},
        packetTasks:{decode:(_kind,bytes)=>new TextDecoder().decode(bytes),
          combineStoredStrokes:entries=>entries.map(({bytes})=>new TextDecoder().decode(bytes))}});
      assert.deepEqual(await Promise.all(rows.map(row=>load(row,'spatial-catalog-page',{priority:()=>20}))),['first','second']);
      assert.deepEqual(reads,corrupt?['pack','page-0','page-1']:['pack']);
      const {globeMeshTransport}=await import('../../../src/rendering/globe-catalog-packs.js');
      const sources=rows.map(row=>({spec:{...row,[globeMeshTransport]:catalogPacks.get(row.sha256)}})).reverse();
      reads.length=0;
      assert.deepEqual(await loadTerritorialStroke(null,lifetime.signal,20,{sources,spec:{estimatedBytes:100}}),['second','first']);
      assert.deepEqual(reads,corrupt?['page-1','page-0']:['pack']);
    }finally{
      lifetime.abort();loadGate.dispose();for(const url of urls.values())URL.revokeObjectURL(url);
    }
  }
});

test('prepared globe packet preserves exact shared views and rejects damaged or mismatched bytes',async()=>{
  const {writePreparedGroups,preparedIndex,readPreparedGroup,restoreMember}=await import('../../../src/rendering/globe-prepared-packet.js');
  const points=new Float32Array([1,2,3,-0,5,6]);
  const packet={points,parts:[{points:points.subarray(3),order:new Uint32Array([2,0,1])}]};
  let url,bytes,headers,released=false;
  const store={touch(){},cacheStoredBuffer(_,key,data,h){
    url=key;bytes=data;headers={...h,'x-pandolab-stored-bytes':String(data.byteLength)};return true;
  }};
  const cache={match:()=>new Response(bytes,{headers})};
  const pending=['mesh','other'].map(key=>({key,ref:new WeakRef(packet)}));
  const counters={writes:0,errors:0};
  await writePreparedGroups(store,cache,pending,()=>()=>{released=true;},new AbortController().signal,counters,'https://test.invalid');
  assert.equal(released,true);
  assert.equal(counters.writes,2);
  const denied={...store,cacheStoredBuffer:async()=>false};
  await writePreparedGroups(denied,cache,pending,()=>()=>{},new AbortController().signal,counters,'https://test.invalid');
  assert.deepEqual(counters,{writes:2,errors:1});
  const index=preparedIndex([{url}]),member=index.get('mesh');
  const buffer=await readPreparedGroup(store,cache,member.group);
  const restored=restoreMember('mesh',buffer,member);
  assert.deepEqual(restored,packet);
  assert.equal(restored.points.buffer,restored.parts[0].points.buffer);
  assert.notEqual(restored.points.buffer,restoreMember('other',buffer,index.get('other')).points.buffer);
  assert.throws(()=>restoreMember('other',buffer,member),/identity mismatch/);
  new Uint8Array(bytes)[0]^=1;
  await assert.rejects(readPreparedGroup(store,cache,member.group),/checksum/);
});

test('render packet cache retains published inputs, shares pending reads and reloads evicted data', async () => {
  const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
  const cache=createRenderPacketCache({byteBudget:16});
  const reads=[];
  const read=key=>cache.read(key,async()=>{reads.push(key);return {packet:{positions:new Float32Array(2)}};});
  cache.retain(['published']);
  const first=read('published');
  assert.equal(read('published'),first);
  await first;
  await read('old');
  await read('new');
  assert.equal(cache.has('published'),true);
  assert.equal(cache.has('old'),false);
  assert.equal(cache.has('new'),true);
  await read('old');
  assert.deepEqual(reads,['published','old','new','old']);
  cache.retain(['published','old','new']);
  await read('new');
  assert.equal(cache.stats().residentBytes,24);
  await read('new');
  assert.equal(cache.stats().hits,1);
  assert.equal(cache.stats().joinedPending,1);
  assert.equal(cache.stats().misses,5);
  assert.equal(cache.stats().evicted,2);
  cache.retain(['new']);
  assert.equal(cache.stats().residentBytes,16);
  cache.dispose();
  assert.equal(cache.stats().entries,0);
});

test('obsolete packet consumers cancel only their own reads until the final waiter leaves',async()=>{
  const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
  const cache=createRenderPacketCache({byteBudget:64});
  const a=new AbortController(),b=new AbortController();
  let signal,resolve;
  const load=readSignal=>{signal=readSignal;return new Promise(done=>{resolve=done;});};
  const first=cache.read('shared',load,a.signal),second=cache.read('shared',load,b.signal);
  await Promise.resolve();
  a.abort();await assert.rejects(first,{name:'AbortError'});
  assert.equal(signal.aborted,false);
  resolve({positions:new Float32Array(2)});
  await second;
  const c=new AbortController();
  const stale=cache.read('stale',readSignal=>new Promise((_,reject)=>{
    signal=readSignal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }),c.signal);
  await Promise.resolve();c.abort();await assert.rejects(stale,{name:'AbortError'});
  await Promise.resolve();
  assert.equal(signal.aborted,true);assert.equal(cache.has('stale'),false);
  cache.dispose();
});

test('navigation cache lets cancelled consumers rejoin bounded in-flight packet work',async()=>{
 const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
 const timers=new Map();let nextTimer=0;
 const cache=createRenderPacketCache({byteBudget:64,orphanGraceMs:300,maxOrphans:1,
  setTimer:fn=>{const id=++nextTimer;timers.set(id,fn);return id;},clearTimer:id=>timers.delete(id)});
 const first=new AbortController(),second=new AbortController(),loaded=Promise.withResolvers();let calls=0,signal;
 const load=readSignal=>{calls++;signal=readSignal;return loaded.promise;};
 const pending=cache.read('packet',load,first.signal,{priority:20});
 await Promise.resolve();first.abort();await assert.rejects(pending,{name:'AbortError'});await Promise.resolve();
 assert.equal(signal.aborted,false);assert.equal(cache.stats().gracePending,1);
 const again=cache.read('packet',load,second.signal,{priority:20});
 assert.equal(timers.size,0);assert.equal(cache.stats().orphanRejoins,1);
 loaded.resolve(new Uint8Array(8));await again;
 assert.equal(calls,1);assert.equal(cache.stats().cancelled,0);
 const third=new AbortController(),late=Promise.withResolvers();
 const unused=cache.read('unused',()=>late.promise,third.signal,{priority:20});
 await Promise.resolve();third.abort();await assert.rejects(unused,{name:'AbortError'});await Promise.resolve();
 assert.equal(cache.stats().gracePending,1);cache.cancelUnused();
 assert.equal(cache.stats().gracePending,0);assert.equal(cache.has('unused'),false);
 late.resolve(new Uint8Array(8));cache.dispose();assert.equal(timers.size,0);
});

test('residency reclaims only changed owners or allocation pressure and keeps a cached pressure flag',async()=>{
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(100);
 const a={},b={};
 ledger.set(a,{extraBytes:60,protected:true});ledger.reclaim();
 const passes=ledger.stats().reclaimPasses;
 for(let i=0;i<100;i++)ledger.reclaim();
 assert.equal(ledger.stats().reclaimPasses,passes);
 const release=ledger.reserve(30);assert.equal(ledger.isUnderPressure(),true);
 const release2=ledger.reserve(5);release2();assert.equal(ledger.isUnderPressure(),true);
 release();assert.equal(ledger.isUnderPressure(),false);
 let removed=false;
 ledger.set(b,{extraBytes:30,evict:()=>{removed=true;}});ledger.reclaim();
 const work=ledger.reserve(20);assert.equal(removed,true);work();ledger.dispose();
});

test('navigation standby uses spare shared memory before evicting layer cache entries',async()=>{
 const {createRenderPacketCache,createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(64);
 const cache=createRenderPacketCache({byteBudget:8,entryLimit:1,residency:ledger,sharedStandby:true});
 let reads=0;
 const read=key=>cache.read(key,async()=>{reads++;return new Uint8Array(8);});
 await read('a');await read('b');ledger.reclaim();
 assert.equal(cache.has('a'),true);assert.equal(cache.has('b'),true);
 await read('a');assert.equal(reads,2);
 const release=ledger.reserve(56);
 assert.equal(cache.stats().residentBytes,8);
 release();cache.dispose();ledger.dispose();
});

test('small devices admit a complete navigation globe without expanding standby or speculative work',async()=>{
 const {createRenderLoadGate,createRenderResidencyBudget,renderCacheBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const MiB=1024*1024;
 for(const ram of [2,4,8]){
   const {requiredSceneBytes,totalRenderBytes}=renderCacheBudget(ram);
   const ledger=createRenderResidencyBudget(requiredSceneBytes,{standbyBudget:totalRenderBytes});
   const gate=createRenderLoadGate({concurrency:1,byteBudget:MiB,residency:ledger});
   let evicted=false;
   ledger.set('standby',{extraBytes:totalRenderBytes+1,evict:()=>{evicted=true;}});
   ledger.reclaim();assert.ok(evicted);
   // Account only, without allocating real geometry. The joint coast's
   // visible packets and staged GPU storage exceed the old cache ceiling.
   ledger.set('active',{extraBytes:1177*MiB,protected:true});
   const release=ledger.reserve(98*MiB,{optional:true,kind:'gpu-mesh-create'});
   assert.ok(release);
   assert.equal(ledger.reserve(MiB,{optional:true,speculative:true}),null);
   await assert.rejects(gate.run({bytes:MiB,priority:-1},async()=>{}),{code:'PL-THREE-MEMORY-PRESSURE'});
   await gate.run({bytes:MiB,priority:20},async()=>{});
   assert.equal(ledger.stats().overflowCount,0);
   release();gate.dispose();ledger.dispose();
 }
});

test('a newly visible pending packet promotes its existing network and worker priority',async()=>{
 const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
 const {createGlobeDecodeBatcher}=await import('../../../src/rendering/globe-packet-tasks.js');
 const cache=createRenderPacketCache({byteBudget:64}),loaded=Promise.withResolvers();
 let priority,notified=0,loads=0;
 const read=cache.read('tile',(_signal,p)=>{loads++;priority=p;p.subscribe(()=>notified++);return loaded.promise;},null,{priority:5});
 await Promise.resolve();
 const scheduled=[],worker=Promise.withResolvers();let workerPriority;
 const batcher=createGlobeDecodeBatcher(async(rows,{priority})=>{workerPriority=priority;return worker.promise;},{schedule:fn=>scheduled.push(fn)});
 const decoded=batcher.enqueue({kind:'mesh',bytes:new Uint8Array(8),spec:{decodedBytes:8}},{priority});
 scheduled.shift()();await Promise.resolve();
 assert.equal(workerPriority(),5);
 assert.equal(cache.promote('tile',25),true);assert.equal(workerPriority(),25);
 assert.equal(notified,1);assert.equal(loads,1);
 worker.resolve([{ok:true,value:new Uint8Array(8)}]);loaded.resolve(await decoded);await read;
 batcher.dispose();cache.dispose();
});

test('global residency counts shared CPU backing stores once and protects published entries',async()=>{
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const shared=new ArrayBuffer(16),standby=new ArrayBuffer(8);
  let evicted=false;
  const budget=createRenderResidencyBudget(24);
  budget.register(()=>[{buffers:new Set([shared]),protected:true,extraBytes:4},{buffers:new Set([shared]),protected:true,extraBytes:4},
    ...(!evicted?[{buffers:new Set([standby]),protected:false,lastUsed:0,evict:()=>{evicted=true;}}]:[])]);
  const stats=budget.trim();
  assert.equal(stats.cpuBytes,16);assert.equal(stats.residentBytes,24);assert.equal(evicted,true);
});

test('load gate bounds queued work and cancels a superseded waiter',async()=>{
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const gate=createRenderLoadGate({concurrency:2,byteBudget:10});
  const first=Promise.withResolvers(),controller=new AbortController();
  const running=gate.run({bytes:8},()=>first.promise);
  const cancelled=gate.run({bytes:5,signal:controller.signal},()=>assert.fail('cancelled job ran'));
  controller.abort();await assert.rejects(cancelled,{name:'AbortError'});
  const next=gate.run({bytes:3},()=>42);
  assert.equal(gate.stats().active,1);
  first.resolve(true);await running;assert.equal(await next,42);
  assert.equal(gate.stats().peakBytes,8);gate.dispose();
});

test('viewer memory profile keeps transfers, decodes and caches within the same device tier',async()=>{
  const {renderCacheBudget,viewerMemoryProfile}=await import('../../../src/rendering/render-cache-budget.js');
  const MiB=1024**2;
  for(const [deviceMemory,tier,parallel,decodeSlots,temp,cpu,gpu] of [
    [2,'low',3,1,8,96,96],[4,'mobile',6,2,16,160,192],[8,'desktop',12,4,48,512,512],
  ]){
    const profile=viewerMemoryProfile({deviceMemory}), budget=renderCacheBudget(deviceMemory);
    assert.deepEqual(profile,{tier,parallel,decodeSlots,temporaryBytes:temp*MiB,cpuBytes:cpu*MiB,gpuBytes:gpu*MiB});
    assert.equal(budget.concurrentLoads,parallel);
    assert.equal(budget.vectorGpuBytes,profile.gpuBytes);
    assert.equal(budget.vectorCpuBytes,profile.cpuBytes);
    assert.equal(budget.pendingBytes,profile.temporaryBytes);
  }
  assert.equal(viewerMemoryProfile({deviceMemory:8,userAgentData:{mobile:true}}).tier,'mobile');
  assert.equal(viewerMemoryProfile({userAgent:'Mozilla/5.0 (iPhone)'}).tier,'mobile');
  assert.equal(viewerMemoryProfile({platform:'MacIntel',maxTouchPoints:5}).tier,'mobile');
  assert.equal(viewerMemoryProfile({platform:'MacIntel',maxTouchPoints:0}).tier,'desktop');
  assert.equal(viewerMemoryProfile({userAgent:'Android',deviceMemory:1}).tier,'low');
});

test('viewer memory profile retains recovery limits across renderer reinitialization in one document',async()=>{
  const {renderCacheBudget,viewerMemoryProfile,useViewerRecoveryBudget}=await import('../../../src/rendering/render-cache-budget.js?recovery');
  assert.equal(viewerMemoryProfile({deviceMemory:8}).tier,'desktop');
  useViewerRecoveryBudget();
  assert.equal(viewerMemoryProfile({deviceMemory:8}).tier,'low');
  assert.equal(renderCacheBudget(8).concurrentLoads,3);
  assert.equal(renderCacheBudget(8).vectorGpuBytes,96*1024**2);
});

test('small immutable stroke packets expand original endpoints without rewriting source data',async()=>{
 const {createDirectGlobeStrokePacket}=await import('../../../src/rendering/globe-gpu-batches.js');
 const packet={count:2,points:Float32Array.of(1,2,3,4,5,6,7,8,9,10,11,12),
  endpointIndices:Uint32Array.of(1,0,0,1)};
 const direct=createDirectGlobeStrokePacket(packet);
 assert.deepEqual([...direct.start],[7,8,9,1,2,3]);
 assert.deepEqual([...direct.startLow],[10,11,12,4,5,6]);
 assert.deepEqual([...direct.end],[1,2,3,7,8,9]);
 assert.deepEqual([...direct.endLow],[4,5,6,10,11,12]);
 assert.equal(direct.points,packet.points);
 assert.equal(direct.endpointIndices,packet.endpointIndices);
 assert.equal(packet.start,undefined);
});

test('residency ledger refreshes only invalidated owners and evicts independent standby chunks',async()=>{
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(40,{groups:{standbyChunk:{byteBudget:8,entryLimit:1,standbyOnly:true}}});
 const shared=new ArrayBuffer(16),base={},chunk={};
 let reads=0,evictions=0;
 const refresh=ledger.register(()=>{reads++;return [{key:'base',buffers:new Set([shared]),protected:true}]});
 ledger.set(base,{buffers:new Set([shared]),protected:true,extraBytes:4});
 ledger.trim();ledger.trim();assert.equal(reads,1);
 ledger.set(chunk,{buffers:new Set([new ArrayBuffer(12)]),protected:false,groups:['standbyChunk'],lastUsed:0,evict:()=>{evictions++;}});
 assert.equal(ledger.trim().residentBytes,20);assert.equal(evictions,1);
 refresh();ledger.trim();assert.equal(reads,2);ledger.dispose();
});

test('packet worker count and speculative gate preserve foreground capacity',async()=>{
 const {globePacketWorkerCount}=await import('../../../src/rendering/globe-packet-tasks.js');
 const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
 assert.equal(globePacketWorkerCount({deviceMemory:2,hardwareConcurrency:8}),1);
 assert.equal(globePacketWorkerCount({deviceMemory:4,hardwareConcurrency:4}),2);
 assert.equal(globePacketWorkerCount({deviceMemory:8,hardwareConcurrency:6}),3);
 const gate=createRenderLoadGate({concurrency:2,byteBudget:100});
 const running=Promise.withResolvers(),order=[];
 const foreground=gate.run({priority:20,bytes:20},()=>running.promise);
 const speculative=gate.run({priority:-20,bytes:20},()=>{order.push('warm');});
 const next=gate.run({priority:20,bytes:20},()=>{order.push('visible');});
 await next;assert.deepEqual(order,['visible']);
 running.resolve();await foreground;await speculative;
 assert.deepEqual(order,['visible','warm']);gate.dispose();
});

test('shared pending packet consumer promotes queued priority before speculative cancellation',async()=>{
 const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
 const cache=createRenderPacketCache({byteBudget:1024}),hold=Promise.withResolvers(),old=new AbortController(),next=new AbortController();
 let readPriority=null,observed=[];
 const speculative=cache.read('same',async(signal,priority)=>{
  readPriority=priority;priority.subscribe(()=>observed.push(priority()));await hold.promise;
  signal.throwIfAborted();return new Uint8Array(8);
 },old.signal,{priority:-20});
 await Promise.resolve();
 const required=cache.read('same',()=>assert.fail('Common packet was loaded twice'),next.signal,{priority:20});
 old.abort();await assert.rejects(speculative,{name:'AbortError'});
 assert.equal(readPriority(),20);assert.deepEqual(observed,[20]);
 hold.resolve();assert.equal((await required).length,8);cache.dispose();
});

test('initial navigation borrows one read and worker slot while foreground work continues',async()=>{
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const {createGlobeWorkScheduler,GLOBE_INITIAL_NAVIGATION_PRIORITY}=await import('../../../src/rendering/globe-work-scheduler.js');
  for(const owner of [createRenderLoadGate({concurrency:3,byteBudget:100}),createGlobeWorkScheduler({maxConcurrent:3})]){
    const hold=Promise.withResolvers(),started=[];
    const job=(id,priority)=>owner.run({priority,bytes:1},()=>{started.push(id);return hold.promise;});
    const jobs=[job('first',20),...[1,2,3,4].map(i=>job(i,GLOBE_INITIAL_NAVIGATION_PRIORITY))];
    try{
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(started,['first',1]);
      jobs.push(job('required',20));
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(started,['first',1,'required']);
    }finally{hold.resolve();await Promise.all(jobs);owner.dispose();}
  }
});

test('stroke batches and single packets share actual read slots and retain bytes through worker handoff',async t=>{
  const {createGlobeAssetReader}=await import('../../../src/rendering/globe-asset-reader.js');
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const {createHash}=await import('node:crypto');
  const gate=createRenderLoadGate({concurrency:3,byteBudget:100}),lifetime=new AbortController();
  const response=Promise.withResolvers(),combine=Promise.withResolvers(),bothDecoded=Promise.withResolvers(),jobs=[];
  let active=0,peak=0,combined=0;
  t.mock.method(globalThis,'fetch',async url=>{
    peak=Math.max(peak,++active);
    try{await response.promise;return new Response(Uint8Array.of(Number(new URL(url).pathname.slice(1))));}
    finally{active--;}
  });
  const spec=id=>({id,estimatedBytes:10,compressedBytes:1,decodedBytes:1,sha256:createHash('sha256').update(Uint8Array.of(id)).digest('hex')});
  const reader=createGlobeAssetReader({loadGate:gate,lifetime,cacheBudget:{persistenceBytes:0},resolveUrl:row=>'https://fixture.test/'+row.id,
    metrics:{track:(_,fn)=>fn()},packetTasks:{decode:()=>true,async combineStoredStrokes(inputs){
      if(++combined===2)bothDecoded.resolve();
      await combine.promise;return inputs.map(item=>new Uint8Array(item.bytes)[0]);
    }}});
  const ids=[1,2,3,4,5,6,7,8],batch=(values,priority)=>reader.loadTerritorialStroke(null,lifetime.signal,priority,{
    spec:{estimatedBytes:20},sources:values.map(id=>({spec:spec(id)}))});
  try{
    jobs.push(batch(ids,5));await new Promise(resolve=>setImmediate(resolve));
    jobs.push(batch([9,10],5),reader.load(spec(11),'mesh',{priority:20}));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(active,3);response.resolve();
    await jobs[2];
    await Promise.race([bothDecoded.promise,...jobs.slice(0,2)]);
    assert.equal(gate.stats().active,0);assert.equal(gate.stats().reservedBytes,40);
    combine.resolve();assert.deepEqual(await Promise.all(jobs),[ids,[9,10],true]);
    assert.equal(peak,3);assert.equal(gate.stats().reservedBytes,0);
  }finally{response.resolve();combine.resolve();await Promise.allSettled(jobs);gate.dispose();}
});

test('waiting exact geometry takes the next available batch read slot',async t=>{
  const {createGlobeAssetReader}=await import('../../../src/rendering/globe-asset-reader.js');
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const starts=[],bothStarted=Promise.withResolvers(),unblock=Promise.withResolvers();
  t.mock.method(globalThis,'fetch',async url=>{
    const id=Number(new URL(url).pathname.slice(1));
    starts.push(id);
    if(starts.length===2)bothStarted.resolve();
    if(starts.length<=2)await unblock.promise;
    return new Response(Uint8Array.of(id));
  });
  const gate=createRenderLoadGate({concurrency:2,byteBudget:100}),lifetime=new AbortController();
  const spec=id=>({id,estimatedBytes:10,compressedBytes:1,decodedBytes:1});
  const reader=createGlobeAssetReader({loadGate:gate,lifetime,cacheBudget:{persistenceBytes:0},
    resolveUrl:row=>'https://fixture.test/'+row.id,metrics:{track:(_,run)=>run()},
    packetTasks:{decode:()=>true,combineStoredStrokes:inputs=>inputs.map(({bytes})=>new Uint8Array(bytes)[0])}});
  const batch=ids=>reader.loadTerritorialStroke(null,lifetime.signal,5,{
    spec:{estimatedBytes:20},sources:ids.map(id=>({spec:spec(id)}))});
  const jobs=[batch([1,2,3]),batch([4,5,6])];
  try{
    await bothStarted.promise;
    jobs.push(reader.load(spec(7),'mesh',{priority:20}));
    unblock.resolve();
    assert.deepEqual(await Promise.all(jobs),[[1,2,3],[4,5,6],true]);
    assert.equal(starts[2],7,'Read order: '+starts);
    assert.equal(gate.stats().peakActive,2);
  }finally{unblock.resolve();await Promise.allSettled(jobs);gate.dispose();}
});

test('an admitted batch drains before a mandatory packet that cannot reserve memory',async()=>{
  const {createRenderLoadGate,createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  for(const limit of ['gate','residency']){
    const residency=createRenderResidencyBudget(limit==='residency'?20:100);
    const gate=createRenderLoadGate({concurrency:1,byteBudget:limit==='gate'?20:100,residency});
    const order=[],reading=Promise.withResolvers(),release=Promise.withResolvers();
    try{
      const batch=gate.runBatch({bytes:20,priority:5},[1,2],async id=>{
        order.push(id);
        assert.equal(residency.stats().workingBytes,20);
        if(id===1){reading.resolve();await release.promise;}
        return id;
      },values=>{order.push('combine');return values;});
      await reading.promise;
      const required=gate.run({bytes:15,priority:20},()=>{order.push('required');});
      release.resolve();
      assert.deepEqual(await batch,[1,2]);
      await required;
      assert.deepEqual(order,[1,2,'combine','required']);
      assert.equal(residency.stats().workingBytes,0);
    }finally{release.resolve();gate.dispose();residency.dispose();}
  }
});

test('queued batch files inherit a promotion without re-reading the in-flight file',async()=>{
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const gate=createRenderLoadGate({concurrency:1,byteBudget:100});
  const first=Promise.withResolvers(),release=Promise.withResolvers(),order=[],listeners=new Set();
  let level=-1;
  const priority=()=>level;
  priority.subscribe=listener=>{listeners.add(listener);return ()=>listeners.delete(listener);};
  try{
    const batch=gate.runBatch({bytes:15,priority},[1,2,3],async value=>{
      order.push(value);
      if(value===1){first.resolve();await release.promise;}
      return value;
    },values=>values);
    await first.promise;
    const margin=gate.run({bytes:15,priority:5},()=>order.push('margin'));
    level=20;for(const listener of listeners)listener();
    release.resolve();
    assert.deepEqual(await batch,[1,2,3]);
    await margin;
    assert.deepEqual(order,[1,2,3,'margin']);
  }finally{release.resolve();gate.dispose();}
});

test('a one-slot stroke batch stops reading after failure or cancellation and releases its reservation',async t=>{
  const {createGlobeAssetReader}=await import('../../../src/rendering/globe-asset-reader.js');
  const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
  const gate=createRenderLoadGate({concurrency:1,byteBudget:100});
  let calls=0,response;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return response();});
  const reader=createGlobeAssetReader({loadGate:gate,lifetime:new AbortController(),cacheBudget:{persistenceBytes:0},resolveUrl:row=>'https://fixture.test/'+row.id,
    metrics:{track:()=>assert.fail('partial batch reached the Worker')}});
  const batch=signal=>reader.loadTerritorialStroke(null,signal,5,{
    spec:{estimatedBytes:20},sources:[1,2,3].map(id=>({spec:{id,compressedBytes:1,decodedBytes:1}}))});
  try{
    response=()=>new Response(null,{status:404});
    await assert.rejects(batch(new AbortController().signal),/404/);
    assert.equal(calls,1);assert.equal(gate.stats().reservedBytes,0);
    const controller=new AbortController();
    response=()=>{controller.abort();return new Response(Uint8Array.of(1));};
    await assert.rejects(batch(controller.signal),{name:'AbortError'});
    assert.equal(calls,2);assert.equal(gate.stats().active,0);assert.equal(gate.stats().reservedBytes,0);
  }finally{gate.dispose();}
});

test('territorial selection and hover inherit dated fills but only direct targets own outlines',async()=>{
 const {createGlobePaintState}=await import('../../../src/rendering/globe-paint-state.js');
 const {createGlobeTemporalPresentation}=await import('../../../src/rendering/globe-temporal-presentation.js');
 const {normalizeObjectRef}=await import('../../../src/document/object-ref-identity.js');
 const {resolveMapInteractionStyle}=await import('../../../src/map/map-interaction-style.js');
 const refs=['early','union','late','foreign'].map(id=>normalizeObjectRef({domain:'territorial',type:'entity',id}));
 const timeline=createGlobeTemporalPresentation(),fills=new Map();
 const owner=createGlobePaintState({state:{layerPresentation:{},layerVisibility:{}},refs,hydroSlots:new Map(),
   readPalette:()=>({defaultLand:'#eee',ocean:'#fff'}),territorialColor:()=>null,territorialReferenceColor:()=>null,objectRefVisible:()=>true,
   highlightCandidates:()=>[],onPickingChanged(){}});
 let highlighted;
 const surface={setPalette(){},setBorderRoles(roles){highlighted=roles;},setCountryPaint(rows){for(const [slot,row] of rows)fills.set(slot,row.highlight);},
   setHydroPaint(){},setLayerVisibility(){}};
 const rows=refs.map(({id},i)=>({id,properties:{entityKind:'general',parentId:i===0||i===2?'union':null}}));
 timeline.advance(rows,'1985-12');
 const context={activeSlots:new Set([0,1,2,3]),activeSlotByKey:new Map(refs.map((ref,i)=>[ref.key,i])),
   features:new Map(rows.map(row=>[row.id,row])),descendantsOf:timeline.descendantsOf,bordersNeeded:()=>true};
 owner.setInteractionStyle(resolveMapInteractionStyle());
 function check(slot,hover,expected){
   owner.setSelection(hover?{hover:refs[slot]}:{selection:{primaryKey:refs[slot].key,items:[refs[slot]]}});
   owner.updatePaint(surface,context);
   assert.deepEqual([...highlighted.keys()],[slot]);
   assert.deepEqual([...context.activeSlots].filter(i=>fills.get(i)),expected);
   for(const i of expected)assert.deepEqual(fills.get(i),fills.get(slot));
 }
 for(const hover of [true,false]){
   check(1,hover,[0,1,2]);
   check(0,hover,[0]);
   check(2,hover,[2]);
 }
 check(1,false,[0,1,2]);
 const next=rows.slice();next[0]={id:'early',properties:{entityKind:'general',parentId:'foreign'}};
 const delta=timeline.advance(next,'1992-01');
 context.features.set('early',next[0]);
 if(delta.hierarchyChanged)owner.markCountryRoles();
 check(1,false,[1,2]);
 owner.setSelection({hover:refs[3],selection:{primaryKey:refs[1].key,items:[refs[1]]}});
 owner.updatePaint(surface,context);
 assert.deepEqual([...highlighted.keys()],[1],'hover outline looks like a continuation of the selected border');
 assert.ok(fills.get(3)?.alpha>0,'hover fill remains available on the neighboring country');
 check(3,true,[0,3]);
});

test('globe paint owner keeps accepted visibility snapshots and isolates hydro-only updates',async()=>{
 const {createGlobePaintState}=await import('../../../src/rendering/globe-paint-state.js');
 const state={layerPresentation:{},layerVisibility:{}},refs=[{id:'a',key:'territorial:a'}];
 const features=new Map([['a',{color:'#123456'}]]),activeSlots=new Set([0]),activeSlotByKey=new Map([['territorial:a',0]]);
 let visible=true;
 const calls=[];
 const palette={defaultLand:'#aaa',ocean:'#bbb'};
 const owner=createGlobePaintState({state,refs,hydroSlots:new Map(),readPalette:()=>palette,
  territorialColor:row=>row.color,territorialReferenceColor:()=>null,objectRefVisible:()=>visible,highlightCandidates:()=>[],
  onPickingChanged:()=>{}});
 const surface={setPalette(){},setBorderRoles(){},setCountryPaint:()=>calls.push('country'),setHydroPaint:()=>calls.push('hydro'),setLayerVisibility(){}};
 const context={activeSlots,activeSlotByKey,features,bordersNeeded:()=>true};
 owner.initializePalette();owner.updatePaint(surface,context);
 const accepted=owner.visibleSlots();
 calls.length=0;owner.markHydroStyle();owner.updatePaint(surface,context);
 assert.deepEqual(calls,['hydro']);assert.equal(owner.stats().countrySlots,1);
 visible=false;owner.markCountrySlot(0);owner.updatePaint(surface,context);
 assert.equal(accepted.has(0),true);assert.equal(owner.visibleSlots().has(0),false);
 assert.equal(owner.stats().countrySlots,2);
});

test('shared worker admission orders live priorities and detaches cancelled queued jobs', async () => {
  const {createWorkerAdmissionQueue} = await import('../../../src/runtime/worker-admission-queue.js');
  const pending = createWorkerAdmissionQueue(() => {});
  const order = [], abort = new AbortController();
  let priority = -10, detached = 0;
  const live = () => priority;
  live.subscribe = () => () => {detached++;};
  const jobs = [pending.enqueue({priority:10}, () => order.push('first')),
    pending.enqueue({priority:live}, () => order.push('promoted')),
    pending.enqueue({priority:100, signal:abort.signal}, () => assert.fail('cancelled work ran'))];
  const cancelled = assert.rejects(jobs[2], {name:'AbortError'});
  abort.abort();
  priority = 20;
  pending.sort();
  while (pending.rows.length) {
    const row = pending.take();
    row.resolve(row.task());
  }
  await Promise.all([jobs[0], jobs[1], cancelled]);
  assert.deepEqual(order, ['promoted', 'first']);
  assert.equal(detached, 1);
});

test('GPU footprint counts shared attributes once and disposal keeps borrowed textures alive', async () => {
  const {gpuResourceFootprint, disposeGlobeGpuResources} = await import('../../../src/rendering/globe-gpu-resources.js');
  const {renderFootprintBytes} = await import('../../../src/rendering/render-cache-budget.js');
  const positions = {array:new Float32Array(3)}, index = {array:new Uint16Array(3)};
  const disposed = [];
  const a = {attributes:{position:positions}, index, dispose:() => disposed.push('a')};
  const b = {attributes:{position:positions}, index:null, dispose:() => disposed.push('b')};
  const material = {dispose:() => disposed.push('material')};
  const texture = {image:{data:new Uint8Array(4)}, dispose:() => disposed.push('texture')};
  const borrowed = {dispose:() => assert.fail('borrowed texture disposed')};
  material.uniforms = {borrowed:{value:borrowed}};
  const meshes = [{geometry:a, material}, {geometry:b, material:[material]}];
  const row = gpuResourceFootprint([a,b], [texture,texture], [positions.array]);
  assert.equal(row.buffers.size, 3);
  assert.equal(row.extraBytes, 22);
  assert.equal(renderFootprintBytes(row), 44);
  disposeGlobeGpuResources({remove:() => {}}, meshes, {textures:[texture,texture]});
  assert.deepEqual(disposed, ['a','b','material','texture']);
});


test('label SDF recovery stops after bounded local failures and resets only for renewed preparation', async () => {
  const {createGlobeLabelSdfRecovery} = await import('../../../src/rendering/three-globe-labels.js');
  const recovery = createGlobeLabelSdfRecovery();
  const workerFailure = Error('worker failed'), localFailure = Error('local failed');
  assert.equal(recovery.fallback, false);
  assert.equal(recovery.fail(workerFailure), 'fallback');
  assert.equal(recovery.fallback, true);
  assert.equal(recovery.fail(localFailure), 'retry');
  recovery.succeed();
  assert.equal(recovery.localFailures, 0);
  assert.equal(recovery.fail(localFailure), 'retry');
  assert.equal(recovery.fail(localFailure), 'terminal');
  assert.equal(recovery.error, localFailure);
  assert.equal(recovery.fail(Error('unexpected later failure')), 'terminal');
  assert.equal(recovery.localFailures, 2);
  assert.equal(recovery.error, localFailure);
  recovery.reset();
  assert.equal(recovery.error, null);
  assert.equal(recovery.fallback, false);
  assert.equal(recovery.localFailures, 0);
});

test('optional label SDF waits for available memory and retries the same camera after release',async t=>{
  const THREE=await import('three');
  const {createThreeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const globals=['OffscreenCanvas','document'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>{for(const [key,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}});
  globalThis.document={baseURI:'https://example.test/'};
  globalThis.OffscreenCanvas=class {
    constructor(width,height){Object.assign(this,{width,height});}
    getContext(){return {measureText:()=>({width:50})};}
  };
  let wakes=0;
  const residency=createRenderResidencyBudget(10*1024**2),viewport={width:600,height:400};
  residency.set('visible',{protected:true,extraBytes:4*1024**2});
  const labels=createThreeGlobeLabels(THREE,{residency,scene:new THREE.Scene(),palette:{text:'black'},capacity:100,
    viewport:{value:new THREE.Vector2(600,400)},onReady:()=>wakes++,createSdfTasks:()=>({fontRasterState:()=>null,dispose(){}})});
  try{
    labels.setCandidateGroups([{key:'country',ref:{key:'country'},area:1,groupAreaKm2:10,groupWidthKm:300,coordinate:[0,0],lines:['Country']}], []);
    const camera=createGlobeCamera({center:[0,0],zoom:5},viewport);
    const update=()=>labels.update(camera,viewport.width,viewport.height);
    assert.equal(update(),false);
    assert.equal(residency.stats().workingBytes,0);
    assert.equal(residency.stats().overflowCount,0);
    await Promise.resolve();assert.equal(wakes,0);
    residency.remove('visible');await Promise.resolve();assert.equal(wakes,1);
    assert.equal(update(),false);
    assert.ok(residency.stats().workingByKind['label-sdf']>0);
    assert.equal(residency.stats().overflowCount,0);
  }finally{labels.dispose();}
});


test('settling keeps the drawn label through a delayed replacement glyph and GPU upload',async t=>{
  const THREE=await import('three');
  const {createThreeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
  const globals=['OffscreenCanvas','document'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>{for(const [key,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}});
  globalThis.document={baseURI:'https://example.test/'};
  globalThis.OffscreenCanvas=class {
    getContext(){return {measureText:()=>({width:50}),clearRect(){},fillText(){},beginPath(){},arc(){},moveTo(){},fill(){},
      getImageData:(_x,_y,w,h)=>({data:new Uint8Array(w*h*4)})};}
  };
  for(const place of [false,true]){
    let finishGlyphs,allowGpu=true,waitForGlyph;
    const scene=new THREE.Scene(),viewport={width:600,height:400};
    const labels=createThreeGlobeLabels(THREE,{scene,renderer:{initTexture:texture=>texture.onUpdate(),copyTextureToTexture(){}},
      palette:{text:'black'},capacity:32,viewport:{value:new THREE.Vector2(600,400)},
      gpuFrameBudget:{admitCreate:()=>true,admitUpload:()=>true},
      gpuPreparation:{prepare:()=>allowGpu},
      onReady:()=>waitForGlyph?.(),
      createSdfTasks:()=>({fontRasterState:()=>true,dispose(){},run:rows=>new Promise(resolve=>{
        finishGlyphs=()=>resolve(rows.map(({key,width,height})=>{
          const pixels=new Uint8Array(width*height);
          for(let y=0;y<height;y++)pixels.fill(255,y*width+width/2-5,y*width+width/2+5);
          return {key,width,height,pixels};
        }));
      })})});
    try{
      const row=(key,coordinate,area,isPlace=false)=>({key,ref:{key},area,groupAreaKm2:10,groupWidthKm:300,coordinate,place:isPlace,marker:isPlace?'capital':null,priority:1,lines:[key]});
      const lower=row('old',[0,0],.1,place),higher=row('new',[0,0],1);
      const set=rows=>labels.setCandidateGroups(rows.filter(row=>!row.place),rows.filter(row=>row.place));
      const draw=(camera,moving)=>{labels.update(camera,600,400,undefined,false,1,{moving});labels.flushUploads();};
      const camera=createGlobeCamera({center:[0,0],zoom:5},viewport);
      const finish=async()=>{
        await Promise.resolve();
        const done=new Promise(resolve=>{waitForGlyph=resolve;});
        finishGlyphs();
        await done;
      };
      set([lower]);draw(camera,false);await finish();draw(camera,false);
      assert.equal(labels.hitTest([300,200])?.key,'old');
      set([higher,lower]);draw(camera,true);
      assert.equal(labels.hitTest([300,200])?.key,'old');
      draw(camera,false);
      assert.equal(labels.hitTest([300,200])?.key,'old','unrasterized priority candidate cannot claim the drawn label');
      await finish();
      allowGpu=false;
      draw(camera,false);
      // A city and a territorial label occupy different GPU pages.
      const moved=place?createGlobeCamera({center:[2,0],zoom:5},viewport):camera;
      if(place){
        assert.equal(labels.hitTest([300,200])?.key,'old','a deferred new batch cannot claim the drawn label');
        draw(moved,true);
        assert.equal(labels.hitTest(moved.projectVisibleCoordinate([0,0]))?.key,'old');
        assert.equal(labels.hitTest([300,200]),null,'the previous screen position is no longer pickable');
      }
      allowGpu=true;draw(moved,false);
      assert.equal(labels.hitTest(moved.projectVisibleCoordinate([0,0]))?.key,'new');
      const [x,y]=moved.projectVisibleCoordinate([0,0]);
      assert.equal(labels.hitTest([x+13,y]),null,'blank space inside a printed name does not cover the map');
      assert.equal(scene.children.length,1);
    }finally{labels.dispose();}
  }
});

test('moving labels prefetch a sharper tier and reuse it across zoom while capital picking wins',async t=>{
  const THREE=await import('three');
  const {createThreeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
  const globals=['OffscreenCanvas','document'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]);
  t.after(()=>{for(const [key,descriptor] of globals){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}});
  globalThis.document={baseURI:'https://example.test/'};
  globalThis.OffscreenCanvas=class {
    getContext(){return {measureText:()=>({width:50}),clearRect(){},fillText(){},
      getImageData:(_x,_y,w,h)=>({data:new Uint8Array(w*h*4)})};}
  };
  const scene=new THREE.Scene(),viewport={width:600,height:400},jobs=[];
  let pending,ready;
  const labels=createThreeGlobeLabels(THREE,{scene,renderer:{initTexture:texture=>texture.onUpdate(),copyTextureToTexture(){},getPixelRatio:()=>1},
    palette:{text:'black'},capacity:32,viewport:{value:new THREE.Vector2(600,400)},onReady:()=>ready?.(),
    createSdfTasks:()=>({fontRasterState:()=>true,stats:()=>({}),dispose(){},run:rows=>new Promise(resolve=>{
      jobs.push(rows.map(row=>({key:row.key,tier:row.rasterScale})));
      pending=()=>resolve(rows.map(({key,width,height})=>({key,width,height,pixels:new Uint8Array(width*height).fill(255)})));
    })})});
  const city={key:'capital',ref:{key:'capital'},coordinate:[0,0],place:true,marker:'capital',priority:100,lines:['서울']};
  const country={key:'country',ref:{key:'country'},coordinate:[0,0],area:.00001,groupAreaKm2:405,groupWidthKm:300,lines:['대한민국']};
  const draw=(zoom,moving=false)=>{labels.update(createGlobeCamera({center:[0,0],zoom},viewport),600,400,undefined,false,16,{moving});labels.flushUploads();};
  const finish=async()=>{await Promise.resolve();const done=new Promise(resolve=>{ready=resolve;});assert.ok(pending);const complete=pending;pending=null;complete();await done;ready=null;};
  try{
    labels.setCandidateGroups([], [city]);
    draw(9.5,true);
    assert.equal(labels.hitTest([300,200]),null);
    await finish();
    draw(9.5,true);
    assert.equal(labels.hitTest([300,200])?.key,'capital','a cold city becomes pickable before the gesture ends');
    await Promise.resolve();
    assert.ok(jobs.at(-1).some(row=>row.tier===2),'moving camera should request detail before exceeding reference resolution');
    await finish();draw(10,true);assert.equal(labels.cacheStats().detailScale,2);
    const runs=labels.cacheStats().rasterizedRuns;
    draw(9.9,true);draw(10,true);
    assert.equal(labels.cacheStats().rasterizedRuns,runs);
    labels.setCandidateGroups([country],[city]);
    draw(9.5);await finish();draw(9.5);
    assert.equal(labels.hitTest([300,200])?.key,'capital');
    const visible=scene.children.filter(mesh=>mesh.visible);
    assert.equal(visible.length,2);
    assert.deepEqual(visible.map(mesh=>mesh.renderOrder).sort((a,b)=>a-b),[7,8]);
  }finally{labels.dispose();}
});

test('optional globe plans retry on recovered headroom without spinning or blocking required coverage', async () => {
  const {createGlobePlanFailures} = await import('../../../src/rendering/globe-view-mesh-assets.js');
  const {createRenderResidencyBudget, createRenderLoadGate} = await import('../../../src/rendering/render-cache-budget.js');
  const residency = createRenderResidencyBudget(20);
  residency.set('visible', {protected:true, extraBytes:5});
  const gate = createRenderLoadGate({concurrency:1, byteBudget:20, residency});
  let wakes = 0;
  const failures = createGlobePlanFailures({residency, onRetry:() => {wakes++;}});
  async function failUnderPressure() {
    const release = residency.reserve(12);
    const cause = await gate.run({priority:5, bytes:8}, () => assert.fail('over-budget work admitted')).catch(error => error);
    assert.equal(cause.memoryPressure, true);
    assert.equal(cause.requestedBytes, 8);
    assert.equal(failures.fail('margin', false, cause), 'temporary');
    assert.equal(failures.allow('margin', false), false);
    return release;
  }
  assert.equal(failures.allow('margin', false), true);
  (await failUnderPressure())();
  await Promise.resolve();
  assert.equal(wakes, 1);
  assert.equal(failures.allow('margin', false), true);
  (await failUnderPressure())();
  await Promise.resolve();
  assert.equal(wakes, 1, 'same headroom must not cause an endless retry loop');
  assert.equal(failures.allow('margin', false), false);
  residency.set('visible', {protected:true, extraBytes:3});
  await Promise.resolve();
  assert.equal(wakes, 2);
  assert.equal(failures.allow('margin', false), true);
  assert.equal(failures.fail('margin', false, Error('corrupt packet')), 'permanent');
  residency.remove('visible');
  await Promise.resolve();
  assert.equal(wakes, 2);
  assert.equal(failures.allow('margin', false), false);
  assert.equal(failures.allow('margin', true), true);
  const oversize = await gate.run({priority:5, bytes:21}, () => assert.fail('oversized optional work admitted')).catch(error => error);
  assert.equal(failures.fail('margin', false, oversize), 'over-budget');
  assert.equal(failures.allow('margin', false), false);
  assert.equal(failures.allow('different-margin', false), true);
  failures.clear(); gate.dispose(); residency.dispose();
});

test('released protection permits a retry before standby cache is physically evicted',async()=>{
 const {createGlobePlanFailures}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(100);let wakes=0;
 const failures=createGlobePlanFailures({residency:ledger,onRetry:()=>wakes++}),cause={memoryPressure:true,requestedBytes:20};
 const evict=()=>{};
 ledger.set('visible',{protected:true,extraBytes:60});
 ledger.set('previous',{protected:true,extraBytes:30,evict});
 assert.equal(failures.fail('margin',false,cause),'temporary');
 assert.equal(failures.allow('margin',false),false);
 ledger.set('previous',{protected:false,extraBytes:30,evict});
 await Promise.resolve();
 assert.equal(ledger.pressure().totalBytes,90);
 assert.equal(wakes,1);assert.equal(failures.allow('margin',false),true);
 const release=ledger.reserve(20,{optional:true});
 assert.ok(release);assert.equal(ledger.pressure().protectedBytes,60);
 assert.equal(ledger.stats().evicted,1);
 release();failures.clear();ledger.dispose();
});

test('visible margin loads wait for active reservations before being declined', async () => {
  const {createRenderResidencyBudget, createRenderLoadGate} = await import('../../../src/rendering/render-cache-budget.js');
  const residency = createRenderResidencyBudget(10);
  const gate = createRenderLoadGate({concurrency:2, byteBudget:20, residency});
  const hold = Promise.withResolvers(), order = [];
  const first = gate.run({priority:20, bytes:8}, async () => {order.push('required'); await hold.promise;});
  const second = gate.run({priority:5, bytes:5}, () => {order.push('margin');});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(gate.stats().queued, 1);
  assert.equal(gate.stats().pressureSkips, 0);
  hold.resolve(); await Promise.all([first, second]);
  assert.deepEqual(order, ['required', 'margin']);
  gate.dispose(); residency.dispose();
});


test('GPU residency measures only dirty resources and keeps incremental totals and protection', async () => {
  const {createGlobeGpuResidency} = await import('../../../src/rendering/globe-gpu-resources.js');
  const {createRenderResidencyBudget} = await import('../../../src/rendering/render-cache-budget.js');
  const residency = createRenderResidencyBudget(100,{groups:{mesh:{byteBudget:24,entryLimit:2}}});
  const ledger = createGlobeGpuResidency(residency), first = {}, second = {};
  const shared = new ArrayBuffer(8);
  let firstReads = 0, secondReads = 0, extra = 4, evictions = 0;
  ledger.track(first, () => {firstReads++; return {buffers:new Set([shared]),extraBytes:extra};}, {group:'mesh'});
  ledger.track(second, () => {secondReads++; return {buffers:new Set([shared]),extraBytes:4};},
    {group:'mesh',evict:() => {evictions++;ledger.remove(second);}});
  assert.equal(ledger.flush(),true);
  assert.equal(ledger.groupBytes('mesh'),24);
  assert.equal(residency.trim().residentBytes,16);
  assert.equal(ledger.flush(),false);
  ledger.protect(second,false); ledger.flush();
  assert.deepEqual([firstReads,secondReads],[1,1]);
  extra = 8; ledger.mark(first); ledger.flush();
  assert.deepEqual([firstReads,secondReads],[2,1]);
  assert.equal(ledger.groupBytes('mesh'),28);
  residency.trim();
  assert.equal(evictions,1);
  assert.equal(ledger.groupBytes('mesh'),16);
  assert.equal(residency.stats().residentBytes,16);
  ledger.remove(first);
  assert.equal(ledger.stats().bytes,0);
  assert.equal(residency.stats().residentBytes,0);
  residency.dispose();
});


test('GPU mesh standby recency refreshes on reuse and again when a scene is released', async () => {
  const {createGlobeGpuResidency} = await import('../../../src/rendering/globe-gpu-resources.js');
  const {createRenderResidencyBudget} = await import('../../../src/rendering/render-cache-budget.js');
  let clock = 0;
  const residency = createRenderResidencyBudget(8);
  const ledger = createGlobeGpuResidency(residency,{now:() => clock});
  const evicted = [], a = {lastUsed:0}, b = {lastUsed:0};
  const make = (resource,name) => {
    ledger.track(resource,()=>({buffers:new Set([new ArrayBuffer(8)])}));
    ledger.configure(resource,{group:'mesh',evict:()=>{evicted.push(name);ledger.remove(resource);}});
  };
  make(a,'a'); make(b,'b'); ledger.flush();
  clock=10; ledger.protect(a,false);
  clock=20; ledger.protect(b,false); ledger.flush();
  assert.equal(a.lastUsed,10); assert.equal(b.lastUsed,20);
  clock=30; ledger.protect(a,true); ledger.flush();
  clock=40; ledger.protect(a,false); ledger.flush();
  assert.equal(a.lastUsed,40);
  residency.trim();
  assert.deepEqual(evicted,['b']);
  assert.equal(ledger.stats().entries,1);
  assert.equal(residency.stats().residentBytes,8);
  ledger.remove(a); residency.dispose();
});


test('small spatial packet decodes coalesce into bounded Worker batches by priority',async()=>{
 const {createGlobeDecodeBatcher}=await import('../../../src/rendering/globe-packet-tasks.js');
 const queued=[],calls=[];
 const batcher=createGlobeDecodeBatcher(async(rows,{priority})=>{
  calls.push({ids:rows.map(row=>row.id),priority});
  return rows.map(row=>({ok:true,value:row.id}));
 },{schedule:fn=>queued.push(fn),maxItemBytes:32,maxBytes:64,maxDecodedBytes:64,maxItems:4});
 const packet=id=>({id,kind:'mesh',bytes:new Uint8Array(8),spec:{decodedBytes:8}});
 const a=batcher.enqueue(packet('a'),{priority:10}),b=batcher.enqueue(packet('b'),{priority:10}),c=batcher.enqueue(packet('c'),{priority:5});
 assert.equal(queued.length,1);queued.shift()();
 assert.deepEqual(await Promise.all([a,b,c]),['a','b','c']);
 assert.deepEqual(calls,[{ids:['a','b'],priority:10},{ids:['c'],priority:5}]);
 assert.equal(batcher.stats().batches,1);assert.equal(batcher.stats().packets,2);
 const pages=['p1','p2'].map(id=>batcher.enqueue({...packet(id),kind:'spatial-catalog-page'}));
 const mesh=batcher.enqueue(packet('mesh'));
 queued.shift()();
 assert.deepEqual(await Promise.all([...pages,mesh]),['p1','p2','mesh']);
 assert.deepEqual(calls.slice(-2).map(c=>c.ids),[['p1','p2'],['mesh']]);
 batcher.dispose();
});

test('one cancelled small packet does not cancel other members of its Worker batch',async()=>{
 const {createGlobeDecodeBatcher}=await import('../../../src/rendering/globe-packet-tasks.js');
 const queued=[],started=Promise.withResolvers(),finish=Promise.withResolvers();let workerSignal;
 const batcher=createGlobeDecodeBatcher(async(rows,{signal})=>{
  workerSignal=signal;started.resolve();return finish.promise;
 },{schedule:fn=>queued.push(fn),maxItemBytes:32,maxBytes:64,maxDecodedBytes:64});
 const abort=new AbortController(),packet=id=>({id,kind:'stroke',bytes:new Uint8Array(8),spec:{decodedBytes:8}});
 const first=batcher.enqueue(packet('first'),{signal:abort.signal}),second=batcher.enqueue(packet('second'));
 queued.shift()();await started.promise;abort.abort();
 await assert.rejects(first,{name:'AbortError'});assert.equal(workerSignal.aborted,false);
 finish.resolve([{ok:true,value:'ignored'},{ok:true,value:'second'}]);
 assert.equal(await second,'second');batcher.dispose();
});

test('Worker spatial preparation attaches primitive indexes before mesh and stroke packets are published',async()=>{
 const {prepareGlobeSpatialPacket}=await import('../../../src/rendering/globe-spatial-partition.js');
 const mesh=prepareGlobeSpatialPacket({positions:Float32Array.of(0,0,0,1,0,0,0,1,0),
  residuals:new Float32Array(9),indices:Uint32Array.of(0,1,2),slots:new Uint16Array(0)});
 assert.equal(mesh.spatial.count,1);assert.equal(mesh.spatial.nodes.length,3);
 assert.deepEqual([...mesh.spatialBounds],[0,0,0,1,1,0]);
 const stroke=prepareGlobeSpatialPacket({count:1,points:Float32Array.of(0,0,0,0,0,0,1,0,0,0,0,0),
  endpointIndices:Uint32Array.of(0,1),ownerGroups:new Uint16Array(0)});
 assert.equal(stroke.spatialParts.length,1);assert.equal(stroke.spatialParts[0].index.count,1);
 assert.ok(stroke.spatialParts[0].index.nodes instanceof Uint32Array);
});


test('network admission hands off its concurrency slot while retaining the full memory reservation through Worker decode',async()=>{
 const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
 const gate=createRenderLoadGate({concurrency:1,byteBudget:16});
 const decode=Promise.withResolvers();let workerStarted=false;
 const first=gate.run({bytes:6},async({handoff})=>{
  handoff();workerStarted=true;await decode.promise;return 'decoded';
 });
 await new Promise(setImmediate);
 assert.equal(workerStarted,true);
 assert.equal(gate.stats().active,0);
 assert.equal(gate.stats().reservedBytes,6);
 assert.equal(gate.stats().handoffs,1);
 const next=gate.run({bytes:6},()=> 'downloaded');
 assert.equal(await next,'downloaded');
 assert.equal(gate.stats().reservedBytes,6);
 const blocked=gate.run({bytes:12},()=> 'must wait for the Worker reservation');
 await Promise.resolve();
 assert.equal(gate.stats().queued,1);
 decode.resolve();
 assert.equal(await first,'decoded');
 assert.equal(await blocked,'must wait for the Worker reservation');
 assert.equal(gate.stats().reservedBytes,0);
 gate.dispose();
});


test('mesh batches retain source order and respect style, cell and size boundaries',async()=>{
 const {groupGlobeGpuMeshes,combineGlobeDrawMeshes}=await import('../../../src/rendering/globe-gpu-batches.js');
 const row=(key,cell,triangles,vertices,style='country')=>({key,cell,style,mesh:{packet:{
  positions:{length:vertices*3},residuals:{length:vertices*3},indices:{length:triangles*3},slots:{length:vertices},
 }}});
 const rows=[
  row('a','cell-a',20_000,50_000),row('b','cell-a',20_000,50_000),row('c','cell-a',20_000,50_000),
  row('d','cell-a',10_000,20_000),row('e','cell-b',1_000,3_000),row('f','cell-b',1_000,3_000,'lake'),
 ];
 const groups=groupGlobeGpuMeshes(rows,row=>row.style);
 assert.deepEqual(groups.map(group=>group.rows.map(row=>row.key)),[
  ['a','b','c'],['d'],['e'],['f'],
 ]);
 const first=combineGlobeDrawMeshes([
  {mesh:{packet:{positions:Float32Array.of(1,2,3),residuals:Float32Array.of(4,5,6),indices:Uint32Array.of(0,0,0),slots:Uint16Array.of(2),spatial:{count:1}}}},
  {mesh:{packet:{positions:Float32Array.of(7,8,9),residuals:Float32Array.of(10,11,12),indices:Uint32Array.of(0,0,0),slots:Uint16Array.of(3),spatial:{count:1}}}},
 ]);
 assert.deepEqual([...first.indices],[0,0,0,1,1,1]);
 assert.deepEqual([...first.slots],[2,3]);
 assert.equal(first.drawParts.length,2);
});


test('geometry memory measurement does not impose independent primitive caps',async()=>{
 const {measureGlobePlanMemory}=await import('../../../src/rendering/globe-memory-plan.js');
 const cost={triangles:654346,segments:228295,drawCalls:175,chunks:140,bytes:800};
 assert.equal(measureGlobePlanMemory(cost,{bytes:1000},900),false);
 assert.equal(measureGlobePlanMemory(cost,{bytes:600},900),true);
 assert.equal(measureGlobePlanMemory(cost,{bytes:850},900),true);
 assert.throws(()=>measureGlobePlanMemory({...cost,bytes:NaN},{bytes:1000}),{code:'PL-THREE-PLAN-COST'});
});

test('historical border batches retain identity when a neighboring catalog page arrives',async()=>{
 const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const make=(id,catalogPage)=>({catalogPage,chunks:[0,1,2].map(lod=>({
  lod,bounds:[-.9,-.9,-.9,.9,.9,.9],first:0,end:1,slots:[id],
  spec:{sha256:'border-'+id+'-'+lod,decodedBytes:64,compressedBytes:32}
 }))});
 const historicalBorders=[make(0,'a'),make(1,'b'),make(2,'a')];
 const partial=[historicalBorders[0],,historicalBorders[2]];
 const assets=createGlobeTerritorialAssets({lodVersion:1},{baseSlots:[],
  cacheBudget:{borderBatchBytes:1024,historicalCpuBytes:1024},loadMesh:async()=>{},loadStroke:async()=>{}});
 const view={borders:[0,1,2]},select=rows=>assets.createSelection([],{lodVersion:1,historicalCountries:[],historicalBorders:rows});
 const before=assets.planHistoryBorders(view,()=>true,0,select(partial));
 const after=assets.planHistoryBorders(view,()=>true,0,select(historicalBorders));
 assert.equal(before.length,2);assert.ok(before.every(row=>after.some(other=>other.key===row.key)));
 assets.dispose();
});

test('active geometry counts whole packet ranges and merged sources before I/O',async()=>{
 const {estimateGlobePlanCost,estimateGlobeTransitionBytes,estimateGlobeChunkCost}=await import('../../../src/rendering/globe-memory-plan.js');
 const row=(key,role,count)=>({key,role,first:100,end:100+count,spec:{decodedBytes:count*40}});
 const land=row('land','country',12),water=row('water','water',10),borderA=row('a','border',20),borderB=row('b','border',21);
 const batch={role:'border',key:'batch',sources:[borderA,borderB],spec:{decodedBytes:41*40}};
 const cost=estimateGlobePlanCost([land,water,batch]);
 assert.equal(cost.triangles,22);assert.equal(cost.segments,41);assert.equal(cost.chunks,3);
 assert.equal(estimateGlobeTransitionBytes([land],[land,water]),estimateGlobeChunkCost(land).bytes+estimateGlobeChunkCost(water).bytes);
 assert.equal(estimateGlobeTransitionBytes([land],[{...land,role:'lake'}]),2*estimateGlobeChunkCost(land).bytes);
});


test('protected residency counts shared backing buffers only once and moves them out of active accounting',async()=>{
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(128),shared=new ArrayBuffer(16),a={},b={};
 ledger.set(a,{buffers:new Set([shared]),extraBytes:8,protected:true});
 ledger.set(b,{buffers:new Set([shared]),extraBytes:4,protected:true});
 assert.equal(ledger.stats().protectedBytes,28);
 assert.equal(ledger.stats().protectedCpuBytes,16);
 ledger.set(a,{buffers:new Set([shared]),extraBytes:8,protected:false});
 assert.equal(ledger.stats().protectedBytes,20);
 ledger.remove(b);
 assert.equal(ledger.stats().protectedBytes,0);
 assert.equal(ledger.stats().residentBytes,24);
 assert.equal(ledger.stats().unprotectedBytes,24);
 ledger.dispose();
});

test('required geometry reservations cannot consume unbounded protected-memory overflow',async()=>{
 const {createRenderResidencyBudget,createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(100);
 ledger.set('published',{protected:true,extraBytes:90});
 const gate=createRenderLoadGate({concurrency:1,byteBudget:50,residency:ledger,overflowAllowance:20});
 await assert.rejects(gate.run({bytes:31,priority:20},()=>assert.fail('over-limit load ran')),error=>
   error.memoryPressure===true&&error.name==='RangeError'&&error.code==='PL-THREE-MEMORY-PRESSURE');
 assert.equal(await gate.run({bytes:20,priority:20},()=>42),42);
 assert.equal(ledger.stats().workingBytes,0);
 assert.equal(ledger.stats().overflowCount,1);
 gate.dispose();ledger.dispose();
});


test('per-frame GPU creation and upload budgets reset without allowing cumulative overflow',async()=>{
 const {createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
 const budget=createGlobeGpuFrameBudget({limits:{createBytes:100,createOperations:2,maxSingleCreateBytes:160,
  uploadBytes:80,uploadOperations:2,maxSingleUploadBytes:120}});
 assert.equal(budget.beginFrame(1),true);
 assert.equal(budget.admitCreate(40),true);
 assert.equal(budget.admitCreate(40),true);
 assert.equal(budget.admitCreate(1),false);
 assert.equal(budget.admitUpload(50),true);
 assert.equal(budget.admitUpload(31),false);
 assert.equal(budget.admitUpload(20),true);
 assert.equal(budget.admitUpload(20),false);
 const first=budget.stats();
 assert.equal(first.createBytes,80);
 assert.equal(first.uploadBytes,70);
 assert.deepEqual(first.deferred,{create:1,upload:2});
 assert.equal(budget.beginFrame(1),false);
 assert.equal(budget.beginFrame(2),true);
 assert.equal(budget.admitUpload(120),true,'a bounded oversize resource may run alone');
 assert.equal(budget.admitUpload(1),false,'oversize admission excludes all other uploads that frame');
 assert.equal(budget.stats().uploadBytes,120);
 assert.equal(budget.beginFrame(3),true);
 assert.equal(budget.admitUpload(80),true);
 assert.equal(budget.admitUpload(1),false,'new uploads cannot exceed the frame cap');
});

test('indivisible required GPU work runs alone instead of being rejected by a frame estimate',async()=>{
 const {createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
 const budget=createGlobeGpuFrameBudget({limits:{createBytes:100,createOperations:2,maxSingleCreateBytes:160,
  uploadBytes:80,uploadOperations:2,maxSingleUploadBytes:120}});
 budget.beginFrame(1);
 assert.equal(budget.admitCreate(161),false);assert.equal(budget.admitUpload(121),false);
 assert.equal(budget.admitCreate(161,1,{required:true}),true);
 assert.equal(budget.admitUpload(121,1,{required:true}),true);
 assert.equal(budget.admitCreate(1,1,{required:true}),false);
 assert.equal(budget.admitUpload(1,1,{required:true}),false);
 budget.beginFrame(2);
 assert.equal(budget.admitCreate(1),true);assert.equal(budget.admitUpload(1),true);
 assert.equal(budget.admitCreate(161,1,{required:true}),false);
 assert.equal(budget.admitUpload(121,1,{required:true}),false);
 budget.beginFrame(3);
 assert.equal(budget.admitCreate(161,1,{required:true}),true);
 assert.equal(budget.admitUpload(121,1,{required:true}),true);
});

test('GPU frame budget scales with shared render memory and never mutates its limits',async()=>{
 const {globeGpuFrameLimits,createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
 const low=globeGpuFrameLimits(96*1024*1024),high=globeGpuFrameLimits(320*1024*1024);
 assert.ok(low.uploadBytes<high.uploadBytes);
 assert.ok(low.createBytes<high.createBytes);
 const budget=createGlobeGpuFrameBudget({totalRenderBytes:96*1024*1024});
 const stats=budget.stats();
 assert.equal(stats.limits.uploadBytes,low.uploadBytes);
 assert.equal(Object.isFrozen(stats.limits),false);
 budget.beginFrame(1,{startup:true});
 assert.equal(budget.stats().limits.uploadBytes,low.uploadBytes);
 let now=0;
 const mobile=createGlobeGpuFrameBudget({totalRenderBytes:200*1024*1024,now:()=>now});
 mobile.beginFrame(1,{startup:true,startedAt:0});
 assert.ok(mobile.stats().limits.uploadBytes>mobile.stats().baseLimits.uploadBytes);
 mobile.beginFrame(2,{startup:true,moving:true});
 assert.equal(mobile.stats().limits.uploadBytes,mobile.stats().baseLimits.uploadBytes);
 const desktop=createGlobeGpuFrameBudget({now:()=>now});
 desktop.beginFrame(1,{startup:true,startedAt:0});
 assert.ok(desktop.stats().limits.uploadBytes>high.uploadBytes);
 assert.equal(desktop.admitUpload(1024,1,{required:true}),true);
 now=16;
 assert.equal(desktop.admitUpload(1024,1,{required:true}),false);
 desktop.beginFrame(2,{moving:true});
 assert.equal(desktop.stats().limits.uploadBytes,high.uploadBytes);
 desktop.noteFrame({frameId:2,moving:true,painted:true,durationMs:40});
 const page=2048*2048;
 desktop.beginFrame(3,{moving:true,startedAt:now});
 assert.equal(desktop.admitUpload(page),false);
 assert.equal(desktop.admitUpload(high.maxSingleUploadBytes+1,1,{visiblePage:true}),false);
 assert.equal(desktop.admitUpload(page,1,{visiblePage:true}),true);
 assert.equal(desktop.admitUpload(page,1,{visiblePage:true}),false);
 desktop.beginFrame(4,{moving:true,startedAt:now});
 now+=16;
 assert.equal(desktop.admitUpload(page,1,{visiblePage:true}),false);
});


test('viewport admission changes only its guard margin when memory is constrained',async()=>{
 const {createGlobeViewPlanner}=await import('../../../src/rendering/globe-view-planner.js');
 const {selectGlobeLod}=await import('../../../src/rendering/globe-lod.js');
 const MiB=1024*1024,viewport={width:800,height:600,dpr:1},view={zoom:5};
 const camera={frame:{eye:[2,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],focal:500,center:[400,300]}};
 const catalog={pages:[],counts:{}},spec={lodVersion:1,countrySlots:[{}],territorialCatalog:catalog,
  physical:{identity:'world',catalog}};
 const selection={key:'pages',context:spec.physical,bytes:0,historical:[],territorial:[],physical:[],
  territorialSource:{},physicalSource:{spec:spec.physical,meshes:{rows:[]}}};
 const visited=[],row=(role,lod)=>({key:role+lod,role,kind:'mesh',lod,
  first:0,end:12,slots:[0],spec:{sha256:role+lod,decodedBytes:512}});
 let historyCatalogBytes=0,paddingReads=0;
 const planner=createGlobeViewPlanner({spec,state:{layerVisibility:{}},
  territorialAssets:{plan:(cull,accept,lod)=>{visited.push(lod);return [row('country',lod)].filter(accept);}},
  physicalAssets:{plan:(source,{lod})=>{visited.push(lod);return {lod,key:'physical'+lod,rows:[row('water',lod),row('lake',lod)]};}},
  cacheBudget:{totalRenderBytes:32*MiB,pendingBytes:2*MiB},
  paint:{currentPalette:()=>{paddingReads++;return {strokes:{country:{width:1}}};},roleStyles:()=>[]},
  readView:()=>({camera,viewport,view}),readHistory:()=>null,bordersNeeded:()=>true,
  readAdmissionState:()=>({historyCatalogBytes,hydroMetadataBytes:0,publishedPlanRevision:0,
   publishedBase:null,publishedPhysical:null,recovering:false,preparing:false})});
 const prepared={key:'base',slots:[0],view:null};
 const verify=(expected,underPressure)=>{
  const plan=planner.admitView(prepared,'world',null,selection);
  assert.equal(plan.lod,expected);assert.equal(plan.memoryOverBudget,underPressure);
  assert.deepEqual(plan.base.map(row=>row.role),['country']);
  assert.deepEqual(plan.physical.rows.map(row=>row.role),['water','lake']);
  assert.ok(visited.length&&visited.every(lod=>lod===expected));
  return plan;
 };
 const lod=selectGlobeLod({zoom:view.zoom});
 const full=verify(lod,false);
 assert.ok(full.guardPadding>0);
 paddingReads=0;
 assert.equal(planner.admitView(prepared,'world',null,selection),full);
 assert.equal(paddingReads,1,'a second GPU slice must not scan the catalog margins again');
 const exact=planner.admitView(prepared,'world',null,selection,{requiredOnly:true});
 assert.equal(exact.lod,lod);assert.equal(exact.guardPadding,0);
 assert.equal(exact.base,exact.margin.base);assert.equal(exact.physical,exact.guard.physical);
 assert.deepEqual(exact.base.map(row=>row.role),['country']);
 assert.deepEqual(exact.physical.rows.map(row=>row.role),['water','lake']);
 assert.ok(planner.admitView(prepared,'world',null,selection).guardPadding>0);
 historyCatalogBytes=32*MiB;visited.length=0;planner.clear();
 const limited=verify(lod,true);assert.equal(limited.guardPadding,0);assert.equal(limited.margin.base,limited.base);
 view.zoom=9;visited.length=0;planner.clear();
 verify(selectGlobeLod({zoom:view.zoom}),true);
});

test('invalid plan estimates cannot enter memory pressure recovery',async()=>{
 const {measureGlobePlanMemory,isGlobeMemoryPressure}=await import('../../../src/rendering/globe-memory-plan.js');
 for(const bytes of [NaN,-1,Infinity]){
   assert.throws(()=>measureGlobePlanMemory({bytes},{bytes:100}),error=>error.code==='PL-THREE-PLAN-COST'&&!isGlobeMemoryPressure(error));
 }
 assert.equal(isGlobeMemoryPressure({memoryPressure:true}),true);
 assert.equal(isGlobeMemoryPressure({code:'PL-THREE-GPU-FRAME-BUDGET'}),false);
});

test('memory recovery retries the same requested frame only after cooldown and genuine headroom or changed view',async()=>{
  const {createGlobePressureRecovery}=await import('../../../src/rendering/globe-memory-plan.js');
  const MiB=1024*1024;let now=0;
  const recovery=createGlobePressureRecovery({now:()=>now,cooldownMs:1000});
  const pressure=(resident,working=0)=>({protectedBytes:resident*MiB,workingBytes:working*MiB,byteBudget:100*MiB});
  const failure={code:'PL-THREE-MEMORY-PRESSURE',memoryPressure:true};
  assert.equal(recovery.enter({code:'PL-THREE-IDENTITY'}),false);
  assert.equal(recovery.enter(failure),true);assert.equal(recovery.enter(failure),false);
  assert.equal(recovery.nextDelay('view-a',pressure(50,35)),null);
  assert.equal(recovery.nextDelay('view-a',pressure(60)),1000);
  assert.equal(recovery.restore('view-a',pressure(60)),false);
  now=1000;
  assert.equal(recovery.restore('view-a',pressure(60)),true);
  assert.equal(recovery.active(),false);
  assert.equal(recovery.enter(failure),true);
  now=2000;
  assert.equal(recovery.nextDelay('view-a',pressure(59)),null,'unchanged failed view cannot loop');
  assert.equal(recovery.nextDelay('view-a',pressure(49)),0);
  assert.equal(recovery.restore('view-b',pressure(59)),true,'changed viewport may refine');
  assert.equal(recovery.stats().attempts,2);
  recovery.reset();assert.equal(recovery.stats().attempts,0);
});

test('unchanged protected cache metadata does not re-account backing buffers',async()=>{
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const ledger=createRenderResidencyBudget(1024),buffers=new Set([new ArrayBuffer(16)]),evict=()=>{};
  ledger.set('packet',{buffers,extraBytes:4,protected:true,lastUsed:1,evict});
  const before=ledger.stats();
  ledger.set('packet',{buffers,extraBytes:4,protected:true,lastUsed:2,evict});
  assert.equal(ledger.stats().updates,before.updates);
  assert.equal(ledger.stats().totalBytes,20);
  ledger.set('packet',{buffers,extraBytes:4,protected:false,lastUsed:3,evict});
  assert.equal(ledger.stats().protectedBytes,0);
  const release=ledger.reserve(32);
  assert.equal(ledger.stats().workingBytes,32);
  release();assert.equal(ledger.stats().workingBytes,0);
  ledger.dispose();
});


test('immutable GPU identity survives ordinal changes but rejects changed historical content and style',async()=>{
  const {globeGpuContentKey,groupGlobeGpuMeshes}=await import('../../../src/rendering/globe-gpu-batches.js');
  const {globeChunkSetContains}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const {batchGlobeStrokeDescriptors}=await import('../../../src/rendering/globe-stroke-batches.js');
  const row=(key,sha256,role='country',minZoom=-2)=>({key,role,kind:role==='country'?'mesh':'stroke',lod:2,minZoom,
    cell:'0:0:0',bounds:[0,0,0,1,1,1],spec:{sha256,decodedBytes:128,compressedBytes:64},
    mesh:{packet:{indices:Uint32Array.of(0,1,2),positions:new Float32Array(9)}}});
  const a=row('old-ordinal','same'),b=row('new-ordinal','same');
  const historic={...a,historySlot:0},otherSlot={...a,historySlot:1};
  assert.notEqual(globeGpuContentKey([historic]),globeGpuContentKey([otherSlot]));
  assert.equal(globeChunkSetContains([historic],[otherSlot]),false);
  assert.equal(globeGpuContentKey([a]),globeGpuContentKey([b]));
  assert.equal(globeGpuContentKey([a]),globeGpuContentKey([{...b,lod:0}]));
  assert.equal(groupGlobeGpuMeshes([a],()=> 'country')[0].gpuKey,groupGlobeGpuMeshes([b],()=> 'country')[0].gpuKey);
  const detail=row('lake:2:id','old-hash','lake',5),changed=row(detail.key,'new-hash','lake',5);
  assert.equal(globeChunkSetContains([detail],[changed]),false);
  assert.notEqual(globeGpuContentKey([detail]),globeGpuContentKey([changed]));
  assert.notEqual(globeGpuContentKey([detail]),globeGpuContentKey([{...detail,minZoom:6}]));
  const batch=rows=>batchGlobeStrokeDescriptors(rows,{prefix:'border',byteBudget:4096})[0];
  const old=batch([row('r0','p','border'),row('r1','q','border')]);
  const next=batch([row('r6','p','border'),row('r7','q','border')]);
  assert.notEqual(old.key,next.key);assert.equal(old.spec.sha256,next.spec.sha256);
});

test('dated prefetch hands the prepared geometry pair directly to temporal apply',async()=>{
  const {createGlobeSceneGeometry}=await import('../../../src/rendering/globe-scene-geometry.js');
  const state={timelineCursor:'1923-11'},baseTerritories={key:'base',slots:[0],view:null},requestsMap=new Map();
  const ref={id:'country-shape',version:1,contentSha256:'verified'},slot={id:'entity',geometry:ref};
  const feature={id:'entity',geometryRef:{...ref},properties:{entityKind:'general'}};
  let required={key:'viewport',context:{identity:'water'},historical:[],territorial:[1],physical:[2]};
  const base=[{key:'country',spec:{sha256:'same'}}],physicalPlan={key:'water',spec:{identity:'water'},rows:[]};
  const admission={base,physical:physicalPlan,context:'base|2|1|1'};
  let territoryReads=0,physicalReads=0,lookups=0,selections=0;
  const noop=()=>{},paint={markCountrySlot:noop,markCountryRoles:noop,markHydroInputs:noop,markCountryBase:noop,pendingCountrySlots:()=>0,markHydroRoles:noop};
  const labelContent={invalidate:noop,markCountrySlot:noop,pendingCountrySlots:()=>0};
  const requests={startRequest(name){const controller=new AbortController();requestsMap.set(name,controller);return controller;},
    requestCurrent:(name,c)=>requestsMap.get(name)===c&&!c.signal.aborted,finishRequest:(name,c)=>{if(requestsMap.get(name)===c)requestsMap.delete(name);},
    cancelRequest:noop,get:name=>requestsMap.get(name)};
  const geometry=createGlobeSceneGeometry({state,history:{baseTerritories,slots:[slot],refs:[{key:'entity'}],
    previewTerritories:async month=>{assert.equal(month,state.timelineCursor);lookups++;return baseTerritories;},
    requireTerritorial:async(_month,refs)=>{
      lookups++;
      if(refs.get('entity').contentSha256!==ref.contentSha256)throw Error('Mismatched geometry');
      return baseTerritories;
    },requirePhysical:async()=> 'water'},
    physicalResources:{physicalSourceIdentityAtMonth:()=> 'water',physicalSourceIdentity:'water'},
    territorialAssets:{retain:noop,prepare:async plan=>{territoryReads++;return plan;}},
    physicalAssets:{retain:noop,covers:(a,b)=>a===b,prepare:async plan=>{physicalReads++;return {plan,spec:plan.spec};}},
    planner:{admitView:()=>admission,catalogRequest:()=>required},
    catalog:{prepare:async()=>{selections++;return required;},activate:noop},requests,viewFailures:{clear:noop},paint,labelContent,
    initialize:async()=>true,readGeneration:()=>1,isDisposed:()=>false,readFrame:()=>({ready:false,acceptedTerritories:baseTerritories}),
    cancelNeighborPrefetch:noop,recoverGeometryPressure:()=>false,failMapPreparation:noop,reportOptionalError:noop,invalidate:noop,
    onPickingChanged:noop,onRetentionChanged:noop});
  const prefetch=()=>geometry.prepareDatedTerritories(state.timelineCursor);
  assert.equal(await prefetch(),true);
  assert.equal(await geometry.setTerritorialFeatures([feature]),true);
  assert.equal(lookups,1);assert.equal(selections,1);
  assert.equal(territoryReads,1);assert.equal(physicalReads,1);assert.equal(geometry.temporalStats().preparedPairReuses,1);
  assert.equal(geometry.basePrepared.parts,base);assert.equal(geometry.physical.plan,physicalPlan);
  await prefetch();
  required={...required,key:'panned',territorial:[1,3]};
  assert.equal(await geometry.setTerritorialFeatures([feature]),true);
  assert.equal(lookups,2);assert.equal(selections,3);
  await prefetch();
  await assert.rejects(geometry.setTerritorialFeatures([{...feature,geometryRef:{...ref,contentSha256:'unexpected'}}]),/Mismatched geometry/);
  geometry.dispose();
});

test('residency evicts unused speculation before revisits and preserves zero-byte CPU aliases',async()=>{
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const ledger=createRenderResidencyBudget(100),shared=new ArrayBuffer(40),victims=[];
  ledger.set('published',{buffers:new Set([shared]),extraBytes:10,protected:true});
  ledger.set('cpu-alias',{buffers:new Set([shared]),evictionPriority:0,lastUsed:0,evict:()=>victims.push('alias')});
  ledger.set('gpu-revisit',{extraBytes:20,evictionPriority:2,lastUsed:1,evict:()=>victims.push('gpu')});
  ledger.set('foreground',{extraBytes:10,evictionPriority:1,lastUsed:2,evict:()=>victims.push('foreground')});
  ledger.set('speculation',{extraBytes:20,evictionPriority:0,lastUsed:3,evict:()=>victims.push('speculation')});
  ledger.reclaim();assert.deepEqual(victims,[]);
  const release=ledger.reserve(15,{kind:'required'});assert.deepEqual(victims,['speculation']);release();
  assert.ok(ledger.stats().avoidedAliasEvictions>0);
  assert.equal(ledger.stats().protectedBytes,50);
  assert.equal(ledger.stats().residentBytes,80);
  assert.equal(ledger.reserve(25,{kind:'speculative',optional:true,trimFirst:false}),null);
  assert.deepEqual(victims,['speculation']);
  const required=ledger.reserve(25,{kind:'required'});assert.deepEqual(victims,['speculation','foreground']);required();
  ledger.dispose();
});


test('GPU staging resumes the first unavailable item without repeating ready batches',async()=>{
  const {advanceGlobeStage}=await import('../../../src/rendering/globe-gpu-stage.js');
  const progress=new Map(),items=[1,2,3,4],attempts=[];
  let allowance=2;
  const prepare=item=>{attempts.push(item);return allowance-->0?'gpu-'+item:null;};
  const first=advanceGlobeStage(progress,'mesh',items,prepare);
  assert.equal(first.complete,false);assert.deepEqual(first.rows,['gpu-1','gpu-2']);
  allowance=2;
  const second=advanceGlobeStage(progress,'mesh',items,prepare);
  assert.equal(second.complete,true);assert.deepEqual(second.rows,['gpu-1','gpu-2','gpu-3','gpu-4']);
  assert.deepEqual(attempts,[1,2,3,3,4]);
  assert.equal(advanceGlobeStage(progress,'mesh',items,prepare).rows,second.rows);
  assert.deepEqual(attempts,[1,2,3,3,4]);
  allowance=1;assert.deepEqual(advanceGlobeStage(progress,'mesh',[5],prepare).rows,['gpu-5']);
});


test('wheel gestures keep their anchor order, hover is coalesced and cancelled pointers do not replay input',async()=>{
  const {createGlobeViewerInput}=await import('../../../src/map/globe-viewer-input.js');
  const events=new Map(),frames=new Map(),anchors=[],hovers=[];let time=0,nextFrame=0,ends=0,rectReads=0;
  const viewport={width:800,height:600},make=zoom=>({view:{zoom,center:[0,0]},frame:{center:[400,300]},
    drag(){return make(zoom);},zoomAt(point,delta){anchors.push([point[0],delta]);return make(zoom+delta);}});
  let camera=make(4);
  const input=createGlobeViewerInput({getCamera:()=>camera,getViewport:()=>viewport,setCamera:next=>{camera=next;},
    invalidate(){},beforeMovement(){},onMovementStart(){},onMovementEnd(){ends++;},now:()=>time,reducedMotion:()=>true,
    requestFrame:fn=>{frames.set(++nextFrame,fn);return nextFrame;},cancelFrame:id=>frames.delete(id)});
  input.attach({addEventListener:(type,fn)=>events.set(type,fn),getBoundingClientRect:()=>{rectReads++;return {left:0,top:0};},setPointerCapture(){}});
  input.subscribeInput('mousemove',event=>hovers.push(event.point[0]));
  for(let x=1;x<=10;x++)events.get('pointermove')({pointerId:9,clientX:x,clientY:100});
  assert.equal(frames.size,1);assert.equal(rectReads,0);
  for(const fn of frames.values())fn();frames.clear();
  assert.deepEqual(hovers,[10]);assert.equal(rectReads,1);
  const wheel=x=>events.get('wheel')({clientX:x,clientY:200,deltaMode:0,deltaY:-100,preventDefault(){}});
  wheel(100);time=10;wheel(250);
  assert.equal(input.flushInput(),true);input.onFramePresented();
  assert.equal(input.flushInput(),false);
  assert.deepEqual(anchors,[[100,.25],[250,.25]]);
  const pointer=(type,x)=>events.get(type)({type,button:0,pointerId:1,clientX:x,clientY:300});
  pointer('pointerdown',200);time=20;pointer('pointermove',350);
  pointer('pointercancel',350);assert.equal(input.flushInput(),false);assert.equal(input.isMoving(),false);assert.ok(ends>0);
  input.dispose();
});


test('globe framebuffer resize waits for submission and reapplies once after context restoration',async()=>{
  const {createGlobeDeferredSize}=await import('../../../src/rendering/globe-frame-preservation.js');
  const sizes=[],before=[];
  const owner=createGlobeDeferredSize((...size)=>sizes.push(size),old=>before.push(old));
  owner.request(800,600,1);assert.equal(sizes.length,0);
  assert.equal(owner.commit(),true);assert.deepEqual(sizes,[[800,600,1]]);
  owner.request(1000,700,1.5);owner.request(1200,700,1.5);assert.equal(sizes.length,1);
  assert.equal(owner.commit(),true);assert.deepEqual(sizes.at(-1),[1200,700,1.5]);
  assert.deepEqual(before.at(-1),{width:800,height:600,dpr:1});
  assert.equal(owner.commit(),false);owner.restore();assert.equal(owner.commit(),true);
  assert.equal(sizes.length,3);
});

test('accepted frame snapshot is optional, generation scoped and released after recovery',async()=>{
  const {createGlobeFramePreservation}=await import('../../../src/rendering/globe-frame-preservation.js');
  const ledger=new Map(),host={appendChild(node){node.isConnected=true;}};
  const element=()=>({width:1,height:1,dataset:{},style:{},isConnected:false,setAttribute(){},
    remove(){this.isConnected=false;},getContext(){return {transferFromImageBitmap(){}};}});
  const canvas={width:800,height:600,ownerDocument:{createElement:element}};
  let capture=0,closed=0,releases=0,time=1000,resolve;
  const pres=createGlobeFramePreservation({canvas,host,maxBytes:10_000_000,now:()=>time,
    residency:{set:(key,row)=>ledger.set(key,row),remove:key=>ledger.delete(key),reserve:()=>()=>{releases++;},pressure:()=>({protectedBytes:0,workingBytes:0,byteBudget:10_000_000})},
    captureBitmap:()=>{capture++;return new Promise(done=>{resolve=done;});}});
  assert.equal(pres.capture(1,10,{force:true}),true);
  pres.show(1);assert.equal(pres.stats().visible,false);
  resolve({width:800,height:600,close(){closed++;}});for(let i=0;i<6;i++)await Promise.resolve();
  assert.equal(pres.stats().visible,true);assert.equal(pres.stats().frameId,10);assert.equal([...ledger.values()][0].protected,true);
  pres.hide();assert.equal(pres.stats().visible,false);assert.equal([...ledger.values()][0].protected,false);
  time+=1000;assert.equal(pres.capture(1,11),true);pres.clear();pres.show(2);
  resolve({width:800,height:600,close(){closed++;}});for(let i=0;i<6;i++)await Promise.resolve();
  assert.equal(pres.stats().visible,false);assert.equal(pres.stats().frameId,null);assert.equal(ledger.size,0);
  assert.equal(capture,2);assert.equal(closed,2);assert.equal(releases,2);pres.dispose();
});

test('startup catalog preparation waits only for required pages and reuses its assembled selection',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0;
  const emit=value=>{const sha256='page-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:128};};
  const bounds=[0,0,0,1,1,1],row=(id)=>({key:id,role:'country',kind:'mesh',bounds,spec:{sha256:id,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('near'),row('margin')],border:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
  const request=margin=>{
    const territorial=margin?[0,1]:[0],historical=[],physicalIds=[];
    return {key:JSON.stringify(['water',historical,territorial,physicalIds]),context:physical,historical,territorial,physical:physicalIds,
      pages:territorial.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}))};
  };
  let ready=false;const reads=[],ledger=createRenderResidencyBudget(1_000_000);
  const prepared={key:'base'},owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:10000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>{reads.push(spec.sha256);return payloads.get(spec.sha256);},
    territorialAssets:{createSelection:rows=>rows},physicalAssets:{createDescriptor:()=>({})},
    planner:{catalogRequest:(_p,_id,_visibility,margin)=>request(margin),navigationMargins:()=>[256]},
    readHistory:()=>null,readScene:()=>({generation:1,ready,territories:prepared,identity:'water'}),onChanged(){},
    onRequiredError:error=>{throw error;},onOptionalError:error=>{throw error;},invalidate(){}});
  const controller=new AbortController(),first=await owner.prepare(prepared,'water',controller.signal);
  assert.equal(first.territorial.length,1);assert.equal(reads.length,1);
  assert.equal(await owner.prepare(prepared,'water',controller.signal),first);assert.equal(owner.stats().preparedHits,1);
  owner.activate(first);assert.equal(owner.ensure(prepared,'water'),first);assert.equal(reads.length,1);
  ready=true;assert.equal(owner.ensure(prepared,'water'),first);
  for(let i=0;i<24;i++)await Promise.resolve();
  assert.equal(reads.length,2);owner.dispose();ledger.dispose();
});

test('catalog margin memory failure retries after real headroom returns without changing LOD',async()=>{
 const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
 const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
 const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const payloads=new Map();let serial=0;
 const emit=value=>{const sha256='page-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:8};};
 const row=key=>({key,role:'country',kind:'mesh',bounds:[0,0,0,1,1,1],spec:{sha256:key,decodedBytes:8}});
 const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('near'),row('margin')],border:[]},undefined,emit,{maxRows:1});
 const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
 const request=margin=>{
   const territorial=margin?[0,1]:[0],historical=[],physicalIds=[];
   return {key:JSON.stringify(['water',historical,territorial,physicalIds]),context:physical,historical,territorial,physical:physicalIds,
     pages:territorial.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}))};
 };
 let ready=false,marginReads=0,wakes=0,deny=true;
 const prepared={key:'base'},ledger=createRenderResidencyBudget(1000);
 const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:1000,totalRenderBytes:1000},
   residency:ledger,load:async spec=>{
     if(spec.sha256===territorialCatalog.pages[1].spec.sha256){marginReads++;if(deny)throw Object.assign(Error('temporary memory pressure'),{memoryPressure:true,requestedBytes:80});}
     return payloads.get(spec.sha256);
   },territorialAssets:{createSelection:rows=>rows},physicalAssets:{createDescriptor:()=>({})},
   planner:{catalogRequest:(_p,_id,_visibility,margin)=>request(margin),navigationMargins:()=>[256]},
   readHistory:()=>null,readScene:()=>({generation:1,ready,territories:prepared,identity:'water'}),
   onChanged(){},onRequiredError:assert.fail,onOptionalError:assert.fail,invalidate:reason=>{if(reason==='three-catalog-memory-recovered')wakes++;}});
 const settle=async()=>{for(let i=0;i<60;i++)await Promise.resolve();};
 const first=await owner.prepare(prepared,'water',new AbortController().signal);
 owner.activate(first);ready=true;
 const hold=ledger.reserve(900);
 assert.equal(owner.ensure(prepared,'water'),first);await settle();
 assert.equal(marginReads,1);assert.equal(wakes,0);
 owner.ensure(prepared,'water');await settle();assert.equal(marginReads,1);
 deny=false;hold();await settle();assert.equal(wakes,1);
 owner.ensure(prepared,'water');await settle();
 assert.equal(marginReads,2);assert.deepEqual(owner.active.territorial,[0,1]);
 owner.dispose();ledger.dispose();
});


test('frame snapshot readback skips motion and unchanged settled views',async()=>{
  const {createGlobeFramePreservation}=await import('../../../src/rendering/globe-frame-preservation.js');
  let time=1000,captures=0;
  const element=()=>({width:1,height:1,dataset:{},style:{},isConnected:false,setAttribute(){},remove(){this.isConnected=false;},getContext(){return {transferFromImageBitmap(){}};}});
  const canvas={width:800,height:600,ownerDocument:{createElement:element}};
  const pres=createGlobeFramePreservation({canvas,host:{appendChild(el){el.isConnected=true;}},maxBytes:10_000_000,now:()=>time,
    residency:{set(){},remove(){},reserve:()=>()=>{},pressure:()=>({protectedBytes:0,workingBytes:0,byteBudget:10_000_000})},
    captureBitmap:async()=>{captures++;return {width:800,height:600,close(){}};}});
  assert.equal(pres.capture(1,1,{force:true,pose:'a'}),true);
  for(let i=0;i<6;i++)await Promise.resolve();
  time+=2000;assert.equal(pres.capture(1,2,{moving:true,pose:'b'}),false);
  assert.equal(pres.capture(1,3,{pose:'b'}),true);
  for(let i=0;i<6;i++)await Promise.resolve();
  time+=2000;assert.equal(pres.capture(1,4,{pose:'b'}),false);assert.equal(captures,2);
  pres.show(1);assert.equal(pres.stats().frameId,3);assert.equal(pres.stats().visible,true);pres.dispose();
});

test('deferred pan applies the latest accumulated endpoint without artificial catch-up frames',async()=>{
  const {createGlobeViewerInput}=await import('../../../src/map/globe-viewer-input.js');
  let time=0,distance=0;
  const listeners=new Map(),make=()=>({view:{zoom:4,center:[0,0]},frame:{center:[400,300]},
    drag(from,to){distance+=to[0]-from[0];return make();}});
  let camera=make();const viewport={width:800,height:600};
  const input=createGlobeViewerInput({getCamera:()=>camera,getViewport:()=>viewport,setCamera:next=>{camera=next;},
    invalidate(){},beforeMovement(){},onMovementStart(){},onMovementEnd(){},now:()=>time,reducedMotion:()=>true});
  input.attach({addEventListener:(type,fn)=>listeners.set(type,fn),getBoundingClientRect:()=>({left:0,top:0}),setPointerCapture(){}});
  const pointer=(type,x)=>listeners.get(type)({type,button:0,pointerId:1,clientX:x,clientY:300});
  pointer('pointerdown',100);time=16;pointer('pointermove',300);input.flushInput();input.onFrameDeferred();
  assert.equal(distance,200);
  time=32;pointer('pointermove',750);assert.equal(input.flushInput(),true);
  assert.equal(distance,650);pointer('pointerup',750);
  assert.equal(input.flushInput(),false);assert.equal(input.isMoving(),false);input.dispose();
});


test('immutable draw blocks reject offscreen primitive ranges and merge consecutive visible ranges',async()=>{
  const {buildGlobeSpatialIndex,appendGlobeVisibleDrawRanges,globePrimitiveBounds}=await import('../../../src/rendering/globe-spatial-partition.js');
  // Deliberately keep source/owner order, with an offscreen run between two
  // visible runs. The block boundary must not omit crossing primitives.
  const positions=Float32Array.of(
    1,0,0,1,.01,0,1,0,.01,
    1,.02,0,1,.03,0,1,.02,.01,
    -1,0,0,-1,.01,0,-1,0,.01,
    -1,.02,0,-1,.03,0,-1,.02,.01,
    1,.04,0,1,.05,0,1,.04,.01,
    1,.06,0,1,.07,0,1,.06,.01,
    1,.08,0,1,.09,0,1,.08,.01,
    1,.10,0,1,.11,0,1,.10,.01,
    -1,0,0,1,0,0,1,.01,.01
  );
  const packet={positions,residuals:new Float32Array(positions.length),
    indices:Uint32Array.from({length:positions.length/3},(_,i)=>i),slots:Uint16Array.from({length:positions.length/3},(_,i)=>Math.floor(i/9))};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:2,minPrimitives:2,maxSpan:Infinity}}),near=(bounds,at=0)=>bounds[at+3]>0;
  const ranges=[],original=packet.indices.slice();
  assert.equal(appendGlobeVisibleDrawRanges(index,near,ranges),7);
  assert.deepEqual(ranges,[0,2,4,9]);
  const exact=[];
  for(let i=0;i<index.count;i++){const bounds=[];globePrimitiveBounds(packet,i,bounds);if(near(bounds))exact.push(i);}
  assert.ok(exact.every(id=>ranges.some((first,i)=>i%2===0&&id>=first&&id<ranges[i+1])));
  assert.deepEqual(packet.indices,original);
  const full=[];assert.equal(appendGlobeVisibleDrawRanges(index,()=>true,full,0),9);
  assert.equal(appendGlobeVisibleDrawRanges(index,()=>true,full,9),9);assert.deepEqual(full,[0,18]);
  const none=[];assert.equal(appendGlobeVisibleDrawRanges(index,()=>false,none),0);assert.deepEqual(none,[]);
});

test('stroke range views share immutable instance storage and account for it only once',async()=>{
  const THREE=await import('three');
  const {createGlobeStrokeRangeViews,updateGlobeStrokeRangeViews}=await import('../../../src/rendering/three-globe-strokes.js');
  const {gpuResourceFootprint}=await import('../../../src/rendering/globe-gpu-resources.js');
  const geometry=new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(Float32Array.of(0,0,0,1,0,0,0,1,0,1,1,0),3));
  geometry.setIndex([0,1,2,2,1,3]);
  const endpoints=new THREE.InstancedBufferAttribute(Uint32Array.from({length:18},(_,i)=>i),2);
  endpoints.gpuType=THREE.IntType;geometry.setAttribute('endpointIndices',endpoints);
  const owners=new THREE.InstancedBufferAttribute(Uint16Array.from({length:9},(_,i)=>i%3),1);
  geometry.setAttribute('ownerGroup',owners);geometry.instanceCount=9;
  const mesh=new THREE.Mesh(geometry,new THREE.ShaderMaterial());
  const starts=Uint32Array.of(0,3,8,9);
  const rangeViews=createGlobeStrokeRangeViews(THREE,mesh,{count:9,drawRanges:{starts}}),{views}=rangeViews;
  assert.equal(views.length,1);assert.equal(views[0],mesh);
  rangeViews.setOrder(5,.3);
  const middle=rangeViews.get(3),last=rangeViews.get(8);
  assert.equal(rangeViews.get(3),middle);assert.equal(rangeViews.get(8),last);assert.equal(views.length,3);
  assert.ok(views[0].renderOrder<middle.renderOrder&&middle.renderOrder<last.renderOrder);
  for(let i=1;i<views.length;i++){
    const target=views[i].geometry,attribute=target.getAttribute('endpointIndices');
    assert.equal(attribute.data,endpoints);assert.equal(attribute.offset,starts[i]*2);
    assert.equal(attribute.gpuType,THREE.IntType);assert.equal(target.getAttribute('ownerGroup').data,owners);
    assert.equal(target.getAttribute('position'),geometry.getAttribute('position'));assert.equal(target.index,geometry.index);
    assert.equal(views[i].material,mesh.material);
  }
  assert.equal(views[2].geometry.instanceCount,1);
  assert.equal(gpuResourceFootprint(views.map(row=>row.geometry)).extraBytes,gpuResourceFootprint([geometry]).extraBytes);
  const scene=new THREE.Scene(),visible=[],next=[],original=endpoints.array.slice();
  const lazy=createGlobeStrokeRangeViews(THREE,new THREE.Mesh(geometry,mesh.material),{count:9,drawRanges:{starts}});
  assert.equal(updateGlobeStrokeRangeViews(scene,lazy,[8,9],visible,next),1);
  assert.equal(lazy.views.length,2);assert.equal(updateGlobeStrokeRangeViews(scene,lazy,[8,9],visible,next),0);
  updateGlobeStrokeRangeViews(scene,lazy,[],visible,next);
  updateGlobeStrokeRangeViews(scene,rangeViews,[0,3,8,9],visible,next);
  assert.deepEqual(scene.children,[views[0],views[2]]);
  updateGlobeStrokeRangeViews(scene,rangeViews,[3,9],visible,next);
  assert.deepEqual(scene.children,[views[1]]);assert.equal(views[1].geometry.instanceCount,6);
  updateGlobeStrokeRangeViews(scene,rangeViews,[0,9],visible,next);
  assert.deepEqual(scene.children,[views[0]]);assert.equal(views[0].geometry.instanceCount,9);
  assert.deepEqual(endpoints.array,original);assert.equal(endpoints.version,0);assert.equal(owners.version,0);
  for(const view of [...views,...lazy.views.slice(1)]){scene.remove(view);view.geometry.dispose();}mesh.material.dispose();
});


test('native framebuffer DPR clamps only real canvas limits',async()=>{
  const {globeRenderPixelRatio}=await import('../../../src/rendering/globe-frame-preservation.js');
  assert.equal(globeRenderPixelRatio(1920,1080,3),3);
  assert.equal(globeRenderPixelRatio(1920,1080,3,3840,4096),2);
  assert.equal(globeRenderPixelRatio(800,600,1.25,8192,8192),1.25);
  assert.equal(globeRenderPixelRatio(800,600,0),1);
});


test('hierarchical variable draw ranges reject interior gaps without changing source order',async()=>{
  const {buildGlobeSpatialIndex,appendGlobeVisibleDrawRanges,globePrimitiveBounds,mergeGlobeDrawGaps}=await import('../../../src/rendering/globe-spatial-partition.js');
  const positions=new Float32Array(12*9);
  for(let i=0;i<12;i++){const x=i<4||i>=8?1:-1;positions.set([x,0,0,x,.001,0,x,0,.001],i*9);}
  const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.from({length:36},(_,i)=>i),slots:new Uint16Array(36)};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:3,minPrimitives:1,maxSpan:.025}});
  assert.deepEqual([...index.drawRanges.starts],[0,3,4,7,8,11,12]);
  const cull=(bounds,at=0)=>bounds[at+3]>0,ranges=[];
  assert.equal(appendGlobeVisibleDrawRanges(index,cull,ranges,10),8);
  assert.deepEqual(ranges,[10,14,18,22]);
  let tests=0;assert.equal(appendGlobeVisibleDrawRanges(index,()=>{tests++;return false;},[]),0);assert.equal(tests,1);
  tests=0;const inside=Object.assign(()=>{tests++;return true;},{contains:()=>true}),all=[];
  assert.equal(appendGlobeVisibleDrawRanges(index,inside,all),12);assert.deepEqual(all,[0,12]);assert.equal(tests,1);
  const masked=[];assert.equal(appendGlobeVisibleDrawRanges(index,inside,masked,0,id=>id===1||id===4),4);
  assert.deepEqual(masked,[3,4,8,11]);
  const original=packet.indices.slice(),bounds=[];
  for(let i=0;i<12;i++){globePrimitiveBounds(packet,i,bounds);if(cull(bounds))assert.ok(ranges.some((first,j)=>j%2===0&&i+10>=first&&i+10<ranges[j+1]));}
  assert.deepEqual(packet.indices,original);
  assert.deepEqual(mergeGlobeDrawGaps(ranges,4,1/8),{submitted:8,extra:0,savedDraws:0});
  assert.deepEqual(mergeGlobeDrawGaps(ranges,4,1/2),{submitted:12,extra:4,savedDraws:1});
  assert.deepEqual(ranges,[10,22]);
  const mixed=[0,100,120,220,225,325,335,435];
  assert.deepEqual(mergeGlobeDrawGaps(mixed,32,.04),{submitted:415,extra:15,savedDraws:2});
  assert.deepEqual(mixed,[0,100,120,435]);
});


test('leaving catalog margin coverage joins required pages without waiting for unrelated optional failures',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0;
  const emit=value=>{const sha256='page-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:128};};
  const bounds=[0,0,0,1,1,1],row=id=>({key:id,role:'country',kind:'mesh',bounds,spec:{sha256:id,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('a'),row('b'),row('c')],border:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
  const prepared={key:'base'},ledger=createRenderResidencyBudget(1_000_000);
  const b=Promise.withResolvers(),c=Promise.withResolvers(),reads=[],errors=[];
  let visible=[0],ready=false;
  const request=ids=>({key:JSON.stringify(['water',[],ids,[]]),context:physical,historical:[],territorial:ids,physical:[],
    pages:ids.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}))});
  const settle=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:10000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>{
      reads.push(spec.sha256);
      if(spec.sha256===territorialCatalog.pages[1].spec.sha256)await b.promise;
      if(spec.sha256===territorialCatalog.pages[2].spec.sha256)await c.promise;
      return payloads.get(spec.sha256);
    },territorialAssets:{createSelection:rows=>rows},physicalAssets:{createDescriptor:()=>({})},
    planner:{catalogRequest:(_p,_i,_v,padding)=>request(padding?[0,1,2]:visible),navigationMargins:()=>[256]},
    readHistory:()=>null,readScene:()=>({generation:1,ready,territories:prepared,identity:'water'}),
    onChanged(){},onRequiredError:error=>errors.push(error),onOptionalError:error=>errors.push(error),invalidate(){}});
  try{
    owner.activate(await owner.prepare(prepared,'water',new AbortController().signal));
    ready=true;owner.ensure(prepared,'water');await settle();
    // While the old view is covered the optional read must not restart.
    for(let i=0;i<5;i++)assert.equal(owner.ensure(prepared,'water'),owner.active);
    assert.equal(owner.stats().marginReads,1);
    visible=[1];assert.equal(owner.ensure(prepared,'water'),null);await settle();
    b.resolve();await settle();
    assert.deepEqual(owner.active.territorial,[1]);
    assert.equal(reads.filter(key=>key===territorialCatalog.pages[1].spec.sha256).length,1,'reuse the in-flight required page');
    c.reject(Error('unrelated margin failed'));await settle();assert.deepEqual(errors,[]);
    // A padded selection retained from an earlier visit can serve a subset.
    const padded={...request([0,1,2]),territorialSource:{},physicalSource:{},bytes:1152};
    const current=owner.active;owner.activate(padded);owner.activate(current);visible=[2];
    assert.equal(await owner.prepare(prepared,'water',new AbortController().signal),padded);
    assert.equal(owner.stats().standbyHits,1);
  }finally{b.resolve();c.resolve();owner.dispose();ledger.dispose();}
});

async function withPendingGeometryMargin(run,readWorldCatalog=null){
  const {createGlobeSceneGeometry}=await import('../../../src/rendering/globe-scene-geometry.js');
  const {globeChunkPlanKey,globeChunkSetContains}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const state={timelineCursor:'1923-11'},baseTerritories={key:'base',slots:[],view:null},requestsMap=new Map();
  const row=key=>({key,spec:{sha256:key}}),a=row('a'),b=row('b'),c=row('c'),d=row('d');
  const water={key:'water',spec:{identity:'water'},rows:[],lod:2};
  const simple=base=>({base,physical:water,context:'base|2|1|1',lod:2,selection:{}});
  const admit=(base,guard=base,margin=base)=>({...simple(base),guard:simple(guard),margin:simple(margin)});
  const bReady=Promise.withResolvers(),cReady=Promise.withResolvers(),dReady=Promise.withResolvers(),reads=[],errors=[],wakeups=[];
  let admission=admit([a]),ready=false;
  const noop=()=>{},settle=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
  const requests={startRequest(name){
    const previous=requestsMap.get(name),controller=new AbortController();requestsMap.set(name,controller);
    if(previous)queueMicrotask(()=>previous.abort());return controller;
  },requestCurrent:(name,controller)=>requestsMap.get(name)===controller&&!controller.signal.aborted,
    finishRequest:(name,controller)=>{if(requestsMap.get(name)===controller)requestsMap.delete(name);},
    cancelRequest:name=>{requestsMap.get(name)?.abort();requestsMap.delete(name);},get:name=>requestsMap.get(name)};
  const paint={markCountryRoles:noop,markHydroInputs:noop,markCountryBase:noop,pendingCountrySlots:()=>0,markHydroRoles:noop,markHydroStyle:noop};
  const geometry=createGlobeSceneGeometry({state,history:{baseTerritories,refs:[],requireTerritorial:async()=>baseTerritories,requirePhysical:async()=> 'water'},
    physicalResources:{physicalSourceIdentityAtMonth:()=> 'water',physicalSourceIdentity:'water'},
    territorialAssets:{retain:noop,promote:noop,packetState:row=>row===a?'ready':'pending',prepare:async (rows,{priority})=>{
      if(state.temporalPending&&priority<10)throw Object.assign(Error('Render preparation memory pressure'),{memoryPressure:true});
      reads.push(rows.map(row=>row.key));await Promise.all(rows.map(row=>row===b?bReady.promise:row===c?cReady.promise:row===d?dReady.promise:null));return rows;}},
    physicalAssets:{retain:noop,promote:noop,packetState:()=> 'ready',covers:(a,b)=>a===b,prepare:async plan=>({plan,spec:plan.spec})},
    planner:{admitView:()=>admission,basePlanKey:globeChunkPlanKey,currentGeometryLod:()=>2,territorialContext:()=>admission.context,
      territorialPlan:()=>admission.base,physicalPlan:()=>water,activeCost:()=>({}),
      worldCatalogRequest:()=>({}),worldPlan:(_source,selection)=>({...simple([a]),selection})},
    catalog:{prepare:async()=>({}),activate:noop,prefetch:readWorldCatalog},requests,
    viewFailures:{clear:noop,allow:()=>true,fail:(_key,fatal)=>fatal?'required':'permanent'},paint,labelContent:{invalidate:noop,pendingCountrySlots:()=>0},
    initialize:async()=>true,readGeneration:()=>1,isDisposed:()=>false,
    readFrame:()=>({ready,temporalPending:state.temporalPending,acceptedTerritories:baseTerritories,publishedMonth:state.timelineCursor,lastAdmission:admission}),
    cancelNeighborPrefetch:noop,recoverGeometryPressure:()=>false,failMapPreparation:error=>errors.push(error),reportOptionalError:error=>errors.push(error),
    invalidate:reason=>wakeups.push(reason),onPickingChanged:noop,onRetentionChanged:noop});
  try{
    await geometry.setTerritorialFeatures([]);
    geometry.publish({basePrepared:geometry.basePrepared,physical:geometry.physical},true);ready=true;
    admission=admit([a],[a,b],[a,b,c]);assert.equal(geometry.ensureViewportGeometry(admission,geometry.publishedCoverage(admission)),true);await settle();
    await run({a,b,c,d,bReady,cReady,dReady,reads,errors,wakeups,geometry,requests,settle,globeChunkSetContains,state,
      setView:(...plans)=>admission=admit(...plans)});
  }finally{bReady.resolve();cReady.resolve();dReady.resolve();geometry.dispose();}
}

test('a dated navigation world wakes an idle frame on failure and ignores late superseded reads',async()=>{
  const reads=[];
  await withPendingGeometryMargin(async({geometry,errors,wakeups,settle,state})=>{
    geometry.prepareWorld();
    const failure=Error('unavailable catalog page');
    reads[0].reject(failure);await settle();
    assert.equal(geometry.worldStatus(),'failed');
    assert.deepEqual(errors,[failure]);assert.ok(wakeups.includes('three-navigation-world-failed'));
    // A new date may need the foreground reserve while the old world is held.
    state.temporalPending=true;
    geometry.clearWorld();geometry.prepareWorld();
    geometry.clearWorld();geometry.prepareWorld();
    reads[1].resolve({key:'superseded'});await settle();
    assert.equal(geometry.worldStatus(),'loading');
    reads[2].resolve({key:'current'});await settle();
    assert.equal(geometry.prepareWorld().admission.selection.key,'current');
    assert.equal(wakeups.filter(reason=>reason==='three-navigation-world-ready').length,1);
  },()=>{const read=Promise.withResolvers();reads.push(read);return read.promise;});
});

test('covered navigation wakes GPU staging for a useful ring and caches a superseded ring',async()=>{
  for(const keepRing of [true,false]){
    await withPendingGeometryMargin(async({a,b,c,d,bReady,cReady,geometry,wakeups,setView,settle})=>{
      const latest=setView([a],[a,b],keepRing?[a,b,c]:[a,b,d]);
      geometry.discardObsoleteViewportPreparation(geometry.publishedCoverage(latest));
      wakeups.length=0;bReady.resolve();cReady.resolve();await settle();
      assert.deepEqual(geometry.basePrepared.plan,keepRing?[a,b,c]:[a]);
      assert.deepEqual(geometry.publishedBase.plan,[a]);
      assert.deepEqual(wakeups,keepRing?['three-geometry-ready']:[]);
    });
  }
});

test('leaving geometry margin coverage does not wait for or fail with unrelated optional geometry',async()=>{
  await withPendingGeometryMargin(async({a,b,c,d,bReady,cReady,dReady,reads,errors,geometry,requests,settle,globeChunkSetContains,setView})=>{
    const pending=geometry.pendingView,signal=requests.get('view-geometry').signal;
    // Drag back into the complete region, then change the optional guard.
    let admission=setView([a]);assert.equal(geometry.ensureViewportGeometry(admission,geometry.publishedCoverage(admission)),true);
    assert.equal(geometry.pendingView,pending);assert.equal(signal.aborted,false);
    admission=setView([a],[a,d],[a,d]);assert.equal(geometry.ensureViewportGeometry(admission,geometry.publishedCoverage(admission)),true);
    assert.equal(geometry.pendingView,pending);assert.equal(signal.aborted,false);
    assert.equal(geometry.navigationRequestStats().marginStarts,1);
    admission=setView([b],[b],[b,c]);assert.equal(geometry.ensureViewportGeometry(admission,null),false);await settle();
    bReady.resolve();await settle();assert.ok(globeChunkSetContains(geometry.basePrepared.plan,[b]));
    assert.deepEqual(reads,[['a'],['a','b','c'],['b']]);
    cReady.reject(Error('unrelated geometry failed'));await settle();assert.deepEqual(errors,[]);
    geometry.publish({basePrepared:geometry.basePrepared,physical:geometry.physical},false);
    admission=setView([a,d]);assert.equal(geometry.ensureViewportGeometry(admission,null),false);await settle();
    const requiredSignal=requests.get('view-geometry').signal;
    admission=setView([d]);assert.equal(geometry.ensureViewportGeometry(admission,null),false);await settle();
    assert.equal(requiredSignal.aborted,false,'keep the in-flight missing chunk when only a ready chunk leaves');
    admission=setView([b]);assert.equal(geometry.ensureViewportGeometry(admission,geometry.publishedCoverage(admission)),true);
    assert.equal(geometry.pendingView,null,'returning to a covered viewport releases the obsolete request');
    dReady.resolve();await settle();assert.deepEqual(geometry.basePrepared.plan,[b]);
    assert.deepEqual(errors,[]);
  });
});



test('reactivated GPU mesh is protected before optional resource reservation',async()=>{
  const THREE=await import('three');
  const {createThreeGlobeGeometry}=await import('../../../src/rendering/three-globe-geometry.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const residency=createRenderResidencyBudget(100000),scene=new THREE.Scene(),noop=()=>{};
  let allowance=Infinity;
  const geometry=createThreeGlobeGeometry(THREE,{scene,renderer:{info:{memory:{geometries:0,textures:0}}},
    context:{getContextAttributes:()=>({antialias:false})},palette:{ocean:'#000000',defaultLand:'#ffffff',strokes:{country:{width:1}}},
    countryCount:1,maxPointTextureSize:2048,cacheBudget:{pendingBytes:100000},cameraUniforms:{},viewport:{},margin:{value:.5},
    paint:{countryUniforms:{},borderUniforms:{},hydroUniforms:{},setBorderChanges:noop,setWaterMeshes:noop},
    residency,gpuFrameBudget:{admitCreate:()=>allowance-->0},onOptionalError:error=>{throw error;}});
  const make=key=>[{key,role:'country',spec:{sha256:key},mesh:{packet:{positions:new Float32Array(9),
    residuals:new Float32Array(9),indices:Uint32Array.of(0,1,2),slots:Uint16Array.of(0,0,0),
    spatial:{count:1,rootBounds:[0,0,0,1,1,1]}}}}];
  const a=make('a'),b=make('b');
  const emptyPhysical={waters:[],lakes:[]};
  const activate=rows=>{
    assert.equal(geometry.prepareGpuPair(null,rows,emptyPhysical),true);geometry.commitGpuActivations();
    geometry.update(()=>()=>true,5,{triangles:0,segments:0,ranges:0,visibleRanges:0,meshDrawCalls:0,strokeDrawCalls:0,
      submittedTriangles:0,submittedSegments:0,mergedGapTriangles:0,mergedGapSegments:0,savedDrawCalls:0,drawSelections:0,reusedDrawSelections:0});
  };
  try{
    for(const rows of [a,b]){activate(rows);geometry.commitGpuPublication();geometry.trimResidency();}
    activate(a);
    const before=residency.pressure();
    const release=residency.reserve(before.byteBudget-before.totalBytes+1,{kind:'optional',optional:true});
    release?.();
    assert.equal(release,null);
    assert.equal(scene.children.length,1);
    assert.equal(geometry.cacheStats().meshCache.evictions,0);
    geometry.commitGpuPublication();geometry.trimResidency();
    const publishedBytes=residency.pressure().protectedBytes;
    const waterRow=key=>({...make(key)[0],role:'water',id:key});
    const x=waterRow('x'),y=waterRow('y'),physical={waters:[x,y],lakes:[]};
    allowance=2;
    assert.equal(geometry.prepareGpuPair(null,make('c'),physical),false);
    geometry.trimResidency();const stagedBytes=residency.pressure().protectedBytes;
    assert.ok(stagedBytes>publishedBytes);
    allowance=0;
    const retained={waters:[x],lakes:[]};
    assert.equal(geometry.prepareGpuPair(null,make('d'),retained),false);
    geometry.trimResidency();const sharedBytes=residency.pressure().protectedBytes;
    assert.ok(sharedBytes>publishedBytes&&sharedBytes<stagedBytes,'keep only the common staged water');
    assert.equal(geometry.prepareGpuPair(null,make('e'),emptyPhysical),false);
    geometry.trimResidency();assert.equal(residency.pressure().protectedBytes,publishedBytes,'obsolete water staging must not stay pinned');
  }finally{geometry.dispose();residency.dispose();}
});





test('transition estimates include merged GPU allocations without double charging unchanged batches',async()=>{
  const {estimateGlobeChunkCost,estimateGlobePlanCost,estimateGlobeTransitionBytes}=await import('../../../src/rendering/globe-memory-plan.js');
  const row=key=>({key,role:'country',kind:'mesh',cell:'cell',gpuBatchKey:'batch',first:0,end:1000,
    vertexCount:3000,spec:{sha256:key,decodedBytes:84016}});
  const a=row('a'),b=row('b'),c=row('c'),old=[a,b],next=[b,c];
  const mergedBytes=6000*26+2000*12;
  assert.equal(estimateGlobeTransitionBytes(old,old),estimateGlobePlanCost(old).bytes);
  assert.equal(estimateGlobeTransitionBytes(old,next),
    [a,b,c].reduce((sum,row)=>sum+estimateGlobeChunkCost(row).bytes,0)+mergedBytes*2);
  const duplicate={...a,key:'alias',cell:'another'};
  assert.equal(estimateGlobeTransitionBytes([a,duplicate]),estimateGlobeChunkCost(a).bytes*2);
});

test('framebuffer residency accounts native resolution while a smaller resize is pending',async()=>{
  const {createGlobeDeferredSize,estimateGlobeFramebufferBytes}=await import('../../../src/rendering/globe-frame-preservation.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const residency=createRenderResidencyBudget(100000000),owner=createGlobeDeferredSize(()=>{},()=>{},residency);
  const large=estimateGlobeFramebufferBytes(1200,800,2),small=estimateGlobeFramebufferBytes(600,400,1);
  try{
    owner.request(1200,800,2);assert.equal(residency.pressure().protectedBytes,large);
    owner.commit();owner.request(600,400,1);
    assert.equal(residency.pressure().protectedBytes,large,'old framebuffer persists before submission');
    owner.commit();assert.equal(residency.pressure().protectedBytes,small);
    owner.restore();owner.commit();assert.equal(residency.pressure().protectedBytes,small);
  }finally{owner.dispose();assert.equal(residency.pressure().protectedBytes,0);residency.dispose();}
});


test('draw owner masks preserve mixed triangles and forbid bridging fully hidden blocks',async()=>{
  const {buildGlobeSpatialIndex,createGlobeDrawOwnerFilter,createGlobeDrawSelection}=await import('../../../src/rendering/globe-spatial-partition.js');
  const positions=new Float32Array(4*9);for(let i=0;i<4;i++)positions.set([1,0,0,1,.001,0,1,0,.001],i*9);
  const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.from({length:12},(_,i)=>i),
    slots:Uint16Array.of(1,1,1,2,2,2,2,3,2,1,1,1)};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}});
  let revision=0;const hidden=new Set([2]),visibility={revision:()=>revision,visible:slot=>!hidden.has(slot)};
  const parts=[{index,offset:0}],read=createGlobeDrawOwnerFilter(parts,visibility),filter=read();
  assert.deepEqual([...filter.masks[0]],[0,1,1,2,3]);assert.deepEqual(filter.blocked,[1,2]);
  const owner=createGlobeDrawSelection(parts,{visibility,maxGap:512});
  const result=owner.select(()=>true);
  assert.deepEqual(result.ranges,[0,1,2,4]);assert.equal(result.submitted,3);assert.equal(result.extra,0);
  hidden.add(9);revision++;assert.equal(read(),filter);
  hidden.delete(2);revision++;assert.equal(read(),null);
  assert.deepEqual(owner.select(()=>true).ranges,[0,4]);
  const stroke={count:4,points:Float32Array.of(1,0,0,0,0,0,1,.001,0,0,0,0),
    endpointIndices:Uint32Array.of(0,1,0,1,0,1,0,1),ownerGroups:Uint16Array.of(2,2,1,2)};
  hidden.add(2);revision++;
  const lineIndex=buildGlobeSpatialIndex(stroke,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}});
  const lines=createGlobeDrawSelection([{index:lineIndex}],{visibility,maxGap:512});
  assert.deepEqual(lines.select(()=>true).ranges,[2,3]);
});


test('draw selection proofs reuse only valid camera, zoom and owner decisions',async()=>{
  const {buildGlobeSpatialIndex,createGlobeDrawSelection,createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const positions=Float32Array.of(1,0,0,1,.001,0,1,0,.001,-1,0,0,-1,.001,0,-1,0,.001);
  const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.of(0,1,2,3,4,5),slots:Uint16Array.of(1,1,1,2,2,2)};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}});
  let revision=0;const hidden=new Set(),slots=new Map(),visibility={revision:()=>revision,slotRevision:id=>slots.get(id)??0,visible:id=>!hidden.has(id)};
  const parts=[{index}],selection=createGlobeDrawSelection(parts,{visibility,maxGap:512});
  const frame={eye:[3,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],center:[400,300],focal:900};
  const make=(f,pad=0)=>createGlobeRangeCuller(f,800,600,pad);
  const a=selection.select(make(frame));assert.equal(a.reused,false);assert.deepEqual(a.ranges,[0,1]);
  const moved={...frame,eye:[3,.00001,0]};
  const b=selection.select(make(moved));assert.equal(b.reused,true);assert.deepEqual(b.ranges,[0,1]);
  hidden.add(9);slots.set(9,++revision);
  assert.equal(selection.select(make(moved)).reused,true,'unrelated owner change retains the local proof');
  hidden.add(1);slots.set(1,++revision);
  const c=selection.select(make(moved));assert.equal(c.reused,false);assert.deepEqual(c.ranges,[]);
  hidden.delete(1);slots.set(1,++revision);
  assert.deepEqual(selection.select(make(moved)).ranges,[0,1]);
  assert.equal(selection.select(make(moved,5)).reused,false,'stroke width/padding change invalidates the proof');
  const reverse={...frame,eye:[-3,0,0],forward:[1,0,0]};
  const d=selection.select(make(reverse));assert.equal(d.reused,false);assert.deepEqual(d.ranges,[1,2]);
  assert.equal(selection.select(make(reverse),false).submitted,0);
  assert.equal(selection.select(make(reverse),false).reused,true);
  assert.deepEqual(selection.select(make(reverse),true).ranges,[1,2]);
});


test('stroke batch shares compatible material and static quad within one resource',async()=>{
  const THREE=await import('three');
  const {createGlobeStrokeBatch,createGlobeStrokeRangeViews,updateGlobeStrokeRangeViews}=await import('../../../src/rendering/three-globe-strokes.js');
  const {gpuResourceFootprint,disposeGlobeGpuResources}=await import('../../../src/rendering/globe-gpu-resources.js');
  const batch=createGlobeStrokeBatch(THREE,{style:{color:'#123456',width:2},order:3});
  const packet={count:4,endpointIndices:Uint32Array.of(0,1,1,2,2,3,3,4),ownerGroups:Uint16Array.of(1,2,3,4)};
  const points={pointCoordinates:{value:null}},borders={borderVisibility:{value:null}},otherPoints={pointCoordinates:{value:null}};
  const a=batch(packet,points,borders),b=batch({...packet,endpointIndices:packet.endpointIndices.slice()},points,borders),
    c=batch(packet,otherPoints,borders),d=batch(packet,points,undefined);
  assert.equal(a.material,b.material);assert.notEqual(a.material,c.material);assert.notEqual(a.material,d.material);
  for(const mesh of [b,c,d]){
    assert.equal(mesh.geometry.getAttribute('position'),a.geometry.getAttribute('position'));assert.equal(mesh.geometry.index,a.geometry.index);
  }
  const footprint=gpuResourceFootprint([a.geometry,b.geometry]);
  assert.ok(footprint.extraBytes<gpuResourceFootprint([a.geometry]).extraBytes+gpuResourceFootprint([b.geometry]).extraBytes);
  const index={count:4,drawRanges:{starts:Uint32Array.of(0,1,2,3,4)}};
  const views=createGlobeStrokeRangeViews(THREE,a,index),scene=new THREE.Scene(),visible=[],next=[];
  views.setOrder(3,.5);
  updateGlobeStrokeRangeViews(scene,views,[0,1,2,4],visible,next);
  const first=visible[0],last=visible[1];let adds=0,removes=0;
  const add=scene.add.bind(scene),remove=scene.remove.bind(scene);scene.add=mesh=>{adds++;return add(mesh)};scene.remove=mesh=>{removes++;return remove(mesh)};
  assert.equal(updateGlobeStrokeRangeViews(scene,views,[0,1,2,4],visible,next),0);
  assert.equal(adds,0);assert.equal(removes,0);assert.equal(visible[0],first);assert.equal(visible[1],last);
  updateGlobeStrokeRangeViews(scene,views,[0,2,3,4],visible,next);
  assert.equal(adds,1);assert.equal(removes,1);assert.equal(visible[0],first);
  assert.equal(first.geometry.instanceCount,2);assert.equal(first.geometry.getAttribute('endpointIndices').version,0);
  disposeGlobeGpuResources(scene,[...views.views,b,c,d]);assert.equal(scene.children.length,0);
});


test('first GPU preparation uploads immutable storage once before publication and restores render state',async()=>{
  const THREE=await import('three');
  const {createGlobeGpuPreparation}=await import('../../../src/rendering/globe-gpu-resources.js');
  const {createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
  const budget=createGlobeGpuFrameBudget({limits:{createBytes:4096,createOperations:4,maxSingleCreateBytes:4096,uploadBytes:4096,uploadOperations:1,maxSingleUploadBytes:4096}});
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(Float32Array.of(1,0,0,0,1,0,0,0,1),3));
  geometry.setIndex([0,1,2]);geometry.setDrawRange(0,3);
  const mesh=new THREE.Mesh(geometry,new THREE.ShaderMaterial()),parent=new THREE.Scene();parent.add(mesh);mesh.visible=false;
  const texture={image:{data:new Uint8Array(32)}};
  let target=null,draws=0,compiles=0,uploads=0;
  const renderer={autoClear:true,getRenderTarget:()=>target,setRenderTarget:value=>{target=value;},
    initTexture:()=>{uploads++;},compile:(scene)=>{assert.equal(target,null);assert.equal(scene.children[0].material,mesh.material);compiles++;},
    render:scene=>{assert.ok(target);assert.equal(scene.children.length,1);assert.equal(scene.children[0].geometry,geometry);assert.equal(scene.children[0].material.colorWrite,false);draws++;}};
  const prepare=createGlobeGpuPreparation(THREE,{renderer,camera:new THREE.PerspectiveCamera(),gpuFrameBudget:budget});
  budget.beginFrame(1);assert.equal(prepare.prepare(mesh,[texture]),false);assert.equal(uploads,1);assert.equal(draws,0);
  budget.beginFrame(2);assert.equal(prepare.prepare(mesh,[texture]),true);assert.equal(draws,1);assert.equal(compiles,1);
  assert.equal(prepare.prepare(mesh,[texture]),true);assert.equal(draws,1);assert.equal(uploads,1);assert.equal(compiles,1);
  assert.equal(target,null);assert.equal(renderer.autoClear,true);assert.equal(mesh.parent,parent);assert.equal(mesh.visible,false);assert.deepEqual(geometry.drawRange,{start:0,count:3});
  prepare.restore();budget.beginFrame(3);assert.equal(prepare.prepare(mesh,[texture]),false);
  budget.beginFrame(4);assert.equal(prepare.prepare(mesh,[texture]),true);assert.equal(draws,2);assert.equal(uploads,2);
  prepare.dispose();geometry.dispose();mesh.material.dispose();
});


test('large camera changes skip expensive proof collection and unchanged draw ranges keep their identity',async()=>{
  const {buildGlobeSpatialIndex,createGlobeDrawSelection,createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const positions=Float32Array.of(1,0,0,1,.001,0,1,0,.001);
  const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.of(0,1,2),slots:new Uint16Array(3)};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}});
  const frame={eye:[3,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],center:[400,300],focal:900,distance:2};
  const select=createGlobeDrawSelection([{index}]),a=createGlobeRangeCuller(frame,800,600);
  assert.equal(select.select(a).changed,true);
  const move={...frame,eye:[3,.2,0]},b=createGlobeRangeCuller(move,800,600);
  assert.equal(b.shouldTrack(a),false);
  const moved=select.select(b);
  assert.deepEqual(moved.ranges,[0,1]);assert.equal(moved.changed,false);
  assert.equal(select.select(createGlobeRangeCuller(move,800,600)).reused,true);
  const reverse={...frame,eye:[-3,0,0],forward:[1,0,0]};
  const c=select.select(createGlobeRangeCuller(reverse,800,600));assert.equal(c.changed,true);assert.equal(c.submitted,0);
});


test('label spatial rebind preserves candidate geometry and collision hints preserve exact greedy placement',async()=>{
  const {createGlobeLabelSpatialIndex,placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
  const viewport={width:800,height:600},camera=createGlobeCamera({center:[0,0],zoom:6},viewport);
  const labels=Array.from({length:12},(_,i)=>({key:String(i),place:true,priority:100-i,coordinate:[i*.05,0],width:100,height:28,lines:['city']}));
  const index=createGlobeLabelSpatialIndex(labels);
  assert.equal(index.rebind(labels.map(row=>({...row,lines:['renamed']}))),true);
  assert.equal(index.query(()=>true)[0].lines[0],'renamed');
  assert.equal(index.rebind(labels.map(row=>({...row,coordinate:[1,0]}))),false);
  const first=new Map(),second=new Map();
  const layout=placeGlobeLabels(labels,camera,viewport,new Set(),null,null,null,Infinity,{previous:first,next:second});
  const old=new Set(layout.map(row=>row.key)),stats={projectedCandidates:0,collisionComparisons:0,duplicateCollisionSkips:0};
  const expected=placeGlobeLabels(labels,camera,viewport,old);
  const actual=placeGlobeLabels(labels,camera,viewport,old,null,null,stats,Infinity,{previous:second,next:first});
  assert.deepEqual(actual.map(row=>row.key),expected.map(row=>row.key));
  assert.ok(stats.collisionHintHits>0);
});

test('navigation lookahead reuses complete catalogs synchronously and never displaces four visited selections',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0,visible=[0],reads=0;
  const emit=value=>{const sha256='lookahead-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:128};};
  const bounds=[0,0,0,1,1,1],row=id=>({key:id,role:'country',kind:'mesh',bounds,spec:{sha256:id,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:Array.from({length:8},(_,i)=>row(String(i))),border:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
  const prepared={key:'base'},ledger=createRenderResidencyBudget(1_000_000);
  const request=ids=>({key:JSON.stringify(['water',[],ids,[]]),context:physical,historical:[],territorial:ids,physical:[],
    pages:ids.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}))});
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:10000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>{reads++;return payloads.get(spec.sha256);},
    territorialAssets:{createSelection:rows=>rows},physicalAssets:{createDescriptor:()=>({})},
    planner:{catalogRequest:()=>request(visible),navigationMargins:()=>[]},
    readHistory:()=>null,readScene:()=>({generation:1,ready:true,territories:prepared,identity:'water'}),
    onChanged(){},onRequiredError:error=>assert.fail(error),onOptionalError:error=>assert.fail(error),invalidate(){}});
  try{
    const signal=new AbortController().signal;
    for(let i=0;i<5;i++){visible=[i];owner.activate(await owner.prepare(prepared,'water',signal));}
    for(let i=5;i<8;i++)await owner.warmSelection(request([i]),signal,-8,()=>true);
    assert.equal(owner.stats().standbySelections,6);assert.equal(owner.stats().speculativeSelections,2);
    assert.deepEqual(owner.active.territorial,[4],'speculation cannot change the active catalog');
    const count=reads;
    visible=[0];assert.deepEqual(owner.ensure(prepared,'water').territorial,[0]);
    visible=[7];assert.deepEqual(owner.ensure(prepared,'water').territorial,[7]);
    assert.equal(reads,count);assert.equal(owner.stats().synchronousStandbyHits,2);
  }finally{owner.dispose();ledger.dispose();}
});

test('concurrent catalog consumers share descriptor assembly and cancellation is consumer-local',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0,reads=0,assemblies=0;
  const emit=value=>{const sha256='shared-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:128};};
  const bounds=[0,0,0,1,1,1],row=id=>({key:id,role:'country',kind:'mesh',bounds,spec:{sha256:id,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('a'),row('b')],border:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
  const gates=[Promise.withResolvers(),Promise.withResolvers()],ledger=createRenderResidencyBudget(1_000_000),prepared={key:'base'};
  const request=id=>({key:JSON.stringify(['water',[],[id],[]]),context:physical,historical:[],territorial:[id],physical:[],
    pages:[{kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}]});
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:10000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>{reads++;await gates[territorialCatalog.pages.findIndex(p=>p.spec.sha256===spec.sha256)].promise;return payloads.get(spec.sha256);},
    territorialAssets:{createSelection:rows=>{assemblies++;return rows;}},physicalAssets:{createDescriptor:()=>({})},
    planner:{catalogRequest:()=>request(0),navigationMargins:()=>[]},readHistory:()=>null,
    readScene:()=>({generation:1,ready:true,territories:prepared,identity:'water'}),onChanged(){},
    onRequiredError:error=>assert.fail(error),onOptionalError:error=>assert.fail(error),invalidate(){}});
  try{
    const a=new AbortController(),b=new AbortController();
    const x=owner.warmSelection(request(0),a.signal,-8,()=>true);
    const y=owner.prefetch(request(0),b.signal,25);
    gates[0].resolve();const [first,second]=await Promise.all([x,y]);
    assert.equal(first,second);assert.equal(reads,1);assert.equal(assemblies,1);
    const c=new AbortController(),d=new AbortController();
    const abandoned=owner.prefetch(request(1),c.signal,5);
    const surviving=owner.prefetch(request(1),d.signal,25);
    c.abort();gates[1].resolve();await assert.rejects(abandoned,{name:'AbortError'});
    assert.deepEqual((await surviving).territorial,[1]);assert.equal(reads,2);assert.equal(assemblies,2);
    assert.equal(owner.stats().joinedSelections,2);assert.equal(owner.stats().pendingSelectionBuilds,0);
  }finally{for(const gate of gates)gate.resolve();owner.dispose();ledger.dispose();}
});


test('complete cached LOD pairs advance synchronously; incomplete pairs do not replace the published world',async()=>{
  const {createGlobeSceneGeometry}=await import('../../../src/rendering/globe-scene-geometry.js');
  const {createGlobeChunkAssets,globeChunkPlanKey}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const {createGlobePhysicalAssets}=await import('../../../src/rendering/three-globe-physical.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const ledger=createRenderResidencyBudget(32*1024*1024),state={timelineCursor:'2026-11'},baseTerritories={key:'base',slots:[],view:null},requestsMap=new Map();
  const bounds=[-.8,-.1,-.1,-.6,.1,.1],physicalSpec={identity:'water',waters:[]};
  const countries=[0,1,2].map(lod=>({key:'country-'+lod,role:'country',kind:'mesh',lod,bounds,spec:{sha256:'country-'+lod,decodedBytes:100}}));
  const lakes=[0,1,2].map(lod=>({key:'lake-'+lod,role:'lake',kind:'mesh',lod,minZoom:0,bounds,spec:{sha256:'lake-'+lod,decodedBytes:100}}));
  const loads=[],loadMesh=async spec=>{loads.push(spec.sha256);return {packet:new Uint8Array(16)};};
  const territorialAssets=createGlobeChunkAssets(countries,{loadMesh,residency:ledger}),physicalAssets=createGlobePhysicalAssets({loadMesh,residency:ledger});
  const source=physicalAssets.createDescriptor(physicalSpec,lakes);
  const admit=lod=>{const target={lod,base:territorialAssets.plan(()=>true,()=>true,lod),physical:physicalAssets.plan(source,{zoom:4,lod}),
    context:'base|'+lod+'|1|1',selection:{}};return {...target,guard:target,margin:target};};
  const noop=()=>{};let admission=admit(0),ready=false;
  const requests={startRequest(name){const previous=requestsMap.get(name),controller=new AbortController();requestsMap.set(name,controller);
      if(previous)queueMicrotask(()=>previous.abort());return controller;},
    requestCurrent:(name,controller)=>requestsMap.get(name)===controller&&!controller.signal.aborted,
    finishRequest:(name,controller)=>{if(requestsMap.get(name)===controller)requestsMap.delete(name);},
    cancelRequest:name=>{requestsMap.get(name)?.abort();requestsMap.delete(name);},get:name=>requestsMap.get(name)};
  const geometry=createGlobeSceneGeometry({state,history:{baseTerritories,refs:[],requireTerritorial:async()=>baseTerritories,requirePhysical:async()=> 'water'},
    physicalResources:{physicalSourceIdentityAtMonth:()=> 'water',physicalSourceIdentity:'water'},
    territorialAssets,physicalAssets,planner:{admitView:()=>admission,basePlanKey:globeChunkPlanKey,currentGeometryLod:()=>admission.lod,
      territorialContext:()=>admission.context,territorialPlan:()=>admission.base,physicalPlan:()=>admission.physical,activeCost:()=>({})},
    catalog:{prepare:async()=>({}),activate:noop},requests,viewFailures:{clear:noop,allow:()=>true,fail:()=> 'required'},
    paint:{markCountryRoles:noop,markHydroInputs:noop,markCountryBase:noop,pendingCountrySlots:()=>0,markHydroRoles:noop,markHydroStyle:noop},
    labelContent:{invalidate:noop,pendingCountrySlots:()=>0},initialize:async()=>true,readGeneration:()=>1,isDisposed:()=>false,
    readFrame:()=>({ready,acceptedTerritories:baseTerritories,publishedMonth:state.timelineCursor,lastAdmission:admission}),
    cancelNeighborPrefetch:noop,recoverGeometryPressure:()=>false,failMapPreparation:assert.fail,reportOptionalError:assert.fail,invalidate:noop,
    onPickingChanged:noop,onRetentionChanged:noop});
  const publish=first=>geometry.publish({basePrepared:geometry.basePrepared,physical:geometry.physical},first);
  try{
    await geometry.setTerritorialFeatures([]);publish(true);ready=true;
    const oldBase=geometry.publishedBase,oldPhysical=geometry.publishedPhysical;
    admission=admit(1);
    await territorialAssets.warm(admission.base,{claim:()=>true});
    await physicalAssets.warm(admission.physical,{claim:()=>true});
    const count=loads.length;
    assert.equal(geometry.ensureViewportGeometry(admission,null),true);
    assert.equal(geometry.navigationRequestStats().synchronousLodPairs,1);
    assert.equal(geometry.pendingView,null);assert.equal(loads.length,count);
    assert.equal(geometry.physical.plan.lod,1);assert.equal(geometry.publishedBase,oldBase);assert.equal(geometry.publishedPhysical,oldPhysical);
    assert.equal(territorialAssets.stats().speculativePromotions,1);assert.equal(physicalAssets.stats().speculativePromotions,1);
    publish(false);const accepted=geometry.publishedPhysical;
    admission=admit(2);await territorialAssets.warm(admission.base,{claim:()=>true});
    assert.equal(geometry.ensureViewportGeometry(admission,null),false);
    assert.equal(geometry.publishedPhysical,accepted);assert.equal(geometry.physical,accepted);
    assert.ok(geometry.pendingView);
    for(let i=0;i<100;i++)await Promise.resolve();
    assert.equal(geometry.physical.plan.lod,2);
  }finally{for(const controller of requestsMap.values())controller.abort();geometry.dispose();territorialAssets.dispose();physicalAssets.dispose();ledger.dispose();}
});


test('required catalog selection starts geometry immediately and reuses decoded pages and independent sources',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0,reads=0,territoryBuilds=0,physicalBuilds=0,marginProbes=0;
  const emit=value=>{const sha256='lod-page-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:256};};
  const bounds=[0,0,0,1,1,1],row=(key,role)=>({key,role,kind:'mesh',bounds,...(role==='water'?{id:'sea'}:{}),spec:{sha256:key,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('a','country'),row('b','country'),row('c','country')],border:[]},undefined,emit,{maxRows:1});
  const physical={identity:'world',waters:[{id:'sea'}],catalog:partitionGlobeSpatialCatalog({water:[row('x','water'),row('y','water')],lake:[]},undefined,emit,{maxRows:1})};
  const request=(territorial,physicalIds)=>({key:JSON.stringify(['world',[],territorial,physicalIds]),context:physical,historical:[],territorial,physical:physicalIds,
    pages:[...territorial.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec})),...physicalIds.map(id=>({kind:'spatial-catalog-page',id,spec:physical.catalog.pages[id].spec}))]});
  let wanted=request([0],[0]);const prepared={key:'base'},ledger=createRenderResidencyBudget(2_000_000),callbacks=[],errors=[];
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:100000,totalRenderBytes:2000000},
    residency:ledger,load:async spec=>{reads++;if(!payloads.has(spec.sha256))throw Error('Catalog page unavailable');return payloads.get(spec.sha256);},
    territorialAssets:{createSelection:rows=>{territoryBuilds++;return {rows};}},physicalAssets:{createDescriptor:(_spec,rows)=>{physicalBuilds++;return {rows};}},
    planner:{catalogRequest:(_p,_id,_visibility,margin)=>{if(margin)marginProbes++;return wanted;},navigationMargins:()=>[256]},
    readHistory:()=>null,readScene:()=>({generation:1,ready:true,territories:prepared,identity:'world'}),
    onChanged(){},onRequiredReady:selection=>callbacks.push([selection.key,owner.active===selection]),
    onRequiredError:error=>errors.push(error),onOptionalError:error=>errors.push(error),invalidate(){}});
  const settle=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
  try{
    owner.activate(await owner.prepare(prepared,'world',new AbortController().signal));
    const first=owner.active;assert.equal(reads,2);
    wanted=request([1],[0]);assert.equal(owner.ensure(prepared,'world'),null);
    assert.equal(marginProbes,0);assert.equal(owner.ensure(prepared,'world'),null);assert.equal(marginProbes,0);
    await settle();const second=owner.active;
    assert.equal(second.physicalSource,first.physicalSource);assert.equal(physicalBuilds,1);
    assert.equal(reads,3);assert.deepEqual(callbacks,[[wanted.key,true]]);
    wanted=request([1],[1]);assert.equal(owner.ensure(prepared,'world'),null);await settle();
    assert.equal(owner.active.territorialSource,second.territorialSource);assert.equal(territoryBuilds,2);assert.equal(reads,4);
    const latestPhysical=owner.active.physicalSource;
    wanted=request([0,1],[1]);
    const direct=owner.ensure(prepared,'world');
    assert.equal(owner.active,direct);assert.equal(direct.key,wanted.key);assert.equal(reads,4);
    assert.equal(direct.physicalSource,latestPhysical);
    assert.deepEqual(direct.territorialSource.rows.map(row=>row.key),['a','b']);
    assert.equal(callbacks.length,2,'only asynchronous mandatory activation calls eager geometry');
    assert.equal(owner.stats().synchronousPageSelections,1);
    assert.ok(owner.stats().normalizedPageHits>=2);
    assert.ok(owner.stats().reusedPhysicalSources>=2);
    assert.equal(owner.stats().reusedTerritorialSources,1);
    // The active territorial source still covers both pages after their raw
    // payloads are evicted. Only the two cold physical pages are needed.
    ledger.reclaim(ledger.pressure().byteBudget);
    assert.equal(owner.stats().cache.entries,0);
    payloads.delete(territorialCatalog.pages[0].spec.sha256);
    payloads.delete(territorialCatalog.pages[1].spec.sha256);
    wanted=request([0,1],[0,1]);
    assert.equal(owner.ensure(prepared,'world'),null);await settle();
    assert.equal(owner.active.key,wanted.key);
    assert.equal(owner.active.territorialSource,direct.territorialSource);
    assert.equal(reads,6);
    assert.deepEqual(errors,[]);
  }finally{owner.dispose();ledger.dispose();}
});

test('catalog memoization does not bypass validation of a different directory or overlapping rows',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0;
  const emit=value=>{const sha256='validated-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:256};};
  const bounds=[0,0,0,1,1,1],row=(key,role)=>({key,role,kind:'mesh',bounds,...(role==='water'?{id:'sea'}:{}),spec:{sha256:key,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('same','country'),row('same','country')],border:[]},undefined,emit,{maxRows:1});
  const catalog=partitionGlobeSpatialCatalog({water:[row('water','water')],lake:[]},undefined,emit,{maxRows:1});
  const physical={identity:'world',waters:[{id:'sea'}],catalog};
  const invalid={...physical,identity:'other',catalog:{...catalog,pages:[{...catalog.pages[0],bounds:[0,0,0,2,1,1]}]}};
  const request=(ids,context)=>({key:JSON.stringify([context.identity,[],ids,[0]]),context,historical:[],territorial:ids,physical:[0],
    pages:[...ids.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec})),{kind:'spatial-catalog-page',id:0,spec:context.catalog.pages[0].spec}]});
  const prepared={key:'base'},ledger=createRenderResidencyBudget(1_000_000);
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:100000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>payloads.get(spec.sha256),territorialAssets:{createSelection:rows=>({rows})},physicalAssets:{createDescriptor:(_s,rows)=>({rows})},
    planner:{catalogRequest:()=>request([0],physical),navigationMargins:()=>[]},readHistory:()=>null,
    readScene:()=>({generation:1,ready:true,territories:prepared,identity:'world'}),onChanged(){},onRequiredError:assert.fail,onOptionalError:assert.fail,invalidate(){}});
  try{
    const signal=new AbortController().signal;
    owner.activate(await owner.prepare(prepared,'world',signal));
    await owner.warmSelection(request([1],physical),signal,-8,()=>true);
    await assert.rejects(owner.prefetch(request([0,1],physical),signal,25),/Duplicate spatial catalog row/);
    await assert.rejects(owner.prefetch(request([0],invalid),signal,25),/Spatial catalog page bounds mismatch/);
    assert.equal(owner.active.context,physical);
  }finally{owner.dispose();ledger.dispose();}
});

test('mixed cached and cold geometry rows await only the missing reads and preserve metadata and painter order',async()=>{
  const {prepareGlobeChunkRows}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const gate=Promise.withResolvers(),controller=new AbortController(),read=[],claims=[],hits=[];
  const rows=[{key:'a',kind:'mesh',owner:7},{key:'b',kind:'stroke',owner:9},{key:'c',kind:'mesh',owner:11}];
  const a={value:'cached a'},c={value:'cached c'},b={value:'cold b'};
  const options={signal:controller.signal,priority:20,peek:row=>row.key==='a'?a:row.key==='c'?c:undefined,
    claimReady:row=>{claims.push(row.key);return true;},read:row=>{read.push(row.key);return gate.promise;},
    onReadyHit:()=>hits.push(true)};
  const prepared=prepareGlobeChunkRows(rows,options);
  assert.deepEqual(read,['b']);assert.deepEqual(claims,['a','c']);assert.equal(hits.length,2);
  gate.resolve(b);assert.deepEqual(await prepared,[{...rows[0],mesh:a},{...rows[1],packet:b},{...rows[2],mesh:c}]);
  const aborted=new AbortController();aborted.abort();
  await assert.rejects(prepareGlobeChunkRows(rows,{...options,signal:aborted.signal}),{name:'AbortError'});
});


test('published packet visit marks follow cache residency and do not pin evicted packets',async()=>{
  const {createRenderPacketCache}=await import('../../../src/rendering/render-cache-budget.js');
  const cache=createRenderPacketCache({byteBudget:16,entryLimit:1});
  try{
    await cache.read('a',async()=>new Uint8Array(8));
    assert.equal(cache.wasPublishedBefore('a',1),false);
    assert.equal(cache.markPublished('a',0),true);
    assert.equal(cache.wasPublishedBefore('a',0),false);
    assert.equal(cache.wasPublishedBefore('a',1),true);
    assert.equal(cache.markPublished('a',2),false);
    assert.equal(cache.wasPublishedBefore('a',1),true);
    await cache.read('b',async()=>new Uint8Array(8));
    assert.equal(cache.wasPublishedBefore('a',10),false);
    await cache.read('a',async()=>new Uint8Array(8));
    assert.equal(cache.wasPublishedBefore('a',10),false);
  }finally{cache.dispose();}
});

test('visited exact geometry restores synchronously within the same LOD and never fetches a cold optional margin',async()=>{
  const {createGlobeSceneGeometry}=await import('../../../src/rendering/globe-scene-geometry.js');
  const {createGlobeChunkAssets,globeChunkPlanKey}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const {createGlobePhysicalAssets}=await import('../../../src/rendering/three-globe-physical.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const ledger=createRenderResidencyBudget(32*1024*1024),state={timelineCursor:'2026-11'},baseTerritories={key:'base',slots:[],view:null},requestsMap=new Map();
  const bounds=[-.8,-.1,-.1,-.6,.1,.1],physicalSpec={identity:'water',waters:[]};
  const countries=['a','b','c','d'].map(key=>({key,role:'country',kind:'mesh',lod:1,bounds,spec:{sha256:key,decodedBytes:100}}));
  const lakes=[{key:'lake',role:'lake',kind:'mesh',lod:1,minZoom:0,bounds,spec:{sha256:'lake',decodedBytes:100}}];
  const loads=[],loadMesh=async spec=>{loads.push(spec.sha256);return {packet:new Uint8Array(16)};};
  const territorialAssets=createGlobeChunkAssets(countries,{loadMesh,residency:ledger}),physicalAssets=createGlobePhysicalAssets({loadMesh,residency:ledger});
  const source=physicalAssets.createDescriptor(physicalSpec,lakes);
  const planFor=keys=>({lod:1,base:territorialAssets.plan(()=>true,row=>keys.includes(row.key),1),physical:physicalAssets.plan(source,{zoom:4,lod:1}),context:'base|1|1|1',selection:{}});
  const admit=(keys,margin=keys)=>{const exact=planFor(keys),padded=planFor(margin);return {...exact,guard:padded,margin:padded};};
  const noop=()=>{};let admission=admit(['a']),ready=false,epoch=0;
  const requests={startRequest(name){const previous=requestsMap.get(name),controller=new AbortController();requestsMap.set(name,controller);
      if(previous)queueMicrotask(()=>previous.abort());return controller;},
    requestCurrent:(name,controller)=>requestsMap.get(name)===controller&&!controller.signal.aborted,
    finishRequest:(name,controller)=>{if(requestsMap.get(name)===controller)requestsMap.delete(name);},
    cancelRequest:name=>{requestsMap.get(name)?.abort();requestsMap.delete(name);},get:name=>requestsMap.get(name)};
  const geometry=createGlobeSceneGeometry({state,history:{baseTerritories,refs:[],requireTerritorial:async()=>baseTerritories,requirePhysical:async()=> 'water'},
    physicalResources:{physicalSourceIdentityAtMonth:()=> 'water',physicalSourceIdentity:'water'},
    territorialAssets,physicalAssets,planner:{admitView:()=>admission,basePlanKey:globeChunkPlanKey,currentGeometryLod:()=>admission.lod,
      territorialContext:()=>admission.context,territorialPlan:()=>admission.base,physicalPlan:()=>admission.physical,activeCost:()=>({})},
    catalog:{prepare:async()=>({}),activate:noop},requests,viewFailures:{clear:noop,allow:()=>true,fail:()=> 'required'},
    paint:{markCountryRoles:noop,markHydroInputs:noop,markCountryBase:noop,pendingCountrySlots:()=>0,markHydroRoles:noop,markHydroStyle:noop},
    labelContent:{invalidate:noop,pendingCountrySlots:()=>0},initialize:async()=>true,readGeneration:()=>1,isDisposed:()=>false,readVisitEpoch:()=>epoch,
    readFrame:()=>({ready,acceptedTerritories:baseTerritories,publishedMonth:state.timelineCursor,lastAdmission:admission}),
    cancelNeighborPrefetch:noop,recoverGeometryPressure:()=>false,failMapPreparation:assert.fail,reportOptionalError:assert.fail,invalidate:noop,
    onPickingChanged:noop,onRetentionChanged:noop});
  const publish=first=>geometry.publish({basePrepared:geometry.basePrepared,physical:geometry.physical},first);
  const settle=async()=>{for(let i=0;i<100;i++)await Promise.resolve();};
  try{
    await geometry.setTerritorialFeatures([]);publish(true);ready=true;
    assert.equal(geometry.isRevisitCoverage(admission),false);
    assert.equal(geometry.hasPublishedLod(1),true);assert.equal(geometry.hasPublishedLod(2),false);
    epoch=1;assert.equal(geometry.isRevisitCoverage(admission),true);
    admission=admit(['b']);assert.equal(geometry.isRevisitCoverage(admission),false);
    assert.equal(geometry.ensureViewportGeometry(admission,null,{cacheOnlyMargins:true}),false,'mandatory missing data is never suppressed');
    await settle();publish(false);
    assert.equal(geometry.isRevisitCoverage(admission),false,'first arrival in the current gesture remains eligible for cold refinement');
    epoch=2;admission=admit(['a'],['a','c']);
    assert.equal(geometry.isRevisitCoverage(admission),true);
    const count=loads.length;
    assert.equal(geometry.ensureViewportGeometry(admission,null,{cacheOnlyMargins:true}),true);
    assert.equal(geometry.navigationRequestStats().synchronousRevisitPairs,1);
    assert.equal(loads.length,count);assert.deepEqual(geometry.basePrepared.plan.map(row=>row.key),['a']);
    publish(false);
    assert.equal(geometry.ensureViewportGeometry(admission,null,{cacheOnlyMargins:true}),true);
    await settle();
    assert.equal(loads.length,count);assert.equal(geometry.pendingView,null);
    assert.equal(geometry.navigationRequestStats().revisitMarginSkips,1);
    await territorialAssets.warm(admission.margin.base,{claim:()=>true});
    const warmed=loads.length;
    assert.equal(geometry.ensureViewportGeometry(admission,null,{cacheOnlyMargins:true}),true);
    assert.equal(geometry.navigationRequestStats().cachedMarginPairs,1);
    assert.deepEqual(geometry.basePrepared.plan.map(row=>row.key),['a','c']);assert.equal(loads.length,warmed);
    publish(false);
    admission=admit(['d']);
    assert.equal(geometry.isRevisitCoverage(admission),false);
    assert.equal(geometry.ensureViewportGeometry(admission,null,{cacheOnlyMargins:true}),false);
    await settle();assert.deepEqual(geometry.basePrepared.plan.map(row=>row.key),['d']);
    assert.equal(loads.at(-1),'d');
  }finally{for(const controller of requestsMap.values())controller.abort();geometry.dispose();territorialAssets.dispose();physicalAssets.dispose();ledger.dispose();}
});

test('catalog revisit uses cached guard coverage without new reads, but always requests missing mandatory pages',async()=>{
  const {createGlobeCatalogReader}=await import('../../../src/rendering/globe-catalog-reader.js');
  const {partitionGlobeSpatialCatalog}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const {partitionGlobePhysicalCatalog}=await import('../../../src/rendering/globe-physical-catalog.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const payloads=new Map();let serial=0;const reads=[];
  const emit=value=>{const sha256='revisit-page-'+(++serial);payloads.set(sha256,value);return {sha256,decodedBytes:256};};
  const row=key=>({key,role:'country',kind:'mesh',bounds:[0,0,0,1,1,1],spec:{sha256:key,decodedBytes:32}});
  const territorialCatalog=partitionGlobeSpatialCatalog({country:['a','b','c'].map(row),border:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[]},undefined,emit);
  const request=ids=>({key:JSON.stringify(['water',[],ids,[]]),context:physical,historical:[],territorial:ids,physical:[],
    pages:ids.map(id=>({kind:'spatial-catalog-page',id,spec:territorialCatalog.pages[id].spec}))});
  let exact=[0],padded=[0,1];const prepared={key:'base'},ledger=createRenderResidencyBudget(1_000_000);
  const owner=createGlobeCatalogReader({spec:{territorialCatalog},cacheBudget:{neighborBytes:100000,totalRenderBytes:1000000},
    residency:ledger,load:async spec=>{reads.push(spec.sha256);return payloads.get(spec.sha256);},
    territorialAssets:{createSelection:rows=>({rows})},physicalAssets:{createDescriptor:()=>({})},
    planner:{catalogRequest:(_p,_id,_visibility,margin)=>request(margin?padded:exact),navigationMargins:()=>[256]},
    readHistory:()=>null,readScene:()=>({generation:1,ready:true,territories:prepared,identity:'water'}),
    onChanged(){},onRequiredError:assert.fail,onOptionalError:assert.fail,invalidate(){}});
  const signal=new AbortController().signal,policy={cacheOnlyMargin:()=>true};
  try{
    owner.activate(await owner.prepare(prepared,'water',signal));assert.equal(reads.length,1);
    assert.deepEqual(owner.ensure(prepared,'water',{requiredOnly:true}).territorial,[0]);assert.equal(owner.pending,null);
    for(let i=0;i<4;i++)assert.deepEqual(owner.ensure(prepared,'water',policy).territorial,[0]);
    assert.equal(owner.pending,null);assert.equal(reads.length,1);assert.equal(owner.stats().revisitMarginSkips,4);
    assert.equal(owner.warmCachedSelection(request([2])),null);assert.equal(reads.length,1);
    await owner.warmSelection(request([0,1]),signal,-8,()=>true);
    const count=reads.length;
    assert.deepEqual(owner.ensure(prepared,'water',policy).territorial,[0,1]);
    assert.equal(owner.stats().cachedMarginHits,1);assert.equal(reads.length,count);
    assert.equal(owner.warmCachedSelection(request([0,1])),owner.active);
    exact=padded=[2];
    assert.equal(owner.ensure(prepared,'water',policy),null);
    for(let i=0;i<100;i++)await Promise.resolve();
    assert.deepEqual(owner.active.territorial,[2]);assert.equal(reads.length,count+1);
    await owner.warmSelection(request([1,2]),signal,1,()=>true);
    padded=[0,1,2];
    assert.deepEqual(owner.ensure(prepared,'water').territorial,[1,2],
      'use the completed inner margin immediately while the outer margin is prepared');
  }finally{owner.dispose();ledger.dispose();}
});

test('plane-specific clearance ignores motion of unrelated frustum edges',async()=>{
  const {createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const frame={eye:[3,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],center:[200,300],focal:900,distance:2};
  const near=[.9,.4665,0,.900001,.466501,.000001];
  const outside=[.9,.467,0,.900001,.467001,.000001];
  const proof=createGlobeRangeCuller(frame,400,600,0,{track:true});
  assert.equal(proof(near),true);assert.equal(proof.contains(near),true);
  assert.equal(proof(outside),false);
  const vertical={...frame,center:[200,310]},next=createGlobeRangeCuller(vertical,400,600);
  assert.equal(proof.stableAgainst(next),true);
  assert.equal(proof.stableFor(vertical,400,600),true);
  assert.equal(next(near),true);assert.equal(next.contains(near),true);assert.equal(next(outside),false);
  const horizontal={...frame,center:[201,300]};
  assert.equal(proof.stableFor(horizontal,400,600),false);
});
test('large draw batches recheck only invalidated regions without changing exact submitted ranges',async()=>{
  const {buildGlobeSpatialIndex,createGlobeDrawSelection,createGlobeRangeCuller,appendGlobeVisibleDrawRanges,mergeGlobeDrawGaps}
    =await import('../../../src/rendering/globe-spatial-partition.js');
  const positions=new Float32Array(64*9);
  for(let i=0;i<64;i++){
    const [x,y]=i<8?[.9,.4665]:i>=56?[-1,0]:[1,0];
    positions.set([x,y,0,x,y+1e-6,0,x,y,1e-6],i*9);
  }
  const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.from({length:192},(_,i)=>i),
    slots:Uint16Array.from({length:192},(_,i)=>Math.floor(i/3))};
  const index=buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}});
  const frame={eye:[3,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],center:[200,300],focal:900,distance:2};
  const select=createGlobeDrawSelection([{index}],{maxGap:2});
  assert.ok(select.cacheBytes>0);
  const verify=(f,padding=0)=>{
    const cull=createGlobeRangeCuller(f,400,600,padding),expected=[];
    appendGlobeVisibleDrawRanges(index,cull,expected);
    const merged=mergeGlobeDrawGaps(expected,2);
    const actual=select.select(cull);
    assert.deepEqual(actual.ranges,expected);assert.equal(actual.submitted,merged.submitted);
    assert.equal(actual.extra,merged.extra);assert.equal(actual.savedDraws,merged.savedDraws);
    return {...actual,ranges:[...actual.ranges]};
  };
  const a=verify(frame);assert.equal(a.recomputedRegions,8);assert.deepEqual(a.ranges,[0,56]);
  const moved={...frame,center:[200.5,300]},b=verify(moved);
  assert.deepEqual(b.ranges,[8,56]);assert.equal(b.recomputedRegions,1);assert.equal(b.reusedRegions,7);
  const stable=verify({...moved,center:[200.51,300]});assert.equal(stable.reused,true);
  assert.equal(stable.recomputedRegions,0);assert.equal(stable.changed,false);
  verify(moved,2);verify({...frame,eye:[-3,0,0],forward:[1,0,0]},2);
  assert.equal(select.select(createGlobeRangeCuller(frame,400,600),false).submitted,0);
  verify(frame);
});
test('combined draw regions preserve global hidden-owner gaps and match full exact planning',async()=>{
  const {buildGlobeSpatialIndex,createGlobeDrawSelection,createGlobeDrawOwnerFilter,createGlobeRangeCuller,
    appendGlobeVisibleDrawRanges,mergeGlobeDrawGaps}=await import('../../../src/rendering/globe-spatial-partition.js');
  const parts=Array.from({length:16},(_,part)=>{
    const positions=new Float32Array(4*9);
    for(let i=0;i<4;i++){const [x,y]=part===0?[.9,.4665]:[1,0];positions.set([x,y,0,x,y+1e-6,0,x,y,1e-6],i*9);}
    const packet={positions,residuals:new Float32Array(positions.length),indices:Uint32Array.from({length:12},(_,i)=>i),
      slots:Uint16Array.from({length:12},(_,i)=>part*4+Math.floor(i/3))};
    return {index:buildGlobeSpatialIndex(packet,{drawPolicy:{maxPrimitives:1,minPrimitives:1,maxSpan:.025}}),offset:part*4};
  });
  let revision=0;const hidden=new Set([7,8]),visibility={revision:()=>revision,visible:slot=>!hidden.has(slot)};
  const readFilter=createGlobeDrawOwnerFilter(parts,visibility),select=createGlobeDrawSelection(parts,{visibility,maxGap:4});
  const frame={eye:[3,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],center:[200,300],focal:900,distance:2};
  for(const [i,center] of [[0,[200,300]],[1,[200.5,300]],[2,[200.6,300]],[3,[200,300]]]){
    if(i===2){hidden.delete(7);hidden.add(9);revision++;}
    const cull=createGlobeRangeCuller({...frame,center},400,600),filter=readFilter(),expected=[];
    for(let j=0;j<parts.length;j++)appendGlobeVisibleDrawRanges(parts[j].index,cull,expected,parts[j].offset,filter?.masks[j]??null);
    const merged=mergeGlobeDrawGaps(expected,4,1/4,filter?.canMerge);
    const result=select.select(cull);
    assert.deepEqual(result.ranges,expected);assert.equal(result.submitted,merged.submitted);
    for(const slot of hidden)for(let j=0;j<result.ranges.length;j+=2)
      assert.ok(slot<result.ranges[j]||slot>=result.ranges[j+1]);
    if(i===1){assert.equal(result.recomputedRegions,1);assert.equal(result.reusedRegions,7);}
  }
});
