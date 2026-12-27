// Standalone browser fixture, not a deployment or an alternate renderer.
// The test serves only small synthetic pinned catalogs plus actual App JS/WASM/Three/font.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {buildAnalyticCertifiedRasterAssets} from '../../scripts/lib/globe-analytic-certified-build.mjs';
import {analyticManifestSpec} from '../../scripts/lib/globe-analytic-build.mjs';
import {analyticWorldRoot} from '../../scripts/lib/globe-analytic-source.mjs';
import {createServer} from 'node:http';
import {readFileSync,statSync,createReadStream} from 'node:fs';
import {resolve,extname,sep} from 'node:path';
import {streamAnalyticBandArchive} from '../../scripts/lib/globe-analytic-band-archive.mjs';
import {prepareAnalyticPhysicalBandArchive} from '../../scripts/lib/globe-analytic-physical-band.mjs';
import {createAnalyticPhysicalCatalog} from '../../src/rendering/globe-analytic-physical.js';
import {MAP_PROJECT_ROLES} from '../../src/data/map-project-manifest.js';
const hash=b=>createHash('sha256').update(b).digest('hex'),digest=x=>hash(Buffer.from(JSON.stringify(x))),ring=(x0,y0,x1,y1)=>[[x0,y0],[x1,y0],[x1,y1],[x0,y1],[x0,y0]],box=(...bounds)=>({type:'Polygon',coordinates:[ring(...bounds)]});
const seam=1.234567890123,old='1949-12',next='1950-01',firstDay='1949-12-31',nextDay='1950-01-01',end='1950-01-31';
const left='state:fixture-left',right='state:fixture-right',leftId='FIXL',rightId='FIXR',lake='fixture-lake',lakePoint=[seam-.012,-.012],labelPoint=[seam-.018,.018];
const native={scope:'synthetic signed source fixture',seam,from:firstDay,to:end},sourceDigest=digest(native);
const arc=(id,left,right,points)=>({id,left,right,points,sourceSha256:digest(points),variants:[]});
const source={sourceDigest,*iterateArcs(){yield arc(1,10,11,[[seam,-1],[seam,1]]);yield arc(2,10,0,[[seam,1],[seam-1,1],[seam-1,-1],[seam,-1]]);yield arc(3,11,0,[[seam,-1],[seam+1,-1],[seam+1,1],[seam,1]]);},
 ownerHistories(){return new Map([[10,[{from:firstDay,to:end,ids:[left]}]],[11,[{from:firstDay,to:'1949-12-31',ids:[left]},{from:nextDay,to:end,ids:[right]}]]])}};
