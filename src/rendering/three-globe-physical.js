import { createRenderPacketCache, renderCacheBudget, touchRenderCache, GLOBE_NAVIGATION_CACHE_REUSE } from './render-cache-budget.js';
import { createGlobeChunkCatalog, globeChunkSetContains, globeChunkContentIdentity } from './globe-view-mesh-assets.js';
import { GLOBE_FINE_LOD, globeChunkLod } from './globe-lod.js';
import { batchGlobeStrokeDescriptors } from './globe-spatial-aggregate.js';

// The same immutable Cartesian descriptor index is used for water, lakes
// and all river tiers.
export function createGlobePhysicalAssets({loadMesh,loadStroke,byteBudget=renderCacheBudget().physicalCpuBytes,
  strokeBatchBytes=renderCacheBudget().borderBatchBytes,residency=null}) {
  const contexts=new Map(),pending=new Map();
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
  function createDetailDescriptor(rows) {return createGlobeChunkCatalog(rows.filter(row=>row.role==='detail'));}
  const keyOf = row => row.kind+':'+row.spec.sha256;
  const files = createRenderPacketCache({byteBudget,residency,...GLOBE_NAVIGATION_CACHE_REUSE,onEvict:key => {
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
      const [waters, lakes, riverChunks] = await Promise.all([
        Promise.all(target.waters.map(async row => ({...row, mesh:await read(row, signal, priority)}))),
        Promise.all(target.lakes.map(async row => ({...row, mesh:await read(row, signal, priority)}))),
        Promise.all(target.riverChunks.map(async row=>({...row,packet:await read(row,signal,priority)}))),
      ]);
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
    for (const row of target.rows) {signal?.throwIfAborted(); if (files.has(keyOf(row))) {if (holdBytes)files.holdWarm(keyOf(row), holdBytes); continue;}if (!claim(row.spec, row.kind))continue; await read(row, signal, priority); if (holdBytes)files.holdWarm(keyOf(row), holdBytes);}
  }
  function detailPlan(source,{zoom,lod=GLOBE_FINE_LOD,strokeCull=()=>true}) {
    return source?source.select(strokeCull,row=>zoom>=row.minZoom,lod):[];
  }
  function retain(plans) {retained = plans.filter(Boolean); refresh();}
  function dispose() {disposed = true; contexts.clear(); pending.clear(); retained = []; files.dispose();}
  return Object.freeze({createDescriptor,createDetailDescriptor,plan, prepare, coversWaters, covers, warm, releaseWarm:() => files.releaseWarm(),cancelUnused:files.cancelUnused,promote:(plan,priority)=>{for(const row of plan.rows)files.promote(keyOf(row),priority);},detailPlan,
    readDetail:(row, signal) => read(row, signal, 5), retain, memoryEntries:files.memoryEntries, stats:() => ({...files.stats(), contexts:contexts.size}), dispose});
}
