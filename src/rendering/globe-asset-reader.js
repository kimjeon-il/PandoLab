import { createStoredAssetLoader } from '../data/stored-asset-loader.js';
import { acquireSharedRequest, waitForConsumer } from '../runtime/async-request.js';
import { workerPriority } from '../runtime/worker-admission-queue.js';
import { estimateGlobeWorkingBytes } from './globe-work-scheduler.js';
import { globeMeshTransport } from './globe-catalog-packs.js';
import { preparedPacketKey, preparedIndex, readPreparedGroup, restoreMember, writePreparedGroups } from './globe-prepared-packet.js';

// Verified packet I/O and deferred-write accounting share a single owner.
export function createGlobeAssetReader({dataRevision, catalogPacks = new Map(), cacheBudget, residency, loadGate, packetTasks, metrics, lifetime, resolveUrl}) {
  let persistenceBytes = 0, persistencePeakBytes = 0, persistenceSkipped = 0;
  // Only the large, known-memory profile can afford to persist expanded
  // GPU words. Both layouts share one index and budget.
  const largeCache=cacheBudget.totalRenderBytes>=320*1024*1024&&cacheBudget.concurrentLoads>=8;
  const packFlights = new Map(), failedPacks = new Set();
  function reserveDeferredWrite(bytes) {
    // Cache writes may retain the verified source and a Response copy.
    const size = bytes*2;
    if (persistenceBytes+size>cacheBudget.persistenceBytes) {persistenceSkipped++; return null;}
    const release = residency.reserve(size, {kind:'disk-cache-write', optional:true, trimFirst:false});
    if (!release) {persistenceSkipped++; return null;}
    persistenceBytes+=size; persistencePeakBytes = Math.max(persistencePeakBytes, persistenceBytes);
    let ended = false; return () => {if (ended)return; ended = true; persistenceBytes-=size; release();};
  }
  const loader = createStoredAssetLoader({dataRevision, cachePolicy:'immutable', deferCacheWrite:true, reserveDeferredWrite, resolveUrl});
  const prepared={hits:0,writes:0,misses:0,errors:0,skipped:0,reads:0};
  const pending=[],store=loader.storedCache;
  let interactive=false,writing=null,timer=null,stagingBytes=0;
  // Snapshot membership once, so all cold pack consumers can join in the same
  // turn. A cache hit still goes through the normal admission and checksum.
  let index=cacheBudget.totalRenderBytes>=200*1024*1024&&globalThis.caches&&globalThis.crypto?.subtle&&globalThis.location?.origin?.startsWith('http')
    ?store.openDataCache().then(async cache=>cache&&({cache,keys:preparedIndex(await cache.keys())}))
      .catch(()=>{prepared.errors++;return null;}):null;
  // One bounded writer overlaps completed groups with later downloads.
  // Keep only bounded copies of transferred mesh bytes, never pin GPU inputs.
  function drain(){
    if(writing)return writing;
    writing=(async()=>{
      while(pending.length){
        const batch=pending.splice(0);
        try{
          if(largeCache&&!interactive&&globalThis.requestIdleCallback){
            await new Promise(resolve=>requestIdleCallback(resolve,{timeout:50}));
          }
          await writePreparedGroups(store,batch[0].cache,batch,reserveDeferredWrite,lifetime.signal,prepared);
        }catch{prepared.errors++;}
        finally{for(const row of batch)row.release?.();}
      }
    })().finally(()=>{
      writing=null;
      if(pending.length)return drain();
    });
    return writing;
  }
  function publish(){
    interactive=true;
    index=null;
    clearTimeout(timer);
    return drain();
  }
  lifetime.signal.addEventListener('abort',()=>{
    clearTimeout(timer);
    index=null;
    for(const row of pending.splice(0))row.release?.();
  },{once:true});
  function stage(bytes){
    const size=bytes.byteLength;
    if(interactive||lifetime.signal.aborted||stagingBytes+size>cacheBudget.persistenceBytes)return null;
    const release=residency.reserve(size,{kind:'disk-cache-stage',optional:true,trimFirst:false});
    if(!release)return null;
    stagingBytes+=size;
    try{
      const stored=new Uint8Array(bytes.slice(0));
      return {stored,release(){stagingBytes-=size;release();}};
    }catch{
      stagingBytes-=size;
      release();
      prepared.errors++;
      return null;
    }
  }
  // Include medium startup packets on desktop. A few extra grouped reads
  // avoid a second wave of Worker decodes after the larger packets arrive.
  const minPreparedBytes=largeCache?16*1024:128*1024;
  async function restore(kind,sources,slot,options,decode){
    if(!index||workerPriority(options.priority)<10||
      sources.reduce((sum,s)=>sum+s.decodedBytes,0)<minPreparedBytes)return decode();
    const snapshot=await index;
    const {signal}=options;
    signal?.throwIfAborted();
    if(!snapshot||interactive)return decode();
    const {cache,keys}=snapshot,key=preparedPacketKey(kind,sources,slot);
    const member=keys.get(key);
    if(member){
      const {group}=member;
      // Adjacent waves can reuse a verified buffer until it is collected.
      let buffer=group.ref?.deref();
      if(!buffer&&!group.invalid){
        group.flight??=loadGate.run({...options,signal:lifetime.signal,bytes:group.bytes*(largeCache?2:3)},async()=>{
          prepared.reads++;
          try{
            const bytes=await readPreparedGroup(store,cache,group);
            if(bytes)group.ref=new WeakRef(bytes);
            else group.invalid=true;
            return bytes;
          }catch{
            lifetime.signal.throwIfAborted();
            group.invalid=true;
            prepared.errors++;
            await cache.delete(group.url).catch(()=>false);
            return null;
          }
        }).finally(()=>{group.flight=null;});
        buffer=await waitForConsumer(group.flight,signal);
      }
      signal?.throwIfAborted();
      if(buffer){
        try{
          let packet=restoreMember(key,buffer,member);
          if(kind==='mesh'&&packet.stored){
            const {stored,spatial}=packet;
            const geometry=await loadGate.run(options,({handoff})=>{
              handoff();
              return packetTasks.decode(kind,stored.slice().buffer,sources[0],{
                signal,priority:options.priority,historySlot:slot,spatial:false,
              });
            });
            packet={...geometry,spatial,spatialBounds:spatial.rootBounds};
          }
          prepared.hits++;
          return packet;
        }catch(error){
          lifetime.signal.throwIfAborted();
          signal?.throwIfAborted();
          if(error.memoryPressure||error.name==='AbortError')throw error;
          prepared.errors++;
          await cache.delete(group.url).catch(()=>false);
        }
      }
    }
    prepared.misses++;
    // Keep the verified compact transport and the expensive spatial index.
    // The Worker reconstructs the same GPU words without partitioning again.
    const compact=kind==='mesh'&&!largeCache;
    let staged;
    try{
      const packet=await decode(compact?bytes=>{staged=stage(bytes);}:null);
      if(!interactive&&!lifetime.signal.aborted&&!signal?.aborted&&pending.length<1024&&(!compact||staged)){
        pending.push({cache,key,...staged,ref:new WeakRef(packet)});
        staged=null;
        // Don't wait for the first frame to start persisting desktop arrays.
        // publish() drains the tail and does not block frame approval.
        if(!writing&&!timer&&(pending.length>=12||stagingBytes>=3*1024*1024))timer=setTimeout(()=>{timer=null;drain();},30);
      }else prepared.skipped++;
      return packet;
    }finally{staged?.release();}
  }
  async function readPackedMember(row, {spec, start, end}, phase, label, signal, priority) {
    if (failedPacks.has(spec.sha256)) return null;
    signal?.throwIfAborted();
    // One network admission per pack, independently of its consumers' decode admissions.
    const {flight, release} = acquireSharedRequest(packFlights, spec.sha256, entry => {
      const mesh=Boolean(row[globeMeshTransport])&&spec.compressedBytes>32*1024;
      entry.bytes = loadGate.run({bytes:spec.compressedBytes * 3, priority, signal:entry.controller.signal, kind:mesh?'load-mesh-pack':'load-catalog-pack'},
        async () => {
          // All participants in a view have joined before the gate runs.
          // A lone mesh must not pull neighboring geometry over the network.
          const read=mesh&&entry.users===1?loader.loadCachedStoredAsset:loader.loadStoredAsset;
          const result=await read(spec, phase, spec.sha256, '지도 자료 묶음', bytes=>bytes, entry.controller.signal);
          return result?.value;
        });
    });
    try {
      const packed = await waitForConsumer(flight.bytes, signal);
      if (!packed)return null;
      const bytes = packed.slice(start, end);
      await loader.validateStoredAsset(bytes, row, label);
      return bytes;
    } catch (error) {
      signal?.throwIfAborted();
      if (!error.memoryPressure && error.name !== 'AbortError') failedPacks.add(spec.sha256);
      return null;
    } finally {
      release();
    }
  }
  async function load(row, kind, {phase = 'startup', label = 'Three.js 지도 자산', signal = lifetime.signal, priority = phase==='startup'?10:0, ...parameters} = {}) {
    const required = workerPriority(priority) >= 10;
    const member = row[globeMeshTransport]??(kind==='spatial-catalog-page'&&required&&catalogPacks.get(row.sha256));
    const options={bytes:estimateGlobeWorkingBytes(row,kind),priority,signal,kind:'load-'+kind};
    async function decode(capture){
      const packed=member?await readPackedMember(row,member,phase,label,signal,priority):null;
      return loadGate.run(options,async({handoff})=>{
        const bytes=packed??(await loader.loadStoredAsset(row,phase,row.sha256,label,value=>value,signal)).value;
        capture?.(bytes);
        handoff();
        return metrics.track('three.decode-packet',()=>packetTasks.decode(kind,bytes,row,{signal,priority,...parameters}));
      });
    }
    return (kind==='mesh'||kind==='stroke')&&parameters.spatial!==false
      ?restore(kind,[row],parameters.historySlot,options,decode):decode();
  }
  async function loadTerritorialStroke(row, signal, priority, descriptor) {
    if (!descriptor.sources)return load(row,'stroke', {signal, priority});
    const options={bytes:estimateGlobeWorkingBytes(descriptor.spec,'stroke'),priority,signal,kind:'load-stroke-batch'};
    return restore('strokes',descriptor.sources.map(row=>row.spec),null,options,()=>decodeStrokes(descriptor.sources,options));
  }
  async function decodeStrokes(sources,options){
    const {signal,priority}=options;
    // Join before batch admission: waiting for a second gate slot from a
    // running batch can deadlock, and splits co-visible strokes into waves.
    const packed=sources.some(({spec})=>spec[globeMeshTransport])
      ?await Promise.all(sources.map(({spec})=>spec[globeMeshTransport] &&
        readPackedMember(spec,spec[globeMeshTransport],'startup','역사 국경선',signal,priority)))
      :null;
    const combine=inputs=>metrics.track('three.combine-strokes',()=>packetTasks.combineStoredStrokes(inputs,{signal,priority}));
    if(packed?.every(Boolean))return loadGate.run(options,({handoff})=>{
      handoff();
      return combine(sources.map(({spec},i)=>({bytes:packed[i],spec})));
    });
    return loadGate.runBatch(options,sources.map(({spec},i)=>({spec,bytes:packed?.[i]})),async({spec,bytes},readSignal)=>{
      bytes??=(await loader.loadStoredAsset(spec,'startup',spec.sha256,'역사 국경선',value=>value,readSignal)).value;
      return {bytes,spec};
    },combine);
  }
  return Object.freeze({load, loadTerritorialStroke, publish, stats:() => ({
    prepared:{...prepared,stagingBytes},bytes:persistenceBytes, peakBytes:persistencePeakBytes, skipped:persistenceSkipped,
  })});
}
