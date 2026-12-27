import test from'node:test';import assert from'node:assert/strict';import{createHash,randomBytes}from'node:crypto';import{gzipSync}from'node:zlib';import fs from'node:fs';import path from'node:path';import{tmpdir}from'node:os';import{execFileSync}from'node:child_process';import{pathToFileURL}from'node:url';
import{encodeChunkedArchive,decodeLibraryArchiveBytes,archiveStoredResources,archiveStoredPaths,planSourceGeometryArchive}from'../../../tools/data/library-archive.mjs';
import{decodeArchiveEntry,prefetchArchiveEntries}from'../../../tools/data/library-context.mjs';import{territorialSourceIndex,readTerritorialArchiveEntity}from'../../../tools/data/territorial-source-archive.mjs';
import{encodeTerritorialSource}from'../../../tools/data/territorial-source-codec.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
test('remote archive verifies transfer and restore, and refuses a changing source',async t=>{
  const {archiveRemoteFile,readRemoteFile,restoreRemoteFile}=await import('../../../tools/data/library-remote.mjs');
  const root=fs.mkdtempSync(path.join(tmpdir(),'pando-remote-'));
  const file=path.join(root,'original');
  t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(root);});
  const objects=new Map();
  const store={
    async putIfAbsent(id,data){if(!objects.has(id))objects.set(id,Buffer.from(data));},
    async read(id){return objects.get(id);}
  };
  const original=Buffer.alloc(32*1024**2+3,47);
  fs.writeFileSync(file,original);
  const ref=await archiveRemoteFile(store,root,'original');
  assert.equal(ref.sha256,hash(original));
  const restored=[];
  await readRemoteFile(store,ref,part=>restored.push(part));
  assert.equal(restored.length,2);
  assert.deepEqual(Buffer.concat(restored),original);
  await restoreRemoteFile(store,ref,root,'copy');
  assert.equal(hash(fs.readFileSync(path.join(root,'copy'))),ref.sha256);
  fs.unlinkSync(path.join(root,'copy'));
  await assert.rejects(restoreRemoteFile(store,ref,root,'original'),{code:'EEXIST'});
  const [first]=JSON.parse(objects.get(ref.object)).parts;
  objects.get(first)[0]^=1;
  await assert.rejects(readRemoteFile(store,ref,()=>assert.fail()),/failed verification/);
  await assert.rejects(restoreRemoteFile(store,ref,root,'copy'),/failed verification/);
  assert.deepEqual(fs.readdirSync(root),['original']);
  await assert.rejects(archiveRemoteFile(store,root,'original'),/failed verification/);
  assert.equal(hash(fs.readFileSync(file)),ref.sha256);
  objects.clear();
  fs.writeFileSync(file,'before');
  await assert.rejects(archiveRemoteFile({...store,async putIfAbsent(id,data){
    await store.putIfAbsent(id,data);
    fs.appendFileSync(file,'changed');
  }},root,'original'),/changed during transfer/);
});
test('public catalog reads only the selected range and rejects a wrong edition or corrupted range',async()=>{
  const {publicCatalog}=await import('../../../tools/data/library-remote.mjs');
  const revision='a'.repeat(40),body=Buffer.from('library bytes'),packed=gzipSync(body);
  const batch=Buffer.concat([Buffer.from('ignored'),packed,Buffer.from('unused')]);
  const entry={bytes:body.length,sha256:hash(body),encoding:'identity',stored:'asset'};
  const files={asset:{...entry,offset:7,length:packed.length,encoding:'gzip',object:hash(batch)}};
  const catalog=gzipSync(JSON.stringify({schema:'pando-public-data-v1',revision,files}));
  const pin={revision,tag:'library-data-aaaaaaaaaaaa',object:hash(catalog)};
  const get=(tag,id,start,length)=>{
    if(id===pin.object)return catalog;
    assert.deepEqual([start,length],[7,packed.length]);
    return batch.subarray(start,start+length);
  };
  const source=publicCatalog(pin,get);
  assert.deepEqual(source.decode(entry),body);
  assert.throws(()=>publicCatalog({...pin,revision:'b'.repeat(40)},get),/Wrong library edition/);
  batch[7]^=1;
  assert.throws(()=>source.decode(entry));
});
function fixture(bytes=randomBytes(4096)){const packed=gzipSync(bytes),x=encodeChunkedArchive(packed,{sha256:hash(bytes),bytes:bytes.length},{chunkBytes:127});return{...x,bytes,packed,read:p=>x.outputs.get(p)};}
function decode(x){return decodeLibraryArchiveBytes(x.outputs.get(x.entry.stored),x.entry,{readStored:p=>x.outputs.get(p)});}
test('chunk archive preserves exact bytes and ordinary encodings',()=>{const x=fixture();assert.deepEqual(decode(x),x.bytes);for(const encoding of ['identity','gzip'])assert.deepEqual(decodeLibraryArchiveBytes(encoding==='identity'?x.bytes:x.packed,{stored:'test',encoding,bytes:x.bytes.length,sha256:hash(x.bytes)}),x.bytes);assert(x.entry.chunks.length>1);assert.equal(archiveStoredResources(x.entry).length,x.entry.chunks.length+1);assert.deepEqual(archiveStoredPaths({stored:'legacy'}),['legacy']);});
for(const[name,mutate]of Object.entries({
 'missing part':x=>x.outputs.delete(x.entry.chunks[1].stored),
 'corrupt part':x=>x.outputs.set(x.entry.chunks[0].stored,Buffer.from('wrong')),
 'corrupt manifest':x=>x.outputs.set(x.entry.stored,Buffer.from('{}')),
 'traversal part':x=>x.entry.chunks[0].stored='../escape',
 'offset gap':x=>x.entry.chunks[0].offset=1,
 'part too large':x=>x.entry.chunks[0].bytes=33*1024*1024,
 'missing parts':x=>x.entry.chunks=[],
 'wrong packed length':x=>x.entry.packedBytes++,
 'manifest too large':x=>x.entry.manifestBytes=2*1024*1024,
 'wrong manifest path':x=>x.entry.stored='archive/blobs/wrong.json',
 'index manifest mismatch':x=>{x.entry.packedSha256='a'.repeat(64);},
 'decoded hash mismatch':x=>{const old=x.entry.stored;x.entry.sha256='a'.repeat(64);x.entry.stored='archive/blobs/'+x.entry.sha256+'.gzip-chunks.json';const m=JSON.parse(x.outputs.get(old));m.sha256=x.entry.sha256;const b=Buffer.from(JSON.stringify(m)+'\n');x.entry.manifestBytes=b.length;x.entry.manifestSha256=hash(b);x.outputs.set(x.entry.stored,b);},
 'decoded size bound':x=>{const m=JSON.parse(x.outputs.get(x.entry.stored));x.entry.bytes=1;m.bytes=1;const b=Buffer.from(JSON.stringify(m)+'\n');x.entry.manifestBytes=b.length;x.entry.manifestSha256=hash(b);x.outputs.set(x.entry.stored,b);}
}))test('rejects '+name,()=>{const x=fixture();mutate(x);assert.throws(()=>decode(x));});
test('chunk entry cannot masquerade as ordinary gzip and requires part reader',()=>{const x=fixture();assert.throws(()=>decodeLibraryArchiveBytes(x.outputs.get(x.entry.stored),x.entry));assert.throws(()=>decodeLibraryArchiveBytes(x.outputs.get(x.entry.stored),{...x.entry,encoding:'gzip'}));});
test('scoped territorial archive reads chunked geometry without pretending browser gzip support',()=>{const geometry={type:'MultiPolygon',coordinates:[[[[0,0],[2,0],[0,1],[0,0]]]]},entity={schemaVersion:2,entityId:'state:AAA',geometryVersions:[{versionId:'current',geometry}]},encoded=encodeTerritorialSource(entity),file=[...encoded.geometries.keys()][0],gbytes=encoded.geometries.get(file),x=fixture(gbytes),descriptor=Buffer.from(JSON.stringify(encoded.descriptor)),dpath='assets/data/territorial-entities/source/countries/state-AAA.json',files={[dpath]:{stored:dpath,encoding:'identity',bytes:descriptor.length,sha256:hash(descriptor)},['assets/data/territorial-entities/source/'+file]:x.entry},all=new Map(x.outputs);all.set(dpath,descriptor);const result=readTerritorialArchiveEntity(territorialSourceIndex({schemaVersion:1,files}),'state:AAA',p=>all.get(p));assert.deepEqual(result.geometryPayloads.get(file).bytes,gbytes);assert.equal(result.geometryPayloads.get(file).resource.encoding,'gzip-chunks');assert.equal(result.geometryPayloads.get(file).resource.requiresChunkedArchiveReader,true);assert.equal(result.geometryPayloads.get(file).resource.parts.length,x.entry.chunks.length);all.delete(x.entry.chunks[0].stored);assert.throws(()=>readTerritorialArchiveEntity(territorialSourceIndex({schemaVersion:1,files}),'state:AAA',p=>all.get(p)));});
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,'-c','core.autocrlf=false','-c','gc.auto=0',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,GIT_NO_LAZY_FETCH:'1'}}).trim();
function repoFixture(t){const dir=fs.mkdtempSync(path.join(tmpdir(),'pando-chunks-test-'));t.after(()=>{assert(path.resolve(dir).startsWith(path.resolve(tmpdir())+path.sep));assert(path.basename(dir).startsWith('pando-chunks-test-'));fs.rmSync(dir,{recursive:true,force:true});});git(dir,'init','-q','-b','main');git(dir,'config','user.name','Fixture');git(dir,'config','user.email','fixture@example.invalid');const x=fixture();for(const[p,b]of x.outputs){fs.mkdirSync(path.dirname(path.join(dir,p)),{recursive:true});fs.writeFileSync(path.join(dir,p),b);}git(dir,'add','.');git(dir,'commit','-qm','original chunk archive');return{dir,x,revision:git(dir,'rev-parse','HEAD')};}
test('revision decode restores missing/corrupt local chunks from immutable Git objects',t=>{const{dir,x,revision}=repoFixture(t);assert.deepEqual(decodeArchiveEntry(dir,x.entry,revision,{fetch:false}),x.bytes);fs.writeFileSync(path.join(dir,x.entry.chunks[0].stored),'bad');assert.deepEqual(decodeArchiveEntry(dir,x.entry,revision,{fetch:false}),x.bytes);fs.unlinkSync(path.join(dir,x.entry.chunks[1].stored));assert.deepEqual(decodeArchiveEntry(dir,x.entry,revision,{fetch:false}),x.bytes);assert.throws(()=>decodeArchiveEntry(dir,x.entry,null,{fetch:false}));const pre=prefetchArchiveEntries({checkout:dir,revision,entries:[x.entry]});assert.equal(pre.fetched,0);});
test('prefetch requires every referenced chunk in the pinned tree',t=>{const{dir,x}=repoFixture(t);git(dir,'rm','-q',x.entry.chunks[0].stored);git(dir,'commit','-qm','missing part');assert.throws(()=>prefetchArchiveEntries({checkout:dir,revision:git(dir,'rev-parse','HEAD'),entries:[x.entry]}),/missing/);});
test('partial-clone prefetch retrieves manifest and all chunk blobs in one pinned inventory',t=>{const{dir,x,revision}=repoFixture(t);git(dir,'config','uploadpack.allowFilter','true');git(dir,'config','uploadpack.allowAnySHA1InWant','true');const clone=path.join(dir,'clone');execFileSync('git',['clone','--filter=blob:none','--no-checkout',pathToFileURL(dir).href,clone],{stdio:['ignore','pipe','pipe']});assert.throws(()=>decodeArchiveEntry(clone,x.entry,revision,{fetch:false}));const result=prefetchArchiveEntries({checkout:clone,revision,entries:[x.entry]});assert.equal(result.fetched,archiveStoredResources(x.entry).length);assert.deepEqual(decodeArchiveEntry(clone,x.entry,revision,{fetch:false}),x.bytes);});


