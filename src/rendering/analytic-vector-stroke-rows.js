// Render-only boundary extraction from the existing vector arrangement.
// Each record: root-relative [x0,y0,x1,y1,leftSlot,rightSlot,role,seam].
// A raw slot transition is retained even if its present-day owners coincide;
// the paint state decides visibility, so no era or camera can change geometry.
// This does not tessellate territory interiors or modify source rows.
import {decodeVectorAddress} from './analytic-paged-role-authority.js';
export const STROKE_BATCH_EDGES=4096;
export function* vectorStrokeChunks(world){
 const {rows,pagedRows:paged,rootCols:cols,rootRows:height,rootCount}=world,shift=paged?Math.log2(paged.pageRows):0,mask=paged?paged.pageRows-1:0,scalar=paged?i=>{if(i<rootCount*4)return paged.roots[i];const r=i>>>2,page=paged.pages[r>>>shift];if(!page)throw Error('Missing active vector stroke page');return decodeVectorAddress(page[(r&mask)*4+(i&3)]);}:i=>rows[i],rowCount=paged?.usedRows??rows?.length/4;
 if((!(rows instanceof Float32Array)&&!paged)||!Number.isSafeInteger(rootCount)||rootCount!==cols*height||(!paged&&rows.length%4))throw Error('Invalid vector stroke source');
 const counts=[0,0,0,0];let segments=[];
 // Both faces point to the same edge block. Emit it once, with the
 // currently active left and right slots, directly from that block.
 if(rows&&rows.subarray(0,rootCount*4).some(p=>p>=rootCount&&rows[4*p]===3)){
  // Face and edge blocks use disjoint row addresses. One bit per row
  // replaces a heap entry for every edge in the world.
  const seen=new Uint8Array(Math.ceil(rowCount/8));
  // One fixed staging area per stream. Chain the source records by cell
  // so no growable JS coordinate arrays are allocated during a frame.
  const raw=new Float64Array(STROKE_BATCH_EDGES*8),order=new Int32Array(rootCount);
  const heads=new Int32Array(rootCount),tails=new Int32Array(rootCount),sizes=new Int32Array(rootCount);
  let pending=0,used=0;
  function firstVisit(address){
   if(!Number.isSafeInteger(address)||address<rootCount||address>=rowCount)throw Error('Invalid signed stroke address');
   const i=address>>>3,bit=1<<(address&7);
   if(seen[i]&bit)return false;
   seen[i]|=bit;return true;
  }
  function* flushGroups(){
   for(let i=0;i<used;i++){
    const id=order[i],data=new Float64Array(sizes[id]*8);
    let offset=heads[id];
    for(let j=0;j<data.length;j+=8){
     for(let k=0;k<7;k++)data[j+k]=raw[offset+k];
     offset=raw[offset+7];
    }
    sizes[id]=0;
    yield [id,data,0];
   }
   used=pending=0;
  }
  for(let i=0;i<rootCount*4;i++){
   const at=4*rows[i],role=i%4;
   if(rows[at]!==3)continue;
   for(let j=0;j<rows[at+2];j++){
    const f=4*(rows[at+1]+2*j+1);
    if(!firstVisit(rows[f+1]))continue;
    for(let k=0;k<rows[f+2];k++){
     const a=4*(rows[f+1]+2*k),start=rows[a+2];
     if(!firstVisit(start))continue;
     for(let q=0;q<rows[a+3];q++){
      const e=4*(start+q),ox=rows[a+6]+45,oy=rows[a+7]+22.5;
      const x=rows[e]+ox,y=rows[e+1]+oy,u=rows[e+2]+ox,v=rows[e+3]+oy;
      const id=Math.min(height-1,Math.floor(y))*cols+Math.min(cols-1,Math.floor(x));
      if(id<0||id>=rootCount||!Number.isInteger(id))throw Error('Invalid signed stroke root');
      const p=pending*8;
      if(sizes[id]++===0){heads[id]=p;order[used++]=id;}
      else raw[tails[id]+7]=p;
      tails[id]=p;
      raw[p]=x;raw[p+1]=y;raw[p+2]=u;raw[p+3]=v;
      raw[p+4]=rows[a+4];raw[p+5]=rows[a+5];raw[p+6]=role;
      counts[role]++;
      if(++pending===STROKE_BATCH_EDGES)yield* flushGroups();
     }
    }
   }
  }
  yield* flushGroups();
  return {counts};
 }
 function flush(root,phase=0){const chunk=[root,new Float64Array(segments),phase];segments=[];return chunk;}
 function emit(x0,y0,x1,y1,a,b,role,seam=0){
  if(a===b||(x0===x1&&y0===y1))return;
  segments.push(x0,y0,x1,y1,a,b,role,seam);counts[role]++;
 }
 function add(list,lo,hi,slot){
  if(!(hi>lo))return;
  const prior=list.at(-1);
  if(prior&&prior[2]===slot&&prior[1]===lo)prior[1]=hi;else list.push([lo,hi,slot]);
 }
 function connect(a,b,point,role){
  let i=0,j=0;
  while(i<a.length&&j<b.length){
   const A=a[i],B=b[j],lo=Math.max(A[0],B[0]),hi=Math.min(A[1],B[1]);
   if(hi>lo&&A[2]!==B[2])emit(...point(lo,hi),A[2],B[2],role,1);
   if(A[1]<=B[1])i++;
   if(B[1]<=A[1])j++;
  }
 }
 function merge(a,b){const list=[];for(const [lo,hi,slot] of a)add(list,lo,hi,slot);for(const [lo,hi,slot] of b)add(list,lo,hi,slot);return list;}
 function node(pointer,x,y,size,role,depth=0){
  if(depth>24||!Number.isInteger(pointer)||pointer>=rowCount)throw Error('Invalid vector stroke program');
  const i=pointer*4,kind=pointer<0?0:scalar(i),a=pointer<0?0:scalar(i+1),b=pointer<0?0:scalar(i+2);
  const X=v=>x+size*v,Y=v=>y+size*v;
  if(kind===0)return {left:[[y,y+size,a]],right:[[y,y+size,a]],bottom:[[x,x+size,a]],top:[[x,x+size,a]]};
  if(kind===1){
   const h=size*.5,z=Array.from({length:4},(_,q)=>node(scalar(4*a+q),x+q%2*h,y+Math.floor(q/2)*h,h,role,depth+1));
   connect(z[0].right,z[1].left,(lo,hi)=>[x+h,lo,x+h,hi],role);
   connect(z[2].right,z[3].left,(lo,hi)=>[x+h,lo,x+h,hi],role);
   connect(z[0].top,z[2].bottom,(lo,hi)=>[lo,y+h,hi,y+h],role);
   connect(z[1].top,z[3].bottom,(lo,hi)=>[lo,y+h,hi,y+h],role);
   return {left:merge(z[0].left,z[2].left),right:merge(z[1].right,z[3].right),bottom:merge(z[0].bottom,z[1].bottom),top:merge(z[2].top,z[3].top)};
  }
  if(kind!==2)throw Error('Unknown vector stroke node');
  const left=[],right=[];let bottom=null,top=null;
  for(let s=a;s<a+b;s++){
   const j=s*4,lo=scalar(j),hi=scalar(j+1),first=scalar(j+2),end=first+scalar(j+3);
   if(!(hi>lo))continue;
   const low=[],high=[];let p0=0,p1=0;
   for(let r=first;r<end;r++){
    const n=r*4,x0=scalar(n),x1=scalar(n+1),slot=scalar(n+2);
    add(low,X(p0),X(x0),slot);add(high,X(p1),X(x1),slot);
    if(r+1<end)emit(X(x0),Y(lo),X(x1),Y(hi),slot,scalar(n+6),role);
    p0=x0;p1=x1;
   }
   if(top)connect(top,low,(l,h)=>[l,Y(lo),h,Y(lo)],role);else bottom=low;
   top=high;add(left,Y(lo),Y(hi),scalar(first*4+2));add(right,Y(lo),Y(hi),scalar((end-1)*4+2));
  }
  if(!bottom||!top)throw Error('Empty vector stroke slab');
  return {left,right,bottom,top};
 }
 // Scan only adjacent rows. Holding every root's edge arrays at once
 // would be a substantial extra mobile heap allocation. The exact seam
 // incidence needs only the row immediately below and the previous root.
 let previousTop=Array(cols).fill(null);
 for(let y=0;y<height;y++){
  const nextTop=Array(cols).fill(null);let previousRight=null,firstLeft=null;
  for(let x=0;x<cols;x++){
   const id=y*cols+x,i=id*4;if(scalar(i)<0){previousRight=null;continue;}
   const top=[],right=[],left=[];
   for(let role=0;role<4;role++){
    const a=node(scalar(i+role),x,y,1,role);
    if(previousRight)connect(previousRight[role],a.left,(lo,hi)=>[x,lo,x,hi],role);
    if(previousTop[x])connect(previousTop[x][role],a.bottom,(lo,hi)=>[lo,y,hi,y],role);
    top.push(a.top);right.push(a.right);left.push(a.left);
   }
   nextTop[x]=top;previousRight=right;if(x===0)firstLeft=left;if(segments.length)yield flush(id);
  }
  // The physically coincident dateline is one line, never an empty margin.
  if(previousRight&&firstLeft){for(let role=0;role<4;role++)connect(previousRight[role],firstLeft[role],(lo,hi)=>[cols,lo,cols,hi],role);if(segments.length)yield flush(y*cols+cols-1,1);}
  previousTop=nextTop;
 }
 return Object.freeze({counts:Object.freeze(counts)});
}

