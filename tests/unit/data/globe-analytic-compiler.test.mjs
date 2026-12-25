import test from 'node:test';
import assert from 'node:assert/strict';
import {createCanonicalTileCompiler,queryCanonicalCell} from '../../../src/rendering/globe-analytic-compiler.js';
import {sha256String} from '../../../src/rendering/globe-analytic-sha256.js';
import {buildVectorArrangement} from '../../../src/rendering/analytic-vector-arrangement.js';
import {rat,pointFmt} from '../../../src/rendering/globe-analytic-rational.js';

const day='1941-08-01',late='1941-09-04',addr={depth:-4,x:45,y:22};
const history=(id,from='1900-01-01',to='9999-12-31')=>[{from,to,ids:[id]}];
const arc=(id,left,right,points,variants=[])=>({id,left,right,points,variants});
const box=(id,face,w,s,e,n)=>arc(id,face,0,[[w,s],[e,s],[e,n],[w,n],[w,s]]);
function make(arcs,ownerHistories,options={},extra={}) {
  return createCanonicalTileCompiler({arcs,ownerHistories,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true,...extra},{maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0,...options});
}
test('analytic compiler SHA256 source identity',()=>{
  assert.equal(sha256String('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256String(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
test('analytic compiler shared source boundary exact persisted picks',()=>{
  const arcs=[arc(1,11,0,[[0,0],[1,0]]),arc(2,11,22,[[1,0],[1,1]]),arc(3,11,0,[[1,1],[0,1],[0,0]]),arc(4,22,0,[[1,0],[2,0],[2,1],[1,1]])];
  // Root 0..4 longitude, -2..2 latitude.
  const c=make(arcs,new Map([[11,history('A')],[22,history('B')]]));
  const cell=c.materialize(day,addr);
  assert.equal(cell.payload.kind,'vector');
  assert.deepEqual(c.query(cell,[.5,.5]),{kind:'face',face:11,faces:[11]});
  assert.deepEqual(queryCanonicalCell(JSON.parse(JSON.stringify(cell)),[1.5,.5]),{kind:'face',face:22,faces:[22]});
  assert.deepEqual(c.query(cell,[1,.5]),{kind:'boundary',faces:[11,22]});
  assert.deepEqual(c.query(cell,[3,.5]),{kind:'face',face:0,faces:[]});
  assert.equal(c.materialize(day,addr).sha256,cell.sha256);
});
test('analytic compiler exact rational micro-overlap is held despite equal floats',()=>{
  const q='1000000000000000001/1000000000000000000';
  assert.equal(Number(q.split('/')[0])/Number(q.split('/')[1]),1);
  const c=make([box(1,11,0,0,q,1),box(2,22,1,0,2,1)],new Map([[11,history('A')],[22,history('B')]]),{maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0});
  const cell=c.materialize(day,addr);
  const holds=[];function visit(x){if(x.payload.kind==='hold')holds.push(x.payload);x.children.forEach(visit)}visit(cell);
  assert(holds.some(h=>h.witness?.winding?.some(([id])=>id===11)&&h.witness.winding.some(([id])=>id===22)));
  assert.equal(c.query(cell,['2000000000000000001/2000000000000000000','1/2']).kind,'hold');
});
test('analytic compiler explicit hierarchy only admits verified parent child',()=>{
  const arcs=[box(1,11,0,0,3,1),box(2,22,1,0,2,1)],owners=new Map([[11,history('P')],[22,history('C')]]);
  const scope={face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]};
  const relation={objectRef:{id:'C'},parentId:'P',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'};
  const c=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[relation],owners}});
  assert.deepEqual(c.query(c.materialize(day,addr),[1.5,.5]),{kind:'face',face:22,faces:[11,22]});
  const denied=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[{...relation,coverageMode:'partition'}],owners}});
  assert.equal(denied.query(denied.materialize(day,addr),[1.5,.5]).kind,'hold');
  const occupied=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[{...relation,presentation:'occupation',occupierId:'OTHER'}],owners}});
  assert.deepEqual(occupied.query(occupied.materialize(day,addr),[1.5,.5]),{kind:'face',face:22,faces:[11,22]});
  const wrongOccupier=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[{...relation,parentId:'OTHER',presentation:'occupation',occupierId:'OTHER'}],owners}});
  assert.equal(wrongOccupier.query(wrongOccupier.materialize(day,addr),[1.5,.5]).kind,'hold');
});
test('analytic compiler dated source variants preserve prior and later',()=>{
  const a=box(1,11,0,0,1,1);a.variants=[{from:late,to:late,points:[[0,0],[2,0],[2,1],[0,1],[0,0]]}];
  const c=make([a],new Map([[11,history('A')]]));
  for(const [d,expect] of [[day,0],[late,11],['1941-09-05',0]])assert.equal(c.query(c.materialize(d,addr),[1.5,.5]).face,expect);
  assert.throws(()=>make([{...a,sourceSha256:'0'.repeat(64)}],new Map([[11,history('A')]])),/digest/);
  assert.throws(()=>make([{...a,variants:[...a.variants,...a.variants]}],new Map([[11,history('A')]])),/overlap/);
});
test('analytic compiler open and uncertified source fail closed',()=>{
  const owner=new Map([[11,history('A')]]),a=arc(1,11,0,[[0,0],[1,0],[1,1]]);
  const c=make([a],owner);
  assert.equal(c.query(c.materialize(day,addr),[1.5,.5]).kind,'hold');
  const uncertified=make([box(1,11,0,0,1,1)],owner,{}, {closedPlanarVerified:false});
  assert.equal(uncertified.query(uncertified.materialize(day,addr),[.5,.5]).kind,'hold');
});
test('analytic compiler archive offset dedup rejects conflicting duplicate',()=>{
  const a=box(1,11,0,0,1,1),sourceSha256=sha256String(JSON.stringify(a.points));
  const segments=[{arcId:1,left:11,right:0,sourceSha256,offset:0,points:a.points},{arcId:1,left:11,right:0,sourceSha256,offset:2,points:a.points.slice(2)}];
  const opts={segments,arcEditions:new Map([[1,{base:sourceSha256,variants:[]}]]),arcs:undefined};
  const c=make(undefined,new Map([[11,history('A')]]),{},opts);
  assert.equal(c.query(c.materialize(day,addr),[.5,.5]).face,11);
  assert.throws(()=>make(undefined,new Map([[11,history('A')]]),{}, {...opts,segments:[...segments,{...segments[1],points:[[9,9],...segments[1].points.slice(1)]}]}),/duplicate/);
});
test('analytic compiler verified payload cannot be changed after first pick',()=>{
  const c=make([box(1,11,0,0,1,1)],new Map([[11,history('A')]]));
  const cell=JSON.parse(JSON.stringify(c.materialize(day,addr)));
  assert.equal(queryCanonicalCell(cell,[.5,.5]).face,11);
  cell.payload.kind='uniform';cell.payload.face=99;cell.payload.faces=[99];
  const result=queryCanonicalCell(cell,[.5,.5]);
  assert(result.kind==='hold'||result.face===11);
  const bad=JSON.parse(JSON.stringify(c.materialize(day,addr)));bad.payload.faceIds=[123];
  assert.equal(queryCanonicalCell(bad,[.5,.5]).kind,'hold');
});
test('analytic compiler northern envelope boundary retains source line',()=>{
  const c=make([box(1,11,0,0,1,1)],new Map([[11,history('A')]]),{}, {latitudeEnvelope:[0,1]});
  const cell=c.materialize(day,{depth:0,x:720,y:364});
  assert.deepEqual(c.query(cell,[.125,1]),{kind:'boundary',faces:[11]});
});
test('analytic compiler winding detects self-crossing source despite endpoint closure',()=>{
  const a=arc(1,11,0,[[0,0],[2,2],[0,2],[2,0],[0,0]]);
  const c=make([a],new Map([[11,history('A')]]));
  assert.equal(c.query(c.materialize(day,addr),[1,.25]).kind,'hold');
});
test('analytic compiler narrow crossing overlap tested between intersection levels',()=>{
  const a=arc(1,11,0,[[0,0],[2,0],[1,2],[0,0]]);
  const b=arc(2,22,0,[[0,1],[2,1],[1,-1],[0,1]]);
  const c=make([a,b],new Map([[11,history('A')],[22,history('B')]]));
  assert.equal(c.query(c.materialize(day,addr),[1,.5]).kind,'hold');
});
test('analytic compiler partial band never invents outside-band ocean',()=>{
  const a=box(1,11,0,0,1,1),sourceSha256=sha256String(JSON.stringify(a.points));
  const segments=[{arcId:1,left:11,right:0,sourceSha256,offset:0,points:a.points}];
  const c=make(undefined,new Map([[11,history('A')]]),{}, {arcs:undefined,segments,arcEditions:new Map([[1,{base:sourceSha256,variants:[]}]]),latitudeEnvelope:[0,1],bandBounds:[0,1]});
  assert.equal(c.query(c.materialize(day,{depth:0,x:720,y:365}),[.125,1.375]).kind,'hold');
});
test('analytic compiler explicit empty owner epoch remains unowned',()=>{
  const c=make([box(1,11,0,0,1,1)],new Map([[11,[{from:'1900-01-01',to:day,ids:[]},{from:late,to:'9999-12-31',ids:['A']}]]]));
  assert.equal(c.query(c.materialize(day,addr),[.5,.5]).face,0);
  assert.equal(c.query(c.materialize(late,addr),[.5,.5]).face,11);
});
test('analytic compiler aggregate ancestor never admits overlapping sibling leaves',()=>{
  const arcs=[box(1,11,0,0,3,1),box(2,22,1,0,2,1)];
  const owners=new Map([[11,[{from:'1900-01-01',to:'9999-12-31',ids:['P','SIBLING']}]], [22,[{from:'1900-01-01',to:'9999-12-31',ids:['P','C']}]]]);
  const scope={face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]};
  const relation={objectRef:{id:'C'},parentId:'P',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'};
  const c=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[relation],owners}});
  assert.equal(c.query(c.materialize(day,addr),[1.5,.5]).kind,'hold');
  owners.set(11,history('P'));owners.set(22,[{from:'1900-01-01',to:'9999-12-31',ids:['P','C','GRANDCHILD']}]);
  const d=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[relation],owners}});
  assert.equal(d.query(d.materialize(day,addr),[1.5,.5]).kind,'hold');
});
test('analytic compiler physical union preserves all active same-role face IDs',()=>{
  const arcs=[box(1,11,0,0,2,1),box(2,22,1,0,3,1)];
  const owners=new Map([[11,history(JSON.stringify(['lake','superior']))],[22,history(JSON.stringify(['lake','whitefish']))]]);
  const physicalUnion={role:'builtinLake',faceIds:[11,22]};
  const c=make(arcs,owners,{}, {physicalUnion}),cell=c.materialize(day,addr);
  assert.equal(cell.payload.physicalRole,'builtinLake');
  assert.deepEqual(c.query(cell,[1.5,.5]),{kind:'face',face:11,faces:[11,22],physicalRole:'builtinLake'});
  assert.deepEqual(queryCanonicalCell(JSON.parse(JSON.stringify(cell)),[2.5,.5]),{kind:'face',face:22,faces:[22],physicalRole:'builtinLake'});
  const ordinary=make(arcs,owners);
  assert.equal(ordinary.query(ordinary.materialize(day,addr),[1.5,.5]).kind,'hold');
});
test('analytic compiler physical union rejects territorial or mixed role owners',()=>{
  const arcs=[box(1,11,0,0,2,1),box(2,22,1,0,3,1)];
  const physicalUnion={role:'builtinLake',faceIds:[11,22]};
  const good=new Map([[11,history(JSON.stringify(['lake','a']))],[22,history(JSON.stringify(['lake','b']))]]);
  assert.throws(()=>make(arcs,new Map([[11,history('POL')],[22,history('RUS')]]),{}, {physicalUnion}),/physical/i);
  assert.throws(()=>make(arcs,new Map([[11,history(JSON.stringify(['land','a']))],[22,history(JSON.stringify(['lake','b']))]]),{}, {physicalUnion}),/physical/i);
  assert.throws(()=>make(arcs,good,{}, {physicalUnion:{role:'builtinLake',faceIds:[11]}}),/physical/i);
  assert.throws(()=>make(arcs,good,{}, {physicalUnion,hierarchy:{scopes:[],relations:[]}}),/physical/i);
});
test('analytic compiler physical union retains fail-closed same-face bad winding',()=>{
  const owners=new Map([[11,history(JSON.stringify(['lake','a']))]]);
  const arcs=[box(1,11,0,0,2,1),box(2,11,1,0,3,1)];
  const c=make(arcs,owners,{}, {physicalUnion:{role:'builtinLake',faceIds:[11]}});
  assert.equal(c.query(c.materialize(day,addr),[1.5,.5]).kind,'hold');
});
test('analytic compiler physical union empty layer is explicit empty',()=>{
  const c=make([],new Map(),{}, {physicalUnion:{role:'datedWater',faceIds:[]}}),cell=c.materialize(day,addr);
  assert.deepEqual(c.query(cell,[1.5,.5]),{kind:'face',face:0,faces:[],physicalRole:'datedWater'});
});
test('analytic compiler a relation-bound scope cannot authorize another relation',()=>{
  const arcs=[box(1,11,0,0,3,1),box(2,22,1,0,2,1)],owners=new Map([[11,history('P')],[22,history('C')]]);
  const scope={face:22,relationId:'approved-A',childId:'C',parentId:'OTHER',from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]};
  const relation={id:'different-B',objectRef:{id:'C'},parentId:'P',coverageMode:'explicit',validFrom:'1900-01-01',validTo:'9999-12-31'};
  const c=make(arcs,owners,{}, {hierarchy:{scopes:[scope],relations:[relation],owners}});
  assert.equal(c.query(c.materialize(day,addr),[1.5,.5]).kind,'hold');
});
test('analytic compiler physical role enum rejects inherited property names',()=>{
  assert.throws(()=>make([],new Map(),{}, {physicalUnion:{role:'__proto__',faceIds:[]}}),/physical/i);
});
test('deferred archive preparation validates all inactive source and exact antimeridian threshold',()=>{
 const h='a'.repeat(64),makeArchive=points=>make(undefined,new Map(),{}, {arcs:undefined,segments:[{arcId:1,left:11,right:0,sourceSha256:h,points}],arcEditions:new Map([[1,{base:h,variants:[]}]])});
 assert.throws(()=>makeArchive([[0,0],[Infinity,0]]),/nonfinite/);
 assert.throws(()=>makeArchive([[0,0],[181,0]]),/outside globe/);
 assert.throws(()=>makeArchive([[-180,0],[Number.MIN_VALUE,0]]),/antimeridian/);
 assert.doesNotThrow(()=>makeArchive([[-180,0],[-Number.MIN_VALUE,0]]));
 assert.throws(()=>makeArchive([[0,0],['1/0',0]]),/zero rational/);
});
test('deferred archive editions retain exact original input snapshot across dates',()=>{
 const a=box(1,11,0,0,1,1),alt=[[0,0],[2,0],[2,1],[0,1],[0,0]],base=sha256String(JSON.stringify(a.points)),variant=sha256String(JSON.stringify(alt));
 const owners=new Map([[11,history('A')]]),segments=[{arcId:1,left:11,right:0,sourceSha256:base,points:a.points},{arcId:1,left:11,right:0,sourceSha256:variant,from:late,to:late,points:alt}];
 const opts={arcs:undefined,segments,arcEditions:new Map([[1,{base,variants:[{sourceSha256:variant,from:late,to:late}]}]])};
 const c=make(undefined,owners,{},opts),expected=make(undefined,owners,{},JSON.parse(JSON.stringify({...opts,arcEditions:[...opts.arcEditions]})));
 const old=expected.materialize(day,addr),changed=expected.materialize(late,addr);a.points[1][0]=99;alt[1][0]=99;
 assert.equal(c.materialize(day,addr).sha256,old.sha256);assert.equal(c.materialize(late,addr).sha256,changed.sha256);assert.equal(c.materialize(day,addr).sha256,old.sha256);
});
test('cooperative exact compiler returns the same full tree and services cancellation',async()=>{
 const a=box(1,11,0,0,3,1),b=box(2,22,1,0,2,1),c=make([a,b],new Map([[11,history('A')],[22,history('B')]]),{maxDepth:3,maxBudgetDepth:3,maxOverflowDepth:3});
 const sync=c.materialize(day,addr);let yields=0;const asyncCell=await c.materializeAsync(day,addr,{sliceMs:.000001,yieldTask:async()=>{yields++;}});assert.deepEqual(asyncCell,sync);assert(yields>0);
 const ac=new AbortController();await assert.rejects(c.materializeAsync(day,addr,{signal:ac.signal,sliceMs:.000001,yieldTask:async()=>ac.abort()}),{name:'AbortError'});assert.deepEqual(c.materialize(day,addr),sync);
});
test('exact-day projected hierarchy compiler rejects reuse on another date',()=>{const c=make([box(1,11,0,0,1,1)],new Map([[11,history('A')]]),{}, {hierarchy:{projectedDay:day,scopes:[],relations:[]}});assert.equal(c.query(c.materialize(day,addr),[.5,.5]).face,11);assert.throws(()=>c.materialize(late,addr),/projected hierarchy date mismatch/);});

