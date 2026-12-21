import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {adjudicate} from '../../../tools/data/face-decisions.mjs';
import {sharedBorderDecisions,researchHolds} from '../../../tools/data/shared-border-decisions.mjs';
import {workbenchDecisions} from '../../../tools/data/workbench-decisions.mjs';
import {caspianCorrection,correctCaspian} from '../../../tools/data/lsib-caspian.mjs';
import {createHistoryShapeInspection} from '../../../src/document/history-shape-inspection.js';

test('LSIB substitution matches both preimages in opposite directions and rejects a changed path',()=>{
  for(const id of ['KAZ','TKM']){
    const original=caspianCorrection.before[id];
    const shape={type:'Polygon',coordinates:[[[53,41],...original,[53,41]]]};
    const digest=caspianCorrection.digests[id][1];
    const updated=correctCaspian(shape,id,digest,true);
    const path=updated.coordinates[0].slice(1,-1);
    assert.deepEqual(id==='KAZ'?path.reverse():path,caspianCorrection.path);
    assert.throws(()=>correctCaspian(updated,id,digest,true));
    assert.throws(()=>correctCaspian(shape,id,'stale',true));
    assert.equal(shape.coordinates[0].length,original.length+2);
  }
});

const from='1916-11-05',to='1918-10-30';

test('dated workbench decisions retain contradictory intervals and reject stale, duplicate or unrelated claims',()=>{
  const data=borderFixture();
  const checks=['1916-11-04',from,'1918-10-31'].map(day=>({day,
    hashes:{A:'a'.repeat(64),B:'b'.repeat(64)},shares:{A:1,B:0}}));
  checks[1].shares.A=0;
  const item={face:1,from,to,checks,owner:'A',basis:'Temporal comparison'};
  const apply=(items,revision='pin')=>workbenchDecisions(data,'pin',{items,revision});
  assert.equal(apply([item])[0].reason,'period-continuity');
  checks[2].shares.B=1;
  assert.equal(apply([item])[0].reason,'period-inference');
  assert.throws(()=>apply([item],'old'));
  assert.throws(()=>apply([item,item]));
  assert.throws(()=>apply([{...item,owner:'C'}]));
  assert.throws(()=>apply([{...item,checks:checks.slice(0,2)}]));
});

function borderFixture(reason='unresolved'){
  const row={from,to,face:1,ids:[],claims:['A','B'],reason};
  const paths=new Map([[1,[[0,0],[2,0]]],[2,[[2,0],[1,0.01],[0,0]]],[3,[[2,0],[1,0],[0,0]]]]);
  return {decisions:{batches:[{decisions:[row,...[...researchHolds].map(face=>({...row,face}))]}]},
    owners:new Map([[1,[row]],[2,[{from,to,ids:['B']}]],[3,[{from,to,ids:['A']}]]]),
    sides:new Map([[1,[1,2]]]),arcs:new Map([[1,{left:1,right:2}],[2,{left:1,right:3}],[3,{left:4,right:5}]]),
    resolveFaceOwners:()=>new Map([[4,['B']],[5,['A']]]),
    paths,arcPath:id=>paths.get(id).map(xy=>({xy}))};
}

test('modern border accepts reversed subdivisions, protects research holds and rejects partial matches',()=>{
  const data=borderFixture(),changes=sharedBorderDecisions(data,'base');
  assert.deepEqual(changes.map(r=>r.ids),[['A']]);
  assert.deepEqual(changes[0].source.retained,[1]);
  assert.deepEqual(data.owners.get(1)[0].ids,[]);
  for(const path of [[[2,0],[1,0]],[[2,0.001],[0,0.001]],[[0,0],[2,0]]]){
    data.paths.set(3,path);
    assert.deepEqual(sharedBorderDecisions(data,'base'),[]);
  }
});

test('precision ties inherit the complete neighbouring ownership chain',()=>{
  const data=borderFixture('precision-tie');
  data.paths.set(2,[[2,0],[1,1e-14],[0,0]]);
  data.resolveFaceOwners=()=>new Map();
  data.owners.get(2)[0].ids=['parent','B'];
  data.owners.get(1)[0].claims.push('parent');
  const [change]=sharedBorderDecisions(data,'base');
  assert.deepEqual(change.ids,['parent','B']);
  assert.equal(change.reason,'shared-precision');
});
const blob=p=>deflateSync(JSON.stringify(p)).toString('base64');
const index={readIndex:{identities:[{id:'admin',properties:{metadata:{occupationHistory:[
  {phase:'wartime',territorialOwnerId:'POL',validFrom:from,validTo:to},
]}}}]}};
const report={displayCoverage:{validFrom:from,validTo:to},entities:[{id:'admin'}]};
test('only a documented military administration supersedes the overlapping legal claim',()=>{
  const part={conflicts:[[1,from,to,['POL','admin']]],owner:[],arc:[]};
  assert.deepEqual(adjudicate(part,index,report)[0].ids,['admin']);
  assert.throws(()=>adjudicate({...part,conflicts:[[1,from,'9999-12-31',['POL','admin']]]},index,report));
});
test('precision recovery retains the sampled line and leaves a genuine conflict unassigned',()=>{
  function run(height){
    const part={owner:[[2,from,to,'["A"]'],[3,from,to,'["B"]']],conflicts:[[1,from,to,['A','B']]],
      arc:[[1,1,2,blob([[0,0],[1,0]])],[2,1,3,blob([[1,0],[0.5,height],[0,0]])]]};
    return adjudicate(part,index,report)[0];
  }
  assert.deepEqual(run(1e-14).ids,['A']);
  assert.deepEqual(run(0.1).ids,[]);
});
test('the historical inspection model exposes both claimants without inventing a controller',()=>{
  const row={objectRef:{domain:'territorial',id:'A'},validFrom:from,validTo:to};
  const model=createHistoryShapeInspection({geometryAssets:[{id:'g',version:1}],readIndex:{
    identities:[{id:'A',properties:{name:'one',metadata:{territorialReviews:[{from,to,claims:['A','B'],ids:[],reason:'unresolved'}]}}},
      {id:'B',properties:{name:'two'}}],records:{lifetimes:[row],geometryBindings:[{...row,geometryRef:{id:'g',version:1}}],parentRelations:[],propertyBindings:[]},
  }});
  const [r]=model.periods('A')[0].reviews;
  assert.deepEqual(r.parties,['one','two']);
  assert.equal(r.controller,null);
});
