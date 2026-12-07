import { GLOBE_GPU_MESH_BATCH_LIMITS, globeMeshCellKey, globeGpuContentKey } from './globe-gpu-batches.js';

// Estimate memory for complete geometry plans and overlapping transitions.
// Primitive and batch counts are descriptive; actual submissions are measured
// by the renderer. These estimates never change geometry precision.
const MiB=1024*1024;
const fields=['triangles','segments','drawCalls','bytes','chunks'];
export const emptyGlobeCost=()=>({triangles:0,segments:0,drawCalls:0,bytes:0,chunks:0});
export function sumGlobeCosts(...costs) {
  const total=emptyGlobeCost();
  for (const cost of costs)for (const field of fields)total[field]+=cost[field]??0;
  return total;
}
// One geometry memory ceiling. Primitive and draw counts are diagnostics,
// not independent reasons to reduce precision or withdraw visible layers.
export function globeMemoryLimits(cacheBudget,{otherBytes=0}={}) {
  const memoryFactor=Math.max(.25,Math.min(1,cacheBudget.totalRenderBytes/(320*MiB)));
  const fixedBytes=Math.max(8*MiB*memoryFactor,otherBytes);
  const bytes=Math.max(0,Math.floor(cacheBudget.totalRenderBytes-fixedBytes-cacheBudget.pendingBytes/2));
  return {bytes};
}
function primitiveCount(row,kind) {
  if (row.sources?.length)return row.sources.reduce((count,source)=>count+primitiveCount(source,kind),0);
  if (Number.isSafeInteger(row.end)&&Number.isSafeInteger(row.first)&&row.end>=row.first)return row.end-row.first;
  // Legacy unpartitioned lines (graticule) have no descriptor range.
  // The packed indices alone occupy at least 8/12 bytes per primitive.
  return Math.floor(Math.max(0,Number(row.spec?.decodedBytes)||0)/(kind==='stroke'?8:12));
}
const rowCosts=new WeakMap(), planCosts=new WeakMap(),transitionKeys=new WeakMap();
export function estimateGlobeChunkCost(row) {
  const prior=rowCosts.get(row); if (prior)return prior;
  const kind=row.kind==='stroke'||['border','river','detail','outline','graticule'].includes(row.role)?'stroke':'mesh';
  const count=primitiveCount(row,kind);
  const decoded=Math.max(0,Number(row.spec?.decodedBytes)||0);
  // CPU packet + spatial tree + immutable GPU storage.
  // These are accounting estimates, not hardware-reported allocations.
  const cost={triangles:kind==='mesh'?count:0,segments:kind==='stroke'?count:0,
    drawCalls:kind==='mesh'?1:Math.max(1,Math.ceil(count/(row.role==='outline'?8192:250_000))),
    bytes:Math.ceil(decoded*(kind==='stroke'?4:3)+count*(kind==='stroke'?24:20)+4096),chunks:1};
  rowCosts.set(row,cost); return cost;
}
function meshCompatibility(row) {
  if(row.role==='country')return 'country';
  if(row.role==='water')return 'water:'+String(row.id);
  if(row.role==='lake')return 'lake:'+String(row.minZoom);
  return null;
}
function meshVertexEstimate(row,triangles) {
  if(Number.isSafeInteger(row.vertexCount)&&row.vertexCount>=0)return row.vertexCount;
  const decoded=Math.max(0,Number(row.spec?.decodedBytes)||0);
  return Math.max(0,Math.floor((decoded-16-triangles*12)/24));
}
function estimateGlobePlan(rows) {
  let estimate=planCosts.get(rows);if(estimate)return estimate;
  const cost=emptyGlobeCost(),merged=[];let group=null;
  const flush=()=>{
    if(!group)return;
    for(const row of group.rows){const next=estimateGlobeChunkCost(row);cost.triangles+=next.triangles;cost.bytes+=next.bytes;}
    cost.drawCalls++;cost.chunks++;
    if(group.rows.length>1){
      const bytes=group.vertices*26+group.triangles*12;
      cost.bytes+=bytes;merged.push({key:globeGpuContentKey(group.rows,group.compatibility),bytes});
    }
    group=null;
  };
  for(const row of rows){
    const compatibility=meshCompatibility(row),next=estimateGlobeChunkCost(row);
    if(compatibility!==null&&row.kind!=='stroke'){
      const triangles=next.triangles,vertices=meshVertexEstimate(row,triangles);
      const cell=globeMeshCellKey(row);
      if(group&&(group.compatibility!==compatibility||group.batchKey!==row.gpuBatchKey||cell===null||group.cell!==cell||
        group.rows.length>=GLOBE_GPU_MESH_BATCH_LIMITS.maxChunks||
        group.triangles+triangles>GLOBE_GPU_MESH_BATCH_LIMITS.maxTriangles||
        group.vertices+vertices>GLOBE_GPU_MESH_BATCH_LIMITS.maxVertices))flush();
      if(!group)group={compatibility,batchKey:row.gpuBatchKey,rows:[],triangles:0,vertices:0,cell};
      group.rows.push(row);group.triangles+=triangles;group.vertices+=vertices;
    }else{flush();for(const field of fields)cost[field]+=next[field];}
  }
  flush();estimate={cost,merged};planCosts.set(rows,estimate);return estimate;
}
export function estimateGlobePlanCost(rows){return estimateGlobePlan(rows).cost;}

