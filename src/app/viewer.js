import {hasRoleSnapshot} from '../rendering/analytic-role-snapshot.js';
import { openPublishedMap } from '../data/external-runtime-data.js';
import { presentViewerLoadStatus } from './viewer-load-status.js';
import { createStoredAssetLoader,createStartupAssetPool } from '../data/stored-asset-loader.js';
import { resolveGlobeCatalogPacks } from '../rendering/globe-catalog-packs.js';
import { createRenderLoadGate, useViewerRecoveryBudget, viewerMemoryProfile } from '../rendering/render-cache-budget.js';
import { loadVerifiedCore } from '../runtime/core-wasm-loader.js';
import { isRecoverableLoadError, waitForStartupPhase } from '../runtime/reliability-core.js';

import { installRuntimePerformanceMetrics } from '../runtime/runtime-performance-metrics.js';
installRuntimePerformanceMetrics();
const mark=phase=>globalThis.__PANDOLAB_STARTUP_TRACE__?.mark(phase);mark('APP · 시작 모듈');

// Preflight owns no map/document. Only after a verified engine exists may the
// application graph evaluate temporal.js and hand startup to its lifecycle.
const status = document.getElementById('viewerStatus');
const controller = new AbortController();
// A tab killed during startup cannot run pagehide. Record only that short
// interval, never a permanent device preference or a cross-tab crash flag.
const startupKey='pandolab:opening:'+location.pathname+':'+(new URL(location.href).searchParams.get('project')??'');
const started=Date.now();
let interrupted=document.wasDiscarded===true;
try {
  const previous=Number(window.sessionStorage.getItem(startupKey));
  interrupted ||= previous>0&&started>=previous&&started-previous<10*60*1000;
  window.sessionStorage.setItem(startupKey,String(started));
} catch { /* Storage is optional in private and embedded browsing. */ }
if(interrupted)useViewerRecoveryBudget();
const memory=viewerMemoryProfile();
function finishStartup() {
  window.removeEventListener('pandolab:project-changed',finishStartup);
  window.removeEventListener('pagehide',finishStartup);
  try {
    if(window.sessionStorage.getItem(startupKey)===String(started))window.sessionStorage.removeItem(startupKey);
  } catch { /* No storage access. */ }
}
// Composition may resolve before a manual retry succeeds. Only publication
// of the first accepted frame completes startup.
window.addEventListener('pandolab:project-changed',finishStartup);
window.addEventListener('pagehide',finishStartup);
if(interrupted)mark('RECOVERY · 메모리 절약 모드');
let pending = null, retryPending = false, handedOff = false, coreReady = false, wakeRevision = 0;
const available = () => document.visibilityState !== 'hidden' && navigator.onLine !== false;
const wake = () => {
  if (controller.signal.aborted || handedOff || !available()) return;
  wakeRevision++;
  if (retryPending && !pending) start();
};
const pagehide = event => {
  if (!event.persisted) { controller.abort(); detach(); }
};
function detach() {
  for (const type of ['focus', 'online', 'pageshow']) window.removeEventListener(type, wake);
  document.removeEventListener('visibilitychange', wake);
  window.removeEventListener('pagehide', pagehide);
}
// Only the default project's bounded, immutable startup directory may race
// WASM. The renderer joins the same verified flights or reads their cache.
async function warmCatalog(meta, signal) {
  const id = new URL(location.href).searchParams.get('project'), globe = meta.globePreview;
  if (!globe?.startupCatalogPacks?.length || (id && id !== meta.mapProject.projectId)) return;
  const packs = resolveGlobeCatalogPacks(globe.startupCatalogPacks, globe.territorialCatalog, globe.physical.catalog);
  const loader = createStoredAssetLoader({dataRevision:meta.dataRevision,cachePolicy:'immutable',
    resolveUrl:row => new URL(row.url,document.baseURI).href});
  // On a warm visit leave reads and integrity verification to the renderer.
  if (!packs.length || await loader.hasStoredAsset(packs[0].spec)) return;
  const queue = packs.values();
  await Promise.all(Array.from({length:Math.min(4,memory.parallel)}, async () => {
    for (const {spec} of queue) {
      signal.throwIfAborted();
      await loader.loadStoredAsset(spec,'startup',spec.sha256,'지도 자료 묶음',bytes=>bytes,signal);
    }
  }));
}
function start() {
  if (pending || handedOff || controller.signal.aborted) return pending;
  let startupAssets=null;
  const prefetch=new AbortController();
  const stopPrefetch=()=>{
    prefetch.abort();
    startupAssets?.clear();
    window.removeEventListener('pandolab:project-changed',stopPrefetch);
    window.removeEventListener('pagehide',stopPrefetch);
  };
  window.addEventListener('pandolab:project-changed',stopPrefetch);
  window.addEventListener('pagehide',stopPrefetch);
  retryPending = false;
  status.dataset.ready = 'false';
  presentViewerLoadStatus(status, interrupted?'이전 지도 로딩이 중단되어 메모리 사용을 줄여 다시 여는 중…':'지도 불러오는 중…', {loading:true});
  const attemptWakeRevision = wakeRevision;
  let importing = false;
  pending = Promise.resolve().then(async () => {
    mark('META · 배포 정보와 엔진 확인');
    const opening = openPublishedMap(globalThis.PANDOLAB_BUILD_META,{signal:controller.signal,allowFallback:true});
    const [meta, core] = await Promise.all([
      opening.then(map => {
        if(prefetch.signal.aborted)return map;
        globalThis.PANDOLAB_BUILD_META=map;
        const id=new URL(location.href).searchParams.get('project'),a=map.globeAnalytic;
        if(memory.tier==='low')return map;
        if(a&&(!id||id===map.mapProject.projectId)){
          const loader=createStoredAssetLoader({dataRevision:map.dataRevision,cachePolicy:'immutable',deferCacheWrite:true,
            resolveUrl:row=>new URL(row.url,document.baseURI).href});
          const required=[...(a.coreRead?.parts??[]),a.renderCatalog,a.manifest,a.physical?.manifest,a.countryLabels];
          const {signal}=prefetch, maxDecodedBytes=memory.temporaryBytes;
          const transfers=createRenderLoadGate({concurrency:memory.parallel,byteBudget:maxDecodedBytes});
          const decodes=createRenderLoadGate({concurrency:memory.decodeSlots,byteBudget:maxDecodedBytes});
          const limited=(load,size)=>(spec,...args)=>transfers.run({signal,bytes:spec[size]},()=>load(spec,...args));
          startupAssets=createStartupAssetPool({
            loadAsset:limited(loader.loadAsset,'decodedBytes'),
            loadStoredAsset:limited(loader.loadStoredAsset,'compressedBytes'),
            decodeStoredAsset:(stored,spec,...args)=>decodes.run({signal,bytes:spec.decodedBytes},
              ()=>loader.decodeStoredAsset(stored,spec,...args)),
          },{signal,maxDecodedBytes});
          const desktop=memory.tier==='desktop';
          const prefetchCoordinates=desktop&&a.faceSource==='signed-face-index';
          const index=prefetchCoordinates?startupAssets.warm([a.manifest]):null;
          startupAssets.warm(required,{storedFallback:required,preferStored:!desktop})
            .catch(error=>console.debug('Startup prefetch deferred',error));
          // On a cold start transfer signed pages alongside
          // document admission. The renderer consumes the verified buffers.
          if(prefetchCoordinates){
            Promise.all([index,hasRoleSnapshot()]).then(([[bytes],cached])=>{
              if(!bytes||cached||signal.aborted)return;
              const packs=new Map();
              const {pools,bands}=JSON.parse(new TextDecoder().decode(bytes));
              for(const {pack} of [...pools.vertex,...pools.run]){
                if(!pack)continue;
                const {sha256,bytes:size}=pack;
                packs.set(sha256,{url:a.chunkBase+sha256+'.bin',sha256,encoding:'identity',compressedBytes:size,decodedBytes:size});
              }
              const pages=new Map();
              for(const row of bands.flatMap(b=>b.chunks)){
                if(!row.pack)pages.set(row.sha256,{...row,url:a.chunkBase+row.sha256+'.gz',
                  encoding:'gzip',decodedSha256:row.contentSha256});
              }
              // Large transfers should not wait behind hundreds of small
              // coordinate decodes. Retain only the verified compressed bytes.
              const arcs=[...pages.values()].sort((a,b)=>b.compressedBytes-a.compressedBytes);
              return startupAssets.warm([...packs.values(),...arcs],{preferStored:true});
            }).catch(error=>console.debug('Coordinate prefetch deferred',error));
          }
        }else if (!coreReady) warmCatalog(map,prefetch.signal).catch(error => {
          if (!prefetch.signal.aborted) console.debug('Startup catalog prefetch deferred to renderer',error);
        });
        return map;
      }),
      coreReady ? null : loadVerifiedCore({ baseUrl: new URL('../wasm/', import.meta.url), signal: controller.signal, onProgress:mark }),
    ]);
    controller.signal.throwIfAborted();
    globalThis.PANDOLAB_BUILD_META = meta;
    if (!coreReady) {
      globalThis.PandoLabSphericalCore = core;
      coreReady = true;
    }
    mark('COMPOSE · 지도 프로그램 불러오기');
    importing = true;
    const { composeViewer } = await waitForStartupPhase(()=>import("./viewer-composition.js"),{
      signal:controller.signal,code:'PL-VIEWER-COMPOSE-TIMEOUT',message:'지도 프로그램 응답 시간 초과'});
    controller.signal.throwIfAborted();
    importing = false;
    handedOff = true;
    detach();
    await composeViewer({ meta,startupAssets });
  }).catch (error => {
    stopPrefetch();
    if (controller.signal.aborted) return;
    console.error('[PL-VIEWER-START]', error);globalThis.__PANDOLAB_STARTUP_TRACE__?.error(error);
    const importTransportError = importing && error?.name === 'TypeError'
      && /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(error.message);
    retryPending = !handedOff && (isRecoverableLoadError(error) || importTransportError);
    // start contains its own error boundary and never replays composed UI.
    const message=retryPending?'연결을 확인하고 다시 시도하세요. 연결이 복구되면 자동으로 다시 불러옵니다.':
      '지도를 열지 못했습니다. 메모리 사용을 줄여 다시 시도하세요.';
    presentViewerLoadStatus(status, message, {error:true, cause:error, retry:retryPending?start:()=>{
      // Never compose twice in the same document. Leave the marker for
      // this explicit retry only, without an automatic reload loop.
      window.removeEventListener('pagehide',finishStartup);
      window.location.reload();
    }});
    if (!retryPending) detach();
  }).finally(() => {
    pending = null;
    if (retryPending && available() && wakeRevision > attemptWakeRevision) start();
  });
  return pending;
}
for (const type of ['focus', 'online', 'pageshow']) window.addEventListener(type, wake);
document.addEventListener('visibilitychange', wake);
window.addEventListener('pagehide', pagehide);
start();
