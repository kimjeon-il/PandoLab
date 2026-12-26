import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync as unpack,gzipSync as pack} from 'node:zlib';
import {inspectionSource} from '../../../src/data/inspection-source.js';
import {prepareTopology} from '../../../scripts/lib/globe-analytic-topology.mjs';
import {createHash} from 'node:crypto';
import {analyticBandGrid,buildAnalyticArchive,buildAnalyticPhysicalArchive,buildAnalyticMetadata,analyticChunkBase} from '../../../scripts/lib/globe-analytic-build.mjs';
import {buildAnalyticVectorWorld} from '../../../scripts/lib/globe-analytic-vector-world.mjs';
import {verifyAnalyticPagesArchive} from '../../../scripts/lib/globe-analytic-pages-identity.mjs';
import {readGlobeOutlines} from '../../../scripts/lib/globe-analytic-outlines.mjs';
import {facePeriods} from '../../../scripts/lib/globe-face-periods.mjs';
import {createAnalyticInputReader,analyticWorldRoot as root} from '../../../scripts/lib/globe-analytic-source.mjs';
import {createAnalyticPhysicalCatalog} from '../../../src/rendering/globe-analytic-physical.js';
import {createStreamingAnalyticBandReader} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
function fixture(extra=false){
 const inputs=new Map(),chunks={};
 const rows={vertex:[[-2,-1],[2,-1],[2,1],[-2,1],[10,10],[11,10],[11,11],[10,11]],
  run:[[0,1,2,3,0],[4,5,6,7,4]],arc:[[1,11,0,[1]],[2,22,0,[2]]],
  owner:[[11,'1900-01-01','9999-12-31',['A']],[22,'1900-01-01','9999-12-31',[extra?'C':'B']]]};
 for(const [kind,r]of Object.entries(rows)){
  const file=kind+'/00000.json',b=Buffer.from(JSON.stringify(r));inputs.set(root+file,b);chunks[kind]=[{file,count:r.length,sha256:hash(b)}];
 }
 inputs.set(root+'manifest.json',Buffer.from(JSON.stringify({schemaVersion:2,parent:'world',chunks})));
 return inputs;
}
const cache=()=>{const rows=new Map();return {rows,get:(k,i)=>rows.get(JSON.stringify([k,i])),put:(k,i,v)=>{rows.set(JSON.stringify([k,i]),v);return v;}};};
function build(inputs,reuse,other={}){
 const assets=new Map(),spec=buildAnalyticArchive({readPinnedData:path=>{const b=inputs.get(path);assert.ok(b,path);return b;},emit:(p,b)=>assets.set(p,b),reuse,...other});return {spec,assets};
}
test('analytic archive full source identity; unchanged source skips restore; changed scope reuses unaffected content',()=>{
 const reuse=cache(),inputs=fixture(),one=build(inputs,reuse);
 const two=build(inputs,reuse,{readPinnedData:path=>{
  assert.equal(path,root+'manifest.json');return inputs.get(path);
 }});
 assert.equal(one.spec.sourceDigest,two.spec.sourceDigest);
 assert.deepEqual(one.assets,two.assets);
 assert.ok(two.spec.cachedChunks>0);
 const three=build(fixture(true),reuse);
 assert.notEqual(three.spec.sourceDigest,one.spec.sourceDigest);
 assert.ok(three.spec.cachedChunks>0);
 const m=JSON.parse(three.assets.get(three.spec.manifest.url));
 const read=createStreamingAnalyticBandReader(m,three.spec.manifestSha256,s=>three.assets.get(analyticChunkBase+s+'.gz'),{expectedSourceDigest:three.spec.sourceDigest});
 assert.equal(read(-1,1).closedPlanarVerified,true);
 assert.deepEqual(read(-1,1).ownerHistories.get(11)[0].ids,['A']);
 assert.deepEqual(read(10,11).ownerHistories.get(22)[0].ids,['C']);
});
test('indexed workspace edits both sides only in the selected interval and isolates other sessions',async()=>{
 const {faceWorkspace,indexedWorkspaceData}=await import('../../../tools/data/face-workspace.mjs');
 const inputs=fixture(),manifest=JSON.parse(inputs.get(root+'manifest.json'));
 for(const [kind,rows]of Object.entries({
  vertex:[[0,0],[1,0],[1,1],[0,1],[2,0],[2,1]],
  run:[[1,2],[2,3,0,1],[1,4,5,2]],
  arc:[[1,11,22,[1]],[2,11,0,[2]],[3,22,0,[3]]]
 })){
  const spec=manifest.chunks[kind][0],bytes=Buffer.from(JSON.stringify(rows));
  inputs.set(root+spec.file,bytes);spec.count=rows.length;spec.sha256=hash(bytes);
 }
 inputs.set(root+'manifest.json',Buffer.from(JSON.stringify(manifest)));
 const index=prepareTopology(p=>inputs.get(p),cache(),analyticBandGrid,null,()=>{},{sourceOnly:true});
 const open=()=>faceWorkspace(indexedWorkspaceData(index));
 const w=open(),other=open(),date='1920-01-01';
 const edit={run:1,start:0,end:1,id:'A',date,inside:[[1.1,.5]],periodRange:[date,'1920-12-31']};
 const {ranges}=w.edit(edit,true);
 assert.deepEqual(ranges.map(r=>r.owners),[['A'],['B']]);
 assert.deepEqual(w.effective(date,'B'),edit.periodRange);
 for(const id of ['A','B']){
  assert.deepEqual(w.segments(date,id).get(4).map(p=>p.xy),[[1,0],[1.1,.5],[1,1]]);
  assert.ok(w.segments('1921-01-01',id).has(1));
  assert.ok(other.segments(date,id).has(1));
 }
 assert.deepEqual(w.members(date).sort(),['A','B']);
 assert.throws(()=>w.edit({face:11,from:'A',owner:'B',start:date,end:date}),/last face/);
});

