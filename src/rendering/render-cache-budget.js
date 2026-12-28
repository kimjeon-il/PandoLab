import { waitForConsumer } from '../runtime/async-request.js';
import { createWorkerAdmissionQueue } from '../runtime/worker-admission-queue.js';
import { canStartGlobeWork } from './globe-work-scheduler.js';
export { touchLruEntry as touchRenderCache, trimLruEntries as trimRenderCache } from '../runtime/lru-cache.js';
const MiB = 1024*1024;
function profile(tier,parallel,decodeSlots,temporary,cpu,gpu) {
  return Object.freeze({tier,parallel,decodeSlots,temporaryBytes:temporary*MiB,cpuBytes:cpu*MiB,gpuBytes:gpu*MiB});
}
const low=profile('low',3,1,8,96,96), mobile=profile('mobile',6,2,16,160,192), desktop=profile('desktop',12,4,48,512,512);
// A tab restored after an interrupted first frame keeps one consistent
// budget throughout that document's lifetime, including renderer rebuilds.
let recovering=false;
export function useViewerRecoveryBudget() { recovering=true; }
export function viewerMemoryProfile(device=globalThis.navigator) {
  const ram=Number(device?.deviceMemory);
  if(recovering || ram>0&&ram<=2)return low;
  // Mobile Safari does not provide deviceMemory. iPadOS may present itself
  // as a Mac, and phones can report as much RAM as a desktop machine.
  if(ram>0&&ram<=4 || device?.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(device?.userAgent??'')
    || device?.maxTouchPoints>0&&(device.platform==='MacIntel'||globalThis.matchMedia?.('(pointer: coarse)').matches))return mobile;
  return desktop;
}
// These are standby-cache ceilings, not limits on the visible world.
export function renderCacheBudget(deviceMemory) {
  const budget=viewerMemoryProfile(deviceMemory===undefined?undefined:{deviceMemory});
  const factor = budget===low ? 0.375 : budget===mobile ? 0.625 : 1;
  // Network slots end at handoff. The Worker scheduler and the byte
  // reservation still constrain decode independently of this I/O window.
  const concurrentLoads = budget.parallel;
  return Object.freeze({
    tier:budget.tier,
    vectorGpuBytes:budget.gpuBytes,
    vectorCpuBytes:budget.cpuBytes,
    hydroBytes:Math.round(64*MiB*factor),
    historicalCpuBytes:Math.round(96*MiB*factor),
    physicalCpuBytes:Math.round(64*MiB*factor),
    residentMeshBytes:Math.round(128*MiB*factor),
    labelAtlasBytes:Math.round(48*MiB*factor),
    // The dense joint coast needs ~1.15 GiB of protected CPU + GPU
    // resources at world fit. Allow the next visible view to overlap it.
    // This ceiling is not an allocation or a standby/prefetch allowance.
    requiredSceneBytes:2048*MiB,
    totalRenderBytes:Math.round(320*MiB*factor),
    pendingBytes:budget.temporaryBytes,
    // A full network window can complete together (source + Response).
    persistenceBytes:Math.max(Math.round(16*MiB*factor),2*concurrentLoads*MiB),
    neighborBytes:Math.round(12*MiB*factor),
    borderBatchBytes:Math.round(8*MiB*factor),
    concurrentLoads,
  });
}

// Bootstrap, Core and signed pages share one network and one decode budget.
export function createMapAssetBudget(profile=viewerMemoryProfile()){
 const {parallel,decodeSlots,temporaryBytes}=profile;
 const transferGate=createRenderLoadGate({concurrency:parallel,byteBudget:temporaryBytes});
 const decodeGate=createRenderLoadGate({concurrency:decodeSlots,byteBudget:temporaryBytes});
 let writing=0;
 const writeLimit=Math.max(2*parallel*MiB,temporaryBytes);
 function reserveDeferredWrite(bytes){
  const size=bytes*2;
  if(writing+size>writeLimit)return null;
  writing+=size;
  return ()=>{writing-=size;};
 }
 return Object.freeze({transferGate,decodeGate,reserveDeferredWrite,packBudget:temporaryBytes,
  stats:()=>({writing,transfers:transferGate.stats(),decodes:decodeGate.stats()})});
}

