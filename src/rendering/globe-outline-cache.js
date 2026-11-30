import { createGlobeDataTexture, gpuResourceFootprint, disposeGlobeGpuResources } from './globe-gpu-resources.js';
import { createThreeGlobeStrokes, createGlobeStrokePointTexture, createGlobeStrokeRangeViews } from './three-globe-strokes.js';
import { renderPacketBuffers, renderFootprintBytes } from './render-cache-budget.js';
import { useDirectGlobeStrokeAttributes, writeDirectGlobeStrokes } from './globe-draw-compaction.js';
import { compactGlobeStrokeRange } from './globe-mesh.js';
import { appendGlobeVisibleDrawRanges } from './globe-spatial-partition.js';

import { indexGlobeOutlineChunks, selectGlobeOutlineGroups } from './globe-outline-index.js';
export { indexGlobeOutlineRanges, selectGlobeOutlineGroups, globeOutlineRanges, indexGlobeOutlineChunks } from './globe-outline-index.js';

// Geometry and owner IDs never change. Update only the compact owner palette.
export function updateGlobeOutlineRoleBytes(bytes,previous,next){
  let changed=false;
  for(const group of new Set([...previous.keys(),...next.keys()])){
    const code=next.get(group)??0;
    if(bytes[group]!==code){bytes[group]=code;changed=true;}
  }
  return changed;
}

// Mark only fixed source blocks containing an active owner. Camera culling
// may omit more blocks; the shader masks inactive owners in mixed blocks.
export function globeOutlineBlockMask(count,size,roles){
  const mask=new Uint8Array(Math.ceil(count/size));
  for(const {row} of roles.values())for(const [first,end] of row.ranges){
    if(end>first)mask.fill(1,Math.floor(first/size),Math.ceil(end/size));
  }
  return mask;
}

