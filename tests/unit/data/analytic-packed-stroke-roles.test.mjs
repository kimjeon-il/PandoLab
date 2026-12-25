import test from'node:test';import assert from'node:assert/strict';import{createHash}from'node:crypto';import{gzipSync,gunzipSync}from'node:zlib';
import{encodeVectorRoleProgram,decodeVectorRoleProgram,mergeVectorRolePrograms}from'../../../src/rendering/analytic-vector-world.js';
import{buildVectorStrokeGpuLods}from'../../../src/rendering/analytic-vector-stroke-rows.js';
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
 const loadBundle=async a=>Uint8Array.from(read(a.url)).buffer,decodeMember=async(a,b)=>gunzipSync(b,{maxOutputLength:a.decodedBytes});
 return{index,args,world,staged,loadBundle,decodeMember};
}
test('preview producer and independent verifier preserve exact ordered GPU rows, seams, bounds and physical aliases across actual fixture epochs',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,f.args);assert(verifyPackedHistoricStrokePreview(p,f.index,f.args));assert.equal(p.plans.length,2);
 for(const day of [from,to,from]){const{w,frame}=f.world(day),base=buildVectorStrokeGpuLods(w,options.lods,{maxTotalBytes:options.maxTotalBytes}),got=await preparePackedStrokePlan(p,frame,w,{context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,loadBundle:f.loadBundle,decodeMember:f.decodeMember});assert.deepEqual(got,base);}
});
test('packed preview fails closed on source/receipt/corrupt bytes; high zoom, wrong frame or insufficient budget fall back',async()=>{
 const f=fixture(),p=buildPackedHistoricStrokePreview(f.index,f.args),{w,frame}=f.world(from),o={context:{camera:{view:{zoom:1}},coarseAdmitted:true},options,loadBundle:f.loadBundle,decodeMember:f.decodeMember};
 assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,context:{camera:{view:{zoom:5}},coarseAdmitted:true}}),null);assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,context:{camera:{view:{zoom:1}},coarseAdmitted:false}}),null);assert.equal(await preparePackedStrokePlan(p,{...frame,key:'0'.repeat(64)},w,o),null);assert.equal(await preparePackedStrokePlan(p,frame,w,{...o,maxWorkingBytes:1}),null);
 const bad=structuredClone(p);bad.pins.sourceDigest='f'.repeat(64);assert.throws(()=>validatePackedStrokeIndex(bad,packedStrokePins(f.index)),/identity/);
 const dep=structuredClone(p),r=dep.plans[0].chunks.find(c=>c.refs.some(Boolean)).refs.find(Boolean);r[0]='e'.repeat(64);assert.throws(()=>verifyPackedHistoricStrokePreview(dep,f.index,f.args),/derivation/);await assert.rejects(preparePackedStrokePlan(dep,frame,w,o),/seam identity/);
 await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,loadBundle:async a=>{const b=new Uint8Array(await f.loadBundle(a));b[0]^=1;return b.buffer;}}),/bundle transfer/);
 await assert.rejects(preparePackedStrokePlan(p,frame,w,{...o,decodeMember:async(a,b)=>{const raw=await f.decodeMember(a,b);raw[0]^=1;return raw;}}),/decoded receipt/);
});