test('storage planner chunks only exact immutable source geometry and preserves small/public paths',()=>{const bytes=Buffer.alloc(10000,42),packed=gzipSync(bytes),sha256=hash(bytes),logical='assets/data/territorial-entities/source/geometries/sha256-'+sha256+'.json';const options={threshold:1,chunkBytes:10},metadata={sha256,bytes:bytes.length},plan=planSourceGeometryArchive(logical,packed,metadata,options);assert(plan);assert.deepEqual(decode({...plan}),bytes);for(const p of ['reports/borders/large.json','assets/data/territories/large.json','assets/data/territorial-entities/source/countries/state-AAA.json','assets/data/library-releases/large.json'])assert.equal(planSourceGeometryArchive(p,packed,metadata,options),null);assert.equal(planSourceGeometryArchive(logical,packed,metadata),null);assert.throws(()=>planSourceGeometryArchive(logical,packed,{...metadata,sha256:'a'.repeat(64)},options));});
test('actual 32MiB split preserves a larger compressed stream',()=>{const bytes=Buffer.concat([randomBytes(33*1024*1024),Buffer.alloc(1024*1024)]),packed=gzipSync(bytes,{level:1}),result=encodeChunkedArchive(packed,{sha256:hash(bytes),bytes:bytes.length});assert.equal(result.entry.chunks.length,2);assert.equal(result.entry.chunks[0].bytes,32*1024*1024);assert(result.entry.chunks.every(p=>p.bytes<=32*1024*1024));assert.deepEqual(decode(result),bytes);});
test('declared chunked decompression/packed resource bounds are rejected before allocation',()=>{const x=fixture();x.entry.bytes=2*1024**3+1;assert.throws(()=>decode(x));x.entry.bytes=4096;x.entry.packedBytes=512*1024**2+1;assert.throws(()=>decode(x));});
test('encoder rejects excessive part inventory before constructing outputs',()=>{const packed=Buffer.alloc(1025);let subarrayCalled=false;packed.subarray=()=>{subarrayCalled=true;throw Error('must not begin constructing parts');};assert.throws(()=>encodeChunkedArchive(packed,{sha256:hash('logical'),bytes:2048},{chunkBytes:1}),/part count exceeds bound/);assert.equal(subarrayCalled,false);});
