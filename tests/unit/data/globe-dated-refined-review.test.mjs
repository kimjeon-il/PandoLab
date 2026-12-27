import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {encodeFaceTopology} from '../../../tools/data/face-topology.mjs';
import {readGlobeFaces,createFaceTiers,worldFaceRoot} from '../../../scripts/lib/globe-territorial-faces.mjs';
import {GLOBE_LODS} from '../../../src/rendering/globe-lod.js';
import {facePeriods} from '../../../scripts/lib/globe-face-periods.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function fixture(variant){
 const owners=new Map([[1,[{from:'1912-01-01',to:'1912-02-11',ids:['A']},{from:'1912-02-12',to:'1912-12-31',ids:['A']}]]]),arcs=new Map([[1,{left:1,right:0}]]),
 ring=[[100,42],[101,42],[101,43],[100,43],[100,42]],{files}=encodeFaceTopology({owners,arcs,periods:[],alternates:variant?new Map([[1,[variant]]]):new Map(),
 arcPath:(_,day)=>ring.map((p,i)=>{const raw=day&&i===1?[102,42]:p;return {raw,xy:raw};})},{}),
 baseline=readGlobeFaces(f=>files.get(f)),source=baseline.feature(1,'1912-01-01'),review={face:1,sourceSha256:source.asset.contentSha256,meshSourceSha256:source.meshContentSha256,ownerHistorySha256:sha(owners.get(1)),
 periods:[{from:'1912-02-12',to:'1912-12-31'}],reason:'test exact dated review',levels:GLOBE_LODS.map(({id,maxEdgeDegrees})=>({lod:id,maxEdgeDegrees,preimage:'a'.repeat(64),postimage:'b'.repeat(64),edits:[{}]}))};
 function read(r=review){const m=JSON.parse(files.get(worldFaceRoot+'manifest.json'));m.displayRefinedDiagonalRepairs=[r];return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify(m)):files.get(f));}
 return{baseline,review,read};
}
test('dated refined review is only selected within exact owner periods, never cached into prior dates',()=>{
 const {baseline,review,read}=fixture(),data=read(),before=data.feature(1,'1912-02-11'),after=data.feature(1,'1912-02-12');
 assert.equal(before.meshContentSha256,baseline.feature(1,'1912-02-11').meshContentSha256);assert.equal(before.refinedDiagonalReview,undefined);
 assert.deepEqual(after.refinedDiagonalReview,review);assert.notEqual(after.meshContentSha256,before.meshContentSha256);
 assert.equal(data.feature(1,'1912-01-01'),before);assert.equal(data.feature(1,'1912-12-31'),after);
 assert(data.displayMeshVolatileFaces.has(1));assert.deepEqual(after.canonicalGeometry,before.canonicalGeometry);
 const ref=facePeriods(data).get('A')[0].ref;
 assert.throws(()=>createFaceTiers(data,[{objectRef:{id:'A',domain:'territorial'},validFrom:'1912-01-01',validTo:'1912-12-31',geometryRef:ref}],null),/Partial reviewed refined diagonal binding/);
});
test('a dated diagonal checks an interior arc change but ignores an earlier edition',()=>{
 assert.doesNotThrow(()=>fixture({from:'1912-01-10',to:'1912-02-11'}).read());
 assert.throws(()=>fixture({from:'1912-03-01',to:'1912-03-02'}).read(),/Stale reviewed refined source mesh/);
});
test('date-scoped reviews fail on stale mesh source, overlapping dates and unbound partial owner rows',()=>{
 const {review,read}=fixture();assert.throws(()=>read({...review,meshSourceSha256:'f'.repeat(64)}),/Stale reviewed refined source mesh/);
 assert.throws(()=>read({...review,periods:[...review.periods,...review.periods]}),/Invalid reviewed refined diagonal periods/);
 assert.throws(()=>read({...review,periods:[{from:'1912-02-13',to:'1912-12-31'}]}),/Unbound reviewed refined diagonal period/);
});
