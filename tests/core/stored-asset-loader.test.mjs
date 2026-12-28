import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import test from 'node:test';
import {Blob} from 'node:buffer';
import {WritableStream} from 'node:stream/web';
import {createStoredAssetLoader} from '../../src/data/stored-asset-loader.js';

const sha256=createHash('sha256').update('globe').digest('hex');
const spec={url:'https://viewer.test/world/lines.bin',sha256,encoding:'identity',compressedBytes:5,decodedBytes:5};
const cacheKey=new URL('/.pandolab-cache/content/'+sha256,spec.url).href;
const decode=bytes=>new TextDecoder().decode(bytes);
const load=(loader,row=spec,signal)=>loader.loadAsset(row,'startup','lines','map lines',decode,signal);

test('signed pool members share one verified download and reject invalid slices',async()=>{
 const {gzipSync}=await import('node:zlib');
 const hash=b=>createHash('sha256').update(b).digest('hex');
 const parts=['first','second'].map(v=>gzipSync(v)),bytes=Buffer.concat(parts);
 const requests=[];
 const {createMapAssetBudget,viewerMemoryProfile}=await import('../../src/rendering/render-cache-budget.js');
 const budget=createMapAssetBudget(viewerMemoryProfile({deviceMemory:2}));
 const loader=createStoredAssetLoader({...budget,packBudget:bytes.length-1,dataRevision:'test',resolveUrl:s=>s.url,
  cachePolicy:'immutable',cacheStorage:null,subtle:webcrypto.subtle,
  fetchFn:async url=>{requests.push(url);return new Response(bytes);}});
 const specs=parts.map((p,i)=>({url:'https://viewer.test/'+hash(p)+'.gz',sha256:hash(p),
  encoding:'gzip',compressedBytes:p.length,decodedBytes:i?6:5,
  pack:{bytes:bytes.length,sha256:hash(bytes),offset:i?parts[0].length:0}}));
 assert.deepEqual(await Promise.all(specs.map(s=>load(loader,s).then(r=>r.value))),['first','second']);
 assert.deepEqual(requests,['https://viewer.test/'+hash(bytes)+'.bin']);
 assert.deepEqual(loader.packStats(),{packBytes:0,packHits:1,packMisses:1});
 const {transfers,decodes}=budget.stats();
 assert.equal(transfers.peakActive,1);
 assert.equal(decodes.peakActive,1);
 assert.equal(transfers.reservedBytes+decodes.reservedBytes,0);
 await assert.rejects(load(loader,{...specs[0],pack:{...specs[0].pack,offset:1}}));
});

test('explicit default flag of a dependency uses its own code while none suppresses the modern image',async()=>{
 const {projectTimelineIdentity}=await import('../../src/document/timeline-resolver.js');
 const {effectiveTerritorialFlagUrl,currentCountryFlagUrl}=await import('../../src/ui/country-flags.js');
 const identity={id:'CIV',properties:{entityKind:'general',parentId:'FRA',metadata:{flagDataUrl:'modern'}}};
 const display=policy=>effectiveTerritorialFlagUrl(projectTimelineIdentity(identity,{flag:{policy,defaultCountryId:''}}));
 assert.ok(display('default'));
 assert.equal(display('default'),currentCountryFlagUrl('CIV'));
 assert.equal(display('none'),null);
 assert.equal(identity.properties.metadata.flagDataUrl,'modern');
});

