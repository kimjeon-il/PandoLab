import {decodePool} from '../../../src/geometry/territory-pool.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {Blob} from 'node:buffer';
import {gunzipSync as unpack,gzipSync as pack} from 'node:zlib';
import {inspectionSource} from '../../../src/data/inspection-source.js';
import {prepareTopology,storeFaceIndex} from '../../../scripts/lib/globe-analytic-topology.mjs';
import {createHash} from 'node:crypto';
import {analyticBandGrid,buildAnalyticArchive,buildAnalyticPhysicalArchive,buildAnalyticMetadata,analyticChunkBase} from '../../../scripts/lib/globe-analytic-build.mjs';
import {readFileSync as sourceBytes} from 'node:fs';
import {verifyAnalyticPagesArchive} from '../../../scripts/lib/globe-analytic-pages-identity.mjs';
import {readGlobeOutlines} from '../../../scripts/lib/globe-analytic-outlines.mjs';
import {facePeriods} from '../../../scripts/lib/globe-face-periods.mjs';
import {createAnalyticInputReader,analyticWorldRoot as root} from '../../../scripts/lib/globe-analytic-source.mjs';
import {createAnalyticPhysicalCatalog} from '../../../src/rendering/globe-analytic-physical.js';
import {createStreamingAnalyticBandReader} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
test('SQLite candidate stores world pages once and can reassemble the exact transfer after restart',async t=>{
 const {territoryStore}=await import('../../../tools/data/territory-store.mjs');
 const {planEdition}=await import('../../../tools/data/library-editions.mjs');
 const {encodeFaceManifest,faceManifestHeader}=await import('../../../scripts/lib/globe-analytic-source.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os'),{join}=await import('node:path');
 const path=mkdtempSync(join(tmpdir(),'pando-edition-'));
 let s=territoryStore(path);
 t.after(()=>{s.close();rmSync(path,{recursive:true});});
 const source=fixture();
 storeFaceIndex(source,null,analyticBandGrid);
 const manifestPath=root+'manifest.json',manifest=JSON.parse(source.get(manifestPath));
 const bytes=encodeFaceManifest(manifest);
 assert.deepEqual(JSON.parse(bytes),manifest);
 for(const [kind,rows] of Object.entries(manifest.chunks))
  assert.deepEqual(faceManifestHeader(bytes).chunks[kind],rows.map(({file,sha256})=>({file,sha256})));
 bytes[1]^=1;
 assert.throws(()=>faceManifestHeader(bytes),/Modified face manifest/);
 const files=Object.fromEntries([...source].map(([p,b])=>[p,{stored:p,encoding:'identity',bytes:b.length,sha256:hash(b)}]));
 const plan=planEdition({revision:'a'.repeat(40),index:{files:{}}},{files},source);
 const ed=s.install(plan.revision,files,p=>source.get(p),{prepared:plan});
 const slices=s.db.prepare('SELECT count(*) AS n FROM prepared_slice WHERE edition=?').get(ed);
 assert.equal(slices.n,[...source.keys()].filter(p=>p.startsWith(root)&&plan.locations[p].object).length);
 s.close();s=territoryStore(path);
 assert.deepEqual(s.prepared(plan.revision).batches,plan.batches);
 const render=root+manifest.chunks.render[0].file;
 assert.deepEqual(s.read(plan.revision,render),source.get(render));
 const block=s.db.prepare('SELECT id,body FROM block JOIN member ON member.block=block.id WHERE edition=? AND path=?').get(ed,render);
 const replace=s.db.prepare('UPDATE block SET body=? WHERE id=?');
 replace.run(Buffer.alloc(block.body.length),block.id);
 assert.throws(()=>s.prepared(plan.revision),/damaged prepared pack/);
 assert.throws(()=>s.install(plan.revision,files,p=>source.get(p),{prepared:plan}));
 assert.throws(()=>s.published(plan.revision,s.active()));
 assert.equal(s.active(),undefined);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM prepared_slice').get().n,slices.n);
 replace.run(block.body,block.id);
 assert.deepEqual(s.prepared(plan.revision).batches,plan.batches);
 s.published(plan.revision,s.active());
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM prepared_slice').get().n,0);
 assert.deepEqual(s.read(plan.revision,render),source.get(render));
});

