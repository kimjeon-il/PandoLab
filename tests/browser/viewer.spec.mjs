import {test,expect} from '@playwright/test';

import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {inspectionSource} from '../../src/data/inspection-source.js';
import {decodeGlobeHistoryList,globeHistoryMonthKey} from '../../src/rendering/globe-history-index.js';

import {HYDRO_DATA_VERSION} from '../../src/data/physical-layer-service.js';
// Expected approved colors for these geographic regression samples.
const expectedCountryColors = {FRA:'#4993ff',CHL:'#ca828b',FJI:'#5aaad2',KOR:'#003478',VAT:'#c1ab08',KAZ:'#6eaab2',UKR:'#005ab9'};

// The globe displays 75% of the country color over neutral land in sRGB.
const globeCountryRgb=code=>expectedCountryColors[code].slice(1).match(/../g)
  .map(value=>Math.round(parseInt(value,16)*.75+0xf1*.25));
const globeCountryHex=code=>'#'+globeCountryRgb(code).map(v=>v.toString(16).padStart(2,'0')).join('');

async function currentWorldFitZoom(page){return page.evaluate(()=>{const v=window.__PANDOLAB_MAP_HOST__.getViewState({withGeographicBounds:false}),{width,height}=v.size,{left=0,right=0,top=0,bottom=0}=v.safeInset,f=height*1.5,r=Math.min(width-left-right,height-top-bottom)*.43;return Math.max(-2,Math.min(22,Math.log2(2*Math.PI*f/(512*(Math.hypot(1,f/Math.max(r,1))-1)))));});}

// Only accepted frames can certify a camera jump, timeline change or screen sample.
// The host's current camera may already have changed while the canvas still shows the old frame.
function readPresentedFrame({month=null,camera=null,afterFrame=null,coordinate=null,coordinates=null,settled=false}={}){
  const viewer=window.__PANDOLAB_VIEWER__,stats=viewer?.rendererStats(),host=window.__PANDOLAB_MAP_HOST__;
  const status=document.querySelector('#viewerStatus'),frame=stats?.presentedFrame;
  const current=host?.getViewState({withGeographicBounds:false}),cursor=viewer?.documentState()?.timelineCursor;
  const sameCamera=(a,b)=>Boolean(a&&b&&['projection','zoom','bearing','pitch','roll'].every(key=>a[key]===b[key])
    &&a.center?.length===2&&b.center?.length===2&&a.center.every((value,index)=>value===b.center[index]));
  const checks={
    initialMapPresented:Boolean(viewer?.initialMapPresented()),
    rendererMapReady:Boolean(stats?.mapReadiness?.mapReady),
    projectNotBlocked:!stats?.projectRenderBlocked&&!stats?.webglContextLost,
    viewerStatusReady:status?.dataset.ready==='true',
    acceptedFrame:Boolean(frame&&frame.frameId>0&&frame.generation===stats.generation&&stats.displayedRevision>0
      &&stats.certifiedRevision===stats.displayedRevision&&!stats.temporalPresentationPending),
    currentMonth:Boolean(frame&&cursor&&frame.month===cursor),
    currentCamera:sameCamera(frame?.camera,current?.camera),
    currentLayout:Boolean(frame&&current&&frame.size.width===current.size.width&&frame.size.height===current.size.height&&frame.dpr===current.dpr),
    requestedMonth:month===null||frame?.month===month,
    requestedCamera:camera===null||sameCamera(frame?.camera,camera),
    newerFrame:afterFrame===null||frame?.frameId>afterFrame,
    movementSettled:!settled||stats?.moving===false,
  };
  let point=null,points=null,rect=null;
  const targets=coordinates??(coordinate!==null?[coordinate]:null);
  if(targets!==null){
    const bounds=document.querySelector('#map canvas')?.getBoundingClientRect();
    if(bounds)rect={x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height};
    if(Object.values(checks).every(Boolean)){points=targets.map(target=>host.project(target));point=points[0]??null;}
    checks.projectedCoordinate=Boolean(rect&&points?.length===targets.length&&points.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)
      &&p[0]>=0&&p[0]<rect.width&&p[1]>=0&&p[1]<rect.height));
  }
  return {blockers:Object.keys(checks).filter(key=>!checks[key]),frame:frame??null,point,points,rect,
    unexpectedInput:window.__pandoFrameProbe?.unexpectedInput?.()??null,requestedCamera:camera,currentCamera:current?.camera??null,
    rendererStatus:stats?.mapReadiness?.status??null,errorMessage:stats?.errorMessage??null,
    webglContextLost:stats?.webglContextLost??null,certifiedRevision:stats?.certifiedRevision??null,
    displayedRevision:stats?.displayedRevision??null,viewerStatus:status?.textContent??null,loadingKind:status?.dataset.loadingKind??null,geometryLod:stats?.geometryLod??null,navigation:stats?.navigation??null,
    pending:{loads:stats?.loadGate?.queued??0,worker:stats?.workScheduler?.queued??0,reservedBytes:stats?.loadGate?.reservedBytes??0,gpu:stats?.gpuFrame?.deferred??null},
    pressure:stats?.geometryPressureRecovery??null,viewportError:stats?.viewportError??null};
}

async function ready(page,stage='map presentation',expected={}){
  const started=performance.now();let lastBlockers='',lastLogAt=-Infinity;
  await expect.poll(async()=>{
    const sample=await page.evaluate(readPresentedFrame,expected);
    if(sample.unexpectedInput)throw Error('Unexpected input during Viewer readiness: '+JSON.stringify(sample.unexpectedInput));
    const now=performance.now(),elapsedMs=Math.round(now-started);
    if(!sample.blockers.length){
      console.log('[viewer-ready]',JSON.stringify({stage,elapsedMs,result:'ready',frameId:sample.frame.frameId}));
      return true;
    }
    const key=JSON.stringify([sample.blockers,sample.rendererStatus,sample.errorMessage]);
    if(key!==lastBlockers||now-lastLogAt>=10_000){
      console.log('[viewer-ready]',JSON.stringify({stage,elapsedMs,...sample}));
      lastBlockers=key;lastLogAt=now;
    }
    return false;
  },{timeout:90_000,message:'Viewer not ready: '+stage}).toBe(true);
}

async function goToCoordinate(page,center,zoom){
  const target=await page.evaluate(({center,zoom})=>{
    const host=window.__PANDOLAB_MAP_HOST__,before=window.__PANDOLAB_VIEWER__.rendererStats().frameId;
    host.setViewState({projection:'globe',view:{center,zoom}});
    return {camera:host.getViewState({withGeographicBounds:false}).camera,afterFrame:before??null};
  },{center,zoom});
  await ready(page,'camera '+center.join(',')+' at zoom '+zoom,target);
}

async function clickGeographicPoint(page,coordinate,expected={}){
  let sample;
  await expect.poll(async()=>{
    sample=await page.evaluate(readPresentedFrame,{...expected,coordinate,settled:true});
    return sample.blockers;
  },{message:'Geographic click target not presented: '+coordinate.join(',')}).toEqual([]);
  await page.mouse.click(sample.rect.x+sample.point[0],sample.rect.y+sample.point[1]);
}

// Sample the projected coordinate of an accepted frame, not the physical
// canvas midpoint (the camera's safe insets shift that midpoint). A patch
// detects territorial fill independently of thin labels/strokes.
async function readGeographicSamples(page,coordinates,radius=0){
  const before=await page.evaluate(readPresentedFrame,{coordinates});
  if(before.blockers.length)return null;
  const png=await page.locator('#map canvas:not([data-globe-preserved-frame])').screenshot({scale:'device'});
  const after=await page.evaluate(readPresentedFrame,{coordinates});
  if(after.blockers.length||before.frame.generation!==after.frame.generation
    ||before.frame.viewRevision!==after.frame.viewRevision||before.frame.month!==after.frame.month
    ||JSON.stringify(before.points)!==JSON.stringify(after.points)
    ||before.rect.width!==after.rect.width||before.rect.height!==after.rect.height)return null;
  return readCanvasSamples(page,png,before.points,before.rect,radius);
}

function readCanvasSamples(page,png,points,{width,height},radius=0){
  return page.evaluate(async({encoded,points,width,height,radius})=>{
    const image=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),char=>char.charCodeAt(0))]));
    const size=2*radius+1,ctx=new OffscreenCanvas(size,size).getContext('2d',{willReadFrequently:true});
    try{
      return points.map(point=>{
        const x=Math.floor(point[0]*image.width/width),y=Math.floor(point[1]*image.height/height);
        if(x-radius<0||y-radius<0||x+radius>=image.width||y+radius>=image.height)return null;
        ctx.drawImage(image,x-radius,y-radius,size,size,0,0,size,size);
        const pixels=ctx.getImageData(0,0,size,size).data,result=[];
        for(let i=0;i<pixels.length;i+=4)result.push([pixels[i],pixels[i+1],pixels[i+2]]);
        return result;
      });
    }finally{image.close();}
  },{encoded:png.toString('base64'),points,width,height,radius});
}
async function readGeographicPixel(page,coordinate){
  return (await readGeographicSamples(page,[coordinate]))?.[0]?.[0]??null;
}
const rgbError=(pixel,expected)=>Math.max(...pixel.map((value,i)=>Math.abs(value-expected[i])));
function matchingPatchFraction(patch,expected,tolerance=2){
  return patch?patch.filter(pixel=>rgbError(pixel,expected)<=tolerance).length/patch.length:0;
}

async function open(page,query=''){
  const health=await page.request.get('./__shell/health');
  if(health.ok()&&health.headers()['content-type']?.includes('application/json')){
    const status=await health.json();
    if(status.executionMode==='development')expect(status.error,'development source must build before workflow verification').toBeNull();
  }
  page.on('pageerror',error=>console.error('Viewer page error:',error));
  page.on('console',message=>{if(message.type()==='error')console.error('Viewer error:',message.text());});
  await page.goto('./?debug=1'+query,{waitUntil:'domcontentloaded'});
  await ready(page,'initial map');
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.visibleTerritorialCount())).toBeGreaterThan(0);
}

const camera=page=>page.evaluate(()=>window.__PANDOLAB_MAP_HOST__.getViewState());

test('debug history shows dated shapes and opens the matching month on the globe',async({page})=>{
  const requests=[];
  page.on('request',request=>{if(/\/inspection(?:\/|-(?:shape-|cell-)?[a-f0-9]{64}\.json\.gz)/.test(request.url()))requests.push(request.url());});
  const inspectorModules=[];
  page.on('request',request=>{
    if (/\/viewer-(inspector-controller|review-panel|history-shapes)\.js\b/.test(request.url()))inspectorModules.push(request.url());
  });
  await page.goto('./?inspect=1');
  await expect(page.locator('#viewerStatus')).toHaveAttribute('data-ready','true');
  await page.keyboard.press('Control+Shift+Period');
  await expect(page.locator('#reviewPanelBtn')).toBeHidden();
  await expect(page.locator('#reviewPanel')).toBeHidden();
  expect(inspectorModules).toEqual([]);
  expect(requests).toEqual([]);
  await open(page);
  expect(requests).toEqual([]);
  const month=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.documentState().timelineCursor);
  await goToCoordinate(page,[19.06,47.50],4.5);
  await clickGeographicPoint(page,[19.06,47.50]);
  await expect(page.getByRole('tab',{name:'역사 형상'})).toHaveAttribute('aria-selected','true');
  const event=page.getByRole('button',{name:'1918-10-29 ~ 1918-10-30'});
  await event.scrollIntoViewIfNeeded();
  await expect(event.locator('..').locator('canvas')).toHaveAttribute('aria-label',/1918-10-29 ·/);
  await event.click();
  await expect(page.getByLabel('비교 날짜')).toHaveValue('1918-10-29');
  await expect(page.locator('#reviewHistoryMapNote')).toHaveText('1918년 10월 말 · 다른 형상');
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.documentState().timelineCursor)).toBe(month);
  await page.getByRole('button',{name:'본 지도에서 보기'}).click();
  await ready(page,'history preview month',{month:'1918-10'});
});

test('Viewer startup uses canonical geometry on the same canvas and retains camera navigation', async ({page})=>{
 // The first frame uses the existing budgeted 1x1 upload path, with no
 // offscreen rendering of a complete map.
 await page.addInitScript(()=>{
  const prototype=window.WebGL2RenderingContext.prototype,targets=new WeakMap(),viewports=new WeakMap();
  window.__pandoUnexpectedOffscreenDraws=[];
  window.__pandoStartupUpload=false;
  const viewport=prototype.viewport;
  prototype.viewport=function(x,y,w,h){viewports.set(this,[w,h]);return viewport.call(this,x,y,w,h);};
  const bind=prototype.bindFramebuffer;
  prototype.bindFramebuffer=function(target,buffer){
   if(target===this.FRAMEBUFFER||target===this.DRAW_FRAMEBUFFER)targets.set(this,buffer);
   return bind.call(this,target,buffer);
  };
  for(const method of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced','drawRangeElements']){
   const draw=prototype[method];if(typeof draw!=='function')continue;
   prototype[method]=function(...args){
    if(this.canvas?.closest?.('#map')&&targets.get(this)){
     const [w,h]=viewports.get(this)??[];
     const count=method==='drawRangeElements'?args[3]:method.startsWith('drawArrays')?args[2]:args[1];
     const instances=method.endsWith('Instanced')?args.at(-1):1;
     if(w!==1||h!==1||count>3||instances>1)
      window.__pandoUnexpectedOffscreenDraws.push({method,w,h,count,instances});
     else if(this.canvas.style.opacity==='0')window.__pandoStartupUpload=true;
    }
    return draw.apply(this,args);
   };
  }
 });
 let release,seenRequest;
 const pending=new Promise(resolve=>{release=resolve;});
 const requested=new Promise(resolve=>{seenRequest=resolve;});
 const countryRelease=Promise.withResolvers();
 let heldCountry=false;
 const gridRelease=Promise.withResolvers();
 let gridHeld=false;
 const catalogPacks=new Set();
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.route('**/assets/data/globe-preview/**',async route=>{
  seenRequest();await pending;
  const path=new URL(route.request().url()).pathname;
  if(path.includes('/globe-preview/catalog/packs/'))catalogPacks.add(path);
  if(!heldCountry&&path.includes('/globe-preview/countries/')){
   heldCountry=true;await countryRelease.promise;
  }
  if(/\/globe-preview\/sha256-[\da-f]+\.bin\.gz$/.test(path)){
   const grid=await page.evaluate(()=>window.PANDOLAB_BUILD_META.globePreview.graticule.url);
   if(path.endsWith('/'+grid)){gridHeld=true;await gridRelease.promise;}
  }
  await route.continue();
 });
 const canvas=page.locator('#map canvas');
 const loading=page.getByRole('status').filter({hasText:'지도 불러오는 중…'});
 const initialFrame=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__?.rendererStats().initialGlobeFrame??null);
 let node,loadingCamera;
 try{
  await page.goto('./?debug=1',{waitUntil:'domcontentloaded'});
  const preloads=await page.locator('link[rel="modulepreload"]').evaluateAll(links=>links.map(link=>link.getAttribute('href')));
  expect(preloads.some(path=>/\/viewer-composition\.js\?v=/.test(path))).toBe(true);
  expect(preloads).toContain('assets/vendor/three/three.module.js');
  await expect(canvas).toBeVisible();
  await requested;
  await expect(page.locator('#mapSkeleton')).toHaveCount(0);
  node=await canvas.elementHandle();
  // No substitute geographic image may appear before the real packets arrive.
  // The single input canvas remains mounted, but its unpainted WebGL
  // buffer must not cover the white map stage.
  await expect(canvas).toHaveCSS('opacity','0');
  await expect(page.locator('#map')).toHaveCSS('background-color','rgb(255, 255, 255)');
  expect(await initialFrame()).toBeNull();
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.initialMapPresented())).toBe(false);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().certifiedRevision)).toBeNull();
  // Hold mandatory data beyond the ordinary toast's maximum lifetime.
  await page.waitForTimeout(5200);
  await expect(loading).toBeVisible({timeout:1000});
  const position=await canvas.boundingBox(),x=position.x+position.width*.5,y=position.y+position.height*.45;
  const original=(await camera(page)).camera;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x+32,y,{steps:4});
  await page.mouse.up();
  // Until the first real land draw, the canvas cannot move invisibly.
  expect((await camera(page)).camera.center).toEqual(original.center);
  release();
  await expect.poll(()=>heldCountry,{timeout:30000}).toBe(true);
  await expect.poll(async()=>(await initialFrame())?.submittedTriangles,{timeout:30000}).toBeGreaterThan(0);
  await expect(loading).toBeVisible();
  await page.mouse.move(x,y);await page.mouse.down();
  await page.mouse.move(x+32,y,{steps:4});await page.mouse.up();
  await expect.poll(async()=>(await initialFrame())?.camera.center).not.toEqual(original.center);
  loadingCamera=(await camera(page)).camera;
  await expect.poll(async()=>(await initialFrame())?.camera).toEqual(loadingCamera);
 }finally{release();countryRelease.resolve();}
 try{
  await ready(page,'canonical startup globe with graticule response held',{camera:loadingCamera,settled:true});
  await expect.poll(()=>gridHeld).toBe(true);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering.graticuleDrawCalls??0)).toBe(0);
 }finally{gridRelease.resolve();}
 await expect(canvas).toBeVisible();
 await expect(canvas).toHaveCSS('opacity','1');
 await expect(loading).toBeHidden();
 expect(catalogPacks.size).toBeGreaterThan(0);
 expect(await page.evaluate(()=>window.__pandoStartupUpload)).toBe(true);
 expect(await node.evaluate(element=>element===document.querySelector('#map canvas'))).toBe(true);
 await expect(page.locator('#viewer')).toHaveAttribute('data-initial-loading','false');
 const draft=await initialFrame();
 expect(draft?.phase).toBe('globe');
 const {presentedFrame:actual,navigationWorld}=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
 expect(navigationWorld.gpuReady).toBe(true);
 expect(navigationWorld.readyAt).toBeLessThanOrEqual(navigationWorld.firstMapAt);
 expect(draft.camera).toEqual(actual.camera);
 expect(draft.size).toEqual(actual.size);
 expect(draft.submittedTriangles).toBeGreaterThan(0);
 expect(draft.graticuleDrawCalls).toBe(0);
 // The user's grid preference is unchanged; the real layer appears
 // after publication without being a dependency of the first globe.
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering?.graticuleDrawCalls??0)).toBeGreaterThan(0);
 expect(draft.lod).toBe(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryLod.displayed));
 // The physical context must survive repeated frames after GPU activation.
 // In particular, a frame that reuses an already active context must not
 // reference the next-context local variables before their declaration.
 for(let i=0;i<3;i++){
  const previous=await page.evaluate(()=>{
   const frame=window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame;
   window.__PANDOLAB_MAP_HOST__.requestRepaint('physical-context-reuse');
   return frame.frameId;
  });
  await ready(page,'active physical context reuse '+i,{afterFrame:previous,settled:true});
 }
 const beforeNavigation=(await camera(page)).camera;
 const rect=await canvas.boundingBox();
 await page.mouse.move(rect.x+rect.width*.5,rect.y+rect.height*.45);
 await page.mouse.down();await page.mouse.move(rect.x+rect.width*.5+40,rect.y+rect.height*.45,{steps:4});await page.mouse.up();
 await expect.poll(async()=>(await camera(page)).camera.center).not.toEqual(beforeNavigation.center);
 await ready(page,'post-startup camera navigation',{settled:true});
 await expect(page.locator('#actionStatus.ui-snackbar')).toBeHidden();
 expect(await page.evaluate(()=>window.__pandoUnexpectedOffscreenDraws)).toEqual([]);
});

