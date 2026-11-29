import {test,expect} from '@playwright/test';

import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {decodeGlobeHistoryList,globeHistoryMonthKey} from '../../src/rendering/globe-history-index.js';

import {HYDRO_DATA_VERSION} from '../../src/data/physical-layer-service.js';
import { COUNTRY_DEFAULT_COLORS } from '../../src/ui/country-default-colors.js';

// Only accepted frames can certify a camera jump, timeline change or screen sample.
// The host's current camera may already have changed while the canvas still shows the old frame.
function readPresentedFrame({month=null,camera=null,afterFrame=null,coordinate=null,coordinates=null,settled=false,riverDetail=false}={}){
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
    riverDetailPresented:!riverDetail||Boolean(frame&&stats?.riverDetail?.requestedChunks>0
      &&frame.riverDetailChunks===stats.riverDetail.requestedChunks&&frame.riverDetailSegments>0),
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
    rendererStatus:stats?.mapReadiness?.status??null,errorMessage:stats?.errorMessage??null,
    webglContextLost:stats?.webglContextLost??null,sourceRevision:stats?.sourceRevision??null,
    displayedRevision:stats?.displayedRevision??null,viewerStatus:status?.textContent??null,loadingKind:status?.dataset.loadingKind??null,geometryLod:stats?.geometryLod??null,navigation:stats?.navigation??null,
    pending:{loads:stats?.loadGate?.queued??0,worker:stats?.workScheduler?.queued??0,reservedBytes:stats?.loadGate?.reservedBytes??0,gpu:stats?.gpuFrame?.deferred??null},
    pressure:stats?.geometryPressureRecovery??null,viewportError:stats?.viewportError??null};
}

async function ready(page,stage='map presentation',expected={}){
  const started=performance.now();let lastBlockers='',lastLogAt=-Infinity;
  await expect.poll(async()=>{
    const sample=await page.evaluate(readPresentedFrame,expected);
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
  },{encoded:png.toString('base64'),points:before.points,width:before.rect.width,height:before.rect.height,radius});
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

test('Viewer startup globe accepts camera gestures and retains the same canvas and camera at first map publication', async ({page})=>{
 // Count actual submissions, including any hidden framebuffer draw.
 await page.addInitScript(()=>{
  const prototype=WebGL2RenderingContext.prototype,targets=new WeakMap();
  window.__pandoOffscreenDraws=0;
  const bind=prototype.bindFramebuffer;
  prototype.bindFramebuffer=function(target,buffer){
   if(target===this.FRAMEBUFFER||target===this.DRAW_FRAMEBUFFER)targets.set(this,buffer);
   return bind.call(this,target,buffer);
  };
  for(const method of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced','drawRangeElements']){
   const draw=prototype[method];if(typeof draw!=='function')continue;
   prototype[method]=function(...args){
    if(this.canvas?.closest?.('#map')&&targets.get(this))window.__pandoOffscreenDraws++;
    return draw.apply(this,args);
   };
  }
 });
 let release;
 const pending=new Promise(resolve=>{release=resolve;});
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.route('**/assets/data/globe-preview/**',async route=>{
  await pending;
  await route.continue();
 });
 const canvas=page.locator('#map canvas');
 const initialFrame=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__?.rendererStats().initialGlobeFrame??null);
 let node,expected;
 try{
  await page.goto('./?debug=1',{waitUntil:'domcontentloaded'});
  await expect(canvas).toBeVisible();
  await expect(page.locator('#mapSkeleton')).toHaveCount(0);
  await expect.poll(async()=>Boolean(await initialFrame()),{timeout:30000}).toBe(true);
  node=await canvas.elementHandle();
  const before=await initialFrame();
  expect(before.phase).toBe('globe');
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.initialMapPresented())).toBe(false);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().certifiedRevision)).toBeNull();
  const initialShot=await canvas.screenshot({scale:'css'});
  const initialPixels=createHash('sha256').update(initialShot).digest('hex');
  const colors=await page.evaluate(async encoded=>{
    const image=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),char=>char.charCodeAt(0))]));
    const context=new OffscreenCanvas(image.width,image.height).getContext('2d');
    context.drawImage(image,0,0);image.close();
    const host=window.__PANDOLAB_MAP_HOST__,size=host.getViewState().size;
    const sample=coordinate=>{
      const point=host.project(coordinate);
      if(!point)return null;
      return [...context.getImageData(Math.floor(point[0]*context.canvas.width/size.width),
        Math.floor(point[1]*context.canvas.height/size.height),1,1).data].slice(0,3);
    };
    return {land:sample([22,17]),ocean:sample([-22,13])};
  },initialShot.toString('base64'));
  expect(colors.land).not.toBeNull();expect(colors.ocean).not.toBeNull();
  expect(colors.land[0]).toBeLessThan(colors.ocean[0]);
  const rect=await canvas.boundingBox();
  await page.mouse.move(rect.x+rect.width*.5,rect.y+rect.height*.45);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width*.5+70,rect.y+rect.height*.45+20,{steps:5});
  await page.mouse.up();
  await expect.poll(async()=>(await initialFrame()).camera.center).not.toEqual(before.camera.center);
  await page.mouse.wheel(0,-300);
  await expect.poll(async()=>(await initialFrame()).camera.zoom).toBeGreaterThan(before.camera.zoom);
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().moving)).toBe(false);
  expected=await initialFrame();
  expect(expected.drawCount).toBeGreaterThan(before.drawCount);
  expect(createHash('sha256').update(await canvas.screenshot()).digest('hex')).not.toBe(initialPixels);
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.initialMapPresented())).toBe(false);
 }finally{release();}
 await ready(page,'interactive startup globe publication',{camera:expected.camera,settled:true});
 await expect(canvas).toBeVisible();
 expect(await node.evaluate(element=>element===document.querySelector('#map canvas'))).toBe(true);
 await expect(page.locator('#viewer')).toHaveAttribute('data-initial-loading','false');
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
 expect(await page.evaluate(()=>window.__pandoOffscreenDraws)).toBe(0);
});