test('Core keeps a dated reference and fetches only the selected authenticated flag image',async()=>{
 const {packFlagProperty}=await import('../../scripts/lib/core-read-packets.mjs');
 const {loadBuiltinFlag}=await import('../../src/data/builtin-flag-assets.js');
 const {effectiveTerritorialFlagUrl}=await import('../../src/ui/country-flags.js');
 const image='data:image/svg+xml;base64,YQ==',assets=new Map(),requests=[];
 const flag={policy:'embedded',embeddedDataUrl:image};
 const packet=packFlagProperty(flag,(path,bytes)=>assets.set(path,bytes));
 assert.equal(flag.embeddedDataUrl,image);
 assert.ok(!JSON.stringify(packet).includes(image));
 const ref=effectiveTerritorialFlagUrl({properties:{metadata:{flagDataUrl:packet.embeddedDataUrl}}});
 const loader=createStoredAssetLoader({dataRevision:'test',resolveUrl:s=>new URL(s.url,'https://viewer.test/').href,
  cachePolicy:'immutable',cacheStorage:null,subtle:webcrypto.subtle,
  fetchFn:async url=>{requests.push(url);return new Response(assets.get(new URL(url).pathname.slice(1)));}});
 assert.equal(requests.length,0);
 assert.equal(await loadBuiltinFlag(ref,null,loader),image);
 assert.equal(requests.length,1);
 await assert.rejects(loadBuiltinFlag(ref+'/bogus',null,loader),/Invalid flag receipt/);
 assert.equal(requests.length,1);
});

function storageFixture(){
 const values=new Map(),calls={reads:0,writes:0,deletes:0};
 const cache={
  async match(key){if(key===cacheKey)calls.reads++;return values.get(key)?.clone();},
  async put(key,response){calls.writes++;values.set(key,response);},
  async delete(key){calls.deletes++;return values.delete(key);},
 };
 return {values,calls,cacheStorage:{open:async()=>cache}};
}
function loaderFor(deps, dataRevision='pin-a'){
 return createStoredAssetLoader({cachePolicy:'immutable',dataRevision,resolveUrl:row=>row.url,subtle:webcrypto.subtle,...deps});
}

test('concurrent immutable reads share cache lookup, hash, fetch and write across URL aliases',async()=>{
 const storage=storageFixture(),requested=Promise.withResolvers(),response=Promise.withResolvers();
 let downloads=0,hashes=0;
 const deps={cacheStorage:storage.cacheStorage,subtle:{digest(...args){hashes++;return webcrypto.subtle.digest(...args);}},
  fetchFn(){downloads++;requested.resolve();return response.promise;}};
 const first=load(loaderFor(deps)),second=load(loaderFor(deps,'pin-b'),{...spec,url:'https://viewer.test/alternate.bin'});
 await requested.promise;await new Promise(setImmediate);response.resolve(new Response('globe'));
 const results=await Promise.all([first,second]);
 assert.deepEqual(results.map(row=>row.value),['globe','globe']);
 assert.equal(results.reduce((bytes,row)=>bytes+row.transferredBytes,0),5);
 assert.equal(downloads,1);assert.equal(hashes,1);assert.deepEqual(storage.calls,{reads:1,writes:1,deletes:0});
 const revisit=await load(loaderFor(deps,'pin-c'),{...spec,url:'https://viewer.test/revisit.bin'});
 assert.equal(revisit.cacheHit,true);assert.equal(revisit.transferredBytes,0);assert.equal(downloads,1);
});

test('cancelling one immutable consumer preserves the other and cancelling the last stops the fetch',async()=>{
 const started=Promise.withResolvers(),stopped=Promise.withResolvers(),response=Promise.withResolvers();
 let downloads=0,requestSignal;
 const loader=loaderFor({cacheStorage:null,fetchFn(_url,{signal}){
  downloads++;requestSignal=signal;started.resolve();
  return new Promise((resolve,reject)=>{
   signal.addEventListener('abort',()=>{stopped.resolve();reject(signal.reason);},{once:true});
   response.promise.then(resolve,reject);
  });
 }});
 const a=new AbortController(),b=new AbortController();
 const first=load(loader,spec,a.signal),second=load(loader,spec,b.signal);
 const rejected=assert.rejects(first,{name:'AbortError'});
 await started.promise;await new Promise(setImmediate);a.abort();await rejected;
 assert.equal(downloads,1);assert.equal(requestSignal.aborted,false);
 b.abort();await assert.rejects(second,{name:'AbortError'});await stopped.promise;
 response.resolve(new Response('globe'));
 assert.equal((await load(loader)).value,'globe');assert.equal(downloads,2);
});

