import test from 'node:test';import assert from 'node:assert/strict';import {createAnalyticViewerThreeSurface} from '../../../src/rendering/analytic-viewer-three-surface.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
function fixture({fence=false,fenceTimers=null}={}){
 const log=[],state={target:null,display:null,fail:false,failCopy:false,disposed:0,fenceReady:false,fences:0,deletedFences:0,waits:0,getErrors:0,errorCode:0};let nextId=0;
 class Scene{constructor(){this.rows=[]}add(v){this.rows.push(v)}remove(v){this.rows=this.rows.filter(x=>x!==v)}}
 class BufferGeometry{setAttribute(){}dispose(){}}class BufferAttribute{}class ShaderMaterial{constructor(v){Object.assign(this,v)}dispose(){}}
 class Mesh{constructor(g,m){this.geometry=g;this.material=m}}
 class Vector2{set(x,y){this.x=x;this.y=y}}
 class Camera{setViewOffset(){}}
 class DataTexture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}
 class Target{constructor(width,height){this.id=++nextId;this.width=width;this.height=height;this.texture={id:this.id}}dispose(){state.disposed++}}
 const THREE={Scene,BufferGeometry,BufferAttribute,ShaderMaterial,Mesh,Vector2,PerspectiveCamera:Camera,DataTexture,WebGLRenderTarget:Target,RGBAFormat:1,UnsignedByteType:2,HalfFloatType:3,NearestFilter:4,SRGBColorSpace:'srgb',LinearSRGBColorSpace:'linear'};
 const gl={NO_ERROR:0,getError:()=>{state.getErrors++;return state.errorCode},isContextLost:()=>false};if(fence)Object.assign(gl,{SYNC_GPU_COMMANDS_COMPLETE:1,ALREADY_SIGNALED:2,CONDITION_SATISFIED:3,TIMEOUT_EXPIRED:4,WAIT_FAILED:5,fenceSync(){state.fences++;return{serial:state.fences}},flush(){},clientWaitSync(){state.waits++;return state.fenceReady?2:4},deleteSync(){state.deletedFences++}});
 const renderer={capabilities:{maxTextureSize:4096},extensions:{has:()=>true},debug:{},setClearColor(){},getContext:()=>gl,setRenderTarget(t){state.target=t;log.push(['target',t?.id??null])},getRenderTarget:()=>state.target,
 setDrawingBufferSize(w,h,dpr){state.display=null;log.push(['resize',w,h,dpr])},render(scene){if(state.target){if(state.fail){state.fail=false;throw Error('stage failure')}state.target.texture.data=scene.rows[0].material.uniforms.rasterTexture.value.image.data.slice();log.push(['stage',state.target.id]);}else{if(state.failCopy){state.failCopy=false;throw Error('copy failure')}state.display=scene.rows[0].material.uniforms.image.value.data.slice();log.push(['display']);}},dispose(){}};
 const labels={setPalette(){},update:()=>true,hitSnapshot:()=>p=>p[0]===1?'label':null,flushUploads(){},restoreTextures(){},dispose(){}};
 const canvas={},residency={set(){},remove(){}};const surface=createAnalyticViewerThreeSurface(THREE,{canvas,context:gl,palette:{background:'#000',labels:{}},residency,cacheBudget:{totalRenderBytes:100000,labelAtlasBytes:4096},createRenderer:()=>renderer,createLabels:()=>labels,createGpuPreparation:()=>({stats:()=>({}),dispose(){},restore(){}}),createGpuBudget:()=>({beginFrame(){}}),...(fenceTimers??{})});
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
