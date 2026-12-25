import test from 'node:test';import assert from 'node:assert/strict';import {packAtlasIndices,packVectorRootConstants,vectorTextureLayout,vectorStrokePrecision,selectVectorStrokePlan,createThreeAnalyticWorldAtlasSurface} from '../../../src/rendering/three-analytic-world-atlas-surface.js';import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
test('large geographic atlas packs into a WebGL2-minimum texture without changing source IDs',()=>{const a={w:4,h:2,ti:Uint16Array.from([1,2,3,256,257,258,259,65534]),pi:Uint16Array.from([44,45,46,47,48,49,50,51])};const p=packAtlasIndices(a,3);assert.deepEqual([p.width,p.height],[3,3]);const d=new DataView(p.bytes.buffer);for(let i=0;i<a.w*a.h;i++){assert.equal(d.getUint16(i*4,true),a.ti[i]);assert.equal(d.getUint16(i*4+2,true),a.pi[i]);}assert.throws(()=>packAtlasIndices(a,2),/texture limit/);});
test('GPU world surface reuses geographic index and palette on camera changes, recolors only changed palette',()=>{class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geo,material){this.geometry=geo;this.material=material}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};const scene={rows:[],add(v){this.rows.push(v)},remove(v){this.rows=this.rows.filter(x=>x!==v)}};const a={w:2,h:1,ti:new Uint16Array([0,1]),pi:new Uint16Array([0,0]),territory:[{},{}],physical:[{}]};const palette=new Uint8Array(24),s=createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize:2048});const ctx=zoom=>({camera:createGlobeCamera({center:[0,0],zoom},{width:10,height:10}),width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[0,0,0,255]}});s.present({atlas:a,palette},ctx(1));assert.equal(s.mesh.material.uniforms.fastMotion?.value,0);s.present({atlas:a,palette:palette.slice()},{...ctx(2),moving:true});assert.equal(s.mesh.material.uniforms.fastMotion?.value,1);assert.equal(s.stats().indexUploads,1);assert.equal(s.stats().paletteUploads,1);const changed=palette.slice();changed[0]=1;const colorTexture=s.mesh.material.uniforms.atlasPalette.value;s.present({atlas:a,palette:changed},ctx(2));assert.strictEqual(s.mesh.material.uniforms.atlasPalette.value,colorTexture);assert.equal(colorTexture.image.data[0],1);assert.equal(s.stats().indexUploads,1);assert.equal(s.stats().paletteUploads,2);const detail=()=>({bytes:new Uint8Array(32),lookup:new Uint8Array(23*45*4),width:8,height:1,resolution:16}),da=detail(),db=detail();s.present({atlas:a,palette:changed,detail:da},ctx(2));const originalTexture=s.mesh.material.uniforms.detailIds.value;s.present({atlas:a,palette:changed,detail:db},ctx(2));s.present({atlas:a,palette:changed,detail:da},ctx(2));assert.strictEqual(s.mesh.material.uniforms.detailIds.value,originalTexture,'returning to a recent detail plan must reuse its GPU texture');assert.equal(s.stats().detailUploads,2);s.hide();assert.equal(s.mesh.visible,false);s.reset();s.present({atlas:a,palette},ctx(2));assert.equal(s.stats().indexUploads,2);assert.equal(s.stats().paletteUploads,3);s.dispose();assert.equal(scene.rows.length,0);});
test('separate vector cache budget retains two plans and AA uses actual framebuffer scale',()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:{add(){},remove(){}},maxTextureSize:2048,detailCacheBytes:16,vectorCacheBytes:320});
 const a=()=>({rows:new Float32Array(16),territory:[{}],physical:[{land:false,waters:[]}]});
 const [one,two]=[a(),a()],palette=new Uint8Array(16),camera=createGlobeCamera({center:[0,0],zoom:1},{width:10,height:10});
 const c={camera,width:15,height:15,viewportWidth:10,viewportHeight:10,dpr:3,style:{backgroundRGBA:[255,255,255,255],strokeStyles:{country:{rgba:[0,0,0,255],width:.72,alpha:1},'hydro-boundary':{rgba:[0,0,0,255],width:1,alpha:1}},water:new Map()}};
 s.present({atlas:one,palette},c);s.present({atlas:one,palette},{...c,camera:createGlobeCamera({center:[1,0],zoom:1},{width:10,height:10})});assert.equal(s.stats().physicalMetaBuilds,1);assert.equal(s.mesh.material.uniforms.vectorLayers.value,2,'entirely hidden water and lake programs cannot affect display');const tex=s.mesh.material.uniforms.vectorTable.value;s.present({atlas:two,palette},c);s.present({atlas:one,palette},c);
 assert.equal(s.stats().vectorUploads,2);assert.equal(s.stats().physicalMetaBuilds,2);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,tex);assert.equal(s.mesh.material.uniforms.dpr.value,1.5);assert.equal(s.mesh.material.uniforms.hydroWidth.value,1);const style=(water,lakes=true)=>({...c.style,water:new Map(water),lakes});for(const [water,lakes,expected] of [[[['W',{visible:true,builtin:false}],['L',{visible:false,builtin:true}]],true,3],[[['W',{visible:true,builtin:false}],['L',{visible:true,builtin:true}]],true,4],[[['W',{visible:true,builtin:false}],['L',{visible:true,builtin:true}]],false,3],[[['L',{visible:true,builtin:true}]],true,4], [[],true,2]]){s.present({atlas:one,palette}, {...c,style:style(water,lakes)});assert.equal(s.mesh.material.uniforms.vectorLayers.value,expected);}assert.equal(s.stats().vectorUploads,2);s.dispose();
});

