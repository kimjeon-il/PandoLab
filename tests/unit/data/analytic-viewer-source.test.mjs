import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';
import {createAnalyticViewerSource,createVectorOwnerHistoryCache} from '../../../src/rendering/analytic-viewer-source.js';
import {projectAnalyticRenderCatalog} from '../../../src/rendering/analytic-render-catalog.js';
import {createAnalyticPhysicalCatalog} from '../../../src/rendering/globe-analytic-physical.js';
import {prepareAnalyticPhysicalBandArchive} from '../../../scripts/lib/globe-analytic-physical-band.mjs';
import {builtinNormalizedRead} from '../../../src/data/builtin-country-identity.js';
import {resolveBuiltinWorldGeometry} from '../../../src/data/builtin-world-catalog.js';
import {sharedCalculationCore} from '../../../src/document/temporal.js';
import {MAP_PROJECT_ROLES} from '../../../src/data/map-project-manifest.js';
const sha=s=>createHash('sha256').update(s).digest('hex'),h='a'.repeat(64),digest='b'.repeat(64),day='1942-01-31';
const box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]};
for(const compact of [false,true])test('synthetic admitted catalog geometry binding and normalized regime IDs, exact day admission, custom edit refusal'+(compact?' with compact source':' using original catalog'),async()=>{
 const geo={id:'territorial-face:world:'+h,version:1},rawId='state:soviet-union',ref={domain:'territorial',id:rawId};
 const index={entities:[{entityId:rawId,sha256:h,geometryRefs:[geo]}],geometryAssets:[{...geo,type:'MultiPolygon',contentSha256:digest,decodedBytes:128}],
  countryObjects:{schemaVersion:1,sourcePath:'fixture.json',sourceSha256:h,runtimeIdentity:'normalized-v1',objects:[{countryId:'SUN',regimes:[{regimeId:'SUN',legacyRuntimeId:rawId}]}]},
  readIndex:{schemaVersion:1,sourceHashes:[h],identities:[{type:'Feature',id:rawId,geometry:null,properties:{entityKind:'general',metadata:{}}}],
   records:{schemaVersion:3,lifetimes:[{id:'l:1',objectRef:ref,validFrom:'1922-12-30',validTo:'1991-12-25'}],
    geometryBindings:[{id:'g:1',objectRef:ref,geometryRef:geo,validFrom:'1922-12-30',validTo:'1991-12-25'}],parentRelations:[{id:'p:1',objectRef:ref,parentId:'',coverageMode:'explicit',validFrom:'1922-12-30',validTo:'1991-12-25'}],propertyBindings:[]}}};
 const raw=JSON.stringify(index),indexSha=sha(raw);
 const read=builtinNormalizedRead(index,index.readIndex),resolved=resolveBuiltinWorldGeometry(index,read,'1942-01'),all=new Map(read.identities.map(i=>[i.id,i]));
 assert(resolved.some(r=>r.owner==='SUN'));
 const rows=resolved.map(({owner,asset})=>({id:owner,geometryRef:{id:asset.id,version:asset.version,contentSha256:asset.contentSha256},properties:{...all.get(owner).properties}}));
 const physical=createAnalyticPhysicalCatalog([{role:'land',id:'land',geometry:box},{role:'lake',id:'lake0',geometry:box,minZoom:4,properties:{category:'lake',layer_id:'lakes'}}]);
 const built=await prepareAnalyticPhysicalBandArchive({source:physical,physical:{waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},from:'1942-01-01',to:'1942-02-01',put(){}});
 const project={format:'pandolab-map-project-manifest',schemaVersion:1,projectId:'fixture-world',name:'Fixture',documentFormat:'pandolab-project-state',resources:Object.fromEntries(MAP_PROJECT_ROLES.map(role=>[role,{catalog:'assets/data/fixture/'+role+'.json'}])),relatedProjects:[]};
 const projectCatalogs=Object.fromEntries(MAP_PROJECT_ROLES.map(role=>[role,{catalog:project.resources[role].catalog,sha256:role==='territorial'?indexSha:h,bytes:role==='territorial'?raw.length:100}]));
 const asset=(url,sha256=h)=>({url,sha256,compressedBytes:100,decodedBytes:100,encoding:'identity'});
 const meta={dataRevision:'data-'+'a'.repeat(32),mapProject:project,mapProjectManifest:{sha256:h},projectCatalogs,globeAnalytic:{schemaVersion:1,sourceDigest:digest,nativeManifest:asset('native.json',digest),manifestSha256:h,manifest:asset('archive.json'),chunkBase:'chunks/',countryLabels:asset('labels.gz'),territorialCatalogSha256:indexSha,physicalCatalogSha256:h,hydroCatalogSha256:h,physical:{manifest:asset('physical.json',built.manifestSha256),manifestSha256:built.manifestSha256,chunkBase:'physical-chunks/',from:built.manifest.from,to:built.manifest.to}}};
 const renderPacket=compact?projectAnalyticRenderCatalog(index,indexSha):null;
 const admittedIndex=renderPacket?.index??index;
 if(compact)meta.globeAnalytic.renderCatalog={...asset('assets/data/analytic-source/render-catalog-'+digest+'.json.gz',digest),encoding:'gzip',catalogSha256:indexSha};
 let identity={projectId:project.projectId,manifestSha256:h,dataRevision:meta.dataRevision},calls=[];
 const state={hydroFeatures:[],layerVisibility:{lakes:true},physicalSettings:{},itemVisibility:{}};
 const source=createAnalyticViewerSource({meta,state,documentModel:{snapshot:()=>({mapProjectIdentity:identity})},projectDomain:{getGeneration:()=>7},runtimeAssetUrl:()=>{throw Error('Data must not resolve through Worker base')},dataAssetUrl:x=>new URL(x,'https://fixture.invalid/PandoLab/'),physicalResources:{},physicalServices:{},hydroModel:{},
 loadJson:async spec=>{if(spec.sha256===indexSha){assert(!compact,'compact startup must not read full document catalog');return index;}if(compact&&spec.url===meta.globeAnalytic.renderCatalog.url)return renderPacket;return spec.url==='archive.json'?{sourceDigest:digest}:spec.url==='physical.json'?built.manifest:{schemaVersion:1,labels:[]};},
 makeRpc:()=>({stop(){},async request(operation,args){calls.push([operation,args]);if(operation.endsWith('-init'))return{result:{sourceDigest:digest,day}};if(operation==='globe.analytic-viewport')return{result:{status:'ready',histories:[[1,[{from:day,to:day,ids:['state:soviet-union']}]]]}};if(operation==='globe.analytic-pick')return{result:{kind:'face',owners:[[1,['state:soviet-union']]]}};if(operation==='globe.analytic-strokes')return{result:{rgba:new Uint8Array([1,2,3,4])}};if(operation==='globe.physical-viewport')return{result:{status:'ready',slots:new Uint32Array([1])}};if(operation==='globe.physical-pick')return{result:{kind:'land'}};throw Error(operation)}})});
 // Each identity registry build reads the same immutable object table.
 // Startup has three required builds, not an additional build per country.
 const objects=index.countryObjects.objects;let registryReads=0;
 Object.defineProperty(index.countryObjects,'objects',{enumerable:true,get(){registryReads++;return objects;}});
 await source.initialize();assert.equal(registryReads,6,'reuse the raw registry while mapping owner IDs');
 assert(source.refs.some(r=>r.id==='SUN'));assert(!source.refs.some(r=>r.id==='state:soviet-union'));
 const originalResolve=sharedCalculationCore.timelineResolveWorld;let resolutions=0,admitted;
 sharedCalculationCore.timelineResolveWorld=function(...args){resolutions++;return Reflect.apply(originalResolve,this,args);};
 try{
  assert.equal(await source.prepareDated(day),true);admitted=await source.admitCountry(rows,{day,generation:7});
  assert.equal(await source.admitCountry(structuredClone(rows),{day,generation:7}),admitted);
  assert.equal(resolutions,1,'preparation and admission reuse one exact native date resolution');
  assert.equal(await source.prepareDated('1942-02-28'),true);assert.equal(resolutions,2);
  assert.equal(await source.prepareDated(day),true);assert.equal(resolutions,2,'a returning month reuses its immutable geometry bindings');
  for(let month=3;month<=9;month++)assert.equal(await source.prepareDated('1942-'+String(month).padStart(2,'0')+'-28'),true);
  assert.equal(resolutions,9);assert.equal(await source.prepareDated('1942-02-28'),true);assert.equal(resolutions,10,'least recently used date is resolved again after the bounded cache fills');
  assert.equal(await source.prepareDated(day),true);assert.equal(resolutions,11,'evicted immutable date is safely recomputed');
 }finally{sharedCalculationCore.timelineResolveWorld=originalResolve;}
 assert.equal(admitted.activeSlots.size,rows.length);assert.equal(source.waterPaint(admitted,{zoom:3},{ocean:'#101080'}).get('lake0').visible,false);assert.equal(source.waterPaint(admitted,{zoom:5},{ocean:'#101080'}).get('lake0').visible,true);const water=source.waterPaint(admitted,{zoom:5},{ocean:'#101080'});assert.strictEqual(source.waterPaint(admitted,{zoom:5.1},{ocean:'#101080'}),water);state.itemVisibility.hydro={lake0:false};assert.equal(source.waterPaint(admitted,{zoom:5.1},{ocean:'#101080'}).get('lake0').visible,false);state.itemVisibility.hydro={};assert.equal(source.waterPaint(admitted,{zoom:5.1},{ocean:'#101080'}).get('lake0').visible,true);
 const s=await source.openTerritory(admitted);assert.equal((await s.prepare({})).histories[0][1][0].ids[0],'SUN');assert.equal((await s.pick({})).owners[0][1][0],'SUN');assert(calls.find(x=>x[0]==='globe.analytic-init')[1].readIndex===admittedIndex);
 assert.equal(calls.find(x=>x[0]==='globe.analytic-init')[1].chunkBase,'https://fixture.invalid/PandoLab/chunks/');
 assert.equal(calls.find(x=>x[0]==='globe.physical-init')[1].chunkBase,'https://fixture.invalid/PandoLab/physical-chunks/');
 const strokes=await s.strokes({paint:[],styles:{selected:[]}});assert.deepEqual([...strokes.rgba],[1,2,3,4]);
 const physicalFrame=await source.preparePhysical({...admitted,camera:{view:{zoom:5}},width:1,height:1,viewportWidth:1,viewportHeight:1},{poseKey:'fixture'});assert.equal(physicalFrame.status,'ready');assert.deepEqual([...physicalFrame.slots],[1]);assert.deepEqual(await physicalFrame.pick([0,0]),{kind:'land'});
 const renamed=structuredClone(rows);renamed[0].properties={...renamed[0].properties,name:'Updated label'};
 const updated=await source.admitCountry(renamed,{day,generation:7});
 assert.notEqual(updated,admitted);assert.equal(updated.features.get(String(renamed[0].id)).properties.name,'Updated label');
 const changed=rows.map((r,i)=>i? r:{...r,geometryRef:{...r.geometryRef,version:99999}});await assert.rejects(source.admitCountry(changed,{day,generation:7}),/changed Core geometry/);
 identity=null;await assert.rejects(source.admitCountry(rows,{day,generation:7}),/custom\/project/);source.dispose();
});

