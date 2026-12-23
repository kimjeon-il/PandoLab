import test from 'node:test';
import assert from 'node:assert/strict';
import {refineReviewedFaceMesh} from '../../../scripts/lib/globe-face-refined-review.mjs';
import {writeGlobePosition} from '../../../src/rendering/globe-mesh.js';

const lod={id:0,maxEdgeDegrees:4};
const source=(positions,indices,id='radial-fixture')=>({id,asset:{contentSha256:'base'},
  geometry:{vertices:Float64Array.from(positions),indices:Uint32Array.from(indices)}});
const quad=()=>source([100,42,101,42,100.5,42.0001,100.5,41.9],[0,1,2,1,0,3]);
function signedDeterminants(mesh){
 const xyz=Array.from({length:mesh.vertices.length/2},(_,i)=>{
  const h=new Float32Array(3),l=new Float32Array(3);
  writeGlobePosition(h,l,0,mesh.vertices[2*i],mesh.vertices[2*i+1]);
  return [h[0]+l[0],h[1]+l[1],h[2]+l[2]];
 });
 return Array.from({length:mesh.indices.length/3},(_,i)=>{
   const [a,b,c]=Array.from(mesh.indices.slice(3*i,3*i+3),k=>xyz[k]);
   const [u,v,w]=b.map((x,i)=>x-a[i]),[x,y,z]=c.map((x,i)=>x-a[i]);
   return a[0]*(v*z-w*y)+a[1]*(w*x-u*z)+a[2]*(u*y-v*x);
 });
}
test('folded interior diagonal gets corrected only in the scoped compiler path',()=>{
 const s=quad(),holds=[],old=refineReviewedFaceMesh(s,lod),fixed=refineReviewedFaceMesh(s,lod,{onRadialFoldHold:h=>holds.push(h)});
 assert.ok(signedDeterminants(old).some(x=>x< -1e-16));
 assert.ok(signedDeterminants(fixed).every(x=>x>0));assert.deepEqual(holds,[]);
 assert.deepEqual(Array.from(fixed.vertices),Array.from(s.geometry.vertices));
 assert.deepEqual(Array.from(s.geometry.indices),[0,1,2,1,0,3]);
});
test('sub-coordinate-resolution inverted boundary is reported, not clipped',()=>{
 const s=source([44.76976240000006,39.71733399302551,44.85287560000007,39.73636709303475,44.84299815009498,39.73410513594635],[0,1,2],'precision-hold'),holds=[];
 const restored=refineReviewedFaceMesh(s,lod,{onRadialFoldHold:h=>holds.push(h)});
 assert.deepEqual(restored,s.geometry);assert.equal(holds[0]?.id,s.id);assert.equal(holds[0]?.lod,0);
 assert.ok(signedDeterminants(restored).some(x=>x< -1e-16));
});
test('existing boundary or refined reviews retain their exact postimage',()=>{
 const s=quad(),holds=[];s.meshContentSha256='reviewed';
 const old=refineReviewedFaceMesh(s,lod),fixed=refineReviewedFaceMesh(s,lod,{onRadialFoldHold:h=>holds.push(h)});
 assert.deepEqual(fixed,old);assert.equal(holds[0]?.reason,'reviewed-postimage-must-remain-exact');
});