// Account for distinct backing buffers, not each view of the same packet.
export function renderPacketBuffers(value) {
  const buffers = new Set(), visited = new Set();
  function visit(row) {
    if (!row||typeof row!=='object'||visited.has(row))return;
    visited.add(row);
    if (ArrayBuffer.isView(row))buffers.add(row.buffer);
    else if (row instanceof ArrayBuffer)buffers.add(row);
    else for (const child of Object.values(row))visit(child);
  }
  visit(value); return buffers;
}
export function renderBufferBytes(buffers, extraBytes = 0) {
  let total = extraBytes;
  for (const buffer of buffers)total += buffer.byteLength;
  return total;
}

export function renderFootprintBytes({buffers, extraBytes = 0}) {
  return renderBufferBytes(buffers, extraBytes);
}

// Navigation may briefly lose all consumers during a view-plan replacement.
 // Keep only a few immutable packet reads alive for that short handoff.
export const GLOBE_NAVIGATION_CACHE_REUSE=Object.freeze({orphanGraceMs:300,maxOrphans:4,sharedStandby:true});

// Decoded packet LRU with independent consumers of the same in-flight read.
// Consumers cancel immediately; opt-in navigation caches delay abandoning
// a bounded number of foreground reads so the next viewport can rejoin them.
export function createRenderPacketCache({byteBudget, entryLimit=256, onEvict, residency=null, estimateExtraBytes=()=>0,
  orphanGraceMs=0,maxOrphans=0,sharedStandby=false,speculativeByteBudget=Infinity,speculativeEntryLimit=Infinity,setTimer=setTimeout,clearTimer=clearTimeout}){

  const entries = new Map(), standby = new Map();
  let retained = new Set(), disposed = false, cancelled = 0, residentBytes = 0, pendingCount = 0, warmBytes = 0;
  const warm = new Map(),orphans=new Map(),speculativeStandby=new Map();
  let speculativeBytes=0,speculativeEntries=0;
  const counters = {hits:0, misses:0, joinedPending:0, evicted:0, failed:0,orphanRejoins:0,orphanCompletions:0,speculativePromotions:0,speculativeEvictions:0,speculativeDeclines:0,publishedEntries:0};
  function accountSpeculative(entry,wanted){
    if(Boolean(entry.speculativeAccounted)===wanted)return;
    entry.speculativeAccounted=wanted;
    speculativeBytes+=(wanted?1:-1)*entry.bytes;speculativeEntries+=wanted?1:-1;
  }
  function canSpeculate(bytes=0,count=1){
    const fits=speculativeBytes+Math.max(0,Number(bytes)||0)<=speculativeByteBudget&&
      speculativeEntries+count<=speculativeEntryLimit;
    if(!fits)counters.speculativeDeclines++;
    return fits;
  }
  function clearOrphan(key,entry){
    if(orphans.get(key)!==entry)return false;
    orphans.delete(key);clearTimer(entry.orphanTimer);entry.orphanTimer=null;return true;
  }
  function protectedEntry(key, entry) {return entry.pending||entry.users>0||retained.has(key);}
  function sync(key, entry) {
    standby.delete(key);speculativeStandby.delete(key);
    if (entries.get(key)!==entry)return;
    const protectedNow=protectedEntry(key,entry),isWarm=warm.has(key);
    const speculative=!entry.pending&&entry.speculativeOnly===true;
    accountSpeculative(entry,speculative);
    if(speculative&&!protectedNow)speculativeStandby.set(key,entry);
    if(!protectedNow&&!isWarm)standby.set(key,entry);
    if(!entry.pending&&residency){
      // Protected entries cannot be evicted. Their recency can be published
      // once, when they become standby, rather than on every shared read.
      if(protectedNow&&entry.ledgerProtected===true&&entry.ledgerBuffers===entry.buffers&&entry.ledgerSpeculative===speculative)return;
      entry.ledgerProtected=protectedNow;entry.ledgerBuffers=entry.buffers;entry.ledgerSpeculative=speculative;
      entry.evict??=()=>remove(key,entry);
      residency.set(entry,{buffers:entry.buffers,extraBytes:entry.extraBytes,lastUsed:entry.lastUsed,evictionPriority:entry.speculativeOnly?0:1,protected:protectedNow,evict:entry.evict});
    }
  }
  function remove(key, entry, {abort = false, notify = true} = {}) {
    if (entries.get(key)!==entry)return false;
    clearOrphan(key,entry);entries.delete(key); standby.delete(key);speculativeStandby.delete(key);
    if(entry.speculativeAccounted){accountSpeculative(entry,false);if(notify)counters.speculativeEvictions++;}
    residency?.remove(entry);
    if (warm.delete(key))warmBytes-=entry.bytes;
    if (entry.pending) {pendingCount--; if (abort)entry.controller.abort();}
    else {residentBytes-=entry.bytes; if (notify)counters.evicted++;}
    if (notify)onEvict?.(key, entry);
    return true;
  }
  function trim() {
    // Only never-used optional results have a local ceiling. Foreground
    // revisits still share the global allowance, regardless of layer.
    while(speculativeBytes>speculativeByteBudget||speculativeEntries>speculativeEntryLimit){
      const victim=speculativeStandby.entries().next().value;
      if(!victim)break;
      remove(victim[0],victim[1]);
    }
    if(sharedStandby&&residency)return;
    // No scan or byte summation unless the standby budget is exceeded.
    while (residentBytes>byteBudget||entries.size>entryLimit) {
      const victim = standby.entries().next().value??[...warm].find(([key, entry]) => !protectedEntry(key, entry));
      if (!victim)break;
      remove(victim[0], victim[1]);
    }
  }
  const unused=(key,entry)=>entries.get(key)===entry&&entry.pending&&!entry.users&&!entry.unscoped;
  function cancelOrphan(key,entry){
    clearOrphan(key,entry);
    if(!unused(key,entry))return;
    cancelled++;remove(key,entry,{abort:true,notify:false});
  }
  function cancelUnused(){
    for(const [key,entry] of [...orphans])cancelOrphan(key,entry);
  }
  function abortUnused(key,entry){
    queueMicrotask(()=>{
      if(!unused(key,entry))return;
      if(orphans.has(key))return;
      if(orphanGraceMs>0&&maxOrphans>0&&entry.priority>=0&&!residency?.isUnderPressure?.()){
        while(orphans.size>=maxOrphans){
          const [old,row]=orphans.entries().next().value;cancelOrphan(old,row);
        }
        orphans.set(key,entry);
        entry.orphanTimer=setTimer(()=>cancelOrphan(key,entry),orphanGraceMs);
      }else cancelOrphan(key,entry);
    });
  }
  function consume(key, entry, signal) {
    if(clearOrphan(key,entry))counters.orphanRejoins++;
    entry.lastUsed = performance.now();
    if (!signal) {if (entry.pending)entry.unscoped = true; sync(key, entry); return entry.promise;}
    entry.users++; sync(key, entry);
    return waitForConsumer(entry.promise, signal).finally(() => {
      entry.users--; sync(key, entry);
      if (entry.pending&&!entry.users&&!entry.unscoped)abortUnused(key, entry);
      else if (!entry.pending&&!entry.users)trim();
    });
  }
  function promote(key,priority){
    const entry=entries.get(key);
    if(!entry?.pending||priority<=entry.priority)return false;
    entry.priority=priority;if(priority>=0&&entry.speculativeOnly){entry.speculativeOnly=false;counters.speculativePromotions++;}
    for(const notify of entry.priorityListeners)notify();return true;
  }
  function read(key, load, signal = null, {priority = 0} = {}) {
    if (disposed||signal?.aborted)return Promise.reject(signal?.reason??new DOMException('Render packet cache disposed','AbortError'));
    const existing = entries.get(key);
    if (existing) {
      if (existing.pending)counters.joinedPending++; else counters.hits++;
      if(priority>=0&&existing.speculativeOnly){existing.speculativeOnly=false;counters.speculativePromotions++;}
      if (priority>=0&&warm.delete(key))warmBytes-=existing.bytes;
      promote(key,priority);
      return consume(key, existing, signal);
    }
    const entry = {pending:true, bytes:0, promise:null, controller:new AbortController(), users:0, unscoped:false, lastUsed:performance.now(), buffers:null, priority,speculativeOnly:priority<0, priorityListeners:new Set()};
    const readPriority = () => entry.priority;
    readPriority.subscribe = notify => {entry.priorityListeners.add(notify); return () => entry.priorityListeners.delete(notify);};
    entries.set(key, entry); pendingCount++; counters.misses++;
    entry.promise = Promise.resolve().then(() => {
      entry.controller.signal.throwIfAborted(); return load(entry.controller.signal, readPriority);
    }).then(value => {
      entry.controller.signal.throwIfAborted();
      if (entries.get(key)===entry) {
        if(clearOrphan(key,entry))counters.orphanCompletions++;
        entry.pending = false; pendingCount--; entry.value=value; entry.buffers = renderPacketBuffers(value?.packet??value);
        entry.extraBytes=Math.max(0,Number(estimateExtraBytes(value,key))||0);
        entry.bytes = renderBufferBytes(entry.buffers,entry.extraBytes);
        residentBytes+=entry.bytes; sync(key, entry); trim();
      }
      return value;
    }).catch (error => {
      if (entries.get(key)===entry&&!entry.controller.signal.aborted&&error?.name!=='AbortError'&&!error?.cancelled)counters.failed++;
      remove(key, entry, {abort:true, notify:false}); entry.controller.abort(); throw error;
    });
    return consume(key, entry, signal);
  }
  // Called only after a complete synchronous pair has been proved ready
  // and leased. Borrowed speculative packets become ordinary foreground
  // hits without a new promise, decoder task or network request.
  function claimReady(key){
    const entry=entries.get(key);
    if(!entry||entry.pending)return false;
    counters.hits++;
    if(entry.speculativeOnly){entry.speculativeOnly=false;counters.speculativePromotions++;}
    if(warm.delete(key))warmBytes-=entry.bytes;
    entry.lastUsed=performance.now();sync(key,entry);return true;
  }
  // Remember only the first successful publication of a resident packet.
  // The mark belongs to that entry, not a second unbounded history cache;
  // eviction removes it, and a missing packet can never prove warm coverage.
  function markPublished(key,epoch){
    const entry=entries.get(key);
    if(!entry||entry.pending||!Number.isSafeInteger(epoch)||epoch<0)return false;
    if(entry.publishedEpoch===undefined){entry.publishedEpoch=epoch;counters.publishedEntries++;return true;}
    return false;
  }
  function wasPublishedBefore(key,epoch){
    const entry=entries.get(key);
    return !!entry&&!entry.pending&&entry.publishedEpoch!==undefined&&entry.publishedEpoch<epoch;
  }
  function retain(keys) {
    const next=keys instanceof Set?keys:new Set(keys),changed=new Set();
    if(retained.size===next.size&&[...retained].every(key=>next.has(key)))return;
    for (const key of retained)if (!next.has(key))changed.add(key);
    for (const key of next)if (!retained.has(key))changed.add(key);
    retained = new Set(next);
    for (const key of changed) {const entry = entries.get(key); if (entry) {entry.lastUsed = performance.now(); sync(key, entry);}}
    trim();
  }
  function holdWarm(key, limit) {
    const entry = entries.get(key); if (!entry||entry.pending||retained.has(key)||entry.bytes>limit)return false;
    if (!warm.has(key)) {warm.set(key, entry); warmBytes+=entry.bytes;}
    while (warmBytes>limit&&warm.size) {const [old, row] = warm.entries().next().value; warm.delete(old); warmBytes-=row.bytes; sync(old, row);}
    sync(key, entry); trim(); return warm.has(key);
  }
  function releaseWarm(keys = null) {
    const keep = keys?new Set(keys):null;
    for (const [key, entry] of [...warm])if (!keep||!keep.has(key)) {warm.delete(key); warmBytes-=entry.bytes; sync(key, entry);}
    trim();
  }
  function memoryEntries() {
    return [...entries].filter(([, entry]) => !entry.pending).map(([key, entry]) => ({key:entry, buffers:entry.buffers, extraBytes:entry.extraBytes, lastUsed:entry.lastUsed,
      protected:protectedEntry(key, entry), evict:() => remove(key, entry)}));
  }
  function stats() {return {entries:entries.size, residentBytes, pending:pendingCount, cancelled,gracePending:orphans.size, warmBytes, warmEntries:warm.size, speculativeBytes,speculativeEntries,
    speculativeByteBudget:Number.isFinite(speculativeByteBudget)?speculativeByteBudget:null,
    speculativeEntryLimit:Number.isFinite(speculativeEntryLimit)?speculativeEntryLimit:null,byteBudget, entryLimit, ...counters};}
  function dispose() {disposed = true; for (const [key, entry] of entries)remove(key, entry, {abort:true, notify:false}); retained.clear(); standby.clear();}
  return Object.freeze({read,promote,claimReady,markPublished,wasPublishedBefore, retain, holdWarm, releaseWarm,cancelUnused, memoryEntries, has:key => entries.has(key),
    // Synchronous optional GPU warming never starts I/O or changes recency.
    peek(key){const entry=entries.get(key);return entry&&!entry.pending?entry.value:undefined;},
    packetState:key=>{const entry=entries.get(key);return !entry?'missing':entry.pending?'pending':'ready';},canSpeculate,stats, dispose});
}