test('Three globe keeps its map ready and reuses loaded spatial chunks while navigating', async ({ browser, baseURL }) => {
 const context = await browser.newContext({ baseURL, viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1.5 });
 try {
  const page = await context.newPage();
  page.on('pageerror', error => console.error('Three globe page error:', error));
  page.on('console', message => { if (message.type() === 'error') console.error('Three globe error:', message.text()); });
  await page.addInitScript(() => {
   localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,appearance:{northUp:false},selection:{color:'#ff00fd',fillStrength:0}}));
   const prototype = window.WebGL2RenderingContext.prototype;
   window.globeBufferWrites = 0;
   for (const method of ['bufferData', 'bufferSubData']) {
    const original = prototype[method];
    prototype[method] = function (...args) {
     window.globeBufferWrites++;
     return original.apply(this, args);
    };
   }
  });
  await page.route('**/three-camera-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('./three-camera-fixture');
  const saved = { projection: 'globe', center: [3.12, 45.78], zoom: 2.75, bearing: 18, pitch: 0, roll: 0 };
  await page.evaluate(async view => {
   const { createBrowserProjectStorage } = await import(new URL('./assets/js/modules/browser-project-storage.js', location.href).href);
   const storage = createBrowserProjectStorage({ productMode: 'viewer', indexedDB,
    databaseName: 'pandolab-viewer', storeName: 'views', viewKey: 'active-view' });
   await storage.writeCamera('default-world', view);
  }, saved);
  const assetRequests = [];
  page.on('request', request => assetRequests.push(new URL(request.url()).pathname));
  const isBase = path => /\/globe-preview\/(countries|paths)\//.test(path);
  const baseRequests = () => assetRequests.filter(isBase);
  const completedBaseRequests = [];
  page.on('requestfinished', request => {
   const path = new URL(request.url()).pathname;
   if (isBase(path)) completedBaseRequests.push(path);
  });
  const expectNoDuplicateBaseRequests = () => expect(completedBaseRequests).toHaveLength(new Set(completedBaseRequests).size);
  await page.goto('./?debug=1');
  await expect(page.locator('#viewerStatus')).toHaveAttribute('data-ready', 'true', { timeout: 90_000 });
  await expect(page.locator('#map canvas')).toHaveCount(1);
  const canvas = page.locator('#map canvas');
  const box = await canvas.boundingBox();
  expect(await canvas.evaluate(element => element.width)).toBe(Math.floor(box.width * 1.5));
  expect((await camera(page)).camera).toEqual({...saved,zoom:await currentWorldFitZoom(page)});
  const scene = await page.evaluate(() => ({
   prepared: window.__PANDOLAB_VIEWER__.rendererStats().countrySlotCount,
   month: window.__PANDOLAB_VIEWER__.builtinMonth().month,
   expectedMonth: window.PANDOLAB_BUILD_META.globePreview.physicalMonth,
   owner: window.__PANDOLAB_VIEWER__.visibleTerritorialCount(),
   drawCalls: window.__PANDOLAB_VIEWER__.rendererStats().drawCalls,
   firstPublishedAt: window.__PANDOLAB_VIEWER__.rendererStats().performance.firstPublishedAt,
   labels: window.__PANDOLAB_VIEWER__.rendererStats().countryLabelCount,
   atlasEntries: window.__PANDOLAB_VIEWER__.rendererStats().labelAtlasEntries,
  }));
  expect(scene.prepared).toBeGreaterThan(0);
  expect(scene.month).toBe(scene.expectedMonth);
  expect(scene.owner).toBeGreaterThan(0);
  expect(scene.drawCalls).toBeGreaterThan(0);
  expect(scene.firstPublishedAt).toBeGreaterThan(0);
  expect(scene.labels).toBe(0);
  expect(scene.atlasEntries).toBe(0);
  const before = await canvas.screenshot();
  const middlePixel = await page.evaluate(async encoded => {
   const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))]));
   const pixel = new OffscreenCanvas(1, 1).getContext('2d');
   pixel.drawImage(bitmap, Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1, 0, 0, 1, 1);
   bitmap.close();
   return Array.from(pixel.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, before.toString('base64'));
  const expected = globeCountryRgb('FRA');
  expect(Math.max(...middlePixel.map((value, i) => Math.abs(value - expected[i])))).toBeLessThanOrEqual(1);
  const samplePerformance = async(stage) => {
   const metrics = await page.evaluate(() => {
    const stats = window.__PANDOLAB_VIEWER__.rendererStats(), canvas = document.querySelector('#map canvas');
    const gl = canvas.getContext('webgl2'), debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {source:window.PANDOLAB_BUILD_META.sourceCommit??null, data:window.PANDOLAB_BUILD_META.dataRevision,
     dpr:window.devicePixelRatio, width:canvas.width,height:canvas.height,renderer:debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),
     drawCount:stats.drawCount,drawCalls:stats.drawCalls,gpuObjects:stats.residentCache?.gpuObjects??null,firstPublishedAt:stats.performance.firstPublishedAt,
     phases:stats.performance.phases,spatial:stats.spatialRendering,residency:stats.residency,
     loadPipeline:stats.loadGate?{networkActive:stats.loadGate.active,networkQueued:stats.loadGate.queued,
      networkPeakActive:stats.loadGate.peakActive,networkHandoffs:stats.loadGate.handoffs,
      reservedBytes:stats.loadGate.reservedBytes,peakReservedBytes:stats.loadGate.peakBytes}:null,
     packetWorker:stats.packetWorker?{decodeBatches:stats.packetWorker.decodeBatches,decodeBatchPackets:stats.packetWorker.decodeBatchPackets,
      spatialIndexedPackets:stats.packetWorker.spatialIndexedPackets,decodeBatcher:stats.packetWorker.decodeBatcher}:null,
     meshLedger:stats.residentCache?.meshLedger??null,labelLedger:stats.labelAtlas?.pageLedger??null,
     bufferWrites:window.globeBufferWrites};
   });
   console.log('[viewer-performance]',JSON.stringify({stage,...metrics}));
   return metrics;
  };
  await samplePerformance('startup');
  const writes = await page.evaluate(() => window.globeBufferWrites);
  const startupRequests = baseRequests();
  expect(assetRequests.filter(path=>path.includes('/pick/'))).toEqual([]);
  const landSources = await page.evaluate(async () => {
   const meta = window.PANDOLAB_BUILD_META;
   const catalog = await fetch(meta.projectCatalogs.physicalLand.catalog).then(response => response.json());
   return [catalog.asset, catalog.modernCoast?.asset]
    .filter(Boolean).map(asset => new URL(asset.url, location.href).pathname);
  });
  expect(assetRequests.filter(path => landSources.includes(path))).toEqual([]);
  expect(startupRequests.some(path=>path.includes('/countries/'))).toBe(true);
  expect(startupRequests.length).toBeLessThan(await page.evaluate(()=>{
   const spec = window.PANDOLAB_BUILD_META.globePreview;
   return spec.territorialCatalog.counts.country + spec.territorialCatalog.counts.border;
  }));
  expectNoDuplicateBaseRequests();
  expect(writes).toBeGreaterThan(0);
  const pathCount=()=>assetRequests.filter(path=>path.includes('/paths/')).length;
  const beforeSelection=pathCount();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref => ref.id))).toEqual(['FRA']);
  expect(assetRequests.some(path=>path.includes('/pick/'))).toBe(false);
  expect(await page.evaluate(() => window.globeBufferWrites)).toBe(writes);
  const outlinePixels = async screenshot => page.evaluate(async encoded => {
   const image = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), char=>char.charCodeAt(0))]));
   const context = new OffscreenCanvas(image.width,image.height).getContext('2d');
   context.drawImage(image,0,0);
   const rgba = context.getImageData(0,0,image.width,image.height).data;
   image.close();
   let count=0;
   for(let pixel=0;pixel<rgba.length;pixel+=4)if(rgba[pixel]>250&&rgba[pixel+1]<5&&rgba[pixel+2]>247)count++;
   return count;
  },screenshot.toString('base64'));
  expect(await outlinePixels(before)).toBe(0);
  await expect.poll(async()=>outlinePixels(await canvas.screenshot())).toBeGreaterThan(20);
  const selectionWrites=await page.evaluate(() => window.globeBufferWrites);
  expect(selectionWrites).toBe(writes);
  expect(pathCount()).toBe(beforeSelection);
  // Record actual animation callback spacing during the same drag/zoom path.
  await page.evaluate(() => {
   const rows = []; let last = null;
   window.globeFrameProbe = {rows,active:true};
   const tick = time => {if (!window.globeFrameProbe.active)return;if(last!==null)rows.push(time-last);last=time;requestAnimationFrame(tick);};
   requestAnimationFrame(tick);
  });
  const movementStarted=performance.now();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 110, box.y + box.height / 2 + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await camera(page)).camera.center).not.toEqual(saved.center);
  const zoomBeforeWheel = (await camera(page)).zoom;
  await page.mouse.wheel(0, -80);
  await expect.poll(async () => (await camera(page)).zoom).toBeGreaterThan(zoomBeforeWheel);
  await ready(page, 'map after drag and zoom');
  const movementMs=performance.now()-movementStarted;
  const intervals=await page.evaluate(()=>{window.globeFrameProbe.active=false;return window.globeFrameProbe.rows;});
  const ordered=intervals.slice().sort((a,b)=>a-b);
  const quantile=q=>ordered.length?ordered[Math.min(ordered.length-1,Math.floor((ordered.length-1)*q))]:null;
  console.log('[viewer-performance-movement]',JSON.stringify({movementMs,frames:intervals.length,p50Ms:quantile(.5),p95Ms:quantile(.95),maxMs:ordered.at(-1)??null}));
  await samplePerformance('after drag and zoom');
  expectNoDuplicateBaseRequests();
  expect(await page.evaluate(() => window.__PANDOLAB_VIEWER__.rendererStats().renderer)).toBe('three');
  await expect.poll(() => page.evaluate(async () => {
   const count = window.__PANDOLAB_VIEWER__.rendererStats().drawCount;
   await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
   return window.__PANDOLAB_VIEWER__.rendererStats().drawCount - count;
  })).toBe(0);
  const dateCamera = (await camera(page)).camera;
  // This month shares the startup edition's territorial packets.
  const dateStarted=performance.now();
  await month(page, '2026-12');
  console.log('[viewer-performance-date]',JSON.stringify({elapsedMs:performance.now()-dateStarted,month:'2026-12'}));
  await samplePerformance('after month transition');
  expect((await camera(page)).camera).toEqual(dateCamera);
  expectNoDuplicateBaseRequests();
  const viewBeforeContextLoss = (await camera(page)).camera;
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().preservedScreen?.frameId??0)).toBeGreaterThan(0);
  await canvas.evaluate(element => {
   window.threeContextControl = element.getContext('webgl2').getExtension('WEBGL_lose_context');
   window.threeContextControl.loseContext();
  });
  await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.rendererStats().webglContextLost)).toBe(true);
  await expect(page.locator('#map canvas[data-globe-preserved-frame]')).toBeVisible();
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().mapReadiness.mapReady)).toBe(false);
  await page.evaluate(() => window.threeContextControl.restoreContext());
  await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.rendererStats().mapReadiness.mapReady)).toBe(true);
  expect((await camera(page)).camera).toEqual(viewBeforeContextLoss);
  await expect(page.locator('#map canvas[data-globe-preserved-frame]')).toHaveCount(0);
  await expect(canvas).toHaveCount(1);
  expectNoDuplicateBaseRequests();
 } finally {
  await context.close();
 }
});

test('Three globe preserves mobile DPR during pinch, drag and resize', async ({ browser, baseURL }) => {
 const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2.625,
  hasTouch: true, isMobile: true });
 try {
  const page = await context.newPage();
  await page.goto('./?debug=1');
  await expect(page.locator('#viewerStatus')).toHaveAttribute('data-ready', 'true', { timeout: 90_000 });
  const canvas = page.locator('#map canvas'), box = await canvas.boundingBox();
  expect(await canvas.evaluate(element => element.width)).toBe(Math.floor(box.width * 2.625));
  const points = span => [
   { id: 0, x: box.x + box.width / 2 - span, y: box.y + box.height / 2 },
   { id: 1, x: box.x + box.width / 2 + span, y: box.y + box.height / 2 },
  ];
  const zoom = async () => (await camera(page)).zoom;
  const before = await zoom(), cdp = await context.newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(30) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(68) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(zoom).toBeGreaterThan(before);
  const centerBefore=(await camera(page)).camera.center;
  const finger=(dx,dy)=>[{id:0,x:box.x+box.width/2+dx,y:box.y+box.height/2+dy}];
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:finger(0,0)});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:finger(45,16)});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await expect.poll(async()=>(await camera(page)).camera.center).not.toEqual(centerBefore);
  await page.setViewportSize({width:844,height:390});
  await expect.poll(()=>canvas.evaluate(element=>element.width===Math.floor(element.clientWidth*window.devicePixelRatio)&&
   element.height===Math.floor(element.clientHeight*window.devicePixelRatio))).toBe(true);
 } finally {
  await context.close();
 }
});

test('Viewer graticule can be hidden and restored on the globe',async({page})=>{
 await open(page);
 const canvas=page.locator('#map canvas');
 const toggle=async visible=>{
  await page.locator('#preferencesBtn').click();
  await page.locator('#preferencesGraticuleInput').setChecked(visible);
  await page.locator('#preferencesCloseBtn').click();
 };
 const initial=await canvas.screenshot();
 await toggle(false);
 await expect.poll(async()=>(await canvas.screenshot()).equals(initial)).toBe(false);
 await toggle(true);
 await expect.poll(async()=>(await canvas.screenshot()).equals(initial)).toBe(true);
});

test('Three globe keeps tiles and the graticule visible on every covered navigation frame',async({page})=>{
  // Keep actual map labels and grid enabled. Do not confuse selection
  // paint with missing territorial fill.
  await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{fillStrength:0}})));
  await open(page);
  await goToCoordinate(page,[10,45],4);
  const grid=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering?.graticuleDrawCalls??0);
  await expect.poll(grid).toBeGreaterThan(0);
  const expected=globeCountryRgb('FRA');
  // Three geographically independent inland samples. A majority of each
  // patch must be filled, rather than expecting a single pixel to be free
  // of the now-continuously displayed label and graticule strokes.
  const samples=[[3.12,45.78],[1.2,46.72],[2.48,46.52]];
  const checkFill=async(stage)=>{
    let last=null;
    try{
      await expect.poll(async()=>{
        const pixels=await readGeographicSamples(page,samples,7);
        if(!pixels)return 0;
        last=pixels.map(patch=>matchingPatchFraction(patch,expected));
        return Math.min(...last);
      },{timeout:45000,message:'France inland fill '+stage}).toBeGreaterThanOrEqual(.5);
    }finally{console.log('[viewer-france-patches]',JSON.stringify({stage,samples,matchingFractions:last}));}
    const spatial=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering);
    expect(spatial.meshDrawCalls).toBeGreaterThan(0);
    expect(spatial.submittedTriangles).toBeGreaterThan(0);
    expect(spatial.strokeDrawCalls).toBeGreaterThan(0);
  };
  await checkFill('before drag');
  const canvas=page.locator('#map canvas'),box=await canvas.boundingBox();
  const x=box.x+box.width*.5,y=box.y+box.height*.5;
  await page.mouse.move(x,y);await page.mouse.down();
  try{
    for(let step=1;step<=5;step++){
      const after=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
      await page.mouse.move(x+step*12,y+step*3);
      await ready(page,'covered graticule drag '+step,{afterFrame:after});
      expect(await grid()).toBeGreaterThan(0);
      await checkFill('drag '+step);
    }
  }finally{await page.mouse.up();}
  await ready(page,'settled graticule',{settled:true});
  expect(await grid()).toBeGreaterThan(0);
});

test('Three globe warm navigation reuses immutable tiles and prepared GPU buffers',async({page})=>{
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.addInitScript(()=>{
  const p=window.WebGL2RenderingContext.prototype;
  window.__warmGeometryWrites=0;window.__warmWriteKinds={};
  // Count real vertex/index uploads regardless of the declared usage hint.
  for(const name of ['bufferData','bufferSubData']){
   const original=p[name];
   p[name]=function(...args){
    if(this.canvas?.closest?.('#map')&&(args[0]===this.ARRAY_BUFFER||args[0]===this.ELEMENT_ARRAY_BUFFER)){
     window.__warmGeometryWrites++;
     const key=name+':'+args[0]+':'+(args[name==='bufferData'?1:2]?.byteLength??0);
     window.__warmWriteKinds[key]=(window.__warmWriteKinds[key]??0)+1;
    }
    return original.apply(this,args);
   };
  }
 });
 const requested=new Map();
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(/\/globe-preview\/(countries|paths|waters|lakes)\//.test(path))requested.set(path,(requested.get(path)??0)+1);
 });
 await open(page);
 // Below the label threshold, no label layout work can obscure a geometry
 // buffer upload. Warm both directions and the guard region before sampling.
 await goToCoordinate(page,[3.12,45.78],2.75);
 const box=await page.locator('#map canvas').boundingBox(),x=box.x+box.width*.5,y=box.y+box.height*.5;
 const drag=async()=>{
  await page.mouse.move(x,y);await page.mouse.down();
  try{
   for(const dx of [8,16,24,16,8,0]){
    const before=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
    await page.mouse.move(x+dx,y);
    await ready(page,'warm resident drag',{afterFrame:before});
    const s=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
    expect(s.spatialRendering.graticuleDrawCalls).toBeGreaterThan(0);
    expect(s.geometryLod.displayed).toBe(s.geometryLod.requested);
    expect(s.optionalErrors).toEqual([]);
   }
  }finally{await page.mouse.up();}
  await ready(page,'warm resident settle',{settled:true});
 };
 await drag();await drag();
 await expect.poll(()=>page.evaluate(()=>{
  const s=window.__PANDOLAB_VIEWER__.rendererStats();
  return s.loadGate.active+s.loadGate.queued+s.packetWorker.running+s.loadGate.reservedBytes;
 }),{timeout:60000}).toBe(0);
 // Allow the already scheduled settled refinement/prefetch to finish.
 await page.waitForTimeout(500);
 await expect.poll(()=>page.evaluate(()=>{
  const s=window.__PANDOLAB_VIEWER__.rendererStats();
  return s.loadGate.active+s.loadGate.queued+s.packetWorker.running+s.loadGate.reservedBytes;
 }),{timeout:60000}).toBe(0);
 const snapshot=()=>page.evaluate(()=>{
  const s=window.__PANDOLAB_VIEWER__.rendererStats();
  return {geometryWrites:window.__warmGeometryWrites,writeKinds:{...window.__warmWriteKinds},workerCancelled:s.packetWorker.cancelled,
   cacheMisses:s.territorialChunkCache.misses+s.physicalCache.misses,
   deferred:s.navigation.coverageDeferredFrames,fast:s.navigation.coveredFastFrames,
   reclaimPasses:s.residency.reclaimPasses,draws:s.drawCount};
 });
 const before=await snapshot(),networkBefore=[...requested.values()].reduce((a,b)=>a+b,0);
 await drag();
 const after=await snapshot(),networkAfter=[...requested.values()].reduce((a,b)=>a+b,0);
 console.log('[viewer-warm-navigation]',JSON.stringify({before,after,networkBefore,networkAfter}));
 expect(after.geometryWrites).toBe(before.geometryWrites);
 expect(after.workerCancelled).toBe(before.workerCancelled);
 expect(after.cacheMisses).toBe(before.cacheMisses);
 expect(after.deferred).toBe(before.deferred);
 expect(after.fast).toBeGreaterThan(before.fast);
 expect(networkAfter).toBe(networkBefore);
});

test('Three globe presents the same LOD after resize and on returning to a zoom',async({page})=>{
 await open(page);
 const byZoom=new Map();
 for(const zoom of [2.75,4,6,8,4,2.75]){
  await goToCoordinate(page,[2.3488,48.8534],zoom);
  // A camera can be accepted with a resident coarse frame before the exact
  // spatial/LOD preparation completes. Require the full tier without forcing
  // a new camera input, and keep the resize/revisit assertions below.
  await expect.poll(()=>page.evaluate(()=>{
    const s=window.__PANDOLAB_VIEWER__.rendererStats();
    return s.geometryLod.displayed===s.geometryLod.requested
      &&s.certifiedRevision===s.displayedRevision&&!s.moving;
  }),{timeout:90_000,message:'Exact globe LOD did not settle at zoom '+zoom}).toBe(true);
  const stats=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
  expect(stats.geometryLod.displayed).toBe(stats.geometryLod.requested);
  expect(stats.optionalErrors).toEqual([]);
  const lod=stats.geometryLod.displayed;
  expect(Number.isInteger(lod)).toBe(true);
  if(byZoom.has(zoom))expect(lod).toBe(byZoom.get(zoom));
  byZoom.set(zoom,lod);
  const width=page.viewportSize().width===840?1024:840;
  await page.setViewportSize({width,height:680});
  await ready(page,'same zoom resized',{settled:true});
  await expect.poll(()=>page.evaluate(()=>{
    const s=window.__PANDOLAB_VIEWER__.rendererStats();
    return s.geometryLod.displayed===s.geometryLod.requested
      &&s.certifiedRevision===s.displayedRevision&&!s.moving;
  }),{timeout:90_000,message:'Exact globe LOD did not settle after resize at zoom '+zoom}).toBe(true);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryLod.displayed)).toBe(lod);
 }
 expect(new Set(byZoom.values()).size).toBeGreaterThan(1);
});

test('Three globe places and selects a built-in city at its geographic position', async ({page})=>{
 await page.goto('./?debug=1');
 await ready(page,'Three globe city startup');
 const paris=[2.3488,48.8534];
 await goToCoordinate(page,paris,8);
 await month(page,'2020-06');
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().placeLabelCount),{timeout:60_000}).toBeGreaterThan(0);
 await clickGeographicPoint(page,paris);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(({domain,id})=>({domain,id}))))
  .toEqual([{domain:'label',id:'builtin:place:geonames:2988507'}]);
});

test('Three globe does not fetch or expose river layers', async ({page})=>{
 const riverRequests=new Set();
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if (/\/globe-preview\/(?:rivers|river-detail)\//.test(path))riverRequests.add(path);
 });
 await page.goto('./?debug=1');
 await ready(page,'Three globe lakes-only startup');
 // The startup catalog covers the whole globe, including areas outside this camera.
 const pages=await page.evaluate(()=>window.PANDOLAB_BUILD_META.globePreview.physical.catalog.pages.map(row=>row.role));
 expect(pages).toContain('lake');
 expect(pages).not.toContain('river');
 expect(pages).not.toContain('detail');
 await goToCoordinate(page,[2.3488,48.8534],12);
 await ready(page,'Three globe lakes-only zoom',{settled:true});
 await page.locator('#preferencesBtn').click();
 const settings=page.getByRole('dialog',{name:'설정'});
 await expect(settings.getByRole('checkbox',{name:'호수',exact:true})).toBeVisible();
 await expect(settings.getByRole('checkbox',{name:/강|하천/})).toHaveCount(0);
 const frame=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame);
 expect(frame).not.toBeNull();
 expect(riverRequests.size,'요청한 하천 패킷 예시 '+[...riverRequests].slice(0,2).join(', ')).toBe(0);
});

// Read the immutable published catalog independently of the running renderer.
// A changed source pin may legitimately add/remove objects or geometry versions.
async function readPinnedGlobeHistory(page){
  const spec=await page.evaluate(()=>window.PANDOLAB_BUILD_META.globePreview);
  const response=await page.request.get(new URL(spec.historyCatalog.url,page.url()).href);
  expect(response.ok()).toBe(true);
  const bytes=await response.body(),asset=spec.historyCatalog;
  expect(bytes.length).toBe(asset.compressedBytes);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
  const decoded=gunzipSync(bytes,{maxOutputLength:asset.decodedBytes});
  expect(decoded.length).toBe(asset.decodedBytes);
  const catalog=JSON.parse(decoded.toString('utf8')),base=spec.countrySlots.map((_,index)=>index);
  const moments=catalog.historyTimeline,history=catalog.history;
  return month=>{
    const key=globeHistoryMonthKey(month);
    const moment=moments.findLast(([date])=>globeHistoryMonthKey(date)<=key);
    expect(moment,'pinned history contains '+month).toBeDefined();
    const index=moment[1];
    if(index===-1)return base;
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(history.rows.length);
    let slots=[];
    for(let i=index-index%history.stride;i<=index;i++)slots=decodeGlobeHistoryList(slots,history.rows[i][1]);
    expect(new Set(slots).size).toBe(slots.length);
    return slots;
  };
}

test('Three globe switches to changed historical meshes and reuses them on return', async ({page})=>{
 const historyRequests=[];
 page.on('requestfinished',request=>{
  const path=new URL(request.url()).pathname;
  if(/\/globe-preview\/(?:historical\/countries|paths)\//.test(path))historyRequests.push(path);
 });
 await page.goto('./?debug=1');
 await ready(page,'Three globe historical startup');
 await goToCoordinate(page,[46.7,39.8],2.75);
 const expectedSlots=await readPinnedGlobeHistory(page);
 const canvas=page.locator('#map canvas'),modernMap=await canvas.screenshot();
 const active=()=>page.evaluate(()=>{
  const viewer=window.__PANDOLAB_VIEWER__,stats=viewer.rendererStats();
  return {month:stats.presentedFrame.month,slots:stats.presentedFrame.territorialSlots,
   count:stats.countrySlotCount,changed:stats.activeHistoricalTerritories};
 });
 const base=await active(),initialCamera=(await camera(page)).camera;
 const assertMonth=async(value)=>{
  const expected=expectedSlots(value);
  const baseCount=await page.evaluate(()=>window.PANDOLAB_BUILD_META.globePreview.countrySlots.length);
  await expect.poll(active).toEqual({month:value,slots:expected,count:expected.length,
   changed:expected.filter(slot=>slot>=baseCount).length});
  expect((await camera(page)).camera).toEqual(initialCamera);
 };
 await assertMonth(base.month);
 await month(page,'2020-12');
 await assertMonth('2020-12');
 const first=await active();
 expect(first.slots).not.toEqual(base.slots);
 expect(first.changed).toBeGreaterThan(0);
 await expect.poll(()=>historyRequests.length).toBeGreaterThan(0);
 await expect.poll(async()=>(await canvas.screenshot()).equals(modernMap)).toBe(false);
 const visited=new Set(historyRequests);
 const downloads=()=>historyRequests.filter(path=>visited.has(path)).length;
 const initialDownloads=downloads();
 await month(page,base.month);
 await assertMonth(base.month);
 await expect.poll(async()=>(await canvas.screenshot()).equals(modernMap)).toBe(true);
 await month(page,'2020-12');
 await assertMonth('2020-12');
 expect(await active()).toEqual(first);
 // Adjacent-date prefetch may download different packets; a revisit must
 // reuse the successfully downloaded historical packets already visited.
 expect(downloads()).toBe(initialDownloads);
 for(const value of ['1991-12','1910-07','-0001-12','0001-01']){
  await month(page,value);
  await assertMonth(value);
 }
});

async function openGeographicSampleMap(page){
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,backgrounds:{viewer:{graticule:false}}})));
 await page.goto('./?debug=1');
 await ready(page,'geographic samples startup');
 const go=(center,zoom)=>goToCoordinate(page,center,zoom);
 const rgb=hex=>hex.slice(1).match(/../g).map(value=>parseInt(value,16));
 const paint=async(coordinate,hex)=>expect.poll(async()=>{
  const actual=await readGeographicPixel(page,coordinate);
  return actual?Math.max(...rgb(hex).map((value,index)=>Math.abs(actual[index]-value))):Infinity;
 },{message:'Geographic pixel: '+coordinate.join(',')+' expected '+hex}).toBeLessThanOrEqual(1);
 return {go,paint};
}

