import test from 'node:test';
import assert from 'node:assert/strict';
import {auditAnalyticFacePair} from '../../../scripts/lib/globe-analytic-source-audit.mjs';
function pairScope(a,b){
  const arc=(id,face,points)=>({id,left:face,right:0,points:[...points,points[0]],variants:[]});
  return {sourceDigest:'test',arcs:[arc(1,10,a),arc(2,20,b)],ownerHistories:new Map([
    [10,[{from:'1900-01-01',to:'1900-12-31',ids:['A']}]],
    [20,[{from:'1900-01-01',to:'1900-12-31',ids:['B']}]]
  ])};
}
test('exact source overlap audit keeps microscopic rational residuals',()=>{
  const a=[[0,0],[2,0],[2,1],[0,1]],b=[[1,0],[3,0],[3,1],[1,1]],t=[[2,0],[3,0],[3,1],[2,1]];
  const r=[['199999999999999999999/100000000000000000000',0],[3,0],[3,1],['199999999999999999999/100000000000000000000',1]];
  assert.equal(auditAnalyticFacePair(pairScope(a,b),10,20,'1900-01-01').exactOverlapDegrees2,'1/1');
  assert.equal(auditAnalyticFacePair(pairScope(a,t),10,20,'1900-01-01').status,'clear');
  assert.equal(auditAnalyticFacePair(pairScope(a,r),10,20,'1900-01-01').exactOverlapDegrees2,'1/100000000000000000000');
  assert.equal(auditAnalyticFacePair(pairScope(a,b),10,20,'1900-01-01',{maxIntersectionChecks:1}).status,'hold');
});
test('exact overlap splits at crossings of the clipped bounding rectangle',()=>{
  const a=[[0,0],[3,0],[0,3]],b=[[1,1],[2,1],[2,2],[1,2]];
  assert.equal(auditAnalyticFacePair(pairScope(a,b),10,20,'1900-01-01').exactOverlapDegrees2,'1/2');
});
test('source audit date variant and open contour never false zero',()=>{
  const a=[[0,0],[2,0],[2,1],[0,1]],b=[[2,0],[3,0],[3,1],[2,1]],scope=pairScope(a,b);
  scope.arcs[1].variants=[{from:'1900-02-01',to:'1900-02-02',points:[[1,0],[3,0],[3,1],[1,1],[1,0]]}];
  assert.equal(auditAnalyticFacePair(scope,10,20,'1900-01-01').status,'clear');
  assert.equal(auditAnalyticFacePair(scope,10,20,'1900-02-01').exactOverlapDegrees2,'1/1');
  scope.arcs[0].points.pop();
  assert.equal(auditAnalyticFacePair(scope,10,20,'1900-01-01').status,'hold');
});