test('Three globe keeps its map ready and reuses loaded spatial chunks while navigating', async ({ browser, baseURL }) => {
 const context = await browser.newContext({ baseURL, viewport: { width: 1024, height: 768 }, deviceScaleFactor: 1.5 });
 let allowOutlines;
 const outlineGate=new Promise(resolve=>{allowOutlines=resolve;});
 try {
  const page = await context.newPage();
  await page.route('**/outlines/**',async route=>{await outlineGate;await route.continue();});
  page.on('pageerror', error => console.error('Three globe page error:', error));
  page.on('console', message => { if (message.type() === 'error') console.error('Three globe error:', message.text()); });
  await page.addInitScript(() => {
   localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{color:'#ff00fd',fillStrength:0}}));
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
  const outlineRequests=()=>assetRequests.filter(path=>path.includes('/outlines/'));
  const isBase = path => /\/globe-preview\/(countries|borders)\//.test(path);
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
  expect((await camera(page)).camera).toEqual(saved);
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
  const expected = COUNTRY_DEFAULT_COLORS.FRA.slice(1).match(/../g).map(value => parseInt(value, 16));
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
  expect(outlineRequests()).toEqual([]);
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
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref => ref.id))).toEqual(['FRA']);
  expect(assetRequests.some(path=>path.includes('/pick/'))).toBe(false);
  await expect.poll(()=>outlineRequests().length).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.globeBufferWrites)).toBe(writes);
  allowOutlines();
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
  expect(selectionWrites).toBeGreaterThan(writes);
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
  allowOutlines();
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
  // Keep actual map labels/grid/rivers enabled. Do not confuse selection
  // paint with missing territorial fill.
  await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{fillStrength:0}})));
  await open(page);
  await goToCoordinate(page,[10,45],4);
  const grid=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().spatialRendering?.graticuleDrawCalls??0);
  await expect.poll(grid).toBeGreaterThan(0);
  const expected=COUNTRY_DEFAULT_COLORS.FRA.slice(1).match(/../g).map(value=>parseInt(value,16));
  // Three geographically independent inland samples. A majority of each
  // patch must be filled, rather than expecting a single pixel to be free
  // of the now-continuously displayed label, river and graticule strokes.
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
    const coverage=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryCoverage);
    expect(coverage?.complete).toBe(true);
    expect(coverage.roles.country.actual.draws).toBeGreaterThan(0);
    expect(coverage.roles.border.actual.draws).toBeGreaterThan(0);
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
  const p=WebGL2RenderingContext.prototype;
  window.__warmGeometryWrites=0;window.__warmDynamicWrites=0;window.__warmWriteKinds={};
  // Track the actual buffer's declared usage, not every write to the map.
  // Hover/selection outlines intentionally use DynamicDrawUsage.
  const bindings=new WeakMap(),usages=new WeakMap(),bind=p.bindBuffer;
  p.bindBuffer=function(target,buffer){
    const result=bind.call(this,target,buffer);
    if(this.canvas?.closest?.('#map')){
      let rows=bindings.get(this);if(!rows){rows=new Map();bindings.set(this,rows);}rows.set(target,buffer);
    }
    return result;
  };
  for(const name of ['bufferData','bufferSubData']){
   const original=p[name];
   p[name]=function(...args){
    if(this.canvas?.closest?.('#map')){
     const buffer=bindings.get(this)?.get(args[0]);
     if(name==='bufferData'&&buffer)usages.set(buffer,args[2]);
     const usage=buffer?usages.get(buffer):undefined;
     if(usage===this.DYNAMIC_DRAW||usage===this.STREAM_DRAW)window.__warmDynamicWrites++;
     else window.__warmGeometryWrites++; // Unknown buffers remain strict.
     const key=name+':'+args[0]+':'+(usage??'unknown')+':'+(args[name==='bufferData'?1:2]?.byteLength??0);
     window.__warmWriteKinds[key]=(window.__warmWriteKinds[key]??0)+1;
    }
    return original.apply(this,args);
   };
  }
 });
 const requested=new Map();
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(/\/globe-preview\/(countries|borders|water|waters|lakes|rivers|river-detail)\//.test(path))requested.set(path,(requested.get(path)??0)+1);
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
    expect(s.spatialRendering.compactionUploadBytes).toBe(0);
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
  return {geometryWrites:window.__warmGeometryWrites,dynamicWrites:window.__warmDynamicWrites,writeKinds:{...window.__warmWriteKinds},workerCancelled:s.packetWorker.cancelled,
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

test('Three globe LOD follows only zoom while all eligible hydro remains in the accepted plan',async({page})=>{
 await open(page);
 for(const zoom of [2.75,4,6,8,4,2.75]){
  await goToCoordinate(page,[2.3488,48.8534],zoom);
  const stats=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
  expect(stats.geometryLod.displayed).toBe(stats.geometryLod.requested);
  expect(stats.optionalErrors).toEqual([]);
  expect(stats.riverDetail.visibleChunks).toBe(stats.riverDetail.requestedChunks);
  const lod=stats.geometryLod.displayed;
  await page.setViewportSize({width:840,height:680});
  await ready(page,'same zoom resized',{settled:true});
  expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryLod.displayed)).toBe(lod);
 }
});