test('direct display source samples preserve exact incidence, rational boundaries and ownership',()=>{
 const owner=new Map([[11,history('A')],[22,history('B')]]),arcs=[arc(1,11,0,[[0,0],[1,0]]),arc(2,11,22,[[1,0],[1,1]]),arc(3,11,0,[[1,1],[0,1],[0,0]]),arc(4,22,0,[[1,0],[2,0],[2,1],[1,1]])];
 const c=make(arcs,owner),root=c.materialize(day,addr),sample=c.displaySampler(day);
 for(const p of [[.4,.5],[1,.5],[1.5,.5],[3,.5],[1-Number.EPSILON,.5],[1+Number.EPSILON,.5],[.5,0],[.5,1]])assert.deepEqual(sample(p),c.query(root,p));
 const q='1000000000000000001/1000000000000000000',overlap=make([box(1,11,0,0,q,1),box(2,22,1,0,2,1)],owner).displaySampler(day);
 assert.equal(overlap(['2000000000000000001/2000000000000000000','1/2']).kind,'hold');
 const hierarchy={scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]}],relations:[{objectRef:{id:'B'},parentId:'A',coverageMode:'explicit'}]};
 const child=make([box(1,11,0,0,3,1),box(2,22,1,0,2,1)],owner,{}, {hierarchy}).displaySampler(day);
 assert.deepEqual(child([1.5,.5]),{kind:'face',face:22,faces:[11,22]});
 assert.equal(sample([.5,3]).kind,'hold');
 assert.equal(make([arc(1,11,0,[[0,0],[1,0],[1,1]])],owner).displaySampler(day)([.5,.5]).kind,'hold');
});

