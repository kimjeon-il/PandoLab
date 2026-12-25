import {rational,rat,fmt,num,cmp,min,max,add,sub,mul,div,mid,pointFmt,tileBounds,clip,same,intersection} from './globe-analytic-rational.js';

const f32=Math.fround;
const zero=rat(0);
// Retain exact rational endpoints and the same slab arithmetic. Cache
// bounds, direction and slope on already clipped edges so nested cells
// and repeated crossing calculations never rederive the same fractions.
function boundsOf(e){
 const {a,b}=e;
 return [min(a[0],b[0]),min(a[1],b[1]),max(a[0],b[0]),max(a[1],b[1])];
}
function enriched(e,a,b){
 const bounds=boundsOf({a,b}),dx=sub(b[0],a[0]),dy=sub(b[1],a[1]),dySign=cmp(dy,zero);
 // The affine x(y) is fixed for each clipped edge. Keep exact coefficients
 // with one common denominator, normalizing only the evaluated crossing.
 const slope=dySign?div(dx,dy):null,intercept=slope?sub(a[0],mul(slope,a[1])):null;
 const affine=slope?[slope[0]*intercept[1],intercept[0]*slope[1],slope[1]*intercept[1]]:null;
 return {...e,a,b,displayBounds:bounds,dx,dy,dySign,slope,affine};
}
const xAt=(e,y)=>rational(e.affine[0]*y[0]+e.affine[1]*y[1],e.affine[2]*y[1]);
function crossingCached(e,y){if(!e.dySign||cmp(y,e.displayBounds[1])<0||cmp(y,e.displayBounds[3])>=0)return null;return{x:xAt(e,y),west:e.dySign>0?e.left:e.right,east:e.dySign>0?e.right:e.left};}
function touch(w,face,n){if(face){const v=(w.get(face)??0)+n;if(v)w.set(face,v);else w.delete(face);}}
function disjoint(a,b){
 return cmp(a.displayBounds[2],b.displayBounds[0])<0||cmp(b.displayBounds[2],a.displayBounds[0])<0||
  cmp(a.displayBounds[3],b.displayBounds[1])<0||cmp(b.displayBounds[3],a.displayBounds[1])<0;
}
function insideDouble(value,lo,hi){const n=num(value),q=rat(n);return cmp(q,lo)>0&&cmp(q,hi)<0?n:fmt(value);}
// Display-only vector arrangement from a certified, dated source. Read a
// source winding at the interior of the first interval of each exact slab,
// then process local edge incidence in order. No repeated global rational
// scanline sweeps, no pixel grid, no changed boundary coordinates.
export function buildVectorArrangement(address,{getCandidates,sample,resolve,physicalRole,scopeBounds=[],maxEdges=48,maxDepth=6,maxOverflowDepth=10,maxCells=100000,maxExactEdges=512}){
 const nodes=[],children=[],slabs=[],runs=[],samples=[],dict=new Map();
 let maxDepthSeen=0,maxSlabs=0,maxRuns=0;
 function slot(s){
  const row={kind:'face',face:s.face,faces:s.faces},key=JSON.stringify(row);
  let id=dict.get(key);if(id===undefined){id=samples.length;dict.set(key,id);samples.push(row);}return id;
 }
 function query(x,y,x0,x1,y0,y1){
  const narrow=num(sub(x1,x0))<1e-9||num(sub(y1,y0))<1e-9;
  const result=sample(narrow?pointFmt([x,y]):[insideDouble(x,x0,x1),insideDouble(y,y0,y1)]);
  if(result.kind!=='face')throw Error('Vector winding anchor not admitted: '+(result.reason??result.kind));
  return result;
 }
 function visit(at,parent=null,depth=0,parentScopes=scopeBounds){
  if(nodes.length>=maxCells)throw Error('Vector cell budget exceeded');
  const index=nodes.length;nodes.push(null);maxDepthSeen=Math.max(maxDepthSeen,depth);
  const bounds=tileBounds(at),[x0,y0,x1,y1]=bounds,edges=[];
  for(const e of parent??getCandidates(bounds)){
   const eb=e.displayBounds??boundsOf(e);
   if(cmp(eb[2],x0)<0||cmp(eb[0],x1)>0||cmp(eb[3],y0)<0||cmp(eb[1],y1)>0)continue;
   if(cmp(eb[0],x0)>=0&&cmp(eb[2],x1)<=0&&cmp(eb[1],y0)>=0&&cmp(eb[3],y1)<=0){
    if(!same(e.a,e.b))edges.push(e.displayBounds?e:enriched(e,e.a,e.b));
   }else{
    const pair=clip(e.a,e.b,bounds);
    if(pair&&!same(...pair))edges.push(enriched(e,pair[0],pair[1]));
   }
  }
  const relevant=parentScopes.filter(b=>cmp(b[0],x1)<0&&cmp(b[2],x0)>0&&cmp(b[1],y1)<0&&cmp(b[3],y0)>0);
  if((edges.length>maxEdges&&at.depth<maxDepth)||(edges.length>maxExactEdges&&at.depth<maxOverflowDepth)){
   const start=children.length;children.push(0,0,0,0);
   for(let j=0;j<4;j++)children[start+j]=visit({depth:at.depth+1,x:2*at.x+j%2,y:2*at.y+Math.floor(j/2)},edges,depth+1,relevant);
   nodes[index]=[1,start,0,0];return index;
  }
  if(edges.length>maxExactEdges)throw Error('Vector edge budget exceeded');
  if(!edges.length){
   const s=query(mid(x0,x1),mid(y0,y1),x0,x1,y0,y1);
   if(s.faces.length<=1||physicalRole){nodes[index]=[0,slot(s),0,0];return index;}
  }
  const ymap=new Map([[fmt(y0),y0],[fmt(y1),y1]]);
  const addY=y=>{if(cmp(y,y0)>0&&cmp(y,y1)<0)ymap.set(fmt(y),y);};
  for(const e of edges){addY(e.a[1]);addY(e.b[1]);}
  for(let i=0;i<edges.length;i++)for(let j=i+1;j<edges.length;j++){
   const a=edges[i],b=edges[j];if(disjoint(a,b))continue;
   // Horizontal edges, touching Y extents, and shared endpoints can only
   // contribute an intersection Y already present in the endpoint levels.
   if(!a.dySign||!b.dySign||cmp(a.displayBounds[3],b.displayBounds[1])===0||cmp(b.displayBounds[3],a.displayBounds[1])===0||
      same(a.a,b.a)||same(a.a,b.b)||same(a.b,b.a)||same(a.b,b.b))continue;
   const p=intersection(a.a,a.b,b.a,b.b);if(p)addY(p[1]);
  }
  // Scope boundaries only matter to explicit parent/child authorization;
  // splitting them preserves the same source geometry and fail-closed rule.
  for(const b of relevant){
   addY(b[1]);addY(b[3]);
   for(const x of [b[0],b[2]])if(cmp(x,x0)>0&&cmp(x,x1)<0){
    for(const e of edges){
     if(cmp(x,e.displayBounds[0])<=0||cmp(x,e.displayBounds[2])>=0)continue;
     const yy=add(e.a[1],mul(div(e.dy,e.dx),sub(x,e.a[0])));
     if(cmp(yy,b[1])>=0&&cmp(yy,b[3])<=0)addY(yy);
    }
   }
  }
  const levels=[...ymap.values()].sort(cmp),w=sub(x1,x0),h=sub(y1,y0),lx=x=>num(div(sub(x,x0),w)),ly=y=>num(div(sub(y,y0),h)),slabStart=slabs.length;

  for(let i=1;i<levels.length;i++){
   const lo=levels[i-1],hi=levels[i],yy=mid(lo,hi),cuts=new Map();
   for(const e of edges){
    const c=crossingCached(e,yy);if(!c||cmp(c.x,x0)<=0||cmp(c.x,x1)>=0)continue;
    const key=fmt(c.x),group=cuts.get(key)??{x:c.x,edge:e,changes:new Map()};
    touch(group.changes,c.west,-1);touch(group.changes,c.east,1);cuts.set(key,group);
   }
   // Include the authority's vertical extent in the display arrangement.
   // Its crossings with source segments already split the exact Y slabs.
   for(const b of relevant)if(cmp(yy,b[1])>=0&&cmp(yy,b[3])<=0)for(const x of [b[0],b[2]]){
    if(cmp(x,x0)<=0||cmp(x,x1)>=0)continue;
    const key=fmt(x);if(!cuts.has(key))cuts.set(key,{x,edge:null,changes:new Map()});
   }
   const rows=[...cuts.values()].sort((a,b)=>cmp(a.x,b.x));
   rows.push({x:x1,edge:null,changes:new Map()});
   const first=query(mid(x0,rows[0].x),yy,x0,rows[0].x,lo,hi);
   const winding=new Map(first.faces.map(f=>[f,1])),runStart=runs.length;
   let prior=x0;
   for(const r of rows){
    const faces=[...winding].map(([face,count])=>{if(count!==1)throw Error('Unadmitted vector winding '+JSON.stringify({address:at,point:pointFmt([mid(prior,r.x),yy]),face,count}));return face;}).sort((a,b)=>a-b);
    // Only a multi-face territorial hierarchy consults a witness point.
    const point=faces.length>1&&!physicalRole?[mid(prior,r.x),yy]:null;
    const face=resolve(faces,point);
    if(face==null)throw Error('Unadmitted vector hierarchy');
    const id=slot({face,faces});

    const row=[f32(r.edge?lx(xAt(r.edge,lo)):lx(r.x)),f32(r.edge?lx(xAt(r.edge,hi)):lx(r.x)),id,0];
    if(runs.length>runStart&&runs.at(-1)[2]===id)runs[runs.length-1]=row;else runs.push(row);
    for(const [face,n] of r.changes)touch(winding,face,n);
    prior=r.x;
   }
   const count=runs.length-runStart;maxRuns=Math.max(maxRuns,count);
   slabs.push([f32(ly(lo)),f32(ly(hi)),runStart,count]);
  }
  const count=slabs.length-slabStart;maxSlabs=Math.max(maxSlabs,count);
  nodes[index]=[2,slabStart,count,0];return index;
 }
 visit(address);
 return {nodes,children,slabs,runs,samples,maxSlabs,maxRuns,maxDepth:maxDepthSeen};
}
