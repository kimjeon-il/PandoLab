import {projectAnalyticRenderCatalog} from '../../src/rendering/analytic-render-catalog.js';
import {buildAnalyticVectorWorld} from './globe-analytic-vector-world.mjs';
import {buildHistoricRoleWorldPreview} from './globe-analytic-historic-role-preview.mjs';
import {stageVectorWorldTransport} from './globe-analytic-vector-transport.mjs';
import {buildAnalyticCertifiedRasterAssets} from './globe-analytic-certified-build.mjs';
import {createAnalyticInputReader} from './globe-analytic-source.mjs';
import {prepareTopology} from './globe-analytic-topology.mjs';
import {analyticBandGrid,analyticBuildMode,buildAnalyticArchive,buildAnalyticMetadata,buildAnalyticPhysicalArchive} from './globe-analytic-build.mjs';
import {createMapRecordRecipe} from './map-build-recipes.mjs';
import {buildCoreReadPackets} from './core-read-packets.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {createCountryLabelAnchorComputer} from './country-label-anchor.mjs';
import {buildFrontendIndex,emitFrontendModule,readLocalModuleClosure} from './frontend-layout.mjs';
import {renderProductHtml} from './product-html.mjs';
import {buildUiBundles} from '../build-ui-bundle.mjs';
import {buildWorkerAsset} from './worker-assets.mjs';
import {bundleFrontendModules,collectViewerAssets,viewerDataEntryPaths} from './product-assets.mjs';
import {collectRuntimeDataAssets} from '../../src/data/runtime-manifest-assets.js';
import {decodeArchiveEntries,decodeArchiveEntry,libraryCheckout,libraryConfig} from "../../tools/data/library-context.mjs";
import {validateMapCatalogCoherence} from './map-catalog-coherence.mjs';
import {projectTerritorialIndex} from '../../src/data/builtin-country-files.js';
import {MAP_PROJECT_ROLES,validateMapProjectManifest,mapProjectResourcePath,mapProjectResourcePaths,mapProjectManifestSourcePath}
  from '../../src/data/map-project-manifest.js';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
// Mesh packs duplicate independent, still-addressable files. Bound these optional
// transfers across all Pages projects, without budgeting or dropping map data.
const PAGES_MESH_PACK_BYTES=8_000_000;
function viewerModulePreloads(imports, globePreview, preloads=['assets/js/modules/viewer-composition.js']) {
 const urls=Array.from(preloads,path=>imports['./'+path]);
 if(urls.some(url=>!url))throw Error('Missing Viewer module preload');
 const moduleUrl=globePreview?.moduleUrl;
 if(moduleUrl)urls.push(moduleUrl,moduleUrl.replace(/[^/]+$/,'three.core.js'));
 return urls.map(url=>`<link rel="modulepreload" href="${url}">`).join('\n');
}

export function selectFrontendProduct(snapshot,product,{readRuntimeAsset}={}){
 if(product!=='viewer')throw Error('Unknown distributable frontend product');
 const assets=new Map();
 for(const path of [...snapshot.viewerPaths].sort()){
  const entry=snapshot.assets.get(path);
  if(entry){if(entry.product==='editor')throw Error('Editor source entered the viewer output');assets.set(path,entry);}
  else{if(!path.startsWith('assets/data/'))throw Error('Unowned runtime resource');assets.set(path,{publicPath:path,sourcePath:path,product:'shared',bytes:readRuntimeAsset(path)});}
 }
 const sourceSha256=hash(JSON.stringify({input:snapshot.sourceSha256,product,files:[...assets].map(([path,entry])=>[path,hash(entry.bytes)])}));
 return {...snapshot,product,sourceSha256,assets};
}
function pinnedContext(root,archive){
 const configuration=archive?.config??libraryConfig(root),checkout=archive?.checkout??libraryCheckout(root);
  const index=archive?.index??JSON.parse(execFileSync('git',['-c','maintenance.auto=false','-c','gc.auto=0','show',configuration.revision+':archive/index.json'],{cwd:checkout,maxBuffer:16*1024*1024}));
  const fetch=Boolean(archive)||process.env.CI==='true';
  const bytes=new Map();
  const entry=path=>{assert.ok(index.files[path],'Missing pinned input: '+path);return index.files[path];};
  return {revision:configuration.revision,index,dataPaths:Object.keys(index.files).filter(p=>p.startsWith('assets/data/')),
   read:path=>{if(!bytes.has(path))bytes.set(path,decodeArchiveEntry(checkout,entry(path),configuration.revision,{fetch}));return bytes.get(path);},
   readTransient:path=>decodeArchiveEntry(checkout,entry(path),configuration.revision,{fetch}),
   readBatch:paths=>{
    const missing=new Map(paths.filter(path=>!bytes.has(path)).map(path=>[path,entry(path)]));
    for(const [path,buffer] of decodeArchiveEntries(checkout,missing,configuration.revision,{fetch}))bytes.set(path,buffer);
    return new Map(paths.map(path=>[path,bytes.get(path)]));
   }};
}

function mapRecipeIdentity(readSourceBytes,analyticOnly=false) {
 const entries=['core-read-packets','globe-face-topology','globe-territorial-faces','country-boundary-seed','country-label-anchor','globe-preview-assets','globe-analytic-build','globe-analytic-display-atlas','globe-analytic-detail-atlas','globe-analytic-band-archive','globe-analytic-source','globe-analytic-outlines','globe-analytic-physical-band','globe-analytic-physical']
  .map(name=>'scripts/lib/'+name+'.mjs');
 // The band worker is loaded by URL, outside the static module graph.
 if(analyticOnly)entries.push('scripts/lib/globe-analytic-vector-world.mjs',
   'scripts/lib/globe-analytic-vector-band-worker.mjs','scripts/lib/globe-analytic-vector-transport.mjs');
 const modules=readLocalModuleClosure(entries,readSourceBytes);
 return hash(JSON.stringify([...modules].sort(([a],[b])=>a.localeCompare(b)).map(([path,bytes])=>[path,hash(bytes)])));
}