test('immutable cache-only reads reject corrupt bytes without fetching and normal reads repair the entry',async()=>{
 const storage=storageFixture();let downloads=0;
 storage.values.set(cacheKey,new Response('wrong'));
 const loader=loaderFor({cacheStorage:storage.cacheStorage,fetchFn(){downloads++;return new Response('globe');}});
 assert.equal(await loader.loadCachedAsset(spec,'startup','lines','map lines',decode),null);
 assert.equal(downloads,0);
 storage.values.set(cacheKey,new Response('wrong'));
 const results=await Promise.all([load(loader),load(loader)]);
 assert.deepEqual(results.map(row=>row.value),['globe','globe']);
 assert.equal(downloads,1);assert.equal(storage.calls.deletes,2);assert.equal(storage.calls.writes,1);
});

test('verified immutable data can be consumed before its background cache write completes',async()=>{
 const writing=Promise.withResolvers(),release=Promise.withResolvers(),completed=Promise.withResolvers();
 let downloads=0;
 const cache={
  async match(){return null;},
  async put(){writing.resolve();await release.promise;completed.resolve();},
 };
 const loader=loaderFor({cacheStorage:{open:async()=>cache},deferCacheWrite:true,
  fetchFn(){downloads++;return new Response('globe');}});
 const pending=load(loader);
 await writing.promise;
 try{
  const result=await pending;
  assert.equal(result.value,'globe');assert.equal(result.cacheWriteMs,null);
  assert.equal(downloads,1);
 }finally{release.resolve();}
 await completed.promise;
});

test('immutable reads ignore retired URL-keyed cache entries',async()=>{
 const storage=storageFixture();let downloads=0;
 storage.values.set(spec.url,new Response('globe'));
 const loader=loaderFor({cacheStorage:storage.cacheStorage,fetchFn(){downloads++;return new Response('globe');}});
 assert.equal(await loader.loadCachedAsset(spec,'startup','lines','map lines',decode),null);
 const result=await load(loader);
 assert.equal(result.value,'globe');assert.equal(result.cacheHit,false);assert.equal(downloads,1);
 assert.ok(storage.values.has(cacheKey));
});


test('concurrent revision reads share verified downloads but own their consumer buffers',async()=>{
 const storage=storageFixture(),started=Promise.withResolvers(),response=Promise.withResolvers();
 let downloads=0,hashes=0,opens=0;
 const open=storage.cacheStorage.open;
 storage.cacheStorage.open=async name=>{opens++;return open(name);};
 const deps={cachePolicy:'revision',cacheStorage:storage.cacheStorage,
  subtle:{digest(...args){hashes++;return webcrypto.subtle.digest(...args);}},
  fetchFn(){downloads++;started.resolve();return response.promise;}};
 const first=load(loaderFor(deps)), second=loaderFor(deps).loadStoredAsset(spec,'startup','lines','map lines',bytes=>bytes);
 await started.promise;await new Promise(setImmediate);response.resolve(new Response('globe'));
 const [a,b]=await Promise.all([first,second]);
 assert.equal(a.value,'globe');assert.equal(decode(b.value),'globe');
 assert.notEqual(a.storedBuffer,b.storedBuffer);
 assert.equal(downloads,1);assert.equal(hashes,1);assert.equal(storage.calls.writes,1);
 assert.equal(opens,1);assert.equal(a.transferredBytes+b.transferredBytes,5);
});

test('revision download consumers cancel independently and the last consumer cancels network work',async()=>{
 const started=Promise.withResolvers(),stopped=Promise.withResolvers(),response=Promise.withResolvers();
 let downloads=0,requestSignal;
 const loader=loaderFor({cachePolicy:'revision',cacheStorage:null,fetchFn(_url,{signal}){
  downloads++;requestSignal=signal;started.resolve();
  return new Promise((resolve,reject)=>{
   signal.addEventListener('abort',()=>{stopped.resolve();reject(signal.reason);},{once:true});
   response.promise.then(resolve,reject);
  });
 }});
 const a=new AbortController(),b=new AbortController();
 const first=load(loader,spec,a.signal),second=load(loader,spec,b.signal);
 const firstRejected=assert.rejects(first,{name:'AbortError'}),secondRejected=assert.rejects(second,{name:'AbortError'});
 await started.promise;await new Promise(setImmediate);a.abort();await firstRejected;
 assert.equal(downloads,1);assert.equal(requestSignal.aborted,false);
 b.abort();await secondRejected;await stopped.promise;
 response.resolve(new Response('globe'));
 assert.equal((await load(loader)).value,'globe');assert.equal(downloads,2);
});