test('SQLite edition rollback, recovery and row-level owner versioning',async t=>{
 const {territoryStore,groupSuccessors}=await import('../../../tools/data/territory-store.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os'),{join}=await import('node:path');
 const path=mkdtempSync(join(tmpdir(),'pando-edition-'));
 let s=territoryStore(path);
 t.after(()=>{s.close();rmSync(path,{recursive:true});});
 const entries=f=>Object.fromEntries([...f].map(([k,v])=>[k,{sha256:hash(v),bytes:v.length}]));
 const first=fixture(),second=fixture(true);
 storeFaceIndex(first,null,analyticBandGrid);
 storeFaceIndex(second,null,analyticBandGrid);
 const links=groupSuccessors([2,4,7].map(child=>({kind:'face',parent:1,day:'1945-08-25',child})));
 assert.equal(links.length,1);
 s.install('first',entries(first),k=>first.get(k),{activate:true,links});
 assert.deepEqual(s.db.prepare('SELECT number FROM lineage JOIN object ON child=id WHERE day=? ORDER BY number')
  .all('1945-08-25').map(r=>r.number),[2,4,7]);
 assert.equal(s.verify('first',entries(first)).faces,2);
 s.install('same-world',entries(first),()=>assert.fail('catalog-only change reloaded geometry'),{expected:null});
 assert.deepEqual(s.read('same-world',root+'manifest.json'),first.get(root+'manifest.json'));
 assert.equal(s.db.prepare('SELECT count(*) n FROM member WHERE edition=?').get(s.lookup('same-world')).n,0);
 // A pending upload survives restart without moving the active pointer.
 const packed=Buffer.from('verified draft'),revision=hash(packed).slice(0,40);
 const object=Buffer.from('pending pack'),batches=new Map([[hash(object),object]]);
 const pending=new Map(first),manifestPath=root+'manifest.json';
 const large={...JSON.parse(first.get(manifestPath)),padding:'z'.repeat(700000)};
 pending.set(manifestPath,Buffer.from(JSON.stringify(large)));
 const prepared={revision,packed,batches};
 s.install(revision,entries(pending),k=>pending.get(k),{prepared});
 s.close();s=territoryStore(path);
 assert.deepEqual(s.read(revision,manifestPath),pending.get(manifestPath));
 assert.deepEqual(s.prepared(revision),prepared);
 assert.equal(s.active(),'first');
 const next=Buffer.from('moved place edition'),retry={packed:next,revision:hash(next).slice(0,40),batches};
 const alias=s.install(retry.revision,entries(pending),()=>assert.fail('rebuilt identical world'),{prepared:retry});
 assert.equal(s.db.prepare('SELECT parent FROM edition_parent WHERE edition=?').get(alias).parent,s.lookup(revision));
 assert.deepEqual(s.prepared(retry.revision),retry);
 assert.deepEqual(s.read(retry.revision,manifestPath),pending.get(manifestPath));
 s.published(retry.revision,'first');
 s.published('first',retry.revision);
 const pieces=()=>s.db.prepare('SELECT count(*) n FROM manifest_piece').get().n;
 const before=pieces();
 const appended=new Map(pending).set(manifestPath,Buffer.from(JSON.stringify({...large,extra:true})));
 s.install('appended',entries(appended),k=>appended.get(k),{expected:revision});
 assert.equal(pieces(),before+1);
 const owner=root+'owner/00000.json';
 const mismatch=entries(pending);
 mismatch[owner].sha256=hash(second.get(owner));
 const noLoad=()=>assert.fail('an installed revision should only need member receipts');
 assert.throws(()=>s.install(revision,mismatch,noLoad,{activate:true}),/revision member mismatch/);
 mismatch[owner]={...entries(pending)[owner],bytes:1};
 assert.throws(()=>s.install(revision,mismatch,noLoad),/revision member mismatch/);
 delete mismatch[owner];
 assert.throws(()=>s.install(revision,mismatch,noLoad),/revision member mismatch/);
 assert.equal(s.active(),'first');
 assert.deepEqual(s.prepared(revision),prepared);
 s.db.prepare('UPDATE prepared_pack SET body=zeroblob(7) WHERE edition=?').run(s.lookup(revision));
 assert.throws(()=>s.prepared(revision),/damaged prepared pack/);
 assert.throws(()=>s.install(revision,entries(first),noLoad,{prepared}),/revision member mismatch/);
 assert.throws(()=>s.prepared(revision),/damaged prepared pack/);
 s.install(revision,entries(pending),noLoad,{prepared});
 assert.deepEqual(s.prepared(revision),prepared);
 s.published(revision,'first');
 assert.equal(s.prepared(revision),undefined);
 assert.equal(s.db.prepare('SELECT count(*) n FROM prepared_pack').get().n,0);
 s.published('first',revision);
 s.transaction(()=>{
  const other=territoryStore(path);
  try{
   const catalog=entries(first);
   assert.equal(other.matchingRevision(catalog),'first');
   const page=Object.keys(catalog).find(key=>key.includes('/owner/'));
   catalog[page].sha256='0'.repeat(64);
   assert.equal(other.matchingRevision(catalog),undefined);
   assert.deepEqual(other.read('first',root+'manifest.json'),first.get(root+'manifest.json'));
   assert.equal(other.catalog('first',{id:1}),false);
  }finally{other.close();}
 });
 assert.equal(s.catalog('first',{id:1}),true);
 assert.deepEqual(s.catalog('first'),{id:1});
 // A competing installer can finish while this writer is reading new input.
 const raced=new Map(first).set(manifestPath,Buffer.from(JSON.stringify({...large,edited:true})));
 assert.throws(()=>s.install('race',entries(raced),key=>{
  const other=territoryStore(path);
  try{other.install('race',entries(first),noLoad);}finally{other.close();}
  return raced.get(key);
 },{activate:true}),/revision member mismatch/);
 assert.deepEqual(s.read('race',manifestPath),first.get(manifestPath));
 assert.equal(s.active(),'first');
 const missing=s.missing(entries(second));
 assert.ok([...missing.keys()].every(k=>!k.includes('/vertex/')&&!k.includes('/run/')&&!k.includes('/arc/')));
 assert.throws(()=>s.install('broken',entries(second),()=>Buffer.from('bad'),{activate:true}),/input mismatch/);
 assert.equal(s.lookup('broken'),undefined);
 assert.throws(()=>s.install('stale',entries(second),k=>second.get(k),{expected:'stale',activate:true}),/stale head/);
 assert.equal(s.active(),'first');
 const id=s.install('second',entries(second),k=>second.get(k));
 assert.deepEqual(s.db.prepare('SELECT kind,number,sequence FROM version JOIN object ON object.id=version.object WHERE edition=?').all(id).map(r=>[r.kind,r.number,r.sequence]),[['face',22,2]]);
 s.published('second','first');
 s.close();s=territoryStore(path);
 assert.equal(s.active(),'second');
 assert.equal(s.verify('second',entries(second)).faces,2);
 assert.equal(s.verify('first',entries(first)).faces,2);
 const member=root+'owner/00000.json';
 s.db.prepare('UPDATE block SET body=zeroblob(12) WHERE id=(SELECT block FROM member WHERE path=? AND edition=?)').run(member,id);
 assert.throws(()=>s.read('second',member));
 assert.deepEqual(s.read('first',member),first.get(member));
});

