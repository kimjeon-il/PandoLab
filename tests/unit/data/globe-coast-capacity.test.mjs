import assert from 'node:assert/strict';
import test from 'node:test';
import {sharedCalculationCore} from '../../../src/document/temporal.js';
import {coastCellSegments} from '../../../scripts/lib/globe-coast.mjs';

const rect=(w,s,e,n)=>[[[w,s],[e,s],[e,n],[w,n],[w,s]]];
const union=polygons=>sharedCalculationCore.polygonOperation('union',polygons,false);
function limitedFirstSweep() {
  let calls=0;
  return {
    count:()=>calls,
    combine(pieces) {
      if(++calls===1)throw Object.assign(new Error('Polygon sweep segment limit exceeded'),{code:'PL-GEOMETRY-CALCULATION'});
      return union(pieces);
    },
  };
}

test('a dense coast keeps its exterior and every original turn without drawing split edges',()=>{
  const input=[
    [[[51,31],[52,31],[54,31],[54,33],[53,33],[52,33],[51,33],[51,31]]],
    rect(53,32,57,34),rect(58,32,59,33),
  ];
  const original=structuredClone(input);
  // This test injects a single work-budget exception to exercise the exact
  // fallback without borrowing an expensive production geometry fixture.
  const sweep=limitedFirstSweep();
  const expected=coastCellSegments(input);
  const result=coastCellSegments(input,sweep.combine);
  assert.equal(sweep.count(),3);
  assert.deepEqual(input,original);
  const canonical=rows=>Object.fromEntries(
    Object.entries(Object.groupBy(rows,([a,b])=>a[0]===b[0]?'x'+a[0]:'y'+a[1])).sort()
      .map(([line,segs])=>{
        const axis=line[0]==='x'?1:0;
        const pieces=segs.map(([a,b])=>[Math.min(a[axis],b[axis]),Math.max(a[axis],b[axis])]).sort((a,b)=>a[0]-b[0]);
        const coverage=[];
        for(const [s,e] of pieces){
          const prior=coverage.at(-1);
          if(prior?.[1]===s)prior[1]=e;
          else{
            assert(!prior||prior[1]<s,'duplicate or overlapping stroke on '+line);
            coverage.push([s,e]);
          }
        }
        return [line,coverage];
      }));
  assert.deepEqual(canonical(result),canonical(expected));
  for(const point of [[52,31],[52,33],[54,31],[54,32],[53,33],[58,33],[59,33]])
    assert(result.some(pair=>pair.some(p=>p[0]===point[0]&&p[1]===point[1])),'missing original coast point '+point);
});

test('a completely land-filled base cell never emits a dividing stroke',()=>{
  const input=[rect(50.3141595,30.3141595,56,40.3141595),rect(54,30.3141595,60.3141595,40.3141595)];
  const sweep=limitedFirstSweep();
  assert.deepEqual(coastCellSegments(input,sweep.combine),[]);
  assert.equal(sweep.count(),3);
});

test('coast subdivision does not suppress unrelated calculation errors',()=>{
  const error=Object.assign(new Error('invalid rings'),{code:'PL-GEOMETRY-CALCULATION'});
  assert.throws(()=>coastCellSegments([rect(51,31,54,34)],()=>{throw error}),e=>e===error);
});