test('an open Viewer, lake manifest and late place Worker follow one immutable map across restore',async t=>{
 const {openPublishedMap,createExternalRuntimeDataFetch}=await import('../../src/data/external-runtime-data.js');
 const {workerAssetUrl,workerBuildMeta}=await import('../../src/runtime/worker-asset-url.js');
 const {planAssets}=await import('../../tools/data/map-publication.mjs');
 const name='assets/data/projects/default-world/manifest.json',path='assets/world-geometry/test.bin',lake='assets/data/hydro/test/manifest.json';
 const worker='assets/js/workers/place-worker.js',source={mapChannel:true,assetRevision:'v1',
   workerAssets:{[worker]:{url:'assets/worker-runtime/'+'a'.repeat(32)+'/'+worker}},
   globePreview:{moduleUrl:'assets/vendor/three/three.module.js'}};
 const snapshot={viewerPaths:new Set([name,path,lake,'assets/js/viewer.js']),
   assets:new Map([[name,{bytes:Buffer.from('map')}],[path,{bytes:Buffer.from('globe')}],[lake,{bytes:Buffer.from('lakes')}]]),
   buildMeta:{dataCommit:'c'.repeat(40),dataRevision:'d1',mapProjectManifest:{url:name,sha256:createHash('sha256').update('map').digest('hex')}}};
 const {manifest}=planAssets(snapshot,{});
 assert.equal(planAssets(snapshot,{},manifest.files).added.size,0);
 const moved='assets/data/new-location.bin',next='assets/data/modified.bin';
 const delta=planAssets({viewerPaths:new Set([moved,next]),assets:new Map([[moved,snapshot.assets.get(lake)],
   [next,{bytes:Buffer.from('updated')}]]),buildMeta:snapshot.buildMeta},{},manifest.files);
 assert.deepEqual([...delta.added.values()].map(row=>row.path),[next]);
 assert.deepEqual(delta.manifest.files[moved],manifest.files[lake]);
 assert.deepEqual(Object.keys(manifest.files),[name,path,lake]);
 const data=JSON.stringify(manifest);
 const active={format:1,generation:2,release:'d'.repeat(40),sha256:createHash('sha256').update(data).digest('hex')};
 let current=active;
 const fetchFn=async url=>{
   if(url.includes('/releases/499295198/assets?'))return Response.json([
    {name:'map-pointer-'+current.generation,label:JSON.stringify(current),state:'uploaded'}
   ]);
   assert.ok(url.includes('/library-data-channels-v1/'+active.release+'-'));
   return new Response(url.endsWith('map.json')?data:'globe')
 };
 const session=await openPublishedMap(source,{fetchFn});
 current={...active,sha256:'0'.repeat(64)};
 const url=workerAssetUrl('https://viewer.test/'+worker,session);
 const pointer={format:1,release:url.searchParams.get('mapRelease'),sha256:url.searchParams.get('mapHash')};
 const workerMeta=workerBuildMeta(url,await openPublishedMap(source,{fetchFn,pointer}));
 const load=createExternalRuntimeDataFetch({meta:workerMeta,fetchFn});
 assert.equal(await (await load('https://viewer.test/'+path)).text(),'globe');
 const {createHydroService}=await import('../../src/data/physical-layer-service.js');
 const {fetchWithRetry}=await import('../../src/runtime/reliability-core.js');
 const before=Object.getOwnPropertyDescriptor(globalThis,'PANDOLAB_BUILD_META');
 t.after(()=>{if(before)Object.defineProperty(globalThis,'PANDOLAB_BUILD_META',before);else delete globalThis.PANDOLAB_BUILD_META;});
 globalThis.PANDOLAB_BUILD_META=session;
 const request=t.mock.method(globalThis,'fetch',async()=>Response.json({version:'test',schema:'pandolab-water-shards-v5'}));
 const service=createHydroService({fetchWithRetry,dataVersion:'test',manifestUrl:()=>new URL('https://viewer.test/'+lake),
   getLoadState:()=>'idle',onLoading(){},onRetry(){},onFailure:assert.fail,acceptManifest:async()=>true});
 assert.equal(await service.load(),true);
 assert.ok(request.mock.calls[0].arguments[0].endsWith('/library-data-channels-v1/'+active.release+'-'+manifest.files[lake].sha256));
 await assert.rejects(openPublishedMap(source,{fetchFn}),/목록/);
 const events=new EventTarget();
 const storage=new Map();
 for(const [key,value] of Object.entries({
   localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
   addEventListener:events.addEventListener.bind(events)
 })){
   const saved=Object.getOwnPropertyDescriptor(globalThis,key);
   Object.defineProperty(globalThis,key,{value,configurable:true});
   t.after(()=>{if(saved)Object.defineProperty(globalThis,key,saved);else delete globalThis[key];});
 }
 t.mock.method(console,'warn',()=>{});
 const build={...source,...snapshot.buildMeta};
 const open=()=>openPublishedMap(build,{allowFallback:true,fetchFn:async url=>
   url.includes('api.github.com')&&current.sha256!==active.sha256?new Response(null,{status:403}):fetchFn(url)});
 assert.equal((await open()).mapChannel,false);
 current=active;
 assert.equal((await open()).publication.release,active.release);
 assert.equal(storage.size,0);
 events.dispatchEvent(new Event('pandolab:project-changed'));
 assert.equal(storage.size,1);
 current={...active,generation:3,sha256:'0'.repeat(64)};
 assert.equal((await open()).publication.sha256,active.sha256);
 current={...active,generation:1,release:'1'.repeat(40)};
 assert.equal((await open()).publication.release,active.release);
});