// Source coordinates, not a previously rendered image, define the coast.
// Choose points clear of the stroke and antialiasing on opposite sides of
// the current pinned boundary in the original test region.
function coastSamples(geometry,near){
 const polygons=geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
 const segments=polygons.flatMap(p=>p.flatMap(r=>r.slice(1).map((b,i)=>[r[i],b])));
 const containsRing=([x,y],ring)=>{
  let inside=false;
  for(let i=1;i<ring.length;i++){
   const [ax,ay]=ring[i-1],[bx,by]=ring[i];
   if((ay>y)!==(by>y)&&x<ax+(bx-ax)*(y-ay)/(by-ay))inside=!inside;
  }
  return inside;
 };
 const inside=point=>polygons.some(p=>containsRing(point,p[0])&&!p.slice(1).some(r=>containsRing(point,r)));
 const closest=([x,y],[[ax,ay],[bx,by]])=>{
  const dx=bx-ax,dy=by-ay,t=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy||1)));
  return [ax+t*dx,ay+t*dy];
 };
 const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
 const nearby=segments.map(segment=>({segment,center:closest(near,segment)}))
  .map(row=>({...row,distance:distance(row.center,near)}))
  .filter(row=>row.distance<0.25).sort((a,b)=>a.distance-b.distance);
 for(const {segment:[a,b],center} of nearby.slice(0,64)){
  const dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);
  if(!length)continue;
  for(const offset of [0.008,0.015]){
   const pair=[1,-1].map(sign=>[center[0]-sign*dy*offset/length,center[1]+sign*dx*offset/length]);
   if(inside(pair[0])===inside(pair[1]))continue;
   if(pair.some(point=>segments.some(segment=>distance(point,closest(point,segment))<0.003)))continue;
   return {center,land:inside(pair[0])?pair[0]:pair[1],ocean:inside(pair[0])?pair[1]:pair[0]};
  }
 }
 throw Error('No clear source coastline samples near '+near.join(','));
}

test('Three globe uses territorial coastlines for coastal fill',async({page})=>{
 const {go,paint}=await openGeographicSampleMap(page);
 const meta=await page.evaluate(()=>window.PANDOLAB_BUILD_META);
 const url=new URL(meta.projectCatalogs.territorial.catalog,page.url());
 const response=await page.request.get(url.href);
 expect(response.ok()).toBe(true);
 const index=await response.json();
 const inspection=inspectionSource(meta.historyBounds,{
  async loadAsset(spec,phase,key,label,decode){
   const response=await page.request.get(spec.url);
   expect(response.ok()).toBe(true);
   const bytes=await response.body();
   expect(createHash('sha256').update(bytes).digest('hex')).toBe(spec.sha256);
   return {value:decode(spec.encoding==='gzip'?gunzipSync(bytes):bytes)};
  }
 },page.url());
 const history=await inspection.index();
 for(const [code,near,color] of [
  ['NCL',[166.216213,-22.126016],globeCountryHex('FRA')],
  ['CHL',[-74.209291,-42.942997],globeCountryHex('CHL')],
 ]){
  const identity=index.sourceIdentities.find(row=>row.sourceEntityIds.includes('source:'+code));
  expect(identity,'source identity '+code).toBeDefined();
  const slot=meta.globePreview.countrySlots.find(row=>row.id===identity.projectEntityId);
  expect(slot,'current territory '+code).toBeDefined();
  const asset=index.geometryAssets.find(row=>row.id===slot.geometry.id&&row.version===slot.geometry.version);
  expect(asset.contentSha256).toBe(slot.geometry.contentSha256);
  const revision=history.bindings[JSON.stringify([slot.id,asset.id,asset.version])];
  const geometry={type:asset.type,coordinates:await inspection.coordinates(revision)};
  expect(createHash('sha256').update(JSON.stringify(geometry)).digest('hex')).toBe(asset.contentSha256);
  const {center,land,ocean}=coastSamples(geometry,near);
  await go(center,10);
  await paint(land,color);await paint(ocean,'#c8dde6');
  if(code==='CHL'){
   // Finish the camera jump's outstanding detail requests before measuring
   // whether the palette change itself downloads any geometry.
   await ready(page,'Chilean coast before palette change',{settled:true});
   await expect.poll(()=>page.evaluate(()=>{
    const {geometryLod,loadGate,packetWorker}=window.__PANDOLAB_VIEWER__.rendererStats();
    return geometryLod.requested===geometryLod.displayed&&
      loadGate.active+loadGate.queued+loadGate.reservedBytes+packetWorker.running===0;
   }),{timeout:60000}).toBe(true);
   // The blank map makes the dark contour unambiguous on both sides.
   const fills=[];
   page.on('request',request=>{
    if(/\/globe-preview\/(countries|paths|land)\//.test(request.url()))fills.push(request.url());
   });
   for(const enabled of [false,true]){
    await page.locator('#preferencesBtn').click();
    await page.locator('#preferencesObjectColorsInput').setChecked(enabled);
    await page.locator('#preferencesCloseBtn').click();
    await paint(ocean,enabled?'#c8dde6':'#ffffff');
    await paint(land,enabled?color:'#f1f1f1');
    if(!enabled)await expect.poll(async()=>{
     const patch=(await readGeographicSamples(page,[center],3))?.[0];
     return patch?.some(pixel=>Math.max(...pixel)<190)??false;
    },{message:'Visible shore on the blank map'}).toBe(true);
   }
   expect(fills).toEqual([]);
  }
 }
});

for(const interaction of ['Hover','Selection'])test(`${interaction} uses resident country strokes without fetching outline geometry`,async({page})=>{
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{color:'#ff00fd',fillStrength:0}})));
 await open(page);
 await page.mouse.move(1,1);
 const coordinate=[13.4,52.52];
 await goToCoordinate(page,coordinate,5);
 await ready(page,'German outline',{coordinate,settled:true});
 await expect.poll(()=>page.evaluate(()=>{
  const {requested,displayed}=window.__PANDOLAB_VIEWER__.rendererStats().geometryLod;
  return requested===displayed;
 }),{timeout:60_000}).toBe(true);
 const {point,rect}=await page.evaluate(readPresentedFrame,{coordinate,settled:true});
 const requests=[];
 page.on('request',request=>{if(request.url().includes('/globe-preview/paths/'))requests.push(request.url());});
 const outlinePixels=async()=>{
  const png=await page.locator('#map canvas:not([data-globe-preserved-frame])').screenshot({scale:'css'});
  return page.evaluate(async encoded=>{
   const image=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))]));
   const ctx=new OffscreenCanvas(image.width,image.height).getContext('2d');
   ctx.drawImage(image,0,0);image.close();
   const rgba=ctx.getImageData(0,0,ctx.canvas.width,ctx.canvas.height).data;
   let pixels=0;
   for(let i=0;i<rgba.length;i+=4)if(rgba[i]>200&&rgba[i+1]<140&&rgba[i+2]>190)pixels++;
   return pixels;
  },png.toString('base64'));
 };
  expect(await outlinePixels()).toBe(0);
  if(interaction==='Hover'){
   await page.mouse.move(rect.x+point[0],rect.y+point[1]);
   await expect(page.locator('[data-kind="country"]')).toContainText('독일');
  }else{
   // Keep the Berlin city label out of the territorial pick.
   await clickGeographicPoint(page,[10.53,51.72]);
   await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id))).toContain('DEU');
   await page.mouse.move(1,1);
  }
  await expect.poll(outlinePixels).toBeGreaterThan(20);
  expect(requests).toEqual([]);
});

test('Three globe preserves polar, date-line and microstate surfaces',async({page})=>{
 const {go,paint}=await openGeographicSampleMap(page);
 async function highlight(coordinate,id,name){
  await ready(page,'hover target '+id,{coordinate,settled:true});
  const {point,rect}=await page.evaluate(readPresentedFrame,{coordinate});
  await page.mouse.move(1,1);
  await page.mouse.move(rect.x+point[0],rect.y+point[1]);
  await expect(page.locator('[data-kind="country"]')).toContainText(name);
  await clickGeographicPoint(page,coordinate);
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id))).toContain(id);
  await page.mouse.move(1,1);
  await page.keyboard.press('Escape');
 }
 const ant=[20,-85],north=[0,89.9];
 await go(ant,5);await paint(ant,'#e9e9e9');
 await go(ant,2.75);await clickGeographicPoint(page,ant);
 expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items)).toEqual([]);
 await go(north,5);await paint(north,'#c8dde6');
 await go([180,-16.86],12);
 await paint([179.99,-16.86],globeCountryHex('FJI'));
 await paint([-179.99,-16.86],globeCountryHex('FJI'));
 await paint([180,-16.86],globeCountryHex('FJI'));
 await highlight([-179.99,-16.86],'FJI','피지');
 await go([126.5,33.54],10);
 await paint([126.47,33.42],globeCountryHex('KOR'));
 await paint([126.47,33.66],'#c8dde6');
 // Sample inside the polygon beside the country label at this zoom.
 const vatican=[12.45375,41.90308];
 await go([12.4534,41.9033],17);
 await paint(vatican,globeCountryHex('VAT'));
 await clickGeographicPoint(page,vatican);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(row=>row.id))).toContain('VAT');
});

test('Cameroon federation chooser releases the next map click after Escape',async({page})=>{
 const {go}=await openGeographicSampleMap(page);
 await month(page,'1962-02');
 await go([9.44,4.05],9);
 const west=[9.35841454,4.04347907],east=[9.40392867,3.92782869];
 const chooser=page.locator('#objectChooser');
 const options=chooser.getByRole('option');
 await clickGeographicPoint(page,west);
 await expect(options.first()).toBeFocused();
 await page.keyboard.press('Escape');
 await expect(chooser).toBeHidden();
 // The east point would land on the previous chooser's parent option.
 for(const [point,name,id] of [[east,'동카메룬','CME'],[west,'서카메룬','CMW']]){
  await clickGeographicPoint(page,point);
  await expect(options).toHaveText(['카메룬',name]);
  await chooser.getByRole('option',{name,exact:true}).click();
  await expect(chooser).toBeHidden();
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(row=>row.id))).toEqual([id]);
 }
});

test('territorial color follows Soviet parent and restores independent Ukraine',async({page})=>{
 const {go,paint}=await openGeographicSampleMap(page);
 const initial=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.builtinMonth().month);
 const point=[32,48];
 await go(point,3);
 await paint(point,globeCountryHex('UKR'));
 await month(page,'1991-07');
 // Approved USSR color #a3101f blended at 75% over #f1f1f1.
 await paint(point,'#b74854');
 await month(page,initial);
 await paint(point,globeCountryHex('UKR'));
});

test('Three globe switches historical territories and water in the same dated frame',async({page})=>{
 await page.goto('./?debug=1');
 await ready(page,'dated physical startup');
 const state=()=>page.evaluate(()=>{
  const viewer=window.__PANDOLAB_VIEWER__,stats=viewer.rendererStats();
  return {month:viewer.builtinMonth().month,water:stats.physicalWaterIds,territories:stats.countrySlotCount};
 });
 await goToCoordinate(page,[58,43],2.75);
 const initialCamera=(await camera(page)).camera,before=await state();
 // The same point in the eastern Aral basin is dry today and submerged in 1923.
 const aralPoint=[60.6,45.4];
 const colorAtAral=()=>readGeographicPixel(page,aralPoint);
 const land=globeCountryRgb('KAZ');
 await expect.poll(colorAtAral,{timeout:15000}).toEqual(land);
 await month(page,'1923-11');
 const dated=await state();
 expect(dated).toMatchObject({month:'1923-11',water:expect.arrayContaining(['waterbody:aral','waterbody:caspian'])});
 expect(dated.territories).toBeLessThan(before.territories);
 expect((await camera(page)).camera).toEqual(initialCamera);
 await expect.poll(colorAtAral,{timeout:15000}).toEqual([200,221,230]);

 await month(page,before.month);
 expect(await state()).toEqual(before);
 await expect.poll(colorAtAral,{timeout:15000}).toEqual(land);
});

test('Three globe selects dated water with Core identities',async({page})=>{
 await page.setViewportSize({width:1280,height:800});
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{color:'#ff00fd',fillStrength:1}})));
 await page.goto('./?debug=1');
 await ready(page,'Three globe hydro selection startup');
 const canvas=page.locator('#map canvas');
 const caspian=[51,42];
 await goToCoordinate(page,caspian,2.75);
 await month(page,'1923-11');
 const unselectedLake=await canvas.screenshot();
 await clickGeographicPoint(page,caspian);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id))).toEqual(['waterbody:caspian']);
 await expect.poll(async()=>(await canvas.screenshot()).equals(unselectedLake)).toBe(false);
});
test('Dniester Liman and two Finnish lakes render as Hydro over territory',async({page})=>{
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,backgrounds:{viewer:{graticule:false}},selection:{fillStrength:0}})));
 await page.goto('./?debug=1');
 await ready(page,'Reviewed lakes startup');
 await expect.poll(()=>page.evaluate(()=>window.PANDOLAB_BUILD_META.projectCatalogs.lakes.version))
  .toBe(HYDRO_DATA_VERSION);
 const toggleLakes=async enabled=>{
  await page.locator('#preferencesBtn').click();
  await page.locator('#preferencesLakesInput').setChecked(enabled);
  await page.locator('#preferencesCloseBtn').click();
 };
 const verifyLake=async(lon,lat,territory,water)=>{
  const coordinate=[lon,lat];
  await goToCoordinate(page,coordinate,10);
  const sample=async(enabled,expected)=>{
    const previous=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
    await toggleLakes(enabled);
    await ready(page,'lake visibility '+enabled+' '+coordinate.join(','),{afterFrame:previous,settled:true});
    let pixel=null;
    try{
      // Verify the actual reviewed coordinate at the accepted camera.
      // The canvas centre is displaced by the safe-inset projection.
      await expect.poll(async()=>{
        pixel=await readGeographicPixel(page,coordinate);return pixel;
      },{timeout:45000,message:(enabled?'Visible Hydro lake':'Territorial fill')+' at '+coordinate.join(',')}).toEqual(expected);
    }finally{console.log('[viewer-lake-pixel]',JSON.stringify({coordinate,enabled,expected,actual:pixel}));}
  };
  await sample(false,territory);await sample(true,water);
 };
 const ukraine=globeCountryRgb('UKR');
 await verifyLake(30.36,46.24,ukraine,[200,221,230]);
 // The same lake palette follows the switch to the blank map.
 await page.locator('#preferencesBtn').click();
 await page.locator('#preferencesObjectColorsInput').setChecked(false);
 await page.locator('#preferencesCloseBtn').click();
 await verifyLake(21.288,60.864,[241,241,241],[255,255,255]);
 await verifyLake(22.87,63.73,[241,241,241],[255,255,255]);
 await clickGeographicPoint(page,[22.87,63.73]);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(({domain,type})=>[domain,type])))
  .toEqual([['hydro','lake']]);
 const inspector=await page.context().newPage();
 try{
  await inspector.goto('./?inspect=1&debug=1');
  await ready(inspector,'Dniester Liman inspector');
  await expect.poll(()=>inspector.evaluate(()=>({readOnly:window.__PANDOLAB_VIEWER__.readOnly,
   hydroVersion:window.PANDOLAB_BUILD_META.projectCatalogs.lakes.version})))
   .toEqual({readOnly:true,hydroVersion:HYDRO_DATA_VERSION});
 }finally{await inspector.close();}
});

test('Viewer paints the correct search layout before startup completes',async({browser,baseURL})=>{
 for(const [width,height,layout,touch] of [[320,568,'mobile',true],[390,844,'mobile',true],[844,390,'phone-landscape',true],
  [1024,768,'compact',true],[1440,900,'wide',false]]){
  const context=await browser.newContext({baseURL,viewport:{width,height},isMobile:touch,hasTouch:touch});
  let release;
  try{
   const page=await context.newPage();
   const pending=new Promise(resolve=>{release=resolve;});
   await page.route(/\/assets\/js\/viewer\.js(?:\?|$)/,async route=>{await pending;await route.abort();});
   await page.goto('./',{waitUntil:'commit'});
   await page.waitForFunction(()=>performance.getEntriesByName('first-contentful-paint').length>0);
   await expect(page.locator('#viewer')).toHaveAttribute('data-layout',layout);
   await expect(page.locator('body')).toHaveAttribute('data-layout',layout);
   await expect(page.getByRole('banner').getByRole('button',{name:'설정'})).toBeVisible();
   await expect(page.locator('#reviewPanelBtn')).toBeHidden();
   const input=page.getByRole('searchbox',{name:'검색'});
   await expect(input).toBeVisible();
   await expect(input).toBeDisabled();
   await expect(input).toHaveAttribute('placeholder','검색어를 입력하세요');
   const header=await page.getByRole('banner').boundingBox(),box=await input.boundingBox();
   expect(box.x).toBeGreaterThan(header.x);
   expect(box.x+box.width).toBeLessThan(header.x+header.width);
   const picker=page.locator('#mapPickerBtn'),name=picker.locator('.map-picker-name');
   const phone=layout==='mobile'||layout==='phone-landscape';
   await expect(name).toBeVisible({visible:!phone});
   await name.evaluate(node=>{node.textContent='세계지도';});
   await expect(picker).toHaveAccessibleName('지도 선택, 세계지도');
   await expect(name).toBeVisible({visible:!phone});
   if(phone)expect(await input.boundingBox()).toEqual(box);
   const globe=await picker.locator('svg').first().boundingBox();
   const gear=await page.locator('#preferencesBtn svg').boundingBox();
   expect(globe.x-header.x).toBeCloseTo(header.x+header.width-gear.x-gear.width,0);
  }finally{release?.();await context.close();}
 }
});

test('north-up preference persists and restores the heading after a polar drag',async({page})=>{
  await open(page);
  const lock=page.getByRole('checkbox',{name:'북쪽을 위로 고정'});
  await page.locator('#preferencesBtn').click();
  await expect(lock).toBeChecked();
  await lock.uncheck();
  await page.reload();
  await ready(page,'free rotation restored');
  await page.locator('#preferencesBtn').click();
  await expect(lock).not.toBeChecked();
  await page.locator('#preferencesCloseBtn').click();
  await goToCoordinate(page,[25,89],3);
  const box=await page.locator('#map canvas').boundingBox(),x=box.x+box.width/2,y=box.y+box.height/2;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x,y+60,{steps:5});
  await page.mouse.up();
  await expect.poll(async()=>Math.abs((await camera(page)).camera.bearing)).toBeGreaterThan(150);
  await ready(page,'crossed north pole',{settled:true});
  await page.locator('#preferencesBtn').click();
  const before=(await camera(page)).camera;
  await lock.check();
  await expect.poll(async()=>(await camera(page)).camera.bearing).toBe(0);
  const after=(await camera(page)).camera;
  expect(after.center).toEqual(before.center);
  expect(after.zoom).toBe(before.zoom);
});

test('Viewer navigation uses readable controls across layouts and themes',async({browser,baseURL,page})=>{
 const install=async target=>{
  await target.addInitScript(()=>{
   const get=window.getComputedStyle.bind(window);
   window.getComputedStyle=(element,...args)=>element.style?.color.toLowerCase()==='accentcolor'
    ?{color:'rgb(0, 117, 255)'}:get(element,...args);
  });
  await open(target);
  await target.addStyleTag({content:'.ui-button { transition: none !important; }'});
 };
 const palette=async(target,{theme,layout,mobile=false})=>{
  await target.emulateMedia({colorScheme:theme});
  await expect(target.locator('html')).toHaveAttribute('data-theme',theme);
  await expect(target.locator('#viewer')).toHaveAttribute('data-layout',layout);
  const read=selector=>target.locator(selector).evaluate(button=>{
   const style=getComputedStyle(button),tokens=getComputedStyle(button.closest('.ui-dialog-card'));
   return {ink:style.color,fill:style.backgroundColor,edge:style.borderTopColor,paper:tokens.backgroundColor,
    states:['--accent','--ui-button-selected','--ui-control-bg-pressed','--text','--focus-ring'].map(key=>style.getPropertyValue(key))};
  });
  const bar=target.getByRole('banner');
  const preferences=bar.getByRole('button',{name:'설정',exact:true});
  await expect(bar).toBeVisible();
  await expect(bar.getByText('판도연구소',{exact:true})).toHaveCount(0);
  await expect(bar.getByRole('button').first()).toHaveAccessibleName('지도 선택, 세계지도');
  const bounds=await bar.boundingBox(),map=await target.locator('#map').boundingBox();
  expect(map.y).toBe(0);
  expect(map.height).toBe(target.viewportSize().height);
  expect(bounds.x + bounds.width/2).toBeCloseTo(map.width/2,0);
  expect(bounds.x).toBeGreaterThan(0);
  if(mobile)await preferences.tap();
  else await preferences.click();
  await expect(target.locator('#preferencesCloseBtn')).toBeVisible();
  await target.mouse.move(0,0);
  const settings=await read('#preferencesCloseBtn');
  await expect(target.getByRole('button',{name:'설정 닫기'})).toBeVisible();
  await expect(target.locator('#preferencesTitle')).toHaveCSS('color',settings.ink);
  expect(settings.ink).not.toBe(settings.paper);
  await expect(target.getByRole('button',{name:'시스템',exact:true})).toHaveAttribute('aria-pressed','true');
  expect(await target.locator('.preferences-fields').evaluate(body=>body.scrollWidth<=body.clientWidth+1)).toBe(true);
  if(!mobile){
   const button=target.locator('#preferencesCloseBtn');await button.hover();
   expect((await read('#preferencesCloseBtn')).ink).toBe(settings.ink);
   await target.mouse.down();expect((await read('#preferencesCloseBtn')).ink).toBe(settings.ink);
   await target.mouse.up();
  }else await target.locator('#preferencesCloseBtn').click();
  await expect(preferences).toBeFocused();
  const trigger=bar.getByRole('button',{name:'지도 선택, 세계지도'});
  await trigger.click();
  const choice=target.getByRole('dialog',{name:'지도 선택'}).getByRole('button',{name:'세계지도'});
  await expect(choice).toHaveAttribute('aria-current','true');
  const check=choice.locator('svg');
  expect(await check.evaluate(icon=>getComputedStyle(icon).color)).toBe(
   await choice.evaluate(button=>getComputedStyle(button).color));
  await target.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  return settings;
 };
 await page.setViewportSize({width:1440,height:900});
 await install(page);
 const wide={light:await palette(page,{theme:'light',layout:'wide'}),dark:await palette(page,{theme:'dark',layout:'wide'})};
 expect(wide.light.fill).not.toBe(wide.dark.fill);
 const context=await browser.newContext({baseURL,viewport:{width:1024,height:768},hasTouch:true,isMobile:true});
 try{
  const touch=await context.newPage();await install(touch);
  for(const [width,height,layout] of [[1024,768,'compact'],[390,844,'mobile'],[844,390,'phone-landscape']]){
   await touch.setViewportSize({width,height});
   for(const theme of ['light','dark'])
    expect(await palette(touch,{theme,layout,mobile:layout!=='compact'})).toEqual(wide[theme]);
  }
 }finally{await context.close();}
});

async function month(page,value){
  const separator=value.lastIndexOf('-'),year=value.slice(0,separator),month=value.slice(separator+1);
  await page.locator('#timelineDateButton').click();
  await page.locator('#timelineViewUnit').selectOption('month');
  await page.locator('#timelineYearInput').fill(year);
  await page.locator('#timelineMonthInput').selectOption(String(Number(month)));
  const before=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame);
  const started=performance.now();
  await page.locator('#timelineGoBtn').click();
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.documentState().timelineCursor),{timeout:60_000}).toBe(value);
  console.log('[viewer-ready]',JSON.stringify({stage:`month ${value}`,milestone:'cursor accepted',elapsedMs:Math.round(performance.now()-started)}));
  await ready(page,`month ${value}`,{month:value,afterFrame:before&&before.month!==value?before.frameId:null});
}

