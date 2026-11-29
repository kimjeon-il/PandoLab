// Check immutable packet conservation at the GPU boundary and actual
// canonical draw submissions independently of the planning counters.
const coverageError=(message,details)=>Object.assign(Error(message),{code:'PL-THREE-GEOMETRY-COVERAGE',details});
const primitiveCount=row=>Number.isSafeInteger(row.first)&&Number.isSafeInteger(row.end)&&row.end>=row.first?row.end-row.first:null;
const checkedRows=new WeakMap();
export function assertGlobePacketCoverage(row,packet){
  if(checkedRows.get(row)===packet)return;
  const stroke=row.kind==='stroke',sources=row.sources??[row];
  const counts=sources.map(primitiveCount);
  const actual=stroke?packet.count:packet.indices.length/3;
  if(counts.every(n=>n!==null)&&actual!==counts.reduce((a,b)=>a+b,0))
    throw coverageError('Decoded globe primitive count differs from catalog',{key:row.key,expected:counts.reduce((a,b)=>a+b,0),actual});
  if(stroke){
    let next=0;
    for(const part of packet.spatialParts){
      if(part.first!==next||part.end-part.first!==part.packet.count||part.index.count!==part.packet.count)
        throw coverageError('Incomplete stroke spatial partition',{key:row.key,first:part.first,end:part.end,next});
      next=part.end;
    }
    if(next!==actual)throw coverageError('Stroke partition omitted primitives',{key:row.key,expected:actual,actual:next});
  }else if(packet.spatial?.count!==actual)throw coverageError('Fill spatial index omitted primitives',{key:row.key,expected:actual,actual:packet.spatial?.count});
  checkedRows.set(row,packet);
}
const empty=()=>({draws:0,primitives:0});
export function createGlobeSubmissionAudit(){
  const registered=new WeakMap();
  let expected=new Map(),seen=new Set(),roles={},unexpected=0,wrongCount=0,collecting=false,last=null;
  function track(mesh,role,stroke=false){
    if(!role)return;
    registered.set(mesh,{role,stroke});
    mesh.onAfterRender=()=>{
      if(!collecting)return;
      const row=expected.get(mesh),record=roles[role]??=( {expected:empty(),actual:empty()} );
      if(seen.has(mesh)||!row)unexpected++;
      seen.add(mesh);
      const g=mesh.geometry,count=stroke?g.instanceCount:Math.max(0,Math.min(g.index.count-g.drawRange.start,g.drawRange.count))/3;
      if(row&&row.count!==count)wrongCount++;
      record.actual.draws++;record.actual.primitives+=count;
    };
  }
  function beginPlan(){expected.clear();}
  function expect(mesh,count){const meta=registered.get(mesh);if(meta)expected.set(mesh,{count,role:meta.role});}
  function beginSubmission(){
    seen.clear();roles={};unexpected=wrongCount=0;
    for(const row of expected.values()){const rec=roles[row.role]??={expected:empty(),actual:empty()};rec.expected.draws++;rec.expected.primitives+=row.count;}
    collecting=true;
  }
  function finishSubmission(){
    collecting=false;
    let missing=0;for(const mesh of expected.keys())if(!seen.has(mesh))missing++;
    last={missingDraws:missing,unexpectedDraws:unexpected,wrongPrimitiveCounts:wrongCount,roles,complete:!missing&&!unexpected&&!wrongCount};
    if(!last.complete)throw coverageError('Required globe draw submission incomplete',last);
    return last;
  }
  function cancelSubmission(){collecting=false;}
  return {track,beginPlan,expect,beginSubmission,finishSubmission,cancelSubmission,stats:()=>last};
}
