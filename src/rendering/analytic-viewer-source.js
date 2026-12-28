import {decodeAnalyticRows} from '../geometry/analytic-transfer.js';
import {decodePool} from '../geometry/territory-pool.js';
import {readAnalyticRenderCatalog} from './analytic-render-catalog.js';
import {openSignedFaceWorld} from './signed-face-world.js';
import {decodeDetailIndex,planMixedDetailTiles,mergeMixedDetailPalette,packMixedDetailTiles} from './analytic-detail-atlas.js';
import {createAnalyticDetailPackCache,createAnalyticDetailPlanCache} from './analytic-detail-pack-cache.js';
import {sameStructuredValue} from '../runtime/structured-value.js';
import {createMapAssetBudget,renderCacheBudget} from './render-cache-budget.js';
import {touchLruEntry,setLruEntry,trimLruCount} from '../runtime/lru-cache.js';
import {decodeAnalyticDisplayAtlas,displayAtlasFrames,DISPLAY_ATLAS_MAX_ZOOM,atlasSupportsDay,displayAtlasDateRange} from './analytic-display-atlas.js';
// Authentic Viewer source adapter. Raw owner IDs stay in the archive worker;
// Core's normalized regime identity is mapped reversibly at this sole port.
import {createStoredAssetLoader,storedTransfer} from '../data/stored-asset-loader.js';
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
async function prepareWorldGeometry(day,loader,physicalSession,signal,camera){
 const {addresses}=loader.displayPlan(day);
 const physicalNames=physicalSession.paletteReader.frame(day).palette;
 const program=await loader.prepare(day,addresses,{physicalNames,signal,camera});
 return {program,addresses};
}
export async function prepareSignedFaceFrame({c,poseKey,signal,physicalSession,loader,ownerResolver,normalize,check,onProgress}){
 const {program,addresses}=await prepareWorldGeometry(c.day,loader,physicalSession,signal,c.camera);
 signal?.throwIfAborted();check();
 const histories=new Map([...ownerResolver.resolve(program,c.day)].map(([face,ids])=>[face,normalize(ids)]));
 const world={...program,day:c.day,range:{from:c.day,to:c.day},sourceDigest:c.sourceDigest};
 onProgress?.(addresses.length,addresses.length);
 return {gpuAtlas:{atlas:world,histories,vector:true},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:physicalSession.key}};
}
export function createAnalyticViewerSource({meta,state,startupAssets=null,projectDomain,documentModel,runtimeAssetUrl,dataAssetUrl=runtimeAssetUrl,physicalResources,physicalServices,hydroModel,objectRefVisible,readGeneration=()=>projectDomain.getGeneration(),makeRpc,loadJson}){
 const spec=meta.globeAnalytic;if(spec?.schemaVersion!==1||!hex(spec.sourceDigest)||!hex(spec.manifestSha256)||spec.manifest?.sha256!==spec.manifestSha256||spec.nativeManifest?.sourceDigest!==spec.sourceDigest||!spec.physical||spec.physical.manifestSha256!==spec.physical.manifest?.sha256)fail('missing hash-pinned source manifests');
 const receipt=mapProjectCatalogSpec(meta,'territorial');if(receipt.sha256!==spec.territorialCatalogSha256)fail('territorial catalog pin mismatch');
 if(mapProjectCatalogSpec(meta,'physicalLand').sha256!==spec.physicalCatalogSha256||mapProjectCatalogSpec(meta,'lakes').sha256!==spec.hydroCatalogSha256)fail('physical source catalog pin mismatch');
 const cs=spec.certifiedRaster??null;if(cs&&(!hex(cs.manifestSha256)||cs.manifest?.sha256!==cs.manifestSha256||cs.manifest.url!=='assets/data/analytic-certified-raster/manifest-'+cs.manifestSha256+'.json'||cs.manifest.encoding!=='identity'||!Number.isSafeInteger(cs.manifest.decodedBytes)||cs.manifest.decodedBytes<1||cs.manifest.decodedBytes>64*1024*1024||cs.manifest.compressedBytes!==cs.manifest.decodedBytes||cs.sourceDigest!==spec.sourceDigest||cs.catalogSha256!==spec.territorialCatalogSha256||cs.sourceArchiveSha256!==spec.manifestSha256||cs.chunkBase!=='assets/data/analytic-certified-raster/chunks/'||!cs.rendererContract||cs.rendererContract.rootDepth!==cs.rootDepth||cs.rendererContract.N!==cs.N))fail('stale certified raster metadata');
 const cacheBudget=renderCacheBudget(),admission=startupAssets?.admission??createMapAssetBudget();
 const store=createStoredAssetLoader({...admission,startupAssets,dataRevision:meta.dataRevision,cachePolicy:'immutable',
  deferCacheWrite:true,resolveUrl:s=>dataAssetUrl(s.url).href});
 // A single packed response can release hundreds of page callbacks in the
 // same task. Share one yield across parallel readers, including warm hits.
 let resume,decodeDeadline=0;
 function yieldDecode(){
  if(!resume)resume=(globalThis.scheduler?.yield?.()??new Promise(resolve=>setTimeout(resolve,0))).then(()=>{
   decodeDeadline=performance.now()+32;
   resume=null;
  });
  return resume;
 }
 const json=loadJson??(async(s,signal,decodePage)=>{if(!hex(s?.sha256)||![s.compressedBytes,s.decodedBytes].every(n=>Number.isSafeInteger(n)&&n>0))fail('invalid immutable asset receipt');
  const warmed=await startupAssets?.take(s);
  signal?.throwIfAborted();
  const decode=async b=>{
   if((s.pool||s.codec||decodePage)&&performance.now()>=decodeDeadline){
    await yieldDecode();
    signal?.throwIfAborted();
   }
   if(decodePage)return decodePage(b);
   return s.pool?decodePool(b,s,true):s.codec?decodeAnalyticRows(b,s,true):JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));
  };
  // take() hands off one decoded buffer. Ordinary loads already hold the
  // decode reservation when they call the validator.
  if(warmed)return decodePage?admission.decodeGate.run({bytes:s.decodedBytes,signal},()=>decode(warmed)):decode(warmed);
  return (await store.loadAsset(s,'background',s.sha256,'지도 원본 자료',decode,signal)).value;});
 const preload=loadJson?null:async(page,signal)=>{
  const transfer=storedTransfer(page);
  await store.loadStoredAsset(transfer,'prefetch',transfer.sha256,'지도 자료',()=>true,signal);
 };
 const rpc=makeRpc??(()=>createWorkerRpcClient({createWorker:()=>new Worker(runtimeAssetUrl('workers/globe-analytic-viewport-worker.js'),{type:'module'}),getProjectRevision:readGeneration,defaultTimeoutMs:120000}));
 const refs=[],labelsBySlot=[],hydroSlots=new Map(),slotById=new Map(),rawToRuntime=new Map(),runtimeToRaw=new Map();
 // The verified source catalogs are fixed for this adapter's lifetime. Core
 // date preparation and its later admission must not independently resolve
 // the same complete timeline through WASM. Retain only a bounded month LRU.
 const expectedByMonth=new Map();
 let loaded=null,rawIndex,viewIndex,viewRead,archive,physical,labels,certifiedBytes,newest=null,disposed=false;
 const atlasSpec=spec.displayAtlas;let atlasPromise=null;
 let opening,faceLoader,background;
 function prepareFaceLoader(){
  if(!opening){
   const job=openSignedFaceWorld({archive,physical,spec,json,preload,snapshot:startupAssets?.snapshot,disposed:()=>disposed,pageBudget:Math.floor(cacheBudget.vectorCpuBytes/4)}).then(result=>{
    faceLoader=result.loader;return result;
   });
   opening=job;job.catch(()=>{if(opening===job)opening=null;});
  }
  return opening;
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
    load('MAP-ARC',spec.manifest),load('MAP-PHYSICAL',spec.physical.manifest).then(value=>{
     if(spec.faceSource==='signed-face-index')physicalClient.paletteFor({manifest:value,manifestSha256:spec.physical.manifestSha256});
     return value;
    }),load('MAP-LABELS',spec.countryLabels)]);if(atlasSpec&&(!/^\d{4}-\d{2}$/.test(state.timelineCursor??'')||state.timelineCursor>=atlasSpec.range?.from?.slice(0,7)&&state.timelineCursor<=atlasSpec.range?.to?.slice(0,7)))prepareWorldAtlas().catch(()=>{});const values=await valuesPromise;
   [rawIndex,archive,physical,labels]=values;const rawRead=validateBuiltinReadIndex(rawIndex);if(cs)certifiedBytes=(await store.loadAsset(cs.manifest,'background',cs.manifestSha256,'인증 지도 자료',buffer=>new Uint8Array(buffer))).value;
   if(archive.sourceDigest!==spec.sourceDigest||physical.from!==spec.physical.from||physical.to!==spec.physical.to||labels.schemaVersion!==1||!Array.isArray(labels.labels))fail('source archive identity mismatch');
   if(spec.faceSource&&archive.format!=='signed-face-index')fail('missing signed face source');
   if(atlasSpec?.range&&JSON.stringify(atlasSpec.range)!==JSON.stringify(displayAtlasDateRange(archive,physical,atlasSpec.day)))fail('display atlas date equivalence mismatch');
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
 const signedDay=day=>spec.faceSource==='signed-face-index'&&spec.physical.from<=day&&day<=spec.physical.to;
 function expected(day){if(!dayOK(day))fail('invalid exact day');const month=day.slice(0,7),hit=touchLruEntry(expectedByMonth,month);if(hit)return hit;const rows=new Map(resolveBuiltinWorldGeometry(viewIndex,viewRead,month).map(({owner,asset})=>[owner,asset]));setLruEntry(expectedByMonth,month,rows);trimLruCount(expectedByMonth,Math.round(cacheBudget.historicalCpuBytes/(12*1024*1024)));return rows;}
 async function prepareDated(day,{isCurrent=()=>true,stageInitial,signal,camera}={}){
  await initialize();
  if(!isCurrent())return false;
  expected(day);
  if(stageInitial&&signedDay(day)){
   await yieldDecode();
   signal?.throwIfAborted();
   if(!isCurrent())return false;
  }
  if(signedDay(day)){
   const {loader}=await prepareFaceLoader();
   if(stageInitial&&isCurrent()){
    const session=await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation:readGeneration()},{signal,lazy:true});
    if(!isCurrent())return false;
    const {program}=await prepareWorldGeometry(day,loader,session,signal,camera);
    if(isCurrent())await stageInitial(program);
   }
  }
  return isCurrent();
 }
 function warmHistory(isMoving){
  if(background||disposed||!faceLoader)return;
  background=new AbortController();const {signal}=background;
  faceLoader.warmHistory(signal,isMoving).catch(error=>{
   if(!signal.aborted){background=null;console.error('History preloading failed',error);}
  });
 }
 async function preparePhysicalContext(day,{isCurrent=()=>true}={}){await initialize();if(!isCurrent())return false;await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation:readGeneration()},{lazy:signedDay(day)});return isCurrent();}
 function checkDocument(){const snapshot=documentModel.snapshot();const identity=snapshot.mapProjectIdentity;
  if(identity?.projectId!==meta.mapProject.projectId||identity?.manifestSha256!==meta.mapProjectManifest.sha256||identity?.dataRevision!==meta.dataRevision)fail('custom/project geometry lacks admitted analytic source');
  // Project-added/replaced lake geometry has no immutable analytic edition.
  if((state.hydroFeatures??[]).length)fail('custom hydro geometry lacks admitted analytic source');
 }
 async function admitCountry(rows,{day,generation,isCurrent=()=>true}={}){await initialize();checkDocument();const want=expected(day),features=new Map(),activeSlots=new Set(),activeSlotByKey=new Map();
  for(const row of rows){
    const id=String(row.id),asset=want.get(id),ref=featureGeometryReference(row),slot=slotById.get(id);
    if(!asset||slot===undefined||features.has(id)||!ref||ref.id!==asset.id||ref.version!==asset.version||ref.contentSha256!=null&&ref.contentSha256!==asset.contentSha256)fail('unregistered/changed Core geometry '+id);
    const priorRaw=row.properties?.metadata?.legacyRuntimeId;if(priorRaw&&runtimeToRaw.get(id)!==priorRaw)fail('Core owner alias mismatch '+id);
    features.set(id,row);activeSlots.add(slot);activeSlotByKey.set(refs[slot].key,slot);
  }
  if(features.size!==want.size||[...want.keys()].some(id=>!features.has(id)))fail('Core country membership differs from source date');
  await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation},{lazy:signedDay(day)});
  if(disposed||!isCurrent()||generation!==readGeneration())return null;
  if(newest?.generation===generation&&newest.day===day&&newest.features.size===features.size&&
     [...features].every(([id,row])=>newest.features.has(id)&&sameStructuredValue(newest.features.get(id).properties,row.properties)))return newest;
  const children=new Map();for(const [id,row]of features){const parent=row.properties?.parentId;if(parent){if(!children.has(parent))children.set(parent,[]);children.get(parent).push(id);}}
  const descendantsOf=id=>{const out=[],seen=new Set([id]),queue=[id];while(queue.length)for(const child of children.get(queue.shift())??[]){if(seen.has(child))fail('cyclic admitted parent relation');seen.add(child);out.push(child);queue.push(child)}return out;};
  for(const slot of activeSlots){const id=refs[slot].id;labelsBySlot[slot]=labels.get(key(id,want.get(id)))??null;}
  newest={sourceDigest:spec.sourceDigest,day,generation,key:JSON.stringify([spec.sourceDigest,day,[...features].map(([id])=>key(id,want.get(id))).sort()]),features,activeSlots,activeSlotByKey,descendantsOf};
  return newest;
 }
 function rawChain(ids,active){return ids.flatMap(raw=>{const id=rawToRuntime.get(raw);if(!id)fail('unregistered native owner '+raw);if(!slotById.has(id))return []; // explicitly excluded project objects only
  if(!active.features.has(id))fail('native owner has no admitted dated Core binding '+id);return[id]});}
 async function openTerritory(c,o){const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted territorial date');
  const lazy=signedDay(c.day)||atlasSupportsDay(atlasSpec,c.day);let pending=null,closed=false;
  const getWorker=async()=>{if(closed)throw new DOMException('Territory session closed','AbortError');if(!pending){pending=territoryClient(c,lazy?{}:o);pending.catch(()=>{pending=null});}const w=await pending;if(closed){w.dispose();throw new DOMException('Territory session closed','AbortError');}return w;};
  if(!lazy)await getWorker();
  return Object.freeze({day:c.day,sourceDigest:c.sourceDigest,dispose(){closed=true;pending?.then(w=>w.dispose()).catch(()=>{});},async prepare(args,opts){const worker=await getWorker();const f=await worker.prepare(args,opts);if(f.status!=='ready')return f;return {...f,histories:f.histories.map(([id,rows])=>[id,rows.map(r=>({...r,ids:rawChain(r.ids,active)}))])};},
   async pick(args,opts){const worker=await getWorker();const hit=await worker.pick(args,opts);if(hit.kind==='hold')return hit;return {...hit,owners:hit.owners.map(([id,ids])=>[id,rawChain(ids,active)])};},
   async strokes(args,opts){const worker=await getWorker();const paint=new Map([...rawToRuntime].filter(([,id])=>!slotById.has(id)).map(([raw])=>[raw,false]));for(const [id,value]of args.paint){const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke owner '+id);paint.set(raw,value);}const selected=args.styles.selected.map(([id,role])=>{const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke role owner '+id);return[raw,role]});return worker.strokes({...args,paint:[...paint],styles:{...args.styles,selected}},opts);}});
 }
 async function prepareAtlas(c,{poseKey,signal,preferGpu=false,onProgress}){
  if(preferGpu&&signedDay(c.day)){
   const active=newest,check=()=>{signal?.throwIfAborted();if(newest!==active||!active||active.day!==c.day||active.generation!==c.generation)throw new DOMException('Historical vector superseded','AbortError');};check();
   const [{loader,ownerResolver},physicalSession]=await Promise.all([prepareFaceLoader(),physicalClient.open(c,{signal,lazy:true})]);check();
   return prepareSignedFaceFrame({c,poseKey,signal,physicalSession,loader,ownerResolver,normalize:ids=>rawChain(ids,active),check,onProgress});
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
 return Object.freeze({refs,labelsBySlot,hydroSlots,initialize,prepareDated,preparePhysicalContext,admitCountry,openTerritory,prepareAtlas,warmHistory,noteNavigation:()=>faceLoader?.noteNavigation(),prepareDetailAtlas,preparePhysical:physicalClient.preparePhysical,prepareStrokes:createAnalyticSourceStrokeProvider(),acceptPhysical:physicalClient.acceptPhysical,waterPaint,admitHydro,refForId:id=>refs[slotById.get(id)]??null,
  detailCacheStats:()=>({...detailPacks.stats(),vectorPreflight:faceLoader?.stats(),admission:admission.stats(),packs:store.packStats(),plans:detailPlans.stats()}),
  resetProject(){newest=null;waterPaintCache=null;detailPlans.clear();detailMerged.clear();},
  dispose(){background?.abort();disposed=true;expectedByMonth.clear();waterPaintCache=null;physicalClient.dispose();newest=null;
   if(!startupAssets?.admission){admission.transferGate.dispose();admission.decodeGate.dispose();}
   detailPlans.clear();detailPacks.clear();faceLoader?.clear();faceLoader=null;detailIndexes.clear();detailMerged.clear();}});
}
