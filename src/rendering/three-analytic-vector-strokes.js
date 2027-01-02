import {createGlobeRangeCuller} from './globe-spatial-partition.js';
import {SELECTION_BOUNDARY_GLSL,selectionMembershipChanges} from './analytic-selection-boundary.js';
// Output is a full-frame, transient GPU coverage mask, not a sampled world
// map. Each channel stores max coverage of an original vector stroke role.
// The exact vector fill and source picking remain authoritative.
export const VECTOR_STROKE_VERTEX=`
precision highp float;
attribute vec3 startPoint,endPoint,sourcePair;
uniform vec3 eye,right,up,forward;
uniform vec2 viewportSize,screenCenter,borderWidth,physicalSize;
uniform sampler2D physicalMeta,ownerMeta;
uniform highp sampler2D ownerRoles;
uniform vec2 ownerSize;
uniform int enabledStrokeRoles;
uniform float focal,dpr,bordersEnabled,hydroWidth;
uniform int vectorLayers;
uniform vec4 normalBorder,internalBorder,hydroBorder,selectedBorder[7];
uniform float selectedWidth[7];
varying vec2 strokePoint;
varying float strokeLength,strokeRadius,strokeAlpha,strokeRole,strokeVertical;
ivec2 slotCoord(int slot,vec2 size){
 if(size.y<=1.)return ivec2(slot,0);
 int w=int(size.x);
 return ivec2(slot%w,slot/w);
}
${SELECTION_BOUNDARY_GLSL}
void main(){
 gl_Position=vec4(2.,2.,0.,1.);strokePoint=vec2(0.);strokeLength=strokeRadius=strokeAlpha=strokeRole=strokeVertical=0.;
 // The source pair survives selection, zoom and transfers of ownership.
 int a=int(sourcePair.x),b=int(sourcePair.y),role=int(sourcePair.z);
 // The builder rejects invalid pairs and land/land seams. Vacant slots
 // can still be introduced when the shared arena changes owners.
 if(a==b||role>=vectorLayers)return;
 // Reject hidden chords before fetching the owner and water textures.
 float fa=dot(startPoint,eye)-1.,fb=dot(endPoint,eye)-1.;
 if(fa<0.&&fb<0.)return;
 if(role==0){
  ivec2 l=slotCoord(a,ownerSize),r=slotCoord(b,ownerSize);
  vec4 leftId=texelFetch(ownerMeta,l,0),rightId=texelFetch(ownerMeta,r,0);
  int selectedId=enabledStrokeRoles!=0?selectedBoundaryRole(texelFetch(ownerRoles,l,0),texelFetch(ownerRoles,r,0),enabledStrokeRoles):0;
  if(selectedId>0)role=4+selectedId;
  else{
   if(all(equal(leftId.rg,rightId.rg)))return;
   bool internalEdge=any(notEqual(leftId.ba,vec2(0.)))&&all(equal(leftId.ba,rightId.ba));
   role=internalEdge?1:0;
  }
 }else if(role==1){
  role=0;
 }else{
  vec2 left=texelFetch(physicalMeta,slotCoord(a,physicalSize),0).rg;
  vec2 right=texelFetch(physicalMeta,slotCoord(b,physicalSize),0).rg;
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
// Stable instance slots keep unchanged edges resident when an edit changes
// the length or ordering of a cell. A vacant slot has a==b and emits nothing.
function layoutSegments(cell,bank){
 const prior=bank.get(cell.key);
 if(!prior||prior.buffer.array===cell.rows)return [cell];
 const input=cell.rows,old=prior.buffer.array;
 const keys=new Map(),links=new Int32Array(old.length/9),words=new Uint32Array(old.buffer,old.byteOffset,old.length);
 const incoming=new Uint32Array(input.buffer,input.byteOffset,input.length);
 function hash(bits,i){
  let h=0;
  for(let k=0;k<9;k++)h=Math.imul(h^bits[i+k],16777619);
  return h;
 }
 for(let i=0;i<old.length;i+=9){
  if(old[i+6]===old[i+7])continue;
  const h=hash(words,i);links[i/9]=keys.get(h)??0;keys.set(h,i+1);
 }
 const slots=new Float32Array(old.length),changed=[];
 for(let j=0;j<input.length;j+=9){
  const h=hash(incoming,j);
  let found=false;
  search:for(let pos=keys.get(h);pos;pos=links[(pos-1)/9]){
   const i=pos-1;
   if(slots[i+6]!==slots[i+7])continue;
   for(let k=0;k<9;k++)if(words[i+k]!==incoming[j+k])continue search;
   slots.set(input.subarray(j,j+9),i);found=true;break;
  }
  if(!found)changed.push(j);
 }
 let n=0;
 for(let i=0;i<slots.length&&n<changed.length;i+=9)if(slots[i+6]===slots[i+7]){
  const j=changed[n++];slots.set(input.subarray(j,j+9),i);
 }
 const result=[{...cell,rows:slots}];
 if(n<changed.length){
  const rows=new Float32Array((changed.length-n)*9);
  for(let i=0;n<changed.length;n++,i+=9)rows.set(input.subarray(changed[n],changed[n]+9),i);
  result.push(...layoutSegments({...cell,key:cell.key+'+',rows},bank));
 }
 return result;
}
// Trim only a provably invisible suffix, including vacant arena slots.
// Keep offsets fixed for incremental uploads and leave interior gaps to GLSL.
function drawableCount(cell,meta,roles=null,selected=0){
 const rows=cell.rows,bytes=meta?.image?.data;
 if(!bytes)return rows.length/9;
 const identity=meta.id??meta,roleRows=roles?.image?.data;
 if(cell.metaIdentity===identity&&cell.metaVersion===meta.version&&cell.roleTexture===roles&&cell.roleVersion===roles?.version&&cell.selectedMask===selected)return cell.drawCount;
 let end=rows.length;
 for(;end;end-=9){
  const a=rows[end-3],b=rows[end-2];
  if(a===b)continue;
  if(rows[end-1]===1||4*Math.max(a,b)+1>=bytes.length||
     bytes[4*a]!==bytes[4*b]||bytes[4*a+1]!==bytes[4*b+1]||selectionMembershipChanges(roleRows,a,b,selected))break;
 }
 cell.metaIdentity=identity;cell.metaVersion=meta.version;cell.roleTexture=roles;cell.roleVersion=roles?.version;cell.selectedMask=selected;
 return cell.drawCount=end/9;
}
function bindSegments(cell){
 const r=cell.resource,buffer=r.buffer,old=buffer.array,next=cell.rows;
 if(old===next)return;
 buffer.array=next;
 if(!r.uploaded)return;
 let start=-1;
 for(let i=0;i<=next.length;i++){
  if(i<next.length&&old[i]!==next[i]){if(start<0)start=i;continue;}
  if(start<0)continue;
  buffer.addUpdateRange(start,i-start);r.dirtyBytes+=(i-start)*4;start=-1;
 }
 if(r.dirtyBytes)buffer.needsUpdate=true;
}
export function createVectorStrokeGpuPlan(THREE,source,uniforms,resources=new WeakMap(),residentBytes=Infinity,arena=null){
 let bank=arena&&resources.get(arena);
 if(arena&&!bank){bank=new Map();resources.set(arena,bank);}
 const pool=bank??resources;
 const scene=new THREE.Scene(),material=new THREE.ShaderMaterial({uniforms,vertexShader:VECTOR_STROKE_VERTEX,fragmentShader:VECTOR_STROKE_FRAGMENT,
  depthTest:false,depthWrite:false,toneMapped:false,transparent:true,blending:THREE.CustomBlending,blendEquation:THREE.MaxEquation,blendSrc:THREE.OneFactor,blendDst:THREE.OneFactor,blendEquationAlpha:THREE.MaxEquation,blendSrcAlpha:THREE.OneFactor,blendDstAlpha:THREE.OneFactor});
 let cells=[],disposed=false,lastPrepared=null;
 let geometryUploads=0,geometryUploadBytes=0,submittedSegments=0,submittedCells=0;
 const rawBuffers=new Set(source.cells.map(c=>c.rows.buffer));
 // Screen Y points down. Reverse the winding here so the clip-space
 // Y flip in VECTOR_STROKE_VERTEX leaves both triangles front-facing.
 const quadPositions=Float32Array.of(0,-1,0,1,-1,0,0,1,0,1,1,0),quadIndices=Uint16Array.of(0,2,1,2,3,1);
 function clear(){for(const cell of cells){scene.remove(cell.mesh);if(!--cell.resource.refs){pool.delete(bank?cell.key:cell.rows);cell.geometry.dispose();}}cells=[];lastPrepared=null;}
 for(const original of source.cells)for(const cell of bank?layoutSegments(original,bank):[original]){
   rawBuffers.add(cell.rows.buffer);
   const id=bank?cell.key:cell.rows;
   let resource=pool.get(id);
   if(!resource){
   const geometry=new THREE.InstancedBufferGeometry(),buffer=new THREE.InstancedInterleavedBuffer(cell.rows,9,1);
   // Three.js owns GPU attributes by geometry disposal. Distinct small
   // attribute objects prevent one retired cell deleting the quad/index
   // buffer referenced by another retained cell's VAO.
   geometry.setAttribute('position',new THREE.BufferAttribute(quadPositions,3));geometry.setIndex(new THREE.BufferAttribute(quadIndices,1));
   geometry.setAttribute('startPoint',new THREE.InterleavedBufferAttribute(buffer,3,0));geometry.setAttribute('endPoint',new THREE.InterleavedBufferAttribute(buffer,3,3));geometry.setAttribute('sourcePair',new THREE.InterleavedBufferAttribute(buffer,3,6));geometry.instanceCount=cell.rows.length/9;
   resource={geometry,buffer,refs:0,uploaded:false,dirtyBytes:0,lastUsed:0};pool.set(id,resource);
   }
   const {geometry}=resource;resource.refs++;
   const mesh=new THREE.Mesh(geometry,material);mesh.frustumCulled=false;
   mesh.onBeforeRender=()=>{if(!resource.uploaded||resource.dirtyBytes){geometryUploads++;geometryUploadBytes+=resource.uploaded?resource.dirtyBytes:cell.rows.byteLength;resource.uploaded=true;resource.dirtyBytes=0;}};scene.add(mesh);cells.push({resource,key:cell.key,rows:cell.rows,mesh,geometry,bounds:cell.bounds,hydro:!!cell.hydro,hydroRole:cell.hydroRole??2});
  }
 let uploaded=false,frame=0,evictedBytes=0;
 const bytes=cells.reduce((n,c)=>n+c.rows.byteLength,0),fits=bytes<=residentBytes;
 function trimHidden(){
  let used=0;
  const hidden=[];
  for(const cell of cells){
   if(cell.mesh.visible){cell.resource.lastUsed=frame;used+=cell.rows.byteLength;}
   else if(cell.resource.uploaded){hidden.push(cell);used+=cell.rows.byteLength;}
  }
  if(used<=residentBytes)return;
  hidden.sort((a,b)=>a.resource.lastUsed-b.resource.lastUsed);
  for(const cell of hidden){
   if(used<=residentBytes)break;
   // Three rebuilds disposed attributes on next use from the same CPU arrays.
   cell.geometry.dispose();cell.resource.uploaded=false;
   evictedBytes+=cell.rows.byteLength;used-=cell.rows.byteLength;
  }
 }
 return {scene,bytes,buffers:rawBuffers,
  get evictedBytes(){return evictedBytes;},get geometryUploads(){return geometryUploads;},get geometryUploadBytes(){return geometryUploadBytes;},
  get submittedSegments(){return submittedSegments;},get submittedCells(){return submittedCells;},
  // Let Three allocate and upload all attributes, including cells on the
  // far side. A zero instance count produces no fragments.
  upload(renderer,camera){
   if(!fits||uploaded&&(!bank||bank.current===scene))return;
   pool.current=scene;
   for(const cell of cells){bindSegments(cell);cell.mesh.visible=!cell.resource.uploaded||!!cell.resource.dirtyBytes;if(cell.mesh.visible)cell.geometry.instanceCount=0;}
   try{renderer.render(scene,camera);uploaded=true;}
   finally{for(const cell of cells)cell.geometry.instanceCount=cell.rows.length/9;lastPrepared=null;}
  },
  prepare(c,{padding=8,horizonPadding=1e-5,warm=false}={}){
   const layers=uniforms.vectorLayers?.value??4,owners=uniforms.ownerMeta?.value,water=uniforms.physicalMeta?.value;
   const selected=uniforms.enabledStrokeRoles?.value??0,roles=selected?uniforms.ownerRoles?.value:null;
   const outlines=uniforms.bordersEnabled?.value!==0||!!selected;
   const key=[c.viewportWidth,c.viewportHeight,padding,horizonPadding,warm,layers,outlines,owners,owners?.version,water,water?.version,roles,roles?.version,selected];
   // Both arena slots and immutable shared rows share instanceCount.
   const reusable=pool.current===scene&&lastPrepared&&key.every((v,i)=>Object.is(v,lastPrepared.key[i]));
   if(reusable&&lastPrepared.camera===c.camera)return;
   const cull=createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,padding,{horizonPadding});
   // Keep the proof anchored to the last full traversal. Small camera
   // movements accumulate against that pose until a cell can change.
   if(reusable&&lastPrepared.tracker?.stableAgainst(cull))return;
   const tracker=fits&&cull.shouldTrack(lastPrepared?.cull)?cull.track():null;
   pool.current=scene;
   const visible=tracker??cull;submittedSegments=submittedCells=0;
   for(const cell of cells){
    // The vertex shader clips against dot(eye, endpoint) = 1. The box
    // includes space below the globe, but no endpoint can use that space.
    cell.mesh.visible=(warm||(cell.hydro?layers>cell.hydroRole:outlines))&&visible(cell.bounds,0,1);
    if(!cell.mesh.visible)continue;
    const count=warm?cell.rows.length/9:drawableCount(cell,cell.hydro?water:owners,cell.hydro?null:roles,cell.hydro?0:selected);
    if(!count){cell.mesh.visible=false;continue;}
    bindSegments(cell);cell.geometry.instanceCount=count;
    submittedCells++;submittedSegments+=count;
   }
   if(!fits){frame++;trimHidden();}
   lastPrepared={camera:c.camera,key,tracker,cull};
  },
  dispose(){if(disposed)return;disposed=true;if(pool.current===scene)pool.current=null;clear();material.dispose();rawBuffers.clear();}
 };

}
