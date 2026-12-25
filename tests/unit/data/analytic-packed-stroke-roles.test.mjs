import test from'node:test';import assert from'node:assert/strict';import{createHash}from'node:crypto';import{gzipSync,gunzipSync}from'node:zlib';
import{encodeVectorRoleProgram,decodeVectorRoleProgram,mergeVectorRolePrograms}from'../../../src/rendering/analytic-vector-world.js';
import{buildVectorStrokeGpuLods}from'../../../src/rendering/analytic-vector-stroke-rows.js';
import{bundleVectorCoarseChunks}from'../../../scripts/lib/globe-analytic-vector-transport.mjs';
import{buildPackedHistoricStrokePreview,verifyPackedHistoricStrokePreview,packedStrokePins}from'../../../scripts/lib/globe-analytic-packed-stroke-preview.mjs';
import{packedStrokeFrameIdentity,preparePackedStrokePlan,validatePackedStrokeIndex,PACKED_STROKE_LODS}from'../../../src/rendering/analytic-packed-stroke-roles.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),roles=['territory','land','water','lake'],from='1924-12-31',to='2026-12-25',options={lods:PACKED_STROKE_LODS,maxTotalBytes:28*1024*1024};
function fixture(){
 const assets={},raws=new Map(),staged=new Map(),sample=face=>({kind:'face',face,faces:face?[face]:[]});
 function add(p){const raw=encodeVectorRoleProgram(p),packed=gzipSync(raw,{level:6,mtime:0}),id=sha(packed);raws.set(id,raw);assets[id]={sha256:id,decodedSha256:sha(raw),decodedBytes:raw.length};return id;}
 const empty=add({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[sample(0)],maxDepth:0,maxSlabs:0,maxRuns:0}),solid=face=>add({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[sample(face)],maxDepth:0,maxSlabs:0,maxRuns:0}),divided=(a,b,cut)=>add({nodes:[[2,0,1,0]],children:[],slabs:[[0,1,0,2]],runs:[[cut,cut,0,0],[1,1,1,0]],samples:[sample(a),sample(b)],maxDepth:0,maxSlabs:1,maxRuns:2});
 const old=divided(2,1,.25),current=divided(2,3,.625),country=solid(3),land=solid(1),water=divided(4,5,.5),aliasWater=solid(5),windows=[{from,to:from},{from:to,to}],e=(a,b=a)=>[[from,from,a],[to,to,b]];
 const roots=Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:{territory:[0,89,90,91,179].includes(i)?e(old,current):i===1?e(country):e(empty),land:i===90?e(land):e(empty),water:i===0?e(water):i===89?e(aliasWater):e(empty),lake:e(empty)}}));
 const index={schema:1,coarseOnly:true,coarseTolerance:.025,sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64),coarseDerivationSha256:'d'.repeat(64),from,to,windows,roots,assets};
 const palette=day=>({water:{4:{id:'x'},5:{id:day===from?'x':'y'}}}),physicalReader={frame:day=>({palette:palette(day)})},physicalFrames=windows,emit=(url,b)=>staged.set(url,b),read=url=>staged.get(url),remove=url=>staged.delete(url),readRole=s=>raws.get(s.sha256),args={physicalReader,physicalFrames,emit,read,remove,readRole};
 const world=day=>{const frame=packedStrokeFrameIdentity(index,day,palette(day)),w=mergeVectorRolePrograms(roots.map(r=>({address:r.address,roles:Object.fromEntries(roles.map((role,k)=>[role,decodeVectorRoleProgram(raws.get(frame.ids[r.address.y*90+r.address.x][k]))]))})),{physicalNames:palette(day)});w.certificate={};return {w,frame};};
 const loadBundle=async a=>Uint8Array.from(a.memberEncoding==='decoded'?gunzipSync(read(a.url),{maxOutputLength:a.decodedBytes}):read(a.url)).buffer,decodeMember=async(a,b)=>gunzipSync(b,{maxOutputLength:a.decodedBytes});
 return{index,args,world,staged,loadBundle,decodeMember};
}
test('preview producer and independent verifier preserve exact ordered GPU rows, seams, bounds and physical aliases across actual fixture epochs',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,f.args);assert(verifyPackedHistoricStrokePreview(p,f.index,f.args));assert.equal(p.plans.length,2);
 for(const day of [from,to,from]){const{w,frame}=f.world(day),base=buildVectorStrokeGpuLods(w,options.lods,{maxTotalBytes:options.maxTotalBytes}),got=await preparePackedStrokePlan(p,frame,w,{context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,loadBundle:f.loadBundle,decodeMember:f.decodeMember});assert.deepEqual(got,base);}
});
test('packed preview fails closed on source/receipt/corrupt bytes; high zoom, wrong frame or insufficient budget fall back',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,{...f.args,outerGzip:false}),{w,frame}=f.world(from),o={context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,loadBundle:f.loadBundle,decodeMember:f.decodeMember};
 assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,context:{camera:{view:{zoom:5}},coarseAdmitted:true}}),null);assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,context:{camera:{view:{zoom:1}},coarseAdmitted:false}}),null);assert.equal(await preparePackedStrokePlan(p,{...frame,key:'0'.repeat(64)},w,o),null);assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,maxWorkingBytes:1}),null);
 const bad=structuredClone(p);bad.pins.sourceDigest='f'.repeat(64);assert.throws(()=>validatePackedStrokeIndex(bad,packedStrokePins(f.index)),/identity/);
 const dep=structuredClone(p),r=dep.plans[0].chunks.find(c=>c.refs.some(Boolean)).refs.find(Boolean);r[0]='e'.repeat(64);assert.throws(()=>verifyPackedHistoricStrokePreview(dep,f.index,f.args),/derivation/);await assert.rejects(preparePackedStrokePlan(dep,frame,w,o),/seam identity/);
 await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,loadBundle:async a=>{const b=new Uint8Array(await f.loadBundle(a));b[0]^=1;return b.buffer;}}),/bundle transfer/);
 await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,decodeMember:async(a,b)=>{const raw=await f.decodeMember(a,b);raw[0]^=1;return raw;}}),/decoded receipt/);
});