test('SQLite recovery preserves live readers and restores an evicted owner page without activating its edition',async t=>{
 const {territoryStore}=await import('../../../tools/data/territory-store.mjs');
 const {verifyPack}=await import('../../../tools/data/territory-retention.mjs');
 const {reclaimVerified}=await import('../../../tools/data/territory-maintenance.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os'),{join}=await import('node:path');
 const path=mkdtempSync(join(tmpdir(),'pando-retain-'));
 const owner=root+'owner/00000.json',old=fixture(),now=fixture(true);
 for(const f of [old,now])storeFaceIndex(f,null,analyticBandGrid);
 const bytes=old.get(owner),bundle=pack(bytes);
 let bad=true,requests=0;
 const store=territoryStore(path,{loadPack:()=>{requests++;return bad?Buffer.alloc(0):bundle;}});
 t.after(()=>{store.close();rmSync(path,{recursive:true});});
 const first='1'.repeat(40),last='2'.repeat(40);
 for(const [id,f] of [[first,old],[last,now]]){
  store.install(id,Object.fromEntries([...f].map(([p,v])=>[p,{sha256:hash(v),bytes:v.length}])),p=>f.get(p),{activate:true});
 }
 const collect=()=>reclaimVerified(store.db,path,path,fn=>fn());
 assert.equal(collect(),0);
 verifyPack(store.db,[{source:'recovery',object:hash(bundle),offset:0,length:bundle.length,encoding:'gzip',
  size:bytes.length,sha:hash(bytes)}],bundle);
 const reader=territoryStore(path);
 reader.retain(first);
 try{assert.equal(collect(),0);}finally{reader.close();}
 assert.equal(collect(),1);
 assert.equal(store.resident(first),false);
 assert.equal(store.resident(last),true);
 assert.deepEqual(store.read(last,owner),now.get(owner));
 assert.equal(requests,0);
 assert.throws(()=>store.read(first,owner),/Invalid recovery pack/);
 assert.equal(store.resident(first),false);
 bad=false;
 assert.deepEqual(store.read(first,owner),bytes);
 assert.equal(store.resident(first),true);
 assert.equal(store.db.prepare('SELECT count(*) n FROM ownership WHERE block=(SELECT block FROM edition_member WHERE edition=? AND path=?)').get(store.lookup(first),owner).n,2);
 assert.equal(store.active(),last);
 assert.equal(requests,2);
});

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
 storeFaceIndex(inputs,null,analyticBandGrid);
 const index=prepareTopology(p=>inputs.get(p),cache(),analyticBandGrid,null,()=>{},{sourceOnly:true});
 const open=()=>faceWorkspace(indexedWorkspaceData(index));
 const w=open(),other=open(),date='1920-01-01';
 const fresh=open(),resumed=open();
 const addition={id:'new',start:date,end:'1920-12-31',geometry:{
  type:'Polygon',coordinates:[[[3,0],[4,0],[4,1],[3,0]]]}};
 resumed.restoreDelta(fresh.applyDelta({request:{territories:[addition]}}));
 assert.equal(resumed.dependencyHash(addition),fresh.dependencyHash(addition));
 const boundary=w.boundaries(date,'A').find(b=>b.boundary.edge==='1').boundary;
 assert.throws(()=>w.edit({run:1,start:0,end:1,id:'A',date}),/permanent edge/);
 const edit={boundary,section:[[1,0],[1,1]],id:'A',date,inside:[[1.1,.5]],periodRange:[date,'1920-12-31']};
 const {ranges}=w.edit(edit,true);
 assert.deepEqual(ranges.map(r=>r.owners),[['A'],['B']]);
 assert.deepEqual(w.effective(date,'B'),edit.periodRange);
 for(const id of ['A','B']){
  assert.deepEqual(w.segments(date,id).get(4).map(p=>p.xy),[[1,0],[1.1,.5],[1,1]]);
  assert.ok(w.segments('1921-01-01',id).has(1));
  assert.ok(other.segments(date,id).has(1));
 }
 assert.deepEqual(w.members(date).sort(),['A','B']);
 // A new worker must restore the shared edge, including its temporal
 // limits, without asking the editor to execute the approval a second time.
 const {editCache}=await import('../../../tools/data/face-edit-cache.mjs');
 const {DatabaseSync}=await import('node:sqlite'),{deflateSync}=await import('node:zlib');
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE draft_topology(cache_key TEXT PRIMARY KEY,checksum TEXT,body BLOB,size INTEGER);CREATE TABLE edit_parts(body BLOB,ordinal INTEGER,block BLOB);CREATE TABLE edit_blocks(key BLOB,packed BLOB)');
  const raw=Buffer.from(JSON.stringify({stamp:'accepted',request:edit})),key=hash(raw);
  db.prepare('INSERT INTO edit_parts VALUES(?,0,1)').run(Buffer.from(key,'hex'));
  db.prepare('INSERT INTO edit_blocks VALUES(1,?)').run(deflateSync(raw));
  const request={stamp:'accepted',journalBody:key};
  const before=editCache(db,'world'),after=editCache(db,'world'),restored=open();
  before.apply(open(),request,before.root);
  after.apply(restored,request,after.root);
  assert.equal(after.stats.restored,1);
  assert.equal(after.stats.applied,0);
  for(const owner of ['A','B']){
   assert.deepEqual(restored.geometry(date,owner),w.geometry(date,owner));
   assert.deepEqual(restored.effective(date,owner),edit.periodRange);
  }
  db.exec("UPDATE draft_topology SET body=x'00'");
  after.apply(open(),request,after.root);
  assert.equal(after.stats.rejected,1);
  assert.equal(after.stats.applied,1);
  const otherWorld=editCache(db,'changed');
  otherWorld.apply(open(),request,otherWorld.root);
  assert.equal(otherWorld.stats.restored,0);
 }finally{db.close();}
 const changed=new Map(inputs),m=JSON.parse(changed.get(root+'manifest.json'));
 const vertices=m.chunks.vertex[0],bytes=Buffer.from(JSON.stringify([[0,0],[1,0],[1,1],[0,1],[2,0],[2,1],[1.1,.5]]));
 vertices.count++;vertices.sha256=hash(bytes);changed.set(root+vertices.file,bytes);
 const runs=m.chunks.run[0],paths=Buffer.from(JSON.stringify([[1,2],[2,3,0,1],[1,4,5,2],[1,6,2]]));
 runs.count++;runs.sha256=hash(paths);changed.set(root+runs.file,paths);
 const variants=Buffer.from(JSON.stringify([[1,...edit.periodRange,[4]]]));
 m.variants=hash(variants);changed.set(root+'variants.json',variants);
 changed.set(root+'manifest.json',Buffer.from(JSON.stringify(m)));
 storeFaceIndex(changed,inputs,analyticBandGrid);
 const restored=faceWorkspace(indexedWorkspaceData(prepareTopology(p=>changed.get(p),null,analyticBandGrid,null)));
 for(const id of ['A','B']){
  assert.deepEqual(restored.segments(date,id).get(4).map(p=>p.xy),[[1,0],[1.1,.5],[1,1]]);
  assert.ok(restored.segments('1921-01-01',id).has(1));
 }
 assert.throws(()=>w.edit({face:11,from:'A',owner:'B',start:date,end:date}),/last face/);
});