test('certified rational ray bounding preserves exact near-boundary winding and hierarchy',()=>{
 const owner=new Map([[11,history('A')],[22,history('B')],[33,history('C')]]);
 const sparse=[arc(1,11,0,[[0,0],['1/3',0]]),arc(2,11,22,[['1/3',0],['2/3','3/2']]),arc(3,11,0,[['2/3','3/2'],[0,'3/2'],[0,0]]),arc(4,22,0,[['1/3',0],[2,0],[2,'3/2'],['2/3','3/2']]),arc(5,33,0,[[20,0],[21,0],[21,1],[20,1],[20,0]])];
 const scenarios=[{arcs:sparse},{arcs:[box(11,11,0,0,'1000000000000000001/1000000000000000000',1),box(12,22,1,0,2,1)]},{arcs:[box(21,11,0,0,3,1),box(22,22,1,0,2,1)],hierarchy:{scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]}],relations:[{objectRef:{id:'B'},parentId:'A',coverageMode:'explicit'}]}}];
 const points=[];
 for(let y=-3;y<=18;y++)for(let x=-3;x<=36;x++)points.push([x+'/12',y+'/12']);
 for(const y of ['0','1/1000000000000000000','1/2','999999999999999999/1000000000000000000','1','1000000000000000001/1000000000000000000','3/2'])for(const x of ['1/3','2/3','4/9','1','1000000000000000001/1000000000000000000','2000000000000000001/2000000000000000000','-179','179','20','21'])points.push([x,y]);
 const values=[];
 for(const {arcs,hierarchy} of scenarios){
  const sample=make(arcs,owner,{vectorFastUniform:true},{hierarchy}).displaySampler('1924-12-31');
  for(const p of points)values.push(sample(p));
 }
 assert.equal(values.length,2850);
 // Exact pre-optimization oracle, including sub-double overlaps and shared boundaries.
 assert.equal(sha256String(JSON.stringify(values)),'fc2b40357d3d70e77df85798dfac7f23f7a2439eb80e47f029c5a585216de470');
});