test('returning to a resident vector plan retains its distinct GPU palette and ownership textures',()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height};this.disposed=false}dispose(){this.disposed=true}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:{add(){},remove(){}},maxTextureSize:2048,vectorCacheBytes:512});
 const plan=(color,id)=>({atlas:{rows:new Float32Array(16),territory:[{}],physical:[{land:false,waters:[id]}]},palette:Uint8Array.from([color,0,0,255,0,0,0,0,0,0,0,255,0,0,0,255]),ownerMeta:{meta:Uint8Array.from([color,0,0,0]),roles:new Uint8Array(4)}});
 const a=plan(1,'A'),b=plan(2,'B'),camera=createGlobeCamera({center:[0,0],zoom:1},{width:10,height:10});
 const c={camera,width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[255,255,255,255],water:new Map([['A',{visible:true}],['B',{visible:false}]])}};
 const refs=()=>['vectorTable','rootTable','atlasPalette','ownerMeta','ownerRoles','physicalMeta'].map(k=>s.mesh.material.uniforms[k].value);
 s.present(a,c);const old=refs();s.present(b,c);assert(old.every(t=>!t.disposed),'leaving view must not dispose resident GPU paint');s.present(a,c);
 assert.deepEqual(refs(),old);assert.equal(s.stats().vectorUploads,2);assert.equal(s.stats().paletteUploads,2);assert.equal(s.stats().physicalMetaBuilds,2);
 const changed=a.palette.slice();changed[0]=99;const unchangedWater={...c,style:{...c.style,water:new Map([['A',{visible:true,rgba:[2,3,4,255]}],['B',{visible:false}]])}};
 s.present({...a,palette:changed},unchangedWater);
 assert.equal(s.stats().paletteUploads,3);assert.equal(s.stats().physicalMetaBuilds,2,'territorial paint must not rebuild unchanged water IDs');assert.equal(s.stats().physicalUploads,2);
 const hide={...c,style:{...c.style,water:new Map([['A',{visible:false}],['B',{visible:false}]])}};
 s.present({...a,palette:changed},hide);assert.equal(s.stats().physicalMetaBuilds,3);assert.equal(s.stats().physicalUploads,3);assert.equal(s.mesh.material.uniforms.physicalMeta.value.image.data[0],0);
 const m=()=>s.mesh.material.uniforms.ownerMeta.value,r=()=>s.mesh.material.uniforms.ownerRoles.value,oldM=m(),oldR=r();oldM.needsUpdate=false;oldR.needsUpdate=false;
 const differentRoles={meta:a.ownerMeta.meta,roles:Uint8Array.from([2,0,0,0])};
 s.present({...a,palette:changed,ownerMeta:differentRoles},hide);
 assert.strictEqual(m(),oldM);assert.strictEqual(r(),oldR);assert.equal(oldM.needsUpdate,false,'selection role change must not re-upload owner identity');assert.equal(oldR.needsUpdate,true);assert.equal(oldR.image.data[0],2);
 oldM.needsUpdate=false;oldR.needsUpdate=false;
 s.present({...a,palette:changed,ownerMeta:{meta:Uint8Array.from([7,0,0,0]),roles:differentRoles.roles}},hide);
 assert.strictEqual(m(),oldM);assert.strictEqual(r(),oldR);assert.equal(oldM.needsUpdate,true);assert.equal(oldR.needsUpdate,false,'owner change must not re-upload unchanged selection roles');assert.equal(oldM.image.data[0],7);
 s.dispose();assert(old.every(t=>t.disposed));
});

