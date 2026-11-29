import test from 'node:test';
import assert from 'node:assert/strict';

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

test('draw compaction writes only changed destination mappings and merges adjacent ranges',async()=>{
 const {planGlobeCompactionUpdates,mergeGlobeDrawRanges}=await import('../../../src/rendering/globe-draw-compaction.js');
 const old=Uint32Array.of(0,4,8,12),next=Uint32Array.of(0,4,9,12);
 assert.deepEqual(planGlobeCompactionUpdates(next,old),[{first:9,end:12,offset:4}]);
 assert.deepEqual(planGlobeCompactionUpdates(old,old),[]);
 assert.deepEqual(planGlobeCompactionUpdates(Uint32Array.of(0,3),old),[]);
 const merged=mergeGlobeDrawRanges([{ranges:Uint32Array.of(0,4),offset:0},{ranges:Uint32Array.of(0,2),offset:4}]);
 assert.deepEqual([...merged.ranges],[0,6]);assert.equal(merged.count,6);
});

test('residency ledger refreshes only invalidated owners and evicts independent standby chunks',async()=>{
 const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const ledger=createRenderResidencyBudget(40,{groups:{outlineChunk:{byteBudget:8,entryLimit:1,standbyOnly:true}}});
 const shared=new ArrayBuffer(16),base={},chunk={};
 let reads=0,evictions=0;
 const refresh=ledger.register(()=>{reads++;return [{key:'base',buffers:new Set([shared]),protected:true}]});
 ledger.set(base,{buffers:new Set([shared]),protected:true,extraBytes:4});
 ledger.trim();ledger.trim();assert.equal(reads,1);
 ledger.set(chunk,{buffers:new Set([new ArrayBuffer(12)]),protected:false,groups:['outlineChunk'],lastUsed:0,evict:()=>{evictions++;}});
 assert.equal(ledger.trim().residentBytes,20);assert.equal(evictions,1);
 refresh();ledger.trim();assert.equal(reads,2);ledger.dispose();
});

test('packet worker count and speculative gate preserve foreground capacity',async()=>{
 const {globePacketWorkerCount}=await import('../../../src/rendering/globe-packet-tasks.js');
 const {createRenderLoadGate}=await import('../../../src/rendering/render-cache-budget.js');
 assert.equal(globePacketWorkerCount({deviceMemory:2,hardwareConcurrency:8}),1);
 assert.equal(globePacketWorkerCount({deviceMemory:4,hardwareConcurrency:4}),2);
 assert.equal(globePacketWorkerCount({deviceMemory:8,hardwareConcurrency:8}),3);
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

test('globe paint owner keeps accepted visibility snapshots and isolates hydro-only updates',async()=>{
 const {createGlobePaintState}=await import('../../../src/rendering/globe-paint-state.js');
 const state={layerPresentation:{},layerVisibility:{}},refs=[{id:'a',key:'territorial:a'}];
 const features=new Map([['a',{color:'#123456'}]]),activeSlots=new Set([0]),activeSlotByKey=new Map([['territorial:a',0]]);
 let visible=true;
 const calls=[];
 const palette={defaultLand:'#aaa',ocean:'#bbb'};
 const owner=createGlobePaintState({state,refs,hydroSlots:new Map(),readPalette:()=>palette,
  territorialColor:row=>row.color,objectRefVisible:()=>visible,highlightCandidates:()=>[],
  onPickingChanged:()=>{},onOutlineRolesChanged:()=>{}});
 const surface={setPalette(){},setCountryPaint:()=>calls.push('country'),setHydroPaint:()=>calls.push('hydro'),setLayerVisibility(){}};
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
  endpointIndices:Uint32Array.of(0,1),widths:Float32Array.of(1),ownerGroups:new Uint16Array(0)});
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
 const {groupGlobeGpuMeshes,combineGlobeDrawMeshes,globeDrawBlockSize,splitGlobeDrawRanges,globeDrawGroups}=await import('../../../src/rendering/globe-draw-compaction.js');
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
 assert.equal(globeDrawBlockSize(65_536),65_536);
 assert.equal(globeDrawBlockSize(131_072),65_536);
 assert.equal(globeDrawBlockSize(262_144),131_072);
 const blocks=splitGlobeDrawRanges(Uint32Array.of(0,131_072),131_072);
 assert.equal(blocks.length,2);
 const positioned=blocks.map((row,index)=>({...row,offset:index*65_536}));
 assert.equal(globeDrawGroups(positioned).length,1);
});