test('a review index seeds Viewer bands and keeps the previous edition usable after an ownership change',async()=>{
 const reuse={...cache(),local:true};
 const reads=[];
 function open(input){
  const read=createAnalyticInputReader(p=>{reads.push(p);return input.get(p);},null,reuse);
  return prepareTopology(read,reuse,analyticBandGrid,null,()=>{},{sourceOnly:true});
 }
 const a=open(fixture());
 assert.equal(a.base.blocks,undefined);
 assert.equal(a.db.get('o',22)[0].ids[0],'B');
 reads.length=0;
 const b=open(fixture(true));
 assert.deepEqual([...b.windows.keys()].sort(),['B','C']);
 assert.deepEqual(reads,[root+'manifest.json',root+'owner/00000.json']);
 assert.deepEqual(b.db.get('of',b.base.ownerKeys.C),[22]);
 assert.deepEqual(b.db.get('life',b.base.ownerKeys.B),[]);
 reads.length=0;
 const again=open(fixture());
 assert.deepEqual(reads,[root+'manifest.json']);
 assert.deepEqual(again.db.get('o',22)[0].ids,['B']);
 assert.equal(again.windows.size,0);
 const options={preferredDay:'2026-12-31'};
 assert.deepEqual(build(fixture(),reuse,options).assets,build(fixture(),null,options).assets);
 reuse.rows.delete(JSON.stringify(['analytic-topology-page',a.base.pages['o:0']]));
 assert.throws(()=>open(fixture()).db.get('o',22),/o:0/);
 const read=createAnalyticInputReader(p=>fixture().get(p),null,reuse);
 const repaired=prepareTopology(read,reuse,analyticBandGrid,null,()=>{},{sourceOnly:true,rebuild:true});
 assert.deepEqual(repaired.db.get('o',22)[0].ids,['B']);
});

