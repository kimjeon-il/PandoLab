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
export function globeActiveLimits(cacheBudget,{tier='medium',otherBytes=0}={}) {
  const memoryFactor=Math.max(.25,Math.min(1,cacheBudget.totalRenderBytes/(320*MiB)));
  const quality=tier==='coarse' ? .65 : tier==='high' ? 1.2 : 1;
  // Leave shared headroom for labels, transient decoding/upload, frame
  // buffers and metadata. The global residency ledger still counts these.
  const fixedBytes=Math.max(8*MiB*memoryFactor,otherBytes);
  const bytes=Math.max(0,Math.floor(cacheBudget.totalRenderBytes-cacheBudget.labelAtlasBytes-
    cacheBudget.pendingBytes/2-fixedBytes));
  // Labels and standby work have no claim on the minimum complete map.
  const minimumBytes=Math.max(bytes,Math.floor(cacheBudget.totalRenderBytes-fixedBytes-
    Math.min(4*MiB,cacheBudget.pendingBytes/4)));
  const hard={triangles:Math.floor(2_000_000*memoryFactor),segments:Math.floor(800_000*memoryFactor),
    drawCalls:Math.floor(1400*memoryFactor),bytes,chunks:Math.floor(800*memoryFactor)};
  const target={triangles:Math.min(hard.triangles,Math.floor(600_000*quality*memoryFactor)),
    segments:Math.min(hard.segments,Math.floor(180_000*quality*memoryFactor)),
    drawCalls:Math.min(hard.drawCalls,Math.floor(300*quality*memoryFactor)),
    bytes:Math.floor(bytes*.72),chunks:Math.min(hard.chunks,Math.floor(240*quality*memoryFactor))};
  const optional={triangles:0,segments:Math.floor(90_000*quality*memoryFactor),
    drawCalls:Math.floor(96*quality*memoryFactor),bytes:Math.floor(bytes*.12),chunks:Math.floor(64*quality*memoryFactor)};
  return {hard,target,optional,minimumHard:{...hard,bytes:minimumBytes},
    minimumTransitionBytes:minimumBytes+Math.floor(cacheBudget.pendingBytes/2),
    transitionBytes:bytes+Math.floor(cacheBudget.pendingBytes/2),labelCandidates:Math.floor(768*quality*memoryFactor)};
}