test('stored face index survives a cold read and ownership edits preserve spatial pages',async()=>{
 const a=fixture(),b=fixture(true),manifest=root+'manifest.json';
 storeFaceIndex(a,null,analyticBandGrid);
 const messages=[];
 storeFaceIndex(b,a,analyticBandGrid,m=>messages.push(m));
 assert.match(messages.at(-1),/classified 0/);
 const partial=fixture(true),old=fixture(),receipts={},requested=new Set();
 old.set(manifest,a.get(manifest));
 for(const [path,bytes]of a)receipts[path]={sha256:hash(bytes)};
 const archive={receipts,read:path=>{requested.add(path);return a.get(path);}};
 const pages=storeFaceIndex(partial,old,analyticBandGrid,undefined,archive);
 assert.deepEqual(partial.get(manifest),b.get(manifest));
 const reused=pages.filter(s=>!partial.has(root+s.file));
 assert.ok(reused.some(s=>!requested.has(root+s.file)));
 for(const s of reused)assert.equal(receipts[root+s.file].sha256,s.sha256);
 delete receipts[root+reused[0].file];
 assert.throws(()=>storeFaceIndex(fixture(true),old,analyticBandGrid,undefined,archive),/unbound retained page/);
 function open(files,sourceOnly){
  const read=createAnalyticInputReader(p=>files.get(p));
  return prepareTopology(read,null,analyticBandGrid,sourceOnly?null:'2026-12-31',()=>{},{sourceOnly});
 }
 const review=open(a,true),viewer=open(b,false);
 const {createOutlineLookup,indexedOutlineData}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
 const {outlineCoordinates}=await import('../../../src/geometry/face-outline.js');
 const data=indexedOutlineData(viewer,new Set(['C']));
 const geometryRef=facePeriods(readGlobeOutlines(p=>b.get(p))).get('C')[0].ref;
 const lookup=createOutlineLookup(data,[{objectRef:{domain:'territorial',id:'C'},geometryRef,validFrom:'1900-01-01',validTo:null}]);
 const outline=lookup.boundary('C',geometryRef);
 assert.deepEqual(outlineCoordinates(outline.polygons,lookup.arcs),[[[[10,10],[11,10],[11,11],[10,11],[10,10]]]]);
 assert.equal(review.stored,true);
 assert.equal(viewer.stored,true);
 assert.deepEqual(review.db.get('o',22)[0].ids,['B']);
 assert.deepEqual(viewer.db.get('o',22)[0].ids,['C']);
 const {createAnalyticBandReader}=await import('../../../src/rendering/globe-analytic-band-reader.js');
 const {spec,assets}=build(b,null);
 const transport=JSON.parse(assets.get(spec.manifest.url));
 assert.equal(transport.format,'signed-face-index');
 const {signedFaceOwnerTable,createHistoricRoleOwnerResolver}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,from:'1800-01-01',to:'2030-12-31'};
 const owners=new Map(Object.values(transport.pools.owner).map(({sha256})=>
  [sha256,JSON.parse(unpack(assets.get(spec.chunkBase+sha256+'.gz')))]));
 const resolver=createHistoricRoleOwnerResolver(signedFaceOwnerTable(transport,pins,owners),pins);
 const world={territory:[{faces:[22]}]};
 assert.deepEqual(resolver.resolve(world,'1900-01-01').get(22),['C']);
 assert.throws(()=>resolver.resolve(world,'1899-12-31'),/inactive face/);
 assert.throws(()=>signedFaceOwnerTable(transport,pins,new Map()),/owner page/);
 const requests=new Set();
 const reader=await createAnalyticBandReader(transport,{...spec,getChunk:id=>{
  assert.ok(!requests.has(id));requests.add(id);
  return assets.get(spec.chunkBase+id+'.gz');
 }});
 const scope=await reader(8,15,{projectedDay:'2026-12-31'});
 assert.deepEqual(scope.ownerHistories.get(22)[0].ids,['C']);
 assert.deepEqual(scope.segments.map(s=>s.points),[viewer.path(viewer.db.get('a',2).refs)]);
 requests.clear();
 assert.deepEqual((await reader(8,15,{projectedDay:'1899-12-31'})).segments,[]);
 assert.deepEqual(viewer.path(viewer.db.get('a',2).refs),[[10,10],[11,10],[11,11],[10,11],[10,10]]);
 for(const key of ['a:0','s:0','ra:0','vr:0']){
  assert.ok(review.base.pages[key]);
  assert.equal(review.base.pages[key],viewer.base.pages[key]);
 }
 const bad=new Map(b);
 bad.delete(root+'render/'+viewer.base.pages['ra:0']+'.json.gz');
 assert.throws(()=>open(bad,true).db.get('ra',1),/render page|analytic input/);
 const stale=JSON.parse(b.get(manifest));
 stale.chunks.owner[0].sha256='0'.repeat(64);
 bad.set(manifest,Buffer.from(JSON.stringify(stale)));
 assert.throws(()=>open(bad,false),/stale render index/);
 const failed=fixture(true),original=failed.get(manifest);
 failed.set(root+'owner/00000.json',Buffer.from('[]'));
 assert.throws(()=>storeFaceIndex(failed,a,analyticBandGrid),/source mismatch/);
 assert.equal(failed.get(manifest),original);
 assert.deepEqual(open(a,true).db.get('o',22)[0].ids,['B']);
});

