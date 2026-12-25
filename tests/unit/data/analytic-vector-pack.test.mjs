import test from 'node:test';
import assert from 'node:assert/strict';
import {createCanonicalTileCompiler,queryCanonicalCell} from '../../../src/rendering/globe-analytic-compiler.js';

const day='1941-08-01',address={depth:-4,x:45,y:22};
const box=(id,face,w,s,e,n)=>({id,left:face,right:0,points:[[w,s],[e,s],[e,n],[w,n],[w,s]]});
const owners=ids=>new Map(ids.map(id=>[id,[{from:'1900-01-01',to:'9999-12-31',ids:[String(id)]}]]));
function cell(arcs,ownerHistories,extra={}){
 return createCanonicalTileCompiler({arcs,ownerHistories,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true,...extra},{maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0}).materialize(day,address);
}
test('vector fill preserves a source strip far narrower than an atlas pixel',async()=>{
 const {packVectorCell,queryVectorPack}=await import('../../../src/rendering/analytic-vector-pack.js');
 const c=cell([box(1,11,1.00001,0,1.00004,1)],owners([11])),p=packVectorCell(c);
 for(const [lon,lat] of [[1.00002,.25],[1.00003,.75],[1.000001,.5],[1.00005,.5],[.5,-.5]]){
  assert.deepEqual(queryVectorPack(p,lon/4,(lat+2)/4),queryCanonicalCell(c,[lon,lat]));
 }
 assert(p.runs.some(r=>r[0]!==r[1]||r[0]!==1));
 assert(p.runs.length<20);
});
test('vector fill selects the approved child without discarding parent membership',async()=>{
 const {packVectorCell,queryVectorPack}=await import('../../../src/rendering/analytic-vector-pack.js');
 const o=owners([11,22]);
 const c=cell([box(1,11,.1,0,3,1),box(2,22,1,.2,2,.8)],o,{hierarchy:{scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,.2,2,.8]}],relations:[{objectRef:{id:'22'},parentId:'11',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'}],owners:o}});
 const p=packVectorCell(c);assert.deepEqual(queryVectorPack(p,1.5/4,2.5/4),{kind:'face',face:22,faces:[11,22]});
 assert.deepEqual(queryVectorPack(p,.5/4,2.5/4),{kind:'face',face:11,faces:[11]});
});
test('no local edge permits identical certified uniform classification from the source once',()=>{
 const o=owners([11]),arcs=[box(1,11,-2,-4,6,4)];
 const input={arcs,ownerHistories:o,latitudeEnvelope:[-4,4],bandBounds:[-4,4],closedPlanarVerified:true};
 const exact=createCanonicalTileCompiler(input).materialize(day,address);
 const accelerated=createCanonicalTileCompiler(input,{vectorFastUniform:true}).materialize(day,address);
 assert.deepEqual(accelerated,exact);
 assert.equal(accelerated.payload.kind,'uniform');
 assert.equal(accelerated.payload.face,11);
});
test('direct vector compilation avoids pixel sampling and agrees with canonical picking across subpixel geometry',async()=>{
 const {queryVectorPack}=await import('../../../src/rendering/analytic-vector-pack.js');
 const o=owners([11,22]),arcs=[box(1,11,0,0,1.00004,1),box(2,22,1.00004,0,2,1)];
 const input={arcs,ownerHistories:o,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true};
 const c=createCanonicalTileCompiler(input,{vectorFastUniform:true,maxEdges:3});
 const p=c.materializeVectorDisplay(day,address),exact=c.materialize(day,address);
 for(let i=0;i<200;i++){
  const x=((i*7)%199+.23)/200,y=((i*17)%199+.39)/200;
  assert.deepEqual(queryVectorPack(p,x,y),queryCanonicalCell(exact,[4*x,4*y-2]));
 }
 assert.deepEqual(queryVectorPack(p,1.00003/4,2.5/4),{kind:'face',face:11,faces:[11]});
});
test('direct vector arrangement admits explicit hierarchy instead of falling back to root-wide compilation',async()=>{
 const {queryVectorPack}=await import('../../../src/rendering/analytic-vector-pack.js');
 const o=owners([11,22]),arcs=[box(1,11,.1,0,3,1),box(2,22,1,.2,2,.8)];
 const hierarchy={scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,.2,2,.8]}],relations:[{objectRef:{id:'22'},parentId:'11',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'}],owners:o};
 const c=createCanonicalTileCompiler({arcs,ownerHistories:o,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true,hierarchy},{vectorFastUniform:true});
 const pack=c.materializeVectorDisplay(day,address);
 assert.deepEqual(queryVectorPack(pack,1.5/4,2.5/4),{kind:'face',face:22,faces:[11,22]});
 assert.deepEqual(queryVectorPack(pack,.5/4,2.5/4),{kind:'face',face:11,faces:[11]});
});

test('exact clip and slope reuse preserves the complete subdivided hierarchy vector program',async()=>{
 const {createHash}=await import('node:crypto');
 const o=owners([11,22]),arcs=[box(1,11,.1,-1.8,3.8,1.8),{id:2,left:22,right:0,points:[[.8,-.75],[2.4,-.5],[1.4,.75],[.8,-.75]]}];
 const hierarchy={scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[.8,-.75,2.4,.75]}],relations:[{objectRef:{id:'22'},parentId:'11',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'}],owners:o};
 const c=createCanonicalTileCompiler({arcs,ownerHistories:o,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true,hierarchy},{vectorFastUniform:true,maxEdges:3,maxDepth:4,maxBudgetDepth:4,maxOverflowDepth:6});
 const pack=c.materializeVectorDisplay('1924-12-31',address);
 assert.equal(pack.nodes.length,17);assert.equal(pack.slabs.length,35);assert.equal(pack.runs.length,58);
 // Pre-optimization exact compiler output, including all float32 endpoints,
 // sample memberships, node ordering, and hierarchy scope splits.
 assert.equal(createHash('sha256').update(JSON.stringify(pack)).digest('hex'),'ca294ad98df626a276a38333c62f215f51c8bb536f0bfb0b28243d048d0d8c96');
});
