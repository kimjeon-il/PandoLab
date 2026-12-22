import { createGlobeDataTexture, createGlobeTextureCopier } from './globe-gpu-resources.js';
import { renderPacketBuffers } from './render-cache-budget.js';
import {createThreeSharedFacePaint} from './three-shared-face-paint.js';

// Consecutive changed bytes in one texture row form one upload. Identical
// spans in adjacent rows merge into one rectangle.
export function globeHydroTextureRects(slots, width) {
  const ordered = [...new Set(slots)].sort((a, b) => a-b), rows = [];
  for (const slot of ordered) {
    const x = slot%width, y = Math.floor(slot/width),last=rows.at(-1);
    if (last&&last.y===y&&last.x+last.width===x)last.width++;
    else rows.push({x, y, width:1, height:1});
  }
  const merged = [], bySpan = new Map();
  for (const row of rows) {
    const key = row.x+':'+row.width, last = bySpan.get(key);
    if (last&&last.y+last.height===row.y)last.height++;
    else {merged.push(row); bySpan.set(key, row);}
  }
  return merged;
}

/** Own the palette textures and their upload acknowledgements. */
export function createThreeGlobePaint(THREE,{renderer,residency,gpuFrameBudget,countryCount,hydroCount,borderOwners,developmentHistory,maxPointTextureSize,readPalette,sharedFaceCatalog,refs,sharedFaceCatalogBytes=0}){
  const sharedFace=sharedFaceCatalog?createThreeSharedFacePaint(THREE,{catalog:sharedFaceCatalog,renderer,residency,gpuFrameBudget,maxTextureSize:maxPointTextureSize,refs,estimatedBytes:sharedFaceCatalogBytes}):null;
  const countryWidth = Math.min(maxPointTextureSize, Math.max(1, countryCount)), countryHeight = Math.ceil(Math.max(1, countryCount)/countryWidth);
  const channels = new Uint8Array(countryWidth*countryHeight*4);
  const initialOwners=borderOwners;
  const borderCount=developmentHistory?65536:Math.max(1,borderOwners.length);
  let borderPaintDirty=true,borderUploaded=false,countryVisibilityRevision=0,borderVisibilityRevision=0;
  const countrySlotRevisions=new Float64Array(countryCount),borderSlotRevisions=new Float64Array(borderCount);
  const borderWidth=Math.min(maxPointTextureSize,borderCount),borderHeight=Math.ceil(borderCount/borderWidth);
  if(borderHeight>maxPointTextureSize)throw Error('Globe border palette exceeds texture capacity');
  // 0 hidden, 1 solid, 2 dashed, 3+ interaction role. A single
  // palette lookup controls both the normal stroke and its emphasis.
  const borderBytes=new Uint8Array(borderWidth*borderHeight),normal=new Uint8Array(borderCount);
  const byOwner=new Map(),dirtyBorders=new Set();
  let borderRoles=new Map(),normalVisible=true,changes=[];
  borderOwners.forEach(([mode,...slots],group)=>{
    normal[group]=borderBytes[group]=mode;
    for(const slot of slots){
      if(!byOwner.has(slot))byOwner.set(slot,[]);
      byOwner.get(slot).push(group);
    }
  });
  const borderTexture=createGlobeDataTexture(THREE,borderBytes,borderWidth,borderHeight,{format:THREE.RedFormat});
  const borderUniforms={borderVisibility:{value:borderTexture},borderSize:{value:new THREE.Vector2(borderWidth,borderHeight)},
    borderStyles:{value:new Float32Array(10)},borderTints:{value:Array.from({length:5},()=>new THREE.Color())}};
  function flushBorderPaint(){
    if(!borderPaintDirty)return true;
    if(!borderUploaded&&!gpuFrameBudget.admitUpload(borderBytes.byteLength,1,{required:true}))return false;
    const rects=borderUploaded?globeHydroTextureRects(dirtyBorders,borderWidth):[];
    if(rects.length&&rects.length<=32&&renderer.copyTextureToTexture)paletteCopier.copy(borderTexture,rects,()=>{});
    else{borderTexture.needsUpdate=true;renderer.initTexture(borderTexture);}
    dirtyBorders.clear();borderPaintDirty=false;borderUploaded=true;return true;
  }
  const texture = createGlobeDataTexture(THREE, channels, countryWidth, countryHeight);
  texture.colorSpace = THREE.SRGBColorSpace;
  const stripes=new Uint8Array(channels.length), occupied=new Set();
  const stripeTexture=createGlobeDataTexture(THREE,stripes,countryWidth,countryHeight);
  stripeTexture.colorSpace=THREE.SRGBColorSpace;
  const hatchScale={value:1};
  let stripesDirty=true;
  let countryTextureUploaded = false, countryPendingFull = true;
  const countryDirtySlots = new Set();
  texture.onUpdate = () => {countryTextureUploaded = true; countryPendingFull = false; countryDirtySlots.clear();};
  const hydroWidth = Math.min(1024, Math.max(1, hydroCount)), hydroHeight = Math.ceil(Math.max(1, hydroCount)/hydroWidth);
  const hydroBytes = new Uint8Array(hydroWidth*hydroHeight);
  const hydroTexture = createGlobeDataTexture(THREE, hydroBytes, hydroWidth, hydroHeight, {format:THREE.RedFormat});
  const paletteCopier = createGlobeTextureCopier(THREE, renderer), hydroDirtySlots = new Set();
  let hydroUploaded = false;
  const hydroUploadStats = {fullUploads:0, partialUploads:0, fullBytes:0, partialBytes:0};
  hydroTexture.onUpdate = () => {hydroUploaded=true;hydroPendingFull=false;hydroDirtySlots.clear();hydroUploadStats.fullUploads++;hydroUploadStats.fullBytes+=hydroBytes.byteLength;};
  let hydroPendingFull=true;
  const hydroTint = new THREE.Color(), hydroFills = new Float32Array(5);
  const hydroUniforms = {hydroRoles:{value:hydroTexture}, hydroSize:{value:new THREE.Vector2(hydroWidth, hydroHeight)},
    hydroTint:{value:hydroTint}, hydroFills:{value:hydroFills}, hasHydroHighlight:{value:false}};
  let previousHydro = new Map(), waterMeshes = new Map(), previousWaters = new Map(), waterPaintDirty = true, previousWaterTint = null, previousWaterStyles = [];
  const reusableColor = new THREE.Color(), highlightColor = new THREE.Color();
  function restore() {
    sharedFace?.restore();stripesDirty=true;countryTextureUploaded=false;countryPendingFull=true;texture.clearUpdateRanges();
    hydroUploaded=false;hydroPendingFull=true;hydroDirtySlots.clear();borderPaintDirty=true;borderUploaded=false;
    if(loadingTexture)loadingDirty=true;
  }
  const neutral=new THREE.Color();
  function setCountryPaint(paint, {full = false} = {}) {
    // Keep unconsumed full and partial writes across deferred frames.
    // Only the actual texture upload callback may acknowledge them.
    countryPendingFull||=full||!countryTextureUploaded;
    for (const [index, {color, visible, highlight, stripeColor, ownerId}] of paint) {
      const wartime=!!(visible&&ownerId);
      if(occupied.has(index)!==wartime){
        if(wartime)occupied.add(index);else occupied.delete(index);
        for(const group of byOwner.get(index)??[])refreshBorder(group);
      }
      const offset=index*4;
      if(stripeColor||stripes[offset+3]){
        reusableColor.set(stripeColor||0);
        if(highlight?.alpha>0)reusableColor.lerp(highlightColor.set(highlight.color),highlight.alpha);
        reusableColor.convertLinearToSRGB();
        stripes.set([Math.round(reusableColor.r*255),Math.round(reusableColor.g*255),Math.round(reusableColor.b*255),stripeColor?255:0],offset);
        stripesDirty=true;
      }
      reusableColor.set(color||readPalette().defaultLand);
      // Tint the stored display channel in sRGB, without another transparent surface.
      if(color)reusableColor.convertLinearToSRGB()
        .lerp(neutral.set(readPalette().defaultLand).convertLinearToSRGB(),.25).convertSRGBToLinear();
      if (highlight?.alpha>0)reusableColor.lerp(highlightColor.set(highlight.color), highlight.alpha);
      reusableColor.convertLinearToSRGB();
      const next = [Math.round(reusableColor.r*255), Math.round(reusableColor.g*255), Math.round(reusableColor.b*255), visible?255-(wartime?8:0)-(highlight?.priority??0):0];
      if (next.every((value, channel) => value===channels[offset+channel]))continue;
      if(Boolean(channels[offset+3])!==visible)countrySlotRevisions[index]=++countryVisibilityRevision;
      channels.set(next, offset); countryDirtySlots.add(index);
    }
  }
  function flushCountryPaint() {
    hatchScale.value=renderer.getPixelRatio?.()??1;
    if(stripesDirty){
      if(!gpuFrameBudget.admitUpload(stripes.byteLength,1,{required:true}))return false;
      stripeTexture.needsUpdate=true;renderer.initTexture(stripeTexture);stripesDirty=false;
    }
    if (!countryPendingFull&&!countryDirtySlots.size)return true;
    const full=countryPendingFull,bytes=full?channels.byteLength:countryDirtySlots.size*4;
    if (!countryTextureUploaded&&!gpuFrameBudget.admitUpload(bytes,1,{required:true}))return false;
    texture.clearUpdateRanges();
    if (countryTextureUploaded&&!full)for (const slot of countryDirtySlots)texture.addUpdateRange(slot*4,4);
    texture.needsUpdate=true;renderer.initTexture(texture);return true;
  }
  function setHydroPaint(slots, waters, styles, color) {
    for (const slot of new Set([...previousHydro.keys(), ...slots.keys()])) {
      const next = slots.get(slot)??0;
      if (hydroBytes[slot]!==next) {hydroBytes[slot] = next; hydroDirtySlots.add(slot);}
    }
    previousHydro = slots;
    hydroUniforms.hasHydroHighlight.value = slots.size>0;
    if (color)hydroTint.set(color);
    const fills = styles.map(row => row?.fillAlpha??0), tint = hydroTint.getHex();
    hydroFills.fill(0);
    hydroFills.set(fills);
    const allWater = waterPaintDirty||tint!==previousWaterTint||fills.length!==previousWaterStyles.length||fills.some((value, i) => value!==previousWaterStyles[i]);
    const changed = allWater?waterMeshes.keys():new Set([...previousWaters.keys(), ...waters.keys()].filter(id => previousWaters.get(id)!==waters.get(id)));
    for (const id of changed) {
      const fill = styles[waters.get(id)??0]?.fillAlpha??0;
      for (const mesh of waterMeshes.get(id)??[])mesh.material.uniforms.surfaceColor.value.set(readPalette().ocean).lerp(hydroTint, fill);
    }
    previousWaters = waters; previousWaterTint = tint; previousWaterStyles = fills; waterPaintDirty = false;
  }
  function flushHydroPaint() {
    if (hydroPendingFull) {
      if (!hydroUploaded&&!gpuFrameBudget.admitUpload(hydroBytes.byteLength,1,{required:true}))return false;
      hydroTexture.needsUpdate=true;renderer.initTexture(hydroTexture);return true;
    }
    if (!hydroDirtySlots.size)return true;
    const rects=globeHydroTextureRects(hydroDirtySlots,hydroWidth),area=rects.reduce((sum,row)=>sum+row.width*row.height,0);
    if (!hydroUploaded) {hydroPendingFull=true;return flushHydroPaint();}
    // Existing palette updates are part of the current draw, not new work.
    if (rects.length>32||area>=hydroBytes.length*.6||!renderer.copyTextureToTexture) {
      hydroPendingFull=true;hydroTexture.needsUpdate=true;renderer.initTexture(hydroTexture);return true;
    }
    paletteCopier.copy(hydroTexture,rects,pixels=>{hydroUploadStats.partialUploads++;hydroUploadStats.partialBytes+=pixels;});
    hydroDirtySlots.clear();return true;
  }

  const loadingCountry={value:false},loadingLandColor={value:new THREE.Color()};
  const countryUniforms={hatchScale,occupationColors:{value:stripeTexture},objectColors:{value:texture},objectSize:{value:new THREE.Vector2(countryWidth,countryHeight)},loadingCountry,loadingLandColor};
  // Only the historical slot mask is temporary. The canonical paint bytes
  // remain untouched, and the pulse changes one uniform, not the texture.
  let loadingTexture=null,loadingBytes=null,loadingSlots=null,loadingDirty=false;
  function reviseLoadingVisibility(before,after){
    for(let slot=0;slot<countryCount;slot++)if(Boolean(before(slot))!==Boolean(after(slot)))
      countrySlotRevisions[slot]=++countryVisibilityRevision;
  }
  function setLoadingPaint(slots,color){
    if(!loadingTexture){
      if(!gpuFrameBudget.admitCreate(channels.byteLength,1))return false;
      loadingBytes=new Uint8Array(channels.length);
      loadingTexture=createGlobeDataTexture(THREE,loadingBytes,countryWidth,countryHeight);
      loadingTexture.colorSpace=THREE.SRGBColorSpace;
      residency.set(loadingBytes,{buffers:renderPacketBuffers([loadingBytes]),extraBytes:loadingBytes.byteLength,protected:true});
      loadingDirty=true;
    }
    if(loadingSlots!==slots){
      const active=new Set(slots);
      // Do not mutate an active CPU mask until its replacement upload is admitted.
      if(!gpuFrameBudget.admitUpload(loadingBytes.byteLength,1))return false;
      if(loadingCountry.value)reviseLoadingVisibility(slot=>loadingBytes[slot*4+3],slot=>active.has(slot));
      loadingBytes.fill(0);
      for(const slot of active)if(slot>=0&&slot<countryCount)loadingBytes[slot*4+3]=255;
      loadingSlots=slots;
      loadingTexture.needsUpdate=true;renderer.initTexture(loadingTexture);loadingDirty=false;
    }else if(loadingDirty){
      if(!gpuFrameBudget.admitUpload(loadingBytes.byteLength,1))return false;
      loadingTexture.needsUpdate=true;renderer.initTexture(loadingTexture);loadingDirty=false;
    }
    if(!loadingCountry.value){
      reviseLoadingVisibility(slot=>channels[slot*4+3],slot=>loadingBytes[slot*4+3]);
      loadingCountry.value=true;countryUniforms.objectColors.value=loadingTexture;
    }
    loadingLandColor.value.set(color);
    return true;
  }
  function endLoadingPaint(){
    if(!loadingCountry.value)return;
    reviseLoadingVisibility(slot=>loadingBytes[slot*4+3],slot=>channels[slot*4+3]);
    loadingCountry.value=false;countryUniforms.objectColors.value=texture;
  }
  function releaseLoadingPaint(){
    endLoadingPaint();
    if(loadingTexture){residency.remove(loadingBytes);loadingTexture.dispose();}
    loadingTexture=loadingBytes=loadingSlots=null;loadingDirty=false;
  }
  residency.set(channels,{buffers:renderPacketBuffers([channels,stripes,hydroBytes,borderBytes,normal,countrySlotRevisions,borderSlotRevisions]),
    extraBytes:stripes.byteLength+channels.byteLength+hydroBytes.byteLength+borderBytes.byteLength,protected:true});
  function refreshBorder(group){
    let role=0;
    const owners=borderOwners[group];
    for(let i=1;i<owners.length;i++)role=Math.max(role,borderRoles.get(owners[i])??0);
    const admin=occupied.size&&owners.some((slot,i)=>i>0&&occupied.has(slot));
    const next=role?role+2:normalVisible?(admin?2:normal[group]):0;
    if(next===borderBytes[group])return;
    if(Boolean(next)!==Boolean(borderBytes[group]))borderSlotRevisions[group]=++borderVisibilityRevision;
    borderBytes[group]=next;dirtyBorders.add(group);borderPaintDirty=true;
  }
  function setBorderRoles(roles,styles){
    const affected=new Set();
    for(const slot of [...borderRoles.keys(),...roles.keys()])
      for(const group of byOwner.get(slot)??[])affected.add(group);
    borderRoles=new Map([...roles].filter(([,code])=>styles[code]?.width>0&&styles[code].alpha>0));
    styles.forEach((style,code)=>{
      if(!style)return;
      borderUniforms.borderStyles.value[2*code]=style.width/2;
      borderUniforms.borderStyles.value[2*code+1]=style.alpha;
      if(style.color)borderUniforms.borderTints.value[code].set(style.color);
    });
    for(const group of affected)refreshBorder(group);
  }
  function setBorderVisibility(visible){
    if(visible===normalVisible)return;
    normalVisible=visible;
    borderOwners.forEach((_,group)=>refreshBorder(group));
  }
  function setBorderChanges(next=[],owners=initialOwners){
    if(owners!==borderOwners){
      borderOwners=owners;byOwner.clear();normal.fill(0);borderBytes.fill(0);changes=[];
      owners.forEach(([mode,...slots],group)=>{
        normal[group]=mode;
        for(const slot of slots){
          if(!byOwner.has(slot))byOwner.set(slot,[]);
          byOwner.get(slot).push(group);
        }
        refreshBorder(group);
      });
      borderSlotRevisions.fill(++borderVisibilityRevision);
      borderUploaded=false;borderPaintDirty=true;
    }
    const affected=new Set();
    for(const value of changes){
      const group=Math.floor(value/3);normal[group]=borderOwners[group][0];affected.add(group);
    }
    for(const value of next){
      const group=Math.floor(value/3);
      if(!borderOwners[group])throw Error('Invalid dated border group');
      normal[group]=value%3;affected.add(group);
    }
    changes=next;
    for(const group of affected)refreshBorder(group);
  }
  function flush(){
    const country=flushCountryPaint(),hydro=flushHydroPaint(),borders=flushBorderPaint(),shared=sharedFace?.flush()??true;
    return country&&hydro&&borders&&shared&&countryTextureUploaded&&hydroUploaded;
  }
  function dispose(){
    releaseLoadingPaint();sharedFace?.dispose();residency.remove(channels);waterMeshes.clear();
    stripeTexture.dispose();texture.dispose();hydroTexture.dispose();borderTexture.dispose();paletteCopier.dispose();
  }
  return {countryUniforms,borderUniforms,hydroUniforms,sharedFace,
    setSharedFaceFrame:(month,slots,loading=false)=>sharedFace?.sync(month,slots,slot=>(loading?loadingBytes:channels)[slot*4+3]),
    countryVisibility:{revision:()=>countryVisibilityRevision,slotRevision:slot=>countrySlotRevisions[slot]??0,visible:slot=>slot<0||slot>=countryCount||(loadingCountry.value?loadingBytes:channels)[slot*4+3]!==0},
    borderVisibility:{revision:()=>borderVisibilityRevision,slotRevision:slot=>borderSlotRevisions[slot]??0,visible:slot=>slot<0||slot>=borderCount||borderBytes[slot]!==0},
    setCountryPaint,setHydroPaint,setBorderChanges,setBorderRoles,setBorderVisibility,restore,flush,dispose,setLoadingPaint,endLoadingPaint,releaseLoadingPaint,
    ready:()=>(sharedFace?.ready()??true)&&!stripesDirty&&countryTextureUploaded&&hydroUploaded&&!countryPendingFull&&!hydroPendingFull&&!countryDirtySlots.size&&!hydroDirtySlots.size&&!borderPaintDirty,
    setWaterMeshes(rows){
      waterMeshes=rows;
      for(const [id,meshes] of rows){
        const fill=previousWaterStyles[previousWaters.get(id)??0]??0;
        for(const mesh of meshes)mesh.material.uniforms.surfaceColor.value.set(readPalette().ocean).lerp(hydroTint,fill);
      }
      waterPaintDirty=false;
    },
    invalidateWaterPaint:()=>{waterPaintDirty=true;},
    hydroUploadStats:()=>({...hydroUploadStats})};
}