export function visitVectorStrokeChunks(world,visit){
 const chunks=vectorStrokeChunks(world);
 for(;;){const step=chunks.next();if(step.done)return step.value;visit(...step.value);}
}

export function extractVectorStrokeRows(world){
 const chunks=[];let n=0;const {counts}=visitVectorStrokeChunks(world,(_root,rows)=>{chunks.push(rows);n+=rows.length;});
 const segments=new Float64Array(n);let pos=0;for(const rows of chunks){segments.set(rows,pos);pos+=rows.length;}
 return Object.freeze({segments,counts});
}

// Split long spherical chords for projection accuracy. Never join, move or
// discard a source vertex. A world has one immutable set of stroke cells.
export function createVectorStrokeBuilder(world,{cellRoots=8,dirty=null,maxBytes=256*1024*1024}={}){
 const maxSpanRoot=1/64,groups=new Map();let total=0;
 const rad=Math.PI/180,rootLongitude=360/world.rootCols,rootLatitude=180/world.rootRows;
 const xyz=(x,y)=>{const l=(x*rootLongitude-180)*rad,p=(y*rootLatitude-90)*rad,c=Math.cos(p);return [c*Math.cos(l),c*Math.sin(l),Math.sin(p)];};
  if(!Number.isInteger(cellRoots)||cellRoots<1||!Number.isFinite(maxBytes)||maxBytes<=0)throw Error('Invalid GPU stroke budget');
 const boundPad=Math.max(1e-6,(maxSpanRoot*Math.max(rootLongitude,rootLatitude)*rad)**2);
 function visit(root,source){
   const x=root%world.rootCols,y=Math.floor(root/world.rootCols),base=Math.floor(x/cellRoots)+':'+Math.floor(y/cellRoots);
   if(dirty&&!dirty.has(base))return;
   // Count the exact output lanes before expanding long segments. Avoid
   // materializing a second world of temporary double-precision points.
   const laneOf=role=>role>=2?role-1:0;
   const counts=[0,0,0];
   // Land/land is never coastline. Ownership and water visibility, however,
   // can change without a geometry rebuild and stay in the device rows.
   const drawable=i=>{
    const a=source[i+4],b=source[i+5];
    return a>=0&&b>=0&&a!==b&&(source[i+6]!==1||(a>0)!==(b>0));
   };
   const splits=i=>Math.max(1,Math.ceil(Math.max(Math.abs(source[i+2]-source[i]),Math.abs(source[i+3]-source[i+1]))/maxSpanRoot));
   for(let i=0;i<source.length;i+=8){
    if(!drawable(i))continue;
    const n=splits(i);
    total+=n*36;if(total>maxBytes)throw Error('GPU vector stroke budget exceeded');
    counts[laneOf(source[i+6])]+=n;
   }
   const lanes=counts.map((n,lane)=>{
    if(!n)return null;
    const key=base+':'+lane;
    let g=groups.get(key);if(!g){g={chunks:[],size:0,hydroRole:lane?lane+1:0,bounds:[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity]};groups.set(key,g);}
    const packed=new Float32Array(n*9);g.chunks.push(packed);g.size+=packed.length;return {g,packed,at:0};
   });
   for(let j=0;j<source.length;j+=8){
    if(!drawable(j))continue;
    const lane=lanes[laneOf(source[j+6])],{g,packed}=lane;
    const x=source[j],y=source[j+1],dx=source[j+2]-x,dy=source[j+3]-y,n=splits(j);
    let a=xyz(x,y);
    for(let p=1;p<=n;p++){
     const i=lane.at,b=p===n?xyz(source[j+2],source[j+3]):xyz(x+dx*p/n,y+dy*p/n);
     for(let k=0;k<3;k++){
      packed[i+k]=a[k];packed[i+3+k]=b[k];
      g.bounds[k]=Math.min(g.bounds[k],a[k]-boundPad,b[k]-boundPad);
      g.bounds[k+3]=Math.max(g.bounds[k+3],a[k]+boundPad,b[k]+boundPad);
     }
     packed[i+6]=source[j+4];packed[i+7]=source[j+5];packed[i+8]=source[j+6];
     lane.at+=9;a=b;
    }
   }
 }
 function finish({counts}){
  const cells=[];
  for(const [key,g] of groups){
   const rows=g.chunks.length===1?g.chunks[0]:new Float32Array(g.size);
   if(g.chunks.length>1){let at=0;for(const part of g.chunks){rows.set(part,at);at+=part.length;}}
   g.chunks.length=0;
   cells.push({key,rows,bounds:g.bounds,hydro:g.hydroRole>0,hydroRole:g.hydroRole});
  }
  return {cells,counts,bytes:total,segments:total/36};
 }
 return {visit,finish};
}
export function buildVectorStrokeGpuCells(world,options){
 const builder=createVectorStrokeBuilder(world,options);
 return builder.finish(visitVectorStrokeChunks(world,builder.visit));
}