test('renumbered runs preserve face closure and the reverse index follows the next edit',()=>{
 const reuse=cache(),progress=[];
 function remap(east){
  const input=fixture(),manifest=JSON.parse(input.get(root+'manifest.json'));
  for(const kind of ['run','arc','vertex']){
   const spec=manifest.chunks[kind][0],rows=JSON.parse(input.get(root+spec.file));
   if(kind==='run')rows.reverse();
   if(kind==='arc')for(const arc of rows)arc[3]=[3-arc[0]];
   if(kind==='vertex')rows[5][0]=east;
   const bytes=Buffer.from(JSON.stringify(rows));
   spec.sha256=hash(bytes);input.set(root+spec.file,bytes);
  }
  input.set(root+'manifest.json',Buffer.from(JSON.stringify(manifest)));
  return input;
 }
 build(fixture(),reuse);
 const run=input=>build(input,reuse,{progress:m=>progress.push(m)});
 const moved=run(remap(11));
 assert.ok(progress.some(m=>m.endsWith('classified 0 verified faces 0')));
 assert.deepEqual(moved.assets,build(remap(11)).assets);
 progress.length=0;
 const edited=run(remap(12));
 assert.ok(progress.some(m=>m.endsWith('classified 1 verified faces 1')));
 assert.deepEqual(edited.assets,build(remap(12)).assets);
});
test('changing the first source of a shared run invalidates its other owner only on reversal',()=>{
 function shared(ref){
  const inputs=fixture(),manifest=JSON.parse(inputs.get(root+'manifest.json'));
  const spec=manifest.chunks.arc[0],bytes=Buffer.from(JSON.stringify([[1,11,0,[ref]],[2,22,0,[1]]]));
  inputs.set(root+spec.file,bytes);spec.sha256=hash(bytes);
  inputs.set(root+'manifest.json',Buffer.from(JSON.stringify(manifest)));
  return inputs;
 }
 for(const [ref,expected]of [[1,['A']],[-1,['A','B']]]){
  const reuse=cache(),original=shared(ref);
  build(original,reuse);
  const moved=shared(2),read=createAnalyticInputReader(p=>moved.get(p),null,reuse);
  const index=prepareTopology(read,reuse,analyticBandGrid,null);
  assert.deepEqual([...index.windows.keys()].sort(),expected);
 }
});
test('a failed face closure preserves the prior topology and a shifted owner row stays untouched',()=>{
 const reuse=cache(),day='2026-12-31',messages=[];
 function update(kind,rows){
  const inputs=fixture(),manifest=JSON.parse(inputs.get(root+'manifest.json'));
  const row=manifest.chunks[kind][0],bytes=Buffer.from(JSON.stringify(rows));
  inputs.set(root+row.file,bytes);row.sha256=hash(bytes);row.count=rows.length;
  inputs.set(root+'manifest.json',Buffer.from(JSON.stringify(manifest)));
  return inputs;
 }
 const run=(inputs,cache)=>build(inputs,cache,{preferredDay:day,progress:m=>messages.push(m)});
 run(fixture(),reuse);
 const broken=update('run',[[0,1,2,3],[4,5,6,7,4]]);
 assert.throws(()=>run(broken,reuse),/unclosed face/);
 const inserted=update('owner',[[11,'1900-01-01','1920-12-31',['C']],[11,'1921-01-01','9999-12-31',['A']],[22,'1900-01-01','9999-12-31',['B']]]);
 messages.length=0;
 const changed=run(inserted,reuse);
 assert.ok(messages.some(s=>s.endsWith('classified 0 verified faces 1')));
 assert.deepEqual(changed.assets,run(inserted).assets);
 const head=[...reuse.rows.entries()].find(([key])=>JSON.parse(key)[0]==='analytic-topology')[1];
 reuse.rows.delete(JSON.stringify(['analytic-topology-page',head.pages['o:0']]));
 assert.deepEqual(run(fixture(true),reuse).assets,run(fixture(true)).assets);
});
test('editing one face rebuilds only its latitude band and label and matches an uncached build',async()=>{
 const day='2026-12-31',d=hash('physical');
 async function edition(east,reuse,historical=false){
  const inputs=fixture(),manifest=JSON.parse(inputs.get(root+'manifest.json'));
  const rings=[[[-2,-1],[2,-1],[2,1],[-2,1]],[[10,10.25],[east,10.25],[east,11],[10,11]]];
  const replaceRows=(kind,rows)=>{
   const spec=manifest.chunks[kind][0],bytes=Buffer.from(JSON.stringify(rows));
   inputs.set(root+spec.file,bytes);spec.sha256=hash(bytes);spec.count=rows.length;
  };
  const vertices=rings.flat();
  if(historical){
   vertices.push([11.25,10.25],[11.25,11]);
   replaceRows('run',[[0,1,2,3,0],[4,5,6,7,4],[4,8,9,7,4]]);
   const variants=Buffer.from(JSON.stringify([[2,'1910-01-01','1910-12-31',[3]]]));
   inputs.set(root+'variants.json',variants);manifest.variants=hash(variants);
  }
  replaceRows('vertex',vertices);
  // A reviewed ring also allocates an output-only signed arc. It must move
  // with the unchanged polygon when the binding order changes.
  const before=hash(JSON.stringify({type:'MultiPolygon',coordinates:[[[...rings[0],rings[0][0]]]]}));
  manifest.outlineRepairs={[before]:{remove:[0],append:[[[[0,3]]]]}};
  inputs.set(root+'manifest.json',Buffer.from(JSON.stringify(manifest)));
  const messages=[],progress=s=>messages.push(s),requested=[];
  const readPinnedData=createAnalyticInputReader(path=>{
   assert.equal(path,root+'manifest.json');return inputs.get(path);
  },paths=>{
   requested.push(...paths);return new Map(paths.map(p=>[p,inputs.get(p)]));
  },reuse,progress);
  const topology=prepareTopology(readPinnedData,reuse,analyticBandGrid,day,progress);
  const {spec:archive,assets}=build(inputs,reuse,{preferredDay:day,progress,readPinnedData,topology});
  const emit=(path,bytes)=>assets.set(path,bytes);
  const physical=await buildAnalyticPhysicalArchive({physical:{waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},
   physicalSha256:d,hydroSha256:d,sourceFactory:()=>createAnalyticPhysicalCatalog([]),emit,reuse});
  const records={schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]};
  const readIndex={schemaVersion:1,sourceHashes:[],identities:[],records};
  const rawIndex={entities:[],geometryAssets:[],readIndex};
  const periods=facePeriods(readGlobeOutlines(readPinnedData));
  for(const [i,id]of ['A','B'].entries()){
   const ring=[...rings[i],rings[i][0]],geometry={type:'MultiPolygon',coordinates:[[ring]]};
   const digest=hash(JSON.stringify(geometry)),geometryRef=periods.get(id).at(-1).ref;
   rawIndex.entities.push({entityId:id,sha256:digest,geometryRefs:[geometryRef]});
   rawIndex.geometryAssets.push({...geometryRef,type:geometry.type,contentSha256:digest});
   const span={objectRef:{domain:'territorial',id},validFrom:'1911-01-01',validTo:null};
   readIndex.sourceHashes.push(digest);readIndex.identities.push({type:'Feature',id,geometry:null,properties:{entityKind:'general',metadata:{}}});
   records.lifetimes.push({...span,id:'life'+id});records.geometryBindings.push({...span,id:'geo'+id,geometryRef});
   records.parentRelations.push({...span,id:'parent'+id,parentId:'',coverageMode:'explicit'});
  }
  // Force a different shared arc number for the unchanged first polygon.
  if(east>11)records.geometryBindings.reverse();
  await buildAnalyticVectorWorld({archive,physical,rawIndex,day,readGenerated:p=>assets.get(p),emit,reuse,progress});
  const computed=[];
  const {historyBounds}=await buildAnalyticMetadata({territorial:rawIndex,month:day.slice(0,7),readPinnedData,progress,topology,
   d3Source:'this.d3={geo:{area:()=>1}}',computeLabelAnchor:({geometry})=>{
    const coordinate=geometry.coordinates[0][0][1];computed.push(coordinate);return {coordinate};
   },emit,reuse});
  topology.commit();
  const loads=[],loader={async loadAsset(spec,phase,key,label,decode){
   const path=spec.url.slice('https://example.test/'.length);loads.push(path);
   const bytes=assets.get(path);assert.equal(hash(bytes),spec.sha256);
   return {value:decode(unpack(bytes))};
  }};
  const source=inspectionSource(historyBounds,loader,'https://example.test/');
  const catalog=await source.index();
  assert.equal(loads.length,1);
  for(const [i,id]of ['A','B'].entries()){
   const ref=periods.get(id).at(-1).ref;
   const key=catalog.bindings[JSON.stringify([id,ref.id,ref.version])];
   const actual=await source.coordinates(key);
   assert.deepEqual(actual,[[[...rings[i],rings[i][0]]]]);
   const n=loads.length;await source.coordinates(key);assert.equal(loads.length,n);
  }
  return {assets,computed,messages,requested,bands:messages.filter(s=>s.startsWith('vector world source band'))};
 }
 const reuse=cache(),initial=await edition(11,reuse),changed=await edition(11.5,reuse);
 assert.equal(initial.bands.length,45);assert.equal(initial.computed.length,2);
 assert.deepEqual(changed.requested,[root+'vertex/00000.json']);
 assert.ok(changed.messages.some(s=>s.endsWith('classified 1 verified faces 1')));
 assert.ok(changed.messages.some(s=>s.startsWith('analytic signed outlines built 1 reused 1')));
 assert.deepEqual(changed.bands,['vector world source band 10..14']);
 assert.deepEqual(changed.computed,[[11.5,10.25]]);
 assert.deepEqual(changed.assets,(await edition(11.5)).assets);
 const dated=await edition(11.5,reuse,true);
 assert.deepEqual(dated.requested,[root+'vertex/00000.json',root+'run/00000.json',root+'variants.json']);
 assert.ok(dated.messages.some(s=>s.endsWith('classified 1 verified faces 1')));
 assert.ok(dated.messages.some(s=>s.startsWith('analytic signed outlines built 0 reused 2')));
 assert.deepEqual(dated.bands,[]);
 assert.deepEqual(dated.computed,[]);
 assert.ok([...dated.assets.keys()].some(path=>path.startsWith(analyticChunkBase)&&!changed.assets.has(path)));
 assert.deepEqual(dated.assets,(await edition(11.5,undefined,true)).assets);
});
test('corrupt cached bytes rejected instead of silently emitted',()=>{
 const reuse=cache(),one=build(fixture(),reuse),chunk=[...one.assets].find(([path])=>path.endsWith('.gz'));
 const key=JSON.parse(one.assets.get(one.spec.manifest.url)).bands.flatMap(b=>b.chunks)[0].contentSha256,bad=Buffer.from(chunk[1]);bad[2]^=1;
 reuse.put('analytic-band-chunk',key,{bytes:bad,sha256:hash(chunk[1])});
 assert.throws(()=>build(fixture(),reuse),/Invalid analytic cached chunk/);
 assert.throws(()=>build(fixture(true),reuse),/Invalid analytic cached chunk/);
});
function inspectionFixture(assets,files,omit=false){
 function part(kind,value){
  const raw=Buffer.from(JSON.stringify(value)),bytes=pack(raw),sha256=hash(bytes);
  const url='assets/data/analytic-source/inspection'+kind+'-'+sha256+'.json.gz';
  assets.set(url,bytes);files.set(url,{sha256,bytes:bytes.length});
  return {url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
 }
 const path=[[0,0],[0,1],[1,1],[0,0]],key=hash(JSON.stringify(path));
 const shape=part('-shape',{paths:[[0,key]],polygons:[[[-1]]]});
 const cell=part('-cell',omit?{}:{[key]:[1,path]});
 return part('',{schemaVersion:3,bindings:{key:'r'},bounds:{r:[0,0,1,1]},cells:{0:cell},outlines:{r:shape}});
}
test('publication fails closed on legacy packets or changed source receipt',async()=>{
 const {spec,assets}=build(fixture(),cache()),files=new Map([...assets].map(([path,b])=>[path,{sha256:hash(b),bytes:b.length}]));
 const emit=(name)=>{const b=Buffer.from(name),sha256=hash(b),url='assets/data/analytic-source/'+name+'-'+sha256+'.json.gz';files.set(url,{sha256,bytes:b.length});return {url,sha256,encoding:'gzip',compressedBytes:b.length,decodedBytes:b.length};};
 const d='a'.repeat(64),box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},physicalCatalog={waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},source=createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box}]);
 const physical=await buildAnalyticPhysicalArchive({physical:physicalCatalog,physicalSha256:d,hydroSha256:d,sourceFactory:()=>source,emit:(p,b)=>{assets.set(p,b);files.set(p,{sha256:hash(b),bytes:b.length});}});
 const a={...spec,physical,schemaVersion:1,renderer:'analytic-source-v1',coreRead:{},countryLabels:emit('labels'),physicalCatalog:'land',physicalCatalogSha256:d,hydroCatalog:'lake',hydroCatalogSha256:d,territorialCatalogSha256:d};
 const b=inspectionFixture(assets,files),catalogs={territorial:{sha256:d},physicalLand:{catalog:'land',sha256:d},lakes:{catalog:'lake',sha256:d},preparedMeshes:{current:false}};
 assert.equal(verifyAnalyticPagesArchive(a,b,files,p=>assets.get(p),catalogs),true);
 assert.throws(()=>verifyAnalyticPagesArchive(a,inspectionFixture(assets,files,true),files,p=>assets.get(p),catalogs),/Missing shared inspection path/);
 const {projectAnalyticRenderCatalog}=await import('../../../src/rendering/analytic-render-catalog.js');
 const {gzipSync}=await import('node:zlib');
 const rawCatalog={entities:[],geometryAssets:[],sourceIdentities:[],readIndex:{schemaVersion:1,sourceHashes:[],identities:[],records:{schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]}}};
 const projection=Buffer.from(JSON.stringify(projectAnalyticRenderCatalog(rawCatalog,d))),packed=gzipSync(projection),sha256=hash(packed),url='assets/data/analytic-source/render-catalog-'+sha256+'.json.gz';assets.set(url,packed);files.set(url,{sha256,bytes:packed.length});
 const renderCatalog={url,sha256,encoding:'gzip',catalogSha256:d,compressedBytes:packed.length,decodedBytes:projection.length,decodedSha256:hash(projection)};
 assert.equal(verifyAnalyticPagesArchive({...a,renderCatalog},b,files,p=>assets.get(p),catalogs,rawCatalog),true);
 assert.throws(()=>verifyAnalyticPagesArchive({...a,renderCatalog},b,files,p=>assets.get(p),catalogs,{...rawCatalog,sourceIdentities:[{id:'wrong'}]}),/render catalog source projection mismatch/);
 assert.throws(()=>verifyAnalyticPagesArchive({...a,sourceDigest:'b'.repeat(64)},b,files,p=>assets.get(p),catalogs),/receipt mismatch/);
 // A published outer gzip role bundle retains every original compressed
 // member identity and the existing independent LOD/semantic gate.
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js'),{bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const day='1924-12-31',rawRole=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0}),roleBytes=gzipSync(rawRole,{level:6,mtime:0}),id=hash(roleBytes),urlRole='assets/data/analytic-source/role-program-'+id+'.bin.gz',role={sha256:id,url:urlRole,encoding:'gzip',compressedBytes:roleBytes.length,decodedBytes:rawRole.byteLength,decodedSha256:hash(rawRole)},epoch=[[day,day,id]],roles={territory:epoch,land:epoch,water:epoch,lake:epoch};
 const hp={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,physicalSha256:physical.manifestSha256},put=(path,bytes)=>{assets.set(path,bytes);files.set(path,{sha256:hash(bytes),bytes:bytes.length});};
 const roleIndex=bundleHistoricRolePrograms({schema:1,...hp,from:day,to:day,assets:{[id]:role},roots:Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles})),coarseByExact:{[id]:id},coarseTolerance:.025},{read:()=>roleBytes,emit:put,remove:()=>{},outerGzip:true});
 assert.equal(roleIndex.assets[id].bundle.memberEncoding,'decoded');
 const jsonAsset=(name,value)=>{const raw=Buffer.from(JSON.stringify(value)),packed=gzipSync(raw,{level:6,mtime:0}),sha256=hash(packed),url='assets/data/analytic-source/'+name+'-'+sha256+'.json.gz';put(url,packed);return {url,sha256,decodedSha256:hash(raw),encoding:'gzip',compressedBytes:packed.length,decodedBytes:raw.length};};
 const owners=jsonAsset('historic-role-owners',{schema:1,sourceDigest:hp.sourceDigest,archiveSha256:hp.archiveSha256,from:day,to:day,histories:[]}),roleSpec={...hp,range:{from:day,to:day},coarseTolerance:.025,index:jsonAsset('historic-role-index',roleIndex),owners};
 assert.equal(verifyAnalyticPagesArchive({...a,historicRolePrograms:roleSpec},b,files,p=>assets.get(p),catalogs),true);
 const changed=structuredClone(roleIndex);changed.assets[id].bundle.decodedSha256='f'.repeat(64);
 assert.throws(()=>verifyAnalyticPagesArchive({...a,historicRolePrograms:{...roleSpec,index:jsonAsset('historic-role-index',changed)}},b,files,p=>assets.get(p),catalogs),/decoded bundle hash/);
 files.set('assets/data/globe-preview/old.bin.gz',{sha256:d,bytes:1});
 assert.throws(()=>verifyAnalyticPagesArchive(a,b,files,p=>assets.get(p),catalogs),/Legacy mesh/);
});