test('timeline displays one line and changes month through the dropdown', async ({page}) => {
  await open(page);
  const current = await page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth().month);
  const [year, currentMonth] = current.split('-').map(Number);
  const button = page.locator('#timelineDateButton'), label = page.locator('#timelineDateButtonText');
  await expect(label).toHaveText(`${year}년 ${currentMonth}월`);
  await expect(button).toHaveAccessibleName(`${year}년 ${currentMonth}월, 현재 월 기준, 시점 직접 입력`);
  await page.locator('#timelinePreviousYear').click();
  await expect(label).toHaveText(`${year - 1}년 말`);
  await expect(button).toHaveAccessibleName(`${year - 1}년 말, 연말 기준, 시점 직접 입력`);
  await page.locator('#timelineDateButton').click();
  await page.locator('#timelineViewUnit').selectOption('month');
  await expect(page.locator('#timelineMonthFields button')).toHaveCount(0);
  await page.getByRole('combobox', {name: '월', exact: true}).selectOption('7');
  await expect(label).toHaveText(`${year - 1}년 말`);
  await page.locator('#timelineGoBtn').click();
  await expect(label).toHaveText(`${year - 1}년 7월`);
  await expect(button).toHaveAccessibleName(`${year - 1}년 7월, 월말 기준, 시점 직접 입력`);
  await page.setViewportSize({width: 320, height: 690});
  await expect(page.locator('#viewer')).toHaveAttribute('data-layout', 'mobile');
  await expect(label).toHaveCSS('white-space', 'nowrap');
  expect(await label.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

for (const touch of [false, true]) {
  test(`상단 지도 이름으로 목록을 열고 현재 월로 돌아간다 (${touch ? '모바일' : '데스크톱'})`, async ({browser, baseURL}) => {
    const context = await browser.newContext({baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? {width: 390, height: 844} : {width: 1280, height: 800}});
    try {
      const page = await context.newPage();
      await open(page);
      const currentMonth = await page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth().month);
      const previousYearEnd = String(Number(currentMonth.slice(0, 4)) - 1) + '-12';
      await month(page, previousYearEnd);
      await search(page,touch);
      const detail = page.locator('#objectDetailSurface');
      await expect(detail.getByRole('heading',{name:'대한민국'})).toBeVisible();
      const camera = () => page.evaluate(()=>window.__PANDOLAB_MAP_HOST__.getViewState().camera);
      const beforeCamera = await camera();
      const picker = page.getByRole('dialog', {name: '지도 선택'});
      const response = await page.request.get('./assets/data/projects/default-world/manifest.json');
      expect(response.ok()).toBe(true);
      const published = await response.json();
      expect(published.name).toBe('세계지도');
      const trigger = page.getByRole('button',{name:'지도 선택, '+published.name,exact:true});
      const project = picker.getByRole('button', {name: published.name, exact: true});
      const activate = control => touch ? control.tap({timeout: 5000}) : control.click({timeout: 5000});
      const showPicker = async () => {
        const anchor = await trigger.boundingBox();
        await activate(trigger);
        await expect(picker).toBeVisible();
        await expect(project).toBeFocused();
        await expect(picker.getByRole('button')).toHaveCount(1);
        await expect(project).toHaveAttribute('aria-current','true');
        const list = await picker.boundingBox();
        expect(list.y).toBeGreaterThanOrEqual(anchor.y+anchor.height-1);
        expect(list.x+list.width).toBeLessThanOrEqual(page.viewportSize().width);
      };
      await showPicker();
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();
      await expect(trigger).toBeFocused();
      await showPicker();
      await page.mouse.click(5, 5);
      await expect(picker).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(detail.getByRole('heading',{name:'대한민국'})).toBeVisible();
      expect(await camera()).toEqual(beforeCamera);
      expect(await page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth())).toEqual({
        month: previousYearEnd, automatic: false,
      });
      await showPicker();
      if(touch) await activate(project);
      else await page.keyboard.press('Enter');
      await expect(picker).toBeHidden();
      await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth()), {timeout: 60_000})
        .toEqual({month: currentMonth, automatic: true});

      if(touch)await page.setViewportSize({width:320,height:568});
      const longName='한반도와 주변 지역의 시대별 행정구역과 교통망 '.repeat(4).trim();
      await page.locator('.map-picker-name').evaluateAll((nodes,name)=>{for(const node of nodes)node.textContent=name;},longName);
      const longTrigger=page.getByRole('button',{name:'지도 선택, '+longName,exact:true});
      expect(await longTrigger.locator('.map-picker-name').evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);
      const nameBox=await longTrigger.boundingBox(),settingsBox=await page.locator('#preferencesBtn').boundingBox();
      expect(nameBox.x+nameBox.width).toBeLessThanOrEqual(settingsBox.x);
      expect(settingsBox.x+settingsBox.width).toBeLessThanOrEqual(page.viewportSize().width);
      await activate(longTrigger);
      const fullName=picker.getByText(longName,{exact:true});
      expect(await fullName.evaluate(node=>node.scrollWidth<=node.clientWidth && node.clientHeight>parseFloat(getComputedStyle(node).lineHeight))).toBe(true);
    } finally {
      await context.close();
    }
  });
}

async function search(page,touch=false){
  if(touch)await page.locator('#objectSearchInput').tap();
  else await page.locator('#objectSearchInput').click();
  const field=page.getByRole('searchbox',{name:'검색'});
  await field.fill('대한민국');
  await expect(page.locator('#objectSearchResults button').filter({hasText:'대한민국'}).first()).toBeVisible();
  const list=await page.locator('#objectSearchResults').boundingBox(),input=await field.boundingBox();
  expect(list.y).toBeGreaterThanOrEqual(input.y+input.height);
  expect(list.x+list.width).toBeLessThanOrEqual(page.viewportSize().width);
  await page.locator('#objectSearchResults button').filter({hasText:'대한민국'}).first()[touch?'tap':'click']();
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(x=>x.id))).toContain('KOR');
  await ready(page);
}

test('living territories without boundaries stay searchable across month changes',async({page})=>{
  test.setTimeout(240_000);
  await open(page);
  await month(page,'1961-05');
  const camera=()=>page.evaluate(()=>window.__PANDOLAB_MAP_HOST__.getViewState({withGeographicBounds:false}).camera);
  const select=async (name,mapped=false)=>{
    const before=await camera();
    await page.locator('#objectSearchInput').click();
    await page.getByRole('searchbox',{name:'검색'}).fill(name);
    const result=page.locator('#objectSearchResults').getByRole('option')
      .filter({has:page.getByRole('button',{name,exact:true})});
    const focus=result.locator('[data-object-search-focus]');
    if(mapped)await expect(focus).toBeEnabled();
    else await expect(focus).toBeDisabled();
    await result.getByRole('button',{name,exact:true}).click();
    await expect(page.locator('#objectDetailObjectName')).toHaveText(name);
    if(!mapped)await expect(page.locator('#objectDetailDescription')).toContainText('이 시점의 경계 자료 없음');
    expect(await camera()).toEqual(before);
  };
  await select('카탕가',true);
  await expect(page.locator('#objectDetailAffiliation')).toBeHidden();
  await page.locator('#objectDetailCloseBtn').click();
  await month(page,'1959-12');
  await select('영국령 카메룬');
  await expect(page.locator('#objectDetailAffiliation')).toContainText('영국의 신탁통치령');
  await expect(page.locator('#objectDetailDescription')).toContainText('영국 관리하의 카메룬 신탁통치령');
  await expect.poll(()=>page.locator('#objectDetailFlag').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
  await month(page,'1961-06');
  await expect(page.locator('#objectDetailObjectName')).toHaveText('영국령 남카메룬');
  await expect(page.locator('#objectDetailDescription')).not.toContainText('이 시점의 경계 자료 없음');
  await month(page,'1959-12');
  await expect(page.locator('#objectDetailDescription')).toContainText('이 시점의 경계 자료 없음');
  await month(page,'1961-10');
  await expect(page.locator('#objectDetailSurface')).toHaveAttribute('inert','');
});

test('capital details show the Brazilian transfer and dated history',async({page})=>{
  await open(page);
  await month(page,'1960-03');
  await page.locator('#objectSearchInput').click();
  await page.getByRole('searchbox',{name:'검색'}).fill('브라질');
  await page.locator('#objectSearchResults button').filter({hasText:/^브라질(?:\s|$)/}).first().click();
  const capitals=page.locator('#objectDetailCapitals');
  await expect(capitals).toContainText('리우데자네이루');
  await page.locator('#objectDetailTabHistory').click();
  const history=page.locator('#objectDetailCapitalHistory');
  await expect(history).toContainText('1960-04-21');
  await expect(history).toContainText(/리우데자네이루에서 (?:\(현\))?브라질리아로 천도함/);
  await expect(history).not.toContainText('1960-04-20');
  await page.locator('#objectDetailTabInfo').click();
  await month(page,'1960-04');
  await expect(capitals).toContainText('브라질리아');
  await expect(capitals).not.toContainText('리우데자네이루');
});

test('France details flag grid previews and navigates to its child territories',async({browser,baseURL})=>{
  test.setTimeout(180_000);
  for(const mobile of [false,true]){
    const context=await browser.newContext({baseURL,viewport:mobile?{width:320,height:800}:{width:1200,height:900},
      isMobile:mobile,hasTouch:mobile});
    try{
      const page=await context.newPage();
      await open(page);
      const details=page.locator('#objectDetailSurface');
      const selectFrance=async()=>{
        const activate=mobile?'tap':'click';
        await page.locator('#objectSearchInput')[activate]();
        await page.getByRole('searchbox',{name:'검색'}).fill('프랑스');
        await page.locator('#objectSearchResults button').filter({hasText:/^프랑스(?:\s|$)/}).first()[activate]();
        await expect(details.locator('#objectDetailObjectName')).toHaveText('프랑스');
      };
      await selectFrance();
      if(mobile){
        const date=page.locator('#timelineDateButton');
        const handle=page.getByRole('slider',{name:'정보창 높이 조절'});
        const sheet=await details.boundingBox(),bar=await page.locator('#timelineControls').boundingBox();
        expect(sheet.y).toBeLessThanOrEqual(bar.y);
        expect(sheet.y+sheet.height).toBeGreaterThanOrEqual(bar.y+bar.height);
        const cdp=await context.newCDPSession(page);
        const swipe=(type,offset)=>cdp.send('Input.dispatchTouchEvent',{
          type,touchPoints:type==='touchEnd'?[]:[{x:sheet.x+sheet.width/2,y:sheet.y+offset}],
        });
        await swipe('touchStart',14);
        await swipe('touchMove',34);
        await swipe('touchMove',60);
        await swipe('touchEnd');
        await cdp.detach();
        await expect(details).toBeHidden();
        await date.tap();
        await expect(page.locator('#timelinePopover')).toBeVisible();
        await page.keyboard.press('Escape');
        await selectFrance();
        await handle.tap();
      }
      const close=details.getByRole('button',{name:'객체 정보 닫기'});
      if(mobile)await expect(close).toBeHidden();
      else await expect(close).toBeVisible();
      await expect(details.getByText(/^\d+개$/)).toHaveCount(0);
      const heading=page.getByRole('heading',{name:'해외집합체',exact:true});
      const group=details.locator('section.object-details-group').filter({has:heading});
      const tiles=group.locator('.object-details-child');
      await expect(tiles).toHaveCount(5);
      const boxes=await tiles.evaluateAll(nodes=>nodes.map(node=>{
        const {x,y,width,height}=node.getBoundingClientRect();
        return {x,y,width,height};
      }));
      expect(new Set(boxes.slice(0,4).map(box=>box.y)).size).toBe(1);
      expect(boxes[4].y).toBeGreaterThan(boxes[0].y);
      expect(boxes[4].x).toBe(boxes[0].x);
      await expect(tiles.first()).toHaveText('');
      await expect(tiles.first().locator('img')).toBeVisible();
      for(const box of boxes){
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBe(boxes[0].height);
        expect(box.x+box.width).toBeLessThanOrEqual(mobile?320:1200);
      }
      const tile=tiles.first(),name=await tile.getAttribute('aria-label');
      expect(name).toBe('생마르탱');
      if(mobile)await tile.tap();
      else {
        await tile.hover();
        await expect(page.locator('#uiTooltip')).toHaveText(name);
        const name2=await tiles.nth(1).getAttribute('aria-label');
        await tiles.nth(1).hover();
        await expect(page.locator('#uiTooltip')).toHaveText(name2);
        await heading.hover();
        await expect(page.locator('#uiTooltip')).toBeHidden();
        await tiles.nth(1).focus();
        await page.keyboard.press('Shift+Tab');
        await expect(tile).toBeFocused();
        await expect(tile).toHaveCSS('outline-style','solid');
        await expect(page.locator('#uiTooltip')).toHaveText(name);
        await page.keyboard.press('Enter');
      }
      await expect(details.locator('#objectDetailObjectName')).toHaveText(name);
      await expect.poll(()=>page.evaluate(()=>{
        const {center:[lng,lat],zoom}=window.__PANDOLAB_MAP_HOST__.getViewState().camera;
        return Math.abs(lng+63.06)<3&&Math.abs(lat-18.08)<3&&zoom>5;
      })).toBe(true);
      if(mobile){
        await page.evaluate(()=>window.history.back());
        await expect(details).not.toHaveClass(/surface-open/);
        await expect(page.locator('#objectSearchInput')).toBeVisible();
      }else{
        await close.click();
        await expect(details).not.toHaveClass(/surface-open/);
        await expect(page.locator('#map')).toBeFocused();
      }
    }finally{await context.close();}
  }
});

test('desktop Viewer presents the real map, changes year, searches and moves the camera',async({page})=>{
  await page.setViewportSize({width:1280,height:800});
  await open(page);
  await month(page,'2024-12');
  await search(page);
  await ready(page,'before camera drag',{settled:true});
  const before=await camera(page);
  const beforeFrame=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame.frameId);
  await page.mouse.move(600,420);await page.mouse.down();
  await page.mouse.move(740,450,{steps:8});await page.mouse.up();
  await expect.poll(async()=>(await camera(page)).camera.center).not.toEqual(before.camera.center);
  await ready(page,'settled drag frame',{settled:true,afterFrame:beforeFrame});
  const moved=await camera(page);
  await expect.poll(()=>page.evaluate(view=>new Promise((resolve,reject)=>{const request=indexedDB.open('pandolab-viewer');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,transaction=db.transaction('views','readonly');transaction.oncomplete=()=>db.close();const records=transaction.objectStore('views').getAll();records.onsuccess=()=>resolve(records.result.some(record=>Math.abs((record.center?.[0]??1000)+view.globeRotation[0])<0.001&&!Object.hasOwn(record,'zoom')));records.onerror=()=>reject(records.error);};}),moved)).toBe(true);
  await page.reload({waitUntil:'domcontentloaded'});await ready(page,'camera restore');
  const restored=await camera(page);
  expect(restored.globeRotation[0]).toBeCloseTo(moved.globeRotation[0],3);
  expect(restored.globeRotation[1]).toBeCloseTo(moved.globeRotation[1],3);
  expect(restored.zoom).toBeCloseTo(await currentWorldFitZoom(page),3);
});

const viewerChrome=element=>element.evaluate(node=>{
  const style=getComputedStyle(node);
  return {face:style.backgroundColor,edge:style.borderTopColor,shadow:style.boxShadow};
});
const viewerFaceRgba=element=>element.evaluate(node=>{
  const canvas=document.createElement('canvas').getContext('2d');
  canvas.fillStyle=getComputedStyle(node).backgroundColor;
  canvas.fillRect(0,0,1,1);
  return [...canvas.getImageData(0,0,1,1).data];
});

test('built-in map opens in the read-only inspector and exports diagnostics without changing its project',async({page})=>{
  await page.setViewportSize({width:1280,height:800});
  await page.emulateMedia({colorScheme:'light'});
  await open(page,'&inspect=1');
  await expect(page.locator('#openProjectBtn, #projectFileInput')).toHaveCount(0);
  const before=await page.evaluate(()=>({project:window.__PANDOLAB_VIEWER__.documentSnapshot(),state:window.__PANDOLAB_VIEWER__.documentState()}));
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.readOnly)).toBe(true);
  const inspector=page.locator('#reviewPanel'),dateBar=page.locator('.timeline-controls');
  await expect(inspector).toBeVisible();
  for (const [layout, width, height] of [['wide', 1440, 800], ['compact', 834, 620]]) {
    await page.setViewportSize({width, height});
    await expect(page.locator('#viewer')).toHaveAttribute('data-layout', layout);
    const aligned=await page.locator('.topbar').evaluate(bar=>{
      const rect=bar.getBoundingClientRect(),settings=bar.querySelector('#preferencesBtn').getBoundingClientRect();
      const review=bar.querySelector('#reviewPanelBtn').getBoundingClientRect();
      return settings.left>review.right&&Math.abs(rect.right-settings.right-parseFloat(getComputedStyle(bar).paddingInlineEnd))<2;
    });
    expect(aligned,`${layout} settings must be aligned to the right edge`).toBe(true);
    const panelRect = await inspector.boundingBox(), barRect = await dateBar.boundingBox();
    expect(panelRect.y + panelRect.height, `${layout} inspector must leave room for the timeline`)
      .toBeLessThan(barRect.y);
    await page.locator('#timelineDateButton').click({timeout: 3000});
    await page.locator('#timelineYearInput').click({timeout: 3000});
    await page.locator('#timelineDateButton').click({timeout: 3000});
    await expect(inspector).toBeVisible();
  }
  await page.setViewportSize({width: 1280, height: 800});
  expect(await viewerChrome(inspector)).toEqual(await viewerChrome(dateBar));
  const lightFace=await viewerFaceRgba(inspector);
  expect(lightFace.slice(0,3)).toEqual([251,253,255]);
  expect(lightFace[3]).toBeGreaterThan(220);
  const solid=await page.evaluate(()=>matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches);
  await expect(dateBar).toHaveCSS('backdrop-filter',solid?'none':/blur/);
  await expect(page.locator('#reviewTabPerformance')).toHaveCSS('min-height','40px');
  await expect(page.getByRole('searchbox',{name:'검색'})).toBeVisible();
  await expect(page.locator('#reviewTabMap')).toHaveAttribute('aria-selected','true');
  await page.locator('#reviewTabPerformance').click();
  await expect(page.locator('#reviewTabPerformance')).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#reviewTabErrors')).toBeFocused();
  await expect(page.locator('#reviewTabErrors')).toHaveAttribute('aria-selected','true');
  await expect(page.locator('#reviewPerformancePane')).toBeHidden();
  await expect(page.locator('#reviewErrorsPane')).toBeVisible();
  await page.setViewportSize({width:320,height:520});
  await expect(page.locator('#viewer')).toHaveAttribute('data-layout','mobile');
  await expect(inspector).toBeVisible();
  const tabs=inspector.getByRole('tab');
  await expect(tabs).toHaveCount(5);
  expect(await tabs.evaluateAll(buttons=>buttons.every(b=>b.scrollWidth<=b.clientWidth+1 &&
    b.getBoundingClientRect().top===buttons[0].getBoundingClientRect().top))).toBe(true);
  await expect(page.locator('#reviewCloseBtn')).toBeVisible();
  await expect(page.locator('#reviewRefreshBtn')).toBeVisible();
  await page.locator('#reviewTabMap').click();
  const mobileReview=page.getByRole('banner').getByRole('button',{name:'점검',exact:true});
  await page.locator('#reviewCloseBtn').click();
  await expect(mobileReview).toBeFocused();
  await mobileReview.click();
  await expect(inspector).toBeVisible();
  const bar=await page.getByRole('banner').boundingBox();
  expect((await inspector.boundingBox()).y).toBeGreaterThanOrEqual(bar.y+bar.height);
  await page.locator('#reviewTabMap').click();
  const mobileChrome=await inspector.evaluate(panel=>{
    const body=panel.querySelector('#reviewScrollBody'),tabs=panel.querySelector('[role="tablist"]');
    const before=tabs.getBoundingClientRect().top;
    body.scrollTop=body.scrollHeight;
    return {scrolled:body.scrollTop>0,tabsFixed:tabs.getBoundingClientRect().top===before,
      noHorizontalOverflow:body.scrollWidth<=body.clientWidth+1};
  });
  expect(mobileChrome).toEqual({scrolled:true,tabsFixed:true,noHorizontalOverflow:true});
  await page.setViewportSize({width:1280,height:800});
  await expect(page.locator('#viewer')).toHaveAttribute('data-layout','compact');
  await page.locator('#reviewTabErrors').click();
  await ready(page);
  const pending=page.waitForEvent('download');
  await page.locator('#reviewExportDiagnostics').click();
  const download=await pending;
  expect(download.suggestedFilename()).toMatch(/^pando-viewer-inspection-.*\.json$/);
  const diagnostics=JSON.parse(await readFile(await download.path(),'utf8'));
  expect(diagnostics.schema).toBe('pando-viewer-inspection-v2');
  expect(diagnostics.map.renderer).toBe('three');expect(diagnostics.map.frameAcknowledged).toBe(true);
  expect(diagnostics.map.frameId).toBeGreaterThan(0);
  expect(diagnostics.map.certifiedRevision).toBe(diagnostics.map.displayedRevision);
  expect(diagnostics.data.month).toBe(before.state.timelineCursor);
  expect(diagnostics.data.projectId).toBe(before.project.documentId);
  expect(diagnostics.data.readOnly).toBe(true);
  await page.keyboard.press('Escape');
  const field=page.getByRole('searchbox',{name:'검색'});
  await field.focus();
  await expect(field).toBeFocused();
  await expect(page.locator('#objectSearchSurface')).toHaveClass(/surface-open/);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1440,height:900});
  await expect(page.locator('#viewer')).toHaveAttribute('data-layout','wide');
  await page.locator('#preferencesBtn').click();
  await expect(page.locator('#preferencesObjectColorsInput')).toBeChecked();
  await page.locator('[data-preference-theme="dark"]').click();
  await expect(page.locator('[data-preference-theme="dark"]')).toHaveAttribute('aria-pressed','true');
  expect(await viewerFaceRgba(page.locator('.preferences-card'))).toEqual([23,32,44,255]);
  await page.locator('#preferencesCloseBtn').click();await ready(page);
  const darkFace=await viewerFaceRgba(dateBar);
  expect(darkFace.slice(0,3)).toEqual([23,32,44]);
  expect(darkFace[3]).toBeGreaterThan(220);
  await page.locator('#reviewPanelBtn').click();
  await expect(inspector).toBeVisible();
  expect(await viewerFaceRgba(inspector)).toEqual(darkFace);
  await page.locator('#reviewCloseBtn').click();
  await expect(inspector).toBeHidden();
  await expect(page.locator('#reviewPanelBtn')).toBeFocused();
  await page.keyboard.press('Control+Shift+Period');
  await expect(inspector).toBeVisible();
  await expect(page.locator('#reviewTabMap')).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('Control+Shift+Period');
  await expect(inspector).toBeHidden();
  await expect(page.locator('#map canvas')).toHaveCount(1);
  await page.keyboard.press('Delete');await page.keyboard.press('Control+z');
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.documentSnapshot())).toEqual(before.project);
  const after=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.documentState());
  expect(after.revision).toEqual(before.state.revision);
});

