import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deflateSync} from 'node:zlib';
import {adjudicate} from '../../../tools/data/face-decisions.mjs';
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