test('stage rederivation inflates each actual compressed role bundle once per date without changing selected bytes or ordered slots',()=>{
 const f=fixture(),original=buildPackedHistoricStrokePreview(f.index,f.args),index=structuredClone(f.index);
 const ids=Object.keys(index.assets),groups=[ids.filter((_,i)=>i%2===0),ids.filter((_,i)=>i%2===1)],bundles=new Map();let inflationCount=0,readCount=0,previousId=null,current=null;
 for(const g of groups){const parts=g.map(id=>f.args.readRole(index.assets[id])),raw=Buffer.concat(parts),bundle=gzipSync(raw,{level:6,mtime:0}),id=sha(bundle),spec={sha256:id,decodedSha256:sha(raw),compressedBytes:bundle.length,decodedBytes:raw.length,encoding:'gzip',memberEncoding:'decoded'};
  bundles.set(id,bundle);let offset=0;for(let i=0;i<g.length;i++){const a=index.assets[g[i]];a.bundle=spec;a.bundleOffset=offset;offset+=parts[i].length;}
 }
 function readRole(a){readCount++;const b=a.bundle;if(previousId!==b.sha256){const packed=bundles.get(b.sha256);assert.equal(sha(packed),b.sha256);current=gunzipSync(packed,{maxOutputLength:b.decodedBytes});assert.equal(current.length,b.decodedBytes);assert.equal(sha(current),b.decodedSha256);previousId=b.sha256;inflationCount++;}
  const member=current.subarray(a.bundleOffset,a.bundleOffset+a.decodedBytes);assert.equal(sha(member),a.decodedSha256);assert.deepEqual(member,Buffer.from(f.args.readRole(a)));return member;
 }
 const uniquePerDay=[from,to].map(day=>new Set(index.roots.flatMap(r=>roles.map(role=>r.roles[role].find(row=>row[0]<=day&&day<=row[1])[2]))));
 const expectedReads=uniquePerDay.reduce((n,s)=>n+s.size,0),maxInflations=uniquePerDay.reduce((n,s)=>n+new Set([...s].map(id=>index.assets[id].bundle.sha256)).size,0);
 assert(verifyPackedHistoricStrokePreview(original,index,{...f.args,readRole}));
 assert.equal(readCount,expectedReads);assert.equal(inflationCount,maxInflations);assert.equal(inflationCount,4);assert(inflationCount<readCount);
});