test('Three globe places and selects a built-in city at its geographic position', async ({page})=>{
 await page.goto('./?debug=1');
 await ready(page,'Three globe city startup');
 const paris=[2.3488,48.8534];
 await goToCoordinate(page,paris,8);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().placeLabelCount),{timeout:60_000}).toBeGreaterThan(0);
 await clickGeographicPoint(page,paris);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.domain))).toEqual(['label']);
});

test('Three globe draws local detailed rivers and reuses them after hiding the layer', async ({page})=>{
 const detailRequests=[];
 page.on('request',request=>{if(request.url().includes('/globe-preview/river-detail/'))detailRequests.push(request.url());});
 await page.goto('./?debug=1');
 await ready(page,'Three globe rivers startup');
 expect(detailRequests).toEqual([]);
 const go=zoom=>goToCoordinate(page,[2.3488,48.8534],zoom);
 const detail=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().riverDetail);
 await go(8);
 await expect.poll(async()=>{const state=await detail();return state.visibleChunks>0&&state.visibleChunks===state.requestedChunks;}).toBe(true);
 const first=await detail(),network=detailRequests.length;
 expect(first.activeSegments).toBeGreaterThan(0);
 expect(network).toBeGreaterThan(0);
 expect(network).toBeLessThan(await page.evaluate(()=>window.PANDOLAB_BUILD_META.globePreview.physical.catalog.counts.detail));
 const canvas=page.locator('#map canvas'),before=await canvas.screenshot();
 await page.locator('#preferencesBtn').click();
 await page.locator('#preferencesRiversInput').uncheck();
 await page.locator('#preferencesCloseBtn').click();
 await expect.poll(async()=>(await detail()).visibleChunks).toBe(0);
 await expect.poll(async()=>(await canvas.screenshot()).equals(before)).toBe(false);
 await page.locator('#preferencesBtn').click();
 await page.locator('#preferencesRiversInput').check();
 await page.locator('#preferencesCloseBtn').click();
 await expect.poll(detail).toEqual(first);
 expect(detailRequests).toHaveLength(network);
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
  if(/\/globe-preview\/historical\/(?:countries|borders)\//.test(path))historyRequests.push(path);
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
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryCoverage?.complete)).toBe(true);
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
 for(const [code,near,color] of [
  ['NCL',[166.216213,-22.126016],COUNTRY_DEFAULT_COLORS.FRA],
  ['CHL',[-74.209291,-42.942997],COUNTRY_DEFAULT_COLORS.CHL],
 ]){
  const identity=index.sourceIdentities.find(row=>row.sourceEntityIds.includes('state:'+code));
  expect(identity,'source identity '+code).toBeDefined();
  const slot=meta.globePreview.countrySlots.find(row=>row.id===identity.projectEntityId);
  expect(slot,'current territory '+code).toBeDefined();
  const asset=index.geometryAssets.find(row=>row.id===slot.geometry.id&&row.version===slot.geometry.version);
  expect(asset.contentSha256).toBe(slot.geometry.contentSha256);
  const source=await page.request.get(new URL(asset.file,url).href);
  expect(source.ok()).toBe(true);
  const bytes=await source.body();
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(asset.sha256);
  const geometry=JSON.parse(gunzipSync(bytes,{maxOutputLength:asset.decodedBytes}).toString('utf8'));
  const {center,land,ocean}=coastSamples(geometry,near);
  await go(center,10);
  await paint(land,color);await paint(ocean,'#ffffff');
 }
});

