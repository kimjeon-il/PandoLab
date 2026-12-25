import {rat,point,fmt,num,cmp,add,sub,mul,div,mid,crossing,tileBounds} from './globe-analytic-rational.js';
import {verifyCanonicalCell} from './globe-analytic-compiler.js';

const f32=Math.fround;
const xAt=(e,y)=>add(e.a[0],mul(div(sub(e.b[0],e.a[0]),sub(e.b[1],e.a[1])),sub(y,e.a[1])));
function touch(w,face,delta){
 if(!face)return;
 const next=(w.get(face)??0)+delta;
 if(next)w.set(face,next);else w.delete(face);
}
function selectFace(w,payload){
 const faces=[...w].map(([id,count])=>{
  if(count!==1)throw Error('Invalid vector winding');
  return id;
 }).sort((a,b)=>a-b);
 if(faces.length<2||payload.physicalRole)return {kind:'face',face:faces[0]??0,faces};
 const ranks=new Map(faces.map(id=>[id,0]));
 for(let i=0;i<faces.length;i++)for(let j=i+1;j<faces.length;j++){
  const a=faces[i],b=faces[j],ab=payload.approvedPairs.some(([p,c])=>p===a&&c===b),ba=payload.approvedPairs.some(([p,c])=>p===b&&c===a);
  if(ab===ba)throw Error('Unadmitted vector hierarchy');
  const child=ab?b:a;ranks.set(child,ranks.get(child)+1);
 }
 const ordered=[...ranks].sort((a,b)=>a[1]-b[1]);
 if(ordered.some((r,i)=>r[1]!==i))throw Error('Invalid vector hierarchy');
 return {kind:'face',face:ordered.at(-1)[0],faces};
}
// Encode the exact certified arrangement as piecewise-linear vector edge
// functions. No pixel grid or precomputed image is part of this representation.
// Source data and exact boundary picking remain unchanged.
export function packVectorCell(root){
 const nodes=[],children=[],slabs=[],runs=[],samples=[],dictionary=new Map();
 let maxSlabs=0,maxRuns=0,maxDepth=0;
 function slot(sample){
  const key=JSON.stringify(sample);
  let index=dictionary.get(key);
  if(index===undefined){index=samples.length;dictionary.set(key,index);samples.push(sample);}
  return index;
 }
 function visit(cell,depth){
  if(!verifyCanonicalCell(cell))throw Error('Invalid certified vector cell');
  const index=nodes.length;nodes.push(null);maxDepth=Math.max(maxDepth,depth);
  const q=cell.payload;
  if(q.kind==='hold')throw Error(q.reason);
  if(q.kind==='uniform'){
   nodes[index]=[0,slot({kind:'face',face:q.face,faces:q.faces}),0,0];return index;
  }
  if(q.kind==='branch'){
   const start=children.length;children.push(0,0,0,0);
   for(let j=0;j<4;j++)children[start+j]=visit(cell.children[j],depth+1);
   nodes[index]=[1,start,0,0];return index;
  }
  if(q.kind!=='vector'&&q.kind!=='exact')throw Error('Unknown vector cell');
  const [x0,y0,x1,y1]=tileBounds(cell.address),w=sub(x1,x0),h=sub(y1,y0);
  const lx=x=>num(div(sub(x,x0),w)),ly=y=>num(div(sub(y,y0),h));
  const edges=q.segments.map(e=>({...e,a:point(e.a),b:point(e.b)}));
  const start=slabs.length;
  for(const anchor of q.anchors){
   const lo=rat(anchor.from),hi=rat(anchor.to),yy=mid(lo,hi),cuts=new Map();
   for(const e of edges){
    const event=crossing(e,yy);
    if(!event||cmp(event.x,x0)<=0||cmp(event.x,x1)>=0)continue;
    const key=fmt(event.x),group=cuts.get(key)??{x:event.x,edge:e,changes:new Map()};
    touch(group.changes,event.west,-1);touch(group.changes,event.east,1);cuts.set(key,group);
   }
   const rows=[...cuts.values()].sort((a,b)=>cmp(a.x,b.x));
   rows.push({x:x1,edge:null,changes:new Map()});
   const winding=new Map(anchor.faces.map(f=>[f,1])),runStart=runs.length;
   let previous=x0;
   for(const row of rows){
    if(cmp(row.x,previous)<=0)throw Error('Invalid vector interval');
    const left=row.edge?lx(xAt(row.edge,lo)):1,right=row.edge?lx(xAt(row.edge,hi)):1;
    runs.push([f32(left),f32(right),slot(selectFace(winding,q)),0]);
    for(const [face,delta] of row.changes)touch(winding,face,delta);
    previous=row.x;
   }
   const count=runs.length-runStart;maxRuns=Math.max(maxRuns,count);
   slabs.push([f32(ly(lo)),f32(ly(hi)),runStart,count]);
  }
  const count=slabs.length-start;maxSlabs=Math.max(maxSlabs,count);
  nodes[index]=[2,start,count,0];return index;
 }
 visit(root,0);
 return {nodes,children,slabs,runs,samples,maxSlabs,maxRuns,maxDepth};
}
// Float32 reference for the GPU. Exact source query retains its own picking
// semantics, including boundary points and certified source precision.
export function queryVectorPack(pack,x,y){
 x=f32(x);y=f32(y);let node=pack.nodes[0];
 for(let depth=0;depth<24&&node[0]===1;depth++){
  const dx=x>=.5?1:0,dy=y>=.5?1:0;
  x=f32(2*x-dx);y=f32(2*y-dy);
  node=pack.nodes[pack.children[node[1]+dx+2*dy]];
 }
 if(node[0]===0)return pack.samples[node[1]];
 if(node[0]!==2)throw Error('Invalid vector leaf');
 let lo=node[1],hi=lo+node[2];
 while(lo+1<hi){const m=(lo+hi)>>1;if(y>=pack.slabs[m][0])lo=m;else hi=m;}
 const slab=pack.slabs[lo],t=f32(f32(y-slab[0])/f32(slab[1]-slab[0]));
 lo=slab[2];hi=lo+slab[3];
 while(lo<hi){
  const m=(lo+hi)>>1,r=pack.runs[m],cut=f32(r[0]+f32(f32(r[1]-r[0])*t));
  if(x<cut)hi=m;else lo=m+1;
 }
 return pack.samples[pack.runs[Math.min(lo,slab[2]+slab[3]-1)][2]];
}
