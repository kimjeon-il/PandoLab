import { createGlobeDataTexture, gpuResourceFootprint, disposeGlobeGpuResources } from './globe-gpu-resources.js';
import { createThreeGlobeStrokes, createGlobeStrokePointTexture, createGlobeStrokeRangeViews, updateGlobeStrokeRangeViews, GLOBE_STROKE_VIEW_BYTES } from './three-globe-strokes.js';
import { renderPacketBuffers, renderFootprintBytes } from './render-cache-budget.js';
import { useDirectGlobeStrokeAttributes, createDirectGlobeStrokePacket } from './globe-gpu-batches.js';
import { compactGlobeStrokeRange } from './globe-mesh.js';
import { createGlobeDrawSelection, globeDrawMaskPrefix, globeDrawRangeStarts, globeDrawRangeCount } from './globe-spatial-partition.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';
import { INTERACTION_ROLE_PRIORITY } from '../ui/layer-presentation.js';

import { indexGlobeOutlineChunks, selectGlobeOutlineGroups } from './globe-outline-index.js';
export { indexGlobeOutlineRanges, selectGlobeOutlineGroups, globeOutlineRanges, indexGlobeOutlineChunks } from './globe-outline-index.js';

const hoverRole = INTERACTION_ROLE_PRIORITY.hover;

// Geometry and owner IDs never change. Update only the compact owner palette.
export function updateGlobeOutlineRoleBytes(bytes,previous,next){
  let changed=false;
  for(const group of new Set([...previous.keys(),...next.keys()])){
    const code=next.get(group)??0;
    if(bytes[group]!==code){bytes[group]=code;changed=true;}
  }
  return changed;
}

// Mark only immutable source blocks containing an active owner. Camera culling
// may omit more blocks; the shader masks inactive owners in mixed blocks.
export function globeOutlineBlockMask(starts,roles){
  const mask=new Uint8Array(starts.length-1);
  function lower(value){
    let lo=0,hi=starts.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(starts[mid]<value)lo=mid+1;else hi=mid;}
    return lo;
  }
  for(const {row} of roles.values())for(const [first,end] of row.ranges){
    if(end<=first)continue;
    const at=lower(first),begin=starts[at]===first?at:Math.max(0,at-1);
    mask.fill(1,begin,lower(end));
  }
  return mask;
}

function reachesDrawRanges(ranges, groupRanges) {
  let i=0,j=0;
  while(i<ranges.length&&j<groupRanges.length){
    const [first,end]=groupRanges[j];
    if(ranges[i+1]<=first)i+=2;
    else if(end<=ranges[i])j++;
    else return true;
  }
  return false;
}

