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
const roleNames=['country','border','water','lake','river','detail'];
export function createGlobeSubmissionAudit(){
  const registered=new WeakMap(),roles=Object.fromEntries(roleNames.map(role=>[role,{expected:empty(),actual:empty()}]));
  let planEpoch=0,submissionEpoch=0,expectedDraws=0,seenExpected=0,unexpected=0,wrongCount=0,collecting=false,last=null;
  function track(mesh,role,stroke=false){
    if(!role)return;
    const record={role,stroke,plan:-1,submission:-1,count:0};registered.set(mesh,record);
    mesh.onAfterRender=()=>{
      if(!collecting)return;
      const eligible=record.plan===planEpoch,duplicate=record.submission===submissionEpoch;
      if(!eligible||duplicate)unexpected++;else seenExpected++;
      record.submission=submissionEpoch;
      const g=mesh.geometry,count=stroke?g.instanceCount:Math.max(0,Math.min(g.index.count-g.drawRange.start,g.drawRange.count))/3;
      if(eligible&&record.count!==count)wrongCount++;
      const actual=roles[role].actual;actual.draws++;actual.primitives+=count;
    };
  }
  function beginPlan(){planEpoch++;expectedDraws=0;for(const role of roleNames){roles[role].expected.draws=roles[role].expected.primitives=0;}}
  function expect(mesh,count){
    const record=registered.get(mesh);if(!record||record.plan===planEpoch)return;
    record.plan=planEpoch;record.count=count;expectedDraws++;
    const row=roles[record.role].expected;row.draws++;row.primitives+=count;
  }
  function beginSubmission(){
    submissionEpoch++;seenExpected=unexpected=wrongCount=0;
    for(const role of roleNames){roles[role].actual.draws=roles[role].actual.primitives=0;}
    collecting=true;
  }
  function finishSubmission(){
    collecting=false;const missing=expectedDraws-seenExpected;
    last={missingDraws:missing,unexpectedDraws:unexpected,wrongPrimitiveCounts:wrongCount,
      roles:Object.fromEntries(roleNames.map(role=>[role,{expected:{...roles[role].expected},actual:{...roles[role].actual}}])),
      complete:!missing&&!unexpected&&!wrongCount};
    if(!last.complete)throw coverageError('Required globe draw submission incomplete',last);
    return last;
  }
  function cancelSubmission(){collecting=false;}
  return {track,beginPlan,expect,beginSubmission,finishSubmission,cancelSubmission,stats:()=>last};
}
