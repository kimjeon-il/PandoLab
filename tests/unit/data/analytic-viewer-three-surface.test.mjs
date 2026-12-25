import test from 'node:test';import assert from 'node:assert/strict';import {createAnalyticViewerThreeSurface} from '../../../src/rendering/analytic-viewer-three-surface.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
function fixture({fence=false,fenceTimers=null,vector=false,cold=false}={}){
 const log=[],state={target:null,display:null,fail:false,failCopy:false,disposed:0,fenceReady:false,fences:0,deletedFences:0,waits:0,getErrors:0,errorCode:0,targetAllocations:0};let nextId=0;
 class Scene{constructor(){this.rows=[]}add(v){this.rows.push(v)}remove(v){this.rows=this.rows.filter(x=>x!==v)}}
 class BufferGeometry{setAttribute(){}dispose(){}}class BufferAttribute{}class ShaderMaterial{constructor(v){Object.assign(this,v)}dispose(){}}
 class Mesh{constructor(g,m){this.geometry=g;this.material=m}}
 class Vector2{set(x,y){this.x=x;this.y=y}}
 class Camera{setViewOffset(){}}
 class DataTexture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}
 class Target{constructor(width,height){this.id=++nextId;state.targetAllocations++;this.width=width;this.height=height;this.texture={id:this.id}}dispose(){state.disposed++}}
 const THREE={Scene,BufferGeometry,BufferAttribute,ShaderMaterial,Mesh,Vector2,...(vector?{Vector3:Vector2}:{}),PerspectiveCamera:Camera,DataTexture,WebGLRenderTarget:Target,RGBAFormat:1,UnsignedByteType:2,HalfFloatType:3,NearestFilter:4,SRGBColorSpace:'srgb',LinearSRGBColorSpace:'linear'};
 const gl={NO_ERROR:0,getError:()=>{state.getErrors++;return state.errorCode},isContextLost:()=>false};if(fence)Object.assign(gl,{SYNC_GPU_COMMANDS_COMPLETE:1,ALREADY_SIGNALED:2,CONDITION_SATISFIED:3,TIMEOUT_EXPIRED:4,WAIT_FAILED:5,fenceSync(){state.fences++;return{serial:state.fences}},flush(){},clientWaitSync(){state.waits++;return state.fenceReady?2:4},deleteSync(){state.deletedFences++}});
 const renderer={capabilities:{maxTextureSize:4096},extensions:{has:()=>true},debug:{},setClearColor(){},getContext:()=>gl,setRenderTarget(t){state.target=t;log.push(['target',t?.id??null])},getRenderTarget:()=>state.target,
 setDrawingBufferSize(w,h,dpr){state.display=null;log.push(['resize',w,h,dpr])},render(scene){if(state.target){if(state.fail){state.fail=false;throw Error('stage failure')}state.target.texture.data=vector?state.vectorColor.slice():scene.rows[0].material.uniforms.rasterTexture.value.image.data.slice();log.push(['stage',state.target.id]);}else{if(state.failCopy){state.failCopy=false;throw Error('copy failure')}state.display=scene.rows[0].material.uniforms.image.value.data.slice();log.push(['display']);}},dispose(){}};
 const labels={setPalette(){},update:()=>true,hitSnapshot:()=>state.labelHit??(p=>!vector&&p[0]===1?'label':null),drawCalls:()=>state.labelDrawCalls??0,flushUploads(){},restoreTextures(){},dispose(){}};
 const plans=new Map();const createWorldAtlas=()=>{let plan,prepared=null;log.push(['atlas-create']);return{preflightVectorStrokes(g){if(cold){prepared=g.atlas;log.push(['preflight']);}},beginFirstPackedDirect(a){return cold&&prepared===a?{}:null;},completeFirstPackedDirect(t,ok,failed){if(t)log.push(['cold-complete',ok,!!failed]);},present(g){const id=g.atlas.rows;if(!plans.has(id))plans.set(id,{});plan=plans.get(id);state.vectorColor=g.palette;log.push(['bind',g.atlas.day]);},directStrokeIdentity:()=>plan,renderStrokes(_r,_c,_camera,token){log.push(token?['cold-stroke']:['stroke']);if(token&&state.failCold){state.failCold=false;throw Error('direct stroke failure');}return true;},stats:()=>({}),reset(){plans.clear();},dispose(){}};};
 const canvas={},residency={set(){},remove(){}};const surface=createAnalyticViewerThreeSurface(THREE,{canvas,context:gl,palette:{background:'#000',labels:{}},residency,cacheBudget:{totalRenderBytes:100000,labelAtlasBytes:4096},createRenderer:()=>renderer,createLabels:()=>labels,createGpuPreparation:()=>({stats:()=>({}),dispose(){},restore(){}}),createGpuBudget:()=>({beginFrame(){}}),...(vector?{createWorldAtlas}:{}),...(fenceTimers??{})});
 return{surface,state,log,canvas};
}
const frame=(width,height,r)=>{const camera=createGlobeCamera({center:[0,0],zoom:8},{width,height});return{context:{camera,width,height,viewportWidth:width,viewportHeight:height,dpr:1},rgba:new Uint8Array(width*height*4).fill(r)}};
test('new pixels stage before destructive canvas resize, failures preserve old target and old camera',()=>{const {surface,state,log,canvas}=fixture(),first=frame(3,2,7),second=frame(4,3,9);
 assert.equal(surface.submit(first).status,'presented');assert.deepEqual([...state.display],[...first.rgba]);assert(log.findIndex(r=>r[0]==='stage')<log.findIndex(r=>r[0]==='resize'));
 state.fail=true;assert.throws(()=>surface.submit(second),/stage failure/);assert.deepEqual([...state.display],[...first.rgba]);assert.equal(canvas.__pandoDrawCamera,first.context.camera.view);
 state.failCopy=true;assert.throws(()=>surface.submit(second),/copy failure/);assert.deepEqual([...state.display],[...first.rgba]);assert.equal(canvas.__pandoDrawCamera,first.context.camera.view);
 assert.equal(surface.submit(second).labelHit([1,0]),'label');assert.deepEqual([...state.display],[...second.rgba]);assert.equal(canvas.__pandoDrawCamera,second.context.camera.view);assert.equal(surface.stats().legacyCountryMeshes,0);surface.restore();assert.equal(canvas.__pandoDrawCamera,null);surface.dispose();assert(state.disposed>=2);
});

