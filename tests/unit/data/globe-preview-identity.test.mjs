import {developmentMapDisk} from '../../../scripts/lib/development-map-cache.mjs';
import {createMapBuildReuse,trimDevelopmentMapRecords} from '../../../scripts/lib/map-build-reuse.mjs';
import {publishedPagesFiles} from '../../../scripts/lib/pages-file-receipts.mjs';
import {partitionGlobeSpatialCatalog,describeGlobeTerritorialChunks,selectGlobeSpatialPages,collectGlobeSpatialPages} from '../../../src/rendering/globe-spatial-catalog.js';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {existsSync,lstatSync,mkdtempSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {finalizeWebPages,readCommittedPagesSources,stageViewerPayload,readArchiveTransfers} from '../../../tools/build/stage-monorepo-pages.mjs';
import {buildFrontendSnapshot} from '../../../scripts/lib/frontend-build.mjs';
import {contentAddress,WORLD_BUNDLE_ROLES} from '../../../src/data/world-bundle-manifest.js';
import {verifyGlobePreviewIdentity} from '../../../tools/checks/verify-pages-identity.mjs';
import {verifyPagesDeployment} from '../../../tools/checks/verify-pages-deployment.mjs';
import {partitionGlobeHistoryCatalog,selectGlobeHistoryPages,collectGlobeHistoryPages,validateGlobeHistoryDirectory} from '../../../src/rendering/globe-history-catalog.js';
import {partitionGlobePhysicalCatalog,collectGlobePhysicalPages,validateGlobePhysicalCatalog} from '../../../src/rendering/globe-physical-catalog.js';
import {buildGlobeCatalogPacks,withGlobeMeshPacks} from '../../../scripts/lib/globe-catalog-packs.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceRoot=new URL('../../../',import.meta.url);

test('development map records retire old cache entries across restarts', async t=>{
 const output=mkdtempSync(join(tmpdir(),'pando-map-records-'));
 t.after(()=>{
  for(const name of readdirSync(output)){
   const path=join(output,name);
   if(lstatSync(path).isDirectory()){for(const file of readdirSync(path))unlinkSync(join(path,file));rmdirSync(path);}
   else unlinkSync(path);
  }
  rmdirSync(output);
 });
 const cache=createMapBuildReuse({output,local:true,localBudget:{bytes:1024,files:2},log:()=>{}});
 const scope=cache.scope('map');
 for(let i=0;i<5;i++)scope.put('mesh',[i],{i});
 writeFileSync(join(output,'original.txt'),'keep');
 cache.close();
 const current=trimDevelopmentMapRecords(output,{bytes:1024,files:2});
 assert.equal(current.files,2);
 assert.ok(current.bytes<=1024);
 assert.equal(readFileSync(join(output,'original.txt'),'utf8'),'keep');
 const reopened=createMapBuildReuse({output,local:true,localBudget:{bytes:1024,files:2},log:()=>{}});
 const retained=Array.from({length:5},(_,i)=>reopened.scope('map').get('mesh',[i])).filter(Boolean);
 assert.equal(retained.length,2);
 reopened.close();
 const partial=createMapBuildReuse({output,local:true,localBudget:{bytes:1024,files:2},log:()=>{}});
 const records=partial.scope('map');
 records.retain('mesh',[retained[0].i]);
 records.put('mesh',[5],{i:5});
 assert.deepEqual(records.get('mesh',[retained[0].i]),retained[0]);
 assert.equal(records.get('mesh',[retained[1].i]),undefined);
 partial.close();
 const publish=()=>createMapBuildReuse({output,local:true,retainBase:true,log:()=>{}});
 const first=publish();
 await first.scope('map').checkpoint('globe-base',['world'],()=>({countries:4}));
 first.close();
 const next=publish();
 try{
  const base=await next.scope('map').checkpoint('globe-base',['world'],()=>assert.fail('unchanged base regenerated'));
  assert.equal(base.countries,4);
 }finally{next.close();}
});

test('development snapshot survives restart and rejects stale or damaged map bytes',()=>{
 const root=mkdtempSync(join(tmpdir(),'pando-map-'));
 const directory=join(root,'.library-data','development-map');
 const open=()=>developmentMapDisk(root,()=>{},4096);
 const entry={key:'pin-month-recipe',prepared:{},globe:{preview:{},
   assets:new Map([['tile',Buffer.from('world')]]),landSurface:{coastLand:new Map(),prepare(){}}}};
 try{
  open().write('world',entry);
  const hit=open().read('world',entry.key);
  assert.deepEqual(hit.globe.assets,entry.globe.assets);
  assert.ok(hit.globe.landSurface.coastLand instanceof Map);
  assert.equal(open().read('world','changed'),undefined);
  const filename=readdirSync(directory).find(n=>n.endsWith('.bin'));
  const path=join(directory,filename),bytes=readFileSync(path);
  bytes[bytes.length-1]^=1;
  writeFileSync(path,bytes);
  assert.equal(open().read('world',entry.key),undefined);
  open().write('world',{...entry,key:'changed'});
  assert.equal(open().read('world','changed').key,'changed');
  open().write('second',entry);
  assert.equal(open().read('world','changed'),undefined);
  assert.equal(open().read('second',entry.key).key,entry.key);
 }finally{
  for(const name of readdirSync(directory))unlinkSync(join(directory,name));
  rmdirSync(directory);rmdirSync(dirname(directory));rmdirSync(root);
 }
});

test('frontend refresh rejects tampered Core files while the manifest is unchanged',async()=>{
 const project=JSON.parse(readFileSync(new URL('projects/default-world/manifest.json',sourceRoot)));
 // The empty Core-integrity fixture has no regional membership or secondary project.
 delete project.resources.territorial.selection;
 delete project.relatedProjects;
 const sha='a'.repeat(64),hydro=project.resources.lakes.catalog.replace(/[^/]+$/,'hydro.bin');
 const land=project.resources.physicalLand.catalog.replace(/[^/]+$/,'land.json');
 const catalogs={
  world:{schema:'pandolab-world-bundle',schemaVersion:1,assets:{}},
  territorial:{schema:'pandolab-builtin-world',schemaVersion:2,storageLayout:'descriptor-geometries-v1',entities:[],geometryAssets:[]},
  lakes:{schema:'pandolab-water-shards-v5',version:'fixture',container:{url:hydro},shards:[]},
  places:{shards:{},padding:'x'.repeat(1_010_000)},placeLifetimes:{schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,entries:[]},
  physicalLand:{schema:'pando-physical-land-v3',sourceSha256:sha,asset:{sha256:sha,url:land}},
  preparedMeshes:{schema:'pandolab-prepared-polygon-meshes',schemaVersion:2,meshes:{},inputHashes:{}},
 };
 const data=new Map(Object.entries(catalogs).map(([role,value])=>[project.resources[role].catalog,Buffer.from(JSON.stringify(value))]));
 const ready=new Map();
 const pagesMapReuse={get:(kind,key)=>ready.get(key),put:(kind,key,value)=>ready.set(key,structuredClone(value))};
 const build=(pathToCorrupt,pagesTransport=false)=>buildFrontendSnapshot({pagesMapReuse,pagesTransport,resourceProfile:'test-fixture',dataPaths:[...data.keys(),hydro,land],
  readPinnedData:path=>data.get(path),readSourceBytes:path=>{
   if(path==='projects/default-world/manifest.json')return Buffer.from(JSON.stringify(project));
   const bytes=readFileSync(new URL(path,sourceRoot));
   if(path===pathToCorrupt)bytes[bytes.length-1]^=1;
   return bytes;
  }});
 const initial=await build();
 assert.ok(ready.has('default-world'));
 const repeat=await build();
 assert.deepEqual(repeat.buildMeta,initial.buildMeta);
 assert.deepEqual(repeat.viewerPaths,initial.viewerPaths);
 const compressed=await build(undefined,true),places=project.resources.places.catalog;
 const packed=compressed.buildMeta.packedRuntimeData[places];
 assert.ok(packed);
 assert.equal(compressed.viewerPaths.has(places),false);
 assert.equal(compressed.viewerPaths.has(packed.url),true);
 assert.equal(packed.decodedSha256,digest(data.get(places)));
 assert.deepEqual(compressed.buildMeta.projectCatalogs,initial.buildMeta.projectCatalogs);

 for(const name of ['pandolab-core.js','pandolab-core.wasm']){
  const path='assets/wasm/'+name;
  assert.ok(initial.assets.has(path));
  await assert.rejects(build(path),{code:'PL-CORE-WASM-INTEGRITY'});
 }
});

test('Pages reads only missing library bytes after restart and repairs corrupt records',t=>{
 const tmp=mkdtempSync(join(tmpdir(),'pando-page-transfer-'));
 const dirs=[];
 t.after(()=>{
  for(const dir of dirs){
   for(const name of ['index.json','records.bin'])if(existsSync(join(dir,name)))unlinkSync(join(dir,name));
   rmdirSync(dir);
  }
  rmdirSync(tmp);
 });
 function run(value,expected){
  const previous=dirs.at(-1),output=join(tmp,String(dirs.length));
  dirs.push(output);
  const store=createMapBuildReuse({previous,output,log:()=>{}});
  const cells=new Map([['a','original'],['b',value],['c','original']]);
  const entries=new Map([...cells].map(([key,b])=>[key,{sha256:digest(b),bytes:b.length}]));
  const requested=[];
  try{
   const batch=readArchiveTransfers(entries,paths=>{
    requested.push(...paths);
    return new Map(paths.map(p=>[p,Buffer.from(cells.get(p))]));
   },store.scope('bytes'));
   for(const [name,content] of cells)assert.equal(batch.read(name).toString(),content);
   assert.deepEqual(requested,expected);
   store.finish();
   return store.stats().operations['pages-library-bytes'];
  }finally{store.close();}
 }
 run('before',['a','b']);
 const changed=run('after',['b']);
 assert.equal(changed.reused,1);assert.equal(changed.inputChanged,1);
 const file=join(dirs.at(-1),'records.bin'),bytes=readFileSync(file);
 bytes[0]^=1;writeFileSync(file,bytes);
 const fixed=run('after',['b']);
 assert.equal(fixed.rejected,1);
 assert.equal(run('after',[]).reused,2);
});

test('Pages staging uses the archive receipt and rejects a same-sized working payload',()=>{
 const root=mkdtempSync(join(tmpdir(),'pando-pages-pin-')),stage=join(root,'site'),manifest=join(root,'receipt.json');
 const project=JSON.parse(readFileSync(new URL('projects/default-world/manifest.json',sourceRoot)));
 const sha='a'.repeat(64),places=project.resources.places.catalog;
 const world={schema:'pandolab-world-bundle',schemaVersion:1,source:{url:'source.json',sha256:sha,countryCount:1},
  defaultClassification:{countries:{}},derivation:{coordinateCount:4,meshAlgorithmRevision:6},
  assets:Object.fromEntries(Object.entries(WORLD_BUNDLE_ROLES).map(([role,[,,encoding]])=>[role,{
   sha256:sha,url:contentAddress(role,sha),encoding,compressedBytes:32,decodedBytes:32,header:Array(8).fill(0),
  }]))};
 const mapProjectManifest={url:'assets/data/projects/default-world/manifest.json'};
 const paths=['index.html','.nojekyll',mapProjectManifest.url,...Object.values(project.resources).map(row=>row.catalog)];
 const assets=new Map(paths.filter(path=>path!==places).map(path=>[path,{bytes:Buffer.from(path)}]));
 const snapshot={assets,viewerPaths:new Set(paths),sourceSha256:sha,buildMeta:{mapProject:project,mapProjectManifest,
  projectCatalogs:{preparedMeshes:{current:false}}},readPinnedRuntimeAsset:path=>path===project.resources.world.catalog?JSON.stringify(world):'{}'};
 const base=Buffer.from('pinned'),local=Buffer.from('edited');
 const library={repository:'fixture/Data',revision:'a'.repeat(40),
  index:{files:{[places]:{bytes:base.length,sha256:digest(base)}}},files:{[places]:{bytes:local.length,sha256:digest(local)}}};
 const previous=join(root,'previous');
 const previousEvidence=join(previous,'pages-evidence.json'),previousLive=join(previous,'live.json');
 try {
  assert.throws(()=>stageViewerPayload(snapshot,library,stage,manifest,{sourceCommit:'b'.repeat(40),readLibraryAsset:()=>local}),/Pinned library transfer mismatch/);
  // A gzip receipt cannot replace the immutable archive's decoded identity.
  const raw=Buffer.from('pinned'.repeat(1024)),bad=Buffer.from('edited'.repeat(1024)),stored=gzipSync(bad);
  const packedPath=places+'.'+digest(stored)+'.gz';
  const packedSnapshot={...snapshot,assets:new Map([...assets,[packedPath,{bytes:stored}]]),
   viewerPaths:new Set(paths.map(path=>path===places?packedPath:path)),buildMeta:{...snapshot.buildMeta,
    packedRuntimeData:{[places]:{url:packedPath,bytes:stored.length,sha256:digest(stored),decodedBytes:raw.length,decodedSha256:digest(raw)}}}};
  const pinnedLibrary={...library,index:{files:{[places]:{bytes:raw.length,sha256:digest(raw)}}}};
  assert.throws(()=>stageViewerPayload(packedSnapshot,pinnedLibrary,stage,manifest,{sourceCommit:'b'.repeat(40)}),/Packed catalog decoding differs from pinned library/);

  mkdirSync(previous);
  const priorFiles=paths.map(path=>{
   const bytes=path===places?local:assets.get(path).bytes;
   return {path,bytes:bytes.length,sha256:digest(bytes)};
  });
  priorFiles.push({path:'assets/data/no-longer-published.json',bytes:0,sha256:digest(Buffer.alloc(0))});
  const prior={schema:'pando-web-pages-staging',productMode:'viewer',projectId:project.projectId,
   sourceCommit:'c'.repeat(40),dataCommit:'d'.repeat(40),dataRepository:library.repository,
   files:priorFiles,fileCount:priorFiles.length};
  writeFileSync(previousEvidence,JSON.stringify(prior));
  writeFileSync(previousLive,JSON.stringify({sourceCommit:prior.sourceCommit,dataCommit:'e'.repeat(40),checkedFiles:2}));
  assert.equal(publishedPagesFiles(previous,library.repository,project.projectId),null);
  writeFileSync(previousLive,JSON.stringify({sourceCommit:prior.sourceCommit,dataCommit:prior.dataCommit,checkedFiles:2}));
  const result=stageViewerPayload(snapshot,library,stage,manifest,{
   sourceCommit:'b'.repeat(40),readLibraryAsset:()=>base,previousDeployment:previous,
  });
  assert.equal(result.files.find(row=>row.path===places).sha256,digest(base));
  assert.deepEqual(result.transferScope,{previousCommit:prior.sourceCommit,checked:1,reused:paths.length-1,removed:1});
  assert.deepEqual(result.files.filter(file=>!file.stagedIdentity).map(file=>file.path),[places]);
  assert.equal(finalizeWebPages(stage,manifest).fileCount,paths.length);
  writeFileSync(join(stage,places),local);
  assert.throws(()=>finalizeWebPages(stage,manifest),/Changed Pages artifact file: .*places/);
  writeFileSync(join(stage,places),base);
  writeFileSync(join(stage,'index.html'),'changed!!!');
  assert.throws(()=>finalizeWebPages(stage,manifest),/Changed Pages artifact file: index.html/);
 }finally{
  for(const path of paths)try{unlinkSync(join(stage,path));}catch(error){if(error.code!=='ENOENT')throw error;}
  const directories=[...new Set(paths.flatMap(path=>{
   const parts=path.split('/');return parts.slice(0,-1).map((_,i)=>parts.slice(0,i+1).join('/'));
  }))].sort((a,b)=>b.length-a.length);
  for(const folder of [...directories,''])try{rmdirSync(join(stage,folder));}catch(error){if(error.code!=='ENOENT')throw error;}
  try{unlinkSync(manifest);}catch(error){if(error.code!=='ENOENT')throw error;}
  for(const file of [previousEvidence,previousLive])if(existsSync(file))unlinkSync(file);
  if(existsSync(previous))rmdirSync(previous);
  rmdirSync(root);
 }
});

test('Pages public verification retries only the changed lake on 503 and checks its bytes',async()=>{
 const sourceCommit='a'.repeat(40),dataCommit='b'.repeat(40);
 const lake='assets/data/hydro/changed-lake.bin',country='assets/data/country/unchanged-country.bin';
 const bytes=new Map([
  ['index.html','same HTML'],['assets/js/build-meta.js',`Object.freeze(${JSON.stringify({sourceCommit,dataCommit,dataRevision:'fixture'})});`],
  [lake,'new lake'],[country,'same country'],['.nojekyll',''],
 ]);
 const files=[...bytes].map(([path,body])=>({path,bytes:Buffer.byteLength(body),sha256:digest(Buffer.from(body)),
  ...([country,'index.html'].includes(path)?{stagedIdentity:'fixture'}:{})}));
 const evidence={schema:'pando-web-pages-staging',sourceCommit,dataCommit,files,transferScope:{previousCommit:'c'.repeat(40)}};
 const requested=[];
 const verify=()=>verifyPagesDeployment({baseUrl:'https://viewer.invalid/',evidence,fetchFn:async url=>{
  const path=url.pathname.slice(1);
  requested.push(path);
  if(path===lake && requested.length===2)return new Response(null,{status:503});
  return new Response(bytes.get(path));
 }});
 assert.equal((await verify()).checkedFiles,2);
 assert.deepEqual(requested,['assets/js/build-meta.js',lake,lake]);
 bytes.set(lake,'old lake');
 await assert.rejects(verify(),/Deployment asset mismatch.*changed-lake/);
});

test('Pages source closure refuses a dirty transitive generator outside scripts',async()=>{
 const root=mkdtempSync(join(tmpdir(),'pando-pages-source-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'pipe'});
 const stage='scripts/lib/stage-fixture.mjs',tool='tools/build/fixture.mjs',leaf='tools/data/geometry-fixture.mjs';
 const paths={
  'scripts/lib/frontend-layout.mjs':'export {};\n',
  [stage]:"export const generate=()=>import('../../"+tool+"');\n",
  [tool]:"export {source} from '../data/geometry-fixture.mjs';\n",
  [leaf]:"export const source='committed';\n",
 };
 try {
  // Keep Git metadata under the already verified temporary checkout root.
  git('init','--quiet','--separate-git-dir',join(root,'repository.git'));
  for(const [path,value] of Object.entries(paths)){
   mkdirSync(dirname(join(root,path)),{recursive:true});
   writeFileSync(join(root,path),value);
  }
  git('add','--',...Object.keys(paths));
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','--quiet','-m','Pages source fixture');
  await assert.doesNotReject(readCommittedPagesSources(root,[stage]));
  writeFileSync(join(root,leaf),paths[leaf].replace('committed','untracked'));
  await assert.rejects(readCommittedPagesSources(root,[stage]),/Committed frontend source changed.*geometry-fixture\.mjs/);
 }finally{
  const checked=realpathSync(root);
  assert.equal(dirname(checked),realpathSync(tmpdir()));
  function remove(path){
   if(lstatSync(path).isDirectory()){
    for(const name of readdirSync(path))remove(join(path,name));
    rmdirSync(path);
   }else unlinkSync(path);
  }
  remove(checked);
 }
});

test('Pages finalization keeps the original file receipt and rejects mixed output', () => {
 const root=mkdtempSync(join(tmpdir(),'pando-pages-files-')),stage=join(root,'site');
 mkdirSync(stage);
 const manifest=join(root,'receipt.json'),html=join(stage,'index.html'),css=join(stage,'ui.css'),extra=join(stage,'extra.css');
 const files=[['index.html','map'],['ui.css','style']].map(([path,value])=>{
  writeFileSync(join(stage,path),value);
  return {path,bytes:value.length,sha256:createHash('sha256').update(value).digest('hex')};
 });
 const original=JSON.stringify({schema:'pando-web-pages-staging',files,fileCount:2,bytes:8});
 writeFileSync(manifest,original);
 try {
  assert.equal(finalizeWebPages(stage,manifest).fileCount,2);
  assert.equal(readFileSync(manifest,'utf8'),original);
  writeFileSync(html,'old');
  assert.throws(()=>finalizeWebPages(stage,manifest),/changed.*index\.html/i);
  writeFileSync(html,'map');
  unlinkSync(css);
  assert.throws(()=>finalizeWebPages(stage,manifest),/missing.*ui\.css/i);
  writeFileSync(css,'style');
  writeFileSync(extra,'new');
  assert.throws(()=>finalizeWebPages(stage,manifest),/unexpected.*extra\.css/i);
 } finally {
  for(const path of [html,css,extra,manifest])try {unlinkSync(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  rmdirSync(stage);
  rmdirSync(root);
 }
});

function fixture(){
 const files=new Map(),bytes=new Map();
 const emit=(value,directory='')=>{
  const decoded=Buffer.from(JSON.stringify(value)),compressed=gzipSync(decoded);
  const sha256=createHash('sha256').update(compressed).digest('hex');
  const url='assets/data/globe-preview/'+directory+'sha256-'+sha256+'.bin.gz';
  const spec={url,sha256,encoding:'gzip',compressedBytes:compressed.length,decodedBytes:decoded.length};
  files.set(url,{sha256,bytes:compressed.length});bytes.set(url,compressed);return spec;
 };
 const chunk=id=>({spec:id.endsWith('border')?{...emit(id),ownerRuns:[1,0]}:emit(id),bounds:[-1,-1,-1,1,1,1]});
 const physical=identity=>({identity,waters:[{id:'water',chunks:[chunk(identity+'-water')]}],lakes:[{minZoom:2,chunks:[chunk(identity+'-lake')]}]});
 const history={historicalCountries:[{count:3,label:{coordinate:[12,55],area:.02,groupAreaKm2:4,groupWidthKm:3},
  countryChunks:[chunk('dated-country')]}],
  historicalBorders:[{chunks:[chunk('dated-border')]}],physicalContexts:[physical('dated')],
  history:{version:2,stride:32,rows:[]},historyTimeline:[]};
 const basePhysical=physical('current');
 const baseTerritory={countryChunks:[chunk('country')],borderChunks:[chunk('border')]};
 const globe={countrySlots:[],borderOwners:[[1,0]],
  graticule:emit('grid'),hydroMetadata:emit('hydro'),physical:null,historySlotCount:1};
 function publishHistory(reserveMeshPack){
  for(const path of files.keys())if(path.includes('/catalog/')||path.includes('/countries/packs/')){files.delete(path);bytes.delete(path);}
  const physicalDirectory=context=>{
   const result=partitionGlobePhysicalCatalog(context,history.lodVersion,value=>emit(value,'catalog/physical/'));
   result.catalog=withGlobeMeshPacks(result.catalog,bytes,undefined,undefined,reserveMeshPack);
   return result;
  };
  globe.physical=physicalDirectory(basePhysical);
  globe.territorialCatalog=withGlobeMeshPacks(partitionGlobeSpatialCatalog(describeGlobeTerritorialChunks(baseTerritory,history.lodVersion),history.lodVersion,
   value=>emit(value,'catalog/territorial/')),bytes,undefined,undefined,reserveMeshPack);
  const directory=partitionGlobeHistoryCatalog({...history,physicalContexts:history.physicalContexts.map(physicalDirectory)},value=>emit(value,'catalog/pages/'));
  const root={...withGlobeMeshPacks(directory,bytes,[{slots:[globe.countrySlots.length],borders:[0]}],globe.countrySlots.length,reserveMeshPack),
   history:history.history,historyTimeline:history.historyTimeline};
  for(const catalog of [globe.territorialCatalog,globe.physical.catalog,root,...root.physicalContexts.map(row=>row.catalog)]){
   for(const spec of catalog.meshPacks??[]){
    const data=bytes.get(spec.url);
    files.set(spec.url,{sha256:digest(data),bytes:data.length});
   }
  }
  globe.historyCatalog=emit(root,'catalog/');return root;
 }
 {
  history.lodVersion=globe.lodVersion=1;
  const family=rows=>rows.flatMap(row=>[0,1,2].map(lod=>({...row,lod})));
  for(const key of Object.keys(baseTerritory))baseTerritory[key]=family(baseTerritory[key]);
  for(const context of [basePhysical,...history.physicalContexts])for(const row of [...context.waters,...context.lakes])row.chunks=family(row.chunks);
  for(const row of history.historicalCountries)row.countryChunks=family(row.countryChunks);
  for(const row of history.historicalBorders)row.chunks=family(row.chunks);
 }
 publishHistory();
 return {globe,history,basePhysical,baseTerritory,files,bytes,publishHistory,verify:()=>verifyGlobePreviewIdentity(globe,files,path=>bytes.get(path))};
}

test('Pages identity traverses current and historical spatial assets',()=>{
 const f=fixture();
 assert.equal(f.verify(),f.files.size);
 f.files.delete(f.history.physicalContexts[0].lakes[0].chunks[0].spec.url);
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('Pages identity verifies coarse catalog pack slices without replacing descriptor pages',()=>{
 const f=fixture();
 const base=f.baseTerritory.countryChunks[0];
 base.bounds=[.8,.8,.8,1,1,1];
 f.baseTerritory.countryChunks.push({...base,bounds:[-1,-1,-1,-.8,-.8,-.8]});
 f.baseTerritory.countryChunks.push({...base,spec:f.history.historicalCountries[0].countryChunks[0].spec});
 f.history.historicalCountries[0].countryChunks.push(base);
 f.basePhysical.lakes[0].chunks.push(base);
 const root=f.publishHistory();
 const [historyPack]=root.meshPacks,[lakePack]=f.globe.physical.catalog.meshPacks;
 assert.ok(historyPack.members.includes(base.spec.sha256)&&lakePack.members.includes(base.spec.sha256));
 const meshBytes=f.bytes.get(historyPack.url);
 const packs=buildGlobeCatalogPacks(f.globe.territorialCatalog,f.globe.physical.catalog,f.bytes);
 assert.equal(packs.length,2);
 const [pack]=packs;
 f.globe.startupCatalogPacks=packs;
 for(const item of packs)f.files.set(item.url,{sha256:item.sha256,bytes:f.bytes.get(item.url).length});
 assert.equal(f.verify(),f.files.size);
 meshBytes[0]^=1;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 meshBytes[0]^=1;
 pack.members.reverse();
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('bounded mesh transport drops only duplicate transport packs, not historical pages or native packets',()=>{
 const f=fixture();
 const base=f.baseTerritory.countryChunks[0],historic=f.history.historicalCountries[0].countryChunks[0];
 f.baseTerritory.countryChunks.push({...base,spec:historic.spec});
 f.basePhysical.lakes[0].chunks.push(base);
 f.history.historicalCountries[0].countryChunks.push(base);
 const full=f.publishHistory();
 assert.ok(full.meshPacks.length);
 const packets=[...f.files].filter(([url])=>!url.includes('/catalog/')&&!url.includes('/countries/packs/'));
 const fullPages=full.pages.map(row=>row.spec.sha256);
 let requests=0;
 const reduced=f.publishHistory(()=>(requests++,false));
 assert.ok(requests>0,'mesh packs consult the publish budget');
 assert.equal(reduced.meshPacks,undefined);
 assert.deepEqual(reduced.pages.map(row=>row.spec.sha256),fullPages);
 assert.deepEqual([...f.files].filter(([url])=>!url.includes('/catalog/')&&!url.includes('/countries/packs/')),packets);
 assert.equal(f.verify(),f.files.size);
});

test('Pages identity rejects retired unpartitioned manifests and physical packets',()=>{
 const f=fixture();
 delete f.globe.lodVersion;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 f.globe.lodVersion=1;
 const catalog=f.globe.territorialCatalog;delete f.globe.territorialCatalog;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 f.globe.territorialCatalog=catalog;
 delete f.globe.physical.catalog;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('Pages identity binds compressed history content and slot count to the staged manifest',()=>{
 const f=fixture();
 f.globe.borderOwners=[[1,1]];
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 f.globe.borderOwners=[[1,0]];
 f.globe.historySlotCount=2;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 f.globe.historySlotCount=1;
 f.bytes.set(f.globe.historyCatalog.url,Buffer.from('corrupt'));
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});


test('Pages identity rejects incomplete LOD families and inconsistent history versions',()=>{
 const f=fixture();
 assert.equal(f.verify(),f.files.size);
 f.globe.lodVersion=2;
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
 f.globe.lodVersion=1;
 const catalog=f.globe.territorialCatalog;
 catalog.pages=catalog.pages.filter(page=>page.role!=='country'||page.lod!==1);
 catalog.counts.country=catalog.pages.filter(page=>page.role==='country').reduce((sum,page)=>sum+page.count,0);
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('historical directory selects only active spatial pages and preserves original indices',()=>{
 const near=[0,0,0,.1,.1,.1],far=[-1,-1,-1,-.9,-.9,-.9];
 const family=(bounds,id)=>[0,1,2].map(lod=>({lod,bounds,spec:{sha256:id+lod}}));
 const source={lodVersion:1,historicalCountries:[
  {id:'far',countryChunks:family(far,'a')},
  {id:'near',countryChunks:family(near,'b')},
  {id:'inactive',countryChunks:family(near,'c')},
 ],historicalBorders:[{chunks:family(far,'d')},{chunks:family(near,'e')}],
 physicalContexts:[]};
 const values=[];
 const directory=partitionGlobeHistoryCatalog(source,value=>{
  values.push(value);return {sha256:String(values.length),decodedBytes:JSON.stringify(value).length};
 },{maxRows:1});
 Object.assign(directory,{history:{},historyTimeline:[]});
 validateGlobeHistoryDirectory(directory,{lodVersion:1,slotCount:3});
 const ids=selectGlobeHistoryPages(directory,{slots:[1,2],view:{borders:[0,1]}},
  {baseCount:1,cull:box=>box[3]>=0});
 assert.deepEqual(ids,[directory.historicalCountries[1].page,directory.historicalBorders[1].page].sort((a,b)=>a-b));
 const loaded=collectGlobeHistoryPages(directory,ids,ids.map(id=>values[id]));
 assert.equal(loaded.historicalCountries[0],undefined);
 assert.equal(loaded.historicalCountries[1].countryChunks[0].spec.sha256,'b0');
 assert.equal(loaded.historicalCountries[2],undefined);
 assert.equal(loaded.historicalBorders[1].chunks[0].spec.sha256,'e0');
 assert.throws(()=>collectGlobeHistoryPages(directory,ids,[]),/Incomplete/);
 const f=fixture(),root=f.publishHistory();
 f.files.delete(root.pages[0].spec.url);
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('physical catalog pages select by spatial coverage, zoom, layer and LOD',()=>{
 const near=[.8,0,0,1,.1,.1],far=[-1,0,0,-.8,.1,.1];
 const family=(bounds,id)=>[0,1,2].map(lod=>({lod,bounds,spec:{sha256:id+lod}}));
 const raw={identity:'world',waters:[{id:'sea',chunks:[...family(near,'w'),...family(far,'f')]}],
  lakes:[{minZoom:4,chunks:family(near,'l')}]};
 const values=[],emit=value=>{values.push(value);return {sha256:String(values.length),decodedBytes:JSON.stringify(value).length};};
 const root=partitionGlobePhysicalCatalog(raw,1,emit,{maxRows:1});
 validateGlobePhysicalCatalog(root,1);
 const ids=selectGlobeSpatialPages(root.catalog,{cull:box=>box[3]>0,zoom:3,lod:1,roles:['water','lake']});
 assert.deepEqual(collectGlobePhysicalPages(root,ids,ids.map(id=>values[id])).map(row=>row.spec.sha256),['w1']);
 const lakes=selectGlobeSpatialPages(root.catalog,{zoom:5,lod:2,roles:['lake']});
 assert.deepEqual(collectGlobePhysicalPages(root,lakes,lakes.map(id=>values[id])).map(row=>row.spec.sha256),['l2']);
 const all=root.catalog.pages.map((_,i)=>i);
 assert.equal(collectGlobePhysicalPages(root,all,all.map(id=>values[id]),{complete:true}).length,9);
 assert.throws(()=>collectGlobePhysicalPages(root,ids,ids.map(id=>values[id]),{complete:true}),/Incomplete/);
 const f=fixture(),page=f.globe.physical.catalog.pages[0];f.files.delete(page.spec.url);
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});

test('published country label coordinates match the offline boundary seed without duplicating its anchor table in the receipt',()=>{
 const {globe,files,bytes,history,publishHistory}=fixture();
 globe.countrySlots=[{id:'CAN',count:3},{id:'empty',count:0}];
 globe.countryLabels={CAN:{coordinate:[-100,55],area:.06,groupAreaKm2:12,groupWidthKm:5}};
 const anchor={signature:'abc:123',coordinates:[-100,55]};
 const seed={signatures:{CAN:anchor.signature,empty:anchor.signature},labelAnchors:{CAN:anchor,empty:anchor}};
 const verify=()=>{
   const decoded=Buffer.from(JSON.stringify(seed)),compressed=gzipSync(decoded);
   const sha256=createHash('sha256').update(compressed).digest('hex');
   const receipt={url:'seed',encoding:'gzip',sha256,compressedBytes:compressed.length,decodedBytes:decoded.length};
   return verifyGlobePreviewIdentity(globe,files,path=>path===receipt.url?compressed:bytes.get(path),receipt);
 };
 assert.ok(verify()>0);
 delete globe.countryLabels.CAN.groupAreaKm2;
 assert.throws(verify,/country label/);
 globe.countryLabels.CAN.groupAreaKm2=12;
 delete globe.countryLabels.CAN.groupWidthKm;
 assert.throws(verify,/country label/);
 globe.countryLabels.CAN.groupWidthKm=5;
 history.historicalCountries[0].label.area=-1;
 publishHistory();
 assert.throws(verify,/country label/);
 history.historicalCountries[0].label.area=.02;
 publishHistory();
 globe.countryLabels.CAN.coordinate=[-100,54];
 assert.throws(verify,/country labels differ/);
 delete globe.countryLabels.CAN;
 assert.throws(verify,/country labels differ/);
 delete seed.labelAnchors.CAN;
 assert.throws(verify,/country labels differ/);
 globe.countryLabels.CAN={coordinate:[-100,55],area:.06,groupAreaKm2:12,groupWidthKm:5};
 assert.throws(verify,/country labels differ/);
 seed.labelAnchors.CAN=anchor;
 seed.signatures.CAN='bad:111';
 assert.throws(verify,/Invalid label anchor/);
});

test('base territorial descriptor pages preserve keys and border ordering across viewport selection',()=>{
 const near=[.8,0,0,1,.1,.1],far=[-1,0,0,-.8,.1,.1];
 const family=(bounds,id)=>[0,1,2].map(lod=>({lod,bounds,slots:[0],spec:{sha256:id+lod}}));
 const roles=describeGlobeTerritorialChunks({countryChunks:[...family(near,'c'),...family(far,'f')],borderChunks:family(near,'b')},1);
 const values=[],emit=value=>{values.push(value);return {sha256:String(values.length),decodedBytes:JSON.stringify(value).length};};
 const root=partitionGlobeSpatialCatalog(roles,1,emit,{maxRows:1}),ids=selectGlobeSpatialPages(root,{cull:box=>box[3]>0,lod:1}),rows=collectGlobeSpatialPages(root,ids,ids.map(i=>values[i]));
 assert.ok(rows.every(row=>row.lod===1&&row.bounds[3]>0));
 assert.equal(rows.find(row=>row.role==='border').key,roles.border.find(row=>row.lod===1).key);
 assert.equal(rows.find(row=>row.role==='country').key,roles.country.find(row=>row.lod===1&&row.bounds[3]>0).key);
 const f=fixture(),page=f.globe.territorialCatalog.pages[0];f.files.delete(page.spec.url);
 assert.throws(f.verify,{code:'ARTIFACT_DEPLOY_DATA_PIN'});
});
