import { describeGlobeOutlineChunks } from './globe-spatial-catalog.js';
import { createRenderPacketCache, renderCacheBudget, GLOBE_NAVIGATION_CACHE_REUSE } from './render-cache-budget.js';
import { createGlobePacketIndex } from './globe-picking.js';
import { GLOBE_FINE_LOD, globeChunkLod, validateGlobeLodChunks } from './globe-lod.js';
import { batchGlobeStrokeDescriptors } from './globe-stroke-batches.js';
import { fixedGlobeMeshBatches } from './globe-gpu-batches.js';

const all = () => true;
const chunkKeys = new WeakMap(),chunkIdentities=new WeakMap();
export function globeChunkContentIdentity(row){
  let key=chunkIdentities.get(row);
  if(key===undefined){key=JSON.stringify([row.key,row.spec?.sha256??null,row.role??null,row.lod??2,row.id??null,row.minZoom??null,Boolean(row.baseBorder)]);chunkIdentities.set(row,key);}
  return key;
}
export function globeChunkSetContains(have, needed) {
  if (have===needed)return true;
  let keys = chunkKeys.get(have); if (!keys) {keys = new Set(have.map(globeChunkContentIdentity)); chunkKeys.set(have, keys);}
  return needed.every(row => keys.has(globeChunkContentIdentity(row)));
}
export const globeChunkPlanKey = rows => JSON.stringify(rows.map(globeChunkContentIdentity));

// Reuse an already admitted plan even if it retains a padded margin.
// Matching a date or a chunk count alone never proves coverage or identity.
export function reuseGlobeTerritorialCoverage(context, required, ...candidates) {
  return candidates.find(row => row?.context===context&&globeChunkSetContains(row.plan, required))??null;
}
export function reuseGlobePhysicalCoverage(required, covers, ...candidates) {
  return candidates.find(row => row&&covers(row.plan, required))??null;
}

// Build the descriptor hierarchy once, not on every camera change. All
// published chunks have Cartesian bounds; preserve descriptor order.
export function createGlobeChunkCatalog(descriptors,{fixedMeshes=false}={}) {
  const source=fixedMeshes?fixedGlobeMeshBatches(descriptors):descriptors;
  const rows = source.map((row, index) => ({...row, key:row.key??index+':'+row.spec.sha256, order:row.order??index, catalogOrder:index}));
  if (rows.some(row => !Array.isArray(row.bounds)||row.bounds.length!==6||!row.bounds.every(Number.isFinite)
      ||row.bounds.slice(0,3).some((value, axis) => value>row.bounds[axis+3])))
    throw Error('Invalid Cartesian globe chunk bounds');
  const byLod = new Map(), indexes = new Map(), meshBatches=new Map();
  for (const row of rows) {
    if(row.gpuBatchKey!==undefined){
      let batch=meshBatches.get(row.gpuBatchKey);if(!batch){batch=[];meshBatches.set(row.gpuBatchKey,batch);}batch.push(row);
    }
    const lod=globeChunkLod(row);
    if (!byLod.has(lod))byLod.set(lod,[]);
    byLod.get(lod).push(row);
  }
  // Only the requested precision's descriptor tree is built. A coarse
  // camera never traverses every exact/detail descriptor.
  function select(cull = all, accept = all, lod = GLOBE_FINE_LOD) {
    if (!indexes.has(lod))indexes.set(lod,createGlobePacketIndex(byLod.get(lod)??[], row => row.bounds));
    const visible=indexes.get(lod).query(cull).filter(accept);
    if(!meshBatches.size)return visible;
    // One intersecting member admits its complete fixed batch. Owner/style
    // masking is done by the shader, not by changing the batch membership.
    const selected=new Set(visible),included=new Set();
    for(const row of visible)if(row.gpuBatchKey!==undefined&&!included.has(row.gpuBatchKey)){
      included.add(row.gpuBatchKey);for(const member of meshBatches.get(row.gpuBatchKey))selected.add(member);
    }
    return [...selected].sort((a,b)=>a.catalogOrder-b.catalogOrder);
  }
  return {rows, select};
}