test('bounded first raster also bounds the actual GPU render target on high-DPR mobile',()=>{
 const {surface,log}=fixture(),camera=createGlobeCamera({center:[0,0],zoom:1},{width:100,height:100});
 const first={context:{camera,width:10,height:10,viewportWidth:100,viewportHeight:100,dpr:3},rgba:new Uint8Array(400)};
 assert.equal(surface.submit(first).status,'presented');assert(log.some(r=>r[0]==='resize'&&r[1]===10&&r[2]===10&&r[3]===1));surface.dispose();
});

test('GPU completion fence prevents preparing a second pending frame and releases without blocking',()=>{const {surface,state}=fixture({fence:true});assert(surface.canBeginFrame());surface.submit(frame(3,2,7));assert.equal(state.fences,1);assert.equal(surface.canBeginFrame(),false);assert.equal(surface.canBeginFrame(),false);assert.equal(state.deletedFences,0);state.fenceReady=true;assert(surface.canBeginFrame());assert.equal(state.deletedFences,1);surface.submit(frame(3,2,9));surface.restore();assert.equal(state.deletedFences,2);surface.dispose();});

test('same-frame label preparation is not repeated during GPU submission',()=>{const {surface}=fixture(),f=frame(3,2,7);surface.prepareLabels(f.context,{poseKey:'same'});surface.submit(f);assert.equal(surface.stats().gpuCadence.labelPreparations,1);assert.equal(surface.stats().gpuCadence.duplicateLabelPreparationsAvoided,1);surface.dispose();});

test('steady fenced motion defers driver error round trips until actual GPU completion, without losing error reporting',()=>{
 const {surface,state}=fixture({fence:true});surface.submit(frame(3,2,7));state.fenceReady=true;assert(surface.canBeginFrame());
 const count=state.getErrors,f=frame(3,2,9);f.context.moving=true;state.fenceReady=false;
 surface.submit(f);assert.equal(state.getErrors,count,'do not synchronously query after every pass while dragging');
 assert.equal(surface.canBeginFrame(),false);assert.equal(state.getErrors,count);
 state.errorCode=1282;state.fenceReady=true;assert.throws(()=>surface.canBeginFrame(),/Analytic GPU error 1282/);assert.equal(state.getErrors,count+1);surface.dispose();
});

