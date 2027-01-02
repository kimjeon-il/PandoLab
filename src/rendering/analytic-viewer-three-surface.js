// Production surface candidate. In App src/rendering, imports below are ./...
import {createThreeAnalyticRasterSurface} from './three-analytic-raster-surface.js';
import {createThreeAnalyticWorldAtlasSurface} from './three-analytic-world-atlas-surface.js';
import {createThreeGlobeLabels} from './three-globe-labels.js';
import {createGlobeGpuFrameBudget} from './globe-gpu-frame-budget.js';
import {createGlobeGpuPreparation} from './globe-gpu-resources.js';
import {createGlobeRangeCuller} from './globe-spatial-partition.js';
import {GLOBE_FIELD_OF_VIEW} from './globe-camera.js';
import {PLACE_LIMITS} from '../document/place-limits.js';
import {renderCacheBudget} from './render-cache-budget.js';

export function createAnalyticViewerThreeSurface(THREE,{canvas,context,palette,residency,workScheduler,
 cacheBudget=renderCacheBudget(),onBeforeResize=()=>{},onLabelReady=()=>{},onLabelError=()=>{},onRestoreNeeded=()=>{},
 createRenderer=(o)=>new THREE.WebGLRenderer(o),createLabels=createThreeGlobeLabels,
 createGpuPreparation=createGlobeGpuPreparation,createGpuBudget=createGlobeGpuFrameBudget,createWorldAtlas=createThreeAnalyticWorldAtlasSurface,
 setFenceTimer=setTimeout,clearFenceTimer=clearTimeout}){
 const renderer=createRenderer({canvas,context}),scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(GLOBE_FIELD_OF_VIEW,1),
 copyScene=new THREE.Scene(),viewport={value:new THREE.Vector2()},raster=createThreeAnalyticRasterSurface(THREE,{scene});
 const gpuFrameBudget=createGpuBudget({totalRenderBytes:cacheBudget.totalRenderBytes});
 const gpuPreparation=createGpuPreparation(THREE,{renderer,camera,gpuFrameBudget});
 let pixelRatio=1,accepted=null,scratch=null,scratchReuse=null,colorTargetReuses=0,displayedFrameNoops=0,closed=false,sequence=0,worldAtlas=null,flight=null,preparedContext=null,completedCamera=null;
 let lastMotion=null,firstInputAt=null;
 function beginGesture(){firstInputAt=performance.now();lastMotion=null;}
 const cadence={firstCompletedMs:null,completedCameraChanges:0,gestureFrames:0,gestureGapsOver100ms:0,maxGestureGapMs:0,submitted:0,completed:0,busyDeferrals:0,timedFlights:0,totalFlightMs:0,maxFlightMs:0,errorChecks:0,errorCheckMs:0,maxErrorCheckMs:0,labelPreparations:0,duplicateLabelPreparationsAvoided:0};
 const syncGl=renderer.getContext?.(),profileGpu=globalThis.__PANDOLAB_GPU_PROFILE__===true;let stageFences=[],lastStagePoll=-Infinity,fenceTimer=null,lastFencePoll=-Infinity,asyncFlightError=null;
 const canFence=typeof syncGl?.fenceSync==='function'&&typeof syncGl?.clientWaitSync==='function'&&typeof syncGl?.deleteSync==='function';
 function clearFlight(){if(fenceTimer!==null){clearFenceTimer(fenceTimer);fenceTimer=null;}if(flight){syncGl.deleteSync(flight.sync);flight=null;}for(const row of stageFences)syncGl.deleteSync(row.sync);stageFences=[];}
 function markStage(name,started){if(!profileGpu||!canFence)return;const sync=syncGl.fenceSync(syncGl.SYNC_GPU_COMMANDS_COMPLETE,0);if(sync){stageFences.push({name,started,sync});(cadence.stages??={})[name]={pending:true};}}
 function pollStages(force=false){if(!profileGpu||(!force&&performance.now()-lastStagePoll<32))return;lastStagePoll=performance.now();
  for(const row of stageFences){const status=syncGl.clientWaitSync(row.sync,0,0);if(status!==syncGl.TIMEOUT_EXPIRED){syncGl.deleteSync(row.sync);cadence.stages[row.name]={pending:false,waitMs:Math.max(0,performance.now()-row.started),status};row.done=true;}}
  stageFences=stageFences.filter(row=>!row.done);
 }
 function pollFlight(){if(!flight||!canFence)return true;lastFencePoll=performance.now();if(syncGl.isContextLost?.()){invalidateReusableTargets();clearFlight();return false;}const elapsed=Math.max(0,performance.now()-flight.started),result=syncGl.clientWaitSync(flight.sync,0,0);if(result===syncGl.TIMEOUT_EXPIRED){cadence.busyDeferrals++;flight.waited=true;pollStages();return false;}if(result===syncGl.WAIT_FAILED){invalidateReusableTargets();clearFlight();throw Error('Analytic GPU frame synchronization failed');}cadence.completed++;if(flight.waited||elapsed<=100){cadence.timedFlights++;cadence.totalFlightMs+=elapsed;cadence.maxFlightMs=Math.max(cadence.maxFlightMs,elapsed);gpuFrameBudget.noteFrame?.({frameId:flight.sequence,durationMs:elapsed,painted:true,moving:flight.moving});}const {deferredValidation,camera:finishedCamera,slot,moving}=flight;pollStages(true);clearFlight();if(deferredValidation)check();if(slot)slot.completed=true;
  cadence.firstCompletedMs??=lastFencePoll;
  const v=finishedCamera,old=completedCamera;
  if(old&&v&&(v.zoom!==old.zoom||v.center?.[0]!==old.center?.[0]||v.center?.[1]!==old.center?.[1]||v.bearing!==old.bearing||v.pitch!==old.pitch||v.roll!==old.roll)){
   cadence.completedCameraChanges++;
   if(moving){
    if(firstInputAt!==null){
     cadence.lastInputToGpuMs=lastFencePoll-firstInputAt;
     cadence.maxInputToGpuMs=Math.max(cadence.maxInputToGpuMs??0,cadence.lastInputToGpuMs);
     firstInputAt=null;
    }
    cadence.gestureFrames++;
    if(lastMotion!==null){
     const gap=lastFencePoll-lastMotion;
     cadence.maxGestureGapMs=Math.max(cadence.maxGestureGapMs,gap);
     if(gap>=100)cadence.gestureGapsOver100ms++;
    }
    lastMotion=lastFencePoll;
   }
  }
  if(!moving)lastMotion=null;
  completedCamera=finishedCamera;return true;}
 // The last submitted pose may have no further input or invalidation while
 // fingers are still down. A completed GPU command must be observed even
 // then. Reuse the same nonblocking fence check; skip redundant polling
 // when the normal navigation scheduler has recently checked it.
 function pollOutstandingFrame(){
  fenceTimer=null;if(closed||!flight)return;
  try{if(performance.now()-lastFencePoll>=(firstInputAt!==null?4:12))pollFlight();}
  catch(error){asyncFlightError=error;onRestoreNeeded(error);return;}
  if(flight)fenceTimer=setFenceTimer(pollOutstandingFrame,firstInputAt!==null?6:16);
 }
 function canBeginFrame(){if(asyncFlightError){const error=asyncFlightError;asyncFlightError=null;throw error;}return pollFlight();}
 function canCaptureRecoveryFrame(){
  if(!flight||!canFence)return true;if(syncGl.isContextLost?.())return false;
  const status=syncGl.clientWaitSync(flight.sync,0,0);return status===syncGl.ALREADY_SIGNALED||status===syncGl.CONDITION_SATISFIED;
 }
 function noteFlight(c,started=performance.now(),deferredValidation=false,slot=null){if(!canFence){completedCamera=c.camera.view;return;}if(flight){syncGl.deleteSync(flight.sync);flight=null;}const sync=syncGl.fenceSync(syncGl.SYNC_GPU_COMMANDS_COMPLETE,0);if(!sync)throw Error('Analytic GPU frame synchronization unavailable');flight={sync,started,sequence,moving:!!c.moving,waited:false,deferredValidation,camera:c.camera.view,slot};cadence.submitted++;syncGl.flush?.();lastFencePoll=-Infinity;if(fenceTimer!==null)clearFenceTimer(fenceTimer);fenceTimer=setFenceTimer(pollOutstandingFrame,firstInputAt!==null?6:16);}
 const supportsAtlas=typeof THREE.Vector3==='function'&&renderer.capabilities.maxTextureSize>=2048;
 function ensureWorldAtlas(){return worldAtlas??=createWorldAtlas(THREE,{scene,renderer,maxTextureSize:renderer.capabilities.maxTextureSize,residency,detailCacheBytes:cacheBudget.totalRenderBytes>=200*1024*1024?32*1024*1024:16*1024*1024,strokeResidentBytes:Math.floor(cacheBudget.vectorGpuBytes*.42),vectorCacheBytes:cacheBudget.vectorGpuBytes});}
 function preflightVectorStrokes(g,c,args){
  if(!supportsAtlas)return;
  const atlas=ensureWorldAtlas();
  const done=Promise.all([warmPrograms,atlas.preflightVectorStrokes(g,c,args)]);
  if(!args?.initial)return done;
  return done.then(()=>{args.signal.throwIfAborted();atlas.uploadInitialWorld(g.atlas,camera);});
 }
 const halfFloat=!!renderer.extensions?.has?.('EXT_color_buffer_float'),targetBytes=halfFloat?8:4;
 // Label layout's DPR is the requested display DPR, not the still-preserved
 // drawing buffer's DPR. Bind real methods to the actual renderer instance.
 const labelRenderer=new Proxy(renderer,{get(target,key){if(key==='getPixelRatio')return()=>pixelRatio;const v=Reflect.get(target,key,target);return typeof v==='function'?v.bind(target):v;}});
 const labels=createLabels(THREE,{scene,renderer:labelRenderer,palette:palette.labels,capacity:PLACE_LIMITS.layoutCandidates,maxTextureSize:renderer.capabilities.maxTextureSize,viewport,byteBudget:cacheBudget.labelAtlasBytes,residency,workScheduler,gpuFrameBudget,gpuPreparation,onReady:onLabelReady,onError:onLabelError});
 renderer.debug.onShaderError=(gl,p,v,f)=>{throw Error([gl.getProgramInfoLog(p),gl.getShaderInfoLog(v),gl.getShaderInfoLog(f)].filter(Boolean).join('\n'))};
 const geo=new THREE.BufferGeometry();geo.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]),3));
 const copy=new THREE.ShaderMaterial({uniforms:{image:{value:null}},depthTest:false,depthWrite:false,toneMapped:false,transparent:false,
 vertexShader:'varying vec2 uvCopy;void main(){uvCopy=(position.xy+1.0)*0.5;gl_Position=vec4(position.xy,0.,1.);}',
 fragmentShader:'uniform sampler2D image;varying vec2 uvCopy;void main(){gl_FragColor=texture2D(image,uvCopy);\n#include <colorspace_fragment>\n}'});
 const image=new THREE.Mesh(geo,copy);image.frustumCulled=false;copyScene.add(image);
 function createColorTarget(width,height){
  const target=new THREE.WebGLRenderTarget(width,height,{depthBuffer:false,stencilBuffer:false,type:halfFloat?THREE.HalfFloatType:THREE.UnsignedByteType,minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter});
  target.texture.colorSpace=THREE.LinearSRGBColorSpace;
  return target;
 }
 function preparePrograms(){
  if(!supportsAtlas||!renderer.compileAsync||!ensureWorldAtlas().warmScene)return null;
  // Three selects a different output transform for a render target and the
  // canvas. compileAsync links synchronously and polls readiness afterwards.
  const previous=renderer.getRenderTarget(),target=createColorTarget(1,1);
  try{
   renderer.setRenderTarget(target);
   const fill=renderer.compileAsync(worldAtlas.warmScene,camera);
   renderer.setRenderTarget(null);
   const programs=Promise.all([fill,renderer.compileAsync(copyScene,camera)]);
   programs.catch(()=>{}); // preflight awaits and propagates the same error
   return programs;
  }finally{
   renderer.setRenderTarget(previous);
   target.dispose();
  }
 }
 let warmPrograms=preparePrograms();
 const key={};
 // Two full-size color targets + raster texture + default framebuffer
 // conservative 12 bytes/pixel. Keep both targets counted until disposed.
 function bytes(slot){return slot?slot.width*slot.height*targetBytes:0}
 function updateCharge(){const n=bytes(accepted?.target)+bytes(scratch)+(accepted?.reuse?.bytes??0)+(scratchReuse?.bytes??0)+ (accepted?accepted.width*accepted.height*4:0);if(n)residency?.set(key,{protected:true,extraBytes:n});else residency?.remove(key);}
 function invalidateReusableTargets(keepMask=false){if(!keepMask)worldAtlas?.invalidateStrokeMask();scratchReuse=null;if(accepted)accepted.reuse=null;}
 function checkContext(){if(renderer.getContext?.()?.isContextLost?.()){invalidateReusableTargets();throw Error('Analytic WebGL context lost');}}
 function check(){checkContext();const gl=renderer.getContext?.(),t=performance.now(),code=gl?.getError?.(),elapsed=performance.now()-t;cadence.errorChecks++;cadence.errorCheckMs+=elapsed;cadence.maxErrorCheckMs=Math.max(cadence.maxErrorCheckMs,elapsed);if(code!==undefined&&code!==gl.NO_ERROR){invalidateReusableTargets();throw Error('Analytic GPU error '+code);}}
 function dimensions(c){return {width:c.width,height:c.height};}
 function configure(c){pixelRatio=Math.min(c.width/c.viewportWidth,c.height/c.viewportHeight);viewport.value.set(c.viewportWidth,c.viewportHeight);const f=c.camera.frame;
 camera.near=f.distance*.01;camera.far=f.distance+4;camera.setViewOffset(c.viewportWidth,c.viewportHeight,c.viewportWidth/2-f.center[0],c.viewportHeight/2-f.center[1],c.viewportWidth,c.viewportHeight);}
 function setPalette(next){if(accepted)invalidateReusableTargets(true);palette=next;labels.setPalette(next.labels);renderer.setClearColor(next.background);}
 function prepareLabels(c,{poseKey,signal}={}){if(signal?.aborted)throw new DOMException('superseded','AbortError');
 configure(c);gpuFrameBudget.beginFrame(++sequence,{moving:!!c.moving,startedAt:performance.now()});preparedContext=c;cadence.labelPreparations++;const complete=labels.update(c.camera,c.viewportWidth,c.viewportHeight,createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,0),false,Infinity,{moving:!!c.moving});
 // Labels remain optional like existing Viewer. Required initial labels
 // must be separately gated by the host's label/font readiness policy.
 return {status:'ready',poseKey,hit:labels.hitSnapshot(),complete};}
 function drawCopy(slot,validate=true){renderer.setRenderTarget(null);copy.uniforms.image.value=slot.target.texture;renderer.render(copyScene,camera);if(validate)check();else checkContext();}
 function preserve(){if(!accepted)return false;try{drawCopy(accepted);return true;}catch(error){onRestoreNeeded(error);return false;}}
 // Only the previous fully rendered native-resolution screen may be
 // reused. Semantic paint comparison is independent of date-admission
 // revisions, but every shader input and immutable source identity is
 // required. No label geometry or in-progress GPU image is cached.
 function reuseInputs(next,plan){
  const c=next.context,g=next.gpuAtlas,a=g?.atlas,style=c.style;
  if(!canFence||typeof WeakRef!=='function'||!plan||!g?.vector||!next.poseKey||labels.drawCalls?.()!==0||c.width!==Math.floor(c.viewportWidth*c.dpr)||c.height!==Math.floor(c.viewportHeight*c.dpr)||!(style?.water instanceof Map)||!(g.palette instanceof Uint8Array)||!(g.ownerMeta?.meta instanceof Uint8Array)||!(g.ownerMeta?.roles instanceof Float32Array))return null;
  const refs=[a.pagedRows??a.rows,a.territory,a.physical,a.certificate??null,plan];if(refs.some(x=>x!==null&&(typeof x!=='object'||!x)))return null;
  try{const key=JSON.stringify([next.poseKey,!!(c.moving||c.fastPaint),c.day,c.sourceDigest,c.generation,c.contextRevision,c.width,c.height,c.viewportWidth,c.viewportHeight,c.dpr,c.camera.view,c.camera.frame.center,c.camera.frame.eye,c.camera.frame.right,c.camera.frame.up,c.camera.frame.forward,c.camera.frame.focal,c.camera.frame.distance,a.day,a.sourceDigest,a.rootCount,style.backgroundRGBA,style.landRGBA,style.oceanRGBA,style.borderRGBA,style.borders,style.lakes,style.strokeStyles,style.strokeRoleStyles,[...style.water].map(([id,v])=>[id,!!v.visible,!!v.builtin])]);
   return{key,refs,arrays:[g.palette,g.ownerMeta.meta,g.ownerMeta.roles],previousEligible:c.labelFree===true&&!c.moving&&!c.fastPaint,styleRevision:style.revision};
  }catch{return null;}
 }
 function sameReuse(old,input){return !!old&&!!input&&old.key===input.key&&old.refs.every((r,i)=>r===null?input.refs[i]===null:r.deref()===input.refs[i])&&old.arrays.every((a,i)=>a.length===input.arrays[i].length&&a.every((v,j)=>v===input.arrays[i][j]));}
 function retainReuse(input){if(!input)return null;const bytes=input.arrays.reduce((n,a)=>n+a.byteLength,0)+input.key.length*2;
  // Only a small, charged signature is retained for the displayed-frame
  // optimization. The existing previous-date cache retains its own policy.
  if(!input.previousEligible&&bytes>1024*1024)return null;
  const arrays=input.arrays.map(a=>a.slice());return{key:input.key,refs:input.refs.map(x=>x===null?null:new WeakRef(x)),arrays,bytes,previousEligible:input.previousEligible,styleRevision:input.styleRevision};}
 function submit(next){if(closed)throw Error('Analytic surface disposed');
 const c=next.context,d=dimensions(c),limit=renderer.capabilities.maxTextureSize,area=d.width*d.height;
 if(d.width>limit||d.height>limit||area*(12+2*targetBytes)>cacheBudget.totalRenderBytes)throw Error('Analytic target exceeds GPU admission');
 // Account for different old/new dimensions, not only today's frame.
 const projected=area*(12+targetBytes)+bytes(accepted?.target)+(next.rgba?.byteLength??0);
 if(projected>cacheBudget.totalRenderBytes)throw Error('Analytic target coexistence exceeds budget');
 // Steady camera-only frames (including the settled frame) do not need three driver round
 // trips. Context loss is still checked; GL errors are read once after the
 // actual frame fence completes, before the next navigation frame begins.
 // New resources, resize, first frame, and unfenced draws retain
 // immediate error checks and rollback.
 const resourceRows=next.gpuAtlas?.atlas?.pagedRows??next.gpuAtlas?.atlas?.rows,resourcePalette=next.gpuAtlas?.palette,resourceOwners=next.gpuAtlas?.ownerMeta;
 const deferValidation=!!(canFence&&accepted&&accepted.width===d.width&&accepted.height===d.height&&accepted.cssWidth===c.viewportWidth&&accepted.cssHeight===c.viewportHeight&&accepted.dpr===c.dpr&&accepted.resourceRows===resourceRows&&accepted.resourcePalette===resourcePalette&&accepted.resourceOwners===resourceOwners);
 if(deferValidation)checkContext();else check();const alreadyPrepared=preparedContext===c;preparedContext=null;if(!alreadyPrepared){configure(c);gpuFrameBudget.beginFrame(++sequence,{moving:!!c.moving,startedAt:performance.now()});}
 const old=accepted;let target=null,labelsPrepared=false,labelHit;
 const sameViewport=old&&old.width===d.width&&old.height===d.height&&old.cssWidth===c.viewportWidth&&old.cssHeight===c.viewportHeight&&old.dpr===c.dpr;
 const canStroke=!!next.gpuAtlas;
 if(next.gpuAtlas?.vector&&projected+area*4>cacheBudget.totalRenderBytes)throw Error('Exact stroke target exceeds budget');
 function prepareSubmissionLabels(){
  // Reconfigure same exact pose; async SDF readiness may have advanced.
  if(!alreadyPrepared){cadence.labelPreparations++;labels.update(c.camera,c.viewportWidth,c.viewportHeight,createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,0),false,Infinity,{moving:!!c.moving});}else cadence.duplicateLabelPreparationsAvoided++;
  // A GPU budget deferral has no worker completion to wake a stationary
  // camera. Publish only drawable hits and retry with the next frame budget.
  if(!labels.flushUploads()&&!c.moving)onLabelReady();
  labelHit=labels.hitSnapshot();labelsPrepared=true;
 }
 try{
  // The accepted canvas already displays this exact completed direct frame.
  // A label-readiness notification may have changed neither pixels nor
  // effective AA. Check fresh drawable labels and the still-bound plan
  // before touching GPU bindings or the default canvas.
  if(sameViewport&&old.completed&&old.reuse&&old.poseKey===next.poseKey&&old.resourceRows===resourceRows&&!flight&&!asyncFlightError&&canStroke&&worldAtlas){
   prepareSubmissionLabels();
   const same=reuseInputs(next,worldAtlas.directStrokeIdentity?.(c));
   if(sameReuse(old.reuse,same)&&old.reuse.styleRevision===same.styleRevision){
    check();old.camera=c.camera;if(!same.previousEligible)old.reuse.previousEligible=false;completedCamera=c.camera.view;displayedFrameNoops++;return {status:'presented',labelHit};
   }
  }
  if(!scratch||scratch.width!==d.width||scratch.height!==d.height){scratchReuse=null;scratch?.dispose();scratch=createColorTarget(d.width,d.height);}
  updateCharge();target=scratch;
  if(next.gpuAtlas){if(!supportsAtlas)throw Error('GPU atlas unavailable');raster.hide();ensureWorldAtlas();worldAtlas.present(next.gpuAtlas,c);}else{worldAtlas?.hide();raster.present({status:'ready',width:c.width,height:c.height,contextRevision:c.contextRevision},next.rgba);}
  if(!labelsPrepared)prepareSubmissionLabels();
  const drawStarted=performance.now(),input=canStroke?reuseInputs(next,worldAtlas.directStrokeIdentity?.(c)):null;
  const reused=!!sameViewport&&!flight&&scratchReuse?.previousEligible&&input?.previousEligible&&sameReuse(scratchReuse,input);let drawnDirect=false;const priorReuse=scratchReuse;scratchReuse=null;
  if(!reused){
    if(canStroke)drawnDirect=worldAtlas.renderStrokes(renderer,c,camera);
    if(c.moving)markStage('stroke-mask',drawStarted);renderer.setRenderTarget(target);renderer.render(scene,camera);if(c.moving)markStage('fill-labels',drawStarted);if(deferValidation)checkContext();else check();
  }

  renderer.setRenderTarget(null);
  if(!old||old.width!==d.width||old.height!==d.height||old.cssWidth!==c.viewportWidth||old.cssHeight!==c.viewportHeight||old.dpr!==c.dpr){onBeforeResize(old);renderer.setDrawingBufferSize(d.width,d.height,1);}
  const published={target,poseKey:next.poseKey,width:c.width,height:c.height,cssWidth:c.viewportWidth,cssHeight:c.viewportHeight,dpr:c.dpr,camera:c.camera,resourceRows,resourcePalette,resourceOwners,completed:false,reuse:reused?priorReuse:drawnDirect?retainReuse(input):null};
  drawCopy(published,!deferValidation);if(c.moving)markStage('canvas-copy',drawStarted);noteFlight(c,drawStarted,deferValidation,published);accepted=published;scratch=old?.target??null;scratchReuse=sameViewport&&old.completed&&old.reuse?.previousEligible?old.reuse:null;if(reused)colorTargetReuses++;updateCharge();
  return {status:'presented',labelHit};
 }catch(error){invalidateReusableTargets();if(profileGpu){for(const row of stageFences)syncGl.deleteSync(row.sync);stageFences=[];}renderer.setRenderTarget(null);
  if(old){try{renderer.setDrawingBufferSize(old.width,old.height,1);drawCopy(old)}catch(cause){onRestoreNeeded(cause)}}
  throw error;
 }}
 Object.defineProperty(canvas,'__pandoDrawCamera',{configurable:true,get:()=>accepted?.camera.view??null});
 Object.defineProperty(canvas,'__pandoCompletedCamera',{configurable:true,get:()=>completedCamera});
 setPalette(palette);
 // Three reinitializes its GL resource registry on context restoration.
 // Release old handles while their context is still lost.
 function releaseDeviceResources(){
  worldAtlas?.reset();
  geo.dispose();
  accepted?.target.dispose();scratch?.dispose();accepted=null;scratch=null;
  gpuPreparation.restore();updateCharge();
 }
 return Object.freeze({renderer,labels,prepareLabels,preflightVectorStrokes,beginGesture,submit,preserve,setPalette,supportsAtlas,canBeginFrame,canCaptureRecoveryFrame,abandonFrameFence(){invalidateReusableTargets();if(fenceTimer!==null){clearFenceTimer(fenceTimer);fenceTimer=null;}flight=null;asyncFlightError=null;preparedContext=null;completedCamera=null;releaseDeviceResources();},restore(){invalidateReusableTargets();asyncFlightError=null;preparedContext=null;completedCamera=null;clearFlight();if(accepted||scratch)releaseDeviceResources();warmPrograms=preparePrograms();labels.restoreTextures();},stats:()=>({analyticRaster:true,legacyCountryMeshes:0,gpuAtlas:worldAtlas?.stats(),colorTargetBytes:bytes(accepted?.target)+bytes(scratch),colorTargetReuses,displayedFrameNoops,gpuPreparation:gpuPreparation.stats(),labelCache:labels.cacheStats?.(),gpuCadence:{...cadence,pending:!!flight}}),
 dispose(){if(closed)return;closed=true;invalidateReusableTargets();clearFlight();labels.dispose();raster.dispose();worldAtlas?.dispose();gpuPreparation.dispose();scratch?.dispose();accepted?.target.dispose();accepted=null;scratch=null;residency?.remove(key);copyScene.remove(image);geo.dispose();copy.dispose();delete canvas.__pandoDrawCamera;delete canvas.__pandoCompletedCamera;renderer.dispose();}});
}