test('bounded decoded outer stroke transport authenticates exact member bytes without per-member inflation, and preserves legacy identity fallback',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,f.args),{w,frame}=f.world(from),base=buildVectorStrokeGpuLods(w,options.lods,{maxTotalBytes:options.maxTotalBytes});
 const decoded=Object.values(p.assets).filter(a=>a.bundle.memberEncoding==='decoded');
 assert(decoded.length>0,'saving decoded outer bundles are required');
 assert(Object.values(p.assets).every(a=>a.bundle.compressedBytes<=2*1024*1024&&a.bundle.decodedBytes<=2*1024*1024));
 assert(verifyPackedHistoricStrokePreview(p,f.index,f.args));
 let calls=0,memberInflations=0;const o={context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,loadBundle:async a=>{calls++;return f.loadBundle(a);},decodeMember:async(a,b)=>{assert.notEqual(a.bundle.memberEncoding,'decoded');memberInflations++;return f.decodeMember(a,b);}};
 assert.deepEqual(await preparePackedStrokePlan(p,frame,w,o),base);
 assert(calls>0);assert(memberInflations<decoded.length);
 const priorCalls=calls;assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,maxWorkingBytes:base.bytes}),null);assert.equal(calls,priorCalls);
 const encoded=f.staged.get(decoded[0].bundle.url),broken=Buffer.from(encoded);broken[0]^=1;
 assert.throws(()=>verifyPackedHistoricStrokePreview(p,f.index,{...f.args,read:url=>url===decoded[0].bundle.url?broken:f.args.read(url)}),/bundle digest/);
 const row=decoded[0],bad=structuredClone(p);bad.assets[row.sha256].bundle.decodedBytes=2*1024*1024+1;assert.throws(()=>validatePackedStrokeIndex(bad,packedStrokePins(f.index)),/bundle receipt/);
 const gap=structuredClone(p);gap.assets[row.sha256].bundleOffset++;assert.throws(()=>validatePackedStrokeIndex(gap,packedStrokePins(f.index)),/bundle/);
 await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,loadBundle:async a=>{const v=new Uint8Array(await f.loadBundle(a));if(a.memberEncoding==='decoded')v[0]^=1;return v.buffer;}}),/bundle transfer/);
 const preAborted=new AbortController();preAborted.abort();await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,signal:preAborted.signal}),{name:'AbortError'});
 const cancelled=new AbortController();await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,signal:cancelled.signal,loadBundle:async a=>{const v=await f.loadBundle(a);cancelled.abort();return v;}}),{name:'AbortError'});
 const legacy=buildPackedHistoricStrokePreview(f.index,{...f.args,outerGzip:false});assert(Object.values(legacy.assets).every(a=>a.bundle.encoding==='identity'));assert.deepEqual(await preparePackedStrokePlan(legacy,frame,w,o),base);
});