test('physical archive exact source pair cache bypasses raw reload; changed hydro preserves unchanged content',async()=>{
 const d='a'.repeat(64),e='b'.repeat(64),box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},physical={waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},source=createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box}]);
 const reuse=cache(),build=async(hydroSha256,sourceFactory)=>{const assets=new Map(),meta=await buildAnalyticPhysicalArchive({physical,physicalSha256:d,hydroSha256,sourceFactory,emit:(p,b)=>assets.set(p,b),reuse});return {assets,meta};};
 const a=await build(d,()=>source),b=await build(d,()=>{throw Error('unchanged source should not reload');}),c=await build(e,()=>source);
 assert.deepEqual(a.assets,b.assets);assert.deepEqual(a.assets,c.assets);assert.ok(b.meta.cachedChunks>0);assert.ok(c.meta.cachedChunks>0);
});

test('preferred archive reuse stays exact across months in the same source interval',()=>{
 const reuse=cache(),inputs=fixture(),one=build(inputs,reuse,{preferredDay:'2026-12-31'});
 const m=JSON.parse(one.assets.get(one.spec.manifest.url));
 assert.deepEqual(m.preferredRange,{from:'1900-01-01',to:'9999-12-31'});
 const two=build(inputs,reuse,{preferredDay:'2027-01-31',sourceFactory:()=>{throw Error('must reuse unchanged preferred interval');}});
 assert.deepEqual(one.assets,two.assets);assert.ok(two.spec.cachedChunks>0);
 const earlier=build(inputs,reuse,{preferredDay:'1800-01-01'});
 const em=JSON.parse(earlier.assets.get(earlier.spec.manifest.url));
 assert.deepEqual(em.preferredRange,{from:'0001-01-01',to:'1899-12-31'});
 assert.equal(earlier.spec.sourceDigest,one.spec.sourceDigest);
 const read=createStreamingAnalyticBandReader(em,earlier.spec.manifestSha256,s=>earlier.assets.get(analyticChunkBase+s+'.gz'),{expectedSourceDigest:earlier.spec.sourceDigest});
 assert.deepEqual(read(-1,1).ownerHistories.get(11)[0].ids,['A']);
});