export function createGlobeOutlineCache(THREE,{scene,packet,owners,preparedIndex=null,strokeOptions,maxTextureSize,orderForChunk,residency,onResidencyChange=()=>{},gpuFrameBudget=null}) {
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
  function markChunk(chunk) {dirtyChunks.add(chunk); onResidencyChange();}
  let previousGroups = new Map(), previousRoles = null, previousStyles = null, previousColor = null, lastUsed = performance.now();
  let evictedChunks = 0, createdChunks = 0, shrunkBuffers = 0, updatedChunks = 0, subsetHits = 0, subsetBuilds = 0;
  function hideMesh(chunk) {
    if(!chunk.gpu?.visible.length)return;
    for(const mesh of chunk.gpu.visible)mesh.visible=false;
    chunk.gpu.visible.length=0;chunk.lastUsed=performance.now();markChunk(chunk);
  }
  function disposeGpu(chunk) {
    const gpu=chunk.gpu;
    if(!gpu)return;
    disposeGlobeGpuResources(scene,gpu.views,{textures:gpu.texture?[gpu.texture.texture]:[]});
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
    chunk.mask=null;
    if(!chunk.gpu)chunks.delete(chunk.id);
    markChunk(chunk);
  }
  function paint(roles, styles, color) {
    const sameRoles = previousRoles&&previousRoles.size===roles.size&&[...roles].every(([slot, code]) => previousRoles.get(slot)===code);
    const signature = styles.map(row => [row?.width??0, row?.alpha??0]).flat().join(',');
    if (sameRoles&&previousStyles===signature&&previousColor===color)return activeChunks.size>0;
    previousRoles = new Map(roles); previousStyles = signature; previousColor = color;
    for (let code = 0; code<outlineStyles.length; code++) {
      const style = styles[code]; outlineStyles[code].set((style?.width??0)/2,style?.alpha??0);
    }
    if (color!==undefined&&color!==null)strokeColor.set(color);
    const groups = selectGlobeOutlineGroups(index, roles, styles), changed = new Set([...previousGroups.keys(), ...groups.keys()]);
    if(updateGlobeOutlineRoleBytes(roleBytes,previousGroups,groups))roleTexture.needsUpdate=true;
    const touched = new Map();
    for (const group of changed) {
      const before = previousGroups.get(group), after = groups.get(group);
      if (before===after)continue;
      for (const row of index.chunksByGroup[group]) {
        let chunk = chunks.get(row.chunkId);
        if (!chunk) {chunk = {id:row.chunkId, roles:new Map(), selectedCount:0, mask:null, gpu:null, lastUsed:performance.now()}; chunks.set(chunk.id, chunk);}
        if (after===undefined) {chunk.roles.delete(group); chunk.selectedCount-=row.count;}
        else {
          chunk.roles.set(group, {code:after, row});
          if (before===undefined)chunk.selectedCount+=row.count;
        }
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
      chunk.roles.clear();chunk.selectedCount=0;clearInactive(chunk);
    }
    if(updateGlobeOutlineRoleBytes(roleBytes,previousGroups,new Map()))roleTexture.needsUpdate=true;
    previousGroups = new Map(); previousRoles = null; lastUsed = performance.now(); baseDirty = true; onResidencyChange();
  }
  function ensureGpu(chunk) {
    if(chunk.gpu)return chunk.gpu;
    const partition=partitions[chunk.id],part=partition.packet,direct=useDirectGlobeStrokeAttributes(part);
    // A chunk's exact coordinate dictionary is compacted once, independently
    // of the selected owners or camera. All range views share its buffers.
    const bytes=part.count*(direct?104:88)+4096;
    if(gpuFrameBudget&&!gpuFrameBudget.admitCreate(bytes,1))return null;
    const create=()=>{
      let drawPacket=part,texture=null;
      if(direct){
        drawPacket={...part};
        for(const name of ['start','startLow','end','endLow'])drawPacket[name]=new Float32Array(part.count*3);
        writeDirectGlobeStrokes(drawPacket,part,[{first:0,end:part.count,offset:0}]);
      }else{
        drawPacket=compactGlobeStrokeRange(part,0,part.count);
        texture=createGlobeStrokePointTexture(THREE,drawPacket.points,maxTextureSize);
      }
      const mesh=createThreeGlobeStrokes(THREE,{...options,order:orderForChunk(chunk.id,partitions.length),
        packet:drawPacket,pointUniforms:texture?.uniforms});
      mesh.material.uniforms.strokeColor.value=strokeColor;
      const {views,size}=createGlobeStrokeRangeViews(THREE,mesh,partition.index);
      for(const view of views){view.visible=false;scene.add(view);}
      return {views,size,texture,direct,ranges:[],visible:[]};
    };
    chunk.gpu=residency?residency.withTemporary(bytes,'outline-gpu',create):create();
    createdChunks++;markChunk(chunk);return chunk.gpu;
  }
  function update(getCuller,strokePadding,stats,residentOnly=false){
    const cull=getCuller(strokePadding(options,1));
    for(const chunk of activeChunks){
      const {packet:part,index}=partitions[chunk.id];
      stats.segments+=chunk.selectedCount;stats.ranges+=index.drawBlocks?index.drawBlocks.bounds.length/6:1;
      if(!index.rootBounds||!cull(index.rootBounds)){hideMesh(chunk);continue;}
      const gpu=chunk.gpu??(residentOnly?null:ensureGpu(chunk));
      if(!gpu)continue;
      if(!chunk.mask){chunk.mask=globeOutlineBlockMask(part.count,gpu.size,chunk.roles);markChunk(chunk);}
      const {views,size,ranges,visible,direct}=gpu;
      ranges.length=0;
      const submitted=appendGlobeVisibleDrawRanges(index,cull,ranges,0,block=>chunk.mask[block]===1);
      if(!submitted){hideMesh(chunk);continue;}
      const wasVisible=visible.length>0;
      for(const mesh of visible)mesh.visible=false;
      visible.length=0;
      for(let at=0;at<ranges.length;at+=2){
        const first=ranges[at],count=ranges[at+1]-first,mesh=views[first/size];
        mesh.geometry.instanceCount=count;mesh.visible=true;visible.push(mesh);
        stats.visibleRanges++;stats.strokeDrawCalls++;
      }
      stats.submittedSegments+=submitted;if(direct)stats.directStrokeSegments+=submitted;
      if(!wasVisible){chunk.lastUsed=lastUsed=performance.now();markChunk(chunk);}
    }
  }
  function chunkFootprint(chunk){
    const gpu=chunk.gpu;
    const row=gpuResourceFootprint(gpu?.views.map(mesh=>mesh.geometry)??[],
      gpu?.texture?[gpu.texture.texture]:[],[chunk.mask]);
    row.extraBytes+=chunk.roles.size*48+96;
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
    for (const chunk of dirtyChunks) {
      if (chunks.get(chunk.id)!==chunk) {residency?.remove(chunk); continue;}
      const row = chunkFootprint(chunk);
      residency?.set(chunk, {...row, lastUsed:chunk.lastUsed, protected:!chunk.gpu||chunk.gpu.visible.length>0,
       groups:['outline','outlineChunk'], evict:() => evictChunk(chunk)});
    }
    dirtyChunks.clear();
  }
  function restoreGpu(){roleTexture.needsUpdate=true;for(const chunk of chunks.values())disposeGpu(chunk);}
  function dispose() {
    residency?.remove(baseKey);roleTexture.dispose();
    for (const chunk of chunks.values()) {disposeGpu(chunk);residency?.remove(chunk);}
    for (const chunk of dirtyChunks)residency?.remove(chunk);
    dirtyChunks.clear(); chunks.clear(); activeChunks.clear(); previousGroups.clear();
  }
  function stats() {
    let resident=0,visible=0;
    for (const chunk of chunks.values()) {if(chunk.gpu){resident++;if(chunk.gpu.visible.length)visible++;}}
    return {residentChunks:resident,pendingChunks:0,visibleChunks:visible,activeChunks:activeChunks.size,evictedChunks,createdChunks,shrunkBuffers,updatedChunks,subsetHits,subsetBuilds};
  }
  function suppress() {for (const chunk of activeChunks)hideMesh(chunk);}
  return {paint, hide, suppress, update, restoreGpu, dispose, bytes, syncResidency, stats, get lastUsed() {return lastUsed;}};
}
