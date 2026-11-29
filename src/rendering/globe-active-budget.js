import { GLOBE_GPU_MESH_BATCH_LIMITS, canAppendGlobeMeshCell, includeGlobeMeshCell, globeMeshCellKey, globeMeshCellState } from './globe-draw-compaction.js';

// Bound active viewport work before packet I/O, not just standby cache bytes.
// Estimates deliberately include all primitives in admitted chunks, even
// when the GPU/CPU culler will reject part of them. Never drop required land
// or water chunks to make a fine tier fit.
const MiB=1024*1024;
const fields=['triangles','segments','drawCalls','bytes','chunks'];
export const emptyGlobeCost=()=>({triangles:0,segments:0,drawCalls:0,bytes:0,chunks:0});
export function sumGlobeCosts(...costs) {
  const total=emptyGlobeCost();
  for (const cost of costs)for (const field of fields)total[field]+=cost[field]??0;
  return total;
}
export function globeCostFits(cost,limit) {
  return fields.every(field=>Number.isFinite(cost[field])&&cost[field]>=0&&cost[field]<=limit[field]);
}
export function globeBudgetViolations(cost,limit) {
  return fields.filter(field=>!Number.isFinite(cost[field])||cost[field]>limit[field]);
}
// One geometry memory ceiling. Primitive and draw counts are diagnostics,
 // not independent reasons to reduce precision or withdraw visible layers.
export function globeActiveLimits(cacheBudget,{tier='medium',otherBytes=0}={}) {
  const memoryFactor=Math.max(.25,Math.min(1,cacheBudget.totalRenderBytes/(320*MiB)));
  const quality=tier==='coarse'?.65:tier==='high'?1.2:1;
  const fixedBytes=Math.max(8*MiB*memoryFactor,otherBytes);
  const bytes=Math.max(0,Math.floor(cacheBudget.totalRenderBytes-fixedBytes-cacheBudget.pendingBytes/2));
  return {bytes, labelCandidates:Math.floor(768*quality*memoryFactor)};
}
export const globePlanFits=(cost,limits,overlapBytes=cost.bytes)=>
  Number.isFinite(cost.bytes)&&cost.bytes>=0&&cost.bytes<=limits.bytes&&
  Number.isFinite(overlapBytes)&&overlapBytes>=0&&overlapBytes<=limits.bytes;

function primitiveCount(row,kind) {
  if (row.sources?.length)return row.sources.reduce((count,source)=>count+primitiveCount(source,kind),0);
  if (Number.isSafeInteger(row.end)&&Number.isSafeInteger(row.first)&&row.end>=row.first)return row.end-row.first;
  // Legacy unpartitioned lines (graticule) have no descriptor range.
  // The packed indices alone occupy at least 8/12 bytes per primitive.
  return Math.floor(Math.max(0,Number(row.spec?.decodedBytes)||0)/(kind==='stroke'?8:12));
}
const rowCosts=new WeakMap(), planCosts=new WeakMap();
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
export function estimateGlobePlanCost(rows) {
  let cost=planCosts.get(rows); if(cost)return cost;
  cost=emptyGlobeCost();let group=null;
  const flush=()=>{
    if(!group)return;
    for(const row of group.rows){const next=estimateGlobeChunkCost(row);cost.triangles+=next.triangles;cost.bytes+=next.bytes;}
    cost.drawCalls++;cost.chunks++;
    if(group.rows.length>1)cost.bytes+=group.vertices*26+group.triangles*12;
    group=null;
  };
  for(const row of rows){
    const compatibility=meshCompatibility(row),next=estimateGlobeChunkCost(row);
    if(compatibility!==null&&row.kind!=='stroke'){
      const triangles=next.triangles,vertices=meshVertexEstimate(row,triangles);
      const cell=globeMeshCellKey(row);
      if(group&&(group.compatibility!==compatibility||group.batchKey!==row.gpuBatchKey||!canAppendGlobeMeshCell(group,cell)||
        group.rows.length>=GLOBE_GPU_MESH_BATCH_LIMITS.maxChunks||
        group.triangles+triangles>GLOBE_GPU_MESH_BATCH_LIMITS.maxTriangles||
        group.vertices+vertices>GLOBE_GPU_MESH_BATCH_LIMITS.maxVertices))flush();
      if(!group)group={compatibility,batchKey:row.gpuBatchKey,rows:[],triangles:0,vertices:0,...globeMeshCellState(cell)};
      else includeGlobeMeshCell(group,cell);
      group.rows.push(row);group.triangles+=triangles;group.vertices+=vertices;
    }else{flush();for(const field of fields)cost[field]+=next[field];}
  }
  flush();planCosts.set(rows,cost);return cost;
}