test('GPU root constants inline uniform sample pointers without mutating canonical vector rows',()=>{const rows=new Float32Array([1,2,-1,3,0,7,0,0,1,9,0,0,0,0,0,0]);const before=rows.slice(),p=packVectorRootConstants({rows,rootCount:1},16);assert.deepEqual([...p.data],[-9,2,-1,-2]);assert.deepEqual(rows,before);});

test('vector table addressing uses exact integer texels and power-of-two rows',()=>{
 assert.deepEqual(vectorTextureLayout(4050,4096),{width:4096,height:1,mask:4095,shift:12});
 assert.deepEqual(vectorTextureLayout(4050,2048),{width:2048,height:2,mask:2047,shift:11});
 const layout=vectorTextureLayout(2421751,8192);assert(layout.height<=8192);
 for(const i of [0,8191,8192,123456,2421750])assert.equal((i>>layout.shift)*layout.width+(i&layout.mask),i);
 assert.throws(()=>vectorTextureLayout(17,3),/capacity/);
});

test('local vector stroke precision scales to detailed views without imposing a zoom cap',()=>{
 const make=zoom=>({camera:createGlobeCamera({center:[15,12],zoom},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3});
 const far=vectorStrokePrecision(make(1.23),true),local=vectorStrokePrecision(make(9),false);
 assert.equal(far.toleranceRoot,.003);assert(local.toleranceRoot<far.toleranceRoot);assert(local.maxSpanRoot<far.maxSpanRoot);
 assert.equal(vectorStrokePrecision(make(24),false),null,'very close views retain the original exact local coordinate renderer, not a zoom limit');
});

test('selects a retained coarse stroke plan only within its screen error bound, then a tighter ready plan',()=>{
 const c=zoom=>({camera:createGlobeCamera({center:[15,12],zoom},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3});
 const coarse=vectorStrokePrecision(c(1.23),true),fine=vectorStrokePrecision(c(9),false);
 assert.equal(selectVectorStrokePlan([coarse,fine],c(1.23)),coarse);
 assert.equal(selectVectorStrokePlan([coarse],c(9)),undefined);
 assert.equal(selectVectorStrokePlan([coarse,fine],c(9)),fine);
 assert.equal(selectVectorStrokePlan([fine],c(24)),undefined);
});

test('already warmed direct shaders admit a newly built precision plan while a pinch still prevents idle buffer warming',async()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}setIndex(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}class Scene{constructor(){this.rows=[]}add(v){this.rows.push(v)}remove(v){this.rows=this.rows.filter(x=>x!==v)}}class Target{constructor(width,height){Object.assign(this,{width,height,texture:{}})}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,Color:V,BufferGeometry:Geo,InstancedBufferGeometry:Geo,InstancedInterleavedBuffer:class{},InterleavedBufferAttribute:class{},BufferAttribute:class{},ShaderMaterial:Mat,Mesh,Scene,WebGLRenderTarget:Target,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const worker=globalThis.Worker,work=[];globalThis.Worker=class{};
 let warmCalls=0,releaseWarm,ready=0,cancelled=0,reserved=0,denyReserve=false;const residency={set(){},remove(){},isUnderPressure:()=>false,reserve(bytes){if(denyReserve)return null;reserved+=bytes;let done=false;return()=>{if(!done){done=true;reserved-=bytes;}};}};const renderer={getClearColor:()=>0,getClearAlpha:()=>0,getRenderTarget:()=>null,setRenderTarget(){},setClearColor(){},clear(){},render(scene){scene.rows.filter(m=>m.visible).forEach(m=>m.onBeforeRender?.());}};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:new Scene(),renderer,residency,maxTextureSize:2048,vectorCacheBytes:64*1024*1024,onStrokeReady:()=>ready++,strokePreflightMs:10,requestStrokeCells:(atlas,options)=>{let reject;return{promise:new Promise((resolve,r)=>{reject=r;work.push({resolve,options})}),cancel(){cancelled++;reject(new Error('cancelled'));}};},prepareStrokeGpu:async()=>{if(++warmCalls===1)return true;return new Promise(resolve=>releaseWarm=resolve);}});
 const ctx=(zoom,moving=false)=>({camera:createGlobeCamera({center:[0,0],zoom},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3,moving,style:{backgroundRGBA:[255,255,255,255],borders:true,water:new Map([['W',{visible:true,builtin:false}]]),strokeStyles:{country:{rgba:[0,0,0,255],alpha:1,width:.72},'hydro-boundary':{rgba:[0,0,0,255],alpha:1,width:.72}}}});
 const atlas=()=>({rootCount:4050,rootCols:90,rootRows:45,rows:new Float32Array(4051*4).fill(-1),territory:[{}],physical:[{land:false,waters:[]},{land:false,waters:['W']}]});
 const g=a=>({atlas:a,palette:new Uint8Array(24),ownerMeta:{meta:new Uint8Array(4),roles:new Uint8Array(4)}});
 const strokeResult=o=>{const cells=[{key:'0:0:1',hydro:true,hydroRole:2,rows:new Float32Array([1,0,0,.9999,.01,0,0,1,2]),bounds:[.9998,-.001,-.001,1.001,.011,.001]}];return o.lods?{lods:[{...o.lods[0],cells}]}:{...o,cells};};const resolveWorker=()=>{const {resolve,options:o}=work.shift();resolve(strokeResult(o));};
 const tick=()=>new Promise(resolve=>setImmediate(resolve));const far=ctx(1.23),near=ctx(3.428,true);
 try{s.present(g(atlas()),far);assert.equal(s.renderStrokes(renderer,far,{}),false,'first plan must not bypass actual GPU shader readiness');resolveWorker();await tick();assert.equal(warmCalls,1);assert.equal(ready,1);assert(s.renderStrokes(renderer,far,{}));
  const local=atlas();s.present(g(local),near);assert.equal(s.renderStrokes(renderer,near,{}),false,'unbuilt precise source cannot render as direct stroke');resolveWorker();await tick();assert.equal(warmCalls,2);
  assert(s.renderStrokes(renderer,near,{}),'new exact stroke geometry uses already warmed identical shaders without waiting for idle');assert(s.stats().strokeUsed);assert(s.stats().strokeSegments>0);assert.equal(ready,2,'ready exact source requests a held-pose update');assert(s.stats().strokeBufferUploads>0);
  releaseWarm(false);await tick();
  // A preflight does not publish new paint or geometry while the old
  // accepted atlas is being displayed; its completed CPU rows are consumed
  // in the first exact local draw, without starting a second worker.
  const oldTable=s.mesh.material.uniforms.vectorTable.value,preflightAtlas=atlas(),preflightContext=ctx(3.6,true);
  const pending=s.preflightVectorStrokes(g(preflightAtlas),preflightContext,{});assert.equal(work.length,1);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,oldTable);
  resolveWorker();await pending;s.present(g(preflightAtlas),preflightContext);assert(s.renderStrokes(renderer,preflightContext,{}));assert.equal(work.length,0);assert(s.stats().strokeUsed);assert(s.stats().strokeSegments>0);await tick();releaseWarm(false);await tick();
  // Timeout permits normal exact fallback, but adopts the very same
  // Worker job; finishing it immediately enables direct stroke rendering.
  const slowAtlas=atlas(),slow=ctx(3.8,true);await s.preflightVectorStrokes(g(slowAtlas),slow,{});assert.equal(work.length,1);
  s.present(g(slowAtlas),slow);assert.equal(work.length,1);assert.equal(s.renderStrokes(renderer,slow,{}),false);resolveWorker();await tick();assert(s.renderStrokes(renderer,slow,{}));await tick();releaseWarm(false);await tick();
  const controller=new AbortController(),abandoned=s.preflightVectorStrokes(g(atlas()),slow,{signal:controller.signal});assert.equal(work.length,1);controller.abort();await abandoned;work.shift();assert.equal(cancelled,1,'obsolete preflight cancels immutable worker once without publishing');
  // Actual surface adoption of a complete certified packed plan is
  // opt-in, reserved and does not replace accepted old table before draw.
  let packedCalls=0,packedResolve,packedSignal;
  const packedAtlas=()=>({...atlas(),certificate:{width:1,height:1,scale:8,slots:new Float32Array(4)},packedStrokeScratchBytes:12*1024*1024,requestPackedStrokePlan(_c,o,{signal}){packedCalls++;packedSignal=signal;return new Promise((resolve,reject)=>{packedResolve=ok=>resolve(ok?strokeResult(o):null);signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')),{once:true});});}});
  const oldPackedTable=s.mesh.material.uniforms.vectorTable.value,pa=packedAtlas(),pp=s.preflightVectorStrokes(g(pa),far,{});await tick();assert.equal(packedCalls,1);assert(reserved>=12*1024*1024);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,oldPackedTable);assert.equal(work.length,0);
  packedResolve(true);await pp;assert.equal(reserved,0);s.present(g(pa),far);assert(s.renderStrokes(renderer,far,{}));assert.equal(s.stats().packedStrokeReady,1);assert.equal(work.length,0);await tick();releaseWarm(false);await tick();
  // Timeout adopts same in-flight packed job; corruption/null starts exactly
  // one original worker after packed work has ended (no concurrent copies).
  const failed=packedAtlas(),p2=s.preflightVectorStrokes(g(failed),far,{});await tick();await p2;assert.equal(packedCalls,2);s.present(g(failed),far);assert.equal(packedCalls,2);assert.equal(work.length,0);packedResolve(false);await tick();assert.equal(work.length,1);assert(reserved>0);resolveWorker();await tick();assert.equal(reserved,0);assert(s.renderStrokes(renderer,far,{}));assert.equal(s.stats().packedStrokeFallbacks,1);await tick();releaseWarm(false);await tick();
  const staleController=new AbortController(),stale=packedAtlas(),p3=s.preflightVectorStrokes(g(stale),far,{signal:staleController.signal});await tick();assert.equal(packedCalls,3);staleController.abort();await p3;await tick();assert(packedSignal.aborted);assert.equal(reserved,0);assert.equal(work.length,0);assert.equal(s.stats().packedStrokeFallbacks,1);
  // Already adopted pending packed job is also cancelled on a different
  // atlas identity; cancellation cannot start stale worker or publish rows.
  const adoptedStale=packedAtlas(),p4=s.preflightVectorStrokes(g(adoptedStale),far,{});await tick();await p4;s.present(g(adoptedStale),far);assert.equal(packedCalls,4);assert(reserved>0);s.present(g(pa),far);await tick();assert(packedSignal.aborted);assert.equal(reserved,0);assert.equal(work.length,0);assert(s.renderStrokes(renderer,far,{}));
  // A failed optional reservation does not launch packed work, original
  // process remains available at normal presentation.
  denyReserve=true;const denied=packedAtlas();await s.preflightVectorStrokes(g(denied),far,{});assert.equal(packedCalls,4);assert.equal(reserved,0);s.present(g(denied),far);assert.equal(work.length,1);resolveWorker();await tick();releaseWarm(false);await tick();denyReserve=false;
  s.reset();s.present(g(atlas()),far);resolveWorker();await tick();assert.equal(s.renderStrokes(renderer,far,{}),false,'context reset clears prior shader readiness');releaseWarm(false);
 }finally{s.dispose();if(worker===undefined)delete globalThis.Worker;else globalThis.Worker=worker;}
});

test('cold packed preflight prepares CPU rows before any bind; direct readiness waits for validated first draw',async()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}setIndex(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}class Scene{constructor(){this.rows=[]}add(v){this.rows.push(v)}remove(v){this.rows=this.rows.filter(x=>x!==v)}}class Target{constructor(width,height){Object.assign(this,{width,height,texture:{}})}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,Color:V,BufferGeometry:Geo,InstancedBufferGeometry:Geo,InstancedInterleavedBuffer:class{},InterleavedBufferAttribute:class{},BufferAttribute:class{},ShaderMaterial:Mat,Mesh,Scene,WebGLRenderTarget:Target,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const previousWorker=globalThis.Worker,previousFlag=globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW;globalThis.Worker=class{};globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW=true;
 let calls=0,workerCalls=0,warmCalls=0,denied=false,reserved=0,packedResolve,packedSignal;
 const renderer={getClearColor:()=>0,getClearAlpha:()=>0,getRenderTarget:()=>null,setRenderTarget(){},setClearColor(){},clear(){},render(scene){scene.rows.filter(m=>m.visible).forEach(m=>m.onBeforeRender?.());}};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:new Scene(),renderer,maxTextureSize:2048,vectorCacheBytes:64*1024*1024,residency:{set(){},remove(){},isUnderPressure:()=>false,reserve(bytes){if(denied)return null;reserved+=bytes;return()=>reserved-=bytes;}},strokePreflightMs:10,requestStrokeCells(){workerCalls++;return{promise:new Promise(()=>{}),cancel(){}}},prepareStrokeGpu:async()=>{warmCalls++;return true;}});
 const ctx={camera:createGlobeCamera({center:[0,0],zoom:1.23},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3,style:{backgroundRGBA:[255,255,255,255],borders:true,water:new Map([['W',{visible:true,builtin:false}]]),strokeStyles:{country:{rgba:[0,0,0,255],alpha:1,width:.72},'hydro-boundary':{rgba:[0,0,0,255],alpha:1,width:.72}}}};
 const make=()=>({rootCount:4050,rootCols:90,rootRows:45,rows:new Float32Array(4051*4).fill(-1),territory:[{}],physical:[{land:false,waters:[]},{land:false,waters:['W']}],certificate:{width:1,height:1,scale:8,slots:new Float32Array(4)},packedStrokeScratchBytes:12*1024*1024,requestPackedStrokePlan(_c,o,{signal}){calls++;packedSignal=signal;return new Promise((resolve,reject)=>{packedResolve=()=>resolve({lods:[{...o.lods[0],cells:[{key:'0:0:1',hydro:true,hydroRole:2,rows:new Float32Array([1,0,0,.9999,.01,0,0,1,2]),bounds:[.9998,-.001,-.001,1.001,.011,.001]}]}]});signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')),{once:true});});}});
 const g=a=>({atlas:a,palette:new Uint8Array(24),ownerMeta:{meta:new Uint8Array(4),roles:new Uint8Array(4)}}),tick=()=>new Promise(resolve=>setImmediate(resolve));
 try{
  const a=make(),p=s.preflightVectorStrokes(g(a),ctx,{});await tick();assert.equal(calls,1);assert(reserved>0);assert.equal(s.mesh.material.uniforms.vectorTable.value,null);packedResolve();await p;assert.equal(reserved,0);
  const token=s.beginFirstPackedDirect(a,ctx);assert(token);s.present(g(a),ctx);assert.equal(workerCalls,0);assert.equal(warmCalls,0);assert.equal(s.directStrokeIdentity(ctx),null);assert(s.renderStrokes(renderer,ctx,{},token));assert.equal(s.stats().strokeReady,0);
  s.completeFirstPackedDirect(token,true);assert.equal(s.stats().strokeReady,1);assert(s.directStrokeIdentity(ctx));await tick();assert.equal(warmCalls,0,'successful real draw must not warm selected plan again');
  s.reset();const b=make(),slow=s.preflightVectorStrokes(g(b),ctx,{});await tick();await slow;assert.equal(s.beginFirstPackedDirect(b,ctx),null);s.present(g(b),ctx);assert.equal(workerCalls,0);assert.equal(s.renderStrokes(renderer,ctx,{}),false);const next=make(),early=s.preflightVectorStrokes(g(next),ctx,{});await tick();assert.equal(calls,3,'early date may prepare packed even before shaders warm');await early;s.present(g(next),ctx);assert(packedSignal&&!packedSignal.aborted);s.reset();await tick();assert(packedSignal.aborted);assert.equal(reserved,0);
  const late=make(),pLate=s.preflightVectorStrokes(g(late),ctx,{});await tick();await pLate;packedResolve();await tick();assert.equal(calls,4);assert.equal(s.beginFirstPackedDirect(late,ctx),null,'ready after deadline cannot cold-admit');s.reset();
  denied=true;const d=make();await s.preflightVectorStrokes(g(d),ctx,{});assert.equal(calls,4);assert.equal(s.beginFirstPackedDirect(d,ctx),null);s.present(g(d),ctx);assert.equal(workerCalls,1);
 }finally{s.dispose();if(previousWorker===undefined)delete globalThis.Worker;else globalThis.Worker=previousWorker;if(previousFlag===undefined)delete globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW;else globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW=previousFlag;}
});