test('unsupported WebGL ends initial loading with a visible map error',async({page})=>{
 await page.addInitScript(()=>{const getContext=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(kind,...args){return /webgl/.test(kind)?null:getContext.call(this,kind,...args);};});
 await page.goto('./?debug=1',{waitUntil:'domcontentloaded'});
 await expect(page.locator('#actionStatus')).toHaveClass(/ui-snackbar/,{timeout:60000});
 await expect(page.locator('#actionStatus')).toBeVisible();
 await expect(page.locator('#notificationActionBtn')).toHaveText('새로고침');
 // Loading, temporary messages and actionable errors share one Viewer surface.
 const appearance=await page.evaluate(()=>{
  const notice=document.getElementById('actionStatus'),loading=document.getElementById('viewerStatus');
  const fields=['backgroundColor','color','borderTopColor','borderTopWidth','borderTopLeftRadius',
    'borderTopRightRadius','borderBottomLeftRadius','borderBottomRightRadius','boxShadow','fontSize','lineHeight'];
  const read=element=>Object.fromEntries(fields.map(key=>[key,getComputedStyle(element)[key]]));
  const original=notice.className,variants={loading:read(loading),snackbar:read(notice)};
  try {
   for(const tone of ['working','success','error','warning','info']){
    notice.classList.remove('ui-snackbar','working','success','error','warning','info');
    notice.classList.add('ui-toast',tone);
    variants[tone]=read(notice);
   }
  }finally{notice.className=original;}
  return variants;
 });
 for(const [kind,style] of Object.entries(appearance))expect(style,kind).toEqual(appearance.loading);
 await page.setViewportSize({width:390,height:844});
 await page.locator('#viewer').evaluate(root=>{root.dataset.layout='mobile';});
 await expect(page.getByRole('banner')).toBeVisible();
 const notice=await page.locator('#actionStatus').boundingBox(),bar=await page.getByRole('banner').boundingBox();
 const timeline=await page.locator('#timelineControls').boundingBox();
 expect(notice.y).toBeGreaterThanOrEqual(Math.max(bar.y+bar.height, page.viewportSize().height/2));
 expect(notice.y+notice.height).toBeLessThanOrEqual(timeline.y);
 await expect(page.locator('#actionStatus')).toBeVisible();
 await expect(page.locator('#notificationActionBtn')).toBeEnabled();
 await expect(page.locator('#viewerStatus')).toHaveAttribute('data-ready','false');
 await expect(page.locator('#viewer')).toHaveAttribute('data-initial-loading','false');
});


test('Viewer A/B frame benchmark',async({browser,baseURL},testInfo)=>{
  test.skip(process.env.PANDOLAB_BENCHMARK_CAPTURE!=='1','Explicit navigation benchmark capture required');
  test.setTimeout(40*60*1000);
  const {runFrameBenchmark}=await import('./frame-benchmark.mjs');
  await runFrameBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate});
});


test('The displayed month keeps moving while the next dated globe is preparing',async({page})=>{
  await open(page);
  await page.waitForFunction(()=>window.__PANDOLAB_VIEWER__.rendererStats().navigationWorld.gpuReady);
  const initial=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame);
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  await page.route('**/globe-preview/**',async route=>{
    await held;
    if(!route.request().failure())await route.fallback();
  });
  const date=month(page,'1923-11');
  try{
    await page.waitForFunction(()=>window.__PANDOLAB_VIEWER__.rendererStats().temporalPresentationPending);
    const canvas=page.locator('#map canvas').first(),rect=await canvas.boundingBox();
    const x=rect.x+rect.width*.5,y=rect.y+rect.height*.45;
    await page.mouse.move(x,y);await page.mouse.down();
    await page.mouse.move(x+rect.width*.13,y,{steps:10});
    const moved=await page.waitForFunction(month=>{
      const s=window.__PANDOLAB_VIEWER__.rendererStats(),p=s.transitionPreview;
      if(p?.month!==month||s.presentedFrame.month!==month)return null;
      const pixels=document.querySelector('#map canvas').__pandoDrawCamera;
      return pixels?.center.every((value,i)=>value===p.camera.center[i])?p.camera:null;
    },initial.month);
    expect((await moved.jsonValue()).center).not.toEqual(initial.camera.center);
    await page.mouse.up();
  }finally{release();await date;}
  const final=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
  expect(final.presentedFrame.month).toBe('1923-11');
  expect(final.navigationWorld.gpuReady).toBe(true);
  expect(final.transitionPreview).toBeNull();
});

test('The coarse globe picks at the displayed camera until exact geometry catches up',async({page})=>{
  await open(page);
  await page.waitForFunction(()=>window.__PANDOLAB_VIEWER__.rendererStats().navigationWorld.gpuReady);
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  const pattern='**/globe-preview/catalog/**';
  await page.route(pattern,async route=>{
    await held;
    // The viewport owner can abort a superseded page during the hold.
    if(!route.request().failure())await route.fallback();
  });
  const fiji=[179.99,-16.86];
  try{
    await goToCoordinate(page,fiji,7);
    await page.waitForFunction(()=>window.__PANDOLAB_VIEWER__.rendererStats().navigationWorld.displayed);
    await clickGeographicPoint(page,fiji);
    await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id))).toContain('FJI');
    expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryLod.displayed)).toBe(0);
  }finally{release();}
  await page.waitForFunction(()=>{
    const s=window.__PANDOLAB_VIEWER__.rendererStats();
    return !s.navigationWorld.displayed&&s.geometryLod.displayed===s.geometryLod.requested;
  });
  const result=await page.evaluate(()=>({selection:window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id),
    center:window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame.camera.center}));
  expect(result.selection).toContain('FJI');expect(result.center).toEqual(fiji);
});

test('Compare startup motion and revisited geometry with the deployed snapshot',async({browser,baseURL})=>{
  const reference=process.env.PANDOLAB_NAVIGATION_REFERENCE_URL;
  test.skip(process.env.PANDOLAB_BENCHMARK_CAPTURE!=='1'||!reference,'Local paired navigation capture required');
  test.setTimeout(12*60*1000);
  expect(new URL(reference).hostname).toBe('127.0.0.1');
  const {measureNavigationRevisit}=await import('./frame-benchmark.mjs');
  const urls={reference,candidate:baseURL};let pin=null;
  for(let repeat=1;repeat<=3;repeat++){
    for(const build of repeat%2?['reference','candidate']:['candidate','reference']){
      const row=await measureNavigationRevisit({browser,baseURL:urls[build],ready,goToCoordinate});
      pin??=row.dataPin;expect(row.dataPin).toBe(pin);
      console.log('[navigation-revisit]',JSON.stringify({build,repeat,...row}));
    }
  }
});

test('Cold navigation presents the requested globe camera while detail is loading',async({browser,baseURL})=>{
  test.skip(process.env.PANDOLAB_BENCHMARK_CAPTURE!=='1','Explicit hardware navigation measurement required');
  test.setTimeout(12*60*1000);
  const {measureWorldNavigation}=await import('./frame-benchmark.mjs');
  const results=[];
  for(const delayMs of [0,250])for(const kind of ['cold-pan','lod-zoom']){
    for(let repeat=1;repeat<=3;repeat++){
      const row=await measureWorldNavigation({browser,baseURL,open,ready,goToCoordinate,kind,delayMs});
      console.log('[world-navigation]',JSON.stringify({...row,repeat}));results.push(row);
    }
  }
  for(const row of results){
    // At normal speed exact detail can arrive before it is first needed.
    // Under injected I/O latency exercise the resident scene in every replay.
    expect(row.catalogReads+row.packetReads,row.kind).toBeGreaterThan(0);
    if(row.delayMs)expect(row.worldFrames,row.kind).toBeGreaterThan(0);
    expect(row.maxPoseGapMs,row.kind+' delay '+row.delayMs).toBeLessThanOrEqual(100);
  }
});

for(const delayMs of [0,250])test('Reference globe navigation with '+delayMs+' ms request delay',async({browser,baseURL,request})=>{
  const reference=process.env.PANDOLAB_NAVIGATION_REFERENCE_URL;
  test.skip(process.env.PANDOLAB_BENCHMARK_CAPTURE!=='1'||!reference,'Local paired navigation capture required');
  test.setTimeout(8*60*1000);
  expect(new URL(reference).hostname).toBe('127.0.0.1');
  const metadata=await request.get(new URL('./assets/js/build-meta.js',baseURL).href);
  expect(metadata.ok()).toBe(true);
  const pin=(await metadata.text()).match(/"dataRevision"\s*:\s*"([^"]+)"/)?.[1];
  expect(pin).toBeTruthy();
  const {measureWorldNavigation}=await import('./frame-benchmark.mjs');
  for(const kind of ['cold-pan','lod-zoom'])for(let repeat=1;repeat<=3;repeat++){
    const row=await measureWorldNavigation({browser,baseURL:reference,open,ready,goToCoordinate,kind,delayMs,requireWorld:false});
    expect(row.dataPin).toBe(pin);
    console.log('[navigation-reference]',JSON.stringify({...row,repeat}));
  }
});

test('Three globe preserves cached geographic labels during small covered drags',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await open(page);
  await goToCoordinate(page,[10,45],4);
  await month(page,'2020-06');
  const sample=()=>page.evaluate(()=>{
    const stats=window.__PANDOLAB_VIEWER__.rendererStats();
    return {countries:stats.countryLabelCount,moving:stats.moving,
      lod:stats.geometryLod.displayed,requested:stats.geometryLod.requested,
      motionLayouts:stats.labelAtlas?.motionLayouts??0,errors:stats.optionalErrors};
  });
  await expect.poll(async()=>(await sample()).countries,{timeout:60_000}).toBeGreaterThan(0);
  const before=await sample(),box=await page.locator('#map canvas').boundingBox();
  const x=box.x+box.width*.5,y=box.y+box.height*.5;
  await page.mouse.move(x,y);await page.mouse.down();
  try{
    for(const dx of [8,16,24,16,8]){
      const afterFrame=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
      await page.mouse.move(x+dx,y);
      await ready(page,'cached geographic label drag',{afterFrame});
      const current=await sample();
      expect(current.moving).toBe(true);expect(current.countries).toBeGreaterThan(0);
      expect(current.lod).toBe(current.requested);expect(current.errors).toEqual([]);
    }
  }finally{await page.mouse.up();}
  await ready(page,'settled labels',{settled:true});
  expect((await sample()).motionLayouts).toBeGreaterThan(before.motionLayouts);
});


test('Viewer A/B visible geometry submission benchmark',async({browser,baseURL},testInfo)=>{
  test.skip(process.env.PANDOLAB_BENCHMARK_CAPTURE!=='1','Explicit spatial benchmark capture required');
  test.setTimeout(20*60*1000);
  const {runSpatialDrawBenchmark}=await import('./frame-benchmark.mjs');
  await runSpatialDrawBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate});
});

test('Three globe recovery readback is idle-only and restores the accepted image after context loss',async({page})=>{
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  await page.addInitScript(()=>{
    window.__recoveryReadbacks=0;
    const p=window.WebGL2RenderingContext.prototype,read=p.readPixels,copy=p.getBufferSubData;
    p.readPixels=function(...args){if(this.canvas?.closest?.('#map')&&typeof args.at(-1)==='number')window.__recoveryReadbacks++;return read.apply(this,args);};
    window.__recoveryCopies=0;
    p.getBufferSubData=function(...args){if(args[0]===this.PIXEL_PACK_BUFFER&&this.canvas?.closest?.('#map'))window.__recoveryCopies++;return copy.apply(this,args);};
    const clear=p.clear;
    p.clear=function(mask){
      if(window.__firstRestoredClear===null&&(mask&this.COLOR_BUFFER_BIT)&&this.canvas?.closest('#map')&&
         this.getParameter(this.DRAW_FRAMEBUFFER_BINDING)===null){
        window.__firstRestoredClear=Array.from(this.getParameter(this.COLOR_CLEAR_VALUE));
      }
      return clear.call(this,mask);
    };
  });
  await open(page);await goToCoordinate(page,[10,45],4);
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  const counts=()=>page.evaluate(()=>({reads:window.__recoveryReadbacks,copies:window.__recoveryCopies,stats:window.__PANDOLAB_VIEWER__.rendererStats().preservedScreen}));
  await expect.poll(async()=>(await counts()).stats.frameId??0,{timeout:30000}).toBeGreaterThan(0);
  const before=await counts(),box=await page.locator('#map canvas').boundingBox(),x=box.x+box.width*.5,y=box.y+box.height*.5;
  await page.mouse.move(x,y);await page.mouse.down();
  try{
    for(const dx of [8,16,24,16,8]){
      const frame=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
      await page.mouse.move(x+dx,y);await ready(page,'idle-only recovery drag',{afterFrame:frame});
      const sample=await counts();expect(sample.reads).toBe(before.reads);expect(sample.copies).toBe(before.copies);
    }
  }finally{await page.mouse.up();}
  await ready(page,'recovery capture settled',{settled:true});
  await expect.poll(async()=>(await counts()).stats.frameId??0,{timeout:30000}).toBeGreaterThan(before.stats.frameId);
  const after=await counts();expect(after.reads).toBeGreaterThan(before.reads);
  await page.locator('#preferencesBtn').click();
  await page.locator('#preferencesGraticuleInput').uncheck();
  await page.locator('#preferencesCloseBtn').click();
  const ocean=[-35,28];
  await goToCoordinate(page,ocean,3);
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering.graticuleDrawCalls)).toBe(0);
  await expect.poll(async()=>(await counts()).stats.frameId??0,{timeout:30000}).toBeGreaterThan(after.stats.frameId);
  const canvas=page.locator('#map canvas:not([data-globe-preserved-frame])');
  const preserved=page.locator('#map canvas[data-globe-preserved-frame]');
  const expected={coordinate:ocean,settled:true};
  await ready(page,'accepted recovery reference frame',expected);
  const {frame,point,rect}=await page.evaluate(readPresentedFrame,expected);
  const checkColors=async(layer,stage)=>{
    const screenshot=await layer.screenshot({scale:'device'});
    const [background,sea]=await readCanvasSamples(page,screenshot,[[8,8],point],rect);
    expect(background,`${stage}: background`).toEqual([[255,255,255]]);
    expect(sea,`${stage}: Atlantic Ocean`).toEqual([[200,221,230]]);
  };
  await checkColors(canvas,'before context loss');
  for(const cycle of [1,2]){
    await expect.poll(async()=>(await counts()).stats.frameId??0,{timeout:30000}).toBeGreaterThan(0);
    const {frameId}=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame);
    await canvas.evaluate(el=>{
      window.__recoveryContext=el.getContext('webgl2').getExtension('WEBGL_lose_context');
      window.__recoveryContext.loseContext();
    });
    await expect(preserved).toBeVisible();
    await checkColors(preserved,`preserved frame ${cycle}`);
    await page.evaluate(()=>{
      window.__firstRestoredClear=null;
      window.__recoveryContext.restoreContext();
    });
    await ready(page,`recovery frame ${cycle} restored`,{afterFrame:frameId,camera:frame.camera,month:frame.month,settled:true});
    expect(await page.evaluate(()=>window.__firstRestoredClear),`first recovered clear ${cycle}`).toEqual([1,1,1,1]);
    await expect(preserved).toHaveCount(0);
    await checkColors(canvas,`recovered frame ${cycle}`);
  }
});

// Explicit long-duration diagnostic uses the existing accepted-frame helpers.
test('Viewer long-duration stability: 100 date transitions and 30 minute navigation',async({page},testInfo)=>{
  test.skip(process.env.PANDOLAB_STABILITY_CAPTURE!=='1','Explicit long-duration capture required');
  test.setTimeout(85*60*1000);
  const {runViewerStability}=await import('./viewer-stability.mjs');
  await runViewerStability({page,testInfo,open,ready,month,goToCoordinate});
});


