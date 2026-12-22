import {createSharedFaceFrameState} from './globe-shared-face-experiment.js';
import {createGlobeDataTexture} from './globe-gpu-resources.js';

// Shared fill uses a separate, uncolored integer lookup texture. The existing
// country and occupation palettes remain the only source of actual styles.
export function createThreeSharedFacePaint(THREE,{catalog,renderer,residency,gpuFrameBudget,maxTextureSize,refs,estimatedBytes=0}){
 const state=createSharedFaceFrameState(catalog),length=state.lookup.bytes.length,slots=length/4;
 const width=Math.min(maxTextureSize,Math.max(1,slots)),height=Math.ceil(Math.max(1,slots)/width);
 if(height>maxTextureSize)throw Error('Shared face lookup exceeds texture capacity');
 const bytes=new Uint8Array(width*height*4),texture=createGlobeDataTexture(THREE,bytes,width,height,{format:THREE.RGBAFormat,type:THREE.UnsignedByteType});
 const uniforms={sharedFaceOwners:{value:texture},sharedFaceSize:{value:new THREE.Vector2(width,height)}};
 let dirty=true,uploaded=false;
 residency.set(catalog,{protected:true,extraBytes:estimatedBytes});
 residency.set(bytes,{buffers:new Set([bytes.buffer,state.lookup.bytes.buffer]),extraBytes:bytes.byteLength+slots*8,protected:true});
 function sync(month,activeSlots,alphaAt){
  const countrySlots=new Map();
  for(const slot of activeSlots){const id=refs[slot]?.id;if(id!==undefined)countrySlots.set(id,slot);}
  const {changed}=state.sync(month,countrySlots,alphaAt);
  if(changed.length){
   for(const slot of changed)bytes.set(state.lookup.bytes.subarray(slot*4,slot*4+4),slot*4);
   dirty=true;
  }
 }
 function flush(){
  if(!dirty)return true;
  if(!uploaded&&!gpuFrameBudget.admitUpload(bytes.byteLength,1,{required:true}))return false;
  texture.needsUpdate=true;renderer.initTexture(texture);uploaded=true;dirty=false;return true;
 }
 return Object.freeze({sync,flush,uniforms,visibility:state.visibility,pickSnapshot:state.pickSnapshot,
  restore(){dirty=true;uploaded=false;},ready:()=>uploaded&&!dirty,dispose(){residency.remove(catalog);residency.remove(bytes);texture.dispose();}});
}