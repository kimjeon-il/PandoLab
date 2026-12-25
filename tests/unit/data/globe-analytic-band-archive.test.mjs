import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {streamAnalyticBandArchive,createStreamingAnalyticBandReader,localAnalyticRootKey,packLocalAnalyticCalendar,diffLocalAnalyticCalendars} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
const hash=a=>createHash('sha256').update(JSON.stringify(a)).digest('hex');
function fixture(){
 let arcs=0,ownerReads=0;
 const points=[[-1,-1],[1,-1],[1,1],[-1,1],[-1,-1]],other=[[-1,-1],[1,-1],[1,2],[-1,1],[-1,-1]];
 return {get counts(){return {arcs,ownerReads};},sourceDigest:hash('fixture'),*iterateArcs(){arcs++;yield {id:1,left:10,right:0,points,sourceSha256:hash(points),variants:[{from:'1950-01-01',to:'1950-12-31',points:other,sourceSha256:hash(other)}]};},ownerHistories(){ownerReads++;return new Map([[10,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]]]);}};
}
test('streamed archive reads each native source once and merges exact ranges across bands',()=>{
 const source=fixture(),stored=new Map(),bounds=[[-90,0],[0,90]],archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes),{chunkBytes:300,maxStagedBytes:4096,maxRowBytes:4096,maxSegmentsPerRow:1});
 assert.deepEqual(source.counts,{arcs:1,ownerReads:1});
 assert.equal(archive.manifest.closure.verified,true);
 assert.ok(archive.peakStagedBytes<=4096);
 const reader=createStreamingAnalyticBandReader(archive.manifest,archive.manifestSha256,key=>stored.get(key),{expectedSourceDigest:source.sourceDigest});
 const scope=reader(-2,2);
 assert.equal(scope.closedPlanarVerified,true);
 assert.equal(scope.segments.length,2);
 assert.equal(scope.segments[0].points.length,5);
 const key=archive.manifest.bands[0].chunks[0].sha256,b=Buffer.from(stored.get(key));b[3]^=1;stored.set(key,b);
 assert.throws(()=>reader(-2,2),/transfer mismatch/);
});
test('root-local calendar keys ignore unrelated source revision and distinguish actual dated geometry',()=>{
 const source=fixture(),stored=new Map(),archive=streamAnalyticBandArchive(source,[[-90,90]],(key,bytes)=>stored.set(key,bytes));
 const read=createStreamingAnalyticBandReader(archive.manifest,archive.manifestSha256,key=>stored.get(key),{expectedSourceDigest:source.sourceDigest});
 const scope=read(-2,2),options={from:'1949-01-01',to:'1951-12-31',address:{depth:-4,x:45,y:22},rendererContract:'v1'};
 const rows=packLocalAnalyticCalendar(scope,options);
 assert.deepEqual(rows.map(x=>[x.from,x.to]),[['1949-01-01','1949-12-31'],['1950-01-01','1950-12-31'],['1951-01-01','1951-12-31']]);
 assert.equal(rows[0].key,rows[2].key);
 assert.notEqual(rows[0].key,rows[1].key);
 assert.equal(localAnalyticRootKey({...scope,sourceDigest:'unrelated'},'1949-01-01',options),rows[0].key);
 assert.deepEqual(diffLocalAnalyticCalendars(rows,rows),[]);
 const changed=packLocalAnalyticCalendar(scope,{...options,extraDays:['1951-02-01'],hierarchyForDay:day=>day>='1951-02-01'?'changed':null});
 assert.equal(diffLocalAnalyticCalendars(rows,changed)[0].from,'1951-02-01');
});