function primitiveCount(row,kind) {
  if (row.aggregateReductionEstimate&&row.sources?.length)
    return Math.max(1,Math.ceil(row.sources.reduce((count,source)=>count+primitiveCount(source,kind),0)/row.aggregateReductionEstimate));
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
  const rawDecoded=Math.max(0,Number(row.spec?.decodedBytes)||0);
  const decoded=row.aggregateReductionEstimate&&row.sources?.length
    ?Math.ceil(rawDecoded/row.aggregateReductionEstimate):rawDecoded;
  // CPU packet + spatial tree + copied/compacted buffers + GPU storage.
  // These are accounting estimates, not hardware-reported allocations.
  const cost={triangles:kind==='mesh'?count:0,segments:kind==='stroke'?count:0,
    drawCalls:kind==='mesh'?2:Math.max(1,Math.ceil(count/(row.role==='outline'?8192:500_000))),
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
    cost.drawCalls+=2;cost.chunks++;
    if(group.rows.length>1)cost.bytes+=group.vertices*26+group.triangles*12;
    group=null;
  };
  for(const row of rows){
    const compatibility=meshCompatibility(row),next=estimateGlobeChunkCost(row);
    if(compatibility!==null&&row.kind!=='stroke'){
      const triangles=next.triangles,vertices=meshVertexEstimate(row,triangles);
      const cell=globeMeshCellKey(row);
      if(group&&(group.compatibility!==compatibility||!canAppendGlobeMeshCell(group,cell)||
        group.rows.length>=GLOBE_GPU_MESH_BATCH_LIMITS.maxChunks||
        group.triangles+triangles>GLOBE_GPU_MESH_BATCH_LIMITS.maxTriangles||
        group.vertices+vertices>GLOBE_GPU_MESH_BATCH_LIMITS.maxVertices))flush();
      if(!group)group={compatibility,rows:[],triangles:0,vertices:0,...globeMeshCellState(cell)};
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

// Only a complete minimum-coverage plan can borrow the optional allocation.
// These are estimates, not physical RAM limits; a real allocation failure
// still goes through the renderer's memory-pressure recovery boundary.
export function reserveGlobeMinimumLimits(limits,cost,transitionBytes=0) {
  if (fields.some(field=>!Number.isFinite(cost[field])||cost[field]<0)||
      !Number.isFinite(transitionBytes)||transitionBytes<0)throw globeBudgetError(cost,limits.hard);
  const hard=Object.fromEntries(fields.map(field=>[field,Math.max(limits.hard[field],Math.ceil(cost[field]))]));
  return {...limits,hard,optional:emptyGlobeCost(),labelCandidates:0,
    transitionBytes:Math.max(limits.transitionBytes??0,transitionBytes,cost.bytes),minimumReserved:true};
}

// Ordinary and speculative plans remain bounded. Only the visible mandatory
// fallback may reserve the measured minimum; never cut land or water meshes.
export function chooseGlobeActivePlan({requestedLod,minLod=0,limits,build,aggregateLevels=[],
  reserveMinimum=false,forceEssential=false,preferTarget=false}) {
  let fallback=null,aggregateFallback=null,last=null;
  const minimumCandidates=[];
  const fits=(candidate,hard=limits.hard,transition=limits.transitionBytes??Infinity)=>
    globeCostFits(candidate.cost,hard)&&(candidate.transitionBytes??0)<=transition;
  const result=(candidate,lod,level,essentialOnly=false)=>({...candidate,lod,aggregationLevel:level,
    aggregateFallback:level>0,essentialOnly,budgetLimited:lod!==requestedLod||level>0||essentialOnly,
    targetExceeded:!globeCostFits(candidate.cost,limits.target)});
  const reserve=candidate=>({...candidate,minimumReserved:true,budgetLimited:true,targetExceeded:true,
    limits:reserveGlobeMinimumLimits(limits,candidate.cost,candidate.transitionBytes??0)});
  // A refinement may fit once the published coarse frame is retired, yet
  // exceed the ordinary overlap allowance. Temporarily reclaim only bounded
  // optional headroom; never relax the steady-state geometry or device limit.
  const transitionHeadroom=candidate=>{
    if (!reserveMinimum||!globeCostFits(candidate.cost,limits.hard)||
        !Number.isFinite(candidate.transitionBytes)||candidate.transitionBytes<0||
        candidate.transitionBytes>(limits.minimumTransitionBytes??0))return null;
    return {...candidate,transitionReserved:true,limits:{...limits,optional:emptyGlobeCost(),
      labelCandidates:0,transitionBytes:Math.max(limits.transitionBytes??0,candidate.transitionBytes)}};
  };
  if (!forceEssential) for (let lod=requestedLod;lod>=minLod;lod--) {
    const candidate=build(lod,0,0);last=candidate;
    if (lod===minLod)minimumCandidates.push(result(candidate,lod,0));
    const ordinary=result(candidate,lod,0);
    if (!fits(candidate)) {
      // Preserve the requested settled precision when only the temporary
      // overlap, not its resident cost, needs the optional allocation.
      if (!preferTarget) {const borrowed=transitionHeadroom(ordinary);if (borrowed)return borrowed;}
      continue;
    }
    if (!preferTarget||!ordinary.targetExceeded)return ordinary;
    fallback=ordinary;
  }
  // Settled views keep the finest complete plan that fits hard limits.
  // During measured pressure, prefer the soft target; if necessary, try
  // bounded spatial-network aggregation of the minimum LOD.
  if (!forceEssential) for (const level of aggregateLevels) {
    const candidate=build(minLod,0,level);last=candidate;
    minimumCandidates.push(result(candidate,minLod,level));
    if (!fits(candidate))continue;
    const aggregated=result(candidate,minLod,level);
    if (!preferTarget||!aggregated.targetExceeded)return aggregated;
    aggregateFallback=aggregated;
  }
  if (fallback)return fallback;
  if (aggregateFallback)return aggregateFallback;
  if (reserveMinimum) {
    // First reclaim optional headroom for the cheapest complete ordinary or
    // aggregated plan. If that is insufficient, defer the secondary lake/river
    // layer while preserving all territory, borders and principal water.
    const rank=(left,right)=>left.cost.bytes-right.cost.bytes||
      (left.transitionBytes??0)-(right.transitionBytes??0)||left.cost.segments-right.cost.segments;
    if (!forceEssential&&limits.minimumHard) {
      const full=minimumCandidates.filter(candidate=>fits(candidate,limits.minimumHard,
        limits.minimumTransitionBytes??limits.transitionBytes)).sort(rank)[0];
      if (full)return reserve(full);
    }
    const levels=[0,...aggregateLevels];
    const essential=levels.map(level=>result(build(minLod,0,level,true),minLod,level,true)).sort(rank);
    const affordable=essential.find(candidate=>fits(candidate));
    // A forced pressure recovery must not immediately re-enable secondary
    // layers, even when the essential plan now fits the ordinary budget.
    if (affordable)return reserve(affordable);
    if (essential.length)return reserve(essential[0]);
  }
  const error=globeBudgetError(last?.cost??emptyGlobeCost(),limits.hard);
  if ((last?.transitionBytes??0)>(limits.transitionBytes??Infinity)) {
    error.exceeded.push('transitionBytes');
    error.cost.transitionBytes=last.transitionBytes;
    error.limits.transitionBytes=limits.transitionBytes;
    error.message='Required globe geometry exceeds active render budget: '+error.exceeded.join(', ');
  }
  throw error;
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

// Rank optional resources at the caller (selection role/viewport distance).
// Only admit whole chunks and preserve the original drawing order afterwards.
export function admitGlobeOptional(rows,{required,limits,optionalUsed=emptyGlobeCost()}={}) {
  const admitted=[],used={...optionalUsed};
  for (const row of rows) {
    const cost=estimateGlobeChunkCost(row),next=sumGlobeCosts(used,cost);
    if (!globeCostFits(next,limits.optional)||!globeCostFits(sumGlobeCosts(required,next),limits.hard))continue;
    admitted.push(row);
    for (const field of fields)used[field]=next[field];
  }
  return {rows:admitted,cost:used,omitted:rows.length-admitted.length};
}
