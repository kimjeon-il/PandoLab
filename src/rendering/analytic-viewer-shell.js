// Analytic Viewer implementation: all provider contracts explicit; no old
// globePreview data/catalog/mesh or stroke packet imports. Scratch imports
// become ./... or ../... under App src/rendering.
import {sameStructuredValue} from '../runtime/structured-value.js';
import {createGlobeViewerInput} from '../map/globe-viewer-input.js';
import {globeFeatureBounds} from '../geometry/coordinate-bounds.js';
import {createGlobeCamera} from './globe-camera.js';
import {waitForStartupPhase} from '../runtime/reliability-core.js';
import {createMapPresentationSession} from './map-presentation-session.js';
import {createGlobePaintState} from './globe-paint-state.js';
import {createGlobeLabelContent} from './globe-label-content.js';
import {createGlobeLabelFont} from './globe-label-font.js';
import {createRenderingMetrics} from './rendering-metrics.js';
import {renderCacheBudget,createRenderResidencyBudget} from './render-cache-budget.js';
import {globeRenderPixelRatio,createGlobeFramePreservation,createGlobeAsyncFrameReadback} from './globe-frame-preservation.js';
import {COUNTRY_LABEL_MIN_ZOOM} from './label-layout.js';
import {PLACE_DISPLAY_ZOOM_FLOOR} from '../map/map-display-zoom.js';
import {temporalMonthEnd} from '../document/temporal.js';
import {createAnalyticViewerFrameAdapter,createAnalyticPaintPort} from './analytic-viewer-frame-adapter.js';
import {createAnalyticViewerThreeSurface} from './analytic-viewer-three-surface.js';
import {atlasSupportsDay} from './analytic-display-atlas.js';
import {historicRoleCoarseFits} from './analytic-vector-world-loader.js';