test('world vector coarse bundles store each compressed chunk once and preserve exact bytes',async()=>{
 const {bundleVectorCoarseChunks,packageVectorWorldTransport,stageVectorWorldTransport}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {gzipSync}=await import('node:zlib');
 const data=new Map(),assets=new Map();
 const asset=value=>{const raw=Buffer.from(value),b=gzipSync(raw),sha256=hash(b),url='assets/data/analytic-source/vector-'+sha256+'.bin.gz';data.set(sha256,b);return {url,sha256,encoding:'gzip',compressedBytes:b.length,decodedBytes:raw.length,decodedSha256:hash(raw)};};
 const fine=asset('exact one'),a=asset('coarse one'),b=asset('shared exact and coarse');
 const rows=[{x:0,y:0,asset:fine,coarseAsset:a},{x:8,y:0,asset:b,coarseAsset:b}];
 const out=bundleVectorCoarseChunks(rows,data,(p,bytes)=>assets.set(p,bytes));
 assert.equal(out[0].asset.bundle,undefined);
 assert.equal(out[0].coarseAsset.bundle.sha256,out[1].asset.bundle.sha256);
 assert.deepEqual(out[1].asset,out[1].coarseAsset);
 assert.equal(assets.size,1);
 for(const row of out) {
  const c=row.coarseAsset,packed=assets.get(c.bundle.url).subarray(c.bundleOffset,c.bundleOffset+c.compressedBytes);
  assert.deepEqual(packed,data.get(c.sha256));
 }
 const oldRaw=Buffer.from(JSON.stringify({chunks:rows,day:'2026-12-25'})),oldPacked=gzipSync(oldRaw),oldSha=hash(oldPacked);
 const oldIndex={url:'assets/data/analytic-source/vector-index-'+oldSha+'.json.gz',sha256:oldSha,decodedSha256:hash(oldRaw),encoding:'gzip',decodedBytes:oldRaw.length,compressedBytes:oldPacked.length};
 const stage=new Map([[oldIndex.url,oldPacked],...[fine,a,b].map(spec=>[spec.url,data.get(spec.sha256)])]);
 const packaged=packageVectorWorldTransport({index:oldIndex},{read:p=>stage.get(p),emit:(p,bytes)=>stage.set(p,bytes),remove:p=>stage.delete(p)});
 assert.equal(stage.size,3);assert.equal(stage.has(fine.url),true);assert.equal(stage.has(a.url),false);assert.equal(stage.has(b.url),false);assert.equal(stage.has(oldIndex.url),false);
 const {gunzipSync}=await import('node:zlib'),after=JSON.parse(gunzipSync(stage.get(packaged.index.url)));
 assert.deepEqual(after.chunks,out);
 // The frontend owns an append-only global membership set across map projects.
 // Do not ever register a superseded member in that set, or another view's
 // existing asset may be deleted and the cached Pages snapshot will fail.
 const globalFiles=new Map([[b.url,data.get(b.sha256)]]),globalMembership=new Set([b.url]);
 const staged=await stageVectorWorldTransport(async emit=>{
  emit(oldIndex.url,oldPacked);for(const v of [fine,a,b])emit(v.url,data.get(v.sha256));
  return {index:oldIndex};
 },(path,bytes)=>{globalMembership.add(path);globalFiles.set(path,bytes);});
 assert.deepEqual(staged,packaged);
 assert.equal(globalFiles.has(b.url),true);assert.equal(globalFiles.has(a.url),false);
 assert.equal(globalFiles.has(oldIndex.url),false);
 assert.deepEqual([...globalMembership].sort(),[...globalFiles.keys()].sort());
});