test('browser reader merges exact scope and refuses corrupt bytes and oversized scope',async()=>{
 const {createAnalyticBandReader}=await import('../../../src/rendering/globe-analytic-band-reader.js');
 const source=fixture(),stored=new Map(),archive=streamAnalyticBandArchive(source,[[-90,0],[0,90]],(key,bytes)=>stored.set(key,bytes),{chunkBytes:300,maxStagedBytes:4096,maxRowBytes:4096,maxSegmentsPerRow:1});
 const options={sourceDigest:source.sourceDigest,manifestSha256:archive.manifestSha256,getChunk:async key=>Uint8Array.from(stored.get(key))};
 const read=await createAnalyticBandReader(archive.manifest,options);
 const node=createStreamingAnalyticBandReader(archive.manifest,archive.manifestSha256,key=>stored.get(key),{expectedSourceDigest:source.sourceDigest});
 assert.deepEqual(await read(-2,2),node(-2,2));
 const limited=await createAnalyticBandReader(archive.manifest,{...options,maxScopeDecodedBytes:1});
 await assert.rejects(()=>limited(-2,2),/scope exceeds/);
 const bad=await createAnalyticBandReader(archive.manifest,{...options,getChunk:async key=>{const a=Uint8Array.from(stored.get(key));a[0]^=1;return a}});
 await assert.rejects(()=>bad(-2,2),/transfer digest/);
 await assert.rejects(()=>createAnalyticBandReader(archive.manifest,{...options,sourceDigest:hash('wrong')}),/Untrusted/);
});
test('lazy exact roots compile only from admitted source archive and reject mismatched pins',async()=>{
 const {createAnalyticBandCellLoader}=await import('../../../src/rendering/analytic-band-cell-loader.js');
 const {queryCanonicalCell}=await import('../../../src/rendering/globe-analytic-compiler.js');
 const source=fixture(),stored=new Map(),bounds=[];
 for(let y=-90;y<90;y+=4)bounds.push([y,y+4]);
 const archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes));
 let fetches=0;
 const loader=await createAnalyticBandCellLoader({manifest:archive.manifest,manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,day:'1949-01-01',getChunk:async key=>{fetches++;return Uint8Array.from(stored.get(key));},maxRoots:1});
 const address={depth:-4,x:45,y:22},root=await loader.loadRoot(address),count=fetches;
 assert.equal(queryCanonicalCell(root,[.25,.25]).kind,'face');
 assert.equal(queryCanonicalCell(root,[.25,.25]).face,10);
 assert.equal(await loader.loadCell(address,{expectedSha256:root.sha256}),root);
 assert.equal(fetches,count);
 await assert.rejects(()=>loader.loadCell(address,{expectedSha256:'a'.repeat(64)}),/digest mismatch/);
 loader.clear();await assert.rejects(()=>loader.loadRoot(address),/disposed/);
});
test('worker viewport transfers source samples not executable camera and pick agrees with source',async()=>{
 const {createAnalyticViewportWorkerSession}=await import('../../../src/rendering/globe-analytic-viewport-worker-session.js');
 const source=fixture(),stored=new Map(),bounds=[];for(let y=-90;y<90;y+=4)bounds.push([y,y+4]);
 const archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes));
 const session=await createAnalyticViewportWorkerSession({manifest:archive.manifest,manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,day:'1949-01-01',getChunk:async key=>stored.get(key)});
 const frame=await session.prepare({view:{center:[0,0],zoom:8},width:1,height:1,viewportWidth:100,viewportHeight:100});
 assert.equal(frame.status,'ready');assert.equal(frame.samples[frame.slots[0]].face,10);assert.deepEqual(frame.histories,[[10,[{from:'1949-01-01',to:'1949-01-01',ids:['A']}]]]);
 assert.doesNotThrow(()=>structuredClone(frame));
 assert.deepEqual((await session.pick({coordinate:[.5,.5]})).owners,[[10,['A']]]);
 session.dispose();await assert.rejects(()=>session.pick({coordinate:[.5,.5]}),/closed/);
});
test('cancelled cold-cache waiter does not cancel concurrent shared band or root work',async()=>{
 const {createAnalyticBandCellLoader}=await import('../../../src/rendering/analytic-band-cell-loader.js');
 const source=fixture(),stored=new Map(),bounds=[];for(let y=-90;y<90;y+=4)bounds.push([y,y+4]);
 const archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes));
 let start,release;const started=new Promise(r=>start=r),gate=new Promise(r=>release=r);
 let fetches=0;
 const loader=await createAnalyticBandCellLoader({manifest:archive.manifest,manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,day:'1949-01-01',getChunk:async(key,spec,{signal})=>{fetches++;start();await gate;signal?.throwIfAborted();return stored.get(key);}});
 const a={depth:-4,x:45,y:22},b={depth:-4,x:46,y:22},cancel=new AbortController();
 const first=loader.loadRoot(a,{signal:cancel.signal});const firstResult=assert.rejects(first,{name:'AbortError'});
 await started;const survivor=loader.loadRoot(a),adjacent=loader.loadRoot(b);cancel.abort();release();await firstResult;
 const [aa,bb]=await Promise.all([survivor,adjacent]);assert.deepEqual(aa.address,a);assert.deepEqual(bb.address,b);
 const count=fetches;await loader.loadRoot(a);assert.equal(fetches,count);loader.clear();
});
test('adaptive root ports share exact pinned band and ancestor hashes but reject cross-depth stale pin',async()=>{const {createAnalyticBandCellLoader}=await import('../../../src/rendering/analytic-band-cell-loader.js');const {queryCanonicalCell}=await import('../../../src/rendering/globe-analytic-compiler.js');const source=fixture(),stored=new Map(),bounds=[];for(let y=-90;y<90;y+=4)bounds.push([y,y+4]);const archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes));let fetches=0;const loader=await createAnalyticBandCellLoader({manifest:archive.manifest,manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,day:'1949-01-01',rootDepth:-4,getChunk:async key=>{fetches++;return stored.get(key);}});const coarse=loader.portForDepth(-4),fine=loader.portForDepth(0),a={depth:-4,x:45,y:22},b={depth:0,x:721,y:361},r=await coarse.loadRoot(a),count=fetches,f=await fine.loadRoot(b);assert.equal(fetches,count);assert.deepEqual(queryCanonicalCell(r,[.3,.3]),queryCanonicalCell(f,[.3,.3]));assert.equal(await fine.loadCell(b,{expectedSha256:f.sha256}),f);await assert.rejects(fine.loadCell(b,{expectedSha256:r.sha256}),/digest mismatch/);await assert.rejects(fine.loadRoot(a),/root address/);assert.throws(()=>loader.portForDepth(-5),/source depth/);assert.throws(()=>loader.portForDepth(1),/source depth/);loader.clear();await assert.rejects(fine.loadRoot(b),/disposed/);});

