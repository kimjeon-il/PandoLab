import { createRenderPacketCache, renderCacheBudget, touchRenderCache, GLOBE_NAVIGATION_CACHE_REUSE } from './render-cache-budget.js';
import { createGlobeChunkCatalog, globeChunkSetContains, globeChunkContentIdentity, prepareGlobeChunkRows } from './globe-view-mesh-assets.js';
import { GLOBE_FINE_LOD, globeChunkLod } from './globe-lod.js';
import { batchGlobeStrokeDescriptors } from './globe-stroke-batches.js';

// The same immutable Cartesian descriptor index is used for water, lakes
// and all river tiers.
export function createGlobePhysicalAssets({loadMesh,loadStroke,byteBudget=renderCacheBudget().physicalCpuBytes,
  strokeBatchBytes=renderCacheBudget().borderBatchBytes,residency=null,speculativeByteBudget=Infinity}) {
  const contexts=new Map(),pending=new Map();
  let synchronousPacketHits=0;
  function batchRiverChunks(rows) {
    // Lossless batching only. Source LOD is the sole simplification step.
    return batchGlobeStrokeDescriptors(rows,{
      prefix:'river-batch',byteBudget:strokeBatchBytes,maxSources:64,
      groupKey:row=>row.role+':'+String(globeChunkLod(row))+':'+String(row.minZoom??'')+':'+String(row.catalogPage??''),
    });
  }
  let retained = [], disposed = false;
  function createDescriptor(spec,rows) {
    const features=new Map(spec.waters.map(row=>[row.id,row.feature]));
    const meshes=rows.filter(row=>row.kind==='mesh').map(row=>row.role==='water'?{...row,feature:features.get(row.id)}:row);
    const rivers=rows.filter(row=>row.role==='river');
    return {spec,meshes:createGlobeChunkCatalog(meshes,{fixedMeshes:true}),strokes:createGlobeChunkCatalog([...batchRiverChunks(rivers),...rows.filter(row=>row.role==='detail')])};
  }
  const keyOf = row => row.kind+':'+row.spec.sha256;
  const files = createRenderPacketCache({byteBudget,residency,...GLOBE_NAVIGATION_CACHE_REUSE,speculativeByteBudget,speculativeEntryLimit:128,onEvict:key => {
    for (const [identity, entry] of contexts)if (entry.plan.keys.includes(key))contexts.delete(identity);
  }});
  function read(row, signal, priority) {
    return files.read(keyOf(row), (readSignal, readPriority) => row.kind==='stroke'?
      loadStroke(row.spec, readSignal, readPriority, row):loadMesh(row.spec, readSignal, readPriority), signal, {priority});
  }
  function plan(source,{zoom=Infinity,lod=GLOBE_FINE_LOD,lakesVisible=true,riversVisible=true,cull=()=>true,strokeCull=cull}={}) {
    if (!source)throw Error('Three.js physical context is missing');
    const {spec}=source,identity=spec.identity,meshes=source.meshes.select(cull,row=>row.role==='water'||lakesVisible&&zoom>=row.minZoom,lod);
    const waters = meshes.filter(row => row.role==='water'), lakes = meshes.filter(row => row.role==='lake');
    const riverChunks=riversVisible?source.strokes.select(strokeCull,row=>zoom>=(row.minZoom??spec.riverMinZoom),lod):[];
    const rivers=riversVisible&&(zoom>=spec.riverMinZoom||riverChunks.length>0);
    const rows = [...waters, ...lakes, ...riverChunks], key = JSON.stringify([identity,lod,rivers,rows.map(globeChunkContentIdentity)]);
    return {key,spec,lod,waters,lakes,rivers,riverChunks,rows,keys:rows.map(keyOf)};
  }
  function refresh() {
    if (disposed)return;
    const active = [...retained, ...[...pending.values()].map(row => row.plan)];
    files.retain(new Set(active.flatMap(row => row.keys)));
    const protectedIds = new Set(active.map(row => row.key)), inactive = [...contexts.keys()].filter(key => !protectedIds.has(key));
    for (const key of inactive.slice(0, Math.max(0, inactive.length-4)))contexts.delete(key);
  }
  async function prepare(target, {signal = null, priority = 20} = {}) {
    if (disposed)throw new DOMException('Physical cache disposed','AbortError');
    signal?.throwIfAborted();
    const existing = touchRenderCache(contexts, target.key); if (existing)return existing;
    const pendingEntry = pending.get(target.key)??{plan:target, users:0};
    pendingEntry.users++; pending.set(target.key, pendingEntry); refresh();
    try {
      const parts=await prepareGlobeChunkRows(target.rows,{signal,priority,read,
        peek:row=>files.peek(keyOf(row)),claimReady:row=>files.claimReady(keyOf(row)),
        onReadyHit:()=>{synchronousPacketHits++;}});
      const n=target.waters.length,m=n+target.lakes.length;
      const waters=parts.slice(0,n),lakes=parts.slice(n,m),riverChunks=parts.slice(m);
      signal?.throwIfAborted(); if (disposed)throw new DOMException('Physical cache disposed','AbortError');
      const concurrent = touchRenderCache(contexts, target.key); if (concurrent)return concurrent;
      const preparedPlan=Object.freeze({...target,waters,lakes,riverChunks,rows:[...waters,...lakes,...riverChunks]});
      const result = Object.freeze({spec:target.spec, plan:preparedPlan, waters, lakes, riverChunks});
      contexts.set(target.key, result); return result;
    }finally {
      if (--pendingEntry.users===0&&pending.get(target.key)===pendingEntry)pending.delete(target.key);
      refresh();
    }
  }
  function coversWaters(have, needed) {return !!have&&have.spec.identity===needed.spec.identity&&have.lod===needed.lod&&
    globeChunkSetContains(have.waters, needed.waters);}
  function covers(have, needed) {return coversWaters(have, needed)&&(!needed.rivers||have.rivers)&&
    globeChunkSetContains(have.lakes, needed.lakes)&&globeChunkSetContains(have.riverChunks, needed.riverChunks);}
  async function warm(target, {signal, priority = -20, claim, holdBytes = 0}) {
    for (const row of target.rows) {
      signal?.throwIfAborted();
      if(files.has(keyOf(row))){if(holdBytes)files.holdWarm(keyOf(row),holdBytes);continue;}
      if(priority<0&&!files.canSpeculate(row.spec.decodedBytes))return false;
      if(!claim(row.spec,row.kind))continue;
      await read(row,signal,priority);
      if(holdBytes)files.holdWarm(keyOf(row),holdBytes);
    }
    return true;
  }
  function retain(plans) {retained = plans.filter(Boolean); refresh();}
  function dispose() {disposed = true; contexts.clear(); pending.clear(); retained = []; files.dispose();}
  const peek=row=>{const value=files.peek(keyOf(row));return value===undefined?null:{...row,[row.kind==='stroke'?'packet':'mesh']:value};};
  function prepareCached(target){
    if(disposed)return null;
    const existing=contexts.get(target.key);if(existing)return existing;
    const parts=[];
    for(const row of target.rows){const part=peek(row);if(!part)return null;parts.push(part);}
    const n=target.waters.length,m=n+target.lakes.length;
    const waters=parts.slice(0,n),lakes=parts.slice(n,m),riverChunks=parts.slice(m);
    const plan=Object.freeze({...target,waters,lakes,riverChunks,rows:parts});
    return Object.freeze({spec:target.spec,plan,waters,lakes,riverChunks});
  }
  function claimCached(value){
    for(const row of value.plan.rows)files.claimReady(keyOf(row));
    contexts.delete(value.plan.key);contexts.set(value.plan.key,value);refresh();
  }
  const markPublished=(plan,epoch)=>{for(const key of plan.keys)files.markPublished(key,epoch);};
  const wasPublishedBefore=(plan,epoch)=>plan.keys.every(key=>files.wasPublishedBefore(key,epoch));
  return Object.freeze({createDescriptor,plan, prepare,prepareCached,claimCached,markPublished,wasPublishedBefore,covers, warm, peek, packetState:row=>files.packetState(keyOf(row)), releaseWarm:() => files.releaseWarm(),cancelUnused:files.cancelUnused,promote:(plan,priority)=>{for(const row of plan.rows)files.promote(keyOf(row),priority);},retain, memoryEntries:files.memoryEntries, stats:() => ({...files.stats(), contexts:contexts.size,synchronousPacketHits}), dispose});
}