// UI bundles are independent of the completed map. Include assembly code,
// project membership and the UTC startup month in addition to the mesh recipe.
export function pagesMapKey(root=process.cwd(),sourceCommit='HEAD',projectId='default-world',read=path=>readFileSync(resolve(root,path)),sharedFaces=projectId==='default-world',analyticOnly=false){
 const project=JSON.parse(read(mapProjectManifestSourcePath(projectId)));
 const paths=['config/library-data.json','assets/wasm/pandolab-core.manifest.json','tools/wasm/pandolab-core.manifest.json','assets/js-vendor/d3.min.js',
   'scripts/lib/frontend-build.mjs','scripts/lib/map-build-recipes.mjs','scripts/lib/map-catalog-coherence.mjs','src/data/map-project-manifest.js',
   'src/data/builtin-country-files.js','src/rendering/analytic-render-catalog.js','pnpm-lock.yaml',...[projectId,...project.relatedProjects??[]].map(id=>mapProjectManifestSourcePath(id))];
 const timestamp=Number(execFileSync('git',['show','-s','--format=%ct',sourceCommit],{cwd:root,encoding:'utf8'}).trim());
 return hash(JSON.stringify([mapRecipeIdentity(read,analyticOnly),paths.map(path=>hash(read(path))),process.versions.zlib,
   process.versions.v8,new Date(timestamp*1000).toISOString().slice(0,7),analyticOnly?analyticBuildMode:sharedFaces?'shared-face-v8-radial-scopes':'legacy-country-v1']));
}

function verifiedCoreManifestHash(assets){
 const root='assets/wasm/',manifestBytes=assets.get(root+'pandolab-core.manifest.json')?.bytes;
 if(!manifestBytes)throw Error('Missing frontend Core manifest');
 const manifest=JSON.parse(manifestBytes);
 for(const kind of ['js','wasm']){
  const file='pandolab-core.'+kind,entry=manifest.assets?.[kind],bytes=assets.get(root+file)?.bytes;
  if(entry?.file!==file||!bytes||hash(bytes)!==entry.sha256)
   throw Object.assign(Error('Frontend Core bytes differ from the manifest: '+file),{code:'PL-CORE-WASM-INTEGRITY'});
 }
 return hash(manifestBytes);
}

