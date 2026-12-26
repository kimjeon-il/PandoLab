import {validatePackedStrokeIndex,preparePackedStrokePlan} from './analytic-packed-stroke-roles.js';
import {mergeVectorWorldPacks,mergeVectorWorldChunks,packSparseVectorWorldChunk,assembleAdaptiveVectorPacks} from './analytic-vector-world.js';
import {createHistoricUniformPhysicalCache,historicPhysicalDemand,validateHistoricPhysicalDemand} from './analytic-historic-uniform-physical.js';
import {readAnalyticRenderCatalog} from './analytic-render-catalog.js';
import {createVectorWorldLoader,createVectorBundleLoader,validateVectorWorldIndex,createHistoricRoleProgramLoader,createHistoricRoleOwnerResolver,planHistoricVectorRoots,planHistoricVectorNavigationRoots,historicRoleWindows,historicRoleCoarseFits} from './analytic-vector-world-loader.js';
import {decodeDetailIndex,planMixedDetailTiles,mergeMixedDetailPalette,packMixedDetailTiles} from './analytic-detail-atlas.js';
import {createAnalyticDetailPackCache,createAnalyticDetailPlanCache} from './analytic-detail-pack-cache.js';
import {sameStructuredValue} from '../runtime/structured-value.js';
import {renderCacheBudget} from './render-cache-budget.js';
import {touchLruEntry,setLruEntry,trimLruCount} from '../runtime/lru-cache.js';
import {decodeAnalyticDisplayAtlas,displayAtlasFrames,DISPLAY_ATLAS_MAX_ZOOM,atlasSupportsDay,displayAtlasDateRange} from './analytic-display-atlas.js';
// Authentic Viewer source adapter. Raw owner IDs stay in the archive worker;
// Core's normalized regime identity is mapped reversibly at this sole port.
import {createStoredAssetLoader} from '../data/stored-asset-loader.js';
import {mapProjectCatalogSpec} from '../data/map-project-runtime.js';
import {validateBuiltinReadIndex,projectTerritorialIndex} from '../data/builtin-country-files.js';
import {builtinIdentityRegistry,builtinNormalizedRead} from '../data/builtin-country-identity.js';
import {resolveBuiltinWorldGeometry} from '../data/builtin-world-catalog.js';
import {featureGeometryReference} from '../geometry/geometry-version-store.js';
import {normalizeObjectRef} from '../document/object-ref-identity.js';
import {projectResourceIndex} from '../document/project-resource-index.js';
import {createWorkerRpcClient} from '../runtime/worker-rpc.js';
import {createAnalyticPhysicalWorkerClient} from './analytic-physical-worker-client.js';
import {createAnalyticWorkerSessionFactory} from './analytic-worker-client.js';
import {createAnalyticSourceStrokeProvider} from './analytic-source-strokes.js';
const fail=m=>{throw Error('Analytic Viewer source: '+m)};
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const key=(id,r)=>JSON.stringify([id,r?.id,r?.version]);
const dayOK=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d);
const rgba=color=>{if(typeof color!=='string'||!/^#[0-9a-f]{6}$/i.test(color))fail('unadmitted water color');return[parseInt(color.slice(1,3),16),parseInt(color.slice(3,5),16),parseInt(color.slice(5,7),16),255]};
// Each resident geographic plan already contains immutable raw owner chains.
// Normalize only once for the same admitted dated Core state.
export function createVectorOwnerHistoryCache(normalize){
 const worlds=new WeakMap();
 return (world,active)=>{let dates=worlds.get(world);if(!dates){dates=new WeakMap();worlds.set(world,dates);}let result=dates.get(active);if(!result){result=new Map(world.histories.map(([face,ids])=>[face,normalize(ids,active)]));dates.set(active,result);}return result;};
}
// Keep the two independent source workers busy without retaining an
// unbounded queue of decoded root objects. At most one pair is prepared
// ahead of ordered admission, and each worker has one request in flight.
export async function runHistoricalVectorBatches({count,prepare,readTerritory,readPhysical,consume,check,lookahead=true}){
 let stopped=false;
 function start(index,previous){
  check();const batch=prepare(index);
  const lane=(read,prior)=>{
   const job=Promise.resolve(prior).then(()=>{if(stopped)throw new DOMException('Historical vector stopped','AbortError');check();return read(batch);});
   // A lookahead failure may arrive before the current pair completes.
   // It is still awaited in order, without an unhandled rejection.
   job.catch(()=>{});return job;
  };
  return {batch,territory:lane(readTerritory,previous?.territory),physical:lane(readPhysical,previous?.physical)};
 }
 try{
  let current=count?start(0):null;
  for(let index=0;index<count;index++){
   const next=lookahead&&index+1<count?start(index+1,current):null;
   const [territory,physical]=await Promise.all([current.territory,current.physical]);
   check();await consume(current.batch,territory,physical);
   current=next??(index+1<count?start(index+1):null);
  }
 }finally{stopped=true;}
}
export async function prepareHistoricPrecompiledFrame({c,poseKey,signal,physicalSession,loader,ownerResolver,normalize,check,onProgress}){
 const display=loader.displayPlan?.(c.day,c)??{addresses:planHistoricVectorNavigationRoots(c,-4),coarse:false,global:false},addresses=display.addresses,id=a=>a.depth+':'+a.x+':'+a.y,covered=display.global?null:new Set(addresses.map(id));
 const physicalNames=physicalSession.paletteReader.frame(c.day).palette;
 const program=await loader.prepare(c.day,addresses,{physicalNames,signal,coarse:display.coarse,context:c});
 signal?.throwIfAborted();check();
 const histories=new Map([...ownerResolver.resolve(program,c.day)].map(([face,ids])=>[face,normalize(ids)]));
 const world={...program,day:c.day,range:{from:c.day,to:c.day},sourceDigest:c.sourceDigest,covers:context=>context.camera.view.zoom<5&&(!display.coarse||historicRoleCoarseFits(context))&&(display.global||planHistoricVectorRoots(context,-4).every(a=>covered.has(id(a)))),coversGeometry:context=>(!display.coarseOnly||context.camera.view.zoom<5&&historicRoleCoarseFits(context))&&(display.global||planHistoricVectorRoots(context,-4).every(a=>covered.has(id(a))))};
 const pick=async(coordinate,{signal}={})=>(await physicalSession.rpc.request('globe.physical-pick',{coordinate},{signal})).result;
 onProgress?.(addresses.length,addresses.length);
 return {gpuAtlas:{atlas:world,histories,vector:true},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:physicalSession.key,pick}};
}
export function createAnalyticViewerSource({meta,state,startupAssets=null,projectDomain,documentModel,runtimeAssetUrl,dataAssetUrl=runtimeAssetUrl,physicalResources,physicalServices,hydroModel,objectRefVisible,readGeneration=()=>projectDomain.getGeneration(),makeRpc,loadJson}){
 const spec=meta.globeAnalytic;if(spec?.schemaVersion!==1||!hex(spec.sourceDigest)||!hex(spec.manifestSha256)||spec.manifest?.sha256!==spec.manifestSha256||spec.nativeManifest?.sha256!==spec.sourceDigest||!spec.physical||spec.physical.manifestSha256!==spec.physical.manifest?.sha256)fail('missing hash-pinned source manifests');
 const receipt=mapProjectCatalogSpec(meta,'territorial');if(receipt.sha256!==spec.territorialCatalogSha256)fail('territorial catalog pin mismatch');
 if(mapProjectCatalogSpec(meta,'physicalLand').sha256!==spec.physicalCatalogSha256||mapProjectCatalogSpec(meta,'lakes').sha256!==spec.hydroCatalogSha256)fail('physical source catalog pin mismatch');
 const cs=spec.certifiedRaster??null;if(cs&&(!hex(cs.manifestSha256)||cs.manifest?.sha256!==cs.manifestSha256||cs.manifest.url!=='assets/data/analytic-certified-raster/manifest-'+cs.manifestSha256+'.json'||cs.manifest.encoding!=='identity'||!Number.isSafeInteger(cs.manifest.decodedBytes)||cs.manifest.decodedBytes<1||cs.manifest.decodedBytes>64*1024*1024||cs.manifest.compressedBytes!==cs.manifest.decodedBytes||cs.sourceDigest!==spec.sourceDigest||cs.catalogSha256!==spec.territorialCatalogSha256||cs.sourceArchiveSha256!==spec.manifestSha256||cs.chunkBase!=='assets/data/analytic-certified-raster/chunks/'||!cs.rendererContract||cs.rendererContract.rootDepth!==cs.rootDepth||cs.rendererContract.N!==cs.N))fail('stale certified raster metadata');
 const cacheBudget=renderCacheBudget();let pendingPersistenceBytes=0;
 const reserveDeferredWrite=bytes=>{const size=bytes*2;if(pendingPersistenceBytes+size>cacheBudget.persistenceBytes)return null;pendingPersistenceBytes+=size;let released=false;return()=>{if(!released){released=true;pendingPersistenceBytes-=size;}};};
 const store=createStoredAssetLoader({dataRevision:meta.dataRevision,cachePolicy:'immutable',deferCacheWrite:true,reserveDeferredWrite,resolveUrl:s=>dataAssetUrl(s.url).href});
 const json=loadJson??(async(s,signal)=>{if(!hex(s?.sha256)||![s.compressedBytes,s.decodedBytes].every(n=>Number.isSafeInteger(n)&&n>0))fail('invalid immutable asset receipt');
  const warmed=await startupAssets?.take(s);
  signal?.throwIfAborted();
  if(warmed)return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(warmed));
  return (await store.loadAsset(s,'background',s.sha256,'지도 원본 자료',buffer=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer)),signal)).value;});
 const rpc=makeRpc??(()=>createWorkerRpcClient({createWorker:()=>new Worker(runtimeAssetUrl('workers/globe-analytic-viewport-worker.js'),{type:'module'}),getProjectRevision:readGeneration,defaultTimeoutMs:120000}));
 const refs=[],labelsBySlot=[],hydroSlots=new Map(),slotById=new Map(),rawToRuntime=new Map(),runtimeToRaw=new Map();
 // The verified source catalogs are fixed for this adapter's lifetime. Core
 // date preparation and its later admission must not independently resolve
 // the same complete timeline through WASM. Retain only a bounded month LRU.
 const expectedByMonth=new Map();
 let loaded=null,rawIndex,viewIndex,viewRead,archive,physical,labels,certifiedBytes,newest=null,disposed=false;
 const atlasSpec=spec.displayAtlas,vectorSpec=spec.vectorWorld;let atlasPromise=null,vectorIndexPromise=null;
 if(vectorSpec&&(!hex(vectorSpec.index?.sha256)||vectorSpec.sourceDigest!==spec.sourceDigest||vectorSpec.archiveSha256!==spec.manifestSha256||vectorSpec.physicalSha256!==spec.physical.manifestSha256||!atlasSupportsDay(vectorSpec,vectorSpec.day)||vectorSpec.index.encoding!=='gzip'||vectorSpec.index.url!=='assets/data/analytic-source/vector-index-'+vectorSpec.index.sha256+'.json.gz'))fail('invalid vector world receipt');
 const vectorBundles=createVectorBundleLoader({cacheBytes:Math.min(16*1024*1024,Math.floor(cacheBudget.totalRenderBytes*.12)),concurrent:Math.max(6,cacheBudget.concurrentLoads),load:async a=>(await store.loadAsset(a,'background',a.sha256,'지도 벡터 묶음',v=>v)).value});
 const decodeVector=async(a,b)=>{
  if(a.bundle?.memberEncoding==='decoded'){await store.validateStoredAsset(b,{sha256:a.decodedSha256,compressedBytes:a.decodedBytes},'지도 벡터 자료');return new Uint8Array(b);}
  return (await store.decodeStoredAsset(b,a,'background',a.sha256,'지도 벡터 자료',v=>new Uint8Array(v))).value;
 };
 const vectorPacks=createAnalyticDetailPackCache({decodedBudget:0,storedBudget:Math.min(24*1024*1024,Math.floor(cacheBudget.totalRenderBytes*.1)),load:async a=>{
  if(!a.bundle)return store.loadAsset(a,'background',a.sha256,'지도 벡터 자료',v=>new Uint8Array(v));
  const packed=await vectorBundles.read(a);
  return {value:await decodeVector(a,packed),storedBuffer:packed,cacheStored:false};
 },decode:decodeVector});
 const vectorLoader=createVectorWorldLoader({load:a=>vectorPacks.get(a),prepareBundles:vectorBundles.prepare,cacheBytes:Math.floor(cacheBudget.totalRenderBytes*.22),planBytes:Math.floor(cacheBudget.totalRenderBytes*.34),globalPlanBudget:Math.floor(cacheBudget.totalRenderBytes*.25),concurrent:cacheBudget.concurrentLoads});
 function prepareVectorIndex(){if(!vectorSpec)return Promise.resolve(null);if(!vectorIndexPromise){const job=json(vectorSpec.index).then(v=>validateVectorWorldIndex(v,vectorSpec));vectorIndexPromise=job;job.catch(()=>{if(vectorIndexPromise===job)vectorIndexPromise=null;});}return vectorIndexPromise;}
 const historicRoleSpec=spec.historicRolePrograms??null;let historicRolePromise=null,historicRoleLoader=null,roleWindows=null,rolePrefetch=null,rolePrefetchKey=null,packedStartupIndexWarmed=false,firstDated=true;
 if(historicRoleSpec){
  const r=historicRoleSpec.range,receipt=(a,prefix)=>hex(a?.sha256)&&hex(a.decodedSha256)&&a.encoding==='gzip'&&a.url==='assets/data/analytic-source/'+prefix+a.sha256+'.json.gz'&&[a.compressedBytes,a.decodedBytes].every(v=>Number.isSafeInteger(v)&&v>0)&&a.decodedBytes<=64*1024*1024;
  if(historicRoleSpec.coarseOnly===true?(historicRoleSpec.coarseTolerance!==.025||!hex(historicRoleSpec.coarseDerivationSha256)):historicRoleSpec.coarseOnly!==undefined||historicRoleSpec.coarseDerivationSha256!==undefined)fail('invalid historical coarse-only receipt');
  if(!r||!dayOK(r.from)||!dayOK(r.to)||r.from>r.to||historicRoleSpec.sourceDigest!==spec.sourceDigest||historicRoleSpec.archiveSha256!==spec.manifestSha256||historicRoleSpec.physicalSha256!==spec.physical.manifestSha256||!receipt(historicRoleSpec.index,'historic-role-index-')||!receipt(historicRoleSpec.owners,'historic-role-owners-'))fail('invalid historical role cache receipt');
  if(historicRoleSpec.strokeIndex&&(!historicRoleSpec.coarseOnly||!receipt(historicRoleSpec.strokeIndex,'historic-stroke-index-')||historicRoleSpec.strokeIndex.decodedBytes>16*1024*1024))fail('invalid packed stroke preview receipt');
  roleWindows=historicRoleWindows({from:r.from,to:r.to,...(historicRoleSpec.windows?{windows:historicRoleSpec.windows}:{})});
 }
 function prepareHistoricRoleLoader(){
  if(!historicRolePromise){const job=Promise.all([json(historicRoleSpec.index),json(historicRoleSpec.owners)]).then(([index,owners])=>{
   const pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,physicalSha256:spec.physical.manifestSha256,from:historicRoleSpec.range.from,to:historicRoleSpec.range.to,...(historicRoleSpec.windows?{windows:historicRoleSpec.windows}:{}),...(historicRoleSpec.coarseOnly?{coarseOnly:true,coarseDerivationSha256:historicRoleSpec.coarseDerivationSha256}:{})};
   if(index.from!==pins.from||index.to!==pins.to||index.roots?.length!==4050||index.coarseTolerance!==historicRoleSpec.coarseTolerance)fail('incomplete historical role world');
   if(disposed)throw new DOMException('Source disposed','AbortError');
   const packedStrokeProvider=historicRoleSpec.strokeIndex&&globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW===true?async(frame,world,args)=>{
    // A bounded per-request index parse; no hidden persistent decoded
    // index/geometry allocation alongside the authoritative GPU world.
    const expected=Object.fromEntries(['sourceDigest','archiveSha256','physicalSha256','coarseDerivationSha256','from','to','windows'].filter(k=>index[k]!==undefined).map(k=>[k,index[k]]));
    try{return await preparePackedStrokePlan(validatePackedStrokeIndex(await json(historicRoleSpec.strokeIndex,args.signal),expected),frame,world,{...args,loadBundle:async(a,signal)=>(await store.loadAsset(a,'background',a.sha256,'지도 국경 자료',v=>v,signal)).value,decodeMember:(a,b)=>decodeVector(a,b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength))});}catch(error){if(args.signal?.aborted)throw error;return null;}
   }:null;
   historicRoleLoader=createHistoricRoleProgramLoader({index,pins,packedStrokeProvider,packedStrokeScratchBytes:packedStrokeProvider?3*historicRoleSpec.strokeIndex.decodedBytes+historicRoleSpec.strokeIndex.compressedBytes+12*1024*1024:0,load:a=>vectorPacks.get(a),withBundle:vectorBundles.withBundle,decodeBundleMember:decodeVector,prepareBundles:vectorBundles.prepare,cacheBytes:Math.floor(cacheBudget.totalRenderBytes*.16),storedBudget:Math.min(40*1024*1024,Math.floor(cacheBudget.totalRenderBytes*.125)),planBytes:Math.floor(cacheBudget.totalRenderBytes*.28),pagedBudget:globalThis.__PANDOLAB_DIRECT_PAGED_ROLES===true?Math.min(96*1024*1024,Math.floor(cacheBudget.totalRenderBytes*.32)):0,pagedPhysicalManifest:globalThis.__PANDOLAB_DIRECT_PAGED_ROLES===true?physical:null,concurrent:cacheBudget.concurrentLoads});
   return {loader:historicRoleLoader,ownerResolver:createHistoricRoleOwnerResolver(owners,pins)};
  });historicRolePromise=job;job.catch(()=>{if(historicRolePromise===job){historicRoleLoader?.clear();historicRoleLoader=null;historicRolePromise=null;}});}return historicRolePromise;
 }

 if(atlasSpec&&(!hex(atlasSpec.asset?.sha256)||atlasSpec.sourceDigest!==spec.sourceDigest||atlasSpec.archiveSha256!==spec.manifestSha256||atlasSpec.physicalSha256!==spec.physical.manifestSha256||!atlasSupportsDay(atlasSpec,atlasSpec.day)||atlasSpec.asset.url!=='assets/data/analytic-source/display-atlas-'+atlasSpec.asset.sha256+'.bin.gz'||atlasSpec.asset.encoding!=='gzip'||atlasSpec.asset.decodedBytes>24*1024*1024))fail('invalid display atlas receipt');
 function prepareWorldAtlas(){if(!atlasSpec)return Promise.resolve(null);if(!atlasPromise){globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('ATLAS · 세계지도 채색 받기');const job=store.loadAsset(atlasSpec.asset,'background',atlasSpec.asset.sha256,'세계지도 채색 타일',buffer=>decodeAnalyticDisplayAtlas(buffer,atlasSpec)).then(r=>r.value);atlasPromise=job;job.catch(()=>{if(atlasPromise===job)atlasPromise=null;});}return atlasPromise;}
 async function initialize(){if(disposed)throw new DOMException('Source disposed','AbortError');if(loaded)return loaded;
  loaded=(async()=>{const trace=globalThis.__PANDOLAB_STARTUP_TRACE__;
   const load=(name,asset)=>json(asset).then(value=>{trace?.mark(name+' · 자료 확인 완료');return value;});
   const catalog=spec.renderCatalog;
   if(catalog&&(!hex(catalog.sha256)||catalog.url!=='assets/data/analytic-source/render-catalog-'+catalog.sha256+'.json.gz'||catalog.encoding!=='gzip'||catalog.catalogSha256!==receipt.sha256))fail('invalid render catalog receipt');
   const valuesPromise=Promise.all([
    load('MAP-INDEX',catalog??receipt).then(value=>catalog?readAnalyticRenderCatalog(value,receipt.sha256):value),
    load('MAP-ARC',spec.manifest),load('MAP-PHYSICAL',spec.physical.manifest),load('MAP-LABELS',spec.countryLabels)]);if(vectorSpec)prepareVectorIndex().catch(()=>{});if(atlasSpec&&(!/^\d{4}-\d{2}$/.test(state.timelineCursor??'')||state.timelineCursor>=atlasSpec.range?.from?.slice(0,7)&&state.timelineCursor<=atlasSpec.range?.to?.slice(0,7)))prepareWorldAtlas().catch(()=>{});const values=await valuesPromise;
   [rawIndex,archive,physical,labels]=values;const rawRead=validateBuiltinReadIndex(rawIndex);if(cs)certifiedBytes=(await store.loadAsset(cs.manifest,'background',cs.manifestSha256,'인증 지도 자료',buffer=>new Uint8Array(buffer))).value;
   if(archive.sourceDigest!==spec.sourceDigest||physical.from!==spec.physical.from||physical.to!==spec.physical.to||labels.schemaVersion!==1||!Array.isArray(labels.labels))fail('source archive identity mismatch');
   if(atlasSpec?.range&&JSON.stringify(atlasSpec.range)!==JSON.stringify(displayAtlasDateRange(archive,physical,atlasSpec.day)))fail('display atlas date equivalence mismatch');
   if(vectorSpec?.range&&JSON.stringify(vectorSpec.range)!==JSON.stringify(displayAtlasDateRange(archive,physical,vectorSpec.day)))fail('vector world date equivalence mismatch');
   // Full raw index is the authority for the Worker hierarchy. The selected
   // projection is only for matching the admitted Core document/view.
   const registry=builtinIdentityRegistry(rawIndex),normalized=rawIndex.countryObjects?.runtimeIdentity==='normalized-v1';
   for(const entry of rawIndex.entities){const raw=entry.entityId,member=registry?.resolveObject(raw),id=normalized?(member?.regimeId??raw):raw;if(member&&member.legacyRuntimeId!==raw||rawToRuntime.has(raw)||runtimeToRaw.has(id))fail('ambiguous raw/runtime identity');rawToRuntime.set(raw,id);runtimeToRaw.set(id,raw);}
   viewIndex=projectTerritorialIndex(rawIndex,meta.mapProject.resources.territorial.selection);
   viewRead=builtinNormalizedRead(viewIndex,viewIndex===rawIndex?rawRead:validateBuiltinReadIndex(viewIndex));expectedByMonth.clear();
   for(const identity of viewRead.identities){const id=identity.id,ref=normalizeObjectRef({domain:'territorial',type:'entity',id});if(!ref||slotById.has(id))fail('invalid selected object');slotById.set(id,refs.length);refs.push(ref);labelsBySlot.push(null);}
   const allowed=new Set(viewRead.records.geometryBindings.map(r=>key(r.objectRef.id,r.geometryRef))),labelMap=new Map();
   for(const l of labels.labels){const k=key(l.id,l.geometry);if(!allowed.has(k)||labelMap.has(k)||!Array.isArray(l.coordinate)||l.coordinate.length!==2||!l.coordinate.every(Number.isFinite)||!Number.isFinite(l.area)||l.area<=0)fail('invalid label binding');labelMap.set(k,l);}
   labels=labelMap;
   trace?.mark('MAP-VALIDATE · 지도 자료 검증 완료');
   let slot=0;for(const palette of Object.values(physical.palette))for(const item of Object.values(palette))if(item.role!=='land'&&!hydroSlots.has(item.id))hydroSlots.set(item.id,slot++);
   return true;
  })();loaded.catch(()=>{loaded=null});return loaded;
 }
 const territoryClient=createAnalyticWorkerSessionFactory({createRpc:rpc,readAdmittedSource:async(c)=>{await initialize();return {manifest:archive,manifestSha256:spec.manifestSha256,sourceDigest:spec.sourceDigest,day:c.day,rootDepth:spec.rootDepth??-4,adaptiveRootDepth:true,options:{vectorFastUniform:true,maxEdges:48,maxFaces:16,maxDepth:6,maxBudgetDepth:8,maxOverflowDepth:10,exactOnlyFallback:true,maxExactEdges:512,maxExactFaces:128},readIndex:rawIndex,chunkBase:dataAssetUrl(spec.chunkBase).href,catalogSha256:spec.territorialCatalogSha256,...(cs?{certified:{...cs,manifestBytes:certifiedBytes,chunkBase:dataAssetUrl(cs.chunkBase).href}}:{})};}});
 const physicalClient=createAnalyticPhysicalWorkerClient({createRpc:rpc,readAdmittedSource:async(c)=>{await initialize();return {manifest:physical,manifestSha256:spec.physical.manifestSha256,sourceDigest:spec.sourceDigest,day:c.day,rootDepth:spec.rootDepth??-4,options:{vectorFastUniform:true,maxEdges:48,maxFaces:16,maxDepth:6,maxBudgetDepth:8,maxOverflowDepth:10,exactOnlyFallback:true,maxExactEdges:512,maxExactFaces:128},chunkBase:dataAssetUrl(spec.physical.chunkBase).href};}});
 const precompiledPhysicalDay=day=>!!roleWindows?.some(w=>w.from<=day&&day<=w.to);
 function expected(day){if(!dayOK(day))fail('invalid exact day');const month=day.slice(0,7),hit=touchLruEntry(expectedByMonth,month);if(hit)return hit;const rows=new Map(resolveBuiltinWorldGeometry(viewIndex,viewRead,month).map(({owner,asset})=>[owner,asset]));setLruEntry(expectedByMonth,month,rows);trimLruCount(expectedByMonth,Math.round(cacheBudget.historicalCpuBytes/(12*1024*1024)));return rows;}
 async function prepareDated(day,{isCurrent=()=>true,prefetchContext=null}={}){
  await initialize();expected(day);if(!isCurrent())return false;
  const view=prefetchContext?.camera.view;
  const requestKey=view&&JSON.stringify([day,readGeneration(),view.center,view.zoom,view.bearing,view.pitch,view.roll,
   prefetchContext.width,prefetchContext.height,prefetchContext.viewportWidth,prefetchContext.viewportHeight,prefetchContext.dpr]);
  if(rolePrefetch&&requestKey===rolePrefetchKey)return true;
  rolePrefetch?.abort();rolePrefetch=null;const startup=firstDated;firstDated=false;
  if(prefetchContext&&prefetchContext.camera.view.zoom<5&&precompiledPhysicalDay(day)&&historicRoleCoarseFits(prefetchContext)){
   // The first eligible preview already requires this same immutable index.
   // Use the existing bounded startup handoff; json() takes its decoded
   // bytes once. No new retained parsed object, storage or extra request.
   if(startup&&!packedStartupIndexWarmed&&historicRoleSpec.strokeIndex&&globalThis.__PANDOLAB_PACKED_STROKE_PREVIEW===true&&startupAssets){
    packedStartupIndexWarmed=true;void startupAssets.warm([historicRoleSpec.strokeIndex]);
   }
   const controller=new AbortController();rolePrefetch=controller;rolePrefetchKey=requestKey;
   // Warm only immutable bytes in parallel with Core's date preparation.
   // Errors remain nonfatal here; actual preparation verifies or retries.
   prepareHistoricRoleLoader().then(({loader})=>loader.prefetch(day,prefetchContext,{signal:controller.signal})).catch(()=>{}).finally(()=>{if(rolePrefetch===controller)rolePrefetch=null;});
  }
  return true;
 }
 async function preparePhysicalContext(day,{isCurrent=()=>true}={}){await initialize();if(!isCurrent())return false;await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation:readGeneration()},{lazy:precompiledPhysicalDay(day)});return isCurrent();}
 function checkDocument(){const snapshot=documentModel.snapshot();const identity=snapshot.mapProjectIdentity;
  if(identity?.projectId!==meta.mapProject.projectId||identity?.manifestSha256!==meta.mapProjectManifest.sha256||identity?.dataRevision!==meta.dataRevision)fail('custom/project geometry lacks admitted analytic source');
  // Project-added/replaced lake geometry has no immutable analytic edition.
  if((state.hydroFeatures??[]).length)fail('custom hydro geometry lacks admitted analytic source');
 }
 async function admitCountry(rows,{day,generation,isCurrent=()=>true}={}){await initialize();checkDocument();const want=expected(day),features=new Map(),activeSlots=new Set(),activeSlotByKey=new Map();
  for(const row of rows){const id=String(row.id),asset=want.get(id),ref=featureGeometryReference(row),slot=slotById.get(id);if(!asset||slot===undefined||features.has(id)||!ref||ref.id!==asset.id||ref.version!==asset.version||ref.contentSha256!=null&&ref.contentSha256!==asset.contentSha256)fail('unregistered/changed Core geometry '+id);
    const priorRaw=row.properties?.metadata?.legacyRuntimeId;if(priorRaw&&runtimeToRaw.get(id)!==priorRaw)fail('Core owner alias mismatch '+id);
    features.set(id,row);activeSlots.add(slot);activeSlotByKey.set(refs[slot].key,slot);
  }
  if(features.size!==want.size||[...want.keys()].some(id=>!features.has(id)))fail('Core country membership differs from source date');
  await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation},{lazy:precompiledPhysicalDay(day)});
  if(disposed||!isCurrent()||generation!==readGeneration())return null;
  if(newest?.generation===generation&&newest.day===day&&newest.features.size===features.size&&
     [...features].every(([id,row])=>newest.features.has(id)&&sameStructuredValue(newest.features.get(id).properties,row.properties)))return newest;
  const children=new Map();for(const [id,row]of features){const parent=row.properties?.parentId;if(parent){if(!children.has(parent))children.set(parent,[]);children.get(parent).push(id);}}
  const descendantsOf=id=>{const out=[],seen=new Set([id]),queue=[id];while(queue.length)for(const child of children.get(queue.shift())??[]){if(seen.has(child))fail('cyclic admitted parent relation');seen.add(child);out.push(child);queue.push(child)}return out;};
  for(const slot of activeSlots){const id=refs[slot].id;labelsBySlot[slot]=labels.get(key(id,want.get(id)))??null;}
  newest={sourceDigest:spec.sourceDigest,day,generation,key:JSON.stringify([spec.sourceDigest,day,[...features].map(([id])=>key(id,want.get(id))).sort()]),features,activeSlots,activeSlotByKey,descendantsOf};
  return newest;
 }
 const vectorOwnerHistories=createVectorOwnerHistoryCache(rawChain);
 function rawChain(ids,active){return ids.flatMap(raw=>{const id=rawToRuntime.get(raw);if(!id)fail('unregistered native owner '+raw);if(!slotById.has(id))return []; // explicitly excluded project objects only
  if(!active.features.has(id))fail('native owner has no admitted dated Core binding '+id);return[id]});}
 async function openTerritory(c,o){const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted territorial date');
  const lazy=!!vectorSpec||atlasSupportsDay(atlasSpec,c.day);let pending=null,closed=false;
  const getWorker=async()=>{if(closed)throw new DOMException('Territory session closed','AbortError');if(!pending){pending=territoryClient(c,lazy?{}:o);pending.catch(()=>{pending=null});}const w=await pending;if(closed){w.dispose();throw new DOMException('Territory session closed','AbortError');}return w;};
  if(!lazy)await getWorker();
  return Object.freeze({day:c.day,sourceDigest:c.sourceDigest,dispose(){closed=true;pending?.then(w=>w.dispose()).catch(()=>{});},async prepare(args,opts){const worker=await getWorker();const f=await worker.prepare(args,opts);if(f.status!=='ready')return f;return {...f,histories:f.histories.map(([id,rows])=>[id,rows.map(r=>({...r,ids:rawChain(r.ids,active)}))])};},
   async vectorRoots(args,opts){const worker=await getWorker();const r=await worker.vectorRoots(args,opts);return {...r,histories:r.histories.map(([face,ids])=>[face,rawChain(ids,active)])};},
   async pick(args,opts){const worker=await getWorker();const hit=await worker.pick(args,opts);if(hit.kind==='hold')return hit;return {...hit,owners:hit.owners.map(([id,ids])=>[id,rawChain(ids,active)])};},
   async strokes(args,opts){const worker=await getWorker();const paint=new Map([...rawToRuntime].filter(([,id])=>!slotById.has(id)).map(([raw])=>[raw,false]));for(const [id,value]of args.paint){const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke owner '+id);paint.set(raw,value);}const selected=args.styles.selected.map(([id,role])=>{const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke role owner '+id);return[raw,role]});return worker.strokes({...args,paint:[...paint],styles:{...args.styles,selected}},opts);}});
 }
 const historicalChunks=new Map(),historicalPlans=new Map();let historicalBytes=0,historicPhysicalUniforms=null,historicPhysicalUniformDay=null,precompiledUniformSource=null;
 const physicalRoles=['land','water','lake'];let reusedPhysicalRoles=0,compiledPhysicalRoles=0;
 const historicalBudget=Math.floor(cacheBudget.totalRenderBytes*.24);
 async function prepareHistoricVectors(c,{poseKey,signal,territorySession,active,index,physicalSession,onProgress}){
  const depth=c.camera.view.zoom>=8?-1:c.camera.view.zoom>=5?-2:-4,rootKey=a=>a.depth+':'+a.x+':'+a.y;
  // This owner is pin-scoped. Only immutable compiled roots survive a project switch.
  // The pick session and publication checks still belong to the current generation.
  const match=[...historicalPlans].reverse().find(([,row])=>row.day===c.day&&row.depth===depth&&row.world.covers(c));
  const plan=match?null:planHistoricVectorNavigationRoots(c,depth),ids=plan?.map(rootKey),planKey=match?.[0]??JSON.stringify([c.day,depth,ids]);
  const prior=touchLruEntry(historicalPlans,planKey);
  const pick=async(coordinate,{signal}={})=>(await physicalSession.rpc.request('globe.physical-pick',{coordinate},{signal})).result;
  const result=(world,histories)=>({gpuAtlas:{atlas:world,histories,vector:true},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:physicalSession.key,pick}});
  if(prior)return result(prior.world,prior.histories);
  // The already accepted global coarse role table still owns its bytes.
  // Only when an exact depth−4 regional request really needs source roots,
  // recover its unchanged kind-0 physical roles. A weak reference prevents
  // pinning a second table and ordinary dates do no additional work.
  const precompiled=depth===-4&&precompiledUniformSource?.day===c.day?precompiledUniformSource.ref.deref():null;
  if(precompiled)try{
   if(historicPhysicalUniformDay!==c.day){historicPhysicalUniforms=createHistoricUniformPhysicalCache({manifest:physical,manifestSha256:spec.physical.manifestSha256,sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,modernDay:c.day});historicPhysicalUniformDay=c.day;}
   historicPhysicalUniforms.remember({...precompiled,archiveSha256:spec.manifestSha256,physicalSha256:spec.physical.manifestSha256});
  }catch{historicPhysicalUniforms?.clear();historicPhysicalUniforms=null;historicPhysicalUniformDay=null;}
  // The pinned physical manifest has already been admitted on this thread.
  // Use its default palette once; do not clone the same large map per worker batch.
  const physicalNames=physicalSession.paletteReader.frame(c.day).palette;
  const loaded=new Map(),missing=[],cacheKey=a=>JSON.stringify([c.day,rootKey(a)]),compactChunks=depth===-4?[]:null;
  for(const address of plan){const old=touchLruEntry(historicalChunks,cacheKey(address));if(old)loaded.set(rootKey(address),old);else missing.push(address);}
  // Keep each RPC batch bounded and grouped in latitude order, rather than
  // constructing every 4-degree region when the camera is already close.
  const demand=compactChunks?plan:missing;
  const checkHistorical=()=>{signal?.throwIfAborted();if(newest!==active)throw new DOMException('Historical vector superseded','AbortError');};
  await runHistoricalVectorBatches({count:Math.ceil(demand.length/8),check:checkHistorical,lookahead:!!compactChunks,
   prepare:i=>{const offset=i*8,group=demand.slice(offset,offset+8),addresses=compactChunks?group.filter(a=>!loaded.has(rootKey(a))):group;
    const reusable=addresses.map(a=>historicPhysicalUniforms?.materialize(c.day,a)??{}),rolesByAddress=reusable.map(roles=>physicalRoles.filter(r=>!Object.hasOwn(roles,r)));
    return {offset,group,addresses,reusable,rolesByAddress,physicalDemand:historicPhysicalDemand(addresses,rolesByAddress)};},
   readTerritory:({addresses})=>addresses.length?territorySession.vectorRoots({addresses},{signal}):null,
   readPhysical:({physicalDemand})=>physicalDemand.addresses.length?physicalSession.rpc.request('globe.physical-vector',{addresses:physicalDemand.addresses,rolesByAddress:physicalDemand.rolesByAddress,includePalette:false},{signal,timeoutMs:300000}).then(r=>r.result):null,
   consume:({offset,group,addresses,reusable,rolesByAddress,physicalDemand},territorial,physical)=>{
   if(addresses.length){
   checkHistorical();
   if(territorial.day!==c.day||territorial.sourceDigest!==c.sourceDigest||territorial.rows.length!==addresses.length)fail('historical vector source mismatch');
   const physicalRows=validateHistoricPhysicalDemand(physicalDemand,physical,{day:c.day,sourceDigest:c.sourceDigest,count:addresses.length}),histories=new Map(territorial.histories);
   for(let i=0;i<addresses.length;i++){
    const address=addresses[i];if(JSON.stringify(address)!==JSON.stringify(territorial.rows[i].address))fail('historic vector root mismatch');
    const loadedRoles=physicalRows[i];
    const roles={territory:territorial.rows[i].pack,...reusable[i],...loadedRoles},faces=new Set(roles.territory.samples.flatMap(v=>v.faces)),entry={address,roles};
    reusedPhysicalRoles+=Object.keys(reusable[i]).length;compiledPhysicalRoles+=rolesByAddress[i].length;
    const row={entry,histories:[...histories].filter(([f])=>faces.has(f)),bytes:JSON.stringify(roles).length*2};
    loaded.set(rootKey(address),row);
    while(historicalChunks.size&&historicalBytes+row.bytes>historicalBudget){const [old,v]=historicalChunks.entries().next().value;historicalBytes-=v.bytes;historicalChunks.delete(old);}
    if(row.bytes<=historicalBudget){setLruEntry(historicalChunks,cacheKey(address),row);historicalBytes+=row.bytes;}
   }
   }
   signal?.throwIfAborted();if(newest!==active)throw new DOMException('Historical vector superseded','AbortError');
   if(compactChunks){
    // Keep source order, including cached roots between missing roots.
    // The temporary raw batch can now be retired beyond the bounded LRU.
    const batch=group.map(a=>loaded.get(rootKey(a))),owners=new Map();
    for(const row of batch){if(!row)fail('missing historical vector root');for(const [f,ids]of row.histories){const prior=owners.get(f);if(prior&&JSON.stringify(prior)!==JSON.stringify(ids))fail('historic owner mismatch');owners.set(f,ids);}}
    compactChunks.push(packSparseVectorWorldChunk(batch.map(r=>r.entry),{physicalNames,histories:[...owners]}));
    for(const address of group)loaded.delete(rootKey(address));
   }
   onProgress?.(compactChunks?Math.min(offset+8,plan.length):loaded.size,plan.length);
  }});
  checkHistorical();
  const set=new Set(ids);let merged,histories;
  if(compactChunks){const {histories:ownerRows,...world}=mergeVectorWorldChunks(compactChunks);merged=world;histories=new Map(ownerRows);compactChunks.length=0;}
  else{
   const rows=plan.map(a=>loaded.get(rootKey(a)));histories=new Map();
   for(const row of rows)for(const [f,ids]of row.histories){const prior=histories.get(f);if(prior&&JSON.stringify(prior)!==JSON.stringify(ids))fail('historic owner mismatch');histories.set(f,ids);}
   merged=mergeVectorWorldPacks(assembleAdaptiveVectorPacks(rows.map(r=>r.entry),depth),{physicalNames});
  }
  signal?.throwIfAborted();if(newest!==active)throw new DOMException('Historical vector superseded','AbortError');
  const world={...merged,day:c.day,range:{from:c.day,to:c.day},sourceDigest:c.sourceDigest,
   covers:context=>planHistoricVectorRoots(context,depth).every(a=>set.has(rootKey(a)))};
  setLruEntry(historicalPlans,planKey,{world,histories,day:c.day,depth});trimLruCount(historicalPlans,cacheBudget.historicalCpuBytes<48*1024*1024?1:2);
  return result(world,histories);
 }
 async function prefetchNavigation(c,{signal,canAssemble=()=>false}={}){
  const active=newest;if(disposed||signal?.aborted||!active||active.day!==c.day||active.generation!==c.generation||c.sourceDigest!==spec.sourceDigest||!vectorSpec||!atlasSupportsDay(vectorSpec,c.day)||historicRoleCoarseFits(c))return false;
  const index=await prepareVectorIndex();if(disposed||newest!==active||signal?.aborted)return false;
  if(await vectorLoader.preflight(index,c,{signal,canContinue:()=>!disposed&&newest===active&&canAssemble()}))return true;
  signal?.throwIfAborted();if(disposed||newest!==active)return false;return vectorLoader.prefetch(index,c,{signal});
 }
 async function prepareAtlas(c,{poseKey,signal,preferGpu=false,session:territorySession,onProgress}){
  const modern=vectorSpec&&atlasSupportsDay(vectorSpec,c.day),roleDay=roleWindows?.some(w=>w.from<=c.day&&c.day<=w.to);
  // The modern whole-world path can share the same existing far-view LOD
  // programs as history; preserve the previous exact high-zoom source path.
  if(historicRoleSpec&&preferGpu&&c.camera.view.zoom<5&&roleDay&&(!historicRoleSpec.coarseOnly||historicRoleCoarseFits(c))&&(!modern||historicRoleSpec.coarseTolerance===.025&&historicRoleCoarseFits(c))){
   const active=newest,check=()=>{signal?.throwIfAborted();if(newest!==active||!active||active.day!==c.day||active.generation!==c.generation)throw new DOMException('Historical vector superseded','AbortError');};check();
   const [{loader,ownerResolver},physicalSession]=await Promise.all([prepareHistoricRoleLoader(),physicalClient.open(c,{signal,lazy:true})]);check();
   const result=await prepareHistoricPrecompiledFrame({c,poseKey,signal,physicalSession,loader,ownerResolver,normalize:ids=>rawChain(ids,active),check,onProgress});
   const world=result.gpuAtlas.atlas;
   // A weak handle only; no scan/reconstruction on an ordinary date
   // publication. The exact regional path above may later use it.
   if(world.certificate&&world.rootCount===4050&&typeof WeakRef==='function')precompiledUniformSource={day:c.day,ref:new WeakRef(world)};
   return result;
  }
  if(vectorSpec&&atlasSupportsDay(vectorSpec,c.day)&&preferGpu){
   const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted vector date');
   const [world,session]=await Promise.all([prepareVectorIndex().then(index=>vectorLoader.prepare(index,c,{signal})),physicalClient.open(c,{signal})]);signal?.throwIfAborted();
   if(newest!==active)throw new DOMException('Vector date superseded','AbortError');
   try{if(historicPhysicalUniformDay!==vectorSpec.day){historicPhysicalUniforms=createHistoricUniformPhysicalCache({manifest:physical,manifestSha256:spec.physical.manifestSha256,sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,modernDay:vectorSpec.day});historicPhysicalUniformDay=vectorSpec.day;}historicPhysicalUniforms.remember(world);}catch{historicPhysicalUniforms?.clear();historicPhysicalUniforms=null;historicPhysicalUniformDay=null;}
   const pick=async(coordinate,{signal}={})=>(await session.rpc.request('globe.physical-pick',{coordinate},{signal})).result;
   return {gpuAtlas:{atlas:world,histories:vectorOwnerHistories(world,active),vector:true},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:session.key,pick}};
  }
  if(vectorSpec&&preferGpu){
   const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation||!territorySession?.vectorRoots)fail('unadmitted historical vector date');
   const [index,physicalSession]=await Promise.all([prepareVectorIndex(),physicalClient.open(c,{signal})]);
   return prepareHistoricVectors(c,{poseKey,signal,territorySession,active,index,physicalSession,onProgress});
  }
  if(!atlasSupportsDay(atlasSpec,c.day)||!preferGpu&&c.camera.view.zoom>DISPLAY_ATLAS_MAX_ZOOM)return null;
  const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted atlas date');
  const atlas=await prepareWorldAtlas();globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('ATLAS-DRAW · 채색 표시');signal?.throwIfAborted();const session=await physicalClient.open(c,{signal});
  const pick=async(coordinate,{signal}={})=>(await session.rpc.request('globe.physical-pick',{coordinate},{signal})).result;
  if(preferGpu)return {gpuAtlas:{atlas,histories:new Map([...atlas.owners].map(([face,ids])=>[face,rawChain(ids,active)]))},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:session.key,pick}};
  return displayAtlasFrames(atlas,c,{poseKey,sessionKey:session.key,ownerChain:ids=>rawChain(ids,active),pick});
 }
 const compactDetails=cacheBudget.totalRenderBytes<200*1024*1024;
 const detailIndexes=new Map(),detailMerged=new Map(),detailPacks=createAnalyticDetailPackCache({decodedBudget:(compactDetails?12:24)*1024*1024,storedBudget:8*1024*1024,load:a=>store.loadAsset(a,'background',a.sha256,'지도 상세 타일',v=>new Uint8Array(v)),decode:async(a,b)=>(await store.decodeStoredAsset(b,a,'background',a.sha256,'지도 상세 타일',v=>new Uint8Array(v))).value}),detailPlans=createAnalyticDetailPlanCache((compactDetails?16:32)*1024*1024);
 async function prepareDetailAtlas(c,{signal,base}){const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation||!base?.atlas||base.vector)return null;const specs=(spec.detailAtlases??[]).filter(d=>atlasSupportsDay(d,c.day)&&d.sourceDigest===spec.sourceDigest&&d.archiveSha256===spec.manifestSha256&&d.physicalSha256===spec.physical.manifestSha256);if(!specs.length)return null;
  const level=async d=>{let job=detailIndexes.get(d.resolution);if(!job){job=store.loadAsset(d.index,'background',d.index.sha256,'지도 상세 색인',b=>decodeDetailIndex(b,d)).then(r=>r.value);detailIndexes.set(d.resolution,job);job.catch(()=>detailIndexes.delete(d.resolution));}return job;};
  const indices=await Promise.all(specs.map(level));signal?.throwIfAborted();const plan=planMixedDetailTiles(indices,c,2048),key=JSON.stringify([c.day,c.generation,plan.key]);if(!plan.entries.length)return null;const existing=detailPlans.get(key);if(existing)return existing;
  const packs=[...new Map(plan.entries.map(({tile:t})=>[t.asset.sha256,t.asset])).values()],raw=new Map();let next=0;const load=async()=>{for(;;){const i=next++;if(i>=packs.length)return;signal?.throwIfAborted();const a=packs[i];const b=await detailPacks.get(a);raw.set(a.sha256,b);}};await Promise.all(Array.from({length:Math.min(8,packs.length)},load));signal?.throwIfAborted();if(newest!==active)return null;const mergeKey=JSON.stringify([c.day,c.generation]);let merged=touchLruEntry(detailMerged,mergeKey);if(!merged){merged=mergeMixedDetailPalette(base.atlas,indices,ids=>rawChain(ids,active));setLruEntry(detailMerged,mergeKey,merged);trimLruCount(detailMerged,4);}const detail=packMixedDetailTiles(plan,k=>raw.get(k),merged),value={atlas:merged.atlas,histories:merged.histories,detail,detailResolution:detail.resolution};return detailPlans.put(key,value);
 }
 let waterPaintCache=null;
 function waterPaint(admitted,view,palette){const lakes=state.layerVisibility.lakes!==false,p=physicalClient.palette(admitted,{zoom:Math.max(0,view.zoom),lakesVisible:lakes}),resources=projectResourceIndex('hydro',state.hydroFeatures??[]),key=JSON.stringify([lakes,palette.ocean,resources.replacedSourceIds,state.itemVisibility?.hydro??{},state.physicalSettings?.hydroLayers??{}]);
  if(waterPaintCache?.palette===p&&waterPaintCache.key===key)return waterPaintCache.out;
  const out=new Map(),ocean=Object.freeze(rgba(palette.ocean));
  for(const role of ['water','lake'])for(const item of Object.values(p[role])){const id=item.id;if(out.has(id))fail('ambiguous water identity '+id);const builtin=role==='lake',hidden=resources.isSourceReplaced(id)||state.itemVisibility?.hydro?.[id]===false;
   const enabled=builtin?item.active&&state.physicalSettings?.hydroLayers?.[item.layer_id]!==false:true;
   out.set(id,Object.freeze({builtin,visible:!hidden&&enabled,rgba:ocean,selectable:item.category==='lake'&&lakes,metadata:item}));}
  waterPaintCache={palette:p,key,out};return out;
 }
 async function admitHydro(ids,{signal,isCurrent=()=>true}={}){signal?.throwIfAborted();if(!isCurrent())throw new DOMException('Hydro pick superseded','AbortError');
  let rows=ids.map(id=>hydroModel.hydroFeatureById(id));
  if(rows.some(row=>!row)){await physicalResources.loadHydroData(true);signal?.throwIfAborted();rows=ids.map(id=>hydroModel.hydroFeatureById(id));}
  if(rows.some(row=>!row))fail('source hydro identity not admitted');const visible=rows.filter(physicalServices.isHydroFeatureVisible);
  if(visible.length&&!await physicalResources.admitHydroFeatures(visible,{isCurrent}))fail('hydro selection admission failed');
  if(!isCurrent())throw new DOMException('Hydro pick superseded','AbortError');return visible.map(row=>normalizeObjectRef({domain:'hydro',type:row.properties.category,id:row.properties.pandolab_id??row.id}));
 }
 return Object.freeze({refs,labelsBySlot,hydroSlots,initialize,prepareDated,preparePhysicalContext,admitCountry,openTerritory,prepareAtlas,prefetchNavigation,prepareDetailAtlas,preparePhysical:physicalClient.preparePhysical,prepareStrokes:createAnalyticSourceStrokeProvider(),acceptPhysical:physicalClient.acceptPhysical,waterPaint,admitHydro,refForId:id=>refs[slotById.get(id)]??null,releasePrepared(){if(packedStartupIndexWarmed)startupAssets.take(historicRoleSpec.strokeIndex);},detailCacheStats:()=>({...detailPacks.stats(),vectorPreflight:vectorLoader.stats(),plans:detailPlans.stats(),historicPhysicalUniforms:{...(historicPhysicalUniforms?.stats()??{}),reusedPhysicalRoles,compiledPhysicalRoles}}),resetProject(){if(packedStartupIndexWarmed)startupAssets.take(historicRoleSpec.strokeIndex);firstDated=false;rolePrefetch?.abort();rolePrefetch=null;newest=null;waterPaintCache=null;historicPhysicalUniforms?.clear();historicPhysicalUniforms=null;historicPhysicalUniformDay=null;precompiledUniformSource=null;reusedPhysicalRoles=compiledPhysicalRoles=0;detailPlans.clear();detailMerged.clear()},dispose(){if(packedStartupIndexWarmed)startupAssets.take(historicRoleSpec.strokeIndex);firstDated=false;rolePrefetch?.abort();rolePrefetch=null;disposed=true;expectedByMonth.clear();historicPhysicalUniforms?.clear();historicPhysicalUniforms=null;historicPhysicalUniformDay=null;precompiledUniformSource=null;waterPaintCache=null;physicalClient.dispose();newest=null;detailPlans.clear();detailPacks.clear();historicRoleLoader?.clear();historicRoleLoader=null;vectorPacks.clear();vectorBundles.clear();vectorLoader.clear();historicalChunks.clear();historicalPlans.clear();historicalBytes=0;detailIndexes.clear();detailMerged.clear();}});
}