test('completed camera only advances after the frame fence signals',()=>{
 const {surface,state,canvas}=fixture({fence:true});const a=frame(3,2,7);surface.submit(a);
 assert.equal(canvas.__pandoCompletedCamera,null);
 assert.equal(surface.canBeginFrame(),false);assert.equal(canvas.__pandoCompletedCamera,null);
 state.fenceReady=true;assert(surface.canBeginFrame());assert.equal(canvas.__pandoCompletedCamera,a.context.camera.view);
 const b=frame(3,2,9);b.context.camera=createGlobeCamera({center:[2,0],zoom:8},{width:3,height:2});
 state.fenceReady=false;surface.submit(b);assert.equal(canvas.__pandoCompletedCamera,a.context.camera.view);
 state.fenceReady=true;assert(surface.canBeginFrame());assert.equal(canvas.__pandoCompletedCamera,b.context.camera.view);
 surface.restore();assert.equal(canvas.__pandoCompletedCamera,null);surface.dispose();
});

test('recovery capture cannot enqueue behind an unfinished GPU frame',()=>{
 const {surface,state,canvas}=fixture({fence:true});surface.submit(frame(3,2,7));
 assert.equal(surface.canCaptureRecoveryFrame(),false);assert.equal(state.deletedFences,0);assert.equal(canvas.__pandoCompletedCamera,null);
 state.fenceReady=true;assert.equal(surface.canCaptureRecoveryFrame(),true);assert.equal(state.deletedFences,0);
 assert(surface.canBeginFrame());assert.equal(state.deletedFences,1);surface.dispose();
});


test('last submitted frame completes without further touch input or a repaint request',()=>{
 const timers=new Map();let serial=0;
 const {surface,state,canvas,log}=fixture({fence:true,fenceTimers:{setFenceTimer(fn){const id=++serial;timers.set(id,fn);return id;},clearFenceTimer(id){timers.delete(id);}}});
 const a=frame(3,2,7);surface.submit(a);
 assert.equal(canvas.__pandoCompletedCamera,null);assert.equal(timers.size,1);
 const draws=log.filter(x=>x[0]==='display').length;
 state.fenceReady=true;const [id,callback]=timers.entries().next().value;timers.delete(id);callback();
 assert.equal(canvas.__pandoCompletedCamera,a.context.camera.view);
 assert.equal(surface.stats().gpuCadence.pending,false);assert.equal(timers.size,0);
 assert.equal(log.filter(x=>x[0]==='display').length,draws,'observing completion does not enqueue another draw');
 surface.dispose();
});

