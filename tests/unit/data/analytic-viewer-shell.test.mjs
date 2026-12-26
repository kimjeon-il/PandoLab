import test from 'node:test';import assert from 'node:assert/strict';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
import {createAnalyticViewerRenderer} from '../../../src/rendering/analytic-viewer-shell.js';
import {createViewerViewStorage} from '../../../src/data/browser-project-storage.js';
import {createMapProjection} from '../../../src/map/map-projection.js';
import {createMapLayoutMetricsSnapshot,DEFAULT_SAFE_INSETS} from '../../../src/map/map-layout-metrics.js';
import {createHash} from 'node:crypto';
import {normalizeObjectRef} from '../../../src/document/object-ref-identity.js';
import {createAnalyticViewportWorkerSession} from '../../../src/rendering/globe-analytic-viewport-worker-session.js';
import {streamAnalyticBandArchive} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex'),digest=sha('shell'),pts=[[-5,-5],[5,-5],[5,5],[-5,5],[-5,-5]],bytes=new Map(),bands=[];
for(let y=-90;y<90;y+=4)bands.push([y,y+4]);
const a=streamAnalyticBandArchive({sourceDigest:digest,*iterateArcs(){yield{id:1,left:2,right:0,sourceSha256:sha(pts),points:pts,variants:[]}},ownerHistories(){return new Map([[2,[{from:'1900-01-01',to:'1949-12-31',ids:['A']},{from:'1950-01-01',to:'9999-12-31',ids:['B']}]]])}},bands,(k,v)=>bytes.set(k,v));
class Color{constructor(v){const n=typeof v==='number'?v:parseInt(String(v).replace('#',''),16);this.r=(n>>16&255)/255;this.g=(n>>8&255)/255;this.b=(n&255)/255}convertLinearToSRGB(){return this}convertSRGBToLinear(){return this}lerp(c,t){for(const k of ['r','g','b'])this[k]+=(c[k]-this[k])*t;return this}}
const delay=()=>new Promise(r=>setTimeout(r,5));
async function exerciseShell({fractional=false,savedAtlas=false,deferRefine=false,intentPrefetch=false,paletteNoop=false}={}){
 const refs=['A','B'].map(id=>normalizeObjectRef({domain:'territorial',type:'entity',id})),state={timelineCursor:'1949-12',layerVisibility:{objects:true,objectNames:false,labels:false,lakes:true},layerPresentation:{},labelSettings:{},resourceCapabilities:{}};
 let palette={defaultLand:'#808080',background:'#202020',ocean:'#101080',border:'#000000',labels:{text:'#fff',halo:'#000'}};
 let displayed=null,holds=0,submitted=0,invalidates=0,failInitialPhysical=!savedAtlas;const seenDays=[],settledZooms=[],prefetches=[];let intent=null;
 const deps={projectState:{state},preferences:{mapPalette:()=>palette,userPreferences:{labels:{place:{}}}},colorModel:{territorialEntityColor:r=>r.id==='A'?'#ff0000':'#0000ff',territorialReferenceColor:()=> '#444444'},objectRefVisible:()=>true,highlightCandidates:()=>[],objectPresentation:{territorialEntityName:r=>r?.id},layerPresentation:{isLayerItemVisible:()=>false},countryLabelModel:{placeLabelCandidates:()=>({rows:[]})},domains:{renderingDomain:{invalidateView:()=>invalidates++,invalidateViewport(){},beginInteraction(){},endInteraction(){}}},feedback:{reportOperationError(){}}};
 const source={refs,labelsBySlot:[],hydroSlots:new Map(),initialMaxPixels:1,refForId:id=>refs.find(r=>r.id===id),prepareDated:async d=>{seenDays.push(d);return true},preparePhysicalContext:async()=>true,
 async admitCountry(rows,{day}){seenDays.push(day);const slot=day<'1950-01-01'?0:1;return {key:day,sourceDigest:digest,features:new Map(rows.map(r=>[r.id,r])),activeSlots:new Set([slot]),activeSlotByKey:new Map([[refs[slot].key,slot]]),descendantsOf:()=>[]}},
 async openTerritory(c){const s=await createAnalyticViewportWorkerSession({manifest:a.manifest,manifestSha256:a.manifestSha256,day:c.day,sourceDigest:digest,getChunk:async k=>bytes.get(k)});return{...s,day:c.day,sourceDigest:digest}},
 async preparePhysical(c,{poseKey}){if(failInitialPhysical)return{status:'held',reason:'initial physical worker failed'};return{status:'ready',day:c.day,sourceDigest:digest,poseKey,slots:new Uint32Array(c.width*c.height),samples:[{land:true,waters:[]}],pick:async()=>({status:'ready',ids:[]})}},
 async prepareStrokes(c,{poseKey}){return{status:'ready',poseKey,rgba:new Uint8Array(c.width*c.height*4)}},waterPaint:()=>new Map(),admitHydro:async()=>[],dispose(){}};
 if(savedAtlas)source.prepareAtlas=async(c,{poseKey,signal,session})=>c.camera.view.zoom>2.5?null:{territory:await session.prepare({view:c.camera.view,width:c.width,height:c.height,viewportWidth:c.viewportWidth,viewportHeight:c.viewportHeight,safeInsets:c.safeInsets},{signal}),physical:await source.preparePhysical(c,{poseKey,signal})};
 if(intentPrefetch){source.prepareAtlas=async(c,{poseKey})=>({gpuAtlas:{vector:true,atlas:{rows:new Float32Array(4),certificate:{},day:c.day,sourceDigest:digest,territory:[{face:0,faces:[]}],physical:[{land:false,waters:[]}],covers:()=>true},histories:new Map()},physical:{status:'ready',day:c.day,sourceDigest:digest,poseKey,pick:async()=>({status:'ready',ids:[]})}});source.prefetchNavigation=(c,{signal})=>{prefetches.push({c,signal});return new Promise(resolve=>signal.addEventListener('abort',()=>resolve(false),{once:true}));};}
 const context={MAX_VIEWPORT_DIMS:1,MAX_RENDERBUFFER_SIZE:2,getParameter:k=>k===1?[4096,4096]:4096};
 const ownerDocument={baseURI:'https://invalid.example/',createElement:()=>({ownerDocument,style:{cssText:'',removeProperty(){}},getContext:()=>context,addEventListener(){},remove(){}})};
 const host={ownerDocument,clientWidth:3,clientHeight:3,appendChild(){},getBoundingClientRect:()=>({width:fractional?3.25:3,height:fractional?2.75:3})};
 const projection=createMapProjection(),previousDocument=globalThis.document,previousWindow=globalThis.window;
 projection.connect({platform:{$:()=>host},projectState:{state:{size:{width:3,height:3}}},surfaces:{isMobile:()=>fractional},mapLayout:{DEFAULT_SAFE_INSETS,createMapLayoutMetricsSnapshot}});
 projection.initializeMapLayoutMetricsSnapshot();
 let measured;
 try{globalThis.document={querySelector:()=>null};globalThis.window={devicePixelRatio:1};measured=projection.refreshMapLayoutMetrics();}
 finally{if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;}

 let gpuReady=true,moving=false,inputPorts,framePresented=0,frameDeferred=0;const fakeInput=ports=>(inputPorts=ports,{attach(){},subscribeInput(){},isMoving:()=>moving,peekPinchIntent:()=>intent,onFrameUnavailable(){},onFramePresented(){framePresented++;},onFrameDeferred(){frameDeferred++;},resetFrameWait(){},panBy(){},flushInput(){},dispose(){}});
 let surfaceOpts,paletteUpdates=0;const createSurface=(_THREE,opts)=>(surfaceOpts=opts,{supportsAtlas:intentPrefetch,canCaptureRecoveryFrame:()=>gpuReady,labels:{setCandidateGroups(){}},setPalette(){paletteUpdates++;},prepareLabels:(c,{poseKey})=>({status:'ready',poseKey,hit:()=>null}),
 submit(next){submitted++;displayed=next;return{status:'presented',labelHit:()=>null}},preserve(){holds++},dispose(){},stats:()=>({})});
 const r=createAnalyticViewerRenderer(deps,{meta:{globeAnalytic:{moduleUrl:'three.js',...(savedAtlas?{displayAtlas:{day:'1949-12-31',range:{from:'1949-12-31',to:'1949-12-31'}}}:{})}},navigationIdleMs:10,onSettledCamera:c=>settledZooms.push(c.zoom),initialCamera:savedAtlas?createViewerViewStorage({storage:{readCamera:async()=>({projection:'globe',center:[0,0],zoom:8,bearing:0,pitch:0,roll:0})},projectId:'world',dataRevision:'rev'}).readCamera():Promise.resolve({center:[0,0],zoom:8,bearing:0,pitch:0,roll:0}),readSafeInsets:()=>({top:0,bottom:0,left:0,right:0}),source,createSurface,makeInput:fakeInput,loadThree:async()=>({Color})});
 try{r.attach(host);await r.initialize();r.verifyLayout();
 const row=id=>({id,properties:{metadata:{}}});
 assert(await r.setTerritorialFeatures([row('A')]));assert.equal(seenDays.at(-1),'1949-12-31');
 let id=0;const frame=()=>({frameId:++id,viewRevision:id,projectionRevision:1,projectGeneration:0,size:{width:measured.width,height:measured.height},dpr:1});
 async function render(f){for(let i=0;i<200;i++){const result=r.renderFrame(f);if(result.succeeded){assert(r.canPresentVisualFrame(f,result));assert(r.commitVisualFrame(f));return}await delay()}throw Error('not ready '+JSON.stringify(r.getStats()))}
 if(savedAtlas){const fitZoom=Math.max(-2,Math.log2(2*Math.PI*4.5/(512*(Math.hypot(1,4.5/1.29)-1))));await render(frame());assert.equal(displayed.context.camera.view.zoom,fitZoom,'legacy saved zoom must be ignored');assert.equal(r.getStats().displayAtlas,true);assert.deepEqual(displayed.context.camera.view.center,[0,0]);await delay();assert.equal(r.cameraSnapshot().zoom,fitZoom,'no automatic saved zoom restoration');await render(frame());assert.equal(displayed.context.camera.view.zoom,fitZoom);assert.ok(settledZooms.every(z=>z===fitZoom));if(paletteNoop){
  const country=row('A');await r.setTerritorialFeatures([country]);await render(frame());
  const start=invalidates,sub=submitted;
  for(let i=0;i<20;i++){
   r.syncCameraFromState(r.cameraSnapshot());r.setRenderQuality('medium');r.setInteractionStyle(null);
   r.setSelection({selection:{items:[]}});assert(await r.setTerritorialFeatures([country]));
  }
  assert.equal(invalidates,start);assert.equal(submitted,sub);
  r.setRenderQuality('high');assert.ok(invalidates>start);await render(frame());
  const previous=paletteUpdates,revision=displayed.context.style.revision;
  palette={...palette,labels:{...palette.labels}};r.invalidateCountryPalette();await render(frame());
  assert.equal(paletteUpdates,previous,'equal fresh palette must not refresh accepted GPU state');
  assert.equal(displayed.context.style.revision,revision,'equal palette must not invalidate paint');
  palette={...palette,labels:{...palette.labels,text:'#abc'}};r.invalidateCountryPalette();await render(frame());
  assert.equal(paletteUpdates,previous+1,'label palette change must reach the surface');
  assert(displayed.context.style.revision>revision);const next=displayed.context.style.revision;
  palette={...palette,ocean:'#203040'};r.invalidateCountryPalette();await render(frame());assert.equal(paletteUpdates,previous+2);assert(displayed.context.style.revision>next);assert.deepEqual(displayed.context.style.oceanRGBA,[32,48,64,255]);return;
 }if(intentPrefetch){
  const before=r.cameraSnapshot(),zoom=z=>{const camera=createGlobeCamera({...before,zoom:z},{width:measured.width,height:measured.height});return{zoom:z,project:()=>camera};};
  intent=zoom(0);r.prefetchNavigationIntent();await delay();assert.equal(prefetches.length,0,'still-admitted coarse intent does not fetch exact data');
  intent=zoom(4);r.prefetchNavigationIntent();r.prefetchNavigationIntent();await delay();assert.equal(prefetches.length,1);assert.deepEqual(r.cameraSnapshot(),before);assert.equal(prefetches[0].c.camera.view.zoom,4);
  intent=zoom(0);r.prefetchNavigationIntent();assert(prefetches[0].signal.aborted,'reversal cancels pending exact transfer consumer');
  r.syncCameraFromState(before);intent=zoom(4);r.prefetchNavigationIntent();await delay();assert.equal(prefetches.length,2);r.syncCameraFromState(before);assert(prefetches[1].signal.aborted,'explicit camera jump cancels old intent');
  r.prefetchNavigationIntent();await delay();assert.equal(prefetches.length,3);await r.prepareDatedTerritories('1950-01');assert(prefetches[2].signal.aborted,'date preparation cancels old intent');return;
 }if(deferRefine){
  const epoch=displayed.context.navigationEpoch;
  gpuReady=false;r.syncCameraFromState({...displayed.context.camera.view,center:[1,1]});await render(frame());
  assert.equal(displayed.context.navigationEpoch,epoch+1,'programmatic camera jump starts a new navigation epoch');
  r.verifyLayout();await render(frame());assert.equal(displayed.context.navigationEpoch,epoch+1,'unchanged layout does not create a new navigation epoch');
  assert.equal(displayed.context.fastPaint,true);assert.equal(displayed.context.moving,false);assert.equal(surfaceOpts.canPrepareStrokeGpu(displayed.context),false);
  await new Promise(r=>setTimeout(r,30));const beforeIdle=invalidates;
  await new Promise(r=>setTimeout(r,120));assert.equal(invalidates,beforeIdle,'do not submit optional settled fill while previous GPU work is pending');
  gpuReady=true;await new Promise(r=>setTimeout(r,140));assert.equal(invalidates,beforeIdle+1);await render(frame());assert.equal(displayed.context.fastPaint,false);assert.equal(surfaceOpts.canPrepareStrokeGpu(displayed.context),true);return;
 }const beforeStroke=displayed.context.strokeRevision,beforeRefresh=invalidates;assert.equal(typeof surfaceOpts.onStrokeReady,'function','newly ready direct strokes must be used on the next requested pose');surfaceOpts.onStrokeReady();assert.equal(invalidates,beforeRefresh,'idle stroke readiness must not enqueue another expensive full frame');await render(frame());assert.equal(displayed.context.strokeRevision,beforeStroke,'an unchanged idle pose must reuse its existing pixels even on unrelated repaint');moving=true;const duringMotion=invalidates;surfaceOpts.onStrokeReady();assert.equal(invalidates,duringMotion+1);await render(frame());assert.equal(displayed.context.strokeRevision,beforeStroke+1);return;}
 const waiter=r.waitForMapPresentation(0).then(()=>null,error=>error);r.renderFrame(frame());const failed=await Promise.race([waiter,new Promise(resolve=>setTimeout(()=>resolve('still loading'),300))]);assert.ok(failed instanceof Error,'failed initial frame must reject its loading waiter');
 assert.ok(await r.waitForMapPresentation(0).then(()=>false,()=>true),'a later initial waiter must reject the held error');failInitialPhysical=false;r.retryMapPreparation();
 await render(frame());assert(framePresented>0);assert(frameDeferred>0);const beforeInput=invalidates,inputCamera=inputPorts.getCamera();inputPorts.setCamera(inputCamera,{invalidateFrame:false});assert.equal(invalidates,beforeInput);assert(r.hasPresentedMonth('1949-12'));assert(r.getRuntimeState().mapReady);assert.equal(displayed.context.width,1);assert.equal(displayed.context.height,1);assert.equal((await r.queryObjectRefs([1.5,1.5]))[0].id,'A');await delay();const firstInvalidates=invalidates;await render(frame());assert.equal(displayed.context.width,3);assert.equal(displayed.context.height,3);assert.equal((await r.queryObjectRefs([1.5,1.5]))[0].id,'A');assert.ok(firstInvalidates>0);const before=displayed;
 const published=r.getStats();
 assert.equal(published.presentedFrame.month,'1949-12');
 assert.equal(published.certifiedRevision,published.displayedRevision);
 assert.ok(published.certifiedRevision>0);
 const token=r.beginTemporalViewTransition(()=>true);state.timelineCursor='1950-01';const country=r.setTerritorialFeatures([row('B')],{ticket:token});r.admitTemporalViewTransition(token,{country});await country;assert.equal(displayed,before);assert(!r.canPickFrame());
 assert.equal(r.getStats().presentedFrame.month,'1949-12');assert.equal(r.getStats().certifiedRevision,null);
 assert.equal(seenDays.at(-1),'1950-01-31');await render(frame());assert(r.hasPresentedMonth('1950-01'));assert.equal(r.getStats().presentedFrame.month,'1950-01');assert.ok(r.getStats().certifiedRevision>0);assert.equal((await r.queryObjectRefs([1.5,1.5]))[0].id,'B');assert.equal(submitted,3);assert(holds>=1);assert(invalidates>0);
 }finally{r.dispose();}
}
test('actual Viewer shell publishes canonical month, matching source, and old pixels until next admitted day',()=>exerciseShell());
test('fractional mobile CSS viewport admits the same first frame as the integer canvas viewport',()=>exerciseShell({fractional:true}));

test('legacy saved close-up starts at world-fit zoom and never restores the old zoom',()=>exerciseShell({savedAtlas:true}));

test('programmatic camera jumps retain full-resolution fast paint and defer optional fill supersampling until GPU idle',()=>exerciseShell({savedAtlas:true,deferRefine:true}));

test('actual shell exact pinch bundle prefetch is one-shot, read-only and cancelled by reversal, explicit jump and date',()=>exerciseShell({savedAtlas:true,intentPrefetch:true}));

test('same semantic palette notification does not refresh the analytic surface, real label and water changes do',()=>exerciseShell({savedAtlas:true,paletteNoop:true}));