// Incremental ledger: register immutable CPU backing buffers by identity,
// update only changed resources, and search standby entries only under
// pressure. A snapshot owner is refreshed explicitly, not every hover.
export function createRenderResidencyBudget(byteBudget, {standbyBudget=byteBudget,groups = {},now=()=>performance.now()} = {}) {
  const rows = new Map(), refs = new Map(), standby = new Map(), standbyGroups = new Map(), owners = new Set(), dirtyOwners = new Set(), totals = new Map();
  let cpu = 0, extra = 0, protectedCpu = 0, protectedExtra = 0, protectedEntries = 0, evicted = 0, updates = 0, ownerRefreshes = 0;
  const reservations = new Map(), listeners = new Set(); let workingBytes = 0, peakWorkingBytes = 0, peakTotalBytes = 0, overflowCount = 0;
  let reclaimDirty=true,pressureBlocked=false,reclaimPasses=0,avoidedAliasEvictions=0;
  function updatePressure(){
    const used=protectedCpu+protectedExtra+workingBytes;
    pressureBlocked=pressureBlocked?used>byteBudget*.75:used>=byteBudget*.9;
  }
  function peak() {peakTotalBytes = Math.max(peakTotalBytes, cpu+extra+workingBytes);updatePressure();}
  function changed() {updatePressure();for (const listener of listeners)listener();}
  function groupDelta(row, sign) {
    for (const group of row.groups??[]) {
      const limit = groups[group]; if (!limit||limit.standbyOnly&&row.protected)continue;
      let total = totals.get(group); if (!total) {total = {bytes:0, count:0}; totals.set(group, total);}
      total.bytes+=sign*row.localBytes; total.count+=sign;
    }
  }
  function detach(key, row) {
    standby.delete(key); for (const group of row.groups??[])standbyGroups.get(group)?.delete(key);
    extra-=row.extraBytes; groupDelta(row, -1);
    if (row.protected) {protectedExtra-=row.extraBytes;protectedEntries--;}
    for (const buffer of row.buffers) {
      const entry = refs.get(buffer); if (!entry)continue;
      if (row.protected&&--entry.protectedCount===0)protectedCpu-=entry.bytes;
      if (--entry.count===0) {refs.delete(buffer); cpu-=entry.bytes;}
    }
  }
  function set(key, source) {
    const before=cpu+extra,protectedBefore=protectedCpu+protectedExtra,old=rows.get(key);
    const buffers = source.buffers instanceof Set?source.buffers:new Set(source.buffers??[]);
    // Recency-only updates do not change backing-buffer references or byte
    // totals. Keep the existing entry in the standby/group indexes.
    if(old&&old.buffers===buffers&&old.extraBytes===(source.extraBytes??0)&&Boolean(old.protected)===Boolean(source.protected)&&
       Boolean(old.evict)===Boolean(source.evict)&&(old.groups??[]).length===(source.groups??[]).length&&(old.groups??[]).every((group,i)=>group===source.groups[i])){
      old.lastUsed=source.lastUsed;old.evictionPriority=source.evictionPriority;
      old.retentionPriority=source.retentionPriority;old.retentionUntil=source.retentionUntil;old.evict=source.evict;return;
    }
    const row = {...source, buffers, extraBytes:source.extraBytes??0,
      localBytes:renderFootprintBytes({buffers, extraBytes:source.extraBytes})};
    if (old)detach(key, old);
    rows.set(key, row); extra+=row.extraBytes; groupDelta(row, 1);
    if (row.protected) {protectedExtra+=row.extraBytes;protectedEntries++;}
    for (const buffer of buffers) {
      let entry = refs.get(buffer);
      if (!entry) {entry = {count:0,protectedCount:0,bytes:buffer.byteLength}; refs.set(buffer, entry); cpu+=entry.bytes;}
      entry.count++;
      if (row.protected&&entry.protectedCount++===0)protectedCpu+=entry.bytes;
    }
    if (!row.protected&&typeof row.evict==='function') {
      standby.set(key, row);
      for (const group of row.groups??[]) {let members = standbyGroups.get(group); if (!members) {members = new Map(); standbyGroups.set(group, members);}members.set(key, row);}
    }
    updates++;reclaimDirty=true;peak();
    if(cpu+extra<before||protectedCpu+protectedExtra<protectedBefore)changed();
  }
  function remove(key) {
    const row = rows.get(key); if (!row)return false;
    rows.delete(key); detach(key, row); updates++;reclaimDirty=true; changed(); return true;
  }
  function register(read) {
    const owner = {read, keys:new Map()}; owners.add(owner); dirtyOwners.add(owner);reclaimDirty=true;
    const invalidate=()=>{if(owners.has(owner)){dirtyOwners.add(owner);reclaimDirty=true;}};
    invalidate.dispose = () => {
      owners.delete(owner); dirtyOwners.delete(owner);
      for (const key of owner.keys.values())remove(key); owner.keys.clear();
    };
    return invalidate;
  }
  function refreshOwners() {
    for (const owner of [...dirtyOwners]) {
      dirtyOwners.delete(owner); ownerRefreshes++;
      const next = new Map();
      owner.read().forEach((row, i) => {
        const id = row.key??i, key = owner.keys.get(id)??{};
        next.set(id, key);
        const evict = typeof row.evict==='function'?() => {if (owner.keys.get(id)===key)owner.keys.delete(id); row.evict();}:undefined;
        set(key, {...row, evict});
      });
      for (const [id, key] of owner.keys)if (!next.has(id))remove(key);
      owner.keys = next;
    }
  }
  function reclaimableBytes(row){
    let bytes=row.extraBytes;
    for(const buffer of row.buffers)if(refs.get(buffer)?.count===1)bytes+=buffer.byteLength;
    return bytes;
  }
  function evictUntil(over, candidates, global=false) {
    if (!over()||!candidates?.size)return;
    // Speculative content first; preserve costly, reusable GPU resources
    // and foreground CPU packets until their space is actually needed.
    // A short LOD preference is never a protection or a new budget.
    // Ignore it once expired or under actual protected-memory pressure.
    const time=now();
    const priority=row=>!pressureBlocked&&row.retentionUntil>time?
      Math.max(row.evictionPriority??1,row.retentionPriority??1):row.evictionPriority??1;
    const ordered=[...candidates].sort((a,b)=>global?
      priority(a[1])-priority(b[1])||(a[1].lastUsed??0)-(b[1].lastUsed??0):
      (a[1].lastUsed??0)-(b[1].lastUsed??0));
    const aliases=[];
    const evict=(key,row)=>{remove(key);evicted++;row.evict();};
    for(const [key,row] of ordered){
      if(!over())break;
      if(standby.get(key)!==row)continue;
      // A CPU cache alias can share its entire backing store with a
      // resident GPU resource. Dropping it alone frees nothing and
      // unnecessarily forces a later decode. Only fall back if necessary.
      if(global&&reclaimableBytes(row)===0){aliases.push([key,row]);continue;}
      evict(key,row);
    }
    for(const [key,row] of aliases){
      if(standby.get(key)!==row)continue;
      if(!over()){avoidedAliasEvictions++;continue;}
      // Removing all-standby aliases may release a shared backing store.
      // Never discard an alias whose buffers are still protected.
      if(!reclaimableBytes(row)&&[...row.buffers].every(buffer=>(refs.get(buffer)?.protectedCount??0)>0)){avoidedAliasEvictions++;continue;}
      evict(key,row);
    }
  }
  // Reclaim only after a changed owner/footprint or a real allocation needs
  // headroom. Ordinary motion never needs a full diagnostic snapshot.
  function reclaim(headroom=0){
    if(!reclaimDirty&&!dirtyOwners.size&&cpu+extra+workingBytes+headroom<=byteBudget)return false;
    const before=evicted;reclaimPasses++;refreshOwners();
    if(reclaimDirty){
      reclaimDirty=false;
      for(const [group,limit] of Object.entries(groups)){
        const over=()=>{const total=totals.get(group);return total&&(total.bytes>(limit.byteBudget??Infinity)||total.count>(limit.entryLimit??Infinity));};
        evictUntil(over,standbyGroups.get(group));
      }
    }
    // Protect the active sphere without expanding the device's standby cache.
    // Shared backing stores count only once, in the protected working set.
    evictUntil(()=>cpu+extra+workingBytes+headroom>byteBudget||
      cpu+extra-protectedCpu-protectedExtra>standbyBudget,standby,true);
    return evicted!==before;
  }
  function trim(headroom=0){reclaim(headroom);return stats();}
  // Reserve work before I/O/allocation; optional work may be declined.
  function reserve(bytes, {kind = 'work', optional = false, speculative = false, trimFirst = true} = {}) {
    const size = Math.max(0, Number(bytes)||0);
    if(speculative&&cpu+extra+workingBytes+size>standbyBudget)return null;
    if(trimFirst)reclaim(size);
    if (cpu+extra+workingBytes+size>byteBudget) {
      if (optional)return null;
      overflowCount++;
    }
    const token = {}; reservations.set(token, {size, kind}); workingBytes+=size;
    peakWorkingBytes = Math.max(peakWorkingBytes, workingBytes); peak();
    let released = false;
    return () => {
      if (released)return; released = true;
      const row = reservations.get(token); if (!row)return;
      reservations.delete(token); workingBytes-=row.size; changed();
    };
  }
  function withTemporary(bytes, kind, work) {
    const release = reserve(bytes, {kind, trimFirst:false});
    try {return work();}finally {release();}
  }
  function onChange(callback) {listeners.add(callback); return () => listeners.delete(callback);}
  function stats() {
    const byKind = {}; for (const row of reservations.values())byKind[row.kind] = (byKind[row.kind]??0)+row.size;
    return {residentBytes:cpu+extra, cpuBytes:cpu, deviceAndOtherBytes:extra, workingBytes, totalBytes:cpu+extra+workingBytes,
      protectedBytes:protectedCpu+protectedExtra, protectedCpuBytes:protectedCpu, protectedDeviceAndOtherBytes:protectedExtra,protectedEntries,
      unprotectedBytes:cpu+extra-protectedCpu-protectedExtra,
      peakWorkingBytes, peakTotalBytes, overflowCount, workingByKind:byKind, evicted,avoidedAliasEvictions, byteBudget, entries:rows.size, standby:standby.size, updates, ownerRefreshes,reclaimPasses};
  }
  function dispose() {owners.clear(); dirtyOwners.clear(); rows.clear(); refs.clear(); standby.clear(); standbyGroups.clear(); totals.clear(); reservations.clear(); listeners.clear(); cpu = extra = workingBytes = protectedCpu = protectedExtra = protectedEntries = 0;pressureBlocked=false;reclaimDirty=true;}
  return Object.freeze({register,set,remove,trim,reclaim,reserve,withTemporary,onChange,stats,dispose,syncOwners:refreshOwners,hasDirtyOwners:()=>dirtyOwners.size>0,isUnderPressure:()=>pressureBlocked,
    pressure:() => ({totalBytes:cpu+extra+workingBytes, protectedBytes:protectedCpu+protectedExtra, workingBytes, byteBudget})});
}