test('immediately prior completed full-resolution label-free target can be copied for an exact date revisit, never for a changed source or paint',()=>{
 const {surface,state,log}=fixture({fence:true,vector:true}),camera=createGlobeCamera({center:[15,12],zoom:1.23},{width:3,height:2}),sourceDigest='a'.repeat(64),a={day:'1924-12-31',sourceDigest,rows:new Float32Array(4),territory:[{}],physical:[{}]},b={...a,day:'1925-05-31',rows:new Float32Array(4)};
 const make=(atlas,n,overrides={})=>({poseKey:JSON.stringify([atlas.day,sourceDigest,camera.view]),context:{camera,width:3,height:2,viewportWidth:3,viewportHeight:2,dpr:1,day:atlas.day,sourceDigest,generation:1,contextRevision:0,labelFree:true,moving:false,fastPaint:false,style:{borders:true,lakes:true,water:new Map(),backgroundRGBA:[0,0,0,255],strokeStyles:{country:{rgba:[0,0,0,255],width:1,alpha:1}},strokeRoleStyles:[]},...overrides},gpuAtlas:{vector:true,atlas,palette:new Uint8Array(16).fill(n),ownerMeta:{meta:new Uint8Array(4),roles:new Uint8Array(4)}}});
 function submit(f){state.fenceReady=false;assert.equal(surface.submit(f).status,'presented');assert.equal(surface.canBeginFrame(),false);state.fenceReady=true;assert(surface.canBeginFrame());}
 const stages=()=>log.filter(x=>x[0]==='stage').length,strokes=()=>log.filter(x=>x[0]==='stroke').length;
 try{submit(make(a,7));submit(make(b,9));assert.equal(stages(),2);assert.equal(strokes(),2);submit(make(a,7));
  assert.equal(stages(),2,'same completed target should copy without fill');assert.equal(strokes(),2,'same completed target should not redraw strokes');assert.deepEqual(state.display,new Uint8Array(16).fill(7));assert.equal(surface.stats().colorTargetReuses,1);assert.equal(state.targetAllocations,2,'no third GPU color target allocation');
  submit(make(b,10));assert.equal(stages(),3,'palette change invalidates cached target');submit(make(a,7,{labelFree:false}));assert.equal(stages(),4,'even a label-free result cannot be reused without explicit label-disabled proof');
  submit(make(b,10));submit(make(a,7));assert.equal(stages(),5,'old target with labels possibly enabled is not a cache candidate');
  submit(make(b,10));assert.equal(stages(),5);const changed=make(a,7);changed.gpuAtlas.ownerMeta.roles[0]=1;submit(changed);assert.equal(stages(),6,'owner role change must miss');
  submit(make(b,10));const clone=make({...a,rows:new Float32Array(4)},7);submit(clone);assert.equal(stages(),7,'different immutable source rows must miss');
  surface.restore();submit(make(a,7));assert.equal(stages(),8,'context restoration invalidates retained screen pixels');
  submit(make(b,10));const before=stages();state.failCopy=true;assert.throws(()=>surface.submit(make(a,7)),/copy failure/);assert.equal(stages(),before,'failed exact copy itself did not stage a new view');assert.deepEqual(state.display,new Uint8Array(16).fill(10),'failed cache copy rolls back the accepted pixels');submit(make(a,7));assert.equal(stages(),before+1,'failed copy invalidates cache');
  state.fenceReady=false;surface.submit(make(b,10));const pendingBefore=stages();surface.submit(make(a,7));assert.equal(stages(),pendingBefore+1,'cannot use prior target while a GPU flight is pending');state.fenceReady=true;assert(surface.canBeginFrame());
  submit(make(b,10));const moved=make(a,7,{camera:createGlobeCamera({center:[15.01,12],zoom:1.23},{width:3,height:2})});const moveBefore=stages();submit(moved);assert.equal(stages(),moveBefore+1,'different camera cannot reuse even if caller supplied stale pose key');
  submit(make(b,10));submit(make(a,7));submit(make(b,10));const styleChanged=make(a,7);styleChanged.context.style.strokeStyles.country.width=2;const styleBefore=stages();submit(styleChanged);assert.equal(stages(),styleBefore+1,'stroke width invalidates the rendered target');
  submit(make(b,10));const generationBefore=stages();submit(make(a,7,{generation:2}));assert.equal(stages(),generationBefore+1,'new project generation cannot reuse a prior screen');
  submit(make(b,10));const sizeBefore=stages();submit(make(a,7,{width:6,height:4,dpr:2}));assert.equal(stages(),sizeBefore+1,'resize/DPR change cannot reuse previous target');
  surface.restore();submit(make(a,7));submit(make(b,10));state.errorCode=1282;assert.throws(()=>surface.submit(make(a,7)),/Analytic GPU error/);state.errorCode=0;const errorBefore=stages();submit(make(a,7));assert.equal(stages(),errorBefore+1,'a prior GL error invalidates cached target');
 }finally{surface.dispose();}
});

test('first packed preview creates invisible atlas in preflight and only validates real direct draw after fence completion; failures reuse original fill',async()=>{
 const prior=globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW;globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW=true;
 function first(n){const f=frame(3,2,n);f.context.camera=createGlobeCamera({center:[15,12],zoom:1.23},{width:3,height:2});f.gpuAtlas={vector:true,atlas:{rows:new Float32Array(4),certificate:{},requestPackedStrokePlan(){},day:'2026-12-25'},palette:new Uint8Array(16).fill(n),ownerMeta:{meta:new Uint8Array(4),roles:new Uint8Array(4)}};return f;}
 try{
  const {surface,state,log,canvas}=fixture({fence:true,vector:true,cold:true}),f=first(7);await surface.preflightVectorStrokes(f.gpuAtlas,f.context,{});assert.equal(log.filter(r=>r[0]==='atlas-create').length,1);assert(log.some(r=>r[0]==='preflight'));assert(!log.some(r=>r[0]==='bind'));assert.equal(canvas.__pandoDrawCamera,null);
  surface.submit(f);assert.equal(log.filter(r=>r[0]==='cold-stroke').length,1);assert.equal(log.filter(r=>r[0]==='stage').length,1);assert(!log.some(r=>r[0]==='cold-complete'));assert.equal(surface.canBeginFrame(),false);state.fenceReady=true;assert(surface.canBeginFrame());assert.deepEqual(log.filter(r=>r[0]==='cold-complete'),[['cold-complete',true,false]]);assert.deepEqual(state.display,new Uint8Array(16).fill(7));surface.dispose();
  for(const kind of ['failCold','fail']){
   const {surface,state,log}=fixture({fence:true,vector:true,cold:true}),f=first(9);await surface.preflightVectorStrokes(f.gpuAtlas,f.context,{});state[kind]=true;assert.equal(surface.submit(f).status,'presented');assert.equal(log.filter(r=>r[0]==='cold-stroke').length,1);assert.deepEqual(log.filter(r=>r[0]==='cold-complete'),[['cold-complete',false,true]]);assert.deepEqual(state.display,new Uint8Array(16).fill(9));state.fenceReady=true;assert(surface.canBeginFrame());assert.equal(log.filter(r=>r[0]==='cold-complete').length,1);surface.dispose();
  }
  const {surface:s2,state:st2,log:l2}=fixture({fence:true,vector:true,cold:true}),f2=first(3);await s2.preflightVectorStrokes(f2.gpuAtlas,f2.context,{});s2.submit(f2);st2.errorCode=1282;st2.fenceReady=true;assert.throws(()=>s2.canBeginFrame(),/GPU error/);assert.deepEqual(l2.filter(r=>r[0]==='cold-complete'),[['cold-complete',false,true]]);s2.dispose();
 }finally{if(prior===undefined)delete globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW;else globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW=prior;}
});