// Reused chunks are charged once while the previous accepted scene and its
// replacement must coexist. Content aliases with different GPU keys remain
// conservative separate charges.
export function estimateGlobeTransitionBytes(...plans) {
  let bytes=0;
  const seen=new Set();
  for (const rows of plans)for (const row of rows??[]) {
    const key=row.key===undefined?row:(row.role??row.kind??'mesh')+':'+row.key;
    if (seen.has(key))continue;
    seen.add(key);bytes+=estimateGlobeChunkCost(row).bytes;
  }
  return bytes;
}
export function globeBudgetError(cost,limits) {
  const exceeded=globeBudgetViolations(cost,limits);
  return Object.assign(new RangeError('Required globe geometry exceeds active render budget: '+exceeded.join(', ')),
    {code:'PL-THREE-ACTIVE-BUDGET',cost:{...cost},limits:{...limits},exceeded});
}
// Reduce framebuffer allocation before borrowing memory from mandatory geometry.
export function globeRenderPixelRatio(cacheBudget,width,height,nativeDpr=1) {
  const native=Math.max(1,Number(nativeDpr)||1),pixels=Math.max(1,width*height);
  const cap=Math.floor(Math.sqrt(cacheBudget.totalRenderBytes*.12/(pixels*12))*4)/4;
  return Math.max(1,Math.min(native,cap));
}

// Admit the complete requested LOD against the same memory ceiling, including
// the old/new overlap. Never lower the LOD just because of a draw-count
// estimate. An estimate that exceeds the ceiling may not blank the minimum
// complete map; the actual shared residency owner remains authoritative.
export function chooseGlobeActivePlan({requestedLod,minLod=0,limits,build,reserveMinimum=false,forceEssential=false}) {
  let last=null;
  function candidate(lod,essentialOnly=false){
    const plan=build(lod,0,essentialOnly);
    const overlap=plan.transitionBytes??plan.cost.bytes;
    if(!Number.isFinite(plan.cost.bytes)||plan.cost.bytes<0||!Number.isFinite(overlap)||overlap<0)
      throw globeBudgetError(plan.cost,{bytes:limits.bytes});
    return {...plan,lod,essentialOnly,budgetLimited:lod!==requestedLod||essentialOnly,
      memoryOverBudget:!globePlanFits(plan.cost,limits,overlap)};
  }
  if(!forceEssential)for(let lod=requestedLod;lod>=minLod;lod--){
    last=candidate(lod);
    if(!last.memoryOverBudget)return last;
  }
  if(reserveMinimum){
    // On a real pressure failure, use the minimum essential plan. Otherwise
    // retain complete minimum coverage including enabled water layers.
    return {...(forceEssential?candidate(minLod,true):last??candidate(minLod)),minimumReserved:true};
  }
  const cost={...last.cost,bytes:Math.max(last.cost.bytes,last.transitionBytes??0)};
  throw Object.assign(new RangeError('Required globe geometry exceeds shared memory allowance'),
    {code:'PL-THREE-ACTIVE-BUDGET',cost,limits:{bytes:limits.bytes},exceeded:['bytes']});
}
// Recovery is scoped to the last failed view, not to the entire document
// lifetime. Only one trial is admitted for unchanged pressure and view.
export function isGlobeMemoryPressure(cause) {
  return cause?.memoryPressure===true||
    ['PL-THREE-ACTIVE-BUDGET','PL-THREE-GPU-FRAME-BUDGET','PL-THREE-CATALOG-BUDGET'].includes(cause?.code);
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

// Outlines and detailed rivers share the same remaining memory allowance.
 // Do not re-test independent segment, chunk or draw-count caps.
export function admitGlobeOptional(rows,{required,limits,optionalUsed=emptyGlobeCost()}={}) {
  const admitted=[],used={...optionalUsed};
  const available=Math.max(0,limits.bytes-required.bytes);
  for(const row of rows){
    const cost=estimateGlobeChunkCost(row);
    if(!Number.isFinite(cost.bytes)||cost.bytes<0||used.bytes+cost.bytes>available)continue;
    admitted.push(row);
    for(const field of fields)used[field]+=cost[field];
  }
  return {rows:admitted,cost:used,omitted:rows.length-admitted.length};
}
