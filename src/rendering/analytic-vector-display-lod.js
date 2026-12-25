// The source remains intact. A far-view vector program may omit collinear
// intermediate edge knots only when the full ordered ownership sequence is
// unchanged, every knot is within the specified angular display bound, and
// no root/leaf-edge contact is moved. The exact program is used at close zoom.
const ROOT=90*45;
function readRow(rows,i){return Array.from(rows.subarray(i*4,i*4+4));}
function sameSlots(a,b){return a.length===b.length&&a.every((r,i)=>r[2]===b[i][2]);}
function seam(v){return Math.abs(v)<1e-7||Math.abs(v-1)<1e-7;}
function compatible(a,b){
 if(!sameSlots(a.runs,b.runs)||Math.abs(a.hi-b.lo)>1e-7)return false;
 return a.runs.every((r,i)=>Math.abs(r[1]-b.runs[i][0])<1e-7&&(!seam(r[1])||i===a.runs.length-1));
}
export function canJoinVectorSlabs(slabs,start,end,tolerance){
 const a=slabs[start],b=slabs[end],dy=b.hi-a.lo;if(!(dy>0)||!sameSlots(a.runs,b.runs))return false;
 for(let i=start;i<=end;i++){
  const s=slabs[i];
  if(i>start&&!compatible(slabs[i-1],s))return false;
  for(let k=0;k<s.runs.length;k++){
   const r=s.runs[k],first=a.runs[k][0],last=b.runs[k][1];
   const line=y=>first+(last-first)*(y-a.lo)/dy;
   if(Math.abs(r[0]-line(s.lo))>tolerance||Math.abs(r[1]-line(s.hi))>tolerance)return false;
  }
 }
 return true;
}
export function generalizeVectorWorld(world,toleranceDegrees){
 if(!Number.isFinite(toleranceDegrees)||toleranceDegrees<=0)throw Error('Invalid vector LOD tolerance');
 const input=world.rows,output=new Array(ROOT).fill(null).map(()=>[-1,-1,-1,-1]);
 const add=row=>{const i=output.length;output.push(row);return i;};
 function visit(i,depth){
  const [kind,a,b]=readRow(input,i),at=add(null);
  if(kind===0){output[at]=[0,a,0,0];return at;}
  if(kind===1){const child=readRow(input,a),ci=add(null);output[ci]=child.map(v=>visit(v,depth+1));output[at]=[1,ci,0,0];return at;}
  if(kind!==2)throw Error('Unknown vector LOD node');
  const slabs=[];
  for(let j=0;j<b;j++){const [lo,hi,start,count]=readRow(input,a+j);slabs.push({lo,hi,runs:Array.from({length:count},(_,k)=>readRow(input,start+k))});}
  const groups=[],tolerance=toleranceDegrees/4*2**depth;
  for(let j=0;j<slabs.length;){
   let end=j;while(end+1<slabs.length&&canJoinVectorSlabs(slabs,j,end+1,tolerance))end++;
   const first=slabs[j],last=slabs[end];groups.push({lo:first.lo,hi:last.hi,runs:first.runs.map((r,k)=>[r[0],last.runs[k][1],r[2],0])});j=end+1;
  }
  const start=output.length;for(const _ of groups)add(null);
  for(let j=0;j<groups.length;j++){const s=groups[j],r=output.length;for(const row of s.runs)add(row);output[start+j]=[s.lo,s.hi,r,s.runs.length];}
  output[at]=[2,start,groups.length,0];return at;
 }
 for(let i=0;i<ROOT;i++){const row=readRow(input,i);for(let k=0;k<4;k++)if(row[k]>=0)output[i][k]=visit(row[k],0);}
 const rows=new Float32Array(output.length*4);for(let i=0;i<output.length;i++)rows.set(output[i],4*i);
 return {...world,rows};
}