test('Three globe preserves polar, date-line and microstate surfaces',async({page})=>{
 const {go,paint}=await openGeographicSampleMap(page);
 const ant=[20,-85],north=[0,89.9];
 await go(ant,5);await paint(ant,'#f1f1f1');
 await go(north,5);await paint(north,'#ffffff');
 await go([180,-16.86],12);
 await paint([179.99,-16.86],COUNTRY_DEFAULT_COLORS.FJI);
 await paint([-179.99,-16.86],COUNTRY_DEFAULT_COLORS.FJI);
 await paint([180,-16.86],COUNTRY_DEFAULT_COLORS.FJI);
 await go([126.5,33.54],10);
 await paint([126.47,33.42],COUNTRY_DEFAULT_COLORS.KOR);
 await paint([126.47,33.66],'#ffffff');
 // Sample inside the polygon beside the country label at this zoom.
 const vatican=[12.45375,41.90308];
 await go([12.4534,41.9033],17);
 await paint(vatican,COUNTRY_DEFAULT_COLORS.VAT);
 await clickGeographicPoint(page,vatican);
 await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(row=>row.id))).toContain('VAT');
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
 const land=COUNTRY_DEFAULT_COLORS.KAZ.slice(1).match(/../g).map(value=>parseInt(value,16));
 await expect.poll(colorAtAral,{timeout:15000}).toEqual(land);
 await month(page,'1923-11');
 const dated=await state();
 expect(dated).toMatchObject({month:'1923-11',water:expect.arrayContaining(['waterbody:aral','waterbody:caspian'])});
 expect(dated.territories).toBeLessThan(before.territories);
 expect((await camera(page)).camera).toEqual(initialCamera);
 await expect.poll(colorAtAral,{timeout:15000}).toEqual([255,255,255]);
 const coverage=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryCoverage);
 await expect.poll(async()=> (await coverage())?.complete).toBe(true);
 expect((await coverage()).roles.water.actual.draws).toBeGreaterThan(0);
 await month(page,before.month);
 expect(await state()).toEqual(before);
 await expect.poll(colorAtAral,{timeout:15000}).toEqual(land);
 await expect.poll(async()=> (await coverage())?.complete).toBe(true);
});

