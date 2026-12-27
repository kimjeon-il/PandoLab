import {hasRoleSnapshot} from '../rendering/analytic-role-snapshot.js';
import { openPublishedMap } from '../data/external-runtime-data.js';
import { presentViewerLoadStatus } from './viewer-load-status.js';
import { createStoredAssetLoader,createStartupAssetPool } from '../data/stored-asset-loader.js';
import { resolveGlobeCatalogPacks } from '../rendering/globe-catalog-packs.js';
import { loadVerifiedCore } from '../runtime/core-wasm-loader.js';
import { isRecoverableLoadError, waitForStartupPhase } from '../runtime/reliability-core.js';

import { installRuntimePerformanceMetrics } from '../runtime/runtime-performance-metrics.js';
installRuntimePerformanceMetrics();
const mark=phase=>globalThis.__PANDOLAB_STARTUP_TRACE__?.mark(phase);mark('APP · 시작 모듈');

// Preflight owns no map/document. Only after a verified engine exists may the
// application graph evaluate temporal.js and hand startup to its lifecycle.
const status = document.getElementById('viewerStatus');
const controller = new AbortController();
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
  await Promise.all(Array.from({length:4}, async () => {
    for (const {spec} of queue) {
      signal.throwIfAborted();
      await loader.loadStoredAsset(spec,'startup',spec.sha256,'지도 자료 묶음',bytes=>bytes,signal);
    }
  }));
}
function start() {
  if (pending || handedOff || controller.signal.aborted) return pending;
  let startupAssets=null;
  retryPending = false;
  status.dataset.ready = 'false';
  presentViewerLoadStatus(status, '지도 불러오는 중…', {loading:true});
  const attemptWakeRevision = wakeRevision;
  let importing = false;
  pending = Promise.resolve().then(async () => {
    mark('META · 배포 정보와 엔진 확인');
    const opening = openPublishedMap(globalThis.PANDOLAB_BUILD_META,{signal:controller.signal,allowFallback:true});
    const [meta, core] = await Promise.all([
      opening.then(map => {
        globalThis.PANDOLAB_BUILD_META=map;
        const id=new URL(location.href).searchParams.get('project'),a=map.globeAnalytic;
        if(a&&(!id||id===map.mapProject.projectId)){
          const loader=createStoredAssetLoader({dataRevision:map.dataRevision,cachePolicy:'immutable',deferCacheWrite:true,
            resolveUrl:row=>new URL(row.url,document.baseURI).href});
          const required=[...(a.coreRead?.parts??[]),a.renderCatalog,a.manifest,a.physical?.manifest,a.countryLabels];
          const maxDecodedBytes=(navigator.deviceMemory>=8?96:navigator.deviceMemory>=4?56:24)*1024**2;
          startupAssets=createStartupAssetPool(loader,{signal:controller.signal,maxDecodedBytes});
          const index=startupAssets.warm([a.manifest]);
          void startupAssets.warm(required,{storedFallback:required});
          // On a cold start transfer signed pages alongside
          // document admission. The renderer consumes the verified buffers.
          if(navigator.deviceMemory>=4&&a.faceSource==='signed-face-index'){
            Promise.all([index,hasRoleSnapshot()]).then(([[bytes],cached])=>{
              if(!bytes||cached||controller.signal.aborted)return;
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
        }else if (!coreReady) warmCatalog(map,controller.signal).catch(error => {
          if (!controller.signal.aborted) console.debug('Startup catalog prefetch deferred to renderer',error);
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
    startupAssets?.clear();
    if (controller.signal.aborted) return;
    console.error('[PL-VIEWER-START]', error);globalThis.__PANDOLAB_STARTUP_TRACE__?.error(error);
    const importTransportError = importing && error?.name === 'TypeError'
      && /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(error.message);
    retryPending = !handedOff && (isRecoverableLoadError(error) || importTransportError);
    // start contains its own error boundary and never replays composed UI.
    presentViewerLoadStatus(status, retryPending ? '연결이 복구되면 지도를 다시 불러옵니다. ' : '지도를 열지 못했습니다. 새로고침해 다시 시도하세요.',
      {error: true, retry: retryPending ? start : null,cause:error});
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