test('geometry admission uses one memory allowance instead of independent primitive caps',async()=>{
 const {chooseGlobeActivePlan,emptyGlobeCost}=await import('../../../src/rendering/globe-active-budget.js');
 const limits={bytes:1000,labelCandidates:64},visited=[];
 const build=lod=>{
  visited.push(lod);
  return {base:{lod},physical:{lod},cost:{...emptyGlobeCost(),triangles:2_500_000,segments:900_000,drawCalls:1500,bytes:[200,400,800][lod]},transitionBytes:[300,500,900][lod]};
 };
 const chosen=chooseGlobeActivePlan({requestedLod:2,limits,build});
 assert.equal(chosen.lod,2);assert.equal(chosen.memoryOverBudget,false);assert.deepEqual(visited,[2]);
 visited.length=0;
 const fallback=chooseGlobeActivePlan({requestedLod:2,limits:{...limits,bytes:600},build});
 assert.equal(fallback.lod,2);assert.equal(fallback.memoryOverBudget,true);assert.deepEqual(visited,[2]);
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
 const {estimateGlobePlanCost,estimateGlobeTransitionBytes,estimateGlobeChunkCost}=await import('../../../src/rendering/globe-active-budget.js');
 const row=(key,role,count)=>({key,role,first:100,end:100+count,spec:{decodedBytes:count*40}});
 const land=row('land','country',12),water=row('water','water',10),riverA=row('a','river',20),riverB=row('b','river',21);
 const batch={role:'river',key:'batch',sources:[riverA,riverB],spec:{decodedBytes:41*40}};
 const cost=estimateGlobePlanCost([land,water,batch]);
 assert.equal(cost.triangles,22);assert.equal(cost.segments,41);assert.equal(cost.chunks,3);
 assert.equal(estimateGlobeTransitionBytes([land],[land,water]),estimateGlobeChunkCost(land).bytes+estimateGlobeChunkCost(water).bytes);
 assert.equal(estimateGlobeTransitionBytes([land],[{...land,role:'lake'}]),2*estimateGlobeChunkCost(land).bytes);
});

test('outline and detail river admission share the same residual memory',async()=>{
 const {admitGlobeOptional,emptyGlobeCost,estimateGlobeChunkCost}=await import('../../../src/rendering/globe-active-budget.js');
 const outline={role:'outline',first:0,end:10,spec:{decodedBytes:400}},river={role:'detail',first:0,end:20,spec:{decodedBytes:800}};
 const required={...emptyGlobeCost(),bytes:1000};
 const a=estimateGlobeChunkCost(outline),b=estimateGlobeChunkCost(river);
 const limits={bytes:required.bytes+a.bytes+b.bytes-1};
 const first=admitGlobeOptional([outline],{required,limits});
 assert.deepEqual(first.rows,[outline]);
 const second=admitGlobeOptional([river],{required,limits,optionalUsed:first.cost});
 assert.deepEqual(second.rows,[]);
 assert.equal(second.omitted,1);
 assert.equal(second.cost.bytes,a.bytes);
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
  uploadBytes:80,uploadOperations:2,maxSingleUploadBytes:120,compactionBytes:32}});
 assert.equal(budget.beginFrame(1),true);
 assert.equal(budget.admitCreate(40),true);
 assert.equal(budget.admitCreate(40),true);
 assert.equal(budget.admitCreate(1),false);
 assert.equal(budget.admitUpload(50),true);
 assert.equal(budget.admitUpload(31),false);
 assert.equal(budget.admitCompaction(20),true);
 assert.equal(budget.admitCompaction(20),false);
 const first=budget.stats();
 assert.equal(first.createBytes,80);
 assert.equal(first.uploadBytes,70);
 assert.equal(first.compactionBytes,20);
 assert.deepEqual(first.deferred,{create:1,upload:1,compaction:1});
 assert.equal(budget.beginFrame(1),false);
 assert.equal(budget.beginFrame(2),true);
 assert.equal(budget.admitUpload(120),true,'a bounded oversize resource may run alone');
 assert.equal(budget.admitUpload(1),false,'oversize admission excludes all other uploads that frame');
 assert.equal(budget.stats().uploadBytes,120);
 assert.equal(budget.beginFrame(3),true);
 assert.equal(budget.admitUpload(80),true);
 assert.equal(budget.admitCompaction(32),false,'compaction cannot exceed its independent frame cap');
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
});