test('Three globe selects rendered rivers and dated water with Core identities',async({page})=>{
 await page.setViewportSize({width:1280,height:800});
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,selection:{color:'#ff00fd',fillStrength:1}})));
 await page.goto('./?debug=1');
 await ready(page,'Three globe hydro selection startup');
 const go=(center,zoom)=>goToCoordinate(page,center,zoom);
 const click=(coordinate,expected)=>clickGeographicPoint(page,coordinate,expected);
 const selection=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(ref=>ref.id));
 const selectRiver=async(coordinate,id,name)=>{
  await go(coordinate,12);
  await ready(page,'presented river '+name,{riverDetail:true,settled:true});
  await click(coordinate,{riverDetail:true});
  const option=page.locator('#objectChooserList [role="option"]').filter({hasText:name});
  await expect.poll(async()=>await option.isVisible()||(await selection()).includes(id),
   {message:'Rendered river selection: '+name+' ('+id+')'}).toBe(true);
  if(await option.isVisible())await option.click();
  await expect.poll(selection).toContain(id);
 };
 // A vertex from the reviewed GRWL eastern mouth, with the retained river ID.
 const nakdong=[128.96075,35.1557],nakdongId='hydro-system:40505530';
 expect(await page.evaluate(()=>window.PANDOLAB_BUILD_META.projectCatalogs.rivers.version)).toBe(HYDRO_DATA_VERSION);
 // Keep the Busan place label clear of the river hit target.
 await selectRiver(nakdong,nakdongId,'낙동강');
 const canvas=page.locator('#map canvas');
 await expect.poll(async()=>page.evaluate(async encoded=>{
  const image=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),char=>char.charCodeAt(0))]));
  const ctx=new OffscreenCanvas(image.width,image.height).getContext('2d');ctx.drawImage(image,0,0);image.close();
  const rgba=ctx.getImageData(0,0,ctx.canvas.width,ctx.canvas.height).data;
  for(let i=0;i<rgba.length;i+=4)if(rgba[i]>250&&rgba[i+1]<5&&rgba[i+2]>247)return true;
  return false;
 },(await canvas.screenshot()).toString('base64'))).toBe(true);
 const thames=[-0.84703,51.54459],thamesId='hydro-grwl:V01.02:17337';
 await selectRiver(thames,thamesId,'템스강');
 await expect(page.locator('#viewerSelectionStatus')).toHaveText('템스강');
 const chao=[100.55509,14.04603],chaoId='hydro-system:41339527';
 await selectRiver(chao,chaoId,'짜오프라야강');
 await expect(page.locator('#viewerSelectionStatus')).toHaveText('짜오프라야강');
 const caspian=[51,42];
 await go(caspian,2.75);
 await month(page,'1923-11');
 const unselectedLake=await canvas.screenshot();
 await click(caspian);
 await expect.poll(selection).toEqual(['waterbody:caspian']);
 await expect.poll(async()=>(await canvas.screenshot()).equals(unselectedLake)).toBe(false);
});

test('Dniester Liman and two Finnish lakes render as Hydro over territory',async({page})=>{
 await page.addInitScript(()=>localStorage.setItem('pandolab-user-preferences',JSON.stringify({version:2,backgrounds:{viewer:{graticule:false}},selection:{fillStrength:0}})));
 await page.goto('./?debug=1');
 await ready(page,'Reviewed lakes startup');
 await expect.poll(()=>page.evaluate(()=>window.PANDOLAB_BUILD_META.projectCatalogs.rivers.version))
  .toBe(HYDRO_DATA_VERSION);
 const toggleLakes=async enabled=>{
  await page.locator('#preferencesBtn').click();
  await page.locator('#preferencesLakesInput').setChecked(enabled);
  await page.locator('#preferencesCloseBtn').click();
 };
 const verifyLake=async(lon,lat,territory)=>{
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
    expect(await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().geometryCoverage?.complete)).toBe(true);
  };
  await sample(false,territory);await sample(true,[255,255,255]);
 };
 const ukraine=COUNTRY_DEFAULT_COLORS.UKR.slice(1).match(/../g).map(value=>parseInt(value,16));
 await verifyLake(30.36,46.24,ukraine);
 // Finland's default color is also white. Disable country colors so the lake and land differ.
 await page.locator('#preferencesBtn').click();
 await page.locator('#preferencesObjectColorsInput').setChecked(false);
 await page.locator('#preferencesCloseBtn').click();
 await verifyLake(21.288,60.864,[241,241,241]);
 await verifyLake(22.87,63.73,[241,241,241]);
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
 for(const [width,height,layout,touch] of [[390,844,'mobile',true],[844,390,'phone-landscape',true],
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
   const docked=layout==='mobile'||layout==='phone-landscape';
   await expect(page.locator(docked?'#objectSearchInput':'#objectSearchBtn')).toBeVisible();
   await expect(page.locator(docked?'#objectSearchBtn':'#objectSearchInput')).toBeHidden();
  }finally{release?.();await context.close();}
 }
});