// One isolated registered browser contract. The synthetic source archive is
// deliberately tiny but uses the exact production Viewer, source and Workers.
test.describe('Analytic fixture software WebGL2',()=>{
 test('Signed globe fill matches picking across long coastlines, hidden owners and lakes',async({page})=>{
  const {startAnalyticBrowserFixture}=await import('./analytic-browser-fixture.mjs');
  const {bindFaceWorld}=await import('../../src/rendering/signed-face-world.js');
  const {crossingIndex}=await import('../../scripts/lib/face-crossings.mjs');
  const {queryVectorWorld}=await import('../../src/rendering/analytic-vector-world.js');
  const arc=points=>({left:1,right:0,points,crossings:crossingIndex(points)});
  const island=(x,y,r)=>arc([[x-r,y-r],[x+r,y-r],[x+r,y+r],[x-r,y+r],[x-r,y-r]]);
  // The right side crosses the test ray in an internal subtree. The
  // disconnected islands share this face and span multiple arc batches.
  const coast=arc([[0,-1],[2,-1],...Array.from({length:48},(_,i)=>[2+i%2*.1,(i+1)/24-1]),[0,1],[0,-1]]);
  const islands=Array.from({length:17},(_,i)=>island(3,(8-i)*.2,.06));
  const world=bindFaceWorld([[island(1,0,.7)],[...islands,coast],[],[island(1,0,.1)]],{lake:{1:{id:'lake'}}});
  const samples=[[.2,.03],[1,.32],[1,0],[2.5,.03],[3,1.6],[3,-1.6],[3,.1]];
  const site=await startAnalyticBrowserFixture();
  try{
   await page.route('**/fixture/scenario.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
   await page.goto(site.url);
   const actual=await page.evaluate(async({atlas,samples})=>{
    const THREE=await import('/vendor/three/three.module.js');
    const {createThreeAnalyticWorldAtlasSurface}=await import('/assets/js/rendering/three-analytic-world-atlas-surface.js');
    const {buildVectorStrokeGpuCells}=await import('/assets/js/rendering/analytic-vector-stroke-rows.js');
    const {createGlobeCamera}=await import('/assets/js/rendering/globe-camera.js');
    atlas.rows=new Float32Array(atlas.rows);
    atlas.rows.strokes=buildVectorStrokeGpuCells(atlas);
    const scene=new THREE.Scene(),renderer=new THREE.WebGLRenderer(),camera=new THREE.Camera();
    renderer.setSize(33,33);
    const gl=renderer.getContext(),surface=createThreeAnalyticWorldAtlasSurface(THREE,{scene,renderer,maxTextureSize:renderer.capabilities.maxTextureSize});
    const style={backgroundRGBA:[0,0,0,255],water:new Map([['lake',{visible:true,builtin:true}]])};
    const pixels=[];
    for(const moving of [true,false])for(const visible of [true,false]){
     const palette=new Uint8Array(8*(atlas.territory.length+atlas.physical.length));
     palette.set([255,0,0,visible?255:0],4);
     palette.set([0,255,0,255],4*(2*atlas.territory.length+1));
     palette.set([0,0,255,255],4*(2*atlas.territory.length+atlas.physical.length+2));
     for(const center of samples){
      const view=createGlobeCamera({center,zoom:moving?8:10},{width:33,height:33});
      surface.present({atlas,palette},{camera:view,width:33,height:33,viewportWidth:33,viewportHeight:33,dpr:1,style,moving});
      renderer.render(scene,camera);
      const pixel=new Uint8Array(4);gl.readPixels(16,16,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
      pixels.push([...pixel.slice(0,3)]);
     }
    }
    // A submitted draw can still be entirely back-face culled. Measure
    // actual coverage across both stroke directions and a return trip.
    const palette=new Uint8Array(8*(atlas.territory.length+atlas.physical.length));
    const ownerMeta={meta:Uint8Array.of(0,0,0,0,1,0,1,0),roles:new Float32Array(8)};
    const line={rgba:[255,255,255,255],width:1,alpha:1};
    const outline={...style,borders:true,strokeStyles:{country:line,'hydro-boundary':line}};
    const coverage=[];
    for(const [center,zoom] of [[[0,0],8],[[1,-1],10],[[1,.7],12],[[1,-.7],10],[[1,.1],12],[[0,0],8]]){
     const view=createGlobeCamera({center,zoom},{width:33,height:33});
     const c={camera:view,width:33,height:33,viewportWidth:33,viewportHeight:33,dpr:1,style:outline,moving:coverage.length!==5};
     surface.present({atlas,palette,ownerMeta},c);
     surface.renderStrokes(renderer,c,camera);
     renderer.render(scene,camera);
     const patch=new Uint8Array(3*3*4);
     gl.readPixels(15,15,3,3,gl.RGBA,gl.UNSIGNED_BYTE,patch);
     coverage.push(patch.some((v,i)=>i%4===0&&v>100));
    }
    const first=surface.stats(),changedPalette=palette.slice();
    changedPalette[0]=127;
    const draws=[];
    function replay(meta,style=outline){
     const view=createGlobeCamera({center:[0,0],zoom:8},{width:33,height:33});
     const c={camera:view,width:33,height:33,viewportWidth:33,viewportHeight:33,dpr:1,style,moving:false};
     surface.present({atlas,palette:changedPalette,ownerMeta:meta},c);
     surface.renderStrokes(renderer,c,camera);
     draws.push(surface.stats().strokeDraws-first.strokeDraws);
    }
    replay(ownerMeta);
    const hits=surface.stats().strokeMaskHits-first.strokeMaskHits;
    replay({...ownerMeta,meta:new Uint8Array(8)});
    replay(ownerMeta);
    replay(ownerMeta,{...outline,borders:false});
    replay(ownerMeta);
    surface.invalidateStrokeMask();
    replay(ownerMeta);
    const uploads=surface.stats().vectorUploads;
    surface.dispose();renderer.dispose();
    return {pixels,uploads,coverage,draws,hits};
   },{atlas:{...world,rows:Array.from(world.rows)},samples});
   const expected=[true,false].flatMap(visible=>samples.map(point=>{
    const hit=queryVectorWorld(world,...point);
    return hit.lake.waters.length?[0,0,255]:visible&&hit.territory.face?[255,0,0]:hit.land.land?[0,255,0]:[0,0,0];
   }));
   expect(actual).toEqual({pixels:[...expected,...expected],uploads:1,coverage:Array(6).fill(true),draws:[0,1,2,3,4,5],hits:1});
  }finally{await site.close();}
 });
 test('Selection outline uses exact face membership in the actual WebGL2 mask',async({page})=>{
  const {startAnalyticBrowserFixture}=await import('./analytic-browser-fixture.mjs');
  const {bindFaceWorld}=await import('../../src/rendering/signed-face-world.js');
  const {crossingIndex}=await import('../../scripts/lib/face-crossings.mjs');
  const arc=(left,right,points)=>({left,right,points,crossings:crossingIndex(points)});
  const arcs=[arc(1,0,[[1,1],[0,1],[0,-1],[1,-1]]),arc(2,0,[[2,1],[1,1]]),arc(2,0,[[1,-1],[2,-1]]),arc(3,0,[[2,-1],[3,-1],[3,1],[2,1]]),arc(1,2,[[1,-1],[1,1]]),arc(2,3,[[2,-1],[2,1]])];
  const world=bindFaceWorld([arcs,[],[],[]],{});
  const site=await startAnalyticBrowserFixture();
  try{
   await page.route('**/fixture/scenario.js',route=>route.fulfill({contentType:'text/javascript',body:''}));
   await page.goto(site.url);
   const actual=await page.evaluate(async atlas=>{
    const THREE=await import('/vendor/three/three.module.js');
    const {createThreeAnalyticWorldAtlasSurface}=await import('/assets/js/rendering/three-analytic-world-atlas-surface.js');
    const {buildVectorStrokeGpuCells}=await import('/assets/js/rendering/analytic-vector-stroke-rows.js');
    const {composeAtlasOwnerMeta,composeAtlasPalette}=await import('/assets/js/rendering/analytic-viewer-frame-adapter.js');
    const {createGlobeCamera}=await import('/assets/js/rendering/globe-camera.js');
    atlas.rows=Float32Array.from(atlas.rows);atlas.rows.strokes=buildVectorStrokeGpuCells(atlas);
    const renderer=new THREE.WebGLRenderer(),scene=new THREE.Scene(),camera=new THREE.Camera(),gl=renderer.getContext();
    renderer.setSize(33,33);
    const surface=createThreeAnalyticWorldAtlasSurface(THREE,{scene,renderer,maxTextureSize:renderer.capabilities.maxTextureSize});
    const black=[0,0,0,255],magenta=[255,0,255,255],line={rgba:magenta,width:3,alpha:1};
    const country=new Map(['P','C'].map(id=>[id,{visible:true,rgba:black}]));
    const histories=new Map([[1,['P']],[2,['P','C']],[3,['C']]]);
    const base={country,water:new Map(),backgroundRGBA:black,landRGBA:black,oceanRGBA:black,borders:false,strokeRoleStyles:[null,null,null,null,line]};
    const results=[];
    for(const id of ['P','C']){
     const style={...base,borderOwnerRoles:new Map([[id,4]])};
     const ownerMeta=composeAtlasOwnerMeta(atlas,histories,style),palette=composeAtlasPalette(atlas,histories,style);
     const coverage=[];
     for(const lon of [0,1,2,3]){
      const view=createGlobeCamera({center:[lon,0],zoom:10},{width:33,height:33});
      const c={camera:view,width:33,height:33,viewportWidth:33,viewportHeight:33,dpr:1,style};
      surface.present({atlas,palette,ownerMeta},c);
      if(!surface.renderStrokes(renderer,c,camera))throw Error('selection stroke plan unavailable');
      renderer.render(scene,camera);
      const patch=new Uint8Array(3*3*4);gl.readPixels(15,15,3,3,gl.RGBA,gl.UNSIGNED_BYTE,patch);
      coverage.push(patch.some((v,i)=>i%4===0&&v>150&&patch[i+1]<50&&patch[i+2]>150));
     }
     results.push(coverage);
    }
    const error=gl.getError();surface.dispose();renderer.dispose();return {results,error};
   },{...world,rows:Array.from(world.rows)});
   // P's direct-to-child seam at x=1 is not P's outline. At x=2 both
   // visible owners are C but P's own source ends, so it must be outlined.
   expect(actual).toEqual({results:[[true,false,true,false],[false,true,false,true]],error:0});
  }finally{await site.close();}
 });
 test('Analytic Viewer signed source browser contract',async({page},testInfo)=>{
  test.setTimeout(180_000);
  const {startAnalyticBrowserFixture}=await import('./analytic-browser-fixture.mjs');
  const site=await startAnalyticBrowserFixture(),pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  try{
    await page.goto(site.url);
    const stats=()=>page.evaluate(()=>window.fixture?.stats()??null);
    const readyFixture=async(month,zoom=null,after=0)=>{
      await expect.poll(async()=>{
        const s=await stats();
        if(s?.errors?.length||pageErrors.length)throw Error(JSON.stringify({fixture:s,pageErrors}));
        return !!s?.canPick&&s.month===month&&!s.temporalPresentationPending&&s.displayedRevision>after&&(zoom===null||s.acceptedCamera?.zoom===zoom);
      },{timeout:60_000,message:'Analytic frame did not publish: '+month+' '+zoom}).toBe(true);
      return stats();
    };
    const query=coordinate=>page.evaluate(coordinate=>window.fixture.pick(coordinate),coordinate);
    const cfg=await page.evaluate(()=>window.fixture?.cfg??null).catch(()=>null);
    await expect.poll(async()=>{if(pageErrors.length)throw Error(JSON.stringify({pageErrors}));return !!await page.evaluate(()=>window.fixture?.cfg)},{timeout:40_000}).toBe(true);
    const {seam,lake,lakePoint,labelPoint,old,next,certifiedControl}=cfg??await page.evaluate(()=>window.fixture.cfg);
    const canvas=page.locator('#map canvas:not([data-globe-preserved-frame])').first();
    const sample=async(coordinates,radius=0)=>{
      const points=await page.evaluate(xs=>xs.map(x=>window.fixture.project(x)),coordinates);
      const rect=await canvas.boundingBox();
      expect(points.every(p=>p?.length===2&&p.every(Number.isFinite))).toBe(true);
      return readCanvasSamples(page,await canvas.screenshot({scale:'device'}),points,rect,radius);
    };
    const red=[252,60,60],blue=[60,60,252],ocean=[200,221,230];
    const allClose=(rows,color,tolerance=3)=>rows.every(p=>rgbError(p,color)<=tolerance);
    let accepted=await readyFixture(old,10);
    expect(accepted.analytic).toBe(true);
    expect(accepted.legacyCountryMeshes).toBe(0);
    expect(accepted.surface?.legacyCountryMeshes).toBe(0);
    const initial=await sample([[seam-.015,0],[seam+.015,0],lakePoint],1);
    expect(initial.every(p=>p&&allClose(p,red))).toBe(true);
    expect((await query([seam+.01,0]))[0].id).toBe('FIXL');
    expect(certifiedControl.fallbackCells).toBeGreaterThan(0);
    for(const p of certifiedControl.paths)expect(site.requests).toContain(p);
    const northSouth=[[seam-.015,.005],[seam+.015,.005],[seam-.015,-.005],[seam+.015,-.005]];
    expect((await sample(northSouth,1)).every(p=>allClose(p,red))).toBe(true);
    for(const p of northSouth)expect((await query(p))[0].id).toBe('FIXL');
    expect(await page.evaluate(()=>window.fixture.staleCertifiedProbe('catalog'))).toMatch(/stale certified raster metadata/);
    expect(await page.evaluate(()=>window.fixture.staleCertifiedProbe('renderer'))).toMatch(/source\/catalog mismatch/);

    // This non-float32 longitude would shift a split edge by visible pixels
    // at zoom 22. Same raw owner on both sides must remain entirely filled.
    let rev=accepted.displayedRevision;
    await page.evaluate(()=>window.fixture.zoom(22));
    accepted=await readyFixture(old,22,rev);
    const seamPatch=(await sample([[seam,0]],4))[0];
    expect(seamPatch).toHaveLength(81);
    expect(allClose(seamPatch,red)).toBe(true);
    expect((await query([seam-1e-7,0]))[0].id).toBe('FIXL');
    expect((await query([seam+1e-7,0]))[0].id).toBe('FIXL');
    await testInfo.attach('zoom-22-same-owner-seam',{body:await canvas.screenshot({scale:'device'}),contentType:'image/png'});

    rev=accepted.displayedRevision;
    await page.evaluate(()=>window.fixture.zoom(10));
    accepted=await readyFixture(old,10,rev);
    await page.evaluate(()=>window.fixture.labels(true));
    // A city marker sits above the same red country. The accepted label hit
    // must return a label, not merely the underlying territorial polygon.
    await expect.poll(async()=>{try{return (await query(labelPoint))[0]?.id}catch{return null}},
      {timeout:60_000,message:'Actual SDF/marker label never became pickable'}).toBe('fixture-city');
    const labelHit=(await query(labelPoint))[0];
    expect(labelHit.domain).toBe('label');
    const labelPatch=(await sample([labelPoint],4))[0];
    expect(labelPatch.some(p=>rgbError(p,red)>25)).toBe(true);
    await testInfo.attach('actual-label-overlay',{body:await canvas.screenshot({scale:'device'}),contentType:'image/png'});
    await page.evaluate(()=>window.fixture.labels(false));
    await expect.poll(async()=>{try{return (await query(labelPoint))[0]?.id}catch{return null}},{timeout:30_000}).toBe('FIXL');
    accepted=await stats();

    // Hold the next exact-day source HTTP bytes. The old canvas is still
    // displayed, but neither old nor pending geography is pick-authorized.
    const oldPng=await canvas.screenshot({scale:'device'});
    const priorCertifiedRequests=site.requests.filter(p=>certifiedControl.paths.includes(p)).length;
    site.hold();
    await page.evaluate(month=>window.fixture.changeMonth(month),next);
    await expect.poll(()=>site.waiting,{timeout:30_000}).toBeGreaterThan(0);
    await expect.poll(async()=>{const s=await stats();return !!s?.temporalPresentationPending&&!s.canPick},{timeout:30_000}).toBe(true);
    expect((await canvas.screenshot({scale:'device'})).equals(oldPng)).toBe(true);
    expect(await page.evaluate(async()=>{try{await window.fixture.pick(window.fixture.cfg.lakePoint);return 'picked'}catch(e){return e.name}})).not.toBe('picked');
    await testInfo.attach('held-frame-unchanged',{body:oldPng,contentType:'image/png'});
    site.release();

    await readyFixture(next,10,accepted.displayedRevision);
    expect(site.requests.filter(p=>certifiedControl.paths.includes(p))).toHaveLength(priorCertifiedRequests);
    const post=await sample([[seam-.015,.005],[seam+.015,.005],lakePoint],1);
    expect(allClose(post[0],red)).toBe(true);
    expect(allClose(post[1],blue)).toBe(true);
    expect(allClose(post[2],ocean)).toBe(true);
    const edge=(await sample([[seam,0]],3))[0];
    // A 0.72px antialiased border need not contain a fully black pixel.
    expect(edge.some(p=>Math.max(...p)<240&&Math.max(...p)>70&&Math.min(...p)<90)).toBe(true);
    expect((await query([seam+.015,.005]))[0].id).toBe('FIXR');
    const pickedLake=(await query(lakePoint))[0];
    expect(pickedLake.domain).toBe('hydro');
    expect(pickedLake.id).toBe(lake);
    expect((await stats()).hydroAdmissions).toBeGreaterThan(0);
    await testInfo.attach('new-date-territory-water',{body:await canvas.screenshot({scale:'device'}),contentType:'image/png'});
    expect(pageErrors).toEqual([]);
    expect((await stats()).errors).toEqual([]);
    expect(site.requests.some(p=>p.startsWith('/fixture/territorial-chunks/'))).toBe(true);
    expect(site.requests.some(p=>p.startsWith('/fixture/physical-chunks/'))).toBe(true);
    expect(site.requests.some(p=>p.includes('globe-analytic-viewport-worker.js'))).toBe(true);
    expect(site.requests.filter(p=>/globe-preview|prepared.mesh|legacy.country|\/countries\/.*\.bin(?:\.gz)?$/i.test(p))).toEqual([]);
    const nextPng=await canvas.screenshot({scale:'device'});site.corruptCertified();
    // Capture the last accepted revision at the synchronous transition boundary,
    // not the earlier ready poll: an idle frame can publish between screenshots.
    const prior=await page.evaluate(month=>window.fixture.changeMonth(month),old);
    expect(prior.month).toBe(next);expect(prior.canPick).toBe(true);
    await expect.poll(()=>site.corruptedRequests.length,{timeout:30_000}).toBeGreaterThan(0);
    await expect.poll(async()=>{const s=await stats();return s?.temporalPresentationFailed&&!s.canPick&&/digest/.test(s.errorMessage??'')},{timeout:30_000}).toBe(true);
    expect((await stats()).displayedRevision).toBe(prior.displayedRevision);
    expect((await canvas.screenshot({scale:'device'})).equals(nextPng)).toBe(true);
    expect(await page.evaluate(async()=>{try{await window.fixture.pick([window.fixture.cfg.seam-.015,.005]);return 'picked'}catch(e){return e.name}})).not.toBe('picked');
    await testInfo.attach('corrupt-certified-frame-preserved',{body:nextPng,contentType:'image/png'});expect(pageErrors).toEqual([]);
  }finally{
    site.release();
    await page.evaluate(()=>window.fixture?.dispose()).catch(()=>{});
    await site.close();
  }
});
});


// Explicit opt-in: serve the actual verified Pages stage, with real historical
// source/catalog/physical assets. Never runs automatically or against a live site.
test('Analytic staged world startup and date navigation',async({page},testInfo)=>{
 test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged preview required');
 test.setTimeout(300_000);
 await page.setViewportSize({width:640,height:360});
 const errors=[],requests=[];page.on('console',m=>{if(/WebGL|GL_INVALID|GPU error/i.test(m.text()))console.log('[analytic-gl]',m.type(),m.text());});page.on('pageerror',e=>errors.push(e.message));page.on('requestfailed',r=>requests.push({url:r.url(),failure:r.failure()?.errorText}));page.on('response',r=>{if(r.status()>=400)requests.push({url:r.url(),status:r.status()})});
 const started=performance.now();
 const measure=async(stage,after=0,month=null,expectedZoom=null)=>{
  let sample,previous='',lastLogAt=0;
  await expect.poll(async()=>{
   sample=await page.evaluate(()=>{const viewer=window.__PANDOLAB_VIEWER__,s=viewer?.rendererStats(),status=document.querySelector('#viewerStatus');return{initial:!!viewer?.initialMapPresented(),analytic:s?.analytic,ready:s?.mapReady,legacy:s?.legacyCountryMeshes,rev:s?.displayedRevision??0,pending:s?.temporalPresentationPending,failed:s?.temporalPresentationFailed,error:s?.errorMessage,status:status?.textContent,month:viewer?.documentState()?.timelineCursor,visible:viewer?.visibleTerritorialCount(),vectorUploads:s?.surface?.gpuAtlas?.vectorUploads,acceptedCamera:document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoDrawCamera,asset:globalThis.PANDOLAB_BUILD_META?.sourceCommit,data:globalThis.PANDOLAB_BUILD_META?.dataCommit};});
   const key=JSON.stringify(sample),now=performance.now();if(key!==previous||now-lastLogAt>10000){console.log('[analytic-stage]',stage,Math.round(now-started),key);previous=key;lastLogAt=now;}
   if(errors.length||sample.failed||sample.error)throw Error(JSON.stringify({sample,errors,requests}));
   return sample.initial&&sample.analytic===true&&sample.ready&&sample.legacy===0&&sample.vectorUploads>0&&sample.rev>after&&!sample.pending&&sample.visible>0&&(month===null||sample.month===month)&&(expectedZoom===null||sample.acceptedCamera?.zoom===expectedZoom);
  },{timeout:90000,message:'Actual analytic stage '+stage+' not ready'}).toBe(true);
  await testInfo.attach(stage,{body:await page.screenshot(),contentType:'image/png'});
  return sample;
 };
 await page.goto('./?debug=1',{waitUntil:'domcontentloaded'});
 const initial=await measure('real-world-startup');
 expect(initial.asset).toBe(process.env.GITHUB_SHA);
 expect(initial.data).toMatch(/^[0-9a-f]{40}$/);
 // debug=1 opens the diagnostic inspector as an overlay at compact/mobile
 // widths. Exercise date navigation through the real exposed controls, not
 // through an obstructed or force-clicked button.
 const review=page.locator('#reviewPanel');
 if(await review.isVisible()){await page.locator('#reviewCloseBtn').click({timeout:5000});await expect(review).toBeHidden();}
 const point=[10,51];
 await page.evaluate(point=>window.__PANDOLAB_MAP_HOST__.setViewState({projection:'globe',view:{center:point,zoom:9}}),point);
 const zoom=await measure('real-world-zoom',initial.rev,null,9);
 const hit=await page.evaluate(point=>{const p=window.__PANDOLAB_MAP_HOST__.project(point),r=document.querySelector('#map canvas:not([data-globe-preserved-frame])').getBoundingClientRect();return{x:r.x+p[0],y:r.y+p[1]}},point);
 expect(Number.isFinite(hit.x)&&Number.isFinite(hit.y)).toBe(true);await page.mouse.click(hit.x,hit.y);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(x=>x.id)),{timeout:20000}).toContain('DEU');
 console.log('[analytic-stage] real-world-pick',Math.round(performance.now()-started),'DEU');
 // The debug selection opens its lazy history panel asynchronously. A
 // snapshot of isVisible() can be false before the import opens it.
 await expect(review).toBeVisible({timeout:20000});
 await page.locator('#reviewCloseBtn').click({timeout:5000});await expect(review).toBeHidden();
 await page.locator('#timelineDateButton').click({timeout:5000});await page.locator('#timelineViewUnit').selectOption('month',{timeout:5000});await page.locator('#timelineYearInput').fill('1914',{timeout:5000});await page.locator('#timelineMonthInput').selectOption('7',{timeout:5000});await page.locator('#timelineGoBtn').click({timeout:5000});
 console.log('[analytic-stage] real-world-date-submitted',Math.round(performance.now()-started),'1914-07');
 await measure('real-world-historical',zoom.rev,'1914-07',9);
 expect(errors).toEqual([]);
 expect(requests.filter(r=>r.status>=400&&new URL(r.url).pathname.startsWith('/assets/'))).toEqual([]);
});