// Resolve already decoded foreground packets directly; only missing or
// in-flight rows create asynchronous consumers. Preserve every descriptor,
// canonical order and cancellation of the entire requested pair.
export async function prepareGlobeChunkRows(rows,{signal,priority=20,peek,claimReady,read,onReadyHit=()=>{}}){
  signal?.throwIfAborted();
  const parts=new Array(rows.length),waiting=[];
  for(const [i,row] of rows.entries()){
    const field=row.kind==='stroke'?'packet':'mesh',value=priority>=0?peek(row):undefined;
    if(value!==undefined&&claimReady(row)){
      parts[i]={...row,[field]:value};onReadyHit();
    }else{
      // Capture synchronous loader exceptions as well as async failures.
      // All pending consumers are attached to the aggregate before awaiting.
      const pending=async()=>{parts[i]={...row,[field]:await read(row,signal,priority)};};
      waiting.push(pending());
    }
  }
  if(waiting.length)await Promise.all(waiting);
  signal?.throwIfAborted();
  return parts;
}

/** Shared CPU packet owner for exact mesh and stroke chunks. Callers lease
  * each required plan while pending/published. Attach replacement consumers
  * before aborting obsolete plans, so common packets keep their flight. */
export function createGlobeChunkAssets(descriptors, {loadMesh, loadStroke, residency, byteBudget = renderCacheBudget().historicalCpuBytes,speculativeByteBudget=Infinity}) {
  let catalog = createGlobeChunkCatalog(descriptors);
  const packets=createRenderPacketCache({byteBudget,residency,...GLOBE_NAVIGATION_CACHE_REUSE,speculativeByteBudget,speculativeEntryLimit:192});
  let synchronousPacketHits=0;
  const keyOf = row => (row.kind??'mesh')+':'+row.spec.sha256;
  function plan(cull, accept = all, lod = GLOBE_FINE_LOD) {return catalog.select(cull, accept, lod);}
  function addDescriptors(rows) {const merged = new Map(catalog.rows.map(row => [row.key, row])); for (const row of rows)merged.set(row.key, row); catalog = createGlobeChunkCatalog([...merged.values()]);}
  function retain(plans) {packets.retain(new Set(plans.filter(Boolean).flatMap(plan => plan.map(keyOf))));}
  function read(row, signal, priority) {
    return packets.read(keyOf(row), (readSignal, readPriority) => row.kind==='stroke'?loadStroke(row.spec, readSignal, readPriority, row):loadMesh(row.spec, readSignal, readPriority), signal, {priority});
  }
  function prepare(plan,{signal,priority=20}={}){
    return prepareGlobeChunkRows(plan,{signal,priority,read,
      peek:row=>packets.peek(keyOf(row)),claimReady:row=>packets.claimReady(keyOf(row)),
      onReadyHit:()=>{synchronousPacketHits++;}});
  }
  async function warm(plan, {signal, priority = -20, claim, holdBytes = 0}) {
    for (const row of plan) {
      signal?.throwIfAborted();
      if (packets.has(keyOf(row))) {if (holdBytes)packets.holdWarm(keyOf(row), holdBytes); continue;}
      if (priority<0&&!packets.canSpeculate(row.spec.decodedBytes))return false;
      if (!claim(row.spec, row.kind??'mesh'))continue;
      await read(row, signal, priority);
      if (holdBytes)packets.holdWarm(keyOf(row), holdBytes);
    }
    return true;
  }
  const peek=row=>{const value=packets.peek(keyOf(row));return value===undefined?null:{...row,[row.kind==='stroke'?'packet':'mesh']:value};};
  function prepareCached(plan){
    const parts=[];
    for(const row of plan){const part=peek(row);if(!part)return null;parts.push(part);}
    return parts;
  }
  const claimCached=rows=>{for(const row of rows)packets.claimReady(keyOf(row));};
  const markPublished=(rows,epoch)=>{for(const row of rows)packets.markPublished(keyOf(row),epoch);};
  const wasPublishedBefore=(rows,epoch)=>rows.every(row=>packets.wasPublishedBefore(keyOf(row),epoch));
  return Object.freeze({plan, retain, prepare, prepareCached,claimCached,markPublished,wasPublishedBefore,warm, peek, packetState:row=>packets.packetState(keyOf(row)), releaseWarm:() => packets.releaseWarm(),cancelUnused:packets.cancelUnused,promote:(rows,priority)=>{for(const row of rows)packets.promote(keyOf(row),priority);}, read, stats:()=>({...packets.stats(),synchronousPacketHits}), dispose:packets.dispose, addDescriptors});
}
/** Required coverage always bypasses optional failures. Retry a declined
  * memory reservation only after actual headroom recovers. If a retry still
  * fails, require more headroom than at that attempt to avoid self-induced
  * release/reload loops; ordinary failures remain blocked for the same plan. */