test('Viewer dialogs share readable action colors across layouts and themes',async({browser,baseURL,page})=>{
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
  const clickMenu=async id=>{
   if(mobile)await target.locator('#mobileMenuBtn').click();
   await target.locator(id).click();
  };
  await clickMenu(mobile?'#mobilePreferencesBtn':'#preferencesBtn');
  await expect(target.locator('#preferencesCloseBtn')).toBeVisible();
  await target.mouse.move(0,0);
  const settings=await read('#preferencesCloseBtn');
  expect(settings.ink).toBe('rgb(255, 255, 255)');
  if(!mobile){
   const button=target.locator('#preferencesCloseBtn');await button.hover();
   expect((await read('#preferencesCloseBtn')).ink).toBe(settings.ink);
   await target.mouse.down();expect((await read('#preferencesCloseBtn')).ink).toBe(settings.ink);
   await target.mouse.up();
  }else await target.locator('#preferencesCloseBtn').click();
  await clickMenu(mobile?'#mobileMenuFileBtn':'#fileBtn');
  await expect(target.locator('#projectPickerCloseBtn')).toBeVisible();
  await target.mouse.move(0,0);
  expect(await read('#projectPickerCloseBtn')).toEqual(settings);
  await target.locator('#projectPickerCloseBtn').click();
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
  test(`파일에서 프로젝트 선택창을 바로 연다 (${touch ? '모바일' : '데스크톱'})`, async ({browser, baseURL}) => {
    const context = await browser.newContext({baseURL, hasTouch: touch, isMobile: touch,
      viewport: touch ? {width: 390, height: 844} : {width: 1280, height: 800}});
    try {
      const page = await context.newPage();
      await open(page);
      const currentMonth = await page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth().month);
      const previousYearEnd = String(Number(currentMonth.slice(0, 4)) - 1) + '-12';
      await month(page, previousYearEnd);
      const menu = page.locator('#mobileMenuBtn');
      const file = touch ? page.getByRole('menuitem', {name: '파일'}) : page.getByRole('button', {name: '파일', exact: true});
      const picker = page.getByRole('dialog', {name: '프로젝트 선택'});
      const response = await page.request.get('./assets/data/projects/default-world/manifest.json');
      expect(response.ok()).toBe(true);
      const published = await response.json();
      expect(published.name).toBe('세계지도');
      const project = picker.getByRole('button', {name: published.name, exact: true});
      const activate = control => touch ? control.tap({timeout: 5000}) : control.click({timeout: 5000});
      const showPicker = async () => {
        if (touch) await activate(menu);
        await activate(file);
        await expect(picker).toBeVisible();
        await expect(project).toBeFocused();
      };
      const returnFocus = touch ? menu : file;
      await showPicker();
      await activate(picker.getByRole('button', {name: '닫기'}));
      await expect(picker).toBeHidden();
      await expect(returnFocus).toBeFocused();
      await showPicker();
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();
      await expect(returnFocus).toBeFocused();
      await showPicker();
      await page.mouse.click(5, 5);
      await expect(picker).toBeHidden();
      await expect(returnFocus).toBeFocused();
      expect(await page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth())).toEqual({
        month: previousYearEnd, automatic: false,
      });
      await showPicker();
      await activate(project);
      await expect(picker).toBeHidden();
      await expect.poll(() => page.evaluate(() => window.__PANDOLAB_VIEWER__.builtinMonth()), {timeout: 60_000})
        .toEqual({month: currentMonth, automatic: true});
    } finally {
      await context.close();
    }
  });
}

async function search(page,touch=false){
  if(touch)await page.locator('#objectSearchInput').tap();
  else await page.locator('#objectSearchBtn').click();
  await page.getByRole('searchbox',{name:'객체 검색'}).fill('대한민국');
  await page.locator('#objectSearchResults button').filter({hasText:'대한민국'}).first()[touch?'tap':'click']();
  await expect.poll(()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.map(x=>x.id))).toContain('KOR');
  await ready(page);
}