test('publication gate independently verifies private exact role derivation and outer gzip decoded offsets; artifact-only gate fails closed',async()=>{
 const {deriveHistoricCoarseOnly}=await import('../../../scripts/lib/globe-analytic-coarse-only-publication.mjs');
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {gunzipSync,gzipSync}=await import('node:zlib');
 const {spec,assets}=build(fixture(),cache()),files=new Map([...assets].map(([path,b])=>[path,{sha256:hash(b),bytes:b.length}]));
 const emitBytes=(path,b)=>{assets.set(path,b);files.set(path,{sha256:hash(b),bytes:b.length});};
 const emit=(name)=>{const b=Buffer.from(name),sha256=hash(b),url='assets/data/analytic-source/'+name+'-'+sha256+'.json.gz';emitBytes(url,b);return {url,sha256,encoding:'gzip',compressedBytes:b.length,decodedBytes:b.length};};
 const json=(value,prefix)=>{const raw=Buffer.from(JSON.stringify(value)),b=gzipSync(raw,{level:6,mtime:0}),sha256=hash(b),url='assets/data/analytic-source/'+prefix+sha256+'.json.gz';emitBytes(url,b);return {url,sha256,decodedSha256:hash(raw),encoding:'gzip',compressedBytes:b.length,decodedBytes:raw.length};};
 const d='a'.repeat(64),box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},physicalCatalog={waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},
 physical=await buildAnalyticPhysicalArchive({physical:physicalCatalog,physicalSha256:d,hydroSha256:d,sourceFactory:()=>createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box}]),emit:emitBytes});
 const a={...spec,physical,schemaVersion:1,renderer:'analytic-source-v1',coreRead:{},countryLabels:emit('labels'),physicalCatalog:'land',physicalCatalogSha256:d,hydroCatalog:'lake',hydroCatalogSha256:d,territorialCatalogSha256:d},history=inspectionFixture(assets,files),catalogs={territorial:{sha256:d},physicalLand:{catalog:'land',sha256:d},lakes:{catalog:'lake',sha256:d},preparedMeshes:{current:false}};
 const from='1924-12-31',to='1925-05-31',pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,physicalSha256:physical.manifestSha256,from,to},exactFiles=new Map(),exactAssets={};
 const samples=[{kind:'face',face:0,faces:[]}],uniform={nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples,maxDepth:0,maxRuns:0,maxSlabs:0};
 const split={nodes:[[2,0,2,0]],children:[],slabs:[[0,.5,0,1],[.5,1,1,1]],runs:[[1,1,0,0],[1,1,0,0]],samples,maxDepth:0,maxRuns:1,maxSlabs:2};
 const id=p=>{const raw=Buffer.from(encodeVectorRoleProgram(p)),b=gzipSync(raw,{level:6,mtime:0}),sha256=hash(b),url='assets/data/analytic-source/role-program-'+sha256+'.bin.gz';exactFiles.set(url,b);exactAssets[sha256]={url,sha256,decodedSha256:hash(raw),encoding:'gzip',compressedBytes:b.length,decodedBytes:raw.length};return sha256;};
 const u=id(uniform),s=id(split),blank=[[from,to,u]],roots=Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:{territory:i===0?[[from,to,s]]:blank,land:blank,water:blank,lake:blank}}));
 const exact={schema:1,...pins,roots,assets:exactAssets},readExact=a=>exactFiles.get(a.url),staged=new Map(),{index:coarse,proof}=deriveHistoricCoarseOnly(exact,{readExact,emit:(p,b)=>staged.set(p,b)});
 const {coarseByExact:_,...index}=bundleHistoricRolePrograms({...coarse,coarseByExact:Object.fromEntries(Object.keys(coarse.assets).map(id=>[id,id]))},{read:p=>staged.get(p),emit:(p,b)=>staged.set(p,b),remove:p=>staged.delete(p),outerGzip:true});
 for(const [p,b]of staged)emitBytes(p,b);
 assert(Object.values(index.assets).some(a=>a.bundle?.memberEncoding==='decoded'));
 assert(![...exactFiles.keys()].some(p=>files.has(p)));
 const asSpec=index=>({...a,historicRolePrograms:{sourceDigest:pins.sourceDigest,archiveSha256:pins.archiveSha256,physicalSha256:pins.physicalSha256,range:{from,to},coarseOnly:true,coarseTolerance:.025,coarseDerivationSha256:coarse.coarseDerivationSha256,index:json(index,'historic-role-index-'),owners:json({schema:1,...pins,histories:[]},'historic-role-owners-')}});
 const valid=asSpec(index);
 assert.throws(()=>verifyAnalyticPagesArchive(valid,history,files,p=>assets.get(p),catalogs),/Missing private historical/);
 assert.equal(verifyAnalyticPagesArchive(valid,history,files,p=>assets.get(p),catalogs,null,{coarseProof:{proof,readExact}}),true);
 const wrong=structuredClone(index);Object.values(wrong.assets).at(-1).bundleOffset++;
 assert.throws(()=>verifyAnalyticPagesArchive(asSpec(wrong),history,files,p=>assets.get(p),catalogs,null,{coarseProof:{proof,readExact}}),/historic role bundle/);
 const bytes=Object.values(index.assets)[0].bundle;const packed=assets.get(bytes.url);assert.equal(hash(gunzipSync(packed)),bytes.decodedSha256);
 assert.throws(()=>verifyAnalyticPagesArchive(valid,history,files,p=>assets.get(p),catalogs,null,{coarseProof:{proof,readExact:()=>Buffer.from('corrupt')}}),/derivation mismatch/);
});