test('a stalled optional CacheStorage open cannot freeze verified startup download',async()=>{
 const stalled=new Promise(()=>{});let requests=0;
 const loader=loaderFor({cacheStorage:{open:()=>stalled},cacheTimeoutMs:10,fetchFn(){requests++;return new Response('globe');}});
 const result=await Promise.race([load(loader),new Promise((_,reject)=>setTimeout(()=>reject(Error('optional cache open blocked startup')),1000))]);assert.equal(result.value,'globe');assert.equal(requests,1);assert.equal(result.cacheHit,false);
});

test('a stalled optional cache persistence cannot block verified initial assets',async()=>{
 const stalled=new Promise(()=>{});let requests=0;
 const loader=loaderFor({cacheStorage:{open:async()=>({match:async()=>null,put:()=>stalled})},cacheTimeoutMs:10,fetchFn(){requests++;return new Response('globe');}});
 const result=await Promise.race([load(loader),new Promise((_,reject)=>setTimeout(()=>reject(Error('optional cache write blocked startup')),1000))]);assert.equal(result.value,'globe');assert.equal(requests,1);assert.equal(result.cacheHit,false);
});

test('unresponsive SHA256 verifier rejects without admitting unverified bytes',async()=>{
 const loader=loaderFor({cacheStorage:null,processingTimeoutMs:20,
  subtle:{digest:()=>new Promise(()=>{})},fetchFn:async()=>new Response('globe')});
 const result=await Promise.race([
  loader.validateStoredAsset(new TextEncoder().encode('globe').buffer,spec,'fixture').then(()=>null,error=>error),
  new Promise(resolve=>setTimeout(()=>resolve('still loading'),250)),
 ]);
 assert.equal(result?.code,'PL-ASSET-VERIFY-TIMEOUT');
});
test('unresponsive gzip expansion rejects and cancels its stream',async()=>{
 const {decodeStoredBuffer}=await import('../../src/data/asset-decompression.js');
 const original=globalThis.DecompressionStream;let aborted=false;
 try{
  globalThis.DecompressionStream=class {
   constructor(){
    this.readable=new ReadableStream({cancel(){aborted=true}});
    this.writable=new WritableStream({write(){return new Promise(()=>{})},abort(){aborted=true}});
   }
  };
  const result=await Promise.race([
   decodeStoredBuffer(new Uint8Array([1]).buffer,{encoding:'gzip',decodedBytes:1},'startup','test','fixture',null,()=>{},20).then(()=>null,error=>error),
   new Promise(resolve=>setTimeout(()=>resolve('still loading'),250)),
  ]);
  assert.equal(result?.code,'PL-ASSET-DECODE-TIMEOUT');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(aborted,true);
 }finally{globalThis.DecompressionStream=original;}
});

