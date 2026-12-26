import {filterVectorStrokeCells} from './analytic-vector-stroke-rows.js';
import {createGlobeRangeCuller} from './globe-spatial-partition.js';
// Output is a full-frame, transient GPU coverage mask, not a sampled world
// map. Each channel stores max coverage of an original vector stroke role.
// The exact vector fill and source picking remain authoritative.
export const VECTOR_STROKE_VERTEX=`
precision highp float;
attribute vec3 startPoint,endPoint,sourcePair;
uniform vec3 eye,right,up,forward;
uniform vec2 viewportSize,screenCenter,borderWidth,physicalSize;
uniform sampler2D physicalMeta;
uniform float focal,dpr,bordersEnabled,hydroWidth;
uniform int vectorLayers;
uniform vec4 normalBorder,internalBorder,hydroBorder,selectedBorder[7];
uniform float selectedWidth[7];
varying vec2 strokePoint;
varying float strokeLength,strokeRadius,strokeAlpha,strokeRole,strokeVertical;
void main(){
 gl_Position=vec4(2.,2.,0.,1.);strokePoint=vec2(0.);strokeLength=strokeRadius=strokeAlpha=strokeRole=strokeVertical=0.;
 // Water visibility changes with zoom. Keep the raw adjacent physical
 // slots in their own immutable buffers and resolve them on the GPU.
 bool hydroSource=sourcePair.z>=2.;
 int role=hydroSource?int(sourcePair.z):int(sourcePair.x);
 if(role<4&&role>=vectorLayers)return;
 if(hydroSource){
  int w=int(physicalSize.x),a=int(sourcePair.x),b=int(sourcePair.y);
  if(w<1||a==b||a<0||b<0)return;
  vec2 left=texelFetch(physicalMeta,ivec2(a%w,a/w),0).rg;
  vec2 right=texelFetch(physicalMeta,ivec2(b%w,b/w),0).rg;
  if(all(equal(left,right)))return;
 }
 if(role==0){
  if(bordersEnabled<.5)return;strokeRadius=borderWidth.x*.5;strokeAlpha=normalBorder.a;strokeRole=0.;
 }else if(role==1){
  if(bordersEnabled<.5)return;strokeRadius=borderWidth.y*.5;strokeAlpha=internalBorder.a;strokeRole=1.;
 }else if(role<4){
  strokeRadius=hydroWidth*.5;strokeAlpha=hydroBorder.a;strokeRole=float(role);
 }else{
  int selected=role-4;if(selected<1||selected>=7)return;
  strokeRadius=selectedWidth[selected]*.5;strokeAlpha=selectedBorder[selected].a;strokeRole=float(role);
 }
 if(strokeRadius<=0.||strokeAlpha<=0.)return;
 float fa=dot(startPoint,eye)-1.,fb=dot(endPoint,eye)-1.;
 if(fa<0.&&fb<0.)return;
 vec3 A=startPoint,B=endPoint;
 if(fa<0.)A=mix(startPoint,endPoint,fa/(fa-fb));if(fb<0.)B=mix(endPoint,startPoint,fb/(fb-fa));
 vec3 ra=A-eye,rb=B-eye;float da=dot(ra,forward),db=dot(rb,forward);if(min(da,db)<=0.)return;
 vec2 p=screenCenter+vec2(dot(ra,right),-dot(ra,up))*focal/da,q=screenCenter+vec2(dot(rb,right),-dot(rb,up))*focal/db;
 vec2 d=q-p;strokeLength=length(d);if(strokeLength<.00001)return;
 vec2 axis=d/strokeLength;strokeVertical=abs(axis.y)>=abs(axis.x)?1.:0.;
 float extent=strokeRadius+.5/dpr;
 strokePoint=vec2(mix(-extent,strokeLength+extent,position.x),position.y*extent);
 vec2 pixel=p+axis*strokePoint.x+vec2(-axis.y,axis.x)*strokePoint.y;
 gl_Position=vec4(pixel.x*2./viewportSize.x-1.,1.-pixel.y*2./viewportSize.y,0.,1.);
}
`;
export const VECTOR_STROKE_FRAGMENT=`
precision highp float;
uniform vec2 viewportSize;
uniform float dpr;
varying vec2 strokePoint;
varying float strokeLength,strokeRadius,strokeAlpha,strokeRole,strokeVertical;
void main(){
 float d=length(vec2(strokePoint.x-clamp(strokePoint.x,0.,strokeLength),strokePoint.y));
 float aa=.5/dpr,alpha=strokeAlpha*(1.-smoothstep(max(0.,strokeRadius-aa),strokeRadius+aa,d));
 if(strokeRole>.5&&strokeRole<1.5){float along=strokeVertical>.5?viewportSize.y-gl_FragCoord.y/dpr:gl_FragCoord.x/dpr;if(mod(along,5.)>=3.)alpha=0.;}
 gl_FragColor=vec4(0.);
 if(strokeRole<1.5)gl_FragColor.r=alpha;else if(strokeRole<2.5)gl_FragColor.g=alpha;else if(strokeRole<3.5)gl_FragColor.b=alpha;else gl_FragColor.a=alpha;
}
`;
// The slot-pair buffer is uploaded just once per admitted vector plan. The
// shared uniforms determine current visibility, not rebuilt CPU geometry.
export function createVectorStrokeGpuPlan(THREE,source,uniforms){
 const scene=new THREE.Scene(),material=new THREE.ShaderMaterial({uniforms,vertexShader:VECTOR_STROKE_VERTEX,fragmentShader:VECTOR_STROKE_FRAGMENT,
  depthTest:false,depthWrite:false,toneMapped:false,transparent:true,blending:THREE.CustomBlending,blendEquation:THREE.MaxEquation,blendSrc:THREE.OneFactor,blendDst:THREE.OneFactor,blendEquationAlpha:THREE.MaxEquation,blendSrcAlpha:THREE.OneFactor,blendDstAlpha:THREE.OneFactor});
 let cells=[],disposed=false,priorOwner=null,priorPhysical=null,priorRoles=null,priorEnabled=-1,activeBytes=0,activeBuffers=new Set(),lastPrepared=null;
 const filterCache=new Map(),stableSource={cells:source.cells.filter(c=>!c.hydro)},hydroCells=source.cells.filter(c=>c.hydro);
 let geometryUploads=0,geometryUploadBytes=0,submittedSegments=0,submittedCells=0;
 const rawBuffers=new Set(source.cells.map(c=>c.rows.buffer));
 const quadPositions=Float32Array.of(0,-1,0,1,-1,0,0,1,0,1,1,0),quadIndices=Uint16Array.of(0,1,2,2,1,3);
 function clear(){for(const cell of cells){scene.remove(cell.mesh);cell.geometry.dispose();}cells=[];lastPrepared=null;}
 function setVisibility(owner,physical,roles=null,enabled=0){
  if(priorOwner===owner&&priorPhysical===physical&&priorRoles===roles&&priorEnabled===enabled)return false;
  const visible=filterVectorStrokeCells(stableSource,owner,physical,roles,enabled,filterCache);
  // Immutable water rows are shared directly, with GPU role filtering.
  for(const cell of hydroCells){visible.cells.push(cell);visible.bytes+=cell.rows.byteLength;}
  const old=new Map(cells.map(c=>[c.key,c]));let changed=false;cells=[];lastPrepared=null;
  priorOwner=owner;priorPhysical=physical;priorRoles=roles;priorEnabled=enabled;activeBytes=visible.bytes;activeBuffers=new Set(visible.cells.map(c=>c.rows.buffer));
  for(const cell of visible.cells){
   const cached=old.get(cell.key);old.delete(cell.key);
   if(cached?.rows===cell.rows){cells.push(cached);continue;}
   if(cached){scene.remove(cached.mesh);cached.geometry.dispose();}
   changed=true;
   const geometry=new THREE.InstancedBufferGeometry(),buffer=new THREE.InstancedInterleavedBuffer(cell.rows,9,1);
   // Three.js owns GPU attributes by geometry disposal. Distinct small
   // attribute objects prevent one retired cell deleting the quad/index
   // buffer referenced by another retained cell's VAO.
   geometry.setAttribute('position',new THREE.BufferAttribute(quadPositions,3));geometry.setIndex(new THREE.BufferAttribute(quadIndices,1));
   geometry.setAttribute('startPoint',new THREE.InterleavedBufferAttribute(buffer,3,0));geometry.setAttribute('endPoint',new THREE.InterleavedBufferAttribute(buffer,3,3));geometry.setAttribute('sourcePair',new THREE.InterleavedBufferAttribute(buffer,3,6));geometry.instanceCount=cell.rows.length/9;
   const mesh=new THREE.Mesh(geometry,material);mesh.frustumCulled=false;
   let first=true;mesh.onBeforeRender=()=>{if(first){first=false;geometryUploads++;geometryUploadBytes+=cell.rows.byteLength;}};scene.add(mesh);cells.push({key:cell.key,rows:cell.rows,mesh,geometry,bounds:cell.bounds,hydro:!!cell.hydro,hydroRole:cell.hydroRole??2});
  }
  for(const cached of old.values()){scene.remove(cached.mesh);cached.geometry.dispose();changed=true;}
  return changed;
 }
 return {scene,alive:()=>!disposed,setVisibility,get bytes(){return activeBytes;},get geometryUploads(){return geometryUploads;},get geometryUploadBytes(){return geometryUploadBytes;},get submittedSegments(){return submittedSegments;},get submittedCells(){return submittedCells;},get buffers(){return new Set([...rawBuffers,...activeBuffers,...[...filterCache.values()].flatMap(c=>[c.political.buffer,c.hydro.buffer,c.channels.buffer])]);},toleranceRoot:source.toleranceRoot,maxSpanRoot:source.maxSpanRoot,
  prepare(c,{padding=8,horizonPadding=1e-5,warm=false}={}){
   const layers=uniforms.vectorLayers?.value??4,key=[c.viewportWidth,c.viewportHeight,padding,horizonPadding,warm,layers];
   if(lastPrepared?.camera===c.camera&&key.every((v,i)=>Object.is(v,lastPrepared.key[i])))return;
   const visible=createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,padding,{horizonPadding});submittedSegments=submittedCells=0;
   for(const cell of cells){cell.mesh.visible=(warm||!cell.hydro||layers>cell.hydroRole)&&visible(cell.bounds);if(cell.mesh.visible){submittedCells++;submittedSegments+=cell.geometry.instanceCount;}}
   lastPrepared={camera:c.camera,key};
  },
  dispose(){if(disposed)return;disposed=true;clear();material.dispose();activeBuffers.clear();filterCache.clear();}
 };

}