// Reused chunks are charged once while the previous accepted scene and its
// replacement must coexist. Content aliases with different GPU keys remain
// conservative separate charges.
export function estimateGlobeTransitionBytes(...plans) {
  let bytes=0;
  const seenRows=new Map(),seenBatches=new Map();
  // Deduplicate across old/new plans, not within one plan: duplicate
  // draw resources may have distinct GPU instances. Include each immutable
  // merged allocation as well as its underlying source packets.
  function charge(seen,counts,key,size){
    const occurrence=(counts.get(key)??0)+1;counts.set(key,occurrence);
    if(occurrence>(seen.get(key)??0)){seen.set(key,occurrence);bytes+=size;}
  }
  for(const rows of plans){
    if(!rows)continue;
    const rowCounts=new Map(),batchCounts=new Map();
    for(const row of rows){
      let key=transitionKeys.get(row);
      if(key===undefined){key=row.key===undefined?row:globeGpuContentKey([row]);transitionKeys.set(row,key);}
      charge(seenRows,rowCounts,key,estimateGlobeChunkCost(row).bytes);
    }
    for(const batch of estimateGlobePlan(rows).merged)charge(seenBatches,batchCounts,batch.key,batch.bytes);
  }
  return bytes;
}
// A memory estimate describes an already selected, complete plan. It
// cannot choose a LOD, invoke another builder, or remove required geometry.
export function measureGlobePlanMemory(cost,limits,overlapBytes=cost.bytes){
  if(!Number.isFinite(cost.bytes)||cost.bytes<0||!Number.isFinite(overlapBytes)||overlapBytes<0)
    throw Object.assign(new RangeError('Invalid globe plan memory estimate'),{code:'PL-THREE-PLAN-COST',cost:{...cost},overlapBytes});
  return cost.bytes>limits.bytes||overlapBytes>limits.bytes;
}
// Recovery is scoped to the last failed view, not to the entire document
// lifetime. Only one trial is admitted for unchanged pressure and view.
export function isGlobeMemoryPressure(cause) {
  return cause?.memoryPressure===true;
}

export function createGlobePressureRecovery({now=()=>globalThis.performance?.now?.()??Date.now(),cooldownMs=1200}={}) {
  let active=false, retryAt=0, lastProbe=null, attempts=0, reason=null;
  const used=pressure=>pressure.protectedBytes+pressure.workingBytes;
  function enter(cause) {
    if (active||!isGlobeMemoryPressure(cause))return false;
    active=true;reason=cause.code??'memory-pressure';
    retryAt=now()+Math.max(0,cooldownMs);return true;
  }
  function nextDelay(key,pressure) {
    const bytes=used(pressure),cap=pressure.byteBudget;
    if (!active||!Number.isFinite(bytes)||!Number.isFinite(cap)||cap<=0||bytes>cap*.8)return null;
    if (lastProbe?.key===key&&lastProbe.bytes-bytes<Math.max(4*MiB,cap*.1))return null;
    return Math.max(0,retryAt-now());
  }
  function restore(key,pressure) {
    if (nextDelay(key,pressure)!==0)return false;
    lastProbe={key,bytes:used(pressure)};attempts++;active=false;return true;
  }
  function reset() {active=false;retryAt=0;lastProbe=null;attempts=0;reason=null;}
  return Object.freeze({enter,nextDelay,restore,reset,active:()=>active,
    stats:()=>({active,attempts,reason,retryAt})});
}

// Only selection outlines are optional. Every eligible river, including
// detail, is already part of required geometry in the physical plan.
export function admitGlobeOutlines(rows,{required,limits,resident=()=>false,groups=rows.map(row=>[row])}){
  const kept=new Set(rows.filter(resident));
  // Existing outline packets already occupy memory. Estimates may prevent
  // new preparation, never withdraw resident outlines merely to fit a plan.
  let used=[...kept].reduce((sum,row)=>sum+estimateGlobeChunkCost(row).bytes,0);
  const available=Math.max(0,limits.bytes-required.bytes);
  // An outline owner can share packets with another owner. Charge only
  // missing packets and reserve them together before starting the group.
  for(const group of groups){
    const missing=[...new Set(group)].filter(row=>!kept.has(row));
    if(!missing.length)continue;
    const costs=missing.map(row=>estimateGlobeChunkCost(row).bytes);
    if(costs.some(bytes=>!Number.isFinite(bytes)||bytes<0))continue;
    const bytes=costs.reduce((sum,cost)=>sum+cost,0);
    if(used+bytes>available)continue;
    for(const row of missing)kept.add(row);
    used+=bytes;
  }
  return rows.filter(row=>kept.has(row));
}
