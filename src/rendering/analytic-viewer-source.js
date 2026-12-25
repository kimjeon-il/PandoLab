import {decodeDetailIndex,planMixedDetailTiles,mergeMixedDetailPalette,packMixedDetailTiles} from './analytic-detail-atlas.js';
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
export function createAnalyticViewerSource({meta,state,projectDomain,documentModel,runtimeAssetUrl,dataAssetUrl=runtimeAssetUrl,physicalResources,physicalServices,hydroModel,objectRefVisible,readGeneration=()=>projectDomain.getGeneration(),makeRpc,loadJson}){
 const spec=meta.globeAnalytic;if(spec?.schemaVersion!==1||!hex(spec.sourceDigest)||!hex(spec.manifestSha256)||spec.manifest?.sha256!==spec.manifestSha256||spec.nativeManifest?.sha256!==spec.sourceDigest||!spec.physical||spec.physical.manifestSha256!==spec.physical.manifest?.sha256)fail('missing hash-pinned source manifests');
 const receipt=mapProjectCatalogSpec(meta,'territorial');if(receipt.sha256!==spec.territorialCatalogSha256)fail('territorial catalog pin mismatch');
 if(mapProjectCatalogSpec(meta,'physicalLand').sha256!==spec.physicalCatalogSha256||mapProjectCatalogSpec(meta,'lakes').sha256!==spec.hydroCatalogSha256)fail('physical source catalog pin mismatch');
 const cs=spec.certifiedRaster??null;if(cs&&(!hex(cs.manifestSha256)||cs.manifest?.sha256!==cs.manifestSha256||cs.manifest.url!=='assets/data/analytic-certified-raster/manifest-'+cs.manifestSha256+'.json'||cs.manifest.encoding!=='identity'||!Number.isSafeInteger(cs.manifest.decodedBytes)||cs.manifest.decodedBytes<1||cs.manifest.decodedBytes>64*1024*1024||cs.manifest.compressedBytes!==cs.manifest.decodedBytes||cs.sourceDigest!==spec.sourceDigest||cs.catalogSha256!==spec.territorialCatalogSha256||cs.sourceArchiveSha256!==spec.manifestSha256||cs.chunkBase!=='assets/data/analytic-certified-raster/chunks/'||!cs.rendererContract||cs.rendererContract.rootDepth!==cs.rootDepth||cs.rendererContract.N!==cs.N))fail('stale certified raster metadata');
 const store=createStoredAssetLoader({dataRevision:meta.dataRevision,resolveUrl:s=>dataAssetUrl(s.url).href});
 const json=loadJson??(async(s,signal)=>{if(!hex(s?.sha256)||![s.compressedBytes,s.decodedBytes].every(n=>Number.isSafeInteger(n)&&n>0))fail('invalid immutable asset receipt');
  return (await store.loadAsset(s,'background',s.sha256,'지도 원본 자료',buffer=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer)),signal)).value;});
 const rpc=makeRpc??(()=>createWorkerRpcClient({createWorker:()=>new Worker(runtimeAssetUrl('workers/globe-analytic-viewport-worker.js'),{type:'module'}),getProjectRevision:readGeneration,defaultTimeoutMs:120000}));
 const refs=[],labelsBySlot=[],hydroSlots=new Map(),slotById=new Map(),rawToRuntime=new Map(),runtimeToRaw=new Map();
 let loaded=null,rawIndex,viewIndex,viewRead,archive,physical,labels,certifiedBytes,newest=null,disposed=false;
 const atlasSpec=spec.displayAtlas;let atlasPromise=null;
 if(atlasSpec&&(!hex(atlasSpec.asset?.sha256)||atlasSpec.sourceDigest!==spec.sourceDigest||atlasSpec.archiveSha256!==spec.manifestSha256||atlasSpec.physicalSha256!==spec.physical.manifestSha256||!atlasSupportsDay(atlasSpec,atlasSpec.day)||atlasSpec.asset.url!=='assets/data/analytic-source/display-atlas-'+atlasSpec.asset.sha256+'.bin.gz'||atlasSpec.asset.encoding!=='gzip'||atlasSpec.asset.decodedBytes>24*1024*1024))fail('invalid display atlas receipt');
 async function initialize(){if(disposed)throw new DOMException('Source disposed','AbortError');if(loaded)return loaded;
  loaded=(async()=>{const values=await Promise.all([json(receipt),json(spec.manifest),json(spec.physical.manifest),json(spec.countryLabels)]);
   [rawIndex,archive,physical,labels]=values;const rawRead=validateBuiltinReadIndex(rawIndex);if(cs)certifiedBytes=(await store.loadAsset(cs.manifest,'background',cs.manifestSha256,'인증 지도 자료',buffer=>new Uint8Array(buffer))).value;
   if(archive.sourceDigest!==spec.sourceDigest||physical.from!==spec.physical.from||physical.to!==spec.physical.to||labels.schemaVersion!==1||!Array.isArray(labels.labels))fail('source archive identity mismatch');
   if(atlasSpec?.range&&JSON.stringify(atlasSpec.range)!==JSON.stringify(displayAtlasDateRange(archive,physical,atlasSpec.day)))fail('display atlas date equivalence mismatch');
   // Full raw index is the authority for the Worker hierarchy. The selected
   // projection is only for matching the admitted Core document/view.
   const registry=builtinIdentityRegistry(rawIndex),normalized=rawIndex.countryObjects?.runtimeIdentity==='normalized-v1';
   for(const entry of rawIndex.entities){const raw=entry.entityId,member=registry?.resolveObject(raw),id=normalized?(member?.regimeId??raw):raw;if(member&&member.legacyRuntimeId!==raw||rawToRuntime.has(raw)||runtimeToRaw.has(id))fail('ambiguous raw/runtime identity');rawToRuntime.set(raw,id);runtimeToRaw.set(id,raw);}
   viewIndex=projectTerritorialIndex(rawIndex,meta.mapProject.resources.territorial.selection);
   viewRead=builtinNormalizedRead(viewIndex,viewIndex===rawIndex?rawRead:validateBuiltinReadIndex(viewIndex));
   for(const identity of viewRead.identities){const id=identity.id,ref=normalizeObjectRef({domain:'territorial',type:'entity',id});if(!ref||slotById.has(id))fail('invalid selected object');slotById.set(id,refs.length);refs.push(ref);labelsBySlot.push(null);}
   const allowed=new Set(viewRead.records.geometryBindings.map(r=>key(r.objectRef.id,r.geometryRef))),labelMap=new Map();
   for(const l of labels.labels){const k=key(l.id,l.geometry);if(!allowed.has(k)||labelMap.has(k)||!Array.isArray(l.coordinate)||l.coordinate.length!==2||!l.coordinate.every(Number.isFinite)||!Number.isFinite(l.area)||l.area<=0)fail('invalid label binding');labelMap.set(k,l);}
   labels=labelMap;
   let slot=0;for(const palette of Object.values(physical.palette))for(const item of Object.values(palette))if(item.role!=='land'&&!hydroSlots.has(item.id))hydroSlots.set(item.id,slot++);
   return true;
  })();loaded.catch(()=>{loaded=null});return loaded;
 }
 const territoryClient=createAnalyticWorkerSessionFactory({createRpc:rpc,readAdmittedSource:async(c)=>{await initialize();return {manifest:archive,manifestSha256:spec.manifestSha256,sourceDigest:spec.sourceDigest,day:c.day,rootDepth:spec.rootDepth??-4,adaptiveRootDepth:true,readIndex:rawIndex,chunkBase:dataAssetUrl(spec.chunkBase).href,catalogSha256:spec.territorialCatalogSha256,...(cs?{certified:{...cs,manifestBytes:certifiedBytes,chunkBase:dataAssetUrl(cs.chunkBase).href}}:{})};}});
 const physicalClient=createAnalyticPhysicalWorkerClient({createRpc:rpc,readAdmittedSource:async(c)=>{await initialize();return {manifest:physical,manifestSha256:spec.physical.manifestSha256,sourceDigest:spec.sourceDigest,day:c.day,rootDepth:spec.rootDepth??-4,chunkBase:dataAssetUrl(spec.physical.chunkBase).href};}});
 function expected(day){if(!dayOK(day))fail('invalid exact day');return new Map(resolveBuiltinWorldGeometry(viewIndex,viewRead,day.slice(0,7)).map(({owner,asset})=>[owner,asset]));}
 async function prepareDated(day,{isCurrent=()=>true}={}){await initialize();expected(day);return isCurrent();}
 async function preparePhysicalContext(day,{isCurrent=()=>true}={}){await initialize();if(!isCurrent())return false;await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation:readGeneration()});return isCurrent();}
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
  await physicalClient.open({sourceDigest:spec.sourceDigest,day,generation});
  if(disposed||!isCurrent()||generation!==readGeneration())return null;
  const children=new Map();for(const [id,row]of features){const parent=row.properties?.parentId;if(parent){if(!children.has(parent))children.set(parent,[]);children.get(parent).push(id);}}
  const descendantsOf=id=>{const out=[],seen=new Set([id]),queue=[id];while(queue.length)for(const child of children.get(queue.shift())??[]){if(seen.has(child))fail('cyclic admitted parent relation');seen.add(child);out.push(child);queue.push(child)}return out;};
  for(const slot of activeSlots){const id=refs[slot].id;labelsBySlot[slot]=labels.get(key(id,want.get(id)))??null;}
  newest={sourceDigest:spec.sourceDigest,day,generation,key:JSON.stringify([spec.sourceDigest,day,[...features].map(([id])=>key(id,want.get(id))).sort()]),features,activeSlots,activeSlotByKey,descendantsOf};
  return newest;
 }
 function rawChain(ids,active){return ids.flatMap(raw=>{const id=rawToRuntime.get(raw);if(!id)fail('unregistered native owner '+raw);if(!slotById.has(id))return []; // explicitly excluded project objects only
  if(!active.features.has(id))fail('native owner has no admitted dated Core binding '+id);return[id]});}
 async function openTerritory(c,o){const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted territorial date');
  const lazy=atlasSupportsDay(atlasSpec,c.day);let pending=null,closed=false;
  const getWorker=async()=>{if(closed)throw new DOMException('Territory session closed','AbortError');if(!pending){pending=territoryClient(c,lazy?{}:o);pending.catch(()=>{pending=null});}const w=await pending;if(closed){w.dispose();throw new DOMException('Territory session closed','AbortError');}return w;};
  if(!lazy)await getWorker();
  return Object.freeze({day:c.day,sourceDigest:c.sourceDigest,dispose(){closed=true;pending?.then(w=>w.dispose()).catch(()=>{});},async prepare(args,opts){const worker=await getWorker();const f=await worker.prepare(args,opts);if(f.status!=='ready')return f;return {...f,histories:f.histories.map(([id,rows])=>[id,rows.map(r=>({...r,ids:rawChain(r.ids,active)}))])};},
   async pick(args,opts){const worker=await getWorker();const hit=await worker.pick(args,opts);if(hit.kind==='hold')return hit;return {...hit,owners:hit.owners.map(([id,ids])=>[id,rawChain(ids,active)])};},
   async strokes(args,opts){const worker=await getWorker();const paint=new Map([...rawToRuntime].filter(([,id])=>!slotById.has(id)).map(([raw])=>[raw,false]));for(const [id,value]of args.paint){const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke owner '+id);paint.set(raw,value);}const selected=args.styles.selected.map(([id,role])=>{const raw=runtimeToRaw.get(id);if(!raw)fail('unknown stroke role owner '+id);return[raw,role]});return worker.strokes({...args,paint:[...paint],styles:{...args.styles,selected}},opts);}});
 }
 async function prepareAtlas(c,{poseKey,signal,preferGpu=false}){
  if(!atlasSupportsDay(atlasSpec,c.day)||!preferGpu&&c.camera.view.zoom>DISPLAY_ATLAS_MAX_ZOOM)return null;
  const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation)fail('unadmitted atlas date');
  if(!atlasPromise){globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('ATLAS · 세계지도 채색 받기');atlasPromise=store.loadAsset(atlasSpec.asset,'background',atlasSpec.asset.sha256,'세계지도 채색 타일',buffer=>decodeAnalyticDisplayAtlas(buffer,atlasSpec)).then(r=>r.value);atlasPromise.catch(()=>{atlasPromise=null});}
  const atlas=await atlasPromise;globalThis.__PANDOLAB_STARTUP_TRACE__?.mark('ATLAS-DRAW · 채색 표시');signal?.throwIfAborted();const session=await physicalClient.open(c,{signal});
  const pick=async(coordinate,{signal}={})=>(await session.rpc.request('globe.physical-pick',{coordinate},{signal})).result;
  if(preferGpu)return {gpuAtlas:{atlas,histories:new Map([...atlas.owners].map(([face,ids])=>[face,rawChain(ids,active)]))},physical:{status:'ready',day:c.day,sourceDigest:c.sourceDigest,poseKey,sessionKey:session.key,pick}};
  return displayAtlasFrames(atlas,c,{poseKey,sessionKey:session.key,ownerChain:ids=>rawChain(ids,active),pick});
 }
 const detailIndexes=new Map(),detailPacks=new Map(),detailMerged=new Map();let detailPackBytes=0,lastDetail=null;
 async function prepareDetailAtlas(c,{signal,base}){const active=newest;if(!active||active.day!==c.day||active.generation!==c.generation||!base?.atlas)return null;const specs=(spec.detailAtlases??[]).filter(d=>atlasSupportsDay(d,c.day)&&d.sourceDigest===spec.sourceDigest&&d.archiveSha256===spec.manifestSha256&&d.physicalSha256===spec.physical.manifestSha256);if(!specs.length)return null;
  const level=async d=>{let job=detailIndexes.get(d.resolution);if(!job){job=store.loadAsset(d.index,'background',d.index.sha256,'지도 상세 색인',b=>decodeDetailIndex(b,d)).then(r=>r.value);detailIndexes.set(d.resolution,job);job.catch(()=>detailIndexes.delete(d.resolution));}return job;};
  const indices=await Promise.all(specs.map(level));signal?.throwIfAborted();const plan=planMixedDetailTiles(indices,c,2048),key=plan.key;if(!plan.entries.length)return null;if(lastDetail?.key===key&&lastDetail.day===c.day&&lastDetail.generation===c.generation)return lastDetail.value;
  const packs=[...new Map(plan.entries.map(({tile:t})=>[t.asset.sha256,t.asset])).values()],raw=new Map();let next=0;const load=async()=>{for(;;){const i=next++;if(i>=packs.length)return;signal?.throwIfAborted();const a=packs[i];let b=detailPacks.get(a.sha256);if(!b){b=(await store.loadAsset(a,'background',a.sha256,'지도 상세 타일',v=>new Uint8Array(v))).value;while(detailPacks.size&&detailPackBytes+b.byteLength>24*1024*1024){const [k,v]=detailPacks.entries().next().value;detailPacks.delete(k);detailPackBytes-=v.byteLength;}if(b.byteLength<=24*1024*1024){detailPacks.set(a.sha256,b);detailPackBytes+=b.byteLength;}}raw.set(a.sha256,b);}};await Promise.all(Array.from({length:Math.min(8,packs.length)},load));signal?.throwIfAborted();if(newest!==active)return null;const mergeKey=JSON.stringify([c.day,c.generation]);let merged=detailMerged.get(mergeKey);if(!merged){merged=mergeMixedDetailPalette(base.atlas,indices,ids=>rawChain(ids,active));detailMerged.set(mergeKey,merged);}const detail=packMixedDetailTiles(plan,k=>raw.get(k),merged),value={atlas:merged.atlas,histories:merged.histories,detail,detailResolution:detail.resolution};lastDetail={key,day:c.day,generation:c.generation,value};return value;
 }
 function waterPaint(admitted,view,palette){const p=physicalClient.palette(admitted,{zoom:Math.max(0,view.zoom),lakesVisible:state.layerVisibility.lakes!==false}),out=new Map(),resources=projectResourceIndex('hydro',state.hydroFeatures??[]);
  for(const role of ['water','lake'])for(const item of Object.values(p[role])){const id=item.id;if(out.has(id))fail('ambiguous water identity '+id);const builtin=role==='lake',hidden=resources.isSourceReplaced(id)||state.itemVisibility?.hydro?.[id]===false;
   const enabled=builtin?item.active&&state.physicalSettings?.hydroLayers?.[item.layer_id]!==false:true;
   out.set(id,{builtin,visible:!hidden&&enabled,rgba:rgba(palette.ocean),selectable:item.category==='lake'&&state.layerVisibility.lakes!==false,metadata:item});}
  return out;
 }
 async function admitHydro(ids,{signal,isCurrent=()=>true}={}){signal?.throwIfAborted();if(!isCurrent())throw new DOMException('Hydro pick superseded','AbortError');
  let rows=ids.map(id=>hydroModel.hydroFeatureById(id));
  if(rows.some(row=>!row)){await physicalResources.loadHydroData(true);signal?.throwIfAborted();rows=ids.map(id=>hydroModel.hydroFeatureById(id));}
  if(rows.some(row=>!row))fail('source hydro identity not admitted');const visible=rows.filter(physicalServices.isHydroFeatureVisible);
  if(visible.length&&!await physicalResources.admitHydroFeatures(visible,{isCurrent}))fail('hydro selection admission failed');
  if(!isCurrent())throw new DOMException('Hydro pick superseded','AbortError');return visible.map(row=>normalizeObjectRef({domain:'hydro',type:row.properties.category,id:row.properties.pandolab_id??row.id}));
 }
 return Object.freeze({refs,labelsBySlot,hydroSlots,initialize,prepareDated,preparePhysicalContext,admitCountry,openTerritory,prepareAtlas,prepareDetailAtlas,preparePhysical:physicalClient.preparePhysical,prepareStrokes:createAnalyticSourceStrokeProvider(),acceptPhysical:physicalClient.acceptPhysical,waterPaint,admitHydro,refForId:id=>refs[slotById.get(id)]??null,resetProject(){newest=null;lastDetail=null;detailMerged.clear()},dispose(){disposed=true;physicalClient.dispose();newest=null;lastDetail=null;detailPacks.clear();detailIndexes.clear();detailMerged.clear();detailPackBytes=0;}});
}