test('display arrangement computes exact affine cuts and only builds required hierarchy witnesses',()=>{
 const date='1924-12-31',owners=new Map([[11,history('A')],[22,history('B')]]);
 const slopes=[arc(1,11,0,[[0,0],['1/3','1/19']]),arc(2,11,22,[['1/3','1/19'],['2/3','3/2']]),arc(3,11,0,[['2/3','3/2'],[0,'3/2'],[0,0]]),arc(4,22,0,[['1/3','1/19'],[2,0],[2,'3/2'],['2/3','3/2']])];
 const sloped=make(slopes,owners,{vectorFastUniform:true}).materializeVectorDisplay(date,addr);
 assert.equal(sha256String(JSON.stringify(sloped)),'19d342209ab3fbf18ce009d5ba368aa38faa8e58f137921c867e32b4292d99c7');
 const nested=[box(1,11,0,0,3,1),arc(2,22,0,[[1,'1/13'],[2,'2/13'],[2,'11/13'],[1,'12/13'],[1,'1/13']])];
 const hierarchy={scopes:[{face:22,from:'1900-01-01',to:'9999-12-31',bbox:[1,0,2,1]}],relations:[{objectRef:{id:'B'},parentId:'A',coverageMode:'explicit'}]};
 const compiler=make(nested,owners,{vectorFastUniform:true},{hierarchy}),sample=compiler.displaySampler(date);
 const edges=nested.flatMap(v=>v.points.slice(1).map((p,i)=>({left:v.left,right:v.right,a:v.points[i].map(rat),b:p.map(rat)})));
 let ordinary=0,overlap=0;
 const pack=buildVectorArrangement(addr,{getCandidates:()=>edges,sample,scopeBounds:[hierarchy.scopes[0].bbox.map(rat)],resolve:(faces,p)=>{
  if(faces.length>1){overlap++;assert.ok(p);assert.deepEqual(sample(pointFmt(p)).faces,faces);}
  else{ordinary++;assert.equal(p,null,'single-face cuts must not compute a redundant rational midpoint');}
  return faces.at(-1)??0;
 }});
 assert.ok(ordinary>0&&overlap>0);
 assert.equal(sha256String(JSON.stringify(pack)),'92ae6163818ac076ed7642c6fbbd222b8c403a6349a541d55abb8221739aff77');
 assert.deepEqual(pack,compiler.materializeVectorDisplay(date,addr));
});