test('France details flag grid previews and navigates to its child territories',async({browser,baseURL})=>{
  test.setTimeout(180_000);
  for(const mobile of [false,true]){
    const context=await browser.newContext({baseURL,viewport:mobile?{width:320,height:800}:{width:1200,height:900},
      isMobile:mobile,hasTouch:mobile});
    try{
      const page=await context.newPage();
      await open(page);
      if(mobile)await page.locator('#objectSearchInput').tap();
      else await page.locator('#objectSearchBtn').click();
      await page.getByRole('searchbox',{name:'객체 검색'}).fill('프랑스');
      await page.locator('#objectSearchResults button').filter({hasText:/^프랑스(?:\s|$)/}).first()[mobile?'tap':'click']();
      const details=page.locator('#objectDetailSurface');
      await expect(details.locator('#objectDetailObjectName')).toHaveText('프랑스');
      if(mobile)await page.getByRole('slider',{name:'정보창 높이 조절'}).tap();
      await expect(details.getByRole('button',{name:'객체 정보 닫기'})).toHaveCount(0);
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
        await expect(page.locator('#objectSearchInput')).toBeVisible();
      }else{
        await page.keyboard.press('Escape');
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
  await expect.poll(()=>page.evaluate(view=>new Promise((resolve,reject)=>{const request=indexedDB.open('pandolab-viewer');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,transaction=db.transaction('views','readonly');transaction.oncomplete=()=>db.close();const records=transaction.objectStore('views').getAll();records.onsuccess=()=>resolve(records.result.some(record=>Math.abs((record.center?.[0]??1000)+view.globeRotation[0])<0.001&&record.zoom===view.zoom));records.onerror=()=>reject(records.error);};}),moved)).toBe(true);
  await page.reload({waitUntil:'domcontentloaded'});await ready(page,'camera restore');
  const restored=await camera(page);
  expect(restored.globeRotation[0]).toBeCloseTo(moved.globeRotation[0],3);
  expect(restored.globeRotation[1]).toBeCloseTo(moved.globeRotation[1],3);
  expect(restored.zoom).toBeCloseTo(moved.zoom,3);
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
  expect(await viewerFaceRgba(inspector)).toEqual([255,255,255,255]);
  await expect(dateBar).toHaveCSS('backdrop-filter','none');
  await expect(page.locator('#reviewTabPerformance')).toHaveCSS('min-height','40px');
  await expect(page.locator('#objectSearchBtn')).toHaveCSS('width','36px');
  await page.locator('#reviewTabPerformance').click();
  await page.locator('#reviewTabErrors').click();
  await ready(page);
  const pending=page.waitForEvent('download');
  await page.locator('#reviewExportDiagnostics').click();
  const download=await pending;
  expect(download.suggestedFilename()).toMatch(/^pando-viewer-inspection-.*\.json$/);
  const diagnostics=JSON.parse(await readFile(await download.path(),'utf8'));
  expect(diagnostics.schema).toBe('pando-viewer-inspection-v2');
  expect(diagnostics.map.renderer).toBe('three');expect(diagnostics.map.frameAcknowledged).toBe(true);
  expect(diagnostics.data.projectId).toBe(before.project.documentId);
  expect(diagnostics.data.readOnly).toBe(true);
  await page.keyboard.press('Escape');
  const searchButton=page.locator('#objectSearchBtn');
  const normalFace=(await viewerChrome(searchButton)).face;
  await searchButton.hover();
  await expect.poll(async()=>(await viewerChrome(searchButton)).face).not.toBe(normalFace);
  await page.keyboard.press('Tab');
  await searchButton.focus();
  await expect(searchButton).toHaveCSS('outline-style','solid');
  await searchButton.click();
  await expect(page.getByRole('searchbox',{name:'객체 검색'})).toBeFocused();
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1440,height:900});
  await expect(page.locator('#viewer')).toHaveAttribute('data-layout','wide');
  await page.locator('#preferencesBtn').click();
  await expect(page.locator('#preferencesObjectColorsInput')).toBeChecked();
  await page.locator('[data-preference-theme="dark"]').click();
  expect(await viewerFaceRgba(page.locator('.preferences-card'))).toEqual([23,27,32,255]);
  await page.locator('#preferencesCloseBtn').click();await ready(page);
  expect(await viewerFaceRgba(dateBar)).toEqual([23,27,32,255]);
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
 // Compare the computed appearance with the existing tooltip for every tone.
 const appearance=await page.evaluate(()=>{
  const notice=document.getElementById('actionStatus'),tooltip=document.getElementById('uiTooltip');
  const fields=['backgroundColor','color','borderTopColor','borderTopWidth','borderTopLeftRadius',
    'borderTopRightRadius','borderBottomLeftRadius','borderBottomRightRadius','boxShadow','fontSize','lineHeight'];
  const read=element=>Object.fromEntries(fields.map(key=>[key,getComputedStyle(element)[key]]));
  const original=notice.className,variants={tooltip:read(tooltip),snackbar:read(notice)};
  try {
   for(const tone of ['working','success','error','warning','info']){
    notice.className='ui-status action-status ui-toast '+tone;
    variants[tone]=read(notice);
   }
  }finally{notice.className=original;}
  return variants;
 });
 for(const [kind,style] of Object.entries(appearance))expect(style,kind).toEqual(appearance.tooltip);
 await page.setViewportSize({width:390,height:844});
 await page.locator('#viewer').evaluate(root=>{root.dataset.layout='mobile';});
 await expect(page.locator('#viewer .topbar')).toBeHidden();
 await expect(page.locator('#actionStatus')).toBeVisible();
 await expect(page.locator('#notificationActionBtn')).toBeEnabled();
 await expect(page.locator('#viewerStatus')).toHaveAttribute('data-ready','false');
 await expect(page.locator('#viewer')).toHaveAttribute('data-initial-loading','false');
});