test('GPU index growth admits creation, upload and compaction atomically',async()=>{
 const {createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
 const budget=createGlobeGpuFrameBudget({limits:{createBytes:100,createOperations:2,maxSingleCreateBytes:160,
  uploadBytes:80,uploadOperations:2,maxSingleUploadBytes:120,compactionBytes:32}});
 budget.beginFrame(1);
 assert.equal(budget.admitIndexGrowth(40,33),false);
 assert.equal(budget.stats().createBytes,0);
 assert.equal(budget.stats().uploadBytes,0);
 assert.equal(budget.admitIndexGrowth(40,20),true);
 assert.equal(budget.stats().compactionBytes,20);
 assert.equal(budget.admitIndexGrowth(40,13),false);
 assert.equal(budget.stats().uploadBytes,40);
 assert.equal(budget.remainingCompactionBytes(),12);
 budget.beginFrame(2);
 assert.equal(budget.admitIndexGrowth(40,32),true);
 assert.equal(budget.stats().uploadBytes,40);
});

test('compaction cursors split large and fragmented writes without loss or overlap',async()=>{
 const {takeGlobeDrawWriteSlice,estimateGlobeDrawWriteBytes}=await import('../../../src/rendering/globe-draw-compaction.js');
 const plan=[{first:10,end:22,offset:0},{first:50,end:54,offset:12},{first:70,end:76,offset:16}];
 let cursor={index:0,offset:0},completed=false,actual=[];
 while(!completed) {
  const slice=takeGlobeDrawWriteSlice(plan,cursor,5,2);
  assert.ok(slice.count>0&&slice.count<=5&&slice.writes.length<=2);
  actual.push(...slice.writes.flatMap(row=>Array.from({length:row.end-row.first},(_,i)=>[row.first+i,row.offset+i])));
  cursor=slice.cursor;completed=slice.complete;
 }
 const expected=plan.flatMap(row=>Array.from({length:row.end-row.first},(_,i)=>[row.first+i,row.offset+i]));
 assert.deepEqual(actual,expected);
 const scattered=Array.from({length:33},(_,i)=>({first:i*10,end:i*10+1,offset:i*10}));
 assert.equal(estimateGlobeDrawWriteBytes(scattered,4),321*4);
 assert.equal(takeGlobeDrawWriteSlice(scattered,{index:0,offset:0},100).writes.length,32);
});


test('detail river packet arrival does not create GPU resources outside a frame',async()=>{
 const {createGlobeRiverDetail}=await import('../../../src/rendering/three-globe-rivers.js');
 const loaded=Promise.withResolvers(),arrived=Promise.withResolvers();let attempts=0,ready=false,visible=false;
 const detail=createGlobeRiverDetail({byteBudget:1000,deferGpuAttach:true,load:()=>loaded.promise,
   attach:()=>{attempts++;if(attempts===1)return null;return {residentBytes:10,setResidency(){},setProtected(){},setVisible:value=>{visible=value;},drawReady:()=>ready&&visible,dispose(){}};},
   invalidate:()=>arrived.resolve(),onError:error=>assert.fail(error)});
 detail.update([{id:'a'}]);loaded.resolve({count:1});await arrived.promise;
 assert.equal(attempts,0);assert.deepEqual(detail.activeEntries(),[]);
 assert.equal(detail.prepareResources(),false);assert.equal(attempts,1);
 assert.equal(detail.prepareResources(),true);assert.equal(attempts,2);
 assert.equal(visible,true);assert.deepEqual(detail.activeEntries(),[]);
 ready=true;assert.equal(detail.activeEntries().length,1);
 detail.update([]);assert.equal(visible,false);detail.dispose();
});


test('required zoom geometry never downgrades or omits water under memory pressure',async()=>{
 const {chooseGlobeActivePlan,emptyGlobeCost}=await import('../../../src/rendering/globe-active-budget.js');
 const seen=[];
 const build=(lod,padding,essentialOnly)=>{seen.push([lod,padding,essentialOnly]);return {cost:{...emptyGlobeCost(),bytes:100},transitionBytes:150};};
 for(const lod of [0,1,2])for(const bytes of [0,50,100,200])for(const forceEssential of [true,false]){
   const result=chooseGlobeActivePlan({requestedLod:lod,limits:{bytes},forceEssential,build});
   assert.equal(result.lod,lod);assert.equal(result.memoryOverBudget,bytes<150);
   assert.equal(result.essentialOnly,undefined);assert.deepEqual(seen.at(-1),[lod,0,undefined]);
 }
});

test('memory recovery retries a settled minimum frame only after cooldown and genuine headroom or changed view',async()=>{
  const {createGlobePressureRecovery}=await import('../../../src/rendering/globe-active-budget.js');
  const MiB=1024*1024;let now=0;
  const recovery=createGlobePressureRecovery({now:()=>now,cooldownMs:1000});
  const pressure=(resident,working=0)=>({protectedBytes:resident*MiB,workingBytes:working*MiB,byteBudget:100*MiB});
  const failure={code:'PL-THREE-ACTIVE-BUDGET'};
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

test('coarse browser hints alone do not activate measured frame pressure',async()=>{
  const {createAdaptiveRenderQualityController}=await import('../../../src/rendering/adaptive-render-quality.js');
  const quality=createAdaptiveRenderQualityController({deviceMemory:4,hardwareConcurrency:8});
  assert.equal(quality.profile().tier,'coarse');
  assert.equal(quality.profile().framePressure,false);
  for(let i=0;i<40;i++)quality.recordFrame(4,{frameIntervalMs:50});
  assert.equal(quality.profile().framePressure,true);
  for(let i=0;i<120;i++)quality.recordFrame(4,{frameIntervalMs:16});
  assert.equal(quality.profile().framePressure,false);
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


test('globe immutable uploads are preflighted offscreen, budgeted and reused until context restoration',async()=>{
  const {createGlobeGpuPreupload}=await import('../../../src/rendering/globe-gpu-preupload.js');
  const {createGlobeGpuFrameBudget}=await import('../../../src/rendering/globe-gpu-frame-budget.js');
  class Scene { constructor(){this.children=[];} add(row){this.children.push(row);} remove(row){this.children=this.children.filter(value=>value!==row);} }
  class Mesh {constructor(geometry,material){this.geometry=geometry;this.material=material;}}
  class WebGLRenderTarget {dispose(){}}
  const budget=createGlobeGpuFrameBudget({limits:{createBytes:16,createOperations:2,maxSingleCreateBytes:16,
    uploadBytes:16,uploadOperations:1,maxSingleUploadBytes:16,compactionBytes:0}});
  let target=null,draws=0,textures=0;
  const renderer={getRenderTarget:()=>target,setRenderTarget:next=>{target=next;},initTexture:()=>textures++,
    render(scene){assert.ok(target instanceof WebGLRenderTarget);assert.equal(scene.children.length,1);
      assert.equal(scene.children[0].geometry.drawRange.count,3);draws++;}};
  const make=()=>({geometry:{attributes:{position:{array:new Float32Array(3),count:3}},index:null,
    drawRange:{start:0,count:Infinity},setDrawRange(start,count){this.drawRange={start,count};}},material:{}});
  const a=make(),b=make(),texture={texture:{image:{data:new Uint8Array(4)}}};
  const pre=createGlobeGpuPreupload({Scene,Mesh,WebGLRenderTarget},{renderer,camera:{},budget});
  budget.beginFrame(1);assert.equal(pre.prepare([a,b],[texture]),false);assert.equal(textures,1);assert.equal(draws,0);
  budget.beginFrame(2);assert.equal(pre.prepare([a,b],[texture]),false);assert.equal(draws,1);
  budget.beginFrame(3);assert.equal(pre.prepare([a,b],[texture]),true);assert.equal(draws,2);
  assert.equal(a.geometry.drawRange.count,Infinity);assert.equal(target,null);
  budget.beginFrame(4);assert.equal(pre.prepare([a,b],[texture]),true);assert.equal(draws,2);assert.equal(textures,1);
  pre.restore();assert.equal(pre.ready([a,b],[texture]),false);pre.dispose();
});

test('deferred globe frames bound pending input and allow a fresh gesture to escape a cold stall',async()=>{
  const {createGlobeViewerInput}=await import('../../../src/map/globe-viewer-input.js');
  let time=0,applied=0;const reasons=[],listeners=new Map();
  const makeCamera=zoom=>({view:{zoom,center:[0,0]},frame:{center:[400,300]},
    drag(from,to){applied+=Math.hypot(to[0]-from[0],to[1]-from[1]);return makeCamera(zoom);},
    zoomAt(point,delta){return makeCamera(zoom+delta);}});
  let camera=makeCamera(4);
  const input=createGlobeViewerInput({getCamera:()=>camera,getViewport:()=>({width:800,height:600}),
    setCamera:next=>{camera=next;},invalidate:reason=>reasons.push(reason),beforeMovement(){},onMovementStart(){},onMovementEnd(){},
    now:()=>time,reducedMotion:()=>true});
  const canvas={addEventListener:(type,fn)=>listeners.set(type,fn),getBoundingClientRect:()=>({left:0,top:0}),setPointerCapture(){}};
  const pointer=(type,x)=>listeners.get(type)({type,button:0,pointerId:1,clientX:x,clientY:300});
  input.attach(canvas);pointer('pointerdown',100);time=16;pointer('pointermove',300);
  assert.equal(input.flushInput(),true);assert.ok(applied<=128);
  input.onFrameDeferred();const held=applied;
  time=32;pointer('pointermove',600);assert.equal(input.flushInput(),false);input.advanceInertia();assert.equal(applied,held);
  time=240;pointer('pointermove',650);assert.ok(reasons.includes('three-camera-retarget'));
  assert.equal(input.flushInput(),true);assert.ok(applied-held<=64);
  input.onFrameDeferred();input.onFramePresented();assert.equal(input.flushInput(),true);
  assert.ok(input.frameStats().catchupSteps>0);assert.equal(input.frameStats().retargets,1);
  pointer('pointerup',650);input.dispose();
});


test('immutable GPU identity survives ordinal changes but rejects changed historical content and style',async()=>{
  const {globeGpuContentKey,groupGlobeGpuMeshes}=await import('../../../src/rendering/globe-draw-compaction.js');
  const {globeChunkSetContains}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const {batchGlobeStrokeDescriptors}=await import('../../../src/rendering/globe-spatial-aggregate.js');
  const row=(key,sha256,role='country',minZoom=-2)=>({key,role,kind:role==='country'?'mesh':'stroke',lod:2,minZoom,
    cell:'0:0:0',bounds:[0,0,0,1,1,1],spec:{sha256,decodedBytes:128,compressedBytes:64},
    mesh:{packet:{indices:Uint32Array.of(0,1,2),positions:new Float32Array(9)}}});
  const a=row('old-ordinal','same'),b=row('new-ordinal','same');
  assert.equal(globeGpuContentKey([a]),globeGpuContentKey([b]));
  assert.equal(groupGlobeGpuMeshes([a],()=> 'country')[0].gpuKey,groupGlobeGpuMeshes([b],()=> 'country')[0].gpuKey);
  const detail=row('detail:2:river-id','old-hash','detail',5),changed=row(detail.key,'new-hash','detail',5);
  assert.equal(globeChunkSetContains([detail],[changed]),false);
  assert.notEqual(globeGpuContentKey([detail]),globeGpuContentKey([changed]));
  assert.notEqual(globeGpuContentKey([detail]),globeGpuContentKey([{...detail,minZoom:6}]));
  const batch=rows=>batchGlobeStrokeDescriptors(rows,{prefix:'river',byteBudget:4096})[0];
  const old=batch([row('r0','p','river'),row('r1','q','river')]);
  const next=batch([row('r6','p','river'),row('r7','q','river')]);
  assert.notEqual(old.key,next.key);assert.equal(old.spec.sha256,next.spec.sha256);
});

test('dated prefetch hands the prepared geometry pair directly to temporal apply',async()=>{
  const {createGlobeSceneGeometry}=await import('../../../src/rendering/globe-scene-geometry.js');
  const state={timelineCursor:'1923-11'},baseTerritories={key:'base',slots:[],view:null},requestsMap=new Map();
  const base=[{key:'country',spec:{sha256:'same'}}],physicalPlan={key:'water',spec:{identity:'water'},rows:[]};
  const admission={base,physical:physicalPlan,context:'base|2|1|1'};
  let territoryReads=0,physicalReads=0;
  const noop=()=>{},paint={markCountryRoles:noop,markHydroInputs:noop,markCountryBase:noop,pendingCountrySlots:()=>0,markHydroRoles:noop};
  const labelContent={invalidate:noop,pendingCountrySlots:()=>0};
  const requests={startRequest(name){const controller=new AbortController();requestsMap.set(name,controller);return controller;},
    requestCurrent:(name,c)=>requestsMap.get(name)===c&&!c.signal.aborted,finishRequest:(name,c)=>{if(requestsMap.get(name)===c)requestsMap.delete(name);},
    cancelRequest:noop,get:name=>requestsMap.get(name)};
  const geometry=createGlobeSceneGeometry({state,history:{baseTerritories,refs:[],requireTerritorial:async()=>baseTerritories,requirePhysical:async()=> 'water'},
    physicalResources:{physicalSourceIdentityAtMonth:()=> 'water',physicalSourceIdentity:'water'},
    territorialAssets:{retain:noop,prepare:async plan=>{territoryReads++;return plan;}},
    physicalAssets:{retain:noop,covers:(a,b)=>a===b,prepare:async plan=>{physicalReads++;return {plan,spec:plan.spec};}},
    planner:{admitView:()=>admission},catalog:{prepare:async()=>({}),activate:noop},requests,viewFailures:{clear:noop},paint,labelContent,
    initialize:async()=>true,readGeneration:()=>1,isDisposed:()=>false,readFrame:()=>({ready:false,acceptedTerritories:baseTerritories}),
    cancelNeighborPrefetch:noop,recoverGeometryPressure:()=>false,failMapPreparation:noop,reportOptionalError:noop,invalidate:noop,
    onPickingChanged:noop,onOutlineChanged:noop,onRetentionChanged:noop});
  assert.equal(await geometry.prepareDatedTerritories(state.timelineCursor,new Map()),true);
  assert.equal(await geometry.setTerritorialFeatures([]),true);
  assert.equal(territoryReads,1);assert.equal(physicalReads,1);assert.equal(geometry.temporalStats().preparedPairReuses,1);
  assert.equal(geometry.basePrepared.parts,base);assert.equal(geometry.physical.plan,physicalPlan);
  geometry.dispose();
});

test('globe packet and canonical submission audit rejects omitted and shortened geometry',async()=>{
  const {assertGlobePacketCoverage,createGlobeSubmissionAudit}=await import('../../../src/rendering/globe-submission-audit.js');
  const row={key:'lake',kind:'mesh',first:0,end:2};
  const packet={indices:new Uint32Array(6),spatial:{count:2}};
  assert.doesNotThrow(()=>assertGlobePacketCoverage(row,packet));
  assert.throws(()=>assertGlobePacketCoverage(row,{indices:new Uint32Array(3),spatial:{count:1}}),{code:'PL-THREE-GEOMETRY-COVERAGE'});
  const stroke={key:'river',kind:'stroke',first:0,end:4};
  assert.throws(()=>assertGlobePacketCoverage(stroke,{count:4,spatialParts:[{first:0,end:2,packet:{count:2},index:{count:2}}]}),{code:'PL-THREE-GEOMETRY-COVERAGE'});
  const audit=createGlobeSubmissionAudit(),lake={geometry:{index:{count:6},drawRange:{start:0,count:Infinity}}},river={geometry:{instanceCount:4}};
  audit.track(lake,'lake');audit.track(river,'river',true);
  audit.beginPlan();audit.expect(lake,2);audit.expect(river,4);audit.beginSubmission();lake.onAfterRender();
  assert.throws(()=>audit.finishSubmission(),{code:'PL-THREE-GEOMETRY-COVERAGE'});
  assert.equal(audit.stats().missingDraws,1);
  audit.beginSubmission();lake.onAfterRender();river.onAfterRender();
  assert.equal(audit.finishSubmission().complete,true);
  audit.beginSubmission();lake.onAfterRender();river.geometry.instanceCount=3;river.onAfterRender();
  assert.throws(()=>audit.finishSubmission(),{code:'PL-THREE-GEOMETRY-COVERAGE'});
  assert.equal(audit.stats().wrongPrimitiveCounts,1);
  audit.beginPlan();audit.expect(lake,2);audit.beginSubmission();lake.onAfterRender();
  assert.equal(audit.finishSubmission().complete,true);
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
  const {advanceGlobeStage}=await import('../../../src/rendering/globe-gpu-preupload.js');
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

test('stable frame culling never changes the exact conservative decision for new or retained bounds',async()=>{
  const {createGlobeFrameCullCache,createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const frame=x=>({eye:[0,0,3],right:[1,0,0],up:[0,1,0],forward:[0,0,-1],focal:500,center:[400+x,300]});
  const cache=createGlobeFrameCullCache(),bounds=[[0,0,.95,.05,.05,1],[-.05,-.05,-1,.05,.05,-.95]];
  for(const offset of [0,.001,.002,30,400,-400,0]){
    const f=frame(offset),query=cache.begin(f,800,600)(24),exact=createGlobeRangeCuller(f,800,600,24);
    for(const box of [...bounds,[.7,-.1,.65,.75,.1,.71]])assert.equal(query(box),exact(box));
    for(const box of bounds)assert.equal(query(box),exact(box));
  }
  assert.ok(cache.stats().hits>0);assert.ok(cache.stats().stableViews>0);
});

test('outline window keeps the same selected GPU owners while moving and switches only to the requested LOD',async()=>{
  const {createGlobeOutlinePresentation}=await import('../../../src/rendering/globe-outline-presentation.js');
  const frame=x=>({eye:[0,0,3],right:[1,0,0],up:[0,1,0],forward:[0,0,-1],focal:500,center:[400+x,300]});
  const roles=new Map([[0,4]]),style=[{}, {}, {}, {}, {width:2,alpha:1}],source={},loaded=new Set(),downloads=[],paints=[];
  const row=lod=>({key:'outline-'+lod,role:'outline',kind:'stroke',bounds:[0,0,.95,.05,.05,1],spec:{decodedBytes:64}});
  const surface={hasOutlines:id=>loaded.has(id),installOutlines:id=>loaded.add(id),
    setOutlinePaint:map=>paints.push([...map.keys()])};
  const scene={ready:true,camera:{frame:frame(0)},viewport:{width:800,height:600},surface,disposed:false};
  const owner=createGlobeOutlinePresentation({paint:{countryRoles:()=>roles,roleStyles:()=>style,outlineColor:()=> '#ff00ff'},
    territorialAssets:{outlineDescriptors:(_slot,lod)=>[row(lod)],loadOutlines:async descriptor=>{downloads.push(descriptor.key);return {};}},
    planner:{strokePadding:()=>5},readScene:()=>scene,invalidate(){},reportError(error){throw error;}});
  const admission=lod=>({lod,limits:{bytes:1000000},selection:{territorialSource:source}});
  owner.request(admission(2),{bytes:0},true);
  for(let j=0;j<6;j++)await Promise.resolve();
  owner.request(admission(2),{bytes:0},true);
  scene.camera={frame:frame(.001)};owner.request(admission(2),{bytes:0},true);
  assert.deepEqual(downloads,['outline-2']);assert.deepEqual(paints.at(-1),['outline-2']);assert.ok(owner.stats().outlineWindowHits>0);
  owner.request(admission(1),{bytes:0},true);
  assert.deepEqual(paints.at(-1),['outline-1']);
  for(let j=0;j<6;j++)await Promise.resolve();
  owner.request(admission(1),{bytes:0},true);
  assert.deepEqual(downloads,['outline-2','outline-1']);assert.deepEqual(paints.at(-1),['outline-1']);
  owner.cancel();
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
  assert.equal(input.flushInput(),true);input.onFramePresented();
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
    residency:{set:(key,row)=>ledger.set(key,row),remove:key=>ledger.delete(key),reserve:()=>()=>{releases++;},isUnderPressure:()=>false},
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
  const territorialCatalog=partitionGlobeSpatialCatalog({country:[row('near'),row('margin')],border:[],outline:[]},undefined,emit,{maxRows:1});
  const physical=partitionGlobePhysicalCatalog({identity:'water',waters:[],lakes:[],riverChunks:[],riverDetail:[],riverMinZoom:0},undefined,emit);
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

test('large immutable packet stress preserves all triangles and river segments',{skip:process.env.PANDOLAB_SCALE_STRESS!=='1'},async()=>{
  const {prepareGlobeSpatialPacket}=await import('../../../src/rendering/globe-spatial-partition.js');
  const {assertGlobePacketCoverage}=await import('../../../src/rendering/globe-submission-audit.js');
  const n=32768,blocks=32;let triangles=0,vertices=0,segments=0;
  const assertPermutation=order=>{
    const seen=new Uint8Array(order.length);
    for(const i of order){assert.ok(i<seen.length&&!seen[i]);seen[i]=1;}
    assert.ok(seen.every(Boolean));
  };
  for(let block=0;block<blocks;block++){
    const positions=new Float32Array(n*9),residuals=new Float32Array(n*9),indices=new Uint32Array(n*3),slots=new Uint16Array(n*3);
    for(let i=0;i<n;i++){
      const x=(i%256)/256*.2+block*.001,y=Math.floor(i/256)/128*.2,z=.95;
      positions.set([x,y,z,x+.0001,y,z,x,y+.0001,z],i*9);
      indices[i*3]=i*3;indices[i*3+1]=i*3+1;indices[i*3+2]=i*3+2;slots.fill(block,i*3,i*3+3);
    }
    const packet=prepareGlobeSpatialPacket({positions,residuals,indices,slots});
    assertGlobePacketCoverage({key:'mesh-'+block,kind:'mesh',first:0,end:n},packet);assertPermutation(packet.spatial.order);
    triangles+=packet.spatial.count;vertices+=positions.length/3;
    const points=new Float32Array((n+1)*6),endpointIndices=new Uint32Array(n*2);
    for(let i=0;i<=n;i++){points[i*6]=i%256*.0001;points[i*6+1]=Math.floor(i/256)*.0001;points[i*6+2]=.95;}
    for(let i=0;i<n;i++){endpointIndices[i*2]=i;endpointIndices[i*2+1]=i+1;}
    const stroke=prepareGlobeSpatialPacket({count:n,points,endpointIndices,widths:new Float32Array(),ownerGroups:new Uint16Array(n)});
    assertGlobePacketCoverage({key:'river-'+block,kind:'stroke',first:0,end:n},stroke);
    for(const part of stroke.spatialParts){assertPermutation(part.index.order);segments+=part.packet.count;}
  }
  assert.equal(triangles,1_048_576);assert.equal(vertices,3_145_728);assert.equal(segments,1_048_576);
});


test('unchanged outline owner bytes do not require a dynamic upload on reactivation',async()=>{
  const {planGlobeOutlineRoleWrites}=await import('../../../src/rendering/globe-outline-cache.js');
  const groups=Uint16Array.of(2,2,3,3,2,3),roles=new Map([[2,{code:2}],[3,{code:4}]]);
  const ranges=Uint32Array.of(0,3,4,6),output=Uint16Array.of(2,2,4,2,4,0);
  assert.deepEqual(planGlobeOutlineRoleWrites(ranges,groups,roles,output),[]);
  roles.set(3,{code:3});
  const writes=planGlobeOutlineRoleWrites(ranges,groups,roles,output);
  assert.deepEqual(writes,[{first:2,end:3,offset:2,code:3},{first:4,end:5,offset:4,code:3}]);
  for(const {first,end,code}of writes)output.fill(code,first,end);
  assert.deepEqual(planGlobeOutlineRoleWrites(ranges,groups,roles,output),[]);
});

test('frame snapshot readback skips motion and unchanged settled views',async()=>{
  const {createGlobeFramePreservation}=await import('../../../src/rendering/globe-frame-preservation.js');
  let time=1000,captures=0;
  const element=()=>({width:1,height:1,dataset:{},style:{},isConnected:false,setAttribute(){},remove(){this.isConnected=false;},getContext(){return {transferFromImageBitmap(){}};}});
  const canvas={width:800,height:600,ownerDocument:{createElement:element}};
  const pres=createGlobeFramePreservation({canvas,host:{appendChild(el){el.isConnected=true;}},maxBytes:10_000_000,now:()=>time,
    residency:{set(){},remove(){},reserve:()=>()=>{},isUnderPressure:()=>false},
    captureBitmap:async()=>{captures++;return {width:800,height:600,close(){}};}});
  assert.equal(pres.capture(1,1,{force:true,pose:'a'}),true);
  for(let i=0;i<6;i++)await Promise.resolve();
  time+=2000;assert.equal(pres.capture(1,2,{moving:true,pose:'b'}),false);
  assert.equal(pres.capture(1,3,{pose:'b'}),true);
  for(let i=0;i<6;i++)await Promise.resolve();
  time+=2000;assert.equal(pres.capture(1,4,{pose:'b'}),false);assert.equal(captures,2);
  pres.show(1);assert.equal(pres.stats().frameId,3);assert.equal(pres.stats().visible,true);pres.dispose();
});

test('deferred pan retains the full accumulated endpoint through bounded catch-up steps',async()=>{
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
  time=32;pointer('pointermove',750);pointer('pointerup',750);
  input.onFramePresented();
  let steps=0;while(input.frameStats().pending&&steps++<20){const before=distance;input.flushInput();assert.ok(distance-before<=64.001);input.onFramePresented();}
  assert.equal(distance,650);assert.equal(input.isMoving(),false);input.dispose();
});
