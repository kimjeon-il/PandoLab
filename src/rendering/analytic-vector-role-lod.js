import {canJoinVectorSlabs} from './analytic-vector-display-lod.js';
// Use exactly the existing far-view slab rule on an immutable local role.
// No source edge is moved at a root/leaf boundary, no new coordinate
// tolerance is introduced, and all original raw face IDs remain available.
export const HISTORIC_ROLE_COARSE_TOLERANCE=.025;
export function generalizeVectorRoleProgram(program,toleranceDegrees=HISTORIC_ROLE_COARSE_TOLERANCE){
 if(!Number.isFinite(toleranceDegrees)||toleranceDegrees<=0)throw Error('Invalid vector role LOD tolerance');
 const {metadata,values}=program,[nn,nc,ns]=metadata.lengths,row=(start,i)=>Array.from(values.subarray(start+i*4,start+i*4+4)),s0=nn*4+nc,r0=s0+ns*4;
 const pack={nodes:[],children:[],slabs:[],runs:[],samples:metadata.samples,maxDepth:0,maxSlabs:0,maxRuns:0};
 function visit(i,depth){
  const [kind,x,n]=row(0,i),at=pack.nodes.length;pack.nodes.push(null);pack.maxDepth=Math.max(pack.maxDepth,depth);
  if(kind===0)pack.nodes[at]=[0,x,0,0];
  else if(kind===1){
   const start=pack.children.length;pack.children.push(0,0,0,0);
   for(let k=0;k<4;k++)pack.children[start+k]=visit(values[nn*4+x+k],depth+1);
   pack.nodes[at]=[1,start,0,0];
  }else{
   if(kind!==2)throw Error('Unknown role LOD node');const slabs=[];
   for(let j=0;j<n;j++){const [lo,hi,start,count]=row(s0,x+j);slabs.push({lo,hi,runs:Array.from({length:count},(_,k)=>row(r0,start+k))});}
   const groups=[],tolerance=toleranceDegrees/4*2**depth;
   for(let j=0;j<slabs.length;){let end=j;while(end+1<slabs.length&&canJoinVectorSlabs(slabs,j,end+1,tolerance))end++;
    const first=slabs[j],last=slabs[end];groups.push({lo:first.lo,hi:last.hi,runs:first.runs.map((r,k)=>[r[0],last.runs[k][1],r[2],0])});j=end+1;}
   const start=pack.slabs.length;for(const _ of groups)pack.slabs.push(null);
   for(let j=0;j<groups.length;j++){const s=groups[j],r=pack.runs.length;pack.runs.push(...s.runs);pack.slabs[start+j]=[s.lo,s.hi,r,s.runs.length];pack.maxRuns=Math.max(pack.maxRuns,s.runs.length);}
   pack.maxSlabs=Math.max(pack.maxSlabs,groups.length);pack.nodes[at]=[2,start,groups.length,0];
  }return at;
 }
 visit(0,0);return pack;
}