test('startup transfer survives a completed prefetch without persistent storage',async()=>{
 const {createStartupAssetPool}=await import('../../src/data/stored-asset-loader.js');
 let downloads=0;
 const pool=createStartupAssetPool(loaderFor({cacheStorage:null,fetchFn(){downloads++;return new Response('globe');}}),{maxDecodedBytes:10});
 await pool.warm([spec]);
 assert.equal(downloads,1);
 const found=pool.take({...spec,url:'https://viewer.test/alias'});
 assert.equal(decode(await found),'globe');
 assert.equal(pool.take(spec),null);
 assert.equal(downloads,1);
 assert.equal(pool.take({...spec,decodedBytes:6}),null);
});

test('mandatory compressed startup receipt warms even when its decoded size exceeds the handoff budget',async()=>{
 const {gzipSync}=await import('node:zlib');
 const {createStartupAssetPool}=await import('../../src/data/stored-asset-loader.js');
 const plain='mandatory role index '.repeat(400),packed=gzipSync(plain);
 const role={url:'https://viewer.test/role.json.gz',sha256:createHash('sha256').update(packed).digest('hex'),encoding:'gzip',compressedBytes:packed.length,decodedBytes:Buffer.byteLength(plain)};
 const spare={...spec,url:'https://viewer.test/other.bin',sha256:createHash('sha256').update('other').digest('hex')};
 const requests=[];
 const pool=createStartupAssetPool(loaderFor({cacheStorage:null,fetchFn(url){requests.push(url);return new Response(url===role.url?packed:url===spare.url?'other':'globe');}}),{maxDecodedBytes:packed.length+10});
 await pool.warm([spec,role,spare],{storedFallback:[role]});
 assert.deepEqual(new Set(requests),new Set([spec.url,role.url,spare.url]));
 assert.equal(decode(await pool.take(role)),plain);
 assert.equal(pool.take(role),null);
 assert.equal(decode(await pool.take(spec)),'globe');
 assert.equal(decode(await pool.take(spare)),'other');
 assert.equal(requests.length,3);
 const eager=createStartupAssetPool(loaderFor({cacheStorage:null,fetchFn(){return new Response(packed);}}),{maxDecodedBytes:role.decodedBytes});
 const [stored]=await eager.warm([role,role],{preferStored:true});
 assert.equal(stored.byteLength,packed.length);
 assert.equal(decode(await eager.take(role)),plain);
 assert.equal(eager.take(role),null);
});

test('gzip decoding uses verified in-memory bytes even without Blob stream progress',async()=>{
 const {gzipSync}=await import('node:zlib');
 const {decodeStoredBuffer,validateAssetLength}=await import('../../src/data/asset-decompression.js');
 const packed=new Uint8Array(gzipSync('globe')).buffer;
 const original=Blob.prototype.stream;
 try{
  Blob.prototype.stream=function(){return new ReadableStream();};
  const receipt={encoding:'gzip',decodedBytes:5};
  const row=await decodeStoredBuffer(packed,receipt,'startup','test','fixture',null,()=>{},30);
  validateAssetLength(row,receipt,'fixture');
  assert.equal(decode(row.buffer),'globe');
 }finally{Blob.prototype.stream=original;}
});