test('saved presentation resolves label, bounds and inspection through the same vertex pool',async()=>{
 const {storeFacePresentation,buildInspection,readStoredOutline}=await import('../../../scripts/lib/globe-analytic-inspection.mjs');
 const prior=fixture(),files=fixture(),changed=new Map(),removalReceipts=new Map();
 storeFaceIndex(files,null,analyticBandGrid);
 const read=p=>files.get(p),data=readGlobeOutlines(read),geometryRef=facePeriods(data).get('B')[0].ref;
 const shape={type:'MultiPolygon',coordinates:[[[[10,10],[11,10],[11,11],[10,11],[10,10]]]]};
 const content=hash(JSON.stringify(shape)),asset={...geometryRef,contentSha256:content};
 const bindings=[{objectRef:{domain:'territorial',id:'B'},geometryRef,validFrom:'1900-01-01',validTo:null}];
 const index={geometryAssets:[asset],readIndex:{records:{geometryBindings:bindings}}};
 const args={data,index,files,prior,changed,removalReceipts,d3Source:sourceBytes('assets/js-vendor/d3.min.js')};
 assert.equal(storeFacePresentation(args),1);
 const next=new Map(files);
 const delta=new Map([[root+'manifest.json',prior.get(root+'manifest.json')]]);
 assert.equal(storeFacePresentation({...args,files:next,prior:files,changed:delta}),0);
 assert.equal(delta.size,0);
 const manifest=JSON.parse(read(root+'manifest.json')),saved=manifest.chunks.presentation[0],requests=[];
 // An identical vertex count is not proof of an unchanged page.
 const before=structuredClone(manifest);
 before.chunks.vertex[saved.pages[0]].sha256=hash('different page with same count');
 const vertexNumbers=new WeakMap(data.topology.points.map(({xy},i)=>[xy,i]));
 assert.equal(storeFacePresentation({...args,files:new Map(files),prior:files,changed:new Map(),
  delta:{prior:before,manifest:structuredClone(manifest),vertexNumbers}}),1);
 const sparse=new Map(files),path=root+saved.file;
 sparse.delete(path);
 const edit={...args,files:new Map(sparse),prior:sparse,changed:new Map(),removalReceipts:new Map()};
 assert.throws(()=>storeFacePresentation(edit),/Missing stored inspection/);
 edit.receipts={[path]:{sha256:saved.sha256}};
 assert.equal(storeFacePresentation(edit),0);
 assert.equal(edit.changed.size,0);
 assert.equal(edit.removalReceipts.size,0);
 storeFacePresentation({...edit,index:{geometryAssets:[],readIndex:{records:{geometryBindings:[]}}}});
 assert.deepEqual(edit.removalReceipts.get(path),{path,sha256:saved.sha256});
 const direct=createAnalyticInputReader(p=>{requests.push(p);return read(p);});
 assert.deepEqual(readStoredOutline(direct,manifest,saved),shape);
 const page=manifest.chunks.vertex[saved.pages[0]];
 const decoded=direct.vertexRows(page);
 assert.equal(direct.vertexRows({...page}),decoded);
 assert.throws(()=>direct.vertexRows({...page,count:page.count+1}),/Incomplete stored vertex page/);
 assert.deepEqual(readStoredOutline(direct,manifest,saved),shape);
 assert.deepEqual(new Set(requests),new Set([root+'manifest.json',root+saved.file,root+'vertex/00000.json']));
 const bad=createAnalyticInputReader(p=>p.endsWith('/vertex/00000.json')?Buffer.from('[]'):read(p));
 assert.throws(()=>readStoredOutline(bad,manifest,saved),/Invalid pinned analytic input/);
 const topology=prepareTopology(read,null,analyticBandGrid,null);
 const assets=new Map(),emit=(key,bytes)=>assets.set(key,bytes);
 const reuse=cache(),allAssets=new Map([[JSON.stringify([geometryRef.id,geometryRef.version]),asset]]);
 buildAnalyticArchive({readPinnedData:read,emit,topology,reuse});
 const result=buildInspection({topology,bindings,allAssets,readPinnedData:read,vertices:topology.vertexTransport,emit,reuse});
 const replay=new Map(),write=(path,b)=>replay.set(path,b);
 const warm=prepareTopology(read,null,analyticBandGrid,null);
 buildAnalyticArchive({readPinnedData:read,emit:write,topology:warm,reuse});
 const noRead=()=>assert.fail('Unchanged stored outline fetched twice');
 noRead.prepare=noRead;
 buildInspection({topology:warm,bindings,allAssets,readPinnedData:noRead,vertices:warm.vertexTransport,emit:write,reuse});
 assert.deepEqual(replay,assets);
 assert.deepEqual(result.geometryFor(content),shape);
 assert.ok(result.anchors.get(content).label.coordinate.length===2);
 assert.deepEqual(result.outlineBoxes.get(content),[[10,10,11,11]]);
 const inspector=inspectionSource(result.historyBounds,{async loadAsset(spec,kind,id,name,parse){
  return {value:parse(unpack(assets.get(new URL(spec.url).pathname.slice(1))))};
 }},'https://example.invalid/');
 assert.deepEqual(await inspector.coordinates(content),shape.coordinates);
 const {decodeInspection,encodeInspection}=await import('../../../src/geometry/territory-pool.js');
 const raw=unpack(assets.get(result.bounds.outlines[content].url));
 assert.deepEqual(decodeInspection(raw),{rings:[[[4,5,6,7]]]});
 assert.throws(()=>encodeInspection({rings:[[[4,-1,6,7]]]}),/Invalid territory pool/);
 assert.throws(()=>decodeInspection(raw.subarray(0,-1)),/Invalid territory pool/);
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
 // Reverse run lookups are first needed by labels, after band preparation.
 reuse.has=(kind,key)=>reuse.rows.has(JSON.stringify([kind,key]));
 const key=repaired.base.pages['ra:0'];
 assert.ok(reuse.rows.delete(JSON.stringify(['analytic-topology-page',key])));
 const viewer=prepareTopology(read,reuse,analyticBandGrid,'2026-12-31');
 assert.deepEqual(viewer.db.get('ra',1),repaired.db.get('ra',1));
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
  return {assets,computed,messages,requested};
 }
 const reuse=cache(),initial=await edition(11,reuse),changed=await edition(11.5,reuse);
 assert.equal(initial.computed.length,2);
 assert.deepEqual(changed.requested,[root+'vertex/00000.json']);
 assert.ok(changed.messages.some(s=>s.endsWith('classified 1 verified faces 1')));
 assert.ok(changed.messages.some(s=>s.startsWith('analytic signed outlines built 1 reused 1')));
 assert.deepEqual(changed.computed,[[11.5,10.25]]);
 assert.deepEqual(changed.assets,(await edition(11.5)).assets);
 const dated=await edition(11.5,reuse,true);
 assert.deepEqual(dated.requested,[root+'vertex/00000.json',root+'run/00000.json',root+'variants.json']);
 assert.ok(dated.messages.some(s=>s.endsWith('classified 1 verified faces 1')));
 assert.ok(dated.messages.some(s=>s.startsWith('analytic signed outlines built 0 reused 2')));
 assert.deepEqual(dated.computed,[]);
 assert.ok([...dated.assets.keys()].some(path=>path.startsWith(analyticChunkBase)&&!changed.assets.has(path)));
 assert.deepEqual(dated.assets,(await edition(11.5,undefined,true)).assets);
});
test('identical signed pages share a single archive read even after a bad cache entry',()=>{
 const bytes=Buffer.from('[[1,2]]'),sha256=hash(bytes);
 const specs=['a','b'].map(file=>({file,sha256,count:1}));
 const reuse=cache();
 reuse.put('analytic-input',sha256,Buffer.from('[[2,1]]'));
 const calls=[];
 const read=createAnalyticInputReader(()=>assert.fail('expected one batch'),paths=>{
  calls.push(paths);
  return new Map(paths.map(path=>[path,bytes]));
 },reuse);
 read.manifest={chunks:{vertex:specs}};
 read.prepare(specs);
 assert.deepEqual(calls,[[root+'a']]);
 assert.deepEqual(read(root+'b'),bytes);
 assert.deepEqual(reuse.get('analytic-input',sha256),bytes);
});

test('corrupt cached bytes rejected instead of silently emitted',()=>{
 const reuse=cache(),one=build(fixture(),reuse),chunk=[...one.assets].find(([path])=>path.endsWith('.gz'));
 const key=JSON.parse(one.assets.get(one.spec.manifest.url)).bands.flatMap(b=>b.chunks)[0].contentSha256,bad=Buffer.from(chunk[1]);bad[2]^=1;
 reuse.put('analytic-band-chunk',key,{bytes:bad,sha256:hash(chunk[1])});
 assert.throws(()=>build(fixture(),reuse),/Invalid analytic cached chunk/);
 assert.throws(()=>build(fixture(true),reuse),/Invalid analytic cached chunk/);
});
test('world snapshot streams bounded pages and recovers verified blocks after local damage',async()=>{
 const {writeRoleSnapshot,readRoleSnapshot,primeRoleSnapshot}=await import('../../../src/rendering/analytic-role-snapshot.js');
 const page=1024*1024,budget=6*page,day='1917-02-01',keys={geometry:'world-a',owners:'owners-a'};
 const rows=new Float32Array(page/4+32),points=new Float32Array(9*30000+2);
 rows[page/4-1]=17;rows[page/4]=23;points[page/4+1]=41;
 const cells=[{key:'first',rows:new Float32Array(9)},{key:'second',rows:points.subarray(1,-1)}];
 const bytes=cells.reduce((size,c)=>size+c.rows.byteLength,0);
 rows.strokes={cells,counts:[1,2,3,4],bytes,segments:bytes/36};
 const world={rows,territory:[{face:0},{face:22}],physical:[],edges:[['source',0,1,2],['spans',4,5,page/16+1]]};
 const owners=new Map([[22,['A']]]),parts=[];
 let saved=new Blob(),maxRead=0,maxWrite=0,readBytes=0;
 const handle={
  async getFile(){return {size:saved.size,slice(start,end){
   const value=saved.slice(start,end);maxRead=Math.max(maxRead,value.size);readBytes+=value.size;return value;
  }};},
  async createWritable(){return {
   async write(value){parts.push(new Blob([value]));maxWrite=Math.max(maxWrite,value.byteLength);},
   async close(){saved=new Blob(parts);}
  };}
 };
 const storage={getDirectory:async()=>({getFileHandle:async()=>handle})};
 const load=(changes={},limit=budget)=>readRoleSnapshot({...keys,...changes},day,limit,storage);
 assert.equal(await writeRoleSnapshot(keys,{from:day,to:day},world,owners,budget,storage),true);
 const first=primeRoleSnapshot(budget,storage);
 assert.equal(await first.available,true);
 assert.equal(await primeRoleSnapshot(saved.size-1,storage).available,false);
 const restored=await first.take(keys,day);
 assert.equal(first.take(keys,day),null);
 assert.equal((await primeRoleSnapshot(budget,storage).take({...keys,owners:'stale'},day)).active,null);
 assert.ok((await primeRoleSnapshot(budget,storage).take(keys,'1945-01-01')).previous);
 assert.deepEqual(restored.active,owners);
 assert.deepEqual(restored.world.rows,rows);
 assert.equal(restored.world.rows.buffer.byteLength,rows.byteLength);
 assert.equal(restored.world.rows.strokes.cells[1].rows.buffer.byteLength,cells[1].rows.byteLength);
 assert.ok(maxRead<=page&&maxWrite<=page);
 assert.equal((await load({owners:'owners-b'})).active,null);
 readBytes=0;
 const {previous}=await load({geometry:'world-b'});
 assert.ok(readBytes<=saved.size-bytes);
 assert.deepEqual(previous.edges,world.edges);
 assert.equal(previous.rows[page/4],23);
 assert.equal(previous.rows.strokes,undefined);
 const good=saved;
 assert.equal(await load({},good.size-1),null);
 const directory=good.size-parts.at(-1).size-parts.at(-2).size;
 const manifest=JSON.parse(await parts.at(-2).text());
 const chains=manifest.pages.slice(0,manifest.pages.findIndex(([kind])=>kind==='chains')).reduce((total,[,size])=>total+size,0);
 for(const offset of [page+7,chains,directory-1,directory]){
  const x=new Uint8Array(await good.slice(offset,offset+1).arrayBuffer());
  x[0]^=1;
  saved=new Blob([good.slice(0,offset),x,good.slice(offset+1)]);
  const result=await load();
  if(offset===directory)assert.equal(result,null);
  else if(offset===chains){
   assert.equal(result.active,null);
   assert.deepEqual(result.world.rows,rows);
  }else if(offset===directory-1){
   assert.deepEqual(result.active,owners);
   assert.equal(result.world.rows.strokes,undefined);
   assert.deepEqual(result.world.rows.slice(),rows.slice());
  }else{
   assert.equal(result.world,undefined);
   assert.deepEqual(result.previous.edges,[world.edges[0]]);
   assert.equal(result.previous.rows[page/4-1],17);
  }
 }
 saved=good;
 let aborted=false;
 handle.createWritable=async()=>({write:async()=>{},abort:async()=>{aborted=true;}});
 assert.equal(await writeRoleSnapshot(keys,{from:day,to:day},world,owners,good.size-1,storage),false);
 assert.equal(aborted,true);
 assert.deepEqual((await load()).world.rows,rows);
});