// Admit a bounded number of downloads + Worker inputs, not only Worker calls.
// A required oversize packet runs alone. Queued work never acquires bytes.
export function createRenderLoadGate({concurrency, byteBudget, residency = null, overflowAllowance = Infinity}) {
  let active = 0, foreground = 0, speculative = 0, bytes = 0, closed = false, peakBytes = 0, peakActive = 0, bypasses = 0, pressureSkips = 0;
  let pumpQueued = false, pumping = false, handoffs = 0;
  const idleListeners = new Set();
  const schedule = () => {if (closed||pumpQueued)return; pumpQueued = true; queueMicrotask(() => {pumpQueued = false; pump();});};
  const pending = createWorkerAdmissionQueue(schedule), queue = pending.rows;
  const off = residency?.onChange(schedule);
  function notifyIdle() {if (!active&&!queue.length&&!bytes)for (const listener of [...idleListeners])listener();}
  // Source files in an admitted batch are already covered by its reservation.
  // Let them drain that reservation if a higher priority packet cannot fit.
  const admittedReadIndex = () => queue.findIndex(row =>
    row.bytes===0 && canStartGlobeWork(row.priority,active,speculative));
  function pump() {
    if (closed||pumping)return;
    pumping = true;
    try {
      pending.sort();
      while (queue.length&&active<concurrency) {
        const head = queue[0];
        if (!canStartGlobeWork(head.priority,active,speculative))break;
        let at = 0;
        if (head.bytes && bytes>0 && bytes+head.bytes>byteBudget) {
          at = head.bypassed<2 && head.priority>=0
            ? queue.findIndex((row,i)=>i>0 && row.priority===head.priority && bytes+row.bytes<=byteBudget)
            : -1;
          if (at<0)at=admittedReadIndex();
          if (at<0)break;
          if(queue[at].bytes){head.bypassed++;bypasses++;}
        }
        let row = queue[at];
        if (row.signal?.aborted) {pending.take(at); row.reject(row.signal.reason); continue;}
        const pressure=residency?.pressure();
        const allowOverflow=row.priority>=10&&active===0&&bytes===0&&(!pressure||
          pressure.protectedBytes+pressure.workingBytes+row.bytes<=pressure.byteBudget+overflowAllowance);
        let release;
        if (row.bytes && residency && !(release=residency.reserve(row.bytes, {kind:row.kind, optional:!allowOverflow,speculative:row.priority<0,trimFirst:row.priority>=0}))) {
          // Visible-margin work can wait for admitted loads to release their
          // reservations; speculative work still yields to the foreground.
          if (row.priority>=0&&(active>0||bytes>0)){
            at=admittedReadIndex();
            if(at<0)break;
            row=queue[at];
          }else{
            pending.take(at); pressureSkips++;
            row.reject(Object.assign(new RangeError('Render preparation memory pressure'), {
              code:'PL-THREE-MEMORY-PRESSURE',memoryPressure:true,requestedBytes:row.bytes})); continue;
          }
        }
        pending.take(at);
        const isSpeculative = row.priority<0;
        active++; if (isSpeculative)speculative++; else foreground++;
        bytes+=row.bytes; peakActive = Math.max(peakActive, active); peakBytes = Math.max(peakBytes, bytes);
        let slotReleased = false, reservationReleased = false;
        const releaseSlot = () => {
          if (slotReleased)return;
          slotReleased = true;
          active--; if (isSpeculative)speculative--; else foreground--;
        };
        const handoff = () => {
          if (slotReleased)return;
          handoffs++; releaseSlot();
          if (residency)schedule(); else pump();
          notifyIdle();
        };
        const releaseAdmission = () => {
          if (reservationReleased)return;
          reservationReleased = true; releaseSlot();
          bytes-=row.bytes; release?.();
          if (residency)schedule(); else pump();
          notifyIdle();
        };
        Promise.resolve().then(() => {row.signal?.throwIfAborted(); return row.task({handoff});}).then(
          value => {releaseAdmission(); row.resolve(value);},
          error => {releaseAdmission(); row.reject(error);},
        );
      }
    }finally {pumping = false; notifyIdle();}
  }
  function run({bytes:estimate = 0, priority = 0, signal, kind = 'packet'}, task) {
    if (closed||signal?.aborted)return Promise.reject(signal?.reason??new DOMException('Render load gate closed','AbortError'));
    return pending.enqueue({bytes:Math.max(1, Number(estimate)||1), priority, signal, kind, bypassed:0}, task, residency?schedule:pump);
  }
  function runBatch(options,sources,read,combine) {
    return run(options,async({handoff})=>{
      const stopped=new AbortController();
      const signal=options.signal?AbortSignal.any([options.signal,stopped.signal]):stopped.signal;
      const results=new Array(sources.length);
      let next=0;
      async function lane(){
        while(next<sources.length && !signal.aborted){
          const index=next++;
          try{
            if(closed)throw new DOMException('Render load gate closed','AbortError');
            results[index]=await pending.enqueue({bytes:0,signal,priority:options.priority},async()=>{
              try{return await read(sources[index],signal);}
              catch(error){stopped.abort(error);throw error;}
            },residency?schedule:pump);
          }catch(error){stopped.abort(error);return;}
        }
      }
      // Queue each individual transport at the current consumer priority.
      // The batch holds only its byte reservation through the Worker handoff.
      handoff();
      // Keep the next wave eligible before active slots are released. A
      // promoted batch must compete at its new priority even on one slot.
      const lanes=Math.min(sources.length,2*concurrency);
      await Promise.all(Array.from({length:lanes},lane));
      signal.throwIfAborted();
      return combine(results);
    });
  }
  function onIdle(callback) {idleListeners.add(callback); if (!active&&!queue.length&&!bytes)schedule(); return () => idleListeners.delete(callback);}
  function dispose() {
    closed = true; off?.(); idleListeners.clear();
    pending.rejectAll(new DOMException('Render load gate closed','AbortError'));
  }
  return Object.freeze({run, runBatch, onIdle, dispose, stats:() => ({active, foreground, speculative, queued:queue.length, reservedBytes:bytes, peakBytes, peakActive, bypasses, pressureSkips, handoffs, byteBudget, concurrency})});
}