test('dated browser scope retains exact selected geometry without assembling inactive editions',async()=>{
 const {createAnalyticBandReader}=await import('../../../src/rendering/globe-analytic-band-reader.js');
 const {createCanonicalTileCompiler}=await import('../../../src/rendering/globe-analytic-compiler.js');
 const s=fixture(),stored=new Map(),a=streamAnalyticBandArchive(s,[[-90,90]],(key,b)=>stored.set(key,b));
 const read=await createAnalyticBandReader(a.manifest,{manifestSha256:a.manifestSha256,sourceDigest:s.sourceDigest,getChunk:async key=>stored.get(key)});
 const full=await read(-2,2),address={depth:-4,x:45,y:22};
 for(const day of ['1949-01-01','1950-01-01','1951-01-01']){
  const selected=await read(-2,2,{projectedDay:day});assert.equal(selected.projectedDay,day);assert.equal(selected.segments.length,1);
  const c=createCanonicalTileCompiler(selected),expected=createCanonicalTileCompiler(full).materialize(day,address);
  assert.equal(c.materialize(day,address).sha256,expected.sha256);
  for(const p of [[.5,.5],[.5,1.5],[3.5,.5]])assert.deepEqual(c.displaySampler(day)(p),createCanonicalTileCompiler(full).query(expected,p));
  assert.throws(()=>c.materialize(day==='1949-01-01'?'1950-01-01':'1949-01-01',address),/projected.*date/);
 }
});

test('dated display and source stroke reuse the verified active band within bounded cache',async()=>{
 const {createAnalyticBandCellLoader}=await import('../../../src/rendering/analytic-band-cell-loader.js');
 const s=fixture(),stored=new Map(),bounds=Array.from({length:45},(_,i)=>[-90+i*4,-86+i*4]),a=streamAnalyticBandArchive(s,bounds,(k,b)=>stored.set(k,b));let reads=0;
 const loader=await createAnalyticBandCellLoader({manifest:a.manifest,manifestSha256:a.manifestSha256,sourceDigest:s.sourceDigest,day:'1949-01-01',getChunk:async k=>{reads++;return stored.get(k)},maxBands:1});
 const port=loader.portForDepth(-4),addr={depth:-4,x:45,y:22},sampler=await port.loadDisplaySampler(addr);
 assert.equal(sampler([.5,.5]).face,10);const first=reads;assert.ok(first);
 await port.loadDisplaySampler({depth:-4,x:45,y:23});const afterSecond=reads;
 await loader.readStrokeScope(-2,2);assert.equal(reads,afterSecond);
 loader.clear();
});