test('map label font uses one losslessly compressed browser asset in the deployment closure',async()=>{
 const {GLOBE_LABEL_FONT_PATH}=await import('../../../src/rendering/globe-label-raster.js');
 const {runtimeDependencies}=await import('../../../scripts/lib/product-assets.mjs');
 const {existsSync}=await import('node:fs');
 assert.match(GLOBE_LABEL_FONT_PATH,/\.woff2$/);
 assert.deepEqual(runtimeDependencies['assets/js/modules/three-globe-labels.js'],[GLOBE_LABEL_FONT_PATH]);
 const asset=new URL('../../../'+GLOBE_LABEL_FONT_PATH,import.meta.url);
 const font=readFileSync(asset);
 assert.equal(font.subarray(0,4).toString('ascii'),'wOF2');
 assert(font.byteLength<7*1024*1024);
 assert.equal(existsSync(new URL(asset.href.replace(/\.woff2$/,'.ttf'))),false);
});

test('production deploy worker and Three dynamic dependency identities are explicitly catalogued',async()=>{
 const {dynamicExpressions,runtimeDependencies}=await import('../../../scripts/lib/product-assets.mjs');
 const {createRuntimeContext}=await import('../../../src/runtime/runtime-context.js');
 const {workerAssetUrl}=await import('../../../src/runtime/worker-asset-url.js');
 assert.deepEqual(dynamicExpressions['assets/js/modules/analytic-viewer-shell.js'],['url']);
 const worker='assets/js/workers/globe-analytic-viewport-worker.js';
 assert.deepEqual(runtimeDependencies['assets/js/modules/analytic-viewer-source.js'],[worker]);
 const meta={appVersion:'fixture',buildId:'fixture',assetRevision:'v1',dataRevision:'d1',workerAssets:{[worker]:{url:'assets/worker-runtime/'+'a'.repeat(32)+'/'+worker}}};
 const runtime=createRuntimeContext({meta,assetBaseUrl:'https://fixture.invalid/PandoLab/assets/js/'});
 const url=workerAssetUrl(runtime.assetUrl('workers/globe-analytic-viewport-worker.js'),meta);
 assert.equal(url.pathname,'/PandoLab/'+meta.workerAssets[worker].url);
 assert.equal(url.searchParams.get('dataRevision'),'d1');
 assert.equal(new URL('assets/data/analytic-source/manifest.json',new URL('../../',runtime.assetBaseUrl)).pathname,'/PandoLab/assets/data/analytic-source/manifest.json');
});