test('completed same-pose direct frame ignores invisible label invalidation but redraws visible labels and idle quality',()=>{
 const {surface,state,log,canvas}=fixture({fence:true,vector:true}),camera=createGlobeCamera({center:[15,12],zoom:3.428},{width:3,height:2}),sourceDigest='a'.repeat(64),atlas={day:'1924-12-31',sourceDigest,rows:new Float32Array(4),territory:[{}],physical:[{}],certificate:{}};
 const style={revision:1,borders:true,lakes:true,water:new Map(),backgroundRGBA:[0,0,0,255],strokeStyles:{country:{rgba:[0,0,0,255],width:1,alpha:1}},strokeRoleStyles:[]};
 const make=(overrides={})=>({poseKey:'same',context:{camera,width:3,height:2,viewportWidth:3,viewportHeight:2,dpr:1,day:atlas.day,sourceDigest,generation:1,contextRevision:0,labelFree:false,moving:true,fastPaint:false,style,...overrides},gpuAtlas:{vector:true,atlas,palette:new Uint8Array(16).fill(7),ownerMeta:{meta:new Uint8Array(4),roles:new Uint8Array(4)}}});
 const count=kind=>log.filter(x=>x[0]===kind).length;
 const complete=()=>{state.fenceReady=true;assert(surface.canBeginFrame());};
 const submit=f=>{state.fenceReady=false;return surface.submit(f);};
 try{
  submit(make());complete();const h=()=>null;state.labelHit=h;
  const labelRevision=make({labelRevision:1});surface.prepareLabels(labelRevision.context,{poseKey:'same'});
  assert.equal(submit(labelRevision).labelHit,h);assert.equal(count('stage'),1);assert.equal(count('stroke'),1);assert.equal(count('display'),1);assert.equal(state.fences,1);assert.equal(state.targetAllocations,1);assert.equal(canvas.__pandoCompletedCamera,camera.view);assert.equal(surface.stats().displayedFrameNoops,1);
  state.labelDrawCalls=1;submit(make({labelRevision:2}));complete();assert.equal(count('stage'),2);
  state.labelDrawCalls=0;submit(make({labelRevision:3}));complete();assert.equal(count('stage'),3,'cannot erase visible labels with noop');
  submit(make({moving:false,fastPaint:true}));assert.equal(count('stage'),3,'same effective motion quality');assert.equal(state.fences,3);
  submit(make({moving:false}));complete();assert.equal(count('stage'),4,'idle AA refinement must draw');
  const changed=make({moving:false});changed.gpuAtlas.palette[0]=8;submit(changed);complete();assert.equal(count('stage'),5,'paint bytes changed');
  submit(changed);assert.equal(count('stage'),5,'identical completed frame');assert.equal(state.fences,5);
  const other=make({moving:false});other.gpuAtlas.atlas={...atlas,certificate:{}};submit(other);complete();assert.equal(count('stage'),6,'certificate changed');
  const changedStyle=make({moving:false,style:{...style,revision:2}});submit(changedStyle);complete();assert.equal(count('stage'),7,'style revision changed');
  submit(changedStyle);assert.equal(count('stage'),7);
  state.errorCode=1282;assert.throws(()=>surface.submit(changedStyle),/GPU error/);state.errorCode=0;
  submit(changedStyle);complete();assert.equal(count('stage'),8,'GL error invalidates noop');
  submit(make({moving:false}));const before=count('stage');submit(make({moving:false}));assert.equal(count('stage'),before+1,'pending fence cannot noop');complete();
 }finally{surface.dispose();}
});