export function createGlobeOutlineCache(THREE,{scene,packet,owners,preparedIndex=null,strokeOptions,maxTextureSize,orderForChunk,residency,onResidencyChange=()=>{},onReady=()=>{},gpuFrameBudget=null,gpuPreparation=null}) {
  const index = preparedIndex??indexGlobeOutlineChunks(packet, owners), partitions = packet.spatialParts;
  const packetBuffers = renderPacketBuffers(packet);
  const outlineStyles = Array.from({length:5}, () => new THREE.Vector2());
  const strokeColor = new THREE.Color(strokeOptions.style.color);
  const width=Math.min(maxTextureSize,Math.max(1,owners.length)),height=Math.ceil(Math.max(1,owners.length)/width);
  if(height>maxTextureSize)throw Error('Globe outline owner palette exceeds texture capacity');
  const roleBytes=new Uint8Array(width*height);
  const roleTexture=createGlobeDataTexture(THREE,roleBytes,width,height,{format:THREE.RedFormat,upload:true});
  packetBuffers.add(roleBytes.buffer);
  const options = {...strokeOptions, order:6, outlineUniforms:{outlineStyles:{value:outlineStyles},
    outlineRoles:{value:roleTexture},outlineRoleSize:{value:new THREE.Vector2(width,height)}}};
  const chunks = new Map(), activeChunks = new Set(), dirtyChunks = new Set(), baseKey = {};
  let baseDirty = true, ledgerActive = null;
  const prepared = [];
  function markChunk(chunk) {dirtyChunks.add(chunk); onResidencyChange();}
  let previousGroups = new Map(), previousRoles = null, previousStyles = null, previousColor = null, lastUsed = performance.now();
  let drawnGroups=new Map(),drawnBlocked=[],drawRolesDirty=true,roleStyles=null;
  let evictedChunks = 0, createdChunks = 0, updatedChunks = 0;
  function hideMesh(chunk) {
    if(!chunk.gpu?.visible.length)return;
    for(const mesh of chunk.gpu.visible){mesh.visible=false;scene.remove(mesh);}
    chunk.gpu.visible.length=0;chunk.lastUsed=performance.now();markChunk(chunk);
  }
  function disposeGpu(chunk) {
    const gpu=chunk.gpu;
    if(!gpu)return;
    disposeGlobeGpuResources(scene,gpu.rangeViews.views,{textures:gpu.texture?[gpu.texture.texture]:[]});
    chunk.gpu=null;markChunk(chunk);
  }
  function evictChunk(chunk) {
    if(!chunk.gpu)return;
    disposeGpu(chunk);evictedChunks++;
    if(!chunk.roles.size)chunks.delete(chunk.id);
    markChunk(chunk);
  }
  function clearInactive(chunk) {
    hideMesh(chunk);activeChunks.delete(chunk);
    chunk.mask=null;chunk.staging=false;chunk.failure?.clear();chunk.failure=null;
    if(!chunk.gpu)chunks.delete(chunk.id);
    markChunk(chunk);
  }
  function paint(roles, styles, color) {
    const sameRoles = previousRoles&&previousRoles.size===roles.size&&[...roles].every(([slot, code]) => previousRoles.get(slot)===code);
    const signature = styles.map(row => [row?.width??0, row?.alpha??0]).flat().join(',');
    if (sameRoles&&previousStyles===signature&&previousColor===color)return activeChunks.size>0;
    previousRoles = new Map(roles); previousStyles = signature; previousColor = color;
    roleStyles=styles;drawRolesDirty=true;
    for (let code = 0; code<outlineStyles.length; code++) {
      const style = styles[code]; outlineStyles[code].set((style?.width??0)/2,style?.alpha??0);
    }
    if (color!==undefined&&color!==null)strokeColor.set(color);
    const groups = selectGlobeOutlineGroups(index, roles, styles), changed = new Set([...previousGroups.keys(), ...groups.keys()]);
    const touched = new Map();
    for (const group of changed) {
      const before = previousGroups.get(group), after = groups.get(group);
      if (before===after)continue;
      for (const row of index.chunksByGroup[group]) {
        let chunk = chunks.get(row.chunkId);
        if (!chunk) {chunk = {id:row.chunkId, roles:new Map(),mask:null,selection:createGlobeDrawSelection([{index:partitions[row.chunkId].index}]),gpu:null,failure:null,lastUsed:performance.now()}; chunks.set(chunk.id, chunk);}
        if (after===undefined)chunk.roles.delete(group);
        else chunk.roles.set(group, {code:after, row});
        touched.set(chunk, (touched.get(chunk)??false)||before===undefined||after===undefined);
      }
    }
    for (const [chunk, membershipChanged] of touched) {
      if(membershipChanged)chunk.mask=null;
      if (chunk.roles.size) {activeChunks.add(chunk); markChunk(chunk);}else clearInactive(chunk);
    }
    previousGroups = groups;
    if (touched.size) {updatedChunks+=touched.size; lastUsed = performance.now(); baseDirty = true; onResidencyChange();}
    return activeChunks.size>0;
  }
  function hide() {
    if (!activeChunks.size)return;
    for (const chunk of [...activeChunks]) {
      chunk.roles.clear();clearInactive(chunk);
    }
    if(updateGlobeOutlineRoleBytes(roleBytes,drawnGroups,new Map()))roleTexture.needsUpdate=true;
    previousGroups=new Map();drawnGroups=new Map();previousRoles=null;drawnBlocked=[];drawRolesDirty=true;
    lastUsed = performance.now(); baseDirty = true; onResidencyChange();
  }
  function ensureGpu(chunk) {
    if(chunk.gpu)return chunk.gpu;
    const partition=partitions[chunk.id],part=partition.packet,direct=useDirectGlobeStrokeAttributes(part);
    // A chunk's exact coordinate dictionary is compacted once, independently
    // of the selected owners or camera. All range views share its buffers.
    const bytes=part.count*(direct?104:144)+4096+GLOBE_STROKE_VIEW_BYTES;
    if(chunk.failure&&!chunk.failure.allow(chunk.id,false))return null;
    // A deferred GPU operation must not evict standby caches to reserve bytes.
    if(gpuFrameBudget&&!gpuFrameBudget.admitCreate(bytes,1))return null;
    const release=residency?residency.reserve(bytes,{kind:'outline-gpu',optional:true}):()=>{};
    if(!release){
      chunk.failure??=createGlobePlanFailures({residency,onRetry:onReady});
      chunk.failure.fail(chunk.id,false,Object.assign(new RangeError('Outline GPU preparation memory pressure'),{memoryPressure:true,requestedBytes:bytes}));
      return null;
    }
    try{
      let drawPacket=part,texture=null;
      if(direct){
        drawPacket=createDirectGlobeStrokePacket(part);
      }else{
        drawPacket=compactGlobeStrokeRange(part,0,part.count);
        texture=createGlobeStrokePointTexture(THREE,drawPacket.points,maxTextureSize);
      }
      const mesh=createThreeGlobeStrokes(THREE,{...options,order:orderForChunk(chunk.id,partitions.length),
        packet:drawPacket,pointUniforms:texture?.uniforms});
      mesh.material.uniforms.strokeColor.value=strokeColor;
      const rangeViews=createGlobeStrokeRangeViews(THREE,mesh,partition.index);
      rangeViews.setOrder(mesh.renderOrder,orderForChunk(chunk.id+1,partitions.length)-mesh.renderOrder);
      mesh.visible=false;
      chunk.gpu={rangeViews,texture,direct,visible:[],next:[],prepared:false};
      chunk.failure?.clear();chunk.failure=null;
      createdChunks++;markChunk(chunk);
      // Protect the new geometry before releasing its temporary reservation.
      syncChunk(chunk,true);
      return chunk.gpu;
    }finally{release();}
  }
  function prepare(getCuller,strokePadding,stats,residentOnly,blockedSlots){
    prepared.length=0;
    let progressed=false;
    const cull=getCuller(strokePadding(options,1));
    for(const chunk of activeChunks){
      const {packet:part,index}=partitions[chunk.id];
      stats.segments+=part.count;stats.ranges+=globeDrawRangeCount(index);
      if(!chunk.mask){
        chunk.mask={masks:[globeDrawMaskPrefix(globeOutlineBlockMask(globeDrawRangeStarts(index),chunk.roles))]};
        markChunk(chunk);
      }
      const {ranges,submitted,reused,changed,reusedRegions,recomputedRegions}=chunk.selection.select(cull,true,chunk.mask);
      if(reused)stats.reusedDrawSelections++;else stats.drawSelections++;
      stats.reusedCullRegions=(stats.reusedCullRegions??0)+reusedRegions;
      stats.recomputedCullRegions=(stats.recomputedCullRegions??0)+recomputedRegions;
      const staging=submitted>0;
      if(staging!==chunk.staging){chunk.staging=staging;markChunk(chunk);}
      if(!submitted){hideMesh(chunk);continue;}
      const gpu=chunk.gpu??(residentOnly?null:ensureGpu(chunk));
      if(!gpu||!gpu.prepared&&gpuPreparation&&!gpuPreparation.prepare(gpu.rangeViews.views[0],gpu.texture?[gpu.texture.texture]:[],false)){
        // Shared strokes can delay every requesting owner of this visible range.
        for(const [group,{row}] of chunk.roles){
          if(!reachesDrawRanges(ranges,row.ranges))continue;
          for(const slot of owners[group]){
            const code=previousRoles.get(slot),style=roleStyles[code];
            if(code>=hoverRole&&style?.width>0&&style.alpha>0)blockedSlots.add(slot);
          }
        }
        hideMesh(chunk);
        continue;
      }
      if(!gpu.prepared){gpu.prepared=true;progressed=true;}
      prepared.push({chunk,gpu,ranges,submitted,changed});
    }
    return progressed;
  }
  function draw(blockedSlots,stats){
    const blocked=blockedSlots.size?[...previousRoles.keys()].filter(slot=>blockedSlots.has(slot)):[];
    if(drawRolesDirty||blocked.length!==drawnBlocked.length||blocked.some((slot,i)=>slot!==drawnBlocked[i])){
      const groups=blocked.length?selectGlobeOutlineGroups(index,
        new Map([...previousRoles].filter(([slot])=>!blockedSlots.has(slot))),roleStyles):previousGroups;
      if(updateGlobeOutlineRoleBytes(roleBytes,drawnGroups,groups))roleTexture.needsUpdate=true;
      drawnGroups=groups;drawnBlocked=blocked;drawRolesDirty=false;
    }
    for(const {chunk,gpu,ranges,submitted,changed} of prepared){
      if(blocked.length&&![...chunk.roles].some(([group,{row}])=>drawnGroups.has(group)&&reachesDrawRanges(ranges,row.ranges))){hideMesh(chunk);continue;}
      const {rangeViews,visible,direct,next}=gpu,wasVisible=visible.length>0;
      const created=changed||!wasVisible?updateGlobeStrokeRangeViews(scene,rangeViews,ranges,visible,next):0;
      stats.visibleRanges+=ranges.length/2;stats.strokeDrawCalls+=ranges.length/2;
      stats.submittedSegments+=submitted;if(direct)stats.directStrokeSegments+=submitted;
      if(!wasVisible||created){chunk.lastUsed=lastUsed=performance.now();markChunk(chunk);syncChunk(chunk,true);}
    }
    prepared.length=0;
  }
  function chunkFootprint(chunk){
    const gpu=chunk.gpu;
    const row=gpuResourceFootprint(gpu?[gpu.rangeViews.views[0].geometry]:[],
      gpu?.texture?[gpu.texture.texture]:[],[chunk.mask]);
    row.extraBytes+=chunk.roles.size*48+96+chunk.selection.cacheBytes+(gpu?.rangeViews.views.length??0)*GLOBE_STROKE_VIEW_BYTES;
    return row;
  }
  function footprint() {
    const buffers = new Set(packetBuffers); let extraBytes = index.metadataBytes+roleBytes.byteLength;
    for (const chunk of chunks.values()) {
      const row = chunkFootprint(chunk);
      for (const buffer of row.buffers)buffers.add(buffer);
      extraBytes+=row.extraBytes;
    }
    return {buffers, extraBytes};
  }
  function bytes() {return renderFootprintBytes(footprint());}
  // Only altered chunk records enter the global ledger. An active base
  // packet no longer forces its entire cache to be traversed on each hover.
  function syncResidency({active, evict}) {
    if (baseDirty||ledgerActive!==active) {
      residency?.set(baseKey, {buffers:packetBuffers, extraBytes:index.metadataBytes+roleBytes.byteLength, lastUsed, protected:active,
       groups:['outline','outlinePacket'], evict});
      baseDirty = false; ledgerActive = active;
    }
    for(const chunk of dirtyChunks)syncChunk(chunk);
  }
  function syncChunk(chunk,protect=false){
    dirtyChunks.delete(chunk);
    if(chunks.get(chunk.id)!==chunk){residency?.remove(chunk);return;}
    const row=chunkFootprint(chunk);
    residency?.set(chunk,{...row,lastUsed:chunk.lastUsed,protected:protect||chunk.staging||!chunk.gpu||chunk.gpu.visible.length>0,
      groups:['outline','outlineChunk'],evict:()=>evictChunk(chunk)});
  }
  function restoreGpu(){
    roleTexture.needsUpdate=true;
    for(const chunk of chunks.values()){
      disposeGpu(chunk);
      if(!chunk.roles.size){chunk.failure?.clear();chunks.delete(chunk.id);markChunk(chunk);}
    }
  }
  function dispose() {
    residency?.remove(baseKey);roleTexture.dispose();
    for (const chunk of chunks.values()) {chunk.failure?.clear();disposeGpu(chunk);residency?.remove(chunk);}
    for (const chunk of dirtyChunks)residency?.remove(chunk);
    dirtyChunks.clear(); chunks.clear(); activeChunks.clear(); previousGroups.clear();
  }
  function stats() {
    let resident=0,visible=0;
    for (const chunk of chunks.values()) {if(chunk.gpu){resident++;if(chunk.gpu.visible.length)visible++;}}
    return {residentChunks:resident,visibleChunks:visible,activeChunks:activeChunks.size,evictedChunks,createdChunks,updatedChunks};
  }
  function suppress() {
    prepared.length=0;
    for(const chunk of activeChunks){
      hideMesh(chunk);
      if(chunk.staging){chunk.staging=false;markChunk(chunk);}
    }
  }
  return {paint, hide, suppress, prepare, draw, restoreGpu, dispose, bytes, syncResidency, stats, get lastUsed() {return lastUsed;}};
}