export function createAnalyticViewerRenderer(deps,{meta,initialCamera,presentMapPreparation,onMapPreparationStatus,readSafeInsets,onWorldFitChange=()=>{},onSettledCamera=()=>{},source,createSurface=createAnalyticViewerThreeSurface,makeInput=createGlobeViewerInput,loadThree=url=>import(url),navigationIdleMs=1800}){
 const state=deps.projectState.state,spec=meta.globeAnalytic;
 for(const name of ['prepareDated','preparePhysicalContext','admitCountry','openTerritory','preparePhysical','prepareStrokes','waterPaint','admitHydro','refForId','dispose'])if(typeof source?.[name]!=='function')throw Error('Analytic Viewer missing source '+name);
 if(!spec?.moduleUrl&& !meta.globePreview?.moduleUrl)throw Error('Analytic Viewer Three module not admitted');
 const budget=renderCacheBudget(),residency=createRenderResidencyBudget(budget.requiredSceneBytes,{standbyBudget:budget.totalRenderBytes}),metrics=createRenderingMetrics(),lifetime=new AbortController();
 const invalidate=reason=>deps.domains.renderingDomain.invalidateView(reason);
 let host,canvas,surface,adapter,paintPort,paint,labelContent,labelFont,framePreserver,admitted=null,pending=null,viewport,camera,lastFrame,firstRaster=null,acceptedRaster=null,loaded=false,ready=false,lost=false,disposed=false,error=null,viewportError=null,initialLoading=true,generation=0,contextRevision=0,labelRevision=0,physicalRevision=0,strokeRevision=0,sourceSequence=0,navigationEpoch=0,quality='medium',widthLimit=Infinity,heightLimit=Infinity;
 let phaseProbe=null;const profilePreparation=globalThis.__PANDOLAB_ANALYTIC_PHASE_DIAGNOSTIC__===true;
 let fastPaintRequested=false,paintRefineTimer=null,navigationPrefetch=null,navigationPrefetchAttempted=false,navigationPrefetchStarted=0,navigationPrefetchCancelled=0,navigationPrefetchFinished=0;let labelGroupsReady=null;let view={center:[15,12],zoom:2,bearing:0,pitch:0,roll:0},selection=null,interaction=null;
 const readyState=()=>({mapReady:ready&&!lost,status:error||viewportError?'error':ready?'ready':'loading'});
 const presentation=createMapPresentationSession({getGeneration:()=>generation,getContextRevision:()=>contextRevision,isDisposed:()=>disposed,getReadiness:readyState,invalidateFrame:invalidate,isProjectBlocked:()=>!!error,isRecoveryFrameAdmissible:()=>!lost,waitForCanonicalFrame:()=>presentation.waitForMapPresentation(generation)});
 let lastNotice=null;const notify=(status,label)=>{const p={status,label,mapReady:ready&&!lost,retry:status==='error'&&loaded&&!presentation.temporalPending()};const key=JSON.stringify([generation,p]);if(lastNotice===key)return;lastNotice=key;presentMapPreparation?.(p,{retry:retryMapPreparation});onMapPreparationStatus?.(p,generation);};
 // A final high-cost fill refinement must not queue behind every
 // pointer release or programmatic camera jump. Keep the same full
 // framebuffer and exact source-vector border pass during navigation;
 // restore full fill supersampling once the latest GPU frame is idle.
 function cancelPaintRefine(){if(paintRefineTimer!==null){clearTimeout(paintRefineTimer);paintRefineTimer=null;}}
 function requestPaintRefine(){
  cancelPaintRefine();if(!fastPaintRequested||disposed)return;
  paintRefineTimer=setTimeout(function refine(){
   paintRefineTimer=null;
   if(disposed||!fastPaintRequested||input.isMoving())return;
   if(lost||!ready||viewportError){fastPaintRequested=false;return;}
   if(adapter?.accepted()?.context.camera!==camera||!(surface?.canCaptureRecoveryFrame?.()??true)){
    paintRefineTimer=setTimeout(refine,100);return;
   }
   fastPaintRequested=false;invalidate('analytic-idle-fill-refine');
  },navigationIdleMs);
 }
 function cancelNavigationPrefetch({reset=false}={}){if(navigationPrefetch){navigationPrefetchCancelled++;navigationPrefetch.abort();}navigationPrefetch=null;if(reset)navigationPrefetchAttempted=false;}
 function prefetchNavigationIntent(){try{
  if(!loaded||lost||!ready||disposed||!viewport||!admitted||admitted.month!==currentMonth()||!source.prefetchNavigation)return;
  const intent=input.peekPinchIntent?.();if(!intent)return;
  // Avoid projecting every input sample while the same GPU frame is in
  // flight. The existing coarse limit is checked again on the real camera.
  const delta=intent.zoom-camera.view.zoom,raster=rasterSize(false),ctx={...raster,viewportWidth:viewport.width,viewportHeight:viewport.height,dpr:viewport.dpr};
  const estimate={...ctx,camera:{frame:{focal:camera.frame.focal,distance:camera.frame.distance/2**delta}}};
  if(delta<=0||historicRoleCoarseFits(estimate)){cancelNavigationPrefetch();return;}
  const accepted=adapter?.accepted();if(navigationPrefetchAttempted||!accepted?.gpuAtlas?.atlas?.certificate||accepted.context.day!==admitted.day||accepted.context.sourceDigest!==admitted.sourceDigest||accepted.context.generation!==generation)return;
  const projected=intent.project(),c={...ctx,camera:projected,day:admitted.day,sourceDigest:admitted.sourceDigest,generation,contextRevision,navigationEpoch};
  if(historicRoleCoarseFits(c))return;
  navigationPrefetchAttempted=true;navigationPrefetchStarted++;const controller=new AbortController();navigationPrefetch=controller;
  Promise.resolve().then(()=>source.prefetchNavigation(c,{signal:controller.signal,canAssemble:()=>!disposed&&!lost&&generation===c.generation&&contextRevision===c.contextRevision&&navigationEpoch===c.navigationEpoch&&!residency.isUnderPressure()})).catch(()=>{}).finally(()=>{if(navigationPrefetch===controller){navigationPrefetchFinished++;navigationPrefetch=null;}});
 }catch{cancelNavigationPrefetch();}}
 function noteNavigation(){if(!loaded)return;fastPaintRequested=true;requestPaintRefine();}
 const input=makeInput({
    readNorthUp:()=>deps.preferences.userPreferences.appearance.northUp,
    getCamera:()=>loaded&&!lost?camera:null,getPresentedCamera:()=>adapter?.canPickFrame()?adapter.accepted().context.camera:null,getViewport:()=>viewport,
 setCamera:(next,{invalidateFrame=true}={})=>{if(next!==camera){if(camera&&next.view.zoom<camera.view.zoom)cancelNavigationPrefetch();framePreserver?.cancelScheduled();noteNavigation();}camera=next;view=next.view;if(invalidateFrame)invalidate('analytic-camera');},invalidate,signal:lifetime.signal,beforeMovement:()=>framePreserver?.cancelScheduled(),
 onMovementStart:()=>{cancelNavigationPrefetch({reset:true});deps.domains.renderingDomain.beginInteraction('three-move');},
 onMovementEnd:()=>{requestPaintRefine();deps.domains.renderingDomain.endInteraction('three-move-end');}});
 const pixelRatio=(w,h)=>globeRenderPixelRatio(w,h,globalThis.devicePixelRatio??1,widthLimit,heightLimit);
 const rasterSize=initial=>{const gpuWorld=surface?.supportsAtlas&&(!!spec.vectorWorld||atlasSupportsDay(spec.displayAtlas,dayFor(currentMonth()))&&512*2**view.zoom/360*viewport.dpr<=64*1.5);const maxPixels=source.maxPixels??1024*1024,rasterBudget=gpuWorld?Math.min(3*1024*1024,Math.floor((budget.totalRenderBytes-40*1024*1024)/32)):initial?Math.min(maxPixels,source.initialMaxPixels??160000):maxPixels;
  const w=Math.floor(viewport.width*viewport.dpr),h=Math.floor(viewport.height*viewport.dpr),scale=Math.min(1,Math.sqrt(rasterBudget/(w*h)));
  return {width:Math.max(1,Math.floor(w*scale)),height:Math.max(1,Math.floor(h*scale))};};
 const currentMonth=()=>state.timelineCursor;
 const dayFor=month=>temporalMonthEnd(month).canonical;
 function attach(element){host=element;canvas=element.ownerDocument.createElement('canvas');canvas.style.cssText='display:block;width:100%;height:100%;touch-action:none;opacity:0';element.appendChild(canvas);input.attach(canvas);
  framePreserver=createGlobeFramePreservation({canvas,host,residency,maxBytes:Math.floor(budget.totalRenderBytes*.08),idleMs:6000,
   captureBitmap:createGlobeAsyncFrameReadback({readContext:()=>canvas.getContext('webgl2')}),
   // The analytic surface already retains the accepted offscreen color
   // target. Copy that exact target before an optional recovery readback;
   // never request a full scene render (or read a reused cleared buffer)
   // merely to refresh a recovery screenshot every short pause.
   requestCaptureFrame:()=>{const a=adapter?.accepted();if(a&&!input.isMoving()&&surface?.preserve()){framePreserver.observe(generation,lastFrame?.frameId,{moving:false,pose:a.poseKey});}},
   canCapture:()=>ready&&!lost&&!adapter?.isFramePreserved()&&!presentation.temporalPending()&&!input.isMoving()&&(surface?.canCaptureRecoveryFrame?.()??true)});
  canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();cancelNavigationPrefetch({reset:true});lost=true;surface?.abandonFrameFence?.();contextRevision++;ready=false;adapter?.preserveTemporalFrame();framePreserver.show(generation);input.onFrameUnavailable();notify('loading','그래픽 연결 복구 중');},{signal:lifetime.signal});
  canvas.addEventListener('webglcontextrestored',()=>setTimeout(()=>{if(!disposed&&lost){lost=false;contextRevision++;presentation.rebaseContext();surface?.restore?.();adapter?.retryMapPreparation();invalidate('analytic-context-restored');}},0),{signal:lifetime.signal});
 }
 function initialize(){if(pending)return pending;pending=(async()=>{notify('loading','지도 불러오는 중');globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('GPU · 화면 연결');const context=canvas.getContext('webgl2',{alpha:false,antialias:true});if(!context)throw Error('Analytic Viewer requires WebGL2');const dims=context.getParameter(context.MAX_VIEWPORT_DIMS),limit=context.getParameter(context.MAX_RENDERBUFFER_SIZE);if(dims&&limit){widthLimit=Math.min(dims[0],limit);heightLimit=Math.min(dims[1],limit);}
  const [THREE,restored]=await Promise.all([waitForStartupPhase(()=>loadThree(new URL(spec.moduleUrl??meta.globePreview.moduleUrl,canvas.ownerDocument.baseURI).href),{signal:lifetime.signal,code:'PL-GPU-MODULE-TIMEOUT',message:'그래픽 모듈 응답 시간 초과'}),initialCamera]);lifetime.signal.throwIfAborted();globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('MAP-SOURCE · 지도 자료 읽기');await source.initialize?.();lifetime.signal.throwIfAborted();
  const refs=source.refs,labelsBySlot=source.labelsBySlot,hydroSlots=source.hydroSlots;if(!Array.isArray(refs)||!labelsBySlot||!(hydroSlots instanceof Map))throw Error('Analytic source identity metadata missing');
  paint=createGlobePaintState({state,refs,hydroSlots,readPalette:()=>deps.preferences.mapPalette(),territorialColor:row=>deps.colorModel.territorialEntityColor(row),territorialReferenceColor:id=>deps.colorModel.territorialReferenceColor(id),objectRefVisible:ref=>deps.objectRefVisible(ref),highlightCandidates:()=>deps.highlightCandidates(),onPickingChanged:()=>{}});
  paintPort=createAnalyticPaintPort(THREE,{refs,readPalette:()=>deps.preferences.mapPalette()});
  labelContent=createGlobeLabelContent({state,refs,labelsBySlot,territorialName:(row,options)=>deps.objectPresentation.territorialEntityName(row,options),readPreferences:()=>deps.preferences.userPreferences,objectRefVisible:ref=>deps.objectRefVisible(ref),isLayerItemVisible:(group,id)=>deps.layerPresentation.isLayerItemVisible(group,id),placeLabelCandidates:options=>deps.countryLabelModel.placeLabelCandidates(options)});
  labelFont=createGlobeLabelFont({isDisposed:()=>disposed,labelContent,invalidate:reason=>{labelRevision++;invalidate(reason)},reportError:deps.feedback.reportOperationError});
  if(selection) {labelContent.setSelection(selection);paint.setSelection(selection)}if(interaction)paint.setInteractionStyle(interaction);
  const palette=paint.initializePalette();surface=createSurface(THREE,{canvas,context,palette,residency,cacheBudget:budget,onBeforeResize:()=>framePreserver.show(generation),onLabelReady:()=>{labelRevision++;invalidate('analytic-label-ready')},onStrokeReady:()=>{if(input.isMoving()){strokeRevision++;invalidate('analytic-stroke-ready')}},canPrepareStrokeGpu:submitted=>!input.isMoving()&&!fastPaintRequested&&submitted?.camera===camera,onLabelError:reportAncillaryError,onRestoreNeeded:()=>framePreserver.show(generation)});
  adapter=createAnalyticViewerFrameAdapter({openTerritory:source.openTerritory,preparePhysical:source.preparePhysical,prepareStrokes:source.prepareStrokes,prepareAtlas:source.prepareAtlas&& (async(c,args)=>{const probe=profilePreparation?{zoom:c.camera.view.zoom,sourceStart:performance.now(),sourceReady:null,strokeStart:null,strokeEnd:null}:null;if(probe)phaseProbe=probe;const result=await source.prepareAtlas(c,args);if(probe)probe.sourceReady=performance.now();args.signal?.throwIfAborted();if(result?.gpuAtlas?.vector)try{if(probe)probe.strokeStart=performance.now();await surface.preflightVectorStrokes?.(result.gpuAtlas,c,args);if(probe)probe.strokeEnd=performance.now();}catch(e){args.signal?.throwIfAborted();globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('stroke preflight unavailable: '+e.message);}args.signal?.throwIfAborted();return result;}),prepareDetailAtlas:source.prepareDetailAtlas,preferGpuAtlas:surface.supportsAtlas===true,prepareLabels:(c,args)=>surface.prepareLabels(c,args),
   submit:(next,before)=>surface.submit(next,before),preserve:()=>{surface.preserve();if(lost)framePreserver.show(generation)},onHold:e=>{viewportError=e;if(!ready)presentation.rejectMapPresentationWaiters(e);presentation.failTemporalPresentation(e);notify('error','현재 화면 준비 실패')},
   onAccepted:(next)=>{if(!next.reused)metrics.publish();source.acceptPhysical?.(next.physical);const first=!ready,full=rasterSize(false),refine=first&&(next.context.width!==full.width||next.context.height!==full.height);acceptedRaster={width:next.context.width,height:next.context.height};if(first)firstRaster=acceptedRaster;ready=true;viewportError=null;lastFrame=next.frame;canvas.style.removeProperty('opacity');framePreserver.hide();
   queueMicrotask(()=>{if(!disposed&&ready){notify('ready','');if(refine)invalidate('analytic-initial-refine');}});},
   invalidate,refForId:id=>source.refForId(id),admitHydro:source.admitHydro,readContext,presentation});
  verifyLayout();if(restored&&viewport)syncCameraFromState({...restored,zoom:Number.isFinite(restored.zoom)?restored.zoom:worldFit().zoom});else fitWorld();loaded=true;invalidate('analytic-initial');return true;})();pending.catch(failMapPreparation);return pending;}
 function verifyLayout(){if(!host)return;const width=host.clientWidth,height=host.clientHeight;if(!width||!height)return;const next={width,height,dpr:pixelRatio(width,height),...readSafeInsets()};if(viewport&&Object.keys(next).every(k=>viewport[k]===next[k]))return;cancelNavigationPrefetch({reset:true});navigationEpoch++;viewport=next;camera=createGlobeCamera(view,viewport);view=camera.view;input.resetFrameWait();}
 function syncCameraFromState(next=state.view){if(!viewport)return;const updated=createGlobeCamera({...view,...next,center:next.center??(next.globeRotation&&next.globeRotation.slice(0,2).map(v=>-v))??view.center},viewport);
  const v=updated.view;
  if(camera&&v.center[0]===view.center[0]&&v.center[1]===view.center[1]&&v.zoom===view.zoom&&v.bearing===view.bearing&&v.pitch===view.pitch&&v.roll===view.roll){cancelNavigationPrefetch({reset:true});return;}
  cancelNavigationPrefetch({reset:true});navigationEpoch++;framePreserver?.cancelScheduled();noteNavigation();input.resetFrameWait();camera=updated;view=camera.view;invalidate('analytic-camera');}
 function worldFit(){const{width,height,left=0,right=0,top=0,bottom=0}=viewport,focal=height*1.5,radius=Math.min(width-left-right,height-top-bottom)*.43,distance=Math.hypot(1,focal/Math.max(radius,1))-1;return {center:[15,12],zoom:Math.log2(2*Math.PI*focal/(512*distance)),bearing:0,pitch:0,roll:0}}
 function fitWorld(){if(!viewport)return false;syncCameraFromState(worldFit());onWorldFitChange();return true}
 function fitMapBounds([[west,south],[east,north]]){if(!viewport)return false;const w=east>=west?east-west:east+360-west,extent=Math.max(w,north-south);syncCameraFromState({center:[west+w/2,(south+north)/2],zoom:extent?Math.log2(Math.min(viewport.width,viewport.height)*.65*360/(512*extent)):view.zoom});return true;}
 async function prepareDatedTerritories(month,options={}){
  if(admitted?.day!==dayFor(month))cancelNavigationPrefetch({reset:true});const prefetchContext=camera&&viewport?{camera,...rasterSize(false),viewportWidth:viewport.width,viewportHeight:viewport.height,dpr:viewport.dpr}:null;
  return source.prepareDated(dayFor(month),{...options,prefetchContext});
 }
 async function preparePhysicalContext(month,options={}){return source.preparePhysicalContext(dayFor(month),options)}
 async function setTerritorialFeatures(rows,options={}){const seq=++sourceSequence,month=currentMonth(),epoch=generation;globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('COUNTRIES · 국가 자료 준비');const next=await metrics.track('country-admission',()=>source.admitCountry(rows,{...options,day:dayFor(month),generation:epoch}));if(disposed||seq!==sourceSequence||epoch!==generation||month!==currentMonth()||!next)return false;
  if(!next.sourceDigest||!next.key||!(next.features instanceof Map)||!(next.activeSlots instanceof Set)||!(next.activeSlotByKey instanceof Map)||typeof next.descendantsOf!=='function')throw Error('Analytic admitted country contract invalid');
  if(options.ticket!==undefined&&!presentation.acceptTemporalCountrySource(options.ticket,next.key))return false;
  if(options.ticket===undefined&&!lost&&!error&&admitted?.key===next.key&&admitted.sourceDigest===next.sourceDigest&&admitted.month===month&&admitted.features.size===next.features.size&&
     (next.features===admitted.features||[...next.features].every(([id,row])=>admitted.features.get(id)===row)))return true;
  cancelNavigationPrefetch({reset:true});
  admitted={...next,month,day:dayFor(month)};
  paint.markCountryInputs();paint.markCountryBase();paint.markLayers();labelContent.invalidate();labelRevision++;physicalRevision++;strokeRevision++;invalidate('analytic-country-admitted');return true;}
 function readContext(frame){if(!loaded||lost||(!ready&&(error||viewportError))||!admitted||admitted.month!==currentMonth()||frame.projectGeneration!==generation||!presentation.countrySourceAdmitted(admitted.key)||!camera||!viewport){
  globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('context waiting: '+(!loaded?'renderer':lost?'GPU lost':error||viewportError?'error':!admitted?'country':admitted.month!==currentMonth()?'month':frame.projectGeneration!==generation?'generation':!presentation.countrySourceAdmitted(admitted.key)?'temporal':'viewport'));return null;}
  if(frame.size.width!==viewport.width||frame.size.height!==viewport.height||frame.dpr!==viewport.dpr){globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('viewport mismatch '+frame.size.width+'x'+frame.size.height+'@'+frame.dpr+' / '+viewport.width+'x'+viewport.height+'@'+viewport.dpr);return null;}
  paint.refreshPalette({setPalette:p=>{if(paintPort.setPalette(p))surface.setPalette(p)}});
  paint.updatePaint(paintPort,{activeSlots:admitted.activeSlots,activeSlotByKey:admitted.activeSlotByKey,features:admitted.features,descendantsOf:admitted.descendantsOf,bordersNeeded:()=>state.layerVisibility.objects!==false});
  const moving=input.isMoving(),limit=quality==='coarse'?499:quality==='high'?922:768,flags=labelContent.refreshView({camera,view,moving,limit});labelFont.ensure(flags.names||flags.places);const fontReady=labelFont.ready();if(labelGroupsReady!==fontReady||labelContent.needsUpdate()){labelContent.update({surface,camera,view,features:admitted.features,activeSlots:admitted.activeSlots,fontReady,flags,limit});labelGroupsReady=fontReady;}
  const raster=rasterSize(!ready);
  // Explicit raster quality aperture. Geographic picking remains exact
  // using full CSS viewport and admitted vectors; no hidden oversize hold.
  // The first coherent map is sampled at a bounded resolution and presented
  // immediately; its committed source/picking remain exact. Once visible, a
  // new render restores the full normal pixel budget without blocking startup.
  return {sourceDigest:admitted.sourceDigest,day:admitted.day,generation,contextRevision,navigationEpoch,camera,...raster,viewportWidth:viewport.width,viewportHeight:viewport.height,dpr:viewport.dpr,safeInsets:viewport,moving,fastPaint:moving||fastPaintRequested,labelFree:!flags.names&&!flags.places,
    style:paintPort.snapshot({waterPaint:source.waterPaint(admitted,view,paint.currentPalette()),stableWaterPaint:true}),labelRevision,physicalRevision,strokeRevision};}
 function renderFrame(frame){const result=metrics.run('frame-prepare',()=>adapter?.renderFrame(frame)??{deferred:true});if(result.deferred)input.onFrameDeferred?.();return result;}
 function commitVisualFrame(frame){if(!metrics.run('frame-commit',()=>adapter?.commitVisualFrame(frame)))return false;const a=adapter.accepted();framePreserver.observe(generation,frame.frameId,{moving:input.isMoving(),pose:a.poseKey});if(!input.isMoving()){onSettledCamera(a.context.camera.view);onWorldFitChange()}if(!a.reused)input.emit?.('render');input.onFramePresented?.({caughtUp:a.context.camera===camera});return true;}
 function failMapPreparation(cause){error=cause;presentation.rejectMapPresentationWaiters(cause);notify('error','지도 준비 실패');}
 function waitForMapPresentation(...args){if(!ready&&(error||viewportError))return Promise.reject(error??viewportError);return presentation.waitForMapPresentation(...args);}
 function reportAncillaryError(cause){deps.feedback.reportOperationError(cause,'지도 부가 정보 준비 실패','PL-ANALYTIC-OPTIONAL');}
 function retryMapPreparation(){error=null;viewportError=null;labelFont?.retry();adapter?.retryMapPreparation();invalidate('analytic-retry');}
 const displayCamera=()=>adapter?.accepted()?.context.camera??camera;
 const projection=Object.freeze({projectCoordinate:c=>displayCamera()?.projectCoordinate(c)??null,projectVisibleCoordinate:(c,o)=>displayCamera()?.projectVisibleCoordinate(c,o)??null,screenToGeo:p=>adapter?.canPickFrame()?displayCamera().screenToGeo(p):null,geographicBounds:()=>camera?.geographicBounds()??null});
 // Observers must see the frame committed by the adapter, never a pending pose.
 function publicationStats(){
  const scene=adapter?.accepted(),c=scene?.context,frame=scene?.frame;
  const displayedRevision=adapter?.getPickingRevision()??0;
  const presentedFrame=ready&&!disposed&&!lost&&frame&&frame.projectGeneration===generation
    &&c.generation===generation&&c.contextRevision===contextRevision?{
     frameId:frame.frameId,viewRevision:frame.viewRevision,generation:c.generation,
     month:c.day.slice(0,7),camera:c.camera.view,size:{...frame.size},dpr:frame.dpr
    }:null;
  const current=presentedFrame&&!error&&!viewportError&&!presentation.temporalPending()
    &&adapter.isPublishedCurrent()&&presentedFrame.month===currentMonth()&&c.sourceDigest===admitted?.sourceDigest
    &&sameStructuredValue(c.camera.view,camera.view)&&sameStructuredValue(c.safeInsets,viewport)
    &&c.labelRevision===labelRevision&&c.strokeRevision===strokeRevision&&c.physicalRevision===physicalRevision;
  return {generation,mapReadiness:readyState(),presentedFrame,displayedRevision,
    certifiedRevision:current?displayedRevision:null};
 }
 function runtime(){return {renderer:'three',mapReady:ready&&!lost,webglContextLost:lost,projectRenderBlocked:!!error,moving:input.isMoving(),temporalPresentationPending:presentation.temporalPending(),temporalSourceAdmitted:presentation.ticket?.sourceAdmitted!==false,temporalPresentationFailed:!!presentation.ticket?.error,initialViewInteractive:loaded&&!lost,memoryPressure:residency.isUnderPressure()}}
 const dirty=(fn,reason)=>{fn?.();invalidate(reason)};
 return Object.freeze({kind:'three',projection,get loaded(){return loaded},inputElement:()=>canvas,subscribeInput:input.subscribeInput,isMoving:input.isMoving,attach,initialize,cameraSnapshot:()=>camera?.view??null,getRenderPixelRatio:()=>viewport?.dpr??1,verifyLayout,syncNorthUp:input.syncNorthUp,syncCameraFromState,fitWorld,fitMapBounds,fitGeometry:f=>{const b=globeFeatureBounds(f);return !!b&&fitMapBounds(b)},isAtWorldView:()=>!!viewport&&Math.abs(view.zoom-worldFit().zoom)<.01&&Math.abs(view.center[0]-15)<.1&&Math.abs(view.center[1]-12)<.1,panBy:input.panBy,
 setTerritorialFeatures,prepareDatedTerritories,preparePhysicalContext,releasePreparedStartupResources:()=>source.releasePrepared?.(),
 setSelection(v){selection=v;const labels=labelContent?.setSelection(v),roles=paint?.setSelection(v);if(!labels&&!roles)return;if(labels)labelRevision++;if(roles)strokeRevision++;invalidate('analytic-selection')},
 setInteractionStyle(v){interaction=v;if(!paint?.setInteractionStyle(v))return;strokeRevision++;invalidate('analytic-interaction')},
 invalidateCountryColors:()=>dirty(()=>paint?.markCountryBase(),'analytic-colors'),invalidateCountryPalette:()=>dirty(()=>paint?.markPalette(),'analytic-palette'),invalidatePhysicalStyle:()=>{physicalRevision++;dirty(()=>paint?.markPhysicalStyle(),'analytic-physical-style')},
 invalidateHydroVisibility:()=>{physicalRevision++;dirty(()=>paint?.markHydroInputs(),'analytic-hydro-visibility')},invalidatePresentationStyle:()=>{physicalRevision++;strokeRevision++;dirty(()=>paint?.markLayers(),'analytic-presentation')},
 setRenderQuality:v=>{if(quality===v)return;quality=v;labelRevision++;invalidate('analytic-quality')},labelZoomVisibility:()=>({country:!!camera&&view.zoom>=COUNTRY_LABEL_MIN_ZOOM,places:!!camera&&view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR}),invalidateLabelContent:(...args)=>{labelContent?.invalidate(...args);labelRevision++;invalidate('analytic-labels')},
 getPickingRevision:()=>adapter?.getPickingRevision()??0,canPickFrame:()=>!lost&&!!adapter?.canPickFrame(),queryObjectRefs:(...args)=>adapter?.queryObjectRefs(...args)??Promise.resolve([]),setInitialMapLoading:v=>{initialLoading=v},isStyleReady:()=>loaded,flushInput:input.flushInput,prefetchNavigationIntent,canBeginNavigationFrame:()=>surface?.canBeginFrame?.()??true,prepareNavigationFrame:()=>{if(!viewport)verifyLayout()},renderFrame,commitVisualFrame,canPresentVisualFrame:(...args)=>adapter?.canPresentVisualFrame(...args)??false,
 beginTemporalViewTransition:(...args)=>{cancelPaintRefine();fastPaintRequested=false;adapter?.preserveTemporalFrame();return presentation.beginTemporalViewTransition(...args)},admitTemporalViewTransition:presentation.admitTemporalViewTransition,finishTemporalViewTransition:presentation.finishTemporalViewTransition,waitForMapPresentation,hasPresentedMonth:month=>ready&&!lost&&!adapter?.isFramePreserved()&&adapter?.accepted()?.context.day===dayFor(month)&&!presentation.temporalPending(),holdFailedTemporalViewTransition:presentation.holdFailedTemporalViewTransition,waitForTemporalPresentation:presentation.waitForTemporalPresentation,getProjectGeneration:()=>generation,
 preserveTemporalFrame:()=>adapter?.preserveTemporalFrame(),isFramePreserved:()=>adapter?.isFramePreserved()??false,
 resetProjectRenderState(options){cancelNavigationPrefetch({reset:true});cancelPaintRefine();fastPaintRequested=false;input.resetFrameWait();labelGroupsReady=null;sourceSequence++;generation=options.generation;ready=false;firstRaster=null;acceptedRaster=null;error=null;viewportError=null;admitted=null;framePreserver?.clear();adapter?.resetProjectRenderState();paintPort?.reset();paint?.resetProject();labelContent?.resetProject();source.resetProject?.();presentation.resetForProject(options);},
 noteNavigationFrameSample:()=>{},measureWork:metrics.track,measureSyncWork:metrics.run,failMapPreparation,reportAncillaryError,retryMapPreparation,getRuntimeState:runtime,
 getStats:()=>({...runtime(),analytic:true,navigationPrefetchStarted,navigationPrefetchCancelled,navigationPrefetchFinished,...(profilePreparation?{preparationProbe:phaseProbe?{...phaseProbe}:null,sourcePreparation:source.detailCacheStats?.()?.vectorPreflight??null}:{}),historicalProgress:presentation.ticket?.progress?{completed:presentation.ticket.progress.completed,total:presentation.ticket.progress.total}:null,legacyCountryMeshes:0,frameId:lastFrame?.frameId,...publicationStats(),initialLoading,firstRaster,acceptedRaster,displayAtlas:adapter?.accepted()?.atlas??false,performance:metrics.snapshot(),input:input.frameStats?.(),surface:surface?.stats(),preservedScreen:framePreserver?.stats(),errorMessage:(error??viewportError)?.message}),
 dispose(){disposed=true;cancelNavigationPrefetch({reset:true});cancelPaintRefine();sourceSequence++;lifetime.abort();input.dispose();presentation.dispose();adapter?.dispose();surface?.dispose();framePreserver?.dispose();paint?.dispose();labelContent?.dispose();labelFont?.dispose();residency.dispose();source.dispose();canvas?.remove();}});
}