test('publication fails closed on legacy packets or changed source receipt',async()=>{
 const input=fixture();storeFaceIndex(input,null,analyticBandGrid);
 const {storeFacePresentation,buildInspection}=await import('../../../scripts/lib/globe-analytic-inspection.mjs');
 const read=p=>input.get(p),data=readGlobeOutlines(read),geometryRef=facePeriods(data).get('B')[0].ref;
 const asset={...geometryRef,contentSha256:hash(JSON.stringify({type:'MultiPolygon',coordinates:[[[[10,10],[11,10],[11,11],[10,11],[10,10]]]]}))};
 const bindings=[{objectRef:{domain:'territorial',id:'B'},geometryRef,validFrom:'1900-01-01',validTo:null}];
 storeFacePresentation({data,index:{geometryAssets:[asset],readIndex:{records:{geometryBindings:bindings}}},files:input,prior:fixture(),
  changed:new Map(),removalReceipts:new Map(),d3Source:sourceBytes('assets/js-vendor/d3.min.js')});
 const topology=prepareTopology(read,null,analyticBandGrid,null);
 const {spec,assets}=build(input,null,{topology});
 const {historyBounds:b}=buildInspection({topology,bindings,allAssets:new Map([[JSON.stringify([asset.id,asset.version]),asset]]),
  vertices:topology.vertexTransport,readPinnedData:read,emit:(p,bytes)=>assets.set(p,bytes)});
 const files=new Map([...assets].map(([path,bytes])=>[path,{sha256:hash(bytes),bytes:bytes.length}]));
 const emit=(name)=>{const b=Buffer.from(name),sha256=hash(b),url='assets/data/analytic-source/'+name+'-'+sha256+'.json.gz';files.set(url,{sha256,bytes:b.length});return {url,sha256,encoding:'gzip',compressedBytes:b.length,decodedBytes:b.length};};
 const d='a'.repeat(64),box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},physicalCatalog={waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},source=createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box}]);
 const physical=await buildAnalyticPhysicalArchive({physical:physicalCatalog,physicalSha256:d,hydroSha256:d,sourceFactory:()=>source,emit:(p,b)=>{assets.set(p,b);files.set(p,{sha256:hash(b),bytes:b.length});}});
 const a={...spec,physical,schemaVersion:1,renderer:'analytic-source-v1',coreRead:{},countryLabels:emit('labels'),physicalCatalog:'land',physicalCatalogSha256:d,hydroCatalog:'lake',hydroCatalogSha256:d,territorialCatalogSha256:d};
 const catalogs={territorial:{sha256:d},physicalLand:{catalog:'land',sha256:d},lakes:{catalog:'lake',sha256:d},preparedMeshes:{current:false}};
 assert.throws(()=>verifyAnalyticPagesArchive(a,b,files,p=>assets.get(p),catalogs),/Missing signed face source/);
 a.faceSource='signed-face-index';
 assert.equal(verifyAnalyticPagesArchive(a,b,files,p=>assets.get(p),catalogs),true);
 const {openSignedFaceWorld}=await import('../../../src/rendering/signed-face-world.js');
 const {queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const {extractVectorStrokeRows}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 let blob=null;
 const storage={getDirectory:async()=>({getFileHandle:async()=>({
  getFile:async()=>blob??new Blob(),
  createWritable:async()=>{const parts=[];return {write:async b=>parts.push(b),close:async()=>{blob=new Blob(parts);}};}
 })})};
 const {decodeAnalyticRows}=await import('../../../src/geometry/analytic-transfer.js');
 const loads=new Set(),archive=JSON.parse(assets.get(spec.manifest.url)),water=JSON.parse(assets.get(physical.manifest.url));
 const {loader,ownerResolver}=await openSignedFaceWorld({storage,archive,physical:water,spec:a,disposed:()=>false,json:async s=>{
  assert.ok(!loads.has(s.sha256));loads.add(s.sha256);
  const raw=unpack(assets.get(s.url));assert.equal(hash(raw),s.decodedSha256);return s.pool?decodePool(raw,s,true):s.codec?decodeAnalyticRows(raw,s):JSON.parse(raw);
 }});
 const prepare=day=>loader.prepare(day,loader.displayPlan(day).addresses,{physicalNames:{}});
 const world=await prepare('1900-01-01');
 assert.equal(queryVectorWorld(world,10.5,10.5).territory.face,22);
 assert.equal(queryVectorWorld(world,0.25,0.25).land.land,true);
 assert.equal(queryVectorWorld(world,0.25,0.25).territory.face,11);
 assert.equal(queryVectorWorld(world,5,5).territory.face,0);
 assert.deepEqual(ownerResolver.resolve(world,'1900-01-01').get(22),['B']);
 assert.deepEqual(extractVectorStrokeRows(world).counts,[8,4,0,0]);
 const {buildVectorStrokeGpuCells}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 world.rows.strokes=buildVectorStrokeGpuCells(world,{cellRoots:4});
 assert.equal(await loader.persist(),true);
 const reopen=()=>openSignedFaceWorld({storage,archive,physical:water,spec:a,disposed:()=>false,json:async()=>{throw Error('cache miss');}});
 const cached=await reopen(),day='1900-01-01';
 const restore=x=>x.loader.prepare(day,x.loader.displayPlan(day).addresses,{physicalNames:{}});
 const restored=await restore(cached);
 assert.equal(cached.loader.stats().restored,true);
 assert.deepEqual(restored.rows,world.rows);
 assert.deepEqual(cached.ownerResolver.resolve(restored,day).get(22),['B']);
 assert.equal(queryVectorWorld(restored,10.5,10.5).territory.face,22);
 const intact=blob;
 blob=new Blob([blob.slice(0,-1)]);
 await assert.rejects(restore(await reopen()),/cache miss/);
 blob=intact;
 const vertex=archive.pools.vertex[0],before=vertex.sha256;
 vertex.sha256='0'.repeat(64);
 await assert.rejects(restore(await reopen()),/cache miss/);
 vertex.sha256=before;
 assert.equal(world,await prepare('2026-12-31'));
 const earlier=await prepare('1899-12-31');
 assert.ok(earlier.reused>0);
 assert.equal(queryVectorWorld(earlier,10.5,10.5).territory.face,0);
 assert.equal(queryVectorWorld(earlier,0.25,0.25).land.land,true);
 assert.equal(queryVectorWorld(world,10.5,10.5).territory.face,22);
 loader.clear();
 const {viewerMemoryProfile}=await import('../../../src/rendering/render-cache-budget.js');
 const scoped=await openSignedFaceWorld({storage:null,profile:viewerMemoryProfile({deviceMemory:2}),archive,physical:water,spec:a,disposed:()=>false,json:async s=>{
  const raw=unpack(assets.get(s.url));return s.pool?decodePool(raw,s,true):s.codec?decodeAnalyticRows(raw,s):JSON.parse(raw);
 }});
 const camera={geographicBounds:()=>[-2,-2,2,2]};
 const near=await scoped.loader.prepare(day,scoped.loader.displayPlan(day).addresses,{physicalNames:{},camera});
 assert.ok(near.coverage);
 assert.equal(queryVectorWorld(near,0.25,0.25).territory.face,11);
 const expanded=await restore(scoped);
 assert.equal(expanded.coverage,null);
 assert.equal(queryVectorWorld(expanded,10.5,10.5).territory.face,22);
 scoped.loader.clear();
 const {projectAnalyticRenderCatalog}=await import('../../../src/rendering/analytic-render-catalog.js');
 const rawCatalog={entities:[],geometryAssets:[],sourceIdentities:[],readIndex:{schemaVersion:1,sourceHashes:[],identities:[],records:{schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]}}};
 const projection=Buffer.from(JSON.stringify(projectAnalyticRenderCatalog(rawCatalog,d))),packed=pack(projection),sha256=hash(packed),url='assets/data/analytic-source/render-catalog-'+sha256+'.json.gz';assets.set(url,packed);files.set(url,{sha256,bytes:packed.length});
 const renderCatalog={url,sha256,encoding:'gzip',catalogSha256:d,compressedBytes:packed.length,decodedBytes:projection.length,decodedSha256:hash(projection)};
 assert.equal(verifyAnalyticPagesArchive({...a,renderCatalog},b,files,p=>assets.get(p),catalogs,rawCatalog),true);
 assert.throws(()=>verifyAnalyticPagesArchive({...a,renderCatalog},b,files,p=>assets.get(p),catalogs,{...rawCatalog,sourceIdentities:[{id:'wrong'}]}),/render catalog source projection mismatch/);
 assert.throws(()=>verifyAnalyticPagesArchive({...a,sourceDigest:'b'.repeat(64)},b,files,p=>assets.get(p),catalogs),/receipt mismatch/);
 files.set('assets/data/globe-preview/old.bin.gz',{sha256:d,bytes:1});
 assert.throws(()=>verifyAnalyticPagesArchive(a,b,files,p=>assets.get(p),catalogs),/Legacy mesh/);
});

