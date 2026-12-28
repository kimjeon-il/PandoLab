import {createPagedVectorGpu,createVectorTexture} from './three-analytic-paged-vector.js';
import {VECTOR_WORLD_VERTEX,VECTOR_WORLD_FRAGMENT} from './three-analytic-vector-shader.js';
import {requestVectorStrokeCells} from './analytic-vector-stroke-client.js';
import {createVectorStrokeGpuPlan} from './three-analytic-vector-strokes.js';
import {setLruEntry,touchLruEntry,trimLruEntries} from '../runtime/lru-cache.js';
// Fixed screen triangle, GPU ray-to-globe texture lookup. The texture stores
// display sample IDs only; exact geographic picking stays in the vector Worker.
export function packAtlasIndices(atlas,maxSize){
 const count=atlas.w*atlas.h,width=Math.min(maxSize,atlas.w),height=Math.ceil(count/width);
 if(width<1||height>maxSize||atlas.ti.length!==count||atlas.pi.length!==count)throw Error('GPU atlas index size exceeds texture limit');
 const bytes=new Uint8Array(width*height*4);
 for(let i=0;i<count;i++){const t=atlas.ti[i],p=atlas.pi[i],j=i*4;bytes[j]=t&255;bytes[j+1]=t>>8;bytes[j+2]=p&255;bytes[j+3]=p>>8;}
 return {bytes,width,height};
}
// Integer table addressing avoids normalized float-coordinate rounding
// and dynamic division in the repeated vector lookups. Rows are powers of
// two, so every original linear source pointer is represented exactly.
export function vectorTextureLayout(count,maxSize){
 if(!Number.isSafeInteger(count)||count<=0||!Number.isSafeInteger(maxSize)||maxSize<=0)throw Error('Vector table exceeds GPU capacity');
 const shift=Math.min(Math.ceil(Math.log2(count)),Math.floor(Math.log2(maxSize))),width=2**shift,height=Math.ceil(count/width);
 if(height>maxSize)throw Error('Vector table exceeds GPU capacity');
 return {width,height,mask:width-1,shift};
}
// A uniform root needs no additional program texture lookup. Encode its
// immutable sample slot as a negative constant in a tiny GPU-only root table;
// -1 remains missing coverage. Canonical source rows are never changed.
import {encodeVectorAddress} from './analytic-paged-role-authority.js';
export function packVectorRootConstants(atlas,maxSize){
 const rows=atlas.rows,paged=atlas.pagedRows,count=paged?.usedRows??rows?.length/4,roots=atlas.rootCount??Math.min(4050,count),{width,height,mask,shift}=vectorTextureLayout(roots,maxSize);
 if(!Number.isInteger(roots)||roots<=0||roots>count||height>maxSize)throw Error('Vector root table exceeds GPU texture capacity');
 const data=new Float32Array(width*height*4);data.fill(-1);data.set(paged?.roots??rows.subarray(0,roots*4));const scalar=paged?i=>paged.rowAt(Math.floor(i/4))[i%4]:i=>rows[i];let maxSlot=0;
 for(let i=0;i<roots*4;i++){const pointer=paged?paged.roots[i]:data[i];data[i]=encodeVectorAddress(pointer);if(Number.isInteger(pointer)&&pointer>=roots&&pointer<count&&scalar(pointer*4)===0){const slot=scalar(pointer*4+1);if(Number.isInteger(slot)&&slot>=0&&slot<16777214){data[i]=-2-slot;maxSlot=Math.max(maxSlot,slot);}}}
 const stride=2**Math.ceil(Math.log2(maxSlot+1)),maxClearance=Math.floor((16777214-maxSlot)/stride);
 if(roots===4050&&maxClearance>0){
  // For a root of constant sample ID, each additional ring of identical
  // neighboring roots certifies one further root width of seam clearance.
  const cols=90,rowsN=45,dist=new Uint8Array(roots),queue=new Int32Array(roots);
  for(let k=0;k<4;k++){
   let head=0,tail=0;dist.fill(255);
   for(let y=0;y<rowsN;y++)for(let x=0;x<cols;x++){
    const i=y*cols+x,id=data[i*4+k];let edge=id>=-1||y===0||y===rowsN-1;
    if(!edge)for(let dy=-1;dy<=1&&!edge;dy++)for(let dx=-1;dx<=1;dx++)if(data[((y+dy)*cols+(x+dx+cols)%cols)*4+k]!==id){edge=true;break;}
    if(edge){dist[i]=0;queue[tail++]=i;}
   }
   while(head<tail){const i=queue[head++],y=Math.floor(i/cols),x=i%cols,d=dist[i]+1;for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){if(y+dy<0||y+dy>=rowsN)continue;const j=(y+dy)*cols+(x+dx+cols)%cols;if(dist[j]===255){dist[j]=d;queue[tail++]=j;}}}
   for(let i=0;i<roots;i++)if(data[i*4+k]<-1)data[i*4+k]-=Math.min(maxClearance,dist[i])*stride;
  }
 }
 return{data,width,height,stride,mask,shift};
}
const linear=n=>n/255<=.04045?n/255/12.92:((n/255+.055)/1.055)**2.4;
export const WORLD_ATLAS_VERTEX=`varying vec2 uvAtlas;
void main(){uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const WORLD_ATLAS_FRAGMENT=`precision highp float;
uniform sampler2D atlasIds;
uniform sampler2D atlasPalette;
uniform sampler2D detailIds,detailLookup,ownerMeta,ownerRoles;
uniform vec2 detailSize,detailTileSize,ownerSize;
uniform float detailCols, detailResolution,detailEnabled, bordersEnabled,fastMotion;
uniform vec4 normalBorder,internalBorder;
uniform vec2 borderWidth;
uniform vec4 selectedBorder[7];
uniform float selectedWidth[7];
uniform vec2 viewportSize, rasterSize, screenCenter, geoSize, packedSize, paletteSize, dictCounts;
uniform vec3 eye, right, up, forward, background;
uniform float focal, dpr;
varying vec2 uvAtlas;
vec3 globeGeo(vec2 css){
 vec2 delta=vec2(css.x-screenCenter.x,screenCenter.y-css.y)/focal;
 vec3 ray=normalize(forward+right*delta.x+up*delta.y);
 float d=length(eye);vec3 radial=eye/d;float along=-dot(radial,ray),q=d*length(cross(radial,ray)),disc=1.0-q*q;
 if(along<=0.0||disc<0.0)return vec3(0.0,0.0,along<=0.0?-1.0:disc);
 float nearDist=(d-1.0)*(d+1.0)/(d*along+sqrt(disc));vec3 hit=eye+nearDist*ray;
 vec2 geo=vec2(fract(atan(hit.y,hit.x)/6.28318530718+0.5),clamp(atan(hit.z,length(hit.xy))/3.14159265359+0.5,0.0,0.99999994));
 return vec3(geo,disc);
}
vec4 geoKey(vec2 geo){
 if(detailEnabled>0.5){vec2 ll=geo*vec2(360.0,180.0);vec2 cell=min(vec2(22.0,44.0),floor(ll/vec2(16.0,4.0)));vec4 ix=floor(texture2D(detailLookup,(cell+0.5)/vec2(23.0,45.0))*255.0+0.5);if(ix.a>0.0){vec2 local=floor((ll-cell*vec2(16.0,4.0))*ix.b);vec2 pixel=ix.rg*64.0+local;return texture2D(detailIds,(pixel+0.5)/detailSize);}}
 vec2 ij=min(geoSize-1.0,floor(geo*geoSize));float i=ij.y*geoSize.x+ij.x;
 return texture2D(atlasIds,(vec2(mod(i,packedSize.x),floor(i/packedSize.x))+0.5)/packedSize);
}
vec2 centerCss,centerGeo,geoDx,geoDy;
bool fastGeo;
vec4 look(vec2 css){if(fastGeo){vec2 delta=(css-centerCss)*rasterSize/viewportSize,geo=centerGeo+geoDx*delta.x-geoDy*delta.y;geo=vec2(fract(geo.x),clamp(geo.y,0.0,0.99999994));return geoKey(geo);}vec3 g=globeGeo(css);return g.z<0.0?vec4(1.0):geoKey(g.xy);}
vec4 paletteAt(float i){return texture2D(atlasPalette,(vec2(mod(i,paletteSize.x),floor(i/paletteSize.x))+0.5)/paletteSize);}
vec3 paint(vec4 key,vec2 css){
 if(all(equal(key,vec4(1.0))))return background;
 vec4 code=floor(key*255.0+0.5);float t=code.r+256.0*code.g,p=code.b+256.0*code.a;
 vec4 country=paletteAt(t),stripe=paletteAt(dictCounts.x+t),physical=paletteAt(dictCounts.x*2.0+p),water=paletteAt(dictCounts.x*2.0+dictCounts.y+p);
 if(water.a>0.5)return water.rgb;
 vec3 color=country.a>0.5?country.rgb:physical.rgb;
 if(stripe.a>0.5&&country.a>0.5){float u=(css.x-(viewportSize.y-css.y))*0.70710678,d=abs(mod(mod(u,9.0)+9.0,9.0)-4.5),aa=0.5/dpr;color=mix(stripe.rgb,color,smoothstep(1.3-aa,1.3+aa,d));}
 return color;
}
vec4 ownerAt(vec4 key,sampler2D table){if(all(equal(key,vec4(1.0))))return vec4(0.0);vec4 code=floor(key*255.0+0.5);float t=code.r+256.0*code.g;return floor(texture2D(table,(vec2(mod(t,ownerSize.x),floor(t/ownerSize.x))+0.5)/ownerSize)*255.0+0.5);}
vec4 borderPair(vec4 a,vec4 b,float along,out float width){width=0.0;if(all(equal(a,vec4(1.0)))||all(equal(b,vec4(1.0))))return vec4(0.0);vec4 aa=ownerAt(a,ownerMeta),bb=ownerAt(b,ownerMeta);if(all(equal(aa.xy,bb.xy)))return vec4(0.0);vec4 ar=ownerAt(a,ownerRoles),br=ownerAt(b,ownerRoles);bool internal=all(equal(aa.zw,bb.zw))&&any(notEqual(aa.zw,vec2(0.0)));int role=int(max(max(ar.x,br.x),internal?0.0:max(ar.y,br.y)));if(role>0&&role<7&&selectedBorder[role].a>0.0){width=selectedWidth[role];return selectedBorder[role];}if(bordersEnabled<0.5)return vec4(0.0);if(internal){width=borderWidth.y;return mod(along,5.0)<3.0?internalBorder:vec4(0.0);}width=borderWidth.x;return normalBorder;}
vec4 strokeAt(vec2 css,vec2 axis,float along,float maxRadius){float width;vec4 ink=borderPair(look(css-axis*maxRadius),look(css+axis*maxRadius),along,width);if(ink.a<=0.0||width<=0.0)return vec4(0.0);float aa=0.5/dpr,outer=width*.5+aa,inner=max(0.0,width*.5-aa),unused;vec4 o=borderPair(look(css-axis*outer),look(css+axis*outer),along,unused);if(o.a<=0.0)return vec4(0.0);vec4 i=borderPair(look(css-axis*inner),look(css+axis*inner),along,unused);ink.a*=i.a>0.0?1.0:0.5;return ink;}
void main(){vec2 css=uvAtlas*viewportSize,stepSize=0.25*viewportSize/rasterSize;
 fastGeo=false;
 if(fastMotion>0.5){vec3 g=globeGeo(css);centerCss=css;centerGeo=g.xy;geoDx=dFdx(g.xy);geoDy=dFdy(g.xy);geoDx.x=fract(geoDx.x+0.5)-0.5;geoDy.x=fract(geoDy.x+0.5)-0.5;fastGeo=g.z>0.06&&abs(g.y-0.5)<0.42&&max(length(geoDx),length(geoDy))<0.004;
 if(g.z< -0.06){gl_FragColor=vec4(background,1.0);
 #include <colorspace_fragment>
 return;}}

 vec2 a=css+vec2(-stepSize.x,-stepSize.y),b=css+vec2(stepSize.x,-stepSize.y),c=css+vec2(-stepSize.x,stepSize.y),d=css+stepSize;
 vec4 ka=look(a),kb=look(b),kc=look(c),kd=look(d);
 vec3 color=all(equal(ka,kb))&&all(equal(ka,kc))&&all(equal(ka,kd))?paint(ka,css):(paint(ka,a)+paint(kb,b)+paint(kc,c)+paint(kd,d))*0.25;
 float r=max(borderWidth.x,borderWidth.y);for(int j=1;j<7;j++)r=max(r,selectedWidth[j]);r=r*.5+0.5/dpr;
 vec4 bx=strokeAt(css,vec2(1.0,0.0),css.y,r),by=strokeAt(css,vec2(0.0,1.0),css.x,r);vec4 ink=bx.a>=by.a?bx:by;color=mix(color,ink.rgb,ink.a);
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}`;
export function createThreeAnalyticWorldAtlasSurface(THREE,{scene,renderer,maxTextureSize,residency,renderOrder=-1,detailCacheBytes=32*1024*1024,vectorCacheBytes=detailCacheBytes,strokeResidentBytes=Infinity,requestStrokeCells=requestVectorStrokeCells,enableDirectStrokes=true}){
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]),3));
 const uniforms={enabledStrokeRoles:{value:0},vectorSelectedColor:{value:new THREE.Vector3()},vectorStrokeMask:{value:null},vectorStrokesReady:{value:0},vectorRowMask:{value:0},vectorRowShift:{value:0},rootRowMask:{value:0},rootRowShift:{value:0},maxVectorSteps:{value:24},vectorLayers:{value:4},aaSamples:{value:4},borderAxes:{value:2},vectorTable:{value:null},vectorPages:{value:null},vectorLayerRows:{value:0},rootTable:{value:null},rootSize:{value:new THREE.Vector2()},rootSlotStride:{value:1},certifiedSlots:{value:null},certificateSize:{value:new THREE.Vector2()},certificateScale:{value:0},vectorSize:{value:new THREE.Vector2()},centerRoot:{value:new THREE.Vector2()},centerFraction:{value:new THREE.Vector2()},localEye:{value:new THREE.Vector3()},localRight:{value:new THREE.Vector3()},localUp:{value:new THREE.Vector3()},localForward:{value:new THREE.Vector3()},nearView:{value:0},centerLat:{value:0},eyeC:{value:0},atlasIds:{value:null},atlasPalette:{value:null},detailIds:{value:null},detailLookup:{value:null},ownerMeta:{value:null},ownerRoles:{value:null},physicalMeta:{value:null},physicalSize:{value:new THREE.Vector2()},hydroBorder:{value:new THREE.Vector4()},hydroWidth:{value:0},detailSize:{value:new THREE.Vector2()},detailTileSize:{value:new THREE.Vector2()},ownerSize:{value:new THREE.Vector2()},detailCols:{value:1},detailResolution:{value:1},detailEnabled:{value:0},bordersEnabled:{value:0},fastMotion:{value:0},normalBorder:{value:new THREE.Vector4()},internalBorder:{value:new THREE.Vector4()},borderWidth:{value:new THREE.Vector2()},selectedBorder:{value:Array.from({length:7},()=>new THREE.Vector4())},selectedWidth:{value:Array(7).fill(0)},viewportSize:{value:new THREE.Vector2()},rasterSize:{value:new THREE.Vector2()},screenCenter:{value:new THREE.Vector2()},geoSize:{value:new THREE.Vector2()},packedSize:{value:new THREE.Vector2()},paletteSize:{value:new THREE.Vector2()},dictCounts:{value:new THREE.Vector2()},eye:{value:new THREE.Vector3()},right:{value:new THREE.Vector3()},up:{value:new THREE.Vector3()},forward:{value:new THREE.Vector3()},background:{value:new THREE.Vector3()},focal:{value:1},dpr:{value:1}};
 const material=new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,transparent:false,toneMapped:false,vertexShader:WORLD_ATLAS_VERTEX,fragmentShader:WORLD_ATLAS_FRAGMENT});
 const vectorMaterial=new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,transparent:false,toneMapped:false,vertexShader:VECTOR_WORLD_VERTEX,fragmentShader:VECTOR_WORLD_FRAGMENT});
 const warmScene=THREE.Scene?new THREE.Scene():null;
 if(warmScene){const warmMesh=new THREE.Mesh(geometry,vectorMaterial);warmMesh.frustumCulled=false;warmScene.add(warmMesh);}
 const mesh=new THREE.Mesh(geometry,material);mesh.renderOrder=renderOrder;mesh.frustumCulled=false;mesh.visible=false;scene.add(mesh);
 let preflight=null,strokePreflightStarted=0,strokePreflightReady=0,strokePreflightAdopted=0,lastStrokeBuildMs=null,lastStrokePreflightMs=null;
 const strokeResources=new WeakMap();
 let source=null,ids=null,vectorTexture=null,vectorSource=null,vectorUploads=0,vectorHits=0,uploads=0,paletteUploads=0,detailUploads=0,detailHits=0,detailSource=null,detailVisible=false,physicalMetaBuilds=0,ownerUploads=0,physicalUploads=0,rasterPaint={},strokeMask=null,strokeBuilds=0,strokeReady=0,strokeFailures=0,strokeDraws=0,lastStrokePlan=null;let physicalRowsCache=new WeakMap();const key={},strokeMaskKey={},detailCache=new Map(),vectorCache=new Map();
 const texture=(data,w,h,colorSpace)=>{const t=new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.UnsignedByteType);t.flipY=false;t.generateMipmaps=false;t.minFilter=t.magFilter=THREE.NearestFilter;t.colorSpace=colorSpace;t.needsUpdate=true;return t;};
 function updatePaintTexture(prior,data,w,h,colorSpace){
  if(prior?.image.width===w&&prior.image.height===h){prior.image.data.set(data);prior.needsUpdate=true;return prior;}
  prior?.dispose();return texture(data.slice(),w,h,colorSpace);
 }
 function paintTextures(p){return [p.colors,p.metaTex,p.rolesTex,p.physicalTex].filter(Boolean);}
 function paintBytes(p){return paintTextures(p).reduce((n,t)=>n+t.image.data.byteLength,0);}
 function disposePaint(p){for(const t of paintTextures(p))t.dispose();}
 function charge(){if(ids)residency?.set(key,{protected:mesh.material===material,extraBytes:2*(ids.image.data.byteLength+paintBytes(rasterPaint))});else residency?.remove(key);}
 function discardDetail(d,row){detailCache.delete(d);residency?.remove(row.key);row.tex.dispose();row.lookup.dispose();if(detailSource===d){detailSource=null;uniforms.detailIds.value=uniforms.detailLookup.value=null;}}
 function markDetail(d,row,active){residency?.set(row.key,{protected:active,buffers:row.buffers,extraBytes:row.bytes,lastUsed:performance.now(),evictionPriority:2,evict:()=>{if(detailSource!==d||!detailVisible)discardDetail(d,row)}});}
 function bindDetail(detail){if(detail===detailSource){if(detail&&!detailVisible){detailVisible=true;const row=touchLruEntry(detailCache,detail);if(row)markDetail(detail,row,true);}return;}const prior=detailSource;detailSource=detail??null;detailVisible=!!detail;if(prior){const r=detailCache.get(prior);if(r)markDetail(prior,r,false);}
  if(!detail){uniforms.detailIds.value=null;uniforms.detailLookup.value=null;return;}
  let row=touchLruEntry(detailCache,detail);if(row)detailHits++;else{row={key:{},tex:texture(detail.bytes,detail.width,detail.height,THREE.NoColorSpace),lookup:texture(detail.lookup,23,45,THREE.NoColorSpace),buffers:new Set([detail.bytes.buffer,detail.lookup.buffer]),bytes:detail.bytes.byteLength+detail.lookup.byteLength};setLruEntry(detailCache,detail,row);detailUploads++;}
  markDetail(detail,row,true);uniforms.detailIds.value=row.tex;uniforms.detailLookup.value=row.lookup;uniforms.detailSize.value.set(detail.width,detail.height);uniforms.detailResolution.value=detail.resolution;
  trimLruEntries(detailCache,new Set([detail]),Math.max(detailCacheBytes,row.bytes),v=>v.bytes,discardDetail);
 }
 const vectorKey=a=>a.pagedRows??a.rows,pagedKey={},pagedCpuKey={};let pagedGpu=null,pagedCpuPages=[];
 const localVectorBudget=()=>Math.max(0,vectorCacheBytes-(pagedGpu?.stats().gpuBytes??0));
 function markPaged(active){if(!pagedGpu)return;const st=pagedGpu.stats();pagedCpuPages=st.cpuPages;residency?.set(pagedCpuKey,{protected:true,buffers:new Set(pagedCpuPages.filter(Boolean).map(p=>p.buffer)),extraBytes:0,lastUsed:performance.now()});residency?.set(pagedKey,{protected:active,buffers:new Set(st.cpuRoot?[st.cpuRoot.buffer]:[]),extraBytes:st.gpuBytes,lastUsed:performance.now(),evictionPriority:2,evict:()=>{if(!active){pagedGpu?.dispose();pagedGpu=null;pagedCpuPages=[];residency.remove(pagedCpuKey);}}});}
 const strokePlans=row=>row.strokePlan?[row.strokePlan]:[];
 const strokeBytes=row=>strokePlans(row).reduce((n,plan)=>n+plan.bytes,0);
 const strokeBuffers=row=>strokePlans(row).flatMap(plan=>[...plan.buffers]);
 function discardVector(rows,row){if(row.strokePlan===lastStrokePlan)invalidateStrokeMask();vectorCache.delete(rows);residency?.remove(row.key);row.texture?.dispose();row.rootTexture?.dispose();row.certificateTexture?.dispose();for(const plan of strokePlans(row))plan.dispose();disposePaint(row.paint);if(vectorSource===rows){vectorSource=vectorTexture=null;uniforms.vectorPages.value=uniforms.vectorTable.value=uniforms.rootTable.value=uniforms.certifiedSlots.value=null;uniforms.certificateScale.value=0;}}
 function markVector(rows,row,active){residency?.set(row.key,{protected:active,buffers:new Set([...(rows.buffer?[rows.buffer]:[]),...([row.rootTexture,row.certificateTexture,...paintTextures(row.paint)].filter(Boolean).map(t=>t.image.data.buffer)),...strokeBuffers(row)]),extraBytes:row.bytes,lastUsed:performance.now(),evictionPriority:2,evict:()=>{if(vectorSource!==rows)discardVector(rows,row);}});}
 function dropPreflight(){
  const p=preflight;if(!p)return;preflight=null;p.signal?.removeEventListener('abort',p.abort);residency?.remove(p.charge);p.job.cancel();
 }
 async function preflightVectorStrokes(g,c,{signal}={}){
  const a=g.atlas,identity=vectorKey(a);
  if(!enableDirectStrokes||!identity||a.rootCount!==4050||vectorCache.get(identity)?.strokePlan||identity.strokes)return;
  signal?.throwIfAborted();
  if(preflight?.identity===identity)return preflight.done;
  dropPreflight();
  const old=vectorSource?.strokes;
  const previous=old&&vectorSource?.arenaId?{pages:vectorSource,source:old}:undefined;
  const start=performance.now(),job=requestStrokeCells(a,{cellRoots:4,previous});
  const p={identity,job,signal,charge:{},abort:()=>{if(preflight===p)dropPreflight();}};
  preflight=p;strokeBuilds++;strokePreflightStarted++;
  signal?.addEventListener('abort',p.abort,{once:true});
  residency?.set(p.charge,{protected:true,extraBytes:job.transferBytes});
  p.done=job.promise.then(result=>{
   signal?.throwIfAborted();if(preflight!==p)throw new DOMException('Stale stroke source','AbortError');
   identity.strokes=result;strokePreflightReady++;lastStrokePreflightMs=lastStrokeBuildMs=performance.now()-start;
  }).catch(error=>{if(error.name!=='AbortError')strokeFailures++;throw error;}).finally(()=>{if(preflight===p)dropPreflight();});
  return p.done;
 }
 function prepareStrokePlan(a,entry){
   if(entry.strokePlan||!enableDirectStrokes||a.rootCount!==4050)return;
   const source=vectorKey(a).strokes;if(!source)throw Error('Exact world strokes are not ready');
   entry.strokePlan=createVectorStrokeGpuPlan(THREE,source,uniforms,strokeResources,strokeResidentBytes,a.pagedRows?.arenaId);strokeReady++;strokePreflightAdopted++;
   entry.bytes=entry.structuralBytes+paintBytes(entry.paint)+strokeBytes(entry);
   markVector(vectorKey(a),entry,vectorSource===vectorKey(a));trimLruEntries(vectorCache,new Set([vectorSource]),Math.max(localVectorBudget(),entry.bytes),v=>v.bytes,discardVector);
 }
 function bindVectorResources(a){
  if(vectorSource!==vectorKey(a)){
   if(vectorSource){const old=vectorCache.get(vectorSource);if(old){markVector(vectorSource,old,false);}}
   const identity=vectorKey(a);if(preflight&&preflight.identity!==identity)dropPreflight();let entry=touchLruEntry(vectorCache,identity),binding=null;
   if(a.pagedRows||a.rows.length/4>maxTextureSize*2**Math.floor(Math.log2(maxTextureSize))){
    pagedGpu??=createPagedVectorGpu(THREE,{renderer,maxTextureSize,packRoots:packVectorRootConstants});
    // A contiguous signed index can exceed one 2D texture. Expose the
    // same immutable buffer to the array uploader without a second copy.
    const n=a.rows?.length/4;
    binding=pagedGpu.present(a.pagedRows?a:{...a,pagedRows:{arenaId:a.rows,capacityRows:n,usedRows:n,
     pageRows:n,pages:[a.rows],roots:a.rows.subarray(0,a.rootCount*4),rowAt:i=>a.rows.subarray(i*4,i*4+4)}});
    markPaged(true);
   }
   else if(pagedGpu)markPaged(false);
   if(entry)vectorHits++;
   else if(binding){const cert=a.certificate;let certificateTexture=null;if(cert&&cert.width<=maxTextureSize&&cert.height<=maxTextureSize){certificateTexture=new THREE.DataTexture(cert.slots,cert.width,cert.height,THREE.RGBAFormat,THREE.FloatType);certificateTexture.flipY=false;certificateTexture.generateMipmaps=false;certificateTexture.minFilter=certificateTexture.magFilter=THREE.NearestFilter;certificateTexture.colorSpace=THREE.NoColorSpace;certificateTexture.needsUpdate=true;}const structuralBytes=certificateTexture?cert.slots.byteLength:0;entry={key:{},bytes:structuralBytes,structuralBytes,certificateTexture,certificateScale:certificateTexture?cert.scale:0,paint:{}};setLruEntry(vectorCache,identity,entry);vectorUploads++;}
   else{
    const count=a.rows.length/4,{width:w,height:h,mask,shift}=vectorTextureLayout(count,maxTextureSize);
    if(!Number.isInteger(count)||w<1||h>maxTextureSize||!THREE.FloatType)throw Error('Vector table exceeds GPU texture capacity');
    const root=packVectorRootConstants(a,maxTextureSize),rootTexture=new THREE.DataTexture(root.data,root.width,root.height,THREE.RGBAFormat,THREE.FloatType);
    const texture=createVectorTexture(THREE,renderer,a.rows,w,h);
    rootTexture.flipY=false;rootTexture.generateMipmaps=false;rootTexture.minFilter=rootTexture.magFilter=THREE.NearestFilter;rootTexture.colorSpace=THREE.NoColorSpace;rootTexture.needsUpdate=true;
    const cert=a.certificate;let certificateTexture=null;
    if(cert&&cert.width<=maxTextureSize&&cert.height<=maxTextureSize){certificateTexture=new THREE.DataTexture(cert.slots,cert.width,cert.height,THREE.RGBAFormat,THREE.FloatType);certificateTexture.flipY=false;certificateTexture.generateMipmaps=false;certificateTexture.minFilter=certificateTexture.magFilter=THREE.NearestFilter;certificateTexture.colorSpace=THREE.NoColorSpace;certificateTexture.needsUpdate=true;}
    const structuralBytes=w*h*16+root.data.byteLength+(certificateTexture?cert.slots.byteLength:0);
    entry={key:{},texture,rootTexture,rootStride:root.stride,rootMask:root.mask,rootShift:root.shift,mask,shift,certificateTexture,certificateScale:certificateTexture?cert.scale:0,w,h,bytes:structuralBytes,structuralBytes,paint:{}};setLruEntry(vectorCache,identity,entry);vectorUploads++;
   }
   // Share resident attributes before the previous frame is evicted.
   const table=binding??entry;vectorTexture=table.texture;vectorSource=identity;uniforms.vectorLayerRows.value=vectorTexture.isDataArrayTexture?table.h:0;uniforms.vectorPages.value=vectorTexture.isDataArrayTexture?vectorTexture:null;uniforms.vectorTable.value=vectorTexture.isDataArrayTexture?null:vectorTexture;uniforms.vectorSize.value.set(table.w,table.h);uniforms.rootTable.value=table.rootTexture;uniforms.rootSize.value.set(table.rootTexture.image.width,table.rootTexture.image.height);uniforms.rootSlotStride.value=table.rootStride;uniforms.vectorRowMask.value=table.mask;uniforms.vectorRowShift.value=table.shift;uniforms.rootRowMask.value=table.rootMask;uniforms.rootRowShift.value=table.rootShift;uniforms.certifiedSlots.value=entry.certificateTexture;uniforms.certificateScale.value=entry.certificateScale;if(entry.certificateTexture)uniforms.certificateSize.value.set(entry.certificateTexture.image.width,entry.certificateTexture.image.height);prepareStrokePlan(a,entry);markVector(vectorKey(a),entry,true);
  }
 }
 function uploadInitialWorld(a,camera){
  if(vectorSource||(!a.pagedRows&&!a.rows))return;
  bindVectorResources(a);
  vectorCache.get(vectorSource).strokePlan?.upload(renderer,camera);
 }
 function bindVector(a,c){
  bindVectorResources(a);
  const f=c.camera.frame,[lon,lat]=c.camera.view.center,rad=Math.PI/180,L=lon*rad,P=lat*rad,cs=Math.cos(P),sn=Math.sin(P),cl=Math.cos(L),sl=Math.sin(L);
  const basis=[[cs*cl,cs*sl,sn],[-sl,cl,0],[-sn*cl,-sn*sl,cs]];
  const local=v=>basis.map(a=>a.reduce((sum,x,i)=>sum+x*v[i],0));
  for(const [name,value] of [['localEye',f.eye],['localRight',f.right],['localUp',f.up],['localForward',f.forward]])uniforms[name].value.set(...local(value));
  const x=(lon+180)/4,y=(lat+90)/4,rx=Math.floor(x),ry=Math.min(44,Math.floor(y)),distance=Math.hypot(...f.eye);
  uniforms.centerRoot.value.set(rx,ry);uniforms.centerFraction.value.set(x-rx,y-ry);uniforms.centerLat.value=P;
  uniforms.eyeC.value=(distance-1)*(distance+1);uniforms.nearView.value=f.distance<.08&&Math.abs(lat)<86?1:0;
  mesh.material=vectorMaterial;
 }
 function present(g,c){uniforms.vectorStrokesReady.value=0;const a=g.atlas,vector=a.rows instanceof Float32Array||!!a.pagedRows;
  if(vector){
   bindVector(a,c);
  }else{
  if(vectorSource){const old=vectorCache.get(vectorSource),rows=vectorSource;vectorSource=vectorTexture=null;uniforms.vectorTable.value=uniforms.rootTable.value=uniforms.certifiedSlots.value=null;uniforms.certificateScale.value=0;if(old)markVector(rows,old,false);if(pagedGpu)markPaged(false);}
  mesh.material=material;
  if(!source||a.ti!==source.ti||a.pi!==source.pi){const packed=packAtlasIndices(a,maxTextureSize);ids?.dispose();ids=texture(packed.bytes,packed.width,packed.height,THREE.NoColorSpace);uniforms.atlasIds.value=ids;uniforms.geoSize.value.set(a.w,a.h);uniforms.packedSize.value.set(packed.width,packed.height);uniforms.dictCounts.value.set(a.territory.length,a.physical.length);uploads++;disposePaint(rasterPaint);rasterPaint={};}source=a; }uniforms.dictCounts.value.set(a.territory.length,a.physical.length);
  const entry=vector?vectorCache.get(vectorKey(a)):null,p=entry?.paint??rasterPaint;let paintChanged=false;
  const palette=g.palette;if(!(palette instanceof Uint8Array)||palette.length!==(a.territory.length+a.physical.length)*8)throw Error('GPU atlas palette size mismatch');
  if(p.lastColors!==palette&&(!p.lastColors||p.lastColors.length!==palette.length||palette.some((v,i)=>v!==p.lastColors[i]))){const count=palette.length/4,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w);if(h>maxTextureSize)throw Error('GPU atlas palette texture limit');const bytes=new Uint8Array(w*h*4);bytes.set(palette);p.colors=updatePaintTexture(p.colors,bytes,w,h,THREE.SRGBColorSpace);uniforms.atlasPalette.value=p.colors;uniforms.paletteSize.value.set(w,h);p.lastColors=palette;paletteUploads++;paintChanged=true;}else if(p.lastColors!==palette)p.lastColors=palette;
  uniforms.atlasPalette.value=p.colors;uniforms.paletteSize.value.set(p.colors.image.width,p.colors.image.height);
  const detail=vector?null:g.detail??null;bindDetail(detail);uniforms.detailEnabled.value=detail?1:0;
 const meta=g.ownerMeta;
 if(meta&&meta!==p.lastMetaInput){
  const equal=(a,b)=>a===b||!!b&&a.length===b.length&&!a.some((x,i)=>x!==b[i]);
  const ownerChanged=!equal(meta.meta,p.lastMeta?.meta),rolesChanged=!equal(meta.roles,p.lastMeta?.roles);
  if(ownerChanged||rolesChanged){
   const count=meta.meta.length/4,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w);
   if(ownerChanged){const buf=new Uint8Array(w*h*4);buf.set(meta.meta);p.metaTex=updatePaintTexture(p.metaTex,buf,w,h,THREE.NoColorSpace);}
   if(rolesChanged){const rb=new Uint8Array(w*h*4);rb.set(meta.roles);p.rolesTex=updatePaintTexture(p.rolesTex,rb,w,h,THREE.NoColorSpace);p.activeSelectedMask=0;for(let i=0;i<meta.roles.length;i+=4){const a=meta.roles[i],b=meta.roles[i+1];if(a>0&&a<7)p.activeSelectedMask|=1<<a;if(b>0&&b<7)p.activeSelectedMask|=1<<b;}}
   // Keep immutable semantic inputs distinct from mutable texture bytes.
   // Stroke filtering compares the previous admitted arrays by identity.
   p.lastMeta={meta:ownerChanged?meta.meta:p.lastMeta.meta,roles:rolesChanged?meta.roles:p.lastMeta.roles};
   ownerUploads++;paintChanged=true;
  }
  p.lastMetaInput=meta;
 }
 if(p.metaTex){uniforms.ownerMeta.value=p.metaTex;uniforms.ownerRoles.value=p.rolesTex;uniforms.ownerSize.value.set(p.metaTex.image.width,p.metaTex.image.height);}
 const style=c.style;
 // Physical sources remain resident and unmodified. At ordinary world
 // zoom no builtin lake is visible; do not query its vector program on
 // every fragment. Re-enable immediately when the original visibility
 // policy changes, with no geometry re-upload or new fetch.
 // Distinct physical sample slots can contain the same visible lake. Map
 // their top visible water ID, not raw slot/colour, to avoid internal seams.
 if(vector&&(a.physical!==p.lastPhysicalAtlas||style.water!==p.lastPhysicalWater||style.lakes!==p.lastPhysicalLakes)){
  const count=a.physical.length,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w);
  // Only effective visible water identities affect this buffer. Country
  // colours, water colours and inactive lakes must not invalidate it.
  const active=new Set();
  let layers=style.water instanceof Map?2:4;
  for(const [id,q]of style.water??[])if(q?.visible&&(!q.builtin||style.lakes!==false)){
   active.add(id);
   layers=Math.max(layers,q.builtin?4:3);
  }
  p.vectorLayers=layers;
  const cached=physicalRowsCache.get(a.physical);
  let buf=cached&&cached.active.size===active.size&&[...active].every(id=>cached.active.has(id))?cached.buf:null;
  if(!buf){physicalMetaBuilds++;buf=new Uint8Array(w*h*4);const visibleIds=new Map();
  if(h>maxTextureSize)throw Error('Physical boundary palette exceeds GPU capacity');
  for(let i=0;i<count;i++){
   const sample=a.physical[i],waters=sample.waters??[];let id;for(let j=waters.length-1;j>=0;j--)if(active.has(waters[j])){id=waters[j];break;}
   if(id!==undefined){if(!visibleIds.has(id))visibleIds.set(id,visibleIds.size+1);const v=visibleIds.get(id);if(v>65535)throw Error('Physical boundary identity overflow');buf[i*4]=v&255;buf[i*4+1]=v>>8;}
  }
  physicalRowsCache.set(a.physical,{active,buf});}
  if(p.lastPhysical!==buf&&(!p.lastPhysical||p.lastPhysical.length!==buf.length||buf.some((x,i)=>x!==p.lastPhysical[i]))){
   p.physicalTex=updatePaintTexture(p.physicalTex,buf,w,h,THREE.NoColorSpace);
   physicalUploads++;paintChanged=true;
  }
  p.lastPhysical=buf;
  p.lastPhysicalAtlas=a.physical;p.lastPhysicalWater=style.water;p.lastPhysicalLakes=style.lakes;
 }
 if(vector){
  uniforms.vectorLayers.value=p.vectorLayers;
  uniforms.physicalMeta.value=p.physicalTex;
  uniforms.physicalSize.value.set(p.physicalTex.image.width,p.physicalTex.image.height);
 }
 if(entry&&paintChanged){entry.bytes=entry.structuralBytes+paintBytes(p)+strokeBytes(entry);markVector(vectorKey(a),entry,true);trimLruEntries(vectorCache,new Set([vectorKey(a)]),Math.max(localVectorBudget(),entry.bytes),v=>v.bytes,discardVector);}
 const normal=style.strokeStyles?.country,internal=style.strokeStyles?.['country-internal'];const set=(v,s)=>v.set(...(s?.rgba??[0,0,0,255]).slice(0,3).map(linear),s?.alpha??0);set(uniforms.normalBorder.value,normal);set(uniforms.internalBorder.value,internal);const hydro=style.strokeStyles?.['hydro-boundary'];set(uniforms.hydroBorder.value,hydro);uniforms.hydroWidth.value=hydro?.width??0;uniforms.bordersEnabled.value=style.borders?1:0;uniforms.borderWidth.value.set(normal?.width??0,internal?.width??0);for(let i=0;i<7;i++){set(uniforms.selectedBorder.value[i],style.strokeRoleStyles?.[i]);uniforms.selectedWidth.value[i]=style.strokeRoleStyles?.[i]?.width??0;}
 // Normal and internal outline colors are identical in the existing
 // map theme. Pack their max coverage together and reserve a separate
 // channel for the active selection tint.
 if(entry){
  const rgb=s=>(s?.rgba??[0,0,0,255]).slice(0,3);
  let enabled=0,tint=null;
  for(let i=1;i<7;i++){const role=style.strokeRoleStyles?.[i];if(!(role?.alpha>0)||!(p.activeSelectedMask&(1<<i)))continue;enabled|=1<<i;if(!tint)tint=rgb(role);}
  uniforms.enabledStrokeRoles.value=enabled;
  uniforms.vectorSelectedColor.value.set(...(tint??[0,0,0]).map(linear));
 }
 const f=c.camera.frame;uniforms.viewportSize.value.set(c.viewportWidth,c.viewportHeight);uniforms.rasterSize.value.set(c.width,c.height);uniforms.screenCenter.value.set(...f.center);for(const k of ['eye','right','up','forward'])uniforms[k].value.set(...f[k]);uniforms.focal.value=f.focal;uniforms.dpr.value=Math.min(c.width/c.viewportWidth,c.height/c.viewportHeight);uniforms.fastMotion.value=c.moving||c.fastPaint?1:0;uniforms.background.value.set(...c.style.backgroundRGBA.slice(0,3).map(linear));if(!vector||ids)charge();mesh.visible=true;
 }
 function directStrokeIdentity(){
  const entry=vectorCache.get(vectorSource);
  return entry?.strokePlan??null;
 }
 let maskInputs=null,strokeMaskHits=0;
 function invalidateStrokeMask(){
  lastStrokePlan=null;maskInputs=null;uniforms.vectorStrokesReady.value=0;
 }
 function renderStrokes(renderer,c,camera){
  const plan=directStrokeIdentity();
  if(!plan){invalidateStrokeMask();return false;}
  // Only coverage enters the mask. RGB, labels and fill antialiasing
  // belong to the later composite. Versions track in-place texture writes.
  const u=uniforms,f=c.camera.frame;
  const inputs=[c.contextRevision,c.width,c.height,c.viewportWidth,c.viewportHeight,u.dpr.value,
   ...f.center,...f.eye,...f.right,...f.up,...f.forward,f.focal,
   u.ownerMeta.value,u.ownerMeta.value?.version,u.ownerRoles.value,u.ownerRoles.value?.version,
   u.physicalMeta.value,u.physicalMeta.value?.version,
   u.vectorLayers.value,u.bordersEnabled.value,u.enabledStrokeRoles.value,
   u.borderWidth.value.x,u.borderWidth.value.y,u.hydroWidth.value,
   u.normalBorder.value.w,u.internalBorder.value.w,u.hydroBorder.value.w];
  for(let i=1;i<7;i++)if(u.enabledStrokeRoles.value&(1<<i))
   inputs.push(u.selectedWidth.value[i],u.selectedBorder.value[i].w);
  if(lastStrokePlan===plan&&inputs.length===maskInputs.length&&inputs.every((v,i)=>v===maskInputs[i])){
   u.vectorStrokeMask.value=strokeMask.texture;u.vectorStrokesReady.value=1;
   strokeMaskHits++;return true;
  }
  invalidateStrokeMask();
  if(!strokeMask||strokeMask.width!==c.width||strokeMask.height!==c.height){
   strokeMask?.dispose();strokeMask=new THREE.WebGLRenderTarget(c.width,c.height,{depthBuffer:false,stencilBuffer:false,type:THREE.UnsignedByteType,minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter});
   strokeMask.texture.colorSpace=THREE.NoColorSpace;residency?.set(strokeMaskKey,{protected:true,extraBytes:c.width*c.height*4});
  }
  const priorColor=renderer.getClearColor(new THREE.Color()),priorAlpha=renderer.getClearAlpha(),priorTarget=renderer.getRenderTarget();
  try{
   renderer.setRenderTarget(strokeMask);plan.upload(renderer,camera);plan.prepare(c);renderer.setClearColor(0,0);
   if(!renderer.autoClear||!renderer.autoClearColor)renderer.clear(true,false,false);
   renderer.render(plan.scene,camera);
  }finally{renderer.setClearColor(priorColor,priorAlpha);renderer.setRenderTarget(priorTarget);}
  uniforms.vectorStrokeMask.value=strokeMask.texture;uniforms.vectorStrokesReady.value=1;lastStrokePlan=plan;maskInputs=inputs;strokeDraws++;return true;
 }
 function reset(){invalidateStrokeMask();geometry.dispose();dropPreflight();pagedGpu?.dispose();pagedGpu=null;pagedCpuPages=[];residency?.remove(pagedKey);residency?.remove(pagedCpuKey);strokeMask?.dispose();strokeMask=null;uniforms.vectorStrokeMask.value=null;uniforms.vectorStrokesReady.value=0;residency?.remove(strokeMaskKey);detailSource=null;detailVisible=false;for(const [d,row]of detailCache)discardDetail(d,row);uniforms.detailIds.value=uniforms.detailLookup.value=null;for(const [rows,row]of vectorCache)discardVector(rows,row);ids?.dispose();disposePaint(rasterPaint);rasterPaint={};ids=vectorTexture=vectorSource=source=null;uniforms.atlasPalette.value=uniforms.ownerMeta.value=uniforms.ownerRoles.value=uniforms.physicalMeta.value=null;physicalRowsCache=new WeakMap();uniforms.vectorTable.value=uniforms.rootTable.value=uniforms.certifiedSlots.value=null;uniforms.certificateScale.value=0;mesh.visible=false;charge();}
 return Object.freeze({mesh,present,preflightVectorStrokes,uploadInitialWorld,warmScene,directStrokeIdentity,renderStrokes,invalidateStrokeMask,hide:()=>{mesh.visible=false;detailVisible=false;if(detailSource){const row=detailCache.get(detailSource);if(row)markDetail(detailSource,row,false);}},reset,stats:()=>({pagedVector:pagedGpu?(()=>{const {cpuPages,cpuRoot,...rest}=pagedGpu.stats();return {...rest,cpuBytes:cpuPages.reduce((n,p)=>n+p.byteLength,0)};})():undefined,strokeBuilds,strokeReady,strokeFailures,strokeDraws,strokeMaskHits,strokePreflightStarted,strokePreflightReady,strokePreflightAdopted,lastStrokeBuildMs,lastStrokePreflightMs,strokeCells:lastStrokePlan?.submittedCells??0,strokeSegments:lastStrokePlan?.submittedSegments??0,strokeEvictedBytes:lastStrokePlan?.evictedBytes??0,strokeBufferUploads:[...vectorCache.values()].flatMap(strokePlans).reduce((n,p)=>n+p.geometryUploads,0),strokeBufferUploadBytes:[...vectorCache.values()].flatMap(strokePlans).reduce((n,p)=>n+p.geometryUploadBytes,0),strokeUsed:uniforms.vectorStrokesReady.value>0.5,physicalMetaBuilds,ownerUploads,physicalUploads,vectorUploads,vectorHits,vectorCacheEntries:vectorCache.size,vectorCacheBytes:[...vectorCache.values()].reduce((n,r)=>n+r.bytes,0),indexUploads:uploads,paletteUploads,detailUploads,detailHits,detailCacheEntries:detailCache.size,detailCacheBytes:[...detailCache.values()].reduce((n,r)=>n+r.bytes,0),detailResolution:detailSource?.resolution??0,bordersEnabled:!!uniforms.bordersEnabled.value}),dispose(){reset();scene.remove(mesh);material.dispose();vectorMaterial.dispose()}});
}