test('decoded transport partitions by both extents, preserves original receipts, and keeps non-saving/oversized identity groups',()=>{
 const cap=2*1024*1024,stored=new Map(),emitted=new Map(),members=[];
 function add(raw){const packed=gzipSync(raw,{level:6,mtime:0}),id=sha(packed),a={sha256:id,decodedSha256:sha(raw),encoding:'gzip',url:'member-'+id,compressedBytes:packed.length,decodedBytes:raw.length};stored.set(id,packed);members.push({x:0,y:0,asset:a,coarseAsset:a});}
 add(Buffer.alloc(cap/2,1));add(Buffer.alloc(cap/2,2));add(Buffer.alloc(cap/2,3));add(Buffer.alloc(cap+1,4));
 const rows=bundleVectorCoarseChunks(members,stored,(u,b)=>emitted.set(u,b),{decodedBundle:()=>true,maxDecodedBundleBytes:cap});
 assert.equal(rows[0].coarseAsset.bundle.sha256,rows[1].coarseAsset.bundle.sha256);
 assert.equal(rows[0].coarseAsset.bundle.memberEncoding,'decoded');
 assert.notEqual(rows[1].coarseAsset.bundle.sha256,rows[2].coarseAsset.bundle.sha256);
 assert.equal(rows[2].coarseAsset.bundle.encoding,'identity');assert.equal(rows[3].coarseAsset.bundle.encoding,'identity');
 for(const {coarseAsset:a}of rows){
  const b=a.bundle;assert(b.compressedBytes<=cap&&b.decodedBytes<=cap);
  const transport=emitted.get(b.url);assert.equal(sha(transport),b.sha256);
  const raw=b.memberEncoding==='decoded'?gunzipSync(transport).subarray(a.bundleOffset,a.bundleOffset+a.decodedBytes):gunzipSync(transport.subarray(a.bundleOffset,a.bundleOffset+a.compressedBytes));
  assert.equal(sha(raw),a.decodedSha256);assert.equal(sha(gzipSync(raw,{level:6,mtime:0})),a.sha256);
 }
});

test('required stroke bundle lookahead is ordered, charged, single decode per bundle and drains on error',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,f.args),{w,frame}=f.world(to),base=buildVectorStrokeGpuLods(w,options.lods,{maxTotalBytes:options.maxTotalBytes});
 const o={context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,decodeMember:f.decodeMember};
 const receipts=new Map();for(const a of Object.values(p.assets)){const b=a.bundle,s=b.memberEncoding==='decoded'?2*(b.compressedBytes+b.decodedBytes):2*b.compressedBytes+a.decodedBytes;receipts.set(b.sha256,Math.max(receipts.get(b.sha256)??0,s));}
 let active=0,peak=0,calls=[];const loadBundle=async(a,signal)=>{calls.push(a.sha256);peak=Math.max(peak,++active);try{await new Promise(r=>setTimeout(r,10));signal?.throwIfAborted();return await f.loadBundle(a);}finally{active--;}};
 assert.deepEqual(await preparePackedStrokePlan(p,frame,w,{...o,loadBundle}),base);
 assert(calls.length>=2,'fixture requires both old and later bundles');assert.equal(new Set(calls).size,calls.length);assert.equal(peak,2);assert.equal(active,0);
 const wanted=calls.slice(),serialBudget=base.bytes+Math.max(...wanted.map(k=>receipts.get(k)));calls=[];peak=0;
 assert.deepEqual(await preparePackedStrokePlan(p,frame,w,{...o,loadBundle,maxWorkingBytes:serialBudget}),base);assert.equal(peak,1);assert.deepEqual(calls,wanted);
 calls=[];peak=0;await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,loadBundle:async(a,signal)=>{calls.push(a.sha256);active++;try{await new Promise(r=>setTimeout(r,a.sha256===wanted[0]?1:15));signal?.throwIfAborted();const bytes=await f.loadBundle(a);if(a.sha256===wanted[0])new Uint8Array(bytes)[0]^=1;return bytes;}finally{active--;}}}),/bundle transfer/);
 assert.equal(active,0);assert.equal(calls.length,2);
});