test('packed analytic members preserve exact coordinates, crossings and dated shared arc references',async()=>{
 const {decodeAnalyticRows,encodeAnalyticRows}=await import('../../../src/geometry/analytic-transfer.js');
 const {packAnalyticMembers}=await import('../../../scripts/lib/globe-analytic-build.mjs');
 const {readPhysicalMember}=await import('../../../scripts/lib/globe-analytic-physical-band.mjs');
 const tree=[0,0,1,1,1,0,1],points=[['-1/3',1.125],[4.25,'100000000000001/3']];
 const span={refs:[1,-3],from:null,to:null,sourceSha256:hash('a'),ranges:[[0,0,1]],crossings:tree};
 const arcs=[{id:3,left:0,right:9,bands:[0],...span,variants:[{...span,from:'0001-01-01',to:'1999-12-31'}]}];
 const rows=[[Number.MAX_SAFE_INTEGER,0,4,hash('b'),points,tree]];
 const entries=[['arcs',arcs],['physical',rows]].map(([codec,data])=>{
  const bytes=pack(encodeAnalyticRows(data,codec));
  return {spec:{codec,sha256:hash(bytes),rowCount:1,compressedBytes:bytes.length},bytes};
 });
 const assets=new Map();
 packAnalyticMembers('base/',entries,(path,bytes)=>assets.set(path,bytes));
 assert.equal(assets.size,1);
 for(const [i,{spec}] of entries.entries()){
  const bytes=unpack(readPhysicalMember(k=>assets.get(k),'base/',spec));
  assert.deepEqual(decodeAnalyticRows(bytes,spec),i?rows:arcs);
  if(i)assert.deepEqual(decodeAnalyticRows(bytes,spec,true)[0][4],new Float64Array([-1/3,1.125,4.25,100000000000001/3]));
  assert.throws(()=>decodeAnalyticRows(bytes.subarray(0,-1),spec));
 }
 assets.values().next().value[0]^=1;
 assert.throws(()=>readPhysicalMember(k=>assets.get(k),'base/',entries[1].spec),/invalid physical transfer/);
});

test('physical archive exact source pair cache bypasses raw reload; changed hydro preserves unchanged content',async()=>{
 const d='a'.repeat(64),e='b'.repeat(64),box={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]},physical={waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},source=createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box}]);
 const reuse=cache(),build=async(hydroSha256,sourceFactory)=>{const assets=new Map(),meta=await buildAnalyticPhysicalArchive({physical,physicalSha256:d,hydroSha256,sourceFactory,emit:(p,b)=>assets.set(p,b),reuse});return {assets,meta};};
 const a=await build(d,()=>source),b=await build(d,()=>{throw Error('unchanged source should not reload');}),c=await build(e,()=>source);
 assert.deepEqual(a.assets,b.assets);assert.deepEqual(a.assets,c.assets);assert.ok(b.meta.cachedChunks>0);assert.ok(c.meta.cachedChunks>0);
});