const json=b=>Buffer.from(JSON.stringify(b)),assets=new Map();
function addJson(path,value){const bytes=json(value);assets.set('/'+path,bytes);return {url:path,sha256:hash(bytes),encoding:'identity',compressedBytes:bytes.length,decodedBytes:bytes.length}}
function fixtureIndex(){
 const a={id:'territorial-face:world:'+digest(ring(seam-1,-1,seam+1,1)),version:1},b={id:'territorial-face:world:'+digest(ring(seam-1,-1,seam,1)),version:1},c={id:'territorial-face:world:'+digest(ring(seam,-1,seam+1,1)),version:1};
 const members=[{raw:left,id:leftId,geos:[a,b],from:firstDay},{raw:right,id:rightId,geos:[c],from:nextDay}];
 const entities=members.map(r=>({entityId:r.raw,sha256:digest(r.raw),geometryRefs:r.geos})),identities=members.map(r=>({type:'Feature',id:r.raw,geometry:null,properties:{entityKind:'general',name:r.id,metadata:{}}}));
 const ref=id=>({domain:'territorial',id});
 const records={schemaVersion:3,lifetimes:members.map(r=>({id:'life:'+r.raw,objectRef:ref(r.raw),validFrom:r.from,validTo:end})),
  geometryBindings:[{id:'geo:left:old',objectRef:ref(left),geometryRef:a,validFrom:firstDay,validTo:firstDay},{id:'geo:left:new',objectRef:ref(left),geometryRef:b,validFrom:nextDay,validTo:end},{id:'geo:right:new',objectRef:ref(right),geometryRef:c,validFrom:nextDay,validTo:end}],
  parentRelations:members.map(r=>({id:'parent:'+r.raw,objectRef:ref(r.raw),parentId:'',coverageMode:'explicit',validFrom:r.from,validTo:end})),propertyBindings:[]};
 const index={entities,geometryAssets:[a,b,c].map(g=>({...g,type:'MultiPolygon',contentSha256:digest(g),decodedBytes:1024})),
  countryObjects:{schemaVersion:1,sourcePath:'fixture-regimes.json',sourceSha256:digest(members),runtimeIdentity:'normalized-v1',objects:members.map(r=>({countryId:r.id,regimes:[{regimeId:r.id,legacyRuntimeId:r.raw}]}))},
  readIndex:{schemaVersion:1,sourceHashes:entities.map(e=>e.sha256),identities,records}};
 const row=(id,raw,g)=>({id,geometryRef:{...g,contentSha256:digest(g)},properties:{entityKind:'general',name:id,metadata:{legacyRuntimeId:raw}}});
 return{index,rows:{[old]:[row(leftId,left,a)],[next]:[row(leftId,left,b),row(rightId,right,c)]}};
}
async function prepare(root){
 const nativeManifest={...addJson('fixture/native.json',native),sourceDigest};if(nativeManifest.sha256!==sourceDigest)throw Error('native fixture digest');
 const bands=[];for(let lat=-90;lat<90;lat+=4)bands.push([lat,lat+4]);
 const territorial=streamAnalyticBandArchive(source,bands,(key,bytes)=>assets.set('/fixture/territorial-chunks/'+key+'.gz',bytes));
 const manifest=addJson('fixture/territorial-manifest.json',territorial.manifest);
 if(manifest.sha256!==territorial.manifestSha256)throw Error('territorial fixture digest');
 const physical=createAnalyticPhysicalCatalog([{role:'land',id:'fixture-land',geometry:box(seam-1.1,-1.1,seam+1.1,1.1)},{role:'lake',id:lake,geometry:box(lakePoint[0]-.003,lakePoint[1]-.003,lakePoint[0]+.003,lakePoint[1]+.003),from:nextDay,minZoom:3,properties:{category:'lake',layer_id:'lakes'}}]);
 const built=await prepareAnalyticPhysicalBandArchive({source:physical,physical:{waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[{validFrom:nextDay}]}},from:firstDay,to:end,put:(key,bytes)=>assets.set('/fixture/physical-chunks/'+key+'.gz',bytes)});
 const physicalManifest=addJson('fixture/physical-manifest.json',built.manifest);
 if(physicalManifest.sha256!==built.manifestSha256)throw Error('physical fixture digest');
 const {index,rows}=fixtureIndex(),catalog=addJson('assets/data/fixture/territorial.json',index),physicalCatalog=addJson('assets/data/fixture/physicalLand.json',{}),hydroCatalog=addJson('assets/data/fixture/lakes.json',{}),labels=addJson('fixture/labels.json',{schemaVersion:1,labels:[]});
 const sourceArchiveSpec=analyticManifestSpec(territorial.manifest),certifiedRoot={depth:0,x:724,y:360};
 const certified=buildAnalyticCertifiedRasterAssets({root,sourceCommit:execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),readSourceBytes:p=>readFileSync(resolve(root,p)),readPinnedData:p=>{if(p===analyticWorldRoot+'manifest.json')return assets.get('/'+nativeManifest.url);if(p===catalog.url)return assets.get('/'+catalog.url);throw Error('Unexpected fixture pin '+p);},readGeneratedAsset:p=>{if(p===sourceArchiveSpec.url)return assets.get('/'+manifest.url);if(p.startsWith('assets/data/analytic-source/chunks/'))return assets.get('/fixture/territorial-chunks/'+p.slice('assets/data/analytic-source/chunks/'.length));throw Error('Unexpected certified source asset '+p);},emit:(p,b)=>assets.set('/'+p,b),sourceArchive:{sourceDigest,manifestSha256:manifest.sha256,manifest:sourceArchiveSpec,chunkBase:'assets/data/analytic-source/chunks/'},catalogPath:catalog.url,catalogSha256:catalog.sha256,scope:{compilerOptions:{vectorFastUniform:true,maxEdges:48,maxFaces:16,maxDepth:6,maxBudgetDepth:8,maxOverflowDepth:10,exactOnlyFallback:true,maxExactEdges:512,maxExactFaces:128},rootDepth:0,N:64,requests:[{address:certifiedRoot,from:firstDay,to:firstDay}]}});
 const certifiedManifest=JSON.parse(assets.get('/'+certified.metadata.manifest.url)),artifact=certifiedManifest.artifacts[0];
 if(certified.stats.roots!==1||certified.stats.artifacts!==1||!artifact?.fallback.fallbackCells||artifact.canonicalHolds)throw Error('Fixture certified root must exercise exact fallback without source holds');
 const certifiedPaths=[artifact.raster.payloadSha256,artifact.fallback.payloadSha256].map(key=>'/'+certified.metadata.chunkBase+key+'.gz');
 const project={format:'pandolab-map-project-manifest',schemaVersion:1,projectId:'fixture-world',name:'Fixture',documentFormat:'pandolab-project-state',resources:Object.fromEntries(MAP_PROJECT_ROLES.map(role=>[role,{catalog:'assets/data/fixture/'+role+'.json'}])),relatedProjects:[]};
 const byRole={territorial:catalog,physicalLand:physicalCatalog,lakes:hydroCatalog};
 const projectCatalogs=Object.fromEntries(MAP_PROJECT_ROLES.map(role=>[role,{catalog:project.resources[role].catalog,sha256:byRole[role]?.sha256??digest(role),bytes:byRole[role]?.compressedBytes??1}]));
 const dataRevision='data-'+'a'.repeat(32),assetRevision='fixture',workerPath='assets/worker-runtime/'+'0'.repeat(32)+'/assets/js/workers/globe-label-sdf-worker.js';
 const meta={assetRevision,dataRevision,mapProject:project,mapProjectManifest:{sha256:digest(project)},projectCatalogs,workerAssets:{'assets/js/rendering/workers/globe-label-sdf-worker.js':{url:workerPath},'assets/js/workers/globe-analytic-viewport-worker.js':{url:'assets/worker-runtime/'+'1'.repeat(32)+'/assets/js/workers/globe-analytic-viewport-worker.js'}},globeAnalytic:{schemaVersion:1,renderer:'analytic',sourceDigest,nativeManifest,manifest,manifestSha256:manifest.sha256,chunkBase:'fixture/territorial-chunks/',rootDepth:-4,certifiedRaster:certified.metadata,countryLabels:labels,territorialCatalogSha256:catalog.sha256,physicalCatalogSha256:physicalCatalog.sha256,hydroCatalogSha256:hydroCatalog.sha256,moduleUrl:'vendor/three/three.module.js',physical:{manifest:physicalManifest,manifestSha256:physicalManifest.sha256,chunkBase:'fixture/physical-chunks/',from:firstDay,to:end}}};
 addJson('fixture/config.json',{meta,rows,seam,lake,lakePoint,labelPoint,old,next,certifiedControl:{root:certifiedRoot,day:firstDay,paths:certifiedPaths,fallbackCells:artifact.fallback.fallbackCells}});
}
const type=path=>({'.mjs':'text/javascript','.js':'text/javascript','.json':'application/json','.wasm':'application/wasm','.ttf':'font/ttf','.html':'text/html','.gz':'application/octet-stream'}[extname(path)]??'application/octet-stream');
export async function startAnalyticBrowserFixture(root=process.cwd()){
 assets.clear();await prepare(root);const requests=[],waiting=new Set(),corruptedRequests=[];let hold=false,corrupt=false;
 function send(res,path,bytes){res.writeHead(200,{'Content-Type':type(path),'Content-Length':bytes.length,'Cache-Control':'no-store'});res.end(bytes)}
 function serveFile(res,base,path){const f=resolve(base,path);if(!f.startsWith(resolve(base)+sep))throw Error('unsafe fixture path');const st=statSync(f);if(!st.isFile())throw Error('not file');res.writeHead(200,{'Content-Type':type(f),'Content-Length':st.size,'Cache-Control':'no-store'});createReadStream(f).pipe(res);}
 const server=createServer((req,res)=>{const path=new URL(req.url,'http://fixture').pathname;requests.push(path);
  const deliver=()=>{try{
   if(path==='/'){send(res,'index.html',Buffer.from("<!doctype html><meta charset=utf-8><title>Analytic Viewer fixture</title><style>body{margin:0}#map{position:relative;width:128px;height:96px}</style><div id=map></div><script type=module src=/fixture/scenario.js></script>"));return;}
   if(path==='/fixture/scenario.js'){serveFile(res,resolve(root,'tests/browser'),'analytic-viewer-scenario.js');return;}
   if(assets.has(path)){let bytes=assets.get(path);if(corrupt&&path.startsWith('/assets/data/analytic-certified-raster/chunks/')){bytes=Buffer.from(bytes);bytes[3]^=1;corruptedRequests.push(path);}send(res,path,bytes);return;}
   if(/^\/assets\/worker-runtime\/[0-9a-f]{32}\/assets\/js\/workers\/globe-analytic-viewport-worker\.js$/.test(path)){send(res,path,Buffer.from("import '/assets/js/rendering/workers/globe-analytic-viewport-worker.js';"));return;}
   if(/^\/assets\/worker-runtime\/[0-9a-f]{32}\/assets\/js\/workers\/globe-label-sdf-worker\.js$/.test(path)){send(res,path,Buffer.from("import '/assets/js/rendering/workers/globe-label-sdf-worker.js';"));return;}
   if(path.startsWith('/assets/js/')){serveFile(res,resolve(root,'src'),path.slice('/assets/js/'.length));return;}
   if(path.startsWith('/assets/wasm/')){serveFile(res,resolve(root,'tools/wasm'),path.slice('/assets/wasm/'.length));return;}
   if(path.startsWith('/vendor/three/')){serveFile(res,resolve(root,'node_modules/three/build'),path.slice('/vendor/three/'.length));return;}
   if(path.startsWith('/assets/fonts/')){serveFile(res,resolve(root,'assets/fonts'),path.slice('/assets/fonts/'.length));return;}
   if(path==='/favicon.ico'){res.writeHead(204).end();return;}
   res.writeHead(404).end('unregistered fixture asset '+path);
  }catch(e){if(!res.headersSent)res.writeHead(500);res.end(String(e));}};
  if(hold&&path.startsWith('/fixture/territorial-chunks/')){waiting.add(deliver);res.once('close',()=>waiting.delete(deliver));return;}deliver();
 });
 await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)});
 return {url:'http://127.0.0.1:'+server.address().port+'/',requests,corruptedRequests,corruptCertified(){corrupt=true},hold(){hold=true},get waiting(){return waiting.size},release(){hold=false;for(const fn of waiting)fn();waiting.clear()},async close(){hold=false;for(const fn of waiting)fn();waiting.clear();server.closeAllConnections();await new Promise(ok=>server.close(ok))}};
}