// Opt-in same immutable Pages preview: mobile-sized cold context and explicit
// network latency, no live public writes or browser profile reuse.
test('Analytic staged world startup and date navigation on high-DPR mobile',async({browser,baseURL},testInfo)=>{
 test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged preview required');test.setTimeout(300_000);
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,timezoneId:'Asia/Seoul'});
 try{
  const page=await context.newPage(),requests=new Set(),errors=[],vectorFetches=[];
  // A fresh mobile viewer must not lose the fast path on calendar rollover.
  await page.clock.setFixedTime(new Date('2027-01-01T00:05:00+09:00'));
  // Reproduce the two optional browser-storage failures that previously held startup forever.
  // Test production navigation without extra per-stage GL fence queries.
  // The strict before-release completed-frame and timing gates below
  // still apply. Opt in to intrusive phase instrumentation only for
  // a separate diagnostic run.
  await page.addInitScript(profileGpu=>{
   globalThis.__PANDOLAB_GPU_PROFILE__=profileGpu;
   globalThis.__PANDOLAB_ANALYTIC_PHASE_DIAGNOSTIC__=true;
   if(globalThis.CacheStorage)globalThis.CacheStorage.prototype.open=()=>new Promise(()=>{});
   if(globalThis.IDBFactory)globalThis.IDBFactory.prototype.open=()=>({});
   // Mobile toolbars and display scaling can give a fractional CSS rect
   // while the canvas client viewport is integer. The production frame
   // must not silently defer forever because those readings disagree.
   const read=globalThis.Element.prototype.getBoundingClientRect;
   globalThis.Element.prototype.getBoundingClientRect=function(){
    const box=read.call(this);
    return this.id==='map'?new globalThis.DOMRect(box.x,box.y,this.clientWidth+.25,this.clientHeight-.25):box;
   };
  },process.env.PANDOLAB_PROFILE_GPU_STAGES==='1');
  page.on('request',r=>{requests.add(r.url());if(/\/analytic-source\/chunks\/[a-f0-9]{64}\.gz(?:[?#]|$)/.test(r.url()))vectorFetches.push(r.url());});page.on('pageerror',e=>errors.push(e.message));
  const cdp=await context.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:40_000_000/8,uploadThroughput:20_000_000/8,connectionType:'cellular4g'});await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  const started=performance.now(),status=()=>page.evaluate(()=>{const v=window.__PANDOLAB_VIEWER__,s=v?.rendererStats(),m=globalThis.PANDOLAB_BUILD_META;return{initial:!!v?.initialMapPresented(),ready:s?.mapReady,analytic:s?.analytic,legacy:s?.legacyCountryMeshes,first:s?.firstRaster,accepted:s?.acceptedRaster,atlas:s?.displayAtlas,gpuAtlas:s?.surface?.gpuAtlas,error:s?.errorMessage,visible:v?.visibleTerritorialCount(),asset:m?.sourceCommit,data:m?.dataCommit,manifest:m?.globeAnalytic?.manifest?.url,month:v?.documentState()?.timelineCursor};});
  await page.goto('./?debug=1&diagnose=1',{waitUntil:'domcontentloaded'});let first;
  await expect.poll(async()=>{first=await status();if(first.error||errors.length)throw Error(JSON.stringify({first,errors}));return !!(first.initial&&first.ready&&first.analytic&&first.visible>0&&first.first);},{timeout:120000,message:'Mobile first coherent frame'}).toBe(true);
  const firstMs=Math.round(performance.now()-started);await expect(page.locator('#pandolabStartupTrace')).toContainText('READY',{timeout:10000});const dimensions=await page.evaluate(()=>{const map=document.getElementById('map'),rect=map.getBoundingClientRect(),viewport=window.__PANDOLAB_MAP_HOST__.getViewportSize();return{css:[rect.width,rect.height],client:[map.clientWidth,map.clientHeight],viewport:[viewport.width,viewport.height]};});expect(dimensions.css).not.toEqual(dimensions.client);expect(dimensions.viewport).toEqual(dimensions.client);expect(first.asset).toBe(process.env.GITHUB_SHA);expect(first.legacy).toBe(0);expect(first.first.width*first.first.height).toBeGreaterThan(160000);expect(first.first.width*first.first.height).toBeLessThanOrEqual(3*1024*1024);expect(first.gpuAtlas.vectorUploads).toBe(1);expect(first.gpuAtlas.indexUploads).toBe(0);expect([...requests].filter(u=>/\/(?:display-atlas|detail-)/.test(u))).toEqual([]);
  const manifest=await (await page.request.get(new URL(first.manifest,page.url()).href)).json();expect(manifest.preferredRange).toBeTruthy();
  const historical=new Set(manifest.bands.flatMap(b=>b.chunks.filter(c=>c.scope==='history').map(c=>c.sha256))),active=new Map(manifest.bands.flatMap(b=>b.chunks.filter(c=>c.scope==='preferred').map(c=>[c.sha256,c.compressedBytes])));
  const chunks=()=>[...requests].map(u=>new URL(u).pathname.match(/\/analytic-source\/chunks\/([a-f0-9]{64})\.gz$/)?.[1]).filter(Boolean);
  expect(first.month).toBe('2027-01');expect(first.atlas).toBe(true);expect(chunks().filter(k=>active.has(k))).toEqual([]);expect(chunks().filter(k=>historical.has(k))).toEqual([]);
  const initialVectorRequests=vectorFetches.length;expect(initialVectorRequests).toBeGreaterThan(0);expect([...requests].some(u=>u.includes('/vector-bundle-')||u.includes('/role-program-'))).toBe(false);
  console.log('[analytic-mobile] first',firstMs,JSON.stringify({first,initialVectorRequests,territorialChunks:chunks().length,territorialBytes:chunks().reduce((n,k)=>n+(active.get(k)??0),0)}));
  await testInfo.attach('mobile-first',{body:await page.screenshot(),contentType:'image/png'});
  let full;await expect.poll(async()=>{full=await status();if(full.error||errors.length)throw Error(JSON.stringify({full,errors}));return !!(full.accepted&&full.accepted.width*full.accepted.height>160000);},{timeout:120000,message:'Mobile full resolution refinement'}).toBe(true);
  expect(full.atlas).toBe(true);expect(full.accepted.width*full.accepted.height).toBeLessThanOrEqual(3*1024*1024);expect(chunks()).toEqual([]);expect(errors).toEqual([]);
  console.log('[analytic-mobile] refined',Math.round(performance.now()-started),JSON.stringify({accepted:full.accepted}));
  await testInfo.attach('mobile-refined',{body:await page.screenshot(),contentType:'image/png'});
  // Actual touch events, not setViewState jumps: cross the old fixed 2.5 cutoff.
  const viewCanvas=page.locator('#map canvas:not([data-globe-preserved-frame])'),box=await viewCanvas.boundingBox();const x=box.x+box.width/2,y=box.y+box.height/2;const points=span=>[{id:0,x:x-span,y},{id:1,x:x+span,y}];
  await expect.poll(async()=>{const s=await status();if(s.gpuAtlas?.strokeFailures)throw Error('Direct vector stroke preparation failed '+JSON.stringify(s.gpuAtlas));return s.gpuAtlas?.strokeReady??0;},{timeout:45000,message:'Exact stroke geometry available on the first world'}).toBeGreaterThan(0);
  // Keep the finger down and require multiple completed, changed poses
  // before release, not just a correct camera after a frozen gesture.
  await page.evaluate(()=>window.__PANDOLAB_MAP_HOST__.requestRepaint('mobile-gesture-initial-fence'));
  await expect.poll(()=>page.evaluate(()=>!!document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoCompletedCamera),{timeout:15000}).toBe(true);
  const gestureCamera=()=>page.evaluate(()=>document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoCompletedCamera);
  const gestureDiagnostic=()=>page.evaluate(()=>{const v=window.__PANDOLAB_VIEWER__,s=v.rendererStats(),canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])'),t=window.__pandoGestureTrace;return{requested:window.__PANDOLAB_MAP_HOST__.getViewState().camera,draw:canvas.__pandoDrawCamera,completed:canvas.__pandoCompletedCamera,moving:s.moving,input:s.input,geometry:s.surface?.gpuAtlas?.pagedVector,preparationProbe:s.preparationProbe,sourcePreparation:s.sourcePreparation,displayedFrameNoops:s.surface.displayedFrameNoops,cadence:s.surface.gpuCadence,gpu:s.surface.gpuAtlas,labelCache:s.surface.labelCache,preservedScreen:s.preservedScreen,trace:t&&{events:t.events,first:t.first,last:t.last,frames:t.frames}}});
  const checkHeld=async fn=>{try{await fn();}catch(error){
   console.log('[analytic-mobile-held-failure]',JSON.stringify(await gestureDiagnostic()));
   // Keep the original timing failure, but determine whether the GPU is
   // slow or indefinitely stuck. Do not release the actual touch.
   const start=performance.now();for(let i=0;i<6;i++){
    await page.waitForTimeout(2000);const sampled=await gestureDiagnostic();
    console.log('[analytic-mobile-held-late]',Math.round(performance.now()-start),JSON.stringify(sampled));
    if(!sampled.cadence.pending||JSON.stringify(sampled.completed)===JSON.stringify(sampled.requested))break;
   }
   throw error;
  }};

  const beginGestureTrace=()=>page.evaluate(()=>{
   const canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');
   const trace={active:true,events:0,first:0,last:0,released:0,frames:[],baseline:JSON.stringify(canvas.__pandoCompletedCamera),lastPose:JSON.stringify(canvas.__pandoCompletedCamera)};
   window.__pandoGestureTrace=trace;
   const pointer=e=>{if(e.pointerType!=='touch')return;const t=performance.now();if(e.type==='pointermove'){trace.events++;trace.first||=t;trace.last=t;}else if(e.type==='pointerup'||e.type==='pointercancel'){trace.released||=t;}};
   for(const type of ['pointermove','pointerup','pointercancel'])canvas.addEventListener(type,pointer);
   trace.stop=()=>{trace.active=false;for(const type of ['pointermove','pointerup','pointercancel'])canvas.removeEventListener(type,pointer);};
   const tick=()=>{if(!trace.active)return;const pose=canvas.__pandoCompletedCamera,key=JSON.stringify(pose);if(trace.first&&pose&&key!==trace.lastPose){trace.frames.push({pose,t:performance.now()});trace.lastPose=key;}requestAnimationFrame(tick);};requestAnimationFrame(tick);
  });
  const gestureTrace=()=>page.evaluate(()=>{const t=window.__pandoGestureTrace;return{events:t.events,first:t.first,last:t.last,released:t.released,frames:t.frames,firstResponseMs:t.frames.length?t.frames[0].t-t.first:null,longestGapMs:t.frames.length>1?Math.max(...t.frames.slice(1).map((f,i)=>f.t-t.frames[i].t)):null}});
  const stopGestureTrace=()=>page.evaluate(()=>window.__pandoGestureTrace.stop());
  // Verify the actual pointer route, not only the scripted camera API.
  const beforeDrag=await page.evaluate(()=>({camera:window.__PANDOLAB_MAP_HOST__.getViewState().camera,gpu:window.__PANDOLAB_VIEWER__.rendererStats().surface.gpuAtlas,input:window.__PANDOLAB_VIEWER__.rendererStats().input}));
  const preDragPixels=await viewCanvas.screenshot();await beginGestureTrace();const initialCompleted=await gestureCamera();
  const dragStarted=performance.now();await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{id:0,x,y}]});
  for(const delta of [10,20,30]){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{id:0,x:x+delta,y:y+delta/3}]});await page.waitForTimeout(60);}
  await checkHeld(()=>expect.poll(async()=>JSON.stringify(await gestureCamera()),{timeout:3000,message:'A changed GPU-completed drag pose must appear while the finger remains down'}).not.toEqual(JSON.stringify(initialCompleted)));
  const midDrag=await gestureCamera(),midDragPixels=await viewCanvas.screenshot();expect(midDragPixels.equals(preDragPixels)).toBe(false);await testInfo.attach('mobile-held-drag',{body:midDragPixels,contentType:'image/png'});
  for(const delta of [40,50,60]){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{id:0,x:x+delta,y:y+delta/3}]});await page.waitForTimeout(60);}
  await checkHeld(()=>expect.poll(async()=>JSON.stringify(await gestureCamera()),{timeout:3000,message:'A second GPU-completed drag response must appear before touchend'}).not.toEqual(JSON.stringify(midDrag)));
  await expect.poll(async()=>(await gestureTrace()).frames.length,{timeout:1000}).toBeGreaterThanOrEqual(2);const heldDrag=await gestureTrace();expect((await status()).gpuAtlas.strokeDraws).toBeGreaterThan(0);expect(heldDrag.released).toBe(0);expect(heldDrag.frames.length).toBeGreaterThanOrEqual(2);expect(heldDrag.firstResponseMs).toBeLessThan(3000);console.log('[analytic-mobile-held-drag]',JSON.stringify(heldDrag));
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await stopGestureTrace();
  let drag;
  await expect.poll(async()=>{drag=await page.evaluate(()=>{const s=window.__PANDOLAB_VIEWER__.rendererStats(),canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');return{camera:canvas.__pandoDrawCamera,target:window.__PANDOLAB_MAP_HOST__.getViewState().camera,moving:s.moving,input:s.input,gpu:s.surface.gpuAtlas,cadence:s.surface.gpuCadence,events:{events:window.__pandoGestureTrace.events,first:window.__pandoGestureTrace.first,last:window.__pandoGestureTrace.last}}});return !drag.moving&&!drag.input?.pending&&drag.camera?.center[0]!==beforeDrag.camera.center[0]&&JSON.stringify(drag.camera)===JSON.stringify(drag.target);},{timeout:15000,message:'Actual touch drag must settle latest requested camera'}).toBe(true);
  await page.evaluate(()=>window.__PANDOLAB_MAP_HOST__.requestRepaint('verified-gesture-completion'));
  let dragFinished;
  await checkHeld(()=>expect.poll(async()=>{dragFinished=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().surface.gpuCadence);return !dragFinished.pending;},{timeout:12000,message:'Final touch-drag frame must actually finish on the GPU'}).toBe(true));
  console.log('[analytic-mobile-real-drag]',JSON.stringify({...drag,dragFinished,dispatchAndSettleMs:Math.round(performance.now()-dragStarted)}));
  expect(drag.events.events).toBeGreaterThan(0);expect(drag.gpu.vectorUploads).toBe(beforeDrag.gpu.vectorUploads);expect(drag.gpu.paletteUploads).toBe(beforeDrag.gpu.paletteUploads);expect(dragFinished.submitted-dragFinished.completed).toBe(0);
  expect(drag.gpu.pagedVector.bytes).toBe(beforeDrag.gpu.pagedVector.bytes);
  expect(drag.gpu.strokeBufferUploadBytes).toBe(beforeDrag.gpu.strokeBufferUploadBytes);
  await beginGestureTrace();const pinchStarted=performance.now(),beforePinch=await gestureCamera();
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:points(24)});
  for(const span of [32,42,52]){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:points(span)});await page.waitForTimeout(60);}
  await checkHeld(()=>expect.poll(async()=>(await gestureCamera())?.zoom??0,{timeout:3000,message:'Pinch zoom changes visibly while fingers are down'}).toBeGreaterThan(beforePinch.zoom));
  const midPinch=await gestureCamera();
  for(const span of [64,78,94,110]){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:points(span)});await page.waitForTimeout(60);}
  await checkHeld(()=>expect.poll(async()=>(await gestureCamera())?.zoom??0,{timeout:5000,message:'Pinch crosses old zoom limit in a GPU-completed frame before release'}).toBeGreaterThan(Math.max(2.5,midPinch.zoom)));
  await expect.poll(async()=>(await gestureTrace()).frames.length,{timeout:1000}).toBeGreaterThanOrEqual(2);const heldPinch=await gestureTrace();expect(heldPinch.frames.length).toBeGreaterThanOrEqual(2);expect(heldPinch.released).toBe(0);expect(heldPinch.firstResponseMs).toBeLessThan(3000);
  await testInfo.attach('real-mobile-held-pinch',{body:await page.screenshot(),contentType:'image/png'});
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await stopGestureTrace();
  const pinch=await page.evaluate(()=>{const s=window.__PANDOLAB_VIEWER__.rendererStats(),canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');return{zoom:canvas.__pandoCompletedCamera?.zoom??0,requested:window.__PANDOLAB_MAP_HOST__.getViewState().camera.zoom,input:s.input,preparationProbe:s.preparationProbe,sourcePreparation:s.sourcePreparation,cadence:s.surface.gpuCadence};});
  console.log('[analytic-mobile-pinch]',JSON.stringify({...pinch,heldPinch,dispatchAndReadMs:Math.round(performance.now()-pinchStarted)}));expect(pinch.zoom).toBeGreaterThan(2.5);
  await testInfo.attach('real-mobile-pinch-past-old-limit',{body:await page.screenshot(),contentType:'image/png'});expect(errors).toEqual([]);
  await page.evaluate(view=>window.__PANDOLAB_MAP_HOST__.setViewState({projection:'globe',view}),beforeDrag.camera);
  try{await expect.poll(async()=>JSON.stringify(await gestureCamera()),{timeout:15000}).toEqual(JSON.stringify(beforeDrag.camera));}
  catch(error){console.log('[analytic-mobile-world-fit-failure]',JSON.stringify(await gestureDiagnostic()));throw error;}
  // Real moving world poses on the same resident atlas must not regenerate
  // screen-wide source samples, create worker requests, or upload new textures.
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().surface.gpuAtlas?.vectorUploads??0),{timeout:90000}).toBeGreaterThan(0);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().surface.gpuAtlas.bordersEnabled)).toBe(true);
  const movement=await page.evaluate(async()=>{const host=window.__PANDOLAB_MAP_HOST__,viewer=window.__PANDOLAB_VIEWER__,before=viewer.rendererStats().surface.gpuAtlas,base=host.getViewState().camera,rows=[];for(let i=1;i<=8;i++){const center=[base.center[0]+i*2,base.center[1]],t=performance.now();host.setViewState({projection:'globe',view:{...base,center}});for(;;){await new Promise(requestAnimationFrame);const actual=document.querySelector('#map canvas:not([data-globe-preserved-frame])').__pandoDrawCamera;if(actual?.center[0]===center[0])break;if(performance.now()-t>3000){const stats=viewer.rendererStats();throw Error('world atlas drag publication timeout '+JSON.stringify({step:i,center,actual,previousRows:rows,lastReason:stats.lastReason,performance:stats.performance,gpuAtlas:stats.surface?.gpuAtlas,cadence:stats.surface?.gpuCadence,input:stats.input,elapsed:performance.now()-t}));}}rows.push(performance.now()-t);}return{rows,before,after:viewer.rendererStats().surface.gpuAtlas,cadence:viewer.rendererStats().surface.gpuCadence};});
  console.log('[analytic-mobile-motion]',JSON.stringify(movement));expect(movement.after.indexUploads).toBe(0);expect(movement.after.vectorUploads).toBe(movement.before.vectorUploads);expect(movement.after.paletteUploads).toBe(movement.before.paletteUploads);expect(movement.cadence.submitted-movement.cadence.completed).toBeLessThanOrEqual(1);expect(movement.cadence.completed).toBeGreaterThan(0);expect(chunks()).toEqual([]);expect(errors).toEqual([]);
  // Return to a prior geographic plan under the explicit cache budget.
  // A different hemisphere must not discard already verified source packs.
  const gpuStats=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().surface.gpuAtlas);
  const visit=async center=>{await page.evaluate(center=>window.__PANDOLAB_MAP_HOST__.setViewState({projection:'globe',view:{center,zoom:2.5}}),center);
   await expect.poll(()=>page.evaluate(()=>document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoDrawCamera?.center),{timeout:90000,message:'GPU vector plan admission'}).toEqual(center);return gpuStats();};
  const europe=await visit([15,45]),america=await visit([-100,40]),beforeReturn=vectorFetches.length,returned=await visit([15,45]);
  for(const other of [america,returned]){
   expect(other.pagedVector.bytes).toBe(europe.pagedVector.bytes);
   expect(other.strokeBufferUploadBytes).toBe(europe.strokeBufferUploadBytes);
   expect(other.strokeBuilds).toBe(europe.strokeBuilds);
   expect(other.vectorUploads).toBe(europe.vectorUploads);
   expect(other.ownerUploads).toBe(europe.ownerUploads);
  }
  expect(new Set(vectorFetches).size).toBe(vectorFetches.length);
  console.log('[analytic-mobile-offscreen-cache]',JSON.stringify({europe,america,returned,beforeReturn,afterReturn:vectorFetches.length}));expect(errors).toEqual([]);


 }finally{await context.close();}
});

// A real returning mobile profile, unlike the deliberately storage-stalled cold test.
// The saved near-threshold view used to require 20 MB of territory source before first paint.
test('Analytic staged world startup and date navigation with saved mobile close-up',async({browser,baseURL},testInfo)=>{
 test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged preview required');test.setTimeout(300_000);
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,timezoneId:'Asia/Seoul'});
 try{
  const page=await context.newPage(),requests=[],errors=[];
  // Seed the real IndexedDB schema on this same origin without a second viewer initialization.
  await page.route('**/seed-saved-view',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>seed</title>'}));
  await page.goto('./seed-saved-view');
  const meta=await page.evaluate(async()=>{const text=await fetch('./assets/js/build-meta.js').then(r=>r.text());const m=JSON.parse(text.slice(text.indexOf('Object.freeze(')+14,text.lastIndexOf(');')));return{projectId:m.mapProject.projectId};});
  await page.evaluate(({projectId})=>new Promise((resolve,reject)=>{const open=indexedDB.open('pandolab-viewer',2);open.onupgradeneeded=()=>open.result.createObjectStore('views');open.onerror=()=>reject(open.error);open.onsuccess=()=>{const db=open.result,tx=db.transaction('views','readwrite');tx.objectStore('views').put({projection:'globe',center:[15,12],zoom:2.6,bearing:0,pitch:0,roll:0},'active-view:'+projectId+':camera');tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>reject(tx.error);};}),meta);
  page.on('request',r=>requests.push(r.url()));page.on('pageerror',e=>errors.push(e.message));
  const cdp=await context.newCDPSession(page);await cdp.send('Network.enable');await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:40_000_000/8,uploadThroughput:20_000_000/8,connectionType:'cellular4g'});await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  const started=performance.now();await page.goto('./?debug=1&diagnose=1',{waitUntil:'domcontentloaded'});let first;
  const state=()=>page.evaluate(()=>{const v=window.__PANDOLAB_VIEWER__,s=v?.rendererStats();return {initial:v?.initialMapPresented(),ready:s?.mapReady,atlas:s?.displayAtlas,error:s?.errorMessage,camera:document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoDrawCamera,source:globalThis.PANDOLAB_BUILD_META?.sourceCommit};});
  await expect.poll(async()=>{first=await state();if(first.error||errors.length)throw Error(JSON.stringify({first,errors}));return !!(first.initial&&first.ready&&first.atlas);},{timeout:120000,message:'Legacy saved zoom must not block the initial world atlas'}).toBe(true);
  expect(first.camera.zoom).toBeCloseTo(await currentWorldFitZoom(page),6);expect(first.camera.zoom).not.toBe(2.6);expect(first.camera.center).toEqual([15,12]);expect(first.source).toBe(process.env.GITHUB_SHA);
  // The old stored zoom must be replaced by a position-only record.
  const readSaved=()=>page.evaluate(({projectId})=>new Promise((resolve,reject)=>{const open=indexedDB.open('pandolab-viewer',2);open.onsuccess=()=>{const db=open.result,tx=db.transaction('views','readonly'),req=tx.objectStore('views').get('active-view:'+projectId+':camera');tx.oncomplete=()=>{db.close();resolve(req.result);};tx.onerror=()=>reject(tx.error);};open.onerror=()=>reject(open.error);}),meta);
  await expect.poll(async()=>{const saved=await readSaved();return !!saved&&!Object.hasOwn(saved,'zoom')},{timeout:10000}).toBe(true);console.log('[analytic-mobile-saved] first',Math.round(performance.now()-started),JSON.stringify({first,territorialRequests:requests.filter(u=>u.includes('/analytic-source/chunks/')).length}));
  await testInfo.attach('mobile-saved-first',{body:await page.screenshot(),contentType:'image/png'});
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().acceptedRaster?.width*window.__PANDOLAB_VIEWER__.rendererStats().acceptedRaster?.height),{timeout:120000}).toBeGreaterThan(160000);const refined=await state();expect(refined.camera.zoom).toBeCloseTo(first.camera.zoom,6);expect(refined.atlas).toBe(true);expect(requests.filter(u=>u.includes('/analytic-source/chunks/'))).toHaveLength(0);expect(errors).toEqual([]);
 }finally{await context.close();}
});


// Match the reported phone viewport and a realistic slower mobile connection.
// Cache Storage can be unavailable and Blob-backed scheduling unresponsive;
// the verified buffer path must still produce a complete vector map.
test('Analytic staged world startup and date navigation on slow mobile transport',async({browser,baseURL})=>{
 test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged preview required');test.setTimeout(180_000);
 const context=await browser.newContext({baseURL,viewport:{width:411,height:811},deviceScaleFactor:2.625,isMobile:true,hasTouch:true,timezoneId:'Asia/Seoul'});
 try{
  const page=await context.newPage(),errors=[],requests=[];
  await page.addInitScript(()=>{
   if(globalThis.CacheStorage)globalThis.CacheStorage.prototype.open=()=>new Promise(()=>{});
   Blob.prototype.stream=()=>new ReadableStream();
  });
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>requests.push(r.url()));
  const cdp=await context.newCDPSession(page);await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:160,downloadThroughput:8_000_000/8,uploadThroughput:2_000_000/8,connectionType:'cellular4g'});
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  const started=performance.now();await page.goto('./?debug=1&diagnose=1',{waitUntil:'domcontentloaded'});
  let result;await expect.poll(async()=>{
   result=await page.evaluate(()=>{const v=window.__PANDOLAB_VIEWER__,s=v?.rendererStats();return {ready:v?.initialMapPresented()&&s?.mapReady,visible:v?.visibleTerritorialCount(),atlas:s?.surface?.gpuAtlas?.bordersEnabled,legacy:s?.legacyCountryMeshes};});
   return Boolean(result.ready&&result.visible>0&&result.atlas);
  },{timeout:120000,message:'Slow mobile initial complete vector frame'}).toBe(true);
  const groups=requests.filter(u=>u.includes('/analytic-source/chunks/'));
  console.log('[analytic-slow-mobile] first',Math.round(performance.now()-started),JSON.stringify({result,groups:groups.length}));
  expect(groups.length).toBeGreaterThan(0);expect(new Set(groups).size).toBe(groups.length);
  expect(result.legacy).toBe(0);expect(errors).toEqual([]);
 }finally{await context.close();}
});

// Diagnostic-only instrumentation installed by Playwright, never by the Viewer.
// The existing RPC result includes the worker's own wall duration. Capture just
// timing and address metadata, not the potentially large vector payloads.
function installHistoricalRpcTimingProbe(){
 const rows=[],states=new WeakMap(),send=Worker.prototype.postMessage;
 const operations=new Set(['globe.analytic-init','globe.physical-init','globe.analytic-vector','globe.physical-vector']);
 globalThis.__pandoHistoricalRpcTimingRows=rows;
 Worker.prototype.postMessage=function(message,...args){
  if(message?.rpc==='pandolab-worker-rpc'&&message.type==='request'&&operations.has(message.operation)){
   let pending=states.get(this);
   if(!pending){
    pending=new Map();states.set(this,pending);
    this.addEventListener('message',event=>{
     const result=event.data,p=pending.get(result?.requestId);
     if(!p||result.rpc!=='pandolab-worker-rpc'||result.type!=='result'||result.operation!==p.operation)return;
     pending.delete(result.requestId);
     rows.push({...p,finish:performance.now(),workerMs:result.timing?.durationMs??null,ok:result.ok===true});
    });
   }
   const payload=message.payload??{},addresses=Array.isArray(payload.addresses)?payload.addresses.map(a=>[a.depth,a.x,a.y]):[];
   pending.set(message.requestId,{operation:message.operation,start:performance.now(),addresses,roles:payload.rolesByAddress?.reduce((n,roles)=>n+roles.length,0)??null});
  }
  return Reflect.apply(send,this,[message,...args]);
 };
}