export function createGlobePlanFailures({residency, onRetry}) {
  let failure = null, lastRetry = null, unsubscribe = null;
  // An inactive cache may remain resident until the next reservation.
  // Count newly reclaimable space as well as already free bytes. Require
  // either measure to improve after a failed retry, so we cannot spin.
  const headroom=()=>{
    const {byteBudget,totalBytes,protectedBytes,workingBytes}=residency.pressure();
    return {free:byteBudget-totalBytes,reclaimable:byteBudget-protectedBytes-workingBytes};
  };
  function forgetFailure() {
    unsubscribe?.(); unsubscribe = null; failure = null;
  }
  function clear() {forgetFailure(); lastRetry = null;}
  function canRetry(row) {
    const available=headroom(),previous=lastRetry?.headroom;
    return row.temporary&&Math.max(available.free,available.reclaimable)>=row.bytes&&
      (lastRetry?.key!==row.key||available.free>previous.free||available.reclaimable>previous.reclaimable);
  }
  function wake() {
    const row = failure;
    if (!row||row.notified||row.scheduled||!canRetry(row))return;
    row.scheduled = true;
    queueMicrotask(() => {
      row.scheduled = false;
      if (failure!==row||row.notified||!canRetry(row))return;
      row.notified = true; onRetry();
    });
  }
  function allow(key, required) {
    if (required) {clear(); return true;}
    if (lastRetry?.key!==key)lastRetry = null;
    if (failure?.key!==key) {forgetFailure(); return true;}
    if (!canRetry(failure)) {failure.notified = false; return false;}
    lastRetry = {key, headroom:headroom()}; forgetFailure(); return true;
  }
  function fail(key, required, cause) {
    if (required) {clear(); return 'required';}
    forgetFailure();
    if (lastRetry?.key!==key)lastRetry = null;
    const bytes = Number(cause?.requestedBytes);
    const temporary = !!cause?.memoryPressure&&Number.isFinite(bytes)&&bytes>0&&bytes<=residency.pressure().byteBudget;
    failure = {key, bytes, temporary, notified:false, scheduled:false};
    if (temporary) {unsubscribe = residency.onChange(wake); wake(); return 'temporary';}
    return cause?.memoryPressure?'over-budget':'permanent';
  }
  return Object.freeze({allow, fail, clear});
}