test('Viewer A/B frame benchmark',async({browser,baseURL},testInfo)=>{
  // Deliberately opt-in; this focused measurement launches the historical
  // Viewer next to the current pinned-data browser server on the same host.
  test.setTimeout(40*60*1000);
  const {runFrameBenchmark}=await import('./frame-benchmark.mjs');
  await runFrameBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate});
});


test('Three globe stages actual immutable buffer uploads away from the visible framebuffer',async({page})=>{
  await page.addInitScript(()=>{
    const proto=WebGL2RenderingContext.prototype,targets=new WeakMap();
    window.__globePreflightUploads={offscreen:0,visible:0};
    const bind=proto.bindFramebuffer,buffer=proto.bufferData;
    proto.bindFramebuffer=function(target,framebuffer){
      if(target===this.FRAMEBUFFER||target===this.DRAW_FRAMEBUFFER)targets.set(this,framebuffer);
      return bind.call(this,target,framebuffer);
    };
    proto.bufferData=function(target,source,...rest){
      if(this.canvas?.closest?.('#map')&&(target===this.ARRAY_BUFFER||target===this.ELEMENT_ARRAY_BUFFER)&&
        (typeof source==='number'?source:source?.byteLength??0)>=4096){
        window.__globePreflightUploads[targets.get(this)?'offscreen':'visible']++;
      }
      return buffer.call(this,target,source,...rest);
    };
  });
  await open(page);
  await goToCoordinate(page,[10,45],6);
  const stats=await page.evaluate(()=>({uploads:window.__globePreflightUploads,
    gpu:window.__PANDOLAB_VIEWER__.rendererStats().gpuFrame?.preupload}));
  expect(stats.uploads.offscreen).toBeGreaterThan(0);
  expect(stats.gpu.geometryUploads).toBeGreaterThan(0);
});


test('Three globe preserves cached geographic labels during small covered drags',async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await open(page);
  await goToCoordinate(page,[10,45],4);
  const sample=()=>page.evaluate(()=>{
    const stats=window.__PANDOLAB_VIEWER__.rendererStats();
    return {labels:stats.countryLabelCount+stats.placeLabelCount,moving:stats.moving,
      lod:stats.geometryLod.displayed,requested:stats.geometryLod.requested,
      motionLayouts:stats.labelAtlas?.motionLayouts??0,errors:stats.optionalErrors};
  });
  await expect.poll(async()=>(await sample()).labels,{timeout:60_000}).toBeGreaterThan(0);
  const before=await sample(),box=await page.locator('#map canvas').boundingBox();
  const x=box.x+box.width*.5,y=box.y+box.height*.5;
  await page.mouse.move(x,y);await page.mouse.down();
  try{
    for(const dx of [8,16,24,16,8]){
      const afterFrame=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().frameId);
      await page.mouse.move(x+dx,y);
      await ready(page,'cached geographic label drag',{afterFrame});
      const current=await sample();
      expect(current.moving).toBe(true);expect(current.labels).toBeGreaterThan(0);
      expect(current.lod).toBe(current.requested);expect(current.errors).toEqual([]);
    }
  }finally{await page.mouse.up();}
  await ready(page,'settled labels',{settled:true});
  expect((await sample()).motionLayouts).toBeGreaterThan(before.motionLayouts);
});