test('local vector epoch key separates ownership, active geometry and intersecting hierarchy scopes',()=>{
 const a=box(1,11,.25,.25,1,1);a.variants=[{from:'1941-10-01',to:'1941-10-01',points:[[.25,.25],[2,.25],[2,1],[.25,1],[.25,.25]]}];
 const owners=new Map([[11,[{from:'1900-01-01',to:'1941-08-31',ids:['A']},{from:'1941-09-01',to:'9999-12-31',ids:['B']}]]]);
 const compiler=make([a],owners,{vectorFastUniform:true}),before=compiler.vectorEpochFingerprint(day,addr),after=compiler.vectorEpochFingerprint(late,addr);
 assert.equal(before.structuralKey,after.structuralKey);assert.notEqual(before.semanticKey,after.semanticKey);
 assert.deepEqual(compiler.materializeVectorDisplay(day,addr),compiler.materializeVectorDisplay(late,addr));
 const variant=compiler.vectorEpochFingerprint('1941-10-01',addr);assert.notEqual(variant.structuralKey,before.structuralKey);
 const extra=make([a],owners,{vectorFastUniform:true},{hierarchy:{scopes:[{face:99,from:'1941-09-01',to:'9999-12-31',bbox:[1.5,-1,2.5,1]}],relations:[]}});
 assert.notEqual(extra.vectorEpochFingerprint(day,addr).structuralKey,extra.vectorEpochFingerprint(late,addr).structuralKey,'even an unrelated intersecting bbox contributes arrangement cuts');
 const outside=make([box(2,22,-2,-2,6,2)],new Map([[22,history('C','1941-09-01')]]),{vectorFastUniform:true});
 assert.notEqual(outside.vectorEpochFingerprint(day,addr).structuralKey,outside.vectorEpochFingerprint(late,addr).structuralKey,'an enclosing face changes the raw winding seed even without local interior edges');
});