/** Build the one Viewer runtime shared by browser and Windows review, without output mutations. */
export async function buildFrontendSnapshot({root=process.cwd(),sourceCommit,readPinnedData,readPinnedBatch,dataPaths,readSourceBytes,sourcePaths,runtimeDependencyMap,resourceProfile,projectId='default-world',mapOnly=false,mapChannel=false,externalRuntimeData=false,workerSourceTransform=(_path,source)=>source,developmentMapCache,pinnedArchive,mapBuildReuse,pagesMapReuse,pagesTransport=false,experimentalSharedFaces,analyticOnly=false,prebuiltAnalyticArchives=null,certifiedRasterScope=null,historicRolePreviewDay=null,historicRolePreviewRange=null,historicRoleCoarseOnly=false,retainPrivateHistoricRoleDerivation=null,buildProgress}={}){
 if(resourceProfile!==undefined&&!['map-data','test-fixture'].includes(resourceProfile))throw Error('Invalid frontend resource profile');
 experimentalSharedFaces??=resourceProfile!=='test-fixture'&&projectId==='default-world'&&!developmentMapCache?.onDemand;
 if(experimentalSharedFaces&&developmentMapCache?.onDemand)throw Error('Shared faces require a full map build');
 if(analyticOnly&&(developmentMapCache?.onDemand||resourceProfile==='test-fixture'||mapChannel||externalRuntimeData))throw Error('Analytic mode is opt-in for bundled Viewer snapshots only');
 if(certifiedRasterScope!==null){if(!analyticOnly||!Array.isArray(certifiedRasterScope.requests)||!certifiedRasterScope.requests.length)throw Error('Certified raster scope requires explicit bundled analytic build');pagesMapReuse=null;}
 const pagesMode=analyticOnly?analyticBuildMode:experimentalSharedFaces?'shared-face-v8-radial-scopes':'legacy-country-v1';
 root=resolve(root);const pinned=readPinnedData?null:pinnedContext(root,pinnedArchive);
 // Explicit archived verification can use an older immutable data revision.
 // Detect concurrent checkout-pin changes independently of the selected archive.
 const expectedCheckoutPin=pinnedArchive&&developmentMapCache?libraryConfig(root).revision:pinned?.revision;
 readPinnedData??=pinned.read;dataPaths??=pinned.dataPaths;
 sourceCommit??=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
 const readBytes=readSourceBytes??(path=>readFileSync(resolve(root,path)));
 readSourceBytes=path=>{
  const bytes=readBytes(path);
  return /\.(?:[cm]?js|json|css|html|svg|txt|md)$|\/(?:LICENSE|NOTICE)$/i.test(path)
   ?Buffer.from(bytes.toString('utf8').replaceAll('\r\n','\n')):bytes;
 };
 const progress=buildProgress??developmentMapCache?.progress??(()=>{});
 progress('frontend bundles');
 const appVersion=String(JSON.parse(readSourceBytes('package.json')).version||'');
 if(!/^\d+\.\d+\.\d+$/.test(appVersion))throw Error('Invalid frontend version');
 const buildId=appVersion+'-build-'+(process.env.PANDOLAB_BUILD_ID||sourceCommit.slice(0,12)).replace(/[^A-Za-z0-9._-]/g,'-'),assetRevision=buildId;
 const index=buildFrontendIndex(root,{sourcePaths}),assets=new Map(),sourceInputs=[];
 const sourceText=path=>{const bytes=readSourceBytes(path);sourceInputs.push({sourcePath:path,sha256:hash(bytes)});return bytes.toString('utf8');};
 for(const entry of index.values()){
  if(mapOnly&&!entry.publicPath.startsWith('assets/wasm/'))continue;
  const original=readSourceBytes(entry.sourcePath);sourceInputs.push({sourcePath:entry.sourcePath,sha256:hash(original)});
  let bytes=entry.publicPath.endsWith('.js')&&!/\/vendor\/|\/wasm\//.test(entry.publicPath)?Buffer.from(emitFrontendModule(original.toString('utf8'),entry.sourcePath,index)):original;
  if(entry.publicPath.startsWith('assets/js/workers/')&&entry.publicPath.endsWith('.js'))bytes=Buffer.from(workerSourceTransform(entry.publicPath,bytes.toString('utf8')));
  assets.set(entry.publicPath,{...entry,bytes});
 }
 const wasm=verifiedCoreManifestHash(assets);
 // Verify the entire binary above. Only isolated session implementation
 // changes are irrelevant to map outputs. Keep all headers and build inputs.
 const manifest=JSON.parse(assets.get('assets/wasm/pandolab-core.manifest.json').bytes);
 const calculation=developmentMapCache?.onDemand?hash(JSON.stringify([manifest.compiler,manifest.abiVersion,
   manifest.inputs.filter(({path})=>!/^src\/document\/native\/(bindings\/(session|place)-bindings|src\/(document-session|presentation|placenames|snapshot))\.cpp$/.test(path))])):wasm;
 const recipeDigest=(mapBuildReuse||developmentMapCache)&&pinned?hash(JSON.stringify([mapRecipeIdentity(readSourceBytes),hash(readSourceBytes('scripts/lib/map-build-recipes.mjs'))])):null;
 const cachedPages=pagesMapReuse?.get('pages',projectId);
 const ready=cachedPages&&!historicRolePreviewDay&&!historicRolePreviewRange&&(cachedPages.mode??'legacy-country-v1')===pagesMode?cachedPages:undefined;
 // Analytic records identify their verified inputs by content, including when
 // the caller provides a scoped archive reader rather than a checkout.
 const useRecords=!ready&&mapBuildReuse&&(pinned||analyticOnly);
 const toolManifest=useRecords?hash(readSourceBytes('tools/wasm/pandolab-core.manifest.json')):null;
 const mapReuse=useRecords?mapBuildReuse.scope(createMapRecordRecipe(readSourceBytes,{calculation:hash(JSON.stringify([calculation,toolManifest]))})):null;
 const generated=(path,bytes,product='shared')=>assets.set(path,{publicPath:path,sourcePath:null,product,bytes:Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes)});
 const read=path=>{
  if(assets.has(path))return assets.get(path).bytes.toString('utf8');
  if(path.startsWith('assets/data/'))return readPinnedData(path).toString('utf8');
  throw Error('Missing product input: '+path);
 };
 if(!mapOnly){
  const bundles=buildUiBundles(root,{readSource:read});
  generated('assets/css/ui-viewer.bundle.css',bundles.viewer,'viewer');
 }
 const workerAssets={};
 if(!mapOnly&&!developmentMapCache?.historyRequest)for(const entry of [...assets.keys()].filter(p=>/^assets\/js\/workers\/.*-worker\.js$/.test(p)).sort()){
  const built=await buildWorkerAsset({root,entry,readSource:read});
  const files=[...built.files].sort(([a],[b])=>a<b?-1:a>b?1:0);
  workerAssets[entry]={url:built.url,files:files.map(([path])=>path),sha256:Object.fromEntries(files.map(([p,bytes])=>[p,hash(bytes)]))};
  const product=index.get(entry).product;for(const [path,bytes]of files)generated(path,bytes,product);
 }
 // The selected project owns its catalog references. Pinned library assets
 // supply immutable bytes, not another viewer-maintained membership list.
 const projectSource=sourceText(mapProjectManifestSourcePath(projectId));
 const mapProject=validateMapProjectManifest(JSON.parse(projectSource));
 if(mapProject.projectId!==projectId)throw new TypeError('Map project source identity mismatch');
 const resource=role=>mapProjectResourcePath(mapProject,role);
 let meshPackBytes=0;
 const reserveMeshPack=pagesTransport?bytes=>{
   if(meshPackBytes+bytes>PAGES_MESH_PACK_BYTES)return false;
   meshPackBytes+=bytes;return true;
 }:undefined;
 const globeAssetPaths=new Set(),mapEntries=new Map(),generatedMaps=new Map(),relatedTerritorialCatalogs=[];
 const catalogInputs=Object.create(null);
 let worldGlobe,worldBuildKey,analyticArchive,analyticPhysical,topology;
 const analyticOutlineMeta=new Map(),analyticVectorWorlds=new Map();
 const readAnalyticSource=analyticOnly?createAnalyticInputReader(pinned?.readTransient??readPinnedData,pinned?.readBatch??readPinnedBatch,mapReuse,progress):null;
 async function prepareView(project,source){
 const {projectId}=project;
 const resource=role=>mapProjectResourcePath(project,role);
 const metadataPaths=mapProjectResourcePaths(project);
 // Build validates pinned existence, catalog digest and cross-role compatibility.
 // The Viewer chooses and loads catalog contents from its project at runtime.
 if(developmentMapCache&&pinned)pinned.readBatch(metadataPaths.filter(path=>!catalogInputs[path]));
 for(const path of metadataPaths){
   if(catalogInputs[path])continue;
   const bytes=readPinnedData(path),value=JSON.parse(bytes.toString('utf8'));
   if(!value||typeof value!=='object'||Array.isArray(value))
     throw new TypeError('Invalid pinned project catalog: '+path);
   catalogInputs[path]={value,sha256:hash(bytes),bytes:bytes.length};
 }
 const metadata=Object.fromEntries(metadataPaths.map(path=>[path,catalogInputs[path].value]));
 const {hydroVersion,preparedMeshesCurrent}=validateMapCatalogCoherence(
   project,metadata,path=>catalogInputs[path].sha256,{analyticOnly});
 const territorialPath=resource('territorial'),territorial=catalogInputs[territorialPath];
 const physicalCatalog=metadata[resource('physicalLand')];
 const projectCatalogs=Object.fromEntries(MAP_PROJECT_ROLES.map(role=>{
   const path=resource(role),receipt=catalogInputs[path];
   return [role,{catalog:path,sha256:receipt.sha256,bytes:receipt.bytes,
     ...(role==='lakes'?{version:hydroVersion}:{}),
     ...(role==='preparedMeshes'?{current:preparedMeshesCurrent}:{})}];
 }));
 const selection=project.resources.territorial.selection;
 const viewIndex=projectTerritorialIndex(territorial.value,selection);
 let countryBoundarySeed,globePreview,globeAnalytic,historyBounds,mapEntry;
 if(analyticOnly){
  const emit=(path,bytes)=>{generated(path,bytes,'viewer');globeAssetPaths.add(path);};
  const buildDate=new Date(Number(execFileSync('git',['show','-s','--format=%ct',sourceCommit],{cwd:root,encoding:'utf8'}).trim())*1000);
  const month=buildDate.toISOString().slice(0,7);
  const preferredDay=new Date(Date.UTC(buildDate.getUTCFullYear(),buildDate.getUTCMonth()+1,0)).toISOString().slice(0,10);
  if(!analyticArchive){
   progress('analytic native source bands');
   topology=prepareTopology(readAnalyticSource,mapReuse,analyticBandGrid,preferredDay,progress);
   analyticArchive=buildAnalyticArchive({topology,readPinnedData:readAnalyticSource,emit,reuse:mapReuse,progress,prebuilt:prebuiltAnalyticArchives?.territorial,preferredDay});}
  const {cachedChunks,...archiveSpec}=analyticArchive;
  let certifiedRaster;
  if(certifiedRasterScope!==null&&projectId===mapProject.projectId){
   progress(projectId+' certified raster approved scope');
   const prepared=buildAnalyticCertifiedRasterAssets({root,sourceCommit,readSourceBytes,readPinnedData:readAnalyticSource,readGeneratedAsset:path=>{const a=assets.get(path);if(!a)throw Error('Missing emitted analytic source asset '+path);return a.bytes;},emit,sourceArchive:archiveSpec,catalogPath:territorialPath,catalogSha256:territorial.sha256,scope:certifiedRasterScope});
   certifiedRaster=prepared.metadata;
   progress(projectId+' certified raster '+JSON.stringify(prepared.stats));
  }
  if(!analyticPhysical){
   progress('analytic physical source bands');
   analyticPhysical=await buildAnalyticPhysicalArchive({physical:physicalCatalog,hydro:metadata[resource('lakes')],hydroPath:resource('lakes'),
    physicalSha256:projectCatalogs.physicalLand.sha256,hydroSha256:projectCatalogs.lakes.sha256,readPinnedData:readAnalyticSource,emit,reuse:mapReuse,prebuilt:prebuiltAnalyticArchives?.physical});
  }
  const {stats:physicalStats,cachedChunks:physicalCachedChunks,...physicalSpec}=analyticPhysical;
  // Related projects may filter the same raw catalog. The program compiler
  // uses the unfiltered hierarchy and the snapshot's common source pair/day.
  let vectorWorld=analyticVectorWorlds.get(territorial.sha256);
  const readVectorAsset=path=>{const a=assets.get(path);if(!a)throw Error('Missing vector source '+path);return a.bytes;};
  if(!vectorWorld){
   progress(projectId+' world vector programs');
   vectorWorld=await stageVectorWorldTransport(vectorEmit=>buildAnalyticVectorWorld({archive:archiveSpec,physical:physicalSpec,rawIndex:territorial.value,day:preferredDay,
    readGenerated:readVectorAsset,emit:vectorEmit,reuse:mapReuse,progress}),emit);
   analyticVectorWorlds.set(territorial.sha256,vectorWorld);
  }else progress(projectId+' reuse world vector programs');
  const historicRolePrograms=(historicRolePreviewDay||historicRolePreviewRange)&&projectId===mapProject.projectId?await buildHistoricRoleWorldPreview({archive:archiveSpec,physical:physicalSpec,rawIndex:territorial.value,day:historicRolePreviewDay,range:historicRolePreviewRange,modernWorld:historicRolePreviewRange?vectorWorld:null,displayLod:!!historicRolePreviewRange,coarseOnly:historicRoleCoarseOnly,packedStrokePreview:historicRoleCoarseOnly&&!!historicRolePreviewRange&&!!retainPrivateHistoricRoleDerivation,retainPrivateDerivation:retainPrivateHistoricRoleDerivation,readGenerated:readVectorAsset,readSourceBytes,emit,reuse:mapReuse,progress}):null;
  const coreRead=buildCoreReadPackets(viewIndex,territorial.sha256,emit,mapReuse);
  const renderRaw=Buffer.from(JSON.stringify(projectAnalyticRenderCatalog(territorial.value,territorial.sha256)));
  const renderBytes=gzipSync(renderRaw,{level:6}),renderSha=hash(renderBytes);
  const renderCatalog={url:'assets/data/analytic-source/render-catalog-'+renderSha+'.json.gz',sha256:renderSha,decodedSha256:hash(renderRaw),encoding:'gzip',compressedBytes:renderBytes.length,decodedBytes:renderRaw.length,catalogSha256:territorial.sha256};
  emit(renderCatalog.url,renderBytes);
  // Signed outlines/labels are metadata, not fill packets or contact seeds.
  progress(projectId+' analytic signed outlines and labels');
  const d3Source=readSourceBytes('assets/js-vendor/d3.min.js');
  const meta=await buildAnalyticMetadata({territorial:viewIndex,outlineTerritorial:territorial.value,sharedOutlines:analyticOutlineMeta.get(territorial.sha256),
   topology,month,readPinnedData:readAnalyticSource,emit,computeLabelAnchor:createCountryLabelAnchorComputer(d3Source),d3Source,reuse:mapReuse,progress});
  analyticOutlineMeta.set(territorial.sha256,meta.sharedOutlines);
  historyBounds=meta.historyBounds;
  globeAnalytic={schemaVersion:1,renderer:analyticBuildMode,...archiveSpec,...(certifiedRaster?{certifiedRaster}:{}),physical:physicalSpec,vectorWorld,...(historicRolePrograms?{historicRolePrograms}:{}),coreRead,renderCatalog,countryLabels:meta.countryLabels,
   territorialCatalogSha256:territorial.sha256,physicalCatalog:resource('physicalLand'),physicalCatalogSha256:projectCatalogs.physicalLand.sha256,
   hydroCatalog:resource('lakes'),hydroCatalogSha256:projectCatalogs.lakes.sha256,moduleUrl:'assets/vendor/three/three.module.js'};
 }else if(resourceProfile!=='test-fixture'){
  const timestamp=Number(execFileSync('git',['show','-s','--format=%ct',sourceCommit],{cwd:root,encoding:'utf8'}).trim());
  const month=new Date(timestamp*1000).toISOString().slice(0,7);
  const cache=developmentMapCache&&pinned?developmentMapCache:null;
  const recipeIdentity=cache?JSON.stringify([recipeDigest,calculation,process.versions.zlib]):null;
  const loadedRecipe=cache?JSON.stringify([recipeIdentity,wasm]):null;
  if (cache?.loadedRecipe && cache.loadedRecipe!==loadedRecipe)
   throw Error('Map generator or its WASM changed. Restart the Viewer development server to load the new modules.');
  if (cache)cache.loadedRecipe=loadedRecipe;
  const cacheKey=cache?JSON.stringify([Boolean(cache.onDemand),pinned.revision,projectId,hash(source),hash(projectSource),month,recipeIdentity,
   hash(readSourceBytes('assets/js-vendor/d3.min.js')),...(experimentalSharedFaces?['shared-face-v8-radial-scopes']:[])]):null;
  progress(projectId+' cache lookup');
  const request=cache?.historyRequest;
  if(request&&request.startups[projectId]?.identity!==hash(cacheKey))
    throw Error('Development map inputs changed during history preparation');
  const saved=cache?.entries?.get(projectId);
  const disk=cache?.disk;
  if(!request&&disk&&saved?.key!==cacheKey)mapEntry=await disk.read(projectId,cacheKey);
  if(saved?.key===cacheKey)mapEntry=saved;
  if(mapEntry)progress(projectId+(mapEntry===saved?' memory hit':' disk hit'));
  else {
   const dependencies=new Map();
   const pinIdentity=path=>{
    const entry=pinned?.index.files[path];
    return entry&&[entry.sha256,entry.bytes].join(':');
   };
   function recordInputs(paths){
    if(mapReuse)for(const path of paths)dependencies.set(path,pinIdentity(path));
   }
   const scopedRead=path=>{recordInputs([path]);return readPinnedData(path);};
   const accept=value=>Array.isArray(value.dependencies)&&value.dependencies.every(([path,identity])=>identity&&identity===pinIdentity(path));
   const {lifetimes,geometryBindings,parentRelations}=viewIndex.readIndex.records;
   const territoryKey=mapReuse&&hash(JSON.stringify([
    viewIndex.readIndex.identities.map(row=>[row.id,row.properties.entityKind,Boolean(row.properties.metadata?.occupationHistory?.some(entry=>entry.phase==='wartime'))]),
    lifetimes,geometryBindings,parentRelations,viewIndex.geometryAssets,viewIndex.countryObjects?.runtimeIdentity,viewIndex.countryObjects?.sourceSha256,
   ]));

   const recipe=['scripts/lib/country-boundary-seed.mjs','src/geometry/boundary-topology.js','src/geometry/country-contact-core.js','src/geometry/country-contact-row-pruning.js','src/geometry/geographic-boundary.js','src/geometry/boundary-spatial-index.js','scripts/lib/country-label-anchor.mjs','assets/js-vendor/d3.min.js'];
   const {sharedCalculationCore}=await import('../../src/document/temporal.js');
   const algorithmSha256=hash(JSON.stringify([recipe.map(path=>[path,hash(readSourceBytes(path))]),calculation,sharedCalculationCore.polygonMeshAlgorithmRevision]));
   const d3Source=readSourceBytes('assets/js-vendor/d3.min.js');
   const computeLabelAnchor=createCountryLabelAnchorComputer(d3Source);
   const boundaryIdentity={catalogSha256:projectCatalogs.territorial.sha256,algorithmSha256};
   const {buildGlobePreviewAssets}=await import('./globe-preview-assets.mjs');
   const hydroPath=resource('lakes'),hydro=metadata[hydroPath];
   const hydroContainer=hydroPath.slice(0,hydroPath.lastIndexOf('/')+1)+hydro.container.url;
   const faceEdition=Array.from(dataPaths??[]).includes('assets/data/builtin-world/generated/v1/faces/world/manifest.json');
   const baseInputs=mapReuse&&[faceEdition,
    projectId,territorialPath,territoryKey,hash(JSON.stringify([physicalCatalog.asset,physicalCatalog.modernCoast,physicalCatalog.neutralLandPeriods])),projectCatalogs.preparedMeshes.sha256,
    month,Boolean(selection?.include),worldBuildKey??null,
   ];
   if(request&&project===mapProject&&!selection?.include&&disk){
     const {neutralLandAsset}=await import('../../src/data/physical-land-patch.js');
     const landAt=date=>(neutralLandAsset(physicalCatalog.modernCoast?.asset,physicalCatalog.neutralLandPeriods,date)??physicalCatalog.asset)?.sha256;
     if(landAt(month)===landAt(request.month)){
       const snapshot=await disk.read(projectId,cacheKey);
       if(snapshot){
         worldGlobe=snapshot.globe;
         progress('reuse startup land and coast');
       }
     }
   }
   const globe=await buildGlobePreviewAssets({faceEdition,progress,reserveMeshPack,experimentalSharedFaces,development:cache?.onDemand?{project:projectId,...request&&{startup:request.startups[projectId],target:request.month}}:null,territorial:viewIndex,physical:physicalCatalog,regional:Boolean(selection?.include),worldGlobe,
    prepared:metadata[resource('preparedMeshes')],hydro,hydroPath,
    month,readPinnedData:scopedRead,boundaryIdentity,computeLabelAnchor,
    reuse:mapReuse,baseInputs,hydroInputs:mapReuse&&[hydroPath,catalogInputs[hydroPath].sha256,pinIdentity(hydroContainer)],
    baseDependencies:()=>[...dependencies],clearDependencies:()=>dependencies.clear(),acceptBase:accept,pinnedDependency:path=>{
     recordInputs([path]);
     return pinIdentity(path);
    }});
   if(project===mapProject&&!selection?.include&&mapReuse)worldBuildKey=hash(JSON.stringify([
     [...globe.landSurface.landParts],
     [...globe.landSurface.coastLand].map(([key,row])=>[key,row.sha256,row.included&&[...row.included].sort()]),
   ]));
   if(request){
     if(projectId===request.project)return globe;
     worldGlobe=globe;
     return;
   }
   mapEntry={key:cacheKey,prepared:globe.boundarySeed,globe};
   if(disk)generatedMaps.set(projectId,mapEntry);
   progress(projectId+' assembled');
  }
  const {prepared,globe}=mapEntry;
  if(cache?.onDemand){
    const {globeHistoryMonths}=await import('./globe-history-months.mjs');
    const {globeTerritoryKey}=await import('../../src/rendering/globe-mesh.js');
    const {preview}=globe;
    const intervals=globeHistoryMonths(month,viewIndex.readIndex.records,physicalCatalog.waterObjects.timelineRecords,
      {lifetimes:physicalCatalog.waterObjects.builtinLakeStarts??[],geometryBindings:physicalCatalog.neutralLandPeriods??[]});
    const identity=hash(cacheKey);
    preview.developmentHistory={...preview.developmentHistory,identity,intervals};
    cache.startups.set(projectId,{identity,intervals,keys:preview.developmentHistory.keys,physical:preview.physical.identity,
      base:preview.countrySlots.map(row=>globeTerritoryKey(row.id,row.geometry))});
  }
  if(project===mapProject&&!selection?.include)worldGlobe=globe;
  countryBoundarySeed={...prepared.spec,territorialCatalogSha256:territorial.sha256,worldCatalogSha256:projectCatalogs.world.sha256};
  generated(prepared.spec.url,prepared.bytes,'viewer');
  const coreRead=buildCoreReadPackets(viewIndex,territorial.sha256,(path,bytes)=>{
    generated(path,bytes,'viewer');
    globeAssetPaths.add(path);
  },mapReuse);
  globePreview={...globe.preview,coreRead,moduleUrl:'assets/vendor/three/three.module.js'};
  historyBounds=globe.historyBounds;
  for(const [path,bytes] of globe.assets)generated(path,bytes,'viewer');
  for(const path of [...globe.assets.keys(),prepared.spec.url])globeAssetPaths.add(path);
  if(mapEntry.key)mapEntries.set(projectId,mapEntry);
 }
 const dataRevision='data-'+hash(JSON.stringify([projectId,project.resources,
   metadataPaths.map(path=>[path,catalogInputs[path].sha256])])).slice(0,32);
 const bytes=Buffer.from(source),url='assets/data/projects/'+projectId+'/manifest.json';
 generated(url,bytes,'viewer');
 globeAssetPaths.add(url);
 const mapProjectManifest={url,encoding:'identity',compressedBytes:bytes.length,decodedBytes:bytes.length,sha256:hash(bytes)};
 return {mapProject:project,mapProjectManifest,projectCatalogs,dataRevision,
   ...countryBoundarySeed?{countryBoundarySeed}:{},...globePreview?{globePreview,historyBounds}:{},...globeAnalytic?{globeAnalytic,historyBounds}:{}};
 }
 if(!mapOnly&&resourceProfile!=='test-fixture'&&!developmentMapCache?.historyRequest){
   for(const path of ['build/three.module.js','build/three.core.js','LICENSE'])
     generated('assets/vendor/three/'+path.replace(/^build\//,''),readFileSync(resolve(root,'node_modules/three',path)),'viewer');
 }
 if(ready){
   progress('reuse completed map');
   for(const [path,bytes] of ready.files){
     if(!(path.startsWith('assets/data/')||path.startsWith('assets/world-geometry/'))||path.includes('..'))throw Error('Unexpected map output '+path);
     generated(path,bytes,'viewer');
     globeAssetPaths.add(path);
   }
   relatedTerritorialCatalogs.push(...ready.relatedTerritorialCatalogs);
 }
 const primary=ready?.primary??await prepareView(mapProject,projectSource);
 if(developmentMapCache?.historyRequest){
   const {project}=developmentMapCache.historyRequest;
   if(project===projectId)return primary;
   if(!mapProject.relatedProjects.includes(project))throw Error('Unknown development project');
   const source=sourceText(mapProjectManifestSourcePath(project));
   const dated=await prepareView(validateMapProjectManifest(JSON.parse(source)),source);
   for(const [path,bytes] of worldGlobe.assets)if(!dated.assets.has(path))dated.assets.set(path,bytes);
   return dated;
 }
 const {dataRevision,globePreview,globeAnalytic}=primary;
 const projectChoices=ready?.projectChoices??[{projectId,name:mapProject.name}];
 for(const id of mapProject.relatedProjects??[]){
   const source=sourceText(mapProjectManifestSourcePath(id)),project=validateMapProjectManifest(JSON.parse(source));
   if(project.projectId!==id||MAP_PROJECT_ROLES.some(role=>role!=='territorial'&&mapProjectResourcePath(project,role)!==resource(role)))
     throw Error('Related map must share the base map catalogs: '+id);
   if(developmentMapCache?.requested&&!developmentMapCache.requested.has(id)){
     projectChoices.push({projectId:id,name:project.name});
     continue;
   }
   if(ready)continue;
   const view=await prepareView(project,source);
   relatedTerritorialCatalogs.push(view.projectCatalogs.territorial.catalog);
   const bytes=Buffer.from(JSON.stringify(view)),sha256=hash(bytes);
   const url='assets/data/projects/'+id+'/view-'+sha256+'.json';
   generated(url,bytes,'viewer');
   globeAssetPaths.add(url);
   projectChoices.push({projectId:id,name:project.name,spec:{url,sha256,encoding:'identity',
     compressedBytes:bytes.length,decodedBytes:bytes.length}});
 }
 if(pagesMapReuse&&!ready&&!historicRolePreviewDay&&!historicRolePreviewRange)pagesMapReuse.put('pages',projectId,{mode:pagesMode,primary,projectChoices,relatedTerritorialCatalogs,
   files:new Map([...globeAssetPaths].map(path=>[path,assets.get(path).bytes]))});
 let externalData;
 if(externalRuntimeData||mapOnly){
   if(!pinned)throw Error('External runtime data requires the pinned archive index');
   const selected=collectRuntimeDataAssets({availablePaths:dataPaths,entryPaths:viewerDataEntryPaths,projectManifest:mapProject,
     relatedTerritorialCatalogs,preparedMeshesCurrent:primary.projectCatalogs.preparedMeshes.current,readManifest:path=>JSON.parse(readPinnedData(path))});
   if(mapOnly){
     for(const path of globeAssetPaths)selected.add(path);
     return {assets,viewerPaths:selected,buildMeta:{...primary,projectChoices,dataCommit:pinned.revision}};
   }
   const files=Object.fromEntries([...selected].sort().map(path=>{
     const entry=pinned.index.files[path];
     if(!entry)throw Error('Missing pinned archive entry: '+path);
     return [path,{stored:entry.stored,encoding:entry.encoding,bytes:entry.bytes,sha256:entry.sha256}];
   }));
   const hydro=catalogInputs[resource('lakes')].value,hydroBase=resource('lakes').replace(/[^/]+$/,'');
   if(hydro.container){
     const entry=files[hydroBase+hydro.container.url];
     if(!entry||entry.encoding!=='identity')throw Error('External hydro container must have identity storage');
     const segments=[hydro.index,hydro.metadata?.core,hydro.metadata?.detail,...hydro.shards].filter(Boolean);
     entry.segments=segments.map(({offset,bytes,sha256,url})=>{
       if(url!==hydro.container.url||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(bytes)||bytes<1
          ||offset+bytes>entry.bytes||!/^[a-f0-9]{64}$/.test(sha256||''))throw Error('Invalid external hydro segment');
       return {offset,bytes,sha256};
     });
   }
   externalData={revision:pinned.revision,files};
 }
 // The generated metadata carries one project manifest and one compact
 // integrity receipt per role. No duplicate world/water catalog is
 // expanded into process-global build metadata.
 const packedRuntimeData={};
 const catalogReceipts=new Map(Object.values(primary.projectCatalogs).map(receipt=>[receipt.catalog,receipt]));
 if(pagesTransport&&!externalRuntimeData)for(const {spec} of projectChoices){
   if(!spec)continue;
   const view=JSON.parse(assets.get(spec.url).bytes.toString('utf8'));
   for(const receipt of Object.values(view.projectCatalogs))catalogReceipts.set(receipt.catalog,receipt);
 }
 if(pagesTransport&&!externalRuntimeData)for(const [path,receipt] of catalogReceipts){
   if(receipt.bytes<1_000_000||!path.endsWith('.json'))continue;
   const original=readPinnedData(path),stored=gzipSync(original,{level:9}),sha256=hash(stored);
   if(hash(original)!==receipt.sha256||original.length!==receipt.bytes)throw Error('Pinned catalog changed: '+path);
   if(stored.length>=original.length)continue;
   const url=path+'.'+sha256+'.gz';
   generated(url,stored,'viewer');
   packedRuntimeData[path]={url,sha256,bytes:stored.length,decodedSha256:receipt.sha256,decodedBytes:receipt.bytes};
 }
 const buildMeta={...(Object.keys(packedRuntimeData).length?{packedRuntimeData}:{}),...(mapChannel?{mapChannel:true}:{}),appVersion,buildId,assetRevision,dataRevision,sourceCommit,dataCommit:pinned?.revision||null,...resourceProfile?{resourceProfile}:{},
   ...(externalData?{externalRuntimeData:externalData}:{}),
   ...primary,projectChoices,workerAssets};
 generated('assets/js/build-meta.js','// Generated product identity.\nglobalThis.PANDOLAB_BUILD_META = Object.freeze('+JSON.stringify(buildMeta,null,pagesTransport?0:2)+');\n');
 progress("viewer bundle and asset graph");
 const templates=renderProductHtml(sourceText);
 const moduleImports=paths=>Object.fromEntries([...paths].filter(p=>p.startsWith('assets/js/')&&p.endsWith('.js')).map(p=>['./'+p,'./'+p+'?v='+encodeURIComponent(assetRevision)]));
 const render=(template,imports,preloads)=>{
  let html=template.replaceAll('{{assetRevision}}',assetRevision).replace(/(\bdata-app-version=")[^"]+(")/,'$1'+appVersion+'$2');
  html=html.replace(/(\b(?:href|src)="[^"]*assets\/[^"?]+)(?:\?v=[^"]*)?(")/g,(_,start,end)=>/\.woff2$/.test(start)?start+end:start+'?v='+assetRevision+end);
  const importMap='<script id="pandolab-module-import-map" type="importmap">\n'+JSON.stringify({imports},null,2)+'\n</script>\n'+viewerModulePreloads(imports,globePreview??globeAnalytic,preloads);
  return /<script\b[^>]*id="pandolab-module-import-map"[^>]*>[\s\S]*?<\/script>/.test(html)?html.replace(/<script\b[^>]*id="pandolab-module-import-map"[^>]*>[\s\S]*?<\/script>/,()=>importMap):html.replace(/(?=<script\b)/,importMap+'\n');
 };
 generated('index.html',render(templates.web,moduleImports(assets.keys())),'viewer');generated('.nojekyll','', 'viewer');
 const viewerPaths=await collectViewerAssets({root,availablePaths:[...assets.keys(),...dataPaths],readSource:read,workerAssets,runtimeDependencyMap,relatedTerritorialCatalogs});
 const preloadEntries=['assets/js/viewer.js','assets/js/modules/viewer-composition.js'];
 // Preserve independently addressable storage and inspector modules. The
 // inspector graph is loaded only on demand by the verified Viewer.
 const entries=[...preloadEntries,...['browser-project-storage','viewer-inspector-controller','viewer-review-panel','viewer-history-shapes']
   .map(name=>'assets/js/modules/'+name+'.js').filter(path=>viewerPaths.has(path))];
 const {files,preloads}=await bundleFrontendModules({root,entries,preloadEntries,readSource:read,accept:path=>viewerPaths.has(path)});
 // The audit walked the Worker host too. Only its verified, immutable
 // bundled copies are executable in the product.
 for(const path of viewerPaths)if(path.startsWith('assets/js/modules/')||path.startsWith('assets/js/workers/'))viewerPaths.delete(path);
 for(const [path,bytes] of files){generated(path,bytes,'viewer');viewerPaths.add(path);}
 preloads.delete('assets/js/viewer.js');
 for(const path of globeAssetPaths)viewerPaths.add(path);
 for(const [path,entry] of Object.entries(packedRuntimeData)){viewerPaths.delete(path);viewerPaths.add(entry.url);}
 const html={viewer:render(templates.web,moduleImports(viewerPaths),preloads)};
 generated('index.html',html.viewer,'viewer');
 // Parallel workers and cached bands can emit the same files in different orders.
 const outputs=[...assets.keys()].sort().map(path=>[path,hash(assets.get(path).bytes)]);
 const sourceSha256=hash(JSON.stringify({sourceCommit,appVersion,dataRevision,sources:sourceInputs.sort((a,b)=>a.sourcePath.localeCompare(b.sourcePath)),outputs}));
 if(developmentMapCache&&mapEntries.size){
  if(libraryConfig(root).revision!==expectedCheckoutPin)throw Error('Map pin changed during preparation');
  for(const [id,entry] of generatedMaps)developmentMapCache.disk.write(id,entry);
  developmentMapCache.entries=mapEntries;
 }
 topology?.commit();
 progress('snapshot ready');
 return{root,sourceCommit,sourceSha256,dataRevision,dataCommit:pinned?.revision||null,assets,index,viewerPaths,html,buildMeta,sourceInputs,readPinnedRuntimeAsset:readPinnedData};
}