test('a new land edition keeps water and lake chunks and matches an uncached publication',async()=>{
 const polygon=x=>({type:'Polygon',coordinates:[[[x,0],[x+1,0],[x+1,1],[x,1],[x,0]]]});
 const physical={waterObjects:{timelineRecords:{},builtinLakeStarts:[]}};
 const reuse=cache();
 async function publish(x,records){
  const loads=[],assets=new Map();
  const rows=[{role:'land',id:'neutral-land',geometry:polygon(x)},
   {role:'water',id:'dated',geometry:polygon(4)},{role:'lake',id:'builtin',geometry:polygon(8),minZoom:1}];
  const cold=createAnalyticPhysicalCatalog(rows);
  const frame=await cold.frame('2000-01-01',{zoom:Infinity,lakesVisible:true});
  const load=role=>()=>{loads.push(role);return frame;};
  const select=async()=>({keys:{land:x,water:'dated',lake:'builtin'},activeLake:()=>true,
   land:load('land'),water:load('water'),lake:load('lake')});
  await buildAnalyticPhysicalArchive({physical,physicalSha256:hash(String(x)),hydroSha256:hash('lake'),
   from:'2000-01-01',to:'2000-12-31',sourceFactory:()=>({frame:cold.frame,select}),reuse:records,
   emit:(name,bytes)=>assets.set(name,bytes)});
  return {loads,assets};
 }
 assert.deepEqual((await publish(0,reuse)).loads,['land','water','lake']);
 const warm=await publish(1,reuse);
 assert.deepEqual(warm.loads,['land']);
 assert.deepEqual(warm.assets,(await publish(1,null)).assets);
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

test('cold territory replay rejects wrong parents, duplicate operations and corrupted deltas before activation',async t=>{
 const {territoryStore,restoreTerritory}=await import('../../../tools/data/territory-store.mjs');
 const {mkdtempSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os'),{join}=await import('node:path');
 const path=mkdtempSync(join(tmpdir(),'territory-replay-')),s=territoryStore(path);
 t.after(()=>{s.close();rmSync(path,{recursive:true});});
 const first=fixture(),second=fixture(true),key=root+'manifest.json';
 storeFaceIndex(first,null,analyticBandGrid);
 storeFaceIndex(second,null,analyticBandGrid);
 const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40),d='d'.repeat(40);
 function delta(files,base,previous){
  const raw=JSON.parse(files.get(key));
  raw.history={format:'territory-delta-v1',base,previous,edits:[{stamp:'approval',operationId:'op'}]};
  return new Map(files).set(key,Buffer.from(JSON.stringify(raw)));
 }
 const next=delta(second,a,hash(first.get(key)));
 const invalid=delta(first,b,hash(next.get(key)));
 const all=new Map([[a,first],[b,next],[c,invalid],[d,delta(second,a,'wrong')]]);
 let damage=true;
 const resolve=revision=>{
  const files=all.get(revision);
  return {revision,index:{files:Object.fromEntries([...files].map(([p,v])=>[p,{stored:p,sha256:hash(v),bytes:v.length}]))},
    decode:({stored})=>damage&&revision===b&&stored.includes('/owner/')?Buffer.from('bad'):files.get(stored)};
 };
 const activate=revision=>restoreTerritory(s,revision,resolve,{activate:true,verify:true});
 const {verifyRemoteRestore}=await import('../../../tools/data/territory-store.mjs');
 assert.throws(()=>verifyRemoteRestore(b,resolve),/input mismatch/);
 assert.throws(()=>activate(b),/input mismatch/);
 assert.equal(s.active(),undefined);
 damage=false;
 assert.equal(verifyRemoteRestore(b,resolve).faces,2);
 assert.throws(()=>activate(d),/mismatched parent/);
 assert.equal(activate(b).faces,2);
 assert.equal(activate(b).faces,2);
 assert.throws(()=>activate(c),/repeated operation/);
 assert.equal(s.lookup(c),undefined);
 assert.equal(s.active(),b);
 assert.equal(s.db.prepare('SELECT sequence FROM version WHERE edition=?').get(s.lookup(b)).sequence,2);
});

test('SQLite public recovery excludes working editions and hidden metadata before upload',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {archiveUnique}=await import('../../../tools/data/territory-recovery.mjs');
 const {retentionSchema,verifyPack,recoveryReader}=await import('../../../tools/data/territory-retention.mjs');
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE block(id INTEGER PRIMARY KEY,sha,size,packed,body);
  CREATE TABLE edition(id INTEGER PRIMARY KEY,revision);
  CREATE TABLE active(edition);
  CREATE TABLE member(edition,path,block);
  CREATE VIEW edition_member AS SELECT * FROM member;
  CREATE TABLE pending_edits(rev);
  CREATE TABLE pending_viewer(edition);
  INSERT INTO active VALUES(1);
  INSERT INTO pending_edits VALUES('rev2');
  INSERT INTO pending_viewer VALUES('rev3');`);
 retentionSchema(db);
 db.exec("INSERT INTO territory_reader VALUES('worker',123,'rev4')");
 const polygon=root+'presentation/'+'a'.repeat(64)+'.json.gz';
 const raw=pack(JSON.stringify({rings:[[[0,1,2]]]}));
 const hidden=Buffer.from(raw);
 hidden[4]=1; // Optional gzip mtime must not be copied to a public release.
 const files=[
  ...[1,2,3,4].map(i=>[root+'vertex/00000.json',Buffer.from(JSON.stringify([[i,i]]))]),
  [polygon,raw],[polygon,raw],[polygon,hidden],
  [polygon,pack(JSON.stringify({rings:[[[0,1,2]]],memo:'private'}))],
  [root+'manifest.json',Buffer.from('{"history":{"actor":"private"}}')]
 ];
 const all=files.map(([path,body],i)=>{
  const id=i+1;
  db.prepare('INSERT INTO edition VALUES(?,?)').run(id,'rev'+id);
  db.prepare('INSERT INTO member VALUES(?,?,?)').run(id,path,id);
  db.prepare('INSERT INTO block VALUES(?,?,?,0,?)').run(id,hash(body),body.length,body);
  return id;
 });
 const plan=await archiveUnique(db,all,{dryRun:true});
 assert.equal(plan.bytes,raw.length);
 assert.equal(plan.skipped,files.length-1);
 const receipt={source:'recovery',object:hash(raw),sha:hash(raw),offset:0,size:raw.length,length:raw.length,encoding:'identity'};
 assert.throws(()=>verifyPack(db,[receipt],hidden),/Invalid public pack/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM block_restore').get().n,0);
 verifyPack(db,[receipt],raw);
 assert.deepEqual(recoveryReader(()=>raw)(db.prepare('SELECT * FROM block_restore').get()),raw);
 assert.equal((await archiveUnique(db,all,{dryRun:true})).bytes,0);
});