test('preferred archive loads only active rows without duplicating historical geometry',async()=>{
 const {createAnalyticBandReader}=await import('../../../src/rendering/globe-analytic-band-reader.js');
 const {gunzipSync}=await import('node:zlib');
 const source=fixture(),oldFiles=new Map(),newFiles=new Map(),bounds=[[-90,0],[0,90]],opts={chunkBytes:300,maxStagedBytes:4096,maxRowBytes:4096,maxSegmentsPerRow:1};
 const old=streamAnalyticBandArchive(source,bounds,(key,b)=>oldFiles.set(key,b),opts);
 const preferred=streamAnalyticBandArchive(source,bounds,(key,b)=>newFiles.set(key,b),{...opts,preferredDay:'1951-01-01'});
 assert.deepEqual(preferred.manifest.preferredRange,{from:'1951-01-01',to:'9999-12-31'});
 assert.ok(preferred.peakStagedBytes<=opts.maxStagedBytes);
 const rows=(m,files)=>m.bands.flatMap(b=>b.chunks.flatMap(s=>JSON.parse(gunzipSync(files.get(s.sha256))).map(row=>JSON.stringify([b.bounds,row])))).sort();
 assert.deepEqual(rows(preferred.manifest,newFiles),rows(old.manifest,oldFiles));
 const oldRead=await createAnalyticBandReader(old.manifest,{sourceDigest:source.sourceDigest,manifestSha256:old.manifestSha256,getChunk:async k=>oldFiles.get(k)});
 const fetched=[];const newRead=await createAnalyticBandReader(preferred.manifest,{sourceDigest:source.sourceDigest,manifestSha256:preferred.manifestSha256,getChunk:async k=>{fetched.push(k);return newFiles.get(k);}});
 const chunks=preferred.manifest.bands.flatMap(b=>b.chunks),history=new Set(chunks.filter(s=>s.scope==='history').map(s=>s.sha256));assert.ok(history.size>0);
 for(const day of ['1951-01-01','2026-12-31','9999-12-31']){fetched.length=0;assert.deepEqual(await newRead(-2,2,{projectedDay:day}),await oldRead(-2,2,{projectedDay:day}));assert.ok(fetched.every(k=>!history.has(k)));}
 for(const day of ['1949-12-31','1950-01-01','1950-12-31']){fetched.length=0;assert.deepEqual(await newRead(-2,2,{projectedDay:day}),await oldRead(-2,2,{projectedDay:day}));assert.ok(fetched.some(k=>history.has(k)));}
 assert.deepEqual(await newRead(-2,2),await oldRead(-2,2));
});

test('exact archive range fetches bounded chunks in parallel and assembles in source order',async()=>{
 const {createAnalyticBandReader}=await import('../../../src/rendering/globe-analytic-band-reader.js');
 const source=fixture(),stored=new Map(),archive=streamAnalyticBandArchive(source,[[-90,0],[0,90]],(key,bytes)=>stored.set(key,bytes),{chunkBytes:300,maxStagedBytes:4096,maxRowBytes:4096,maxSegmentsPerRow:1});
 let active=0,peak=0,reads=0;
 const reader=await createAnalyticBandReader(archive.manifest,{manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,getChunk:async key=>{
  reads++;peak=Math.max(peak,++active);await new Promise(resolve=>setTimeout(resolve,5));active--;return stored.get(key);
 }});
 const result=await reader(-2,2,{projectedDay:'1949-01-01'});
 assert.ok(peak>=2&&peak<=3,'independent compressed archive reads must overlap within a small bound');
 assert.equal(reads,archive.manifest.bands.reduce((n,b)=>n+b.chunks.length,0));
 const direct=await createAnalyticBandReader(archive.manifest,{manifestSha256:archive.manifestSha256,sourceDigest:source.sourceDigest,getChunk:async key=>stored.get(key)});
 assert.deepEqual(result,await direct(-2,2,{projectedDay:'1949-01-01'}));
});