test('render source catalog omits document-only identity and property data but preserves temporal geometry authority',async()=>{
 const {projectAnalyticRenderCatalog,readAnalyticRenderCatalog}=await import('../../../src/rendering/analytic-render-catalog.js');
 const id='A',g={id:'territorial-face:world:'+h,version:1},ref={domain:'territorial',id};
 const life={id:'l',objectRef:ref,validFrom:'1900-01-01',validTo:null};
 const geometry={id:'g',objectRef:ref,geometryRef:g,validFrom:'1900-01-01',validTo:null};
 const relation={id:'p',objectRef:ref,parentId:'',coverageMode:'explicit',validFrom:'1900-01-01',validTo:null};
 const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[{entityId:id,sha256:h,geometryRefs:[g]}],sourceIdentities:[],geometryAssets:[{...g,type:'MultiPolygon',contentSha256:digest,decodedBytes:12}],readIndex:{schemaVersion:1,sourceHashes:[h],identities:[{id,type:'Feature',geometry:null,properties:{entityKind:'general',metadata:{occupationHistory:[],historicalTimeline:{massive:'x'.repeat(400000)}},name:'A'}}],records:{schemaVersion:3,lifetimes:[life],geometryBindings:[geometry],parentRelations:[relation],propertyBindings:[{id:'name',objectRef:ref,property:'name',value:{name:'A',nameExplicit:true,names:{ko:{common:'A'}}},validFrom:'1900-01-01',validTo:null}]}}};
 const packed=projectAnalyticRenderCatalog(index,h),p=readAnalyticRenderCatalog(packed,h);
 assert(JSON.stringify(packed).length<2000);
 assert.deepEqual(p.readIndex.records.geometryBindings,[geometry]);assert.deepEqual(p.readIndex.records.parentRelations,[relation]);assert.deepEqual(p.readIndex.identities[0].properties.metadata.occupationHistory,[]);
 assert.deepEqual(resolveBuiltinWorldGeometry(p,builtinNormalizedRead(p,p.readIndex),'1942-01'),resolveBuiltinWorldGeometry(index,builtinNormalizedRead(index,index.readIndex),'1942-01'));
 assert.throws(()=>readAnalyticRenderCatalog(packed,digest),/catalog/);
 assert.equal(index.readIndex.identities[0].properties.metadata.historicalTimeline.massive.length,400000);
});

