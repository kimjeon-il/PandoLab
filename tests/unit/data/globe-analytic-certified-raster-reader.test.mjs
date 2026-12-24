import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {createCanonicalTileCompiler,queryCanonicalCell} from '../../../src/rendering/globe-analytic-compiler.js';import {buildCertifiedRaster,buildVectorFallbackPack} from '../../../scripts/lib/globe-analytic-certified-raster.mjs';import {createCertifiedRasterReader} from '../../../src/rendering/globe-analytic-certified-raster-reader.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),sourceDigest='a'.repeat(64),catalogSha256='b'.repeat(64),sourceArchiveSha256='c'.repeat(64),root={depth:-4,x:45,y:22},day='1941-01-01',N=64,rendererContract={implementationSha256:'d'.repeat(64),compilerOptions:{},N,rootDepth:-4},key='e'.repeat(64),hist=new Map([[11,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]]]);
const arc={id:1,left:11,right:0,points:[[.5,-1.5],[2,-1.5],[2,1],[.5,1],[.5,-1.5]]},c=createCanonicalTileCompiler({arcs:[arc],ownerHistories:hist,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true}),cell=c.materialize(day,root),r=buildCertifiedRaster(cell,N,{sourceDigest,day}),f=buildVectorFallbackPack(cell,r);
const mini=p=>Object.fromEntries(Object.entries(p.receipt).filter(([k])=>!['schemaVersion','sourceDigest','day','root','canonicalRootSha256'].includes(k)));
function makeManifest(r,f){return {schemaVersion:1,format:'source-certified-raster-archive-v1',sourceDigest,catalogSha256,sourceArchiveSha256,rendererContract,rootDepth:-4,N,roots:[{address:root,calendar:[{from:day,to:'1941-12-31',key,artifact:key}]}],artifacts:[{key,root,canonicalRootSha256:r.receipt.canonicalRootSha256,raster:mini(r),fallback:mini(f)}]};}
async function create(m,fetchPacked=(q,k)=>k==='raster'?r.packed:f.packed,over={}){const raw=Buffer.from(JSON.stringify(m));return createCertifiedRasterReader(raw,{manifestSha256:sha(raw),sourceDigest,catalogSha256,sourceArchiveSha256,rendererContract,fetchPacked,...over});}
test('browser Web API reader matches exact Node raster/fallback incl half-open dyadic boundaries',async()=>{
 const model=makeManifest(r,f),reader=await create(model),loaded=await reader.load(day,root);
 for(let yi=0;yi<64;yi++)for(let xi=0;xi<64;xi++){const p=[xi/16,-2+yi/16];assert.deepEqual(loaded.query(p),queryCanonicalCell(cell,p));}
 for(const p of [[.5,.5],[.5+Number.EPSILON,.5],[.5-Number.EPSILON,.5],[2,0],[2+Number.EPSILON,0],['1/2','1/2']])assert.deepEqual(loaded.query(p),queryCanonicalCell(cell,p));
 assert.equal(loaded.query([4,0]).kind,'hold');assert.equal(loaded.query([NaN,0]).kind,'hold');assert.equal(await reader.load('1942-01-01',root),null);assert.equal(await reader.load(day,{depth:-4,x:46,y:22}),null);
 assert(Object.isFrozen(loaded.header));assert(Object.isFrozen(loaded.query([1,.5])));assert(Object.isFrozen(loaded.query([1,.5]).faces));
});
test('external pin mismatch and malformed admission reject; compressed corruption and bounded decompression reject',async()=>{
 const model=makeManifest(r,f);await assert.rejects(create(model,undefined,{sourceDigest:'f'.repeat(64)}),/source\/catalog/);await assert.rejects(create(model,undefined,{catalogSha256:'f'.repeat(64)}),/source\/catalog/);await assert.rejects(create(model,undefined,{sourceArchiveSha256:'f'.repeat(64)}),/source\/catalog/);await assert.rejects(create(model,undefined,{manifestSha256:'f'.repeat(64)}),/digest/);
 for(const kind of ['raster','fallback']){const c=await create(model,(q,k)=>{const b=Buffer.from(k==='raster'?r.packed:f.packed);if(k===kind)b[3]^=1;return b;});await assert.rejects(c.load(day,root),/digest/);}
 const forged=structuredClone(model);forged.artifacts[0].root={...forged.artifacts[0].root,x:forged.artifacts[0].root.x+1};await assert.rejects(create(forged),/calendar/);
 const bomb=structuredClone(model);bomb.artifacts[0].raster.decodedBytes=10;await assert.rejects((await create(bomb)).load(day,root),/overflow/);
 const duplicate=structuredClone(model);duplicate.roots[0].calendar.push({...duplicate.roots[0].calendar[0]});await assert.rejects(create(duplicate),/calendar/);
 const missing=structuredClone(model);missing.artifacts=[];await assert.rejects(create(missing),/calendar/);
});
test('genuine overlapping source remains conservative hold in browser',async()=>{
 const arc2={id:2,left:22,right:0,points:[[1,-1],[3,-1],[3,.75],[1,.75],[1,-1]]},over=createCanonicalTileCompiler({arcs:[arc,arc2],ownerHistories:new Map([...hist,[22,[{from:'1900-01-01',to:'9999-12-31',ids:['C']}]]]),latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true},{maxDepth:2,maxBudgetDepth:2,maxOverflowDepth:2}),oc=over.materialize(day,root),orr=buildCertifiedRaster(oc,N,{sourceDigest,day}),off=buildVectorFallbackPack(oc,orr),ol=await (await create(makeManifest(orr,off),(q,k)=>k==='raster'?orr.packed:off.packed)).load(day,root);
 assert.equal(ol.query([1.5,0]).kind,'hold');assert.deepEqual(ol.query([1.5,0]),queryCanonicalCell(oc,[1.5,0]));
});