// Opt-in failure reproduction for the reported Android Edge date transition.
// The timeline defaults to year view, which resolves a historical year to December.
for(const cold of [false,true])test('Analytic staged world startup and date navigation across 1924'+(cold?' (immediate date)':''),async({browser,baseURL},testInfo)=>{
  test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged 1924 diagnostic required');
  const months=cold?[12]:(process.env.PANDOLAB_1924_MONTHS||'12').split(',').map(Number);
  expect(months.every(m=>Number.isInteger(m)&&m>=1&&m<=12)).toBe(true);
  // Measure a coherent historical transition separately from its latency.
  // This diagnostic deadline is not the performance acceptance target.
  const transitionTimeout=Number(process.env.PANDOLAB_1924_TIMEOUT_MS||600000);
  expect(Number.isSafeInteger(transitionTimeout)&&transitionTimeout>0&&transitionTimeout<=600000).toBe(true);
  test.setTimeout(120_000+(months.length+4)*(transitionTimeout+10000));
  const context=await browser.newContext({baseURL,viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,timezoneId:'Asia/Seoul',
    userAgent:'Mozilla/5.0 (Linux; Android 13; SM-S906N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0'});
  const page=await context.newPage(),errors=[],network=[],logs=[],results=[];
  const transfers=[];
  await page.addInitScript(installHistoricalRpcTimingProbe);
  await page.addInitScript(()=>{
   // Test-only timestamp recorder. Preserve the site's original trace and
   // never display these internal phases in the public loading notice.
   const rows=[];window.__pandoTemporalPhases=rows;let trace;
   Object.defineProperty(window,'__PANDOLAB_STARTUP_TRACE__',{configurable:true,get:()=>trace,set:value=>{
    trace=value;for(const name of ['mark','frame']){const original=value?.[name];if(typeof original!=='function')continue;
     value[name]=function(label,...args){if(/COUNTRIES|territory open:|atlas check|atlas sample ready|GPU submit/.test(String(label)))rows.push({phase:String(label),at:performance.now()});return Reflect.apply(original,this,[label,...args]);};
    }
   }});
  });
  page.on('requestfinished',request=>{
    const pathname=new URL(request.url()).pathname;
    if(/\/analytic-source\/(?:chunks\/|historic-role-|historic-stroke-|stroke-role-|stroke-bundle-|role-program-|vector-bundle-)/.test(pathname)||/\/analytic-physical\//.test(pathname)){
      const timing=request.timing();transfers.push({pathname,startTime:timing.startTime,requestStart:timing.requestStart,responseStart:timing.responseStart,responseEnd:timing.responseEnd});
    }
  });

  page.on('pageerror',e=>errors.push({message:e.message,stack:e.stack}));
  page.on('console',m=>{
    if(['error','warning','warn'].includes(m.type())||/historical|temporal|analytic.*error/i.test(m.text()))logs.push({level:m.type(),message:m.text(),location:m.location()});
  });
  page.on('requestfailed',r=>network.push({url:r.url(),failure:r.failure()?.errorText}));
  page.on('response',r=>{if(r.status()>=400)network.push({url:r.url(),status:r.status()});});
  await page.clock.setFixedTime(new Date('2026-12-25T23:59:00+09:00'));
  const cdp=await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:40_000_000/8,uploadThroughput:20_000_000/8,connectionType:'cellular4g'});
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:Number(process.env.PANDOLAB_1924_CPU_RATE||2)});
  const status=()=>page.evaluate(()=>{
    const viewer=window.__PANDOLAB_VIEWER__,s=viewer?.rendererStats(),build=globalThis.PANDOLAB_BUILD_META;
    const status=document.getElementById('viewerStatus'),err=document.getElementById('timelineDateError'),controls=document.getElementById('timelineControls'),canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');
    return {initial:!!viewer?.initialMapPresented(),ready:s?.mapReady,analytic:s?.analytic,month:viewer?.documentState()?.timelineCursor,revision:s?.displayedRevision??0,
      pending:s?.temporalPresentationPending,failed:s?.temporalPresentationFailed,progress:s?.historicalProgress,error:s?.errorMessage,sourceError:err&&!err.hidden?err.textContent:null,
      busy:controls?.getAttribute('aria-busy')==='true',status:{text:status?.textContent,ready:status?.dataset.ready,hidden:status?.hidden},camera:window.__PANDOLAB_MAP_HOST__?.getViewState()?.camera,
      paged:s?.surface?.gpuAtlas?.pagedVector,strokeFailures:s?.surface?.gpuAtlas?.strokeFailures,gpuAtlas:s?.surface?.gpuAtlas,colorTargetReuses:s?.surface?.colorTargetReuses,displayedFrameNoops:s?.surface?.displayedFrameNoops,cadence:s?.surface?.gpuCadence,performance:s?.performance?.phases,acceptedCamera:canvas?.__pandoDrawCamera,completedCamera:canvas?.__pandoCompletedCamera,acceptedRaster:s?.acceptedRaster,visible:viewer?.visibleTerritorialCount(),asset:build?.sourceCommit,data:build?.dataCommit};
  });
  let firstCompletion=null;
  try{
    const navigationStart=performance.now();
    await page.goto('./?debug=1&diagnose=1',{waitUntil:'domcontentloaded'});
    let initial;
    await expect.poll(async()=>{initial=await status();if(initial.error||errors.length)throw Error(JSON.stringify({initial,errors,network,logs}));return !!(initial.initial&&initial.ready&&initial.analytic&&initial.visible>0&&(!cold||(initial.cadence?.completed>0&&initial.completedCamera&&JSON.stringify(initial.completedCamera)===JSON.stringify(initial.acceptedCamera)&&initial.gpuAtlas?.bordersEnabled)));},{timeout:120000,message:'1924 diagnostic initial current map ready'}).toBe(true);
    const firstObservedMs=Math.round(performance.now()-navigationStart);
    // This is a fresh context, without an explicit shader-warm wait. The
    // ordinary analytic fill also contains outlines, so fallback is valid.
    // Only a single, actually completed GPU draw with a used direct stroke
    // plan can establish cold-direct admission. A later warm frame cannot.
    if(cold){
      const g=initial.gpuAtlas,c=initial.cadence;
      const classification=c.submitted===1&&c.completed===1
        ?g.strokeUsed&&g.strokeDraws===1&&g.strokeReady>0&&g.strokePreflightAdopted>0?'validated-first-direct':g.strokeUsed?'direct-first-frame-unproven':'first-frame-fallback'
        :'first-frame-path-not-isolated';
      firstCompletion={timeMs:firstObservedMs,classification,initialTransfers:transfers.slice(),strokePreflightStarted:g.strokePreflightStarted,strokePreflightReady:g.strokePreflightReady,strokePreflightAdopted:g.strokePreflightAdopted,strokeDraws:g.strokeDraws,strokeUsed:g.strokeUsed,strokeReady:g.strokeReady,bordersEnabled:g.bordersEnabled,cadence:c};
      console.log('[cold first completed frame]',JSON.stringify(firstCompletion));
    }
    if(process.env.GITHUB_SHA)expect(initial.asset).toBe(process.env.GITHUB_SHA);
    if(process.env.PANDOLAB_EXPECT_DATA_SHA)expect(initial.data).toBe(process.env.PANDOLAB_EXPECT_DATA_SHA);
    {expect(initial.paged?.usedRows,'admitted direct paged modern world').toBeGreaterThan(4050);expect(initial.paged.cpuBytes).toBeGreaterThan(0);expect(initial.paged.gpuBytes).toBeGreaterThan(0);}
    console.log('[1924 initial]',JSON.stringify(initial));
    const review=page.locator('#reviewPanel');
    if(!cold&&await review.isVisible()){await page.locator('#reviewCloseBtn').click();await expect(review).toBeHidden();}
    const targets=months.map(m=>({y:1924,m}));
    expect(initial.gpuAtlas.strokeUsed).toBe(true);
    if(!cold&&!process.env.PANDOLAB_1924_MONTHS){
      const [y,m]=initial.month.split('-').map(Number);
      targets.push({y,m},{y:1924,m:12});
    }

    for(const {y,m} of targets){
      const previous=cold?initial:await status(),idx={errors:errors.length,network:network.length,logs:logs.length};
      const target=String(y)+'-'+String(m).padStart(2,'0'),unit=m===12?'year':'month';
      const transferStart=transfers.length,workerStart=await page.evaluate(()=>globalThis.__pandoHistoricalRpcTimingRows.length),traceStart=await page.evaluate(()=>({at:performance.now(),index:window.__pandoTemporalPhases.length}));
      const begin=performance.now();
      let finalState,problem,matched=false,requiredGpuFrame=null;
      try{
        // Dispatch the actual installed DOM controls, not Playwright's
        // actionability animation-frame polling (which independently
        // stalled for the entire prior diagnostic before any date input).
        // This exercises the same submit/change handlers and preserves the
        // runtime temporal transaction, with explicit evidence of submission.
        const submission=await page.evaluate(({y,m,unit,cold})=>{
          const get=id=>document.getElementById(id),button=get('timelineDateButton'),popover=get('timelinePopover');
          if(button.disabled)throw Error('Timeline button disabled before diagnostic');
          if(popover.hidden)button.click();
          if(popover.hidden)throw Error('Timeline popover did not open');
          const select=get('timelineViewUnit'),year=get('timelineYearInput'),month=get('timelineMonthInput'),go=get('timelineGoBtn');
          select.value=unit;select.dispatchEvent(new Event('change',{bubbles:true}));
          year.value=String(y);year.dispatchEvent(new Event('input',{bubbles:true}));
          if(unit==='month'){month.value=String(m);month.dispatchEvent(new Event('input',{bubbles:true}));}
          if(go.disabled)throw Error('Timeline submit unexpectedly disabled');
          const stats=cold?window.__PANDOLAB_VIEWER__.rendererStats().surface:null;
          go.click();return {year:year.value,month:month.value,unit:select.value,busy:get('timelineControls').getAttribute('aria-busy'),...(stats?{gpu:{cadence:stats.gpuCadence,atlas:stats.gpuAtlas}}:{})};
        },{y,m,unit,cold});
        if(cold){firstCompletion.submitAfterNavigationMs=Math.round(performance.now()-navigationStart);firstCompletion.submitAfterFirstObservedMs=firstCompletion.submitAfterNavigationMs-firstObservedMs;firstCompletion.submissionGpu=submission.gpu;console.log('[cold immediate submission]',JSON.stringify({submitAfterNavigationMs:firstCompletion.submitAfterNavigationMs,submitAfterFirstObservedMs:firstCompletion.submitAfterFirstObservedMs,gpu:submission.gpu}));}
        console.log('[1924 submitted]',target,JSON.stringify(submission));
        expect(submission.year).toBe(String(y));expect(submission.busy).toBe('true');
        let previousLog='';
        await expect.poll(async()=>{
          finalState=await status();
          const row={month:finalState.month,rev:finalState.revision,busy:finalState.busy,pending:finalState.pending,failed:finalState.failed,progress:finalState.progress,error:finalState.error,sourceError:finalState.sourceError,status:finalState.status};
          if(JSON.stringify(row)!==previousLog){console.log('[1924 progress]',target,Math.round(performance.now()-begin),JSON.stringify(row));previousLog=JSON.stringify(row);}
          if(finalState.sourceError||finalState.failed||finalState.error||errors.length>idx.errors)
            throw Error(finalState.sourceError||finalState.error||'Temporal frame failed');
          const admitted=Boolean(finalState.month===target&&finalState.revision>previous.revision&&!finalState.busy&&!finalState.pending&&finalState.ready&&finalState.visible>0);
          if(admitted&&requiredGpuFrame===null)requiredGpuFrame=finalState.cadence?.submitted??0;
          // CPU publication alone is not a painted frame. Wait for the
          // actual submitted GPU command's completion where fencing exists.
          matched=admitted&&((requiredGpuFrame??0)===0||(finalState.cadence?.completed??0)>=requiredGpuFrame);
          return matched;
        },{timeout:transitionTimeout,message:'1924 date '+target+' should present coherent new frame'}).toBe(true);
      }catch(error){problem=error.message;}
      finalState=await status();
      const record={target,unit,success:matched,timeMs:Math.round(performance.now()-begin),previous,finalState,problem,
        errors:errors.slice(idx.errors),network:network.slice(idx.network),logs:logs.slice(idx.logs)};
      const workerRows=await page.evaluate(start=>globalThis.__pandoHistoricalRpcTimingRows.slice(start),workerStart);
      const byOperation=Object.fromEntries(['globe.analytic-init','globe.physical-init','globe.analytic-vector','globe.physical-vector'].map(op=>{
        const rows=workerRows.filter(row=>row.operation===op),sum=fn=>rows.reduce((n,row)=>n+fn(row),0);
        return [op,{calls:rows.length,roots:sum(row=>row.addresses.length),workerMs:Math.round(sum(row=>row.workerMs??0)),roundTripMs:Math.round(sum(row=>row.finish-row.start)),slowest:rows.slice().sort((a,b)=>(b.workerMs??0)-(a.workerMs??0)).slice(0,12)}];
      }));
      const vectorRows=workerRows.filter(row=>row.operation.endsWith('-vector')),paired=new Map();
      const direct=await page.evaluate(()=>globalThis.PANDOLAB_BUILD_META?.globeAnalytic?.faceSource==='signed-face-index');
      if(direct&&matched){expect(vectorRows,'Signed face date must not regenerate source vector roots').toEqual([]);expect(byOperation['globe.physical-init'].calls,'Signed face date must not start the raw physical worker before a pick').toBe(0);}
      for(const row of vectorRows){const key=JSON.stringify(row.addresses),pair=paired.get(key)??[];pair.push(row);paired.set(key,pair);}
      const batchRanges=[...paired.values()].map(pair=>[Math.min(...pair.map(r=>r.start)),Math.max(...pair.map(r=>r.finish))]);
      // Bounded lane lookahead allows batches to overlap. Report union
      // wall time rather than counting overlapping paired ranges twice.
      const sorted=batchRanges.slice().sort((a,b)=>a[0]-b[0]);let end=-Infinity,union=0;
      for(const [a,b] of sorted){union+=Math.max(0,b-Math.max(a,end));end=Math.max(end,b);}
      const rpcBatchWallMs=Math.round(union),rpcPairedDurationMs=Math.round(batchRanges.reduce((n,[a,b])=>n+b-a,0));
      const timelinePhases=await page.evaluate(start=>window.__pandoTemporalPhases.slice(start.index).map(row=>({phase:row.phase,ms:Math.round(row.at-start.at)})),traceStart);
      const metrics=Object.fromEntries(Object.entries(finalState.performance??{}).map(([name,v])=>[name,{calls:v.count-(previous.performance?.[name]?.count??0),ms:Math.round(v.totalMs-(previous.performance?.[name]?.totalMs??0))}]).filter(([,v])=>v.calls>0));
      const profile={direct,byOperation,rpcBatchWallMs,rpcPairedDurationMs,batches:paired.size,transferRows:transfers.slice(transferStart),timelinePhases,metrics,requiredGpuFrame,completedGpuFrame:finalState.cadence?.completed};
      record.profile=profile;
      console.log('[1924 RPC profile]',JSON.stringify(profile));
      if(matched){
        expect(finalState.paged?.usedRows,'accepted direct paged world').toBeGreaterThan(4050);
        expect(finalState.paged.cpuBytes).toBeGreaterThan(0);
        expect(finalState.strokeFailures).toBe(0);
        expect(finalState.paged.usedRows).toBeGreaterThanOrEqual(previous.paged.usedRows);
        const geometryAppend=(finalState.paged.usedRows-previous.paged.usedRows)*16;
        record.paged={geometryAppend,structuralUpload:finalState.paged.bytes-previous.paged.bytes,cpuBytes:finalState.paged.cpuBytes,gpuBytes:finalState.paged.gpuBytes};
        if(results.some(r=>r.target===target)||target===initial.month){
          expect(geometryAppend,'resident backward date must not append geometry').toBe(0);
          expect(record.paged.structuralUpload,'only the small changed root table may upload').toBeLessThanOrEqual(4050*16+1024);
          expect(profile.transferRows.filter(r=>r.pathname.includes('/analytic-source/chunks/')),'resident backward date must not refetch signed face pages').toEqual([]);
        }
      }
      results.push(record);
      console.log('[1924 result]',JSON.stringify({...record,profile:undefined}));
      const shot=await page.screenshot({timeout:5000}).catch(()=>null);if(shot)await testInfo.attach(target,{body:shot,contentType:'image/png'});
      // If the previous frame was restored, test subsequent months too;
      // stop only when the app cannot continue.
      if(!matched&&(finalState.busy||!finalState.ready))break;
    }
    expect(results.length,'Every requested month tested').toBe(targets.length);
    expect(results.filter(v=>!v.success),'A failed historical transition and its exact error/requests').toEqual([]);
    if(!cold){
      const before=await status();
      const box=await page.locator('#map canvas:not([data-globe-preserved-frame])').boundingBox();expect(box).toBeTruthy();
      const x=Math.round(box.x+box.width/2),y=Math.round(box.y+box.height/2),start=performance.now(),rowStart=await page.evaluate(()=>globalThis.__pandoHistoricalRpcTimingRows.length);
      const touch=(type,n)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{id:0,x:x-n,y},{id:1,x:x+n,y}]});
      await touch('touchStart',24);for(const n of [40,56,72,96,112]){await touch('touchMove',n);await page.waitForTimeout(40);}await touch('touchEnd',0);
      let near;
      await expect.poll(async()=>{near=await status();if(near.error||near.failed||near.sourceError||errors.length)throw Error(JSON.stringify({near,errors}));return !!(near.ready&&near.camera?.zoom>=3&&near.acceptedCamera?.zoom>=3&&Math.abs(near.camera.zoom-near.acceptedCamera.zoom)<.001);},{timeout:120000,message:'Historical exact-detail view must follow the requested pinch at full world precision'}).toBe(true);
      const rpc=await page.evaluate(start=>globalThis.__pandoHistoricalRpcTimingRows.slice(start),rowStart);
      expect(rpc.filter(r=>r.operation==='globe.analytic-vector')).toEqual([]);
      expect(near.paged.bytes).toBe(before.paged.bytes);
      expect(near.gpuAtlas.strokeBufferUploadBytes).toBe(before.gpuAtlas.strokeBufferUploadBytes);
      expect(near.gpuAtlas.strokeUsed).toBe(true);
      console.log('[historic exact zoom]',JSON.stringify({timeMs:Math.round(performance.now()-start),zoom:near.acceptedCamera.zoom,frame:near.cadence}));
      const shot=await page.screenshot();await testInfo.attach('1924-exact-zoom',{body:shot,contentType:'image/png'});
    }
  }finally{
    await testInfo.attach('1924-diagnostics',{body:JSON.stringify({firstCompletion,results,errors,network,logs},null,2),contentType:'application/json'});
    await context.close();
  }
});

// Diagnostic only: the same immutable staged mobile workload, but intrusive
// GPU fence instrumentation is isolated from the strict ordinary test.
test('Analytic staged world startup and date navigation GPU stage profile diagnostic',async({browser,baseURL},testInfo)=>{
 test.skip(process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE!=='1','Explicit staged preview required');test.setTimeout(180_000);
 const context=await browser.newContext({baseURL,viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,timezoneId:'Asia/Seoul'});
 const rows=[],errors=[],requests=[];
 try{
  const page=await context.newPage();
  await page.clock.setFixedTime(new Date('2027-01-01T00:05:00+09:00'));
  await page.addInitScript(()=>{
   globalThis.__PANDOLAB_GPU_PROFILE__=true;
   if(globalThis.CacheStorage)globalThis.CacheStorage.prototype.open=()=>new Promise(()=>{});
   if(globalThis.IDBFactory)globalThis.IDBFactory.prototype.open=()=>({});
   const read=globalThis.Element.prototype.getBoundingClientRect;
   globalThis.Element.prototype.getBoundingClientRect=function(){const box=read.call(this);return this.id==='map'?new globalThis.DOMRect(box.x,box.y,this.clientWidth+.25,this.clientHeight-.25):box;};
  });
  page.on('request',r=>{if(/\/vector-(?:bundle-)?[a-f0-9]{64}\.bin(?:\.gz)?(?:[?#]|$)/.test(r.url()))requests.push(r.url());});
  page.on('pageerror',e=>errors.push(e.message));
  const cdp=await context.newCDPSession(page);await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:40_000_000/8,uploadThroughput:20_000_000/8,connectionType:'cellular4g'});
  await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
  const snapshot=()=>page.evaluate(()=>{
   const v=window.__PANDOLAB_VIEWER__,s=v?.rendererStats(),m=globalThis.PANDOLAB_BUILD_META,canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');
   return {clock:performance.now(),initial:!!v?.initialMapPresented(),ready:s?.mapReady,analytic:s?.analytic,visible:v?.visibleTerritorialCount(),asset:m?.sourceCommit,data:m?.dataCommit,manifest:m?.globeAnalytic?.manifest?.url,first:s?.firstRaster,raster:s?.acceptedRaster,month:v?.documentState()?.timelineCursor,error:s?.errorMessage,sourceError:s?.temporalPresentation?.sourceError,requested:window.__PANDOLAB_MAP_HOST__?.getViewState().camera,draw:canvas?.__pandoDrawCamera,completed:canvas?.__pandoCompletedCamera,moving:s?.moving,input:s?.input,cadence:s?.surface?.gpuCadence,gpu:s?.surface?.gpuAtlas,labelCache:s?.surface?.labelCache?.layout,trace:window.__pandoGPUProfileTrace};
  });
  const key=o=>JSON.stringify(o),started=performance.now();let baseline;
  await page.goto('./?debug=1&diagnose=1',{waitUntil:'domcontentloaded'});
  await expect.poll(async()=>{baseline=await snapshot();if(baseline.error||baseline.sourceError||errors.length)throw Error(JSON.stringify({baseline,errors}));return !!(baseline.initial&&baseline.ready&&baseline.analytic&&baseline.visible>0&&baseline.raster&&baseline.gpu?.strokeReady>0&&!baseline.cadence?.pending&&baseline.completed);},{timeout:120000,message:'Diagnostic mobile coherent full frame and warm direct strokes'}).toBe(true);
  expect(baseline.asset).toBe(process.env.GITHUB_SHA);
  expect(baseline.month).toBe('2027-01');expect(baseline.raster).toEqual({width:1170,height:2532});expect(baseline.gpu.vectorUploads).toBe(1);expect(baseline.gpu.indexUploads).toBe(0);expect(baseline.gpu.strokeFailures).toBe(0);
  console.log('[gpu-stage-profile baseline]',JSON.stringify({elapsedMs:Math.round(performance.now()-started),vectorRequests:requests.length,baseline}));
  await page.evaluate(()=>{
   const canvas=document.querySelector('#map canvas:not([data-globe-preserved-frame])');const trace={moves:0,released:0,first:0,last:0};
   window.__pandoGPUProfileTrace=trace;
   canvas.addEventListener('pointermove',e=>{if(e.pointerType==='touch'){const t=performance.now();trace.moves++;trace.first||=t;trace.last=t;}});
   for(const t of ['pointerup','pointercancel'])canvas.addEventListener(t,e=>{if(e.pointerType==='touch')trace.released++;});
  });
  const canvas=page.locator('#map canvas:not([data-globe-preserved-frame])'),box=await canvas.boundingBox();if(!box)throw Error('Diagnostic map canvas missing');
  const x=box.x+box.width/2,y=box.y+box.height/2;
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{id:0,x,y}]});
  let previous=baseline;
  for(const delta of [30,60]){
   const dispatch=performance.now();
   await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{id:0,x:x+delta,y:y+delta/3}]});
   let after;
   await expect.poll(async()=>{after=await snapshot();if(after.error||after.sourceError||errors.length)throw Error(JSON.stringify({after,errors}));return !!(after.completed&&key(after.completed)!==key(previous.completed)&&key(after.completed)===key(after.requested)&&key(after.draw)===key(after.completed)&&after.moving&&!after.cadence?.pending);},{timeout:30000,intervals:[80,120,200,300],message:'Diagnostic changed GPU-completed held pose '+delta}).toBe(true);
   expect(after.trace.released).toBe(0);expect(after.gpu.strokeUsed).toBe(true);expect(after.raster).toEqual(baseline.raster);expect(after.gpu.vectorUploads).toBe(baseline.gpu.vectorUploads);
   const stages=after.cadence.stages??{},stageNames=['stroke-mask','fill-labels','canvas-copy'];
   for(const name of stageNames){const row=stages[name];expect(row,'Fence stage '+name+' was observed').toBeTruthy();expect(row.pending).toBe(false);expect([37146,37148],'Fence stage '+name+' status').toContain(row.status);expect(Number.isFinite(row.waitMs)).toBe(true);}
   const cumulativeMs=Object.fromEntries(stageNames.map(n=>[n,stages[n].waitMs]));
   // Fence observations share one host start time; differences are approximate,
   // not exclusive GPU timestamps. Polling can group completed stages.
   const observedPhaseMs={'stroke-mask':cumulativeMs['stroke-mask'],'fill-labels':Math.max(0,cumulativeMs['fill-labels']-cumulativeMs['stroke-mask']),'canvas-copy':Math.max(0,cumulativeMs['canvas-copy']-cumulativeMs['fill-labels'])};
   const completedDelta=after.cadence.completed-previous.cadence.completed,timedDelta=after.cadence.timedFlights-previous.cadence.timedFlights;
   const record={delta,dispatchToCompleteMs:Math.round(performance.now()-dispatch),eventToObservedCompleteMs:after.clock-after.trace.last,completedDelta,timedDelta,completedFlightMs:completedDelta===1&&timedDelta===1?after.cadence.totalFlightMs-previous.cadence.totalFlightMs:null,cumulativeMs,observedPhaseMs,asset:after.asset,data:after.data,vectorRequests:requests.length,after};
   rows.push(record);console.log('[gpu-stage-profile held]',JSON.stringify(record));previous=after;
  }
  expect(rows.length).toBe(2);expect(rows[1].after.trace.moves).toBeGreaterThanOrEqual(2);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 }finally{
  await testInfo.attach('gpu-stage-profile',{body:JSON.stringify({note:'Cumulative host fence observations, not exclusive GPU timestamps',records:rows,errors,vectorRequests:requests},null,2),contentType:'application/json'});
  await context.close();
 }
});