test('resident vector plan reuses normalized owner history for the same admitted date',()=>{let calls=0;const cache=createVectorOwnerHistoryCache((ids,active)=>{calls++;return ids.map(id=>active.prefix+id)}),a={histories:[[1,['A']]]},b={histories:[[2,['B']]]},day={prefix:'old:'},next={prefix:'new:'};const first=cache(a,day);cache(b,day);assert.strictEqual(cache(a,day),first);assert.equal(calls,2);assert.deepEqual([...cache(a,next)],[[1,['new:A']]]);assert.equal(calls,3);});

test('historical vector workers advance independently with bounded one-batch lead and ordered admission',async()=>{
 const {runHistoricalVectorBatches}=await import('../../../src/rendering/analytic-viewer-source.js');
 assert.equal(typeof runHistoricalVectorBatches,'function');
 const started=[[],[]],pending=[new Map(),new Map()],accepted=[];
 const lane=n=>batch=>new Promise(resolve=>{started[n].push(batch);pending[n].set(batch,resolve);});
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 const work=runHistoricalVectorBatches({count:3,prepare:i=>i,readTerritory:lane(0),readPhysical:lane(1),consume:(batch,a,b)=>accepted.push([batch,a,b]),check:()=>{}});
 await tick();assert.deepEqual(started,[[0],[0]]);
 pending[0].get(0)('T0');await tick();assert.deepEqual(started,[[0,1],[0]]);assert.deepEqual(accepted,[]);
 pending[0].get(1)('T1');await tick();assert.deepEqual(started,[[0,1],[0]],'fast lane cannot get two batches ahead');
 pending[1].get(0)('P0');await tick();assert.deepEqual(accepted,[[0,'T0','P0']]);assert.deepEqual(started,[[0,1,2],[0,1]]);
 pending[1].get(1)('P1');await tick();assert.deepEqual(accepted,[[0,'T0','P0'],[1,'T1','P1']]);assert.deepEqual(started,[[0,1,2],[0,1,2]]);
 pending[0].get(2)('T2');pending[1].get(2)('P2');await work;assert.deepEqual(accepted,[[0,'T0','P0'],[1,'T1','P1'],[2,'T2','P2']]);
});

