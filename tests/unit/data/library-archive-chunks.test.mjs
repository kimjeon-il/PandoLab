import test from'node:test';import assert from'node:assert/strict';import{createHash,randomBytes}from'node:crypto';import{gzipSync}from'node:zlib';import fs from'node:fs';import path from'node:path';import{tmpdir}from'node:os';import{execFileSync}from'node:child_process';import{pathToFileURL}from'node:url';
import{encodeChunkedArchive,decodeLibraryArchiveBytes,archiveStoredResources,archiveStoredPaths,planSourceGeometryArchive}from'../../../tools/data/library-archive.mjs';
import{decodeArchiveEntry}from'../../../tools/data/library-context.mjs';import{territorialSourceIndex,readTerritorialArchiveEntity}from'../../../tools/data/territorial-source-archive.mjs';
import{encodeTerritorialSource}from'../../../tools/data/territorial-source-codec.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
test('coastal publication binds only the reviewed dated replacements alongside territory changes',async()=>{
  const {reviewedLandPaths}=await import('../../../tools/data/library-store.mjs');
  const base={url:'base'},mp='assets/data/physical-land/v1/manifest.json';
  const fixture=(id,water=[])=>{
    const sha256=hash(id),url='assets/data/physical-land/v1/replacements/sha256-'+sha256+'.json.gz';
    const asset={storageLayout:'regional-land-v1',base,replacement:{url,sha256,compressedBytes:1}};
    const bytes=Buffer.from(JSON.stringify({asset:base,waterObjects:water,neutralLandPeriods:[{validFrom:'1900-01-01',asset}]}));
    return {bytes,url,files:{[mp]:{sha256:hash(bytes)},[url]:{sha256,bytes:1},'assets/data/territories/index.json':{sha256}}};
  };
  const a=fixture('a'),b=fixture('b'),c=fixture('c',['other']);
  const allow=n=>reviewedLandPaths(a.files,n.files,{before:a.bytes,after:n.bytes});
  assert.deepEqual(allow(b),new Set([a.url,b.url,mp]));
  assert.throws(()=>allow(c),/Unpaired/);
  delete b.files[b.url];
  assert.throws(()=>allow(b),/Unverified/);
});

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
test('interleaved library members load each pack once and retain their requested order',async()=>{
 const {decodeEditionEntries}=await import('../../../tools/data/library-editions.mjs');
 const paths=['a1','b1','c1','d1','e1','a2','e2','c2'];
 const entries=new Map(paths.map(p=>[p,{stored:p,encoding:'identity',bytes:p.length,sha256:hash(Buffer.from(p))}]));
 const reads=[],locations=Object.fromEntries(paths.map(p=>[p,{object:p[0]}]));
 const view={locations,read(p){reads.push(p);return Buffer.from(p);}};
 const output=decodeEditionEntries(view,entries);
 assert.deepEqual([...output.keys()],paths);
 assert.deepEqual([...output.values()].map(b=>b.toString()),paths);
 assert.deepEqual(reads,['a1','a2','b1','c1','c2','d1','e1','e2']);
 const x=fixture(),chunks=new Map([...x.outputs].map(([path])=>[path,{object:'chunked'}]));
 assert.deepEqual(decodeEditionEntries({locations:Object.fromEntries(chunks),read:x.read},new Map([['geo',x.entry]])).get('geo'),x.bytes);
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
test('scoped territorial archive reads chunked geometry without pretending browser gzip support',()=>{const geometry={type:'MultiPolygon',coordinates:[[[[0,0],[2,0],[0,1],[0,0]]]]},entity={schemaVersion:2,entityId:'source:AAA',geometryVersions:[{versionId:'current',geometry}]},encoded=encodeTerritorialSource(entity),file=[...encoded.geometries.keys()][0],gbytes=encoded.geometries.get(file),x=fixture(gbytes),descriptor=Buffer.from(JSON.stringify(encoded.descriptor)),dpath='assets/data/territorial-entities/source/countries/source-AAA.json',files={[dpath]:{stored:dpath,encoding:'identity',bytes:descriptor.length,sha256:hash(descriptor)},['assets/data/territorial-entities/source/'+file]:x.entry},all=new Map(x.outputs);all.set(dpath,descriptor);const result=readTerritorialArchiveEntity(territorialSourceIndex({schemaVersion:1,files}),'source:AAA',p=>all.get(p));assert.deepEqual(result.geometryPayloads.get(file).bytes,gbytes);assert.equal(result.geometryPayloads.get(file).resource.encoding,'gzip-chunks');assert.equal(result.geometryPayloads.get(file).resource.requiresChunkedArchiveReader,true);assert.equal(result.geometryPayloads.get(file).resource.parts.length,x.entry.chunks.length);all.delete(x.entry.chunks[0].stored);assert.throws(()=>readTerritorialArchiveEntity(territorialSourceIndex({schemaVersion:1,files}),'source:AAA',p=>all.get(p)));});
test('release plans package only selected chunk bytes and verify the entire logical file',async()=>{
 const {planEdition}=await import('../../../tools/data/library-editions.mjs');
 const {gunzipSync}=await import('node:zlib');
 const x=fixture(),parent={revision:'a'.repeat(40)},index={files:{geometry:x.entry}};
 const {revision,packed,batches}=planEdition(parent,index,x.outputs);
 assert.equal(revision,hash(packed).slice(0,40));
 const {locations}=JSON.parse(gunzipSync(packed));
 const read=path=>{
   const entry=locations[path],batch=batches.get(entry.object);
   assert.equal(hash(batch),entry.object);
   return decodeLibraryArchiveBytes(batch.subarray(entry.offset,entry.offset+entry.length),entry);
 };
 assert.deepEqual(decodeLibraryArchiveBytes(read(x.entry.stored),x.entry,{readStored:read}),x.bytes);
 batches.clear();
 assert.throws(()=>read(x.entry.stored));
});

test('storage planner chunks only exact immutable source geometry and preserves small/public paths',()=>{const bytes=Buffer.alloc(10000,42),packed=gzipSync(bytes),sha256=hash(bytes),logical='assets/data/territorial-entities/source/geometries/sha256-'+sha256+'.json';const options={threshold:1,chunkBytes:10},metadata={sha256,bytes:bytes.length},plan=planSourceGeometryArchive(logical,packed,metadata,options);assert(plan);assert.deepEqual(decode({...plan}),bytes);for(const p of ['reports/borders/large.json','assets/data/territories/large.json','assets/data/territorial-entities/source/countries/source-AAA.json','assets/data/library-releases/large.json'])assert.equal(planSourceGeometryArchive(p,packed,metadata,options),null);assert.equal(planSourceGeometryArchive(logical,packed,metadata),null);assert.throws(()=>planSourceGeometryArchive(logical,packed,{...metadata,sha256:'a'.repeat(64)},options));});
test('actual 32MiB split preserves a larger compressed stream',()=>{const bytes=Buffer.concat([randomBytes(33*1024*1024),Buffer.alloc(1024*1024)]),packed=gzipSync(bytes,{level:1}),result=encodeChunkedArchive(packed,{sha256:hash(bytes),bytes:bytes.length});assert.equal(result.entry.chunks.length,2);assert.equal(result.entry.chunks[0].bytes,32*1024*1024);assert(result.entry.chunks.every(p=>p.bytes<=32*1024*1024));assert.deepEqual(decode(result),bytes);});
test('declared chunked decompression/packed resource bounds are rejected before allocation',()=>{const x=fixture();x.entry.bytes=2*1024**3+1;assert.throws(()=>decode(x));x.entry.bytes=4096;x.entry.packedBytes=512*1024**2+1;assert.throws(()=>decode(x));});
test('encoder rejects excessive part inventory before constructing outputs',()=>{const packed=Buffer.alloc(1025);let subarrayCalled=false;packed.subarray=()=>{subarrayCalled=true;throw Error('must not begin constructing parts');};assert.throws(()=>encodeChunkedArchive(packed,{sha256:hash('logical'),bytes:2048},{chunkBytes:1}),/part count exceeds bound/);assert.equal(subarrayCalled,false);});

test('face candidate resumes from verified local inputs without publication or network',async t=>{
  const {faceEditionInputs,storeLibraryData}=await import('../../../tools/data/library-store.mjs');
  const {planEdition,verifyPreparedEdition,preparedEditionView,uploadEdition}=await import('../../../tools/data/library-editions.mjs');
  const {default:cp}=await import('node:child_process'),{syncBuiltinESMExports}=await import('node:module');
  const root=fs.mkdtempSync(path.join(tmpdir(),'pando-face-inputs-'));
  const shared=path.join(root,'.library-data','repository');
  const old=process.env.PANDOLAB_LIBRARY_DATA_ROOT,exec=cp.execFileSync;
  process.env.PANDOLAB_LIBRARY_DATA_ROOT=shared;
  t.after(()=>{
    cp.execFileSync=exec;syncBuiltinESMExports();
    if(old===undefined)delete process.env.PANDOLAB_LIBRARY_DATA_ROOT;
    else process.env.PANDOLAB_LIBRARY_DATA_ROOT=old;
    fs.rmSync(root,{recursive:true});
  });
  const key='assets/data/territories/index.json',body=Buffer.from('parent data');
  const index=b=>({files:{[key]:{stored:key,sha256:hash(b),bytes:b.length,encoding:'identity'}}});
  const p=planEdition({revision:'1'.repeat(40)},index(body),new Map([[key,body]]));
  fs.mkdirSync(path.join(root,'config'));
  fs.writeFileSync(path.join(root,'config/library-data.json'),JSON.stringify({repository:'kimjeon-il/PandoLab-Data',revision:p.revision}));
  const transport=new Map([['edition.json.gz',p.packed],...p.batches]);
  const calls=[];
  cp.execFileSync=(file,args)=>{
    assert.equal(file,'curl');
    const key=new URL(args.at(-1)).pathname.split('/').pop();
    calls.push(key);assert.ok(transport.has(key));return transport.get(key);
  };
  syncBuiltinESMExports();
  assert.throws(()=>storeLibraryData({root,prefixes:['reports/borders'],materialized:shared}),/cannot select a runtime view/);
  assert.deepEqual(faceEditionInputs(root,p.revision).read(key),body);
  assert.equal(calls.length,2);
  calls.length=0;
  const {parent,read}=faceEditionInputs(root,p.revision);
  assert.deepEqual(read(key),body);
  const same=planEdition(parent,index(body),new Map([[key,body]]));
  assert.equal(same.batches.size,0);
  const inherited=verifyPreparedEdition(same,p.revision,'work/active').locations[key];
  assert.deepEqual(inherited.blocks.map(b=>[b.origin,b.sha256]),[[p.revision,hash(body)]]);
  const next=Buffer.from('edited data');
  const plan=planEdition(parent,index(next),new Map([[key,next]]));
  const verify=(candidate=plan,channel='work/active')=>verifyPreparedEdition(candidate,p.revision,channel);
  assert.deepEqual(verify().index,index(next));
  const sealed=preparedEditionView(plan);
  assert.deepEqual(sealed.decode(sealed.index.files[key]),next);
  assert.equal(calls.length,0);
  assert.throws(()=>preparedEditionView({...plan,packed:p.packed}),/descriptor hash/);
  assert.throws(()=>verify({...plan,batches:new Map()}),/packs/);
  assert.throws(()=>verify({...plan,batches:new Map([[[...plan.batches.keys()][0],body]])}),/pack/);
  assert.throws(()=>verify({...plan,packed:p.packed}),/descriptor/);
  assert.throws(()=>verify(plan,'work/review-race-verify-'+'1'.repeat(32)),/channel/);
  assert.equal(calls.length,0);
  // Fail after the pack readback. A retry must upload only the descriptor.
  const release={id:17,tag_name:'library-data-'+plan.revision,draft:true,assets:[]};
  const saved=new Map(),writes=[];
  let interrupt=true;
  cp.execFileSync=(file,args,options)=>{
    if(file==='gh'){
      if(args[0]==='auth')return 'fixture';
      if(args.includes('--paginate'))return JSON.stringify([[release]]);
      const id=Number(args[1].split('/').pop());
      assert.ok(saved.has(id));return saved.get(id);
    }
    assert.equal(file,process.execPath);
    const name=new URL(args.at(-1)).searchParams.get('name');
    if(name==='edition.json.gz'&&interrupt)throw Error('interrupted transfer');
    const item={id:saved.size+1,name,state:'uploaded',size:options.input.length};
    saved.set(item.id,options.input);writes.push(name);release.assets.push(item);
    return JSON.stringify(item);
  };
  syncBuiltinESMExports();
  assert.throws(()=>uploadEdition(plan),/interrupted transfer/);
  interrupt=false;
  assert.equal(uploadEdition(plan),plan.revision);
  assert.equal(uploadEdition(plan),plan.revision);
  assert.deepEqual(writes,[...plan.batches.keys(),'edition.json.gz']);
  saved.set(1,Buffer.from('corrupt'));
  assert.throws(()=>uploadEdition(plan),/Incomplete prior edition asset/);
});

test('world publication only sends changed blocks and restores earlier release ranges',async()=>{
  const {planEdition,assembleManifest}=await import('../../../tools/data/library-editions.mjs');
  const {fetchReleaseRange}=await import('../../../src/data/external-runtime-data.js');
  const {gunzipSync}=await import('node:zlib');
  const key='assets/data/territories/faces/world/manifest.json',tag='library-data-'+'a'.repeat(40);
  const index=b=>({files:{[key]:{stored:key,sha256:hash(b),bytes:b.length,encoding:'identity'}}});
  const original=Buffer.from(randomBytes(1024*1024).toString('hex'));
  const parent={revision:'a'.repeat(40),index:index(original),decode:()=>original};
  const body=Buffer.concat([original.subarray(0,650000),Buffer.from('insert'),original.subarray(650000)]);
  const plan=planEdition(parent,index(body),new Map([[key,body]]));
  const meta=JSON.parse(gunzipSync(plan.packed)),entry=meta.locations[key];
  const read=b=>decodeLibraryArchiveBytes(plan.batches.get(b.object).subarray(b.offset,b.offset+b.length),b);
  assert.ok(entry.blocks.some(b=>b.original&&b.start>900000));
  assert.ok([...plan.batches.values()].reduce((n,b)=>n+b.length,0)<body.length/2);
  assert.deepEqual(assembleManifest(entry,()=>original,read),body);
  const catalog='assets/data/territories/index.json';
  const catalogIndex=b=>({files:{[catalog]:{stored:catalog,sha256:hash(b),bytes:b.length,encoding:'identity'}}});
  const catalogPlan=planEdition({...parent,index:catalogIndex(original)},catalogIndex(body),new Map([[catalog,body]]),[],p=>{
    assert.equal(p,catalog);return original;
  });
  const catalogEntry=JSON.parse(gunzipSync(catalogPlan.packed)).locations[catalog];
  assert.deepEqual(catalogEntry.blocks,entry.blocks);
  assert.deepEqual(assembleManifest(catalogEntry,()=>original,b=>decodeLibraryArchiveBytes(
    catalogPlan.batches.get(b.object).subarray(b.offset,b.offset+b.length),b)),body);
  const repeat=planEdition({...meta,revision:plan.revision},index(body),new Map([[key,body]]));
  assert.equal(repeat.batches.size,0);
  const inherited=JSON.parse(gunzipSync(repeat.packed)).locations[key];
  assert.ok(inherited.blocks.some(b=>b.origin===plan.revision));
  const baseline={tag,object:hash(original),offset:0,length:original.length,...parent.index.files[key]};
  const location={...entry,baseline,blocks:entry.blocks.map(b=>({...b,tag}))};
  const fetchFn=async(url,{headers})=>{
    const [start,end]=headers.Range.slice(6).split('-').map(Number);
    const data=url.endsWith(baseline.object)?original:plan.batches.get(url.split('/').pop());
    return new Response(data.subarray(start,end+1),{status:206});
  };
  assert.deepEqual(Buffer.from(await fetchReleaseRange(location,fetchFn)),body);
  location.blocks[0].start=-1;
  await assert.rejects(fetchReleaseRange(location,fetchFn),/manifest/);
  entry.blocks[0].sha256='0'.repeat(64);
  assert.throws(()=>assembleManifest(entry,()=>original,read),/Corrupt/);
});