/** Owns base/history territorial descriptors, border batching, and outline lookup. */
export function createGlobeTerritorialAssets(spec, {
  baseSlots, cacheBudget, residency, loadMesh, loadStroke, load, slotCount = () => baseSlots.length,
}) {
  function combineBorderRows(rows,baseBorder) {
    const other=rows.filter(row=>row.role!=='border'||Boolean(row.baseBorder)!==baseBorder);
    const borders=rows.filter(row=>row.role==='border'&&Boolean(row.baseBorder)===baseBorder);
    return [...other,...batchGlobeStrokeDescriptors(borders,{
      prefix:baseBorder?'base-border-batch':'border-batch',
      byteBudget:baseBorder?Math.floor(cacheBudget.borderBatchBytes/2):cacheBudget.borderBatchBytes,
      maxSources:64,groupKey:row=>String(globeChunkLod(row))+':'+String(row.catalogPage??'')+':'+String(row.historyBorder??'')+':'+Number(Boolean(row.dashed)),
    })];
  }
  const version=spec.lodVersion;
  const chunks=rows=>validateGlobeLodChunks(rows,version);
  function historyDescriptors(catalog) {
    if (!catalog)return [];
    if (catalog.lodVersion!==version)throw Error('Historical globe LOD version mismatch');
    return [
      ...catalog.historicalCountries.flatMap((country,i)=>chunks(country.countryChunks).map((row,j)=>({
        ...row,role:'country',kind:'mesh',historySlot:baseSlots.length+i,catalogPage:country.catalogPage,catalogOrder:j,key:'history-country:'+globeChunkLod(row)+':'+i+':'+j+':'+row.spec.sha256,
      }))),
      ...catalog.historicalBorders.flatMap((border,i)=>chunks(border.chunks).map((row,j)=>({
        ...row,role:'border',kind:'stroke',historyBorder:i,catalogPage:border.catalogPage,key:'history-border:'+globeChunkLod(row)+':'+i+':'+j+':'+row.spec.sha256,
      }))),
    ];
  }
  const assets=createGlobeChunkAssets([],{loadMesh,loadStroke,residency,byteBudget:cacheBudget.historicalCpuBytes,speculativeByteBudget:Math.floor((cacheBudget.neighborBytes??Infinity)*.65)});
  function createSelection(baseRows,catalog=null) {
    const historicalRows=historyDescriptors(catalog),outlines=new Map();
    const index=createGlobeChunkCatalog([...combineBorderRows(baseRows.filter(row=>row.role!=='outline'),true),...historicalRows],{fixedMeshes:true});
    const add=descriptor=>{
      for (const owner of descriptor.ownerSlots) {
        const key=globeChunkLod(descriptor)+':'+owner;let rows=outlines.get(key);
        if (!rows){rows=[];outlines.set(key,rows);}rows.push(descriptor);
      }
    };
    for (const row of baseRows)if (row.role==='outline')add(row);
    catalog?.historicalCountries.forEach((row,i)=>{
      for (const descriptor of describeGlobeOutlineChunks(row.outlineChunks,version,baseSlots.length+i))add(descriptor);
    });
    return {index,outlines,borderPlansByView:new Map()};
  }
  function plan(cull,accept=all,lod=GLOBE_FINE_LOD,selection) {
    if (!selection)throw Error('Missing territorial catalog selection');
    return selection.index.select(cull,accept,lod);
  }
  function planHistoryBorders(view,cull,lod=GLOBE_FINE_LOD,selection) {
    if (!view||!selection)return [];
    const cacheKey=JSON.stringify([lod,view.borders]);
    const plans=selection.borderPlansByView;let index=plans.get(cacheKey);
    if (!index) {
      const groups=new Set(view.borders),rows=selection.index.select(all,row=>row.role==='border'&&!row.baseBorder&&groups.has(row.historyBorder),lod);
      index=createGlobeChunkCatalog(combineBorderRows(rows,false));
      if(plans.size>=12)plans.delete(plans.keys().next().value);
      plans.set(cacheKey,index);
    }
    return index.select(cull,all,lod);
  }
  async function loadOutlines(row, signal, {hover=false}={}) {
    const owners = row.owners;
    if (!owners?.length||owners.some(group => !group.length
      ||group.some(slot => !Number.isInteger(slot)||slot<0||slot>=slotCount())))
      throw Error('Invalid globe outline owners');
    const packet = await load(row.spec, 'stroke', {
      phase:'background', priority:hover?16:6, label:'선택 윤곽선', signal,
      ownerCount:owners.length, outlineOwners:owners,
    });
    return {packet, owners, preparedIndex:packet.outlineIndex};
  }
  return Object.freeze({...assets,plan,createSelection,
    outlineDescriptors:(slot,lod=GLOBE_FINE_LOD,selection)=>selection?.outlines.get(lod+':'+slot)??[],
    planHistoryBorders,loadOutlines,dispose:assets.dispose});
}