test('historical vector lookahead cannot admit superseded groups',async()=>{
 const {runHistoricalVectorBatches}=await import('../../../src/rendering/analytic-viewer-source.js');assert.equal(typeof runHistoricalVectorBatches,'function');
 const ctl=new AbortController(),pending=[new Map(),new Map()],started=[[],[]],accepted=[];
 const lane=n=>batch=>new Promise(resolve=>{started[n].push(batch);pending[n].set(batch,resolve);});
 const work=runHistoricalVectorBatches({count:3,prepare:i=>i,readTerritory:lane(0),readPhysical:lane(1),consume:i=>accepted.push(i),check:()=>ctl.signal.throwIfAborted()});
 const tick=()=>new Promise(resolve=>setImmediate(resolve));await tick();ctl.abort();pending[0].get(0)('T0');pending[1].get(0)('P0');await assert.rejects(work,{name:'AbortError'});await tick();assert.deepEqual(started,[[0],[0]]);assert.deepEqual(accepted,[]);
});

test('precompiled historical frame only loads source programs and resolves dated owners without compiling roots',async()=>{
 const {prepareHistoricPrecompiledFrame}=await import('../../../src/rendering/analytic-viewer-source.js');assert.equal(typeof prepareHistoricPrecompiledFrame,'function');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');const camera=createGlobeCamera({center:[15,12],zoom:1.2317863},{width:390,height:844});
 const c={camera,viewportWidth:390,viewportHeight:844,day:'1924-12-31',sourceDigest:digest,generation:7};
 const roles={},program={rows:new Float32Array(16),territory:[{kind:'face',face:10,faces:[10]}],physical:[]},calls=[],physicalSession={key:'session',paletteReader:{frame:()=>({palette:roles})},rpc:{request:async()=>({result:{kind:'land'}})}};
 const result=await prepareHistoricPrecompiledFrame({c,poseKey:'pose',physicalSession,loader:{prepare:async(d,roots,{physicalNames})=>{calls.push({d,roots,physicalNames});return program;}},ownerResolver:{resolve:(w,d)=>{assert.equal(w,program);assert.equal(d,c.day);return new Map([[10,['RAW']]]);}},normalize:ids=>ids.map(x=>'ACTIVE:'+x),check:()=>{}});
 assert.equal(calls.length,1);assert(calls[0].roots.length>1000);assert.strictEqual(calls[0].physicalNames,roles);
 assert.strictEqual(result.gpuAtlas.atlas.rows,program.rows);assert.equal(result.gpuAtlas.histories.get(10)[0],'ACTIVE:RAW');assert(result.gpuAtlas.atlas.covers(c));const near={...c,camera:createGlobeCamera({center:[15,12],zoom:8},{width:390,height:844})};assert(!result.gpuAtlas.atlas.covers(near),'detailed historical views keep their exact local precision path');assert.deepEqual(await result.physical.pick([0,0]),{kind:'land'});
});
