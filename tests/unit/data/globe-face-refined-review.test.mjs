import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {refineReviewedFaceMesh} from '../../../scripts/lib/globe-face-refined-review.mjs';import {refineFaceMesh} from '../../../scripts/lib/globe-face-triangulation.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const v=Float64Array.from([100,42,101,42,100.5,42.0001,100.5,41.9]),old=Uint32Array.from([0,1,2,1,0,3]),next=Uint32Array.from([2,3,1,3,2,0]),hash=i=>sha([Array.from(v),Array.from(i)]),sourceSha256='a'.repeat(64),lod={id:0,maxEdgeDegrees:4};
function source(){return{id:'test',asset:{contentSha256:sourceSha256},geometry:{vertices:v,indices:old},refinedDiagonalReview:{sourceSha256,levels:[{lod:0,maxEdgeDegrees:4,preimage:hash(old),postimage:hash(next),edits:[{first:0,second:1,before:[[0,1,2],[1,0,3]],after:[[2,3,1],[3,2,0]]}]}]}}}
test('exact reviewed interior flip preserves all vertex words and outer edges',()=>{
 const s=source(),r=refineReviewedFaceMesh(s,lod);assert.deepEqual(r.vertices,v);assert.deepEqual(r.indices,next);assert.deepEqual(s.geometry.indices,old);
 assert.deepEqual(refineReviewedFaceMesh({...s,refinedDiagonalReview:undefined},lod),refineFaceMesh(s.geometry,lod.maxEdgeDegrees));
});
test('review fails on stale source, LOD, mesh hash, or changed triangle edge',()=>{
 const stale=source();stale.asset.contentSha256='b'.repeat(64);assert.throws(()=>refineReviewedFaceMesh(stale,lod),/Stale/);
 assert.throws(()=>refineReviewedFaceMesh(source(),{...lod,id:1}),/Stale/);
 const mesh=source();mesh.refinedDiagonalReview.levels[0].preimage='0'.repeat(64);assert.throws(()=>refineReviewedFaceMesh(mesh,lod),/Stale/);
 const boundary=source();boundary.refinedDiagonalReview.levels[0].edits[0].after[0]=[0,3,1];assert.throws(()=>refineReviewedFaceMesh(boundary,lod),/Unsafe/);
 const duplicate=source();duplicate.refinedDiagonalReview.levels[0].edits.push(duplicate.refinedDiagonalReview.levels[0].edits[0]);assert.throws(()=>refineReviewedFaceMesh(duplicate,lod),/Unsafe/);
});