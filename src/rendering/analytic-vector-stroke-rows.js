// Render-only boundary extraction from the existing vector arrangement.
// Each record: root-relative [x0,y0,x1,y1,leftSlot,rightSlot,role,seam].
// A raw slot transition is retained even if its present-day owners coincide;
// the paint state decides visibility, so no era or camera can change geometry.
// This does not tessellate territory interiors or modify source rows.
import {decodeVectorAddress} from './analytic-paged-role-authority.js';
export function visitVectorStrokeChunks(world,visit){
 const {rows,pagedRows:paged,rootCols:cols,rootRows:height,rootCount}=world,shift=paged?Math.log2(paged.pageRows):0,mask=paged?paged.pageRows-1:0,scalar=paged?i=>{if(i<rootCount*4)return paged.roots[i];const r=i>>>2,page=paged.pages[r>>>shift];if(!page)throw Error('Missing active vector stroke page');return decodeVectorAddress(page[(r&mask)*4+(i&3)]);}:i=>rows[i],rowCount=paged?.usedRows??rows?.length/4;
 if((!(rows instanceof Float32Array)&&!paged)||!Number.isSafeInteger(rootCount)||rootCount!==cols*height||(!paged&&rows.length%4))throw Error('Invalid vector stroke source');
 const counts=[0,0,0,0];let segments=[];
 // Both faces point to the same edge block. Emit it once, with the
 // currently active left and right slots, directly from that block.
 if(rows&&rows.subarray(0,rootCount*4).some(p=>p>=rootCount&&rows[4*p]===3)){
  const seen=new Set(),groups=new Map();
  for(let i=0;i<rootCount*4;i++){
   const at=4*rows[i],role=i%4;
   if(rows[at]!==3)continue;
   for(let j=0;j<rows[at+2];j++){
    const f=4*(rows[at+1]+2*j+1);
    if(seen.has(rows[f+1]))continue;
    seen.add(rows[f+1]);
    for(let k=0;k<rows[f+2];k++){
     const a=4*(rows[f+1]+2*k),start=rows[a+2];
     if(seen.has(start))continue;
     seen.add(start);
     for(let q=0;q<rows[a+3];q++){
      const e=4*(start+q),ox=rows[a+6]+45,oy=rows[a+7]+22.5;
      const x=rows[e]+ox,y=rows[e+1]+oy,u=rows[e+2]+ox,v=rows[e+3]+oy;
      const id=Math.min(height-1,Math.floor(y))*cols+Math.min(cols-1,Math.floor(x));
      if(!groups.has(id))groups.set(id,[]);
      groups.get(id).push(x,y,u,v,rows[a+4],rows[a+5],role,0);counts[role]++;
     }
    }
   }
  }
  for(const [id,group]of groups)visit(id,Float64Array.from(group),0);
  return {counts};
 }
 function flush(root,phase=0){if(segments.length){visit(root,new Float64Array(segments),phase);segments=[];}}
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
   nextTop[x]=top;previousRight=right;if(x===0)firstLeft=left;flush(id);
  }
  // The physically coincident dateline is one line, never an empty margin.
  if(previousRight&&firstLeft){for(let role=0;role<4;role++)connect(previousRight[role],firstLeft[role],(lo,hi)=>[cols,lo,cols,hi],role);flush(y*cols+cols-1,1);}
  previousTop=nextTop;
 }
 return Object.freeze({counts:Object.freeze(counts)});
}

export function extractVectorStrokeRows(world){
 const chunks=[];let n=0;const {counts}=visitVectorStrokeChunks(world,(_root,rows)=>{chunks.push(rows);n+=rows.length;});
 const segments=new Float64Array(n);let pos=0;for(const rows of chunks){segments.set(rows,pos);pos+=rows.length;}
 return Object.freeze({segments,counts});
}

// Split long spherical chords for projection accuracy. Never join, move or
// discard a source vertex. A world has one immutable set of stroke cells.
export function buildVectorStrokeGpuCells(world,{cellRoots=8,dirty=null,maxBytes=256*1024*1024}={}){
 const maxSpanRoot=1/64,groups=new Map();let total=0;
 const rad=Math.PI/180,rootLongitude=360/world.rootCols,rootLatitude=180/world.rootRows;
 const xyz=(x,y)=>{const l=(x*rootLongitude-180)*rad,p=(y*rootLatitude-90)*rad,c=Math.cos(p);return [c*Math.cos(l),c*Math.sin(l),Math.sin(p)];};
  if(!Number.isInteger(cellRoots)||cellRoots<1||!Number.isFinite(maxBytes)||maxBytes<=0)throw Error('Invalid GPU stroke budget');
 const boundPad=Math.max(1e-6,(maxSpanRoot*Math.max(rootLongitude,rootLatitude)*rad)**2);
 const {counts}=visitVectorStrokeChunks(world,(root,source)=>{
   const x=root%world.rootCols,y=Math.floor(root/world.rootCols),base=Math.floor(x/cellRoots)+':'+Math.floor(y/cellRoots);
   if(dirty&&!dirty.has(base))return;
   const compact=[];
   for(let i=0;i<source.length;i+=8){
    const x=source[i],y=source[i+1],dx=source[i+2]-x,dy=source[i+3]-y;
    const parts=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))/maxSpanRoot));
    total+=parts*36;if(total>maxBytes)throw Error('GPU vector stroke budget exceeded');
    for(let j=0;j<parts;j++)compact.push(x+dx*j/parts,y+dy*j/parts,
     j+1===parts?source[i+2]:x+dx*(j+1)/parts,j+1===parts?source[i+3]:y+dy*(j+1)/parts,
     source[i+4],source[i+5],source[i+6],source[i+7]);
   }
   // Political/shoreline, named water and builtin lake visibility have independent lifetimes.
   // Store them as separate immutable instances within the same geographic
   // cell, with no duplicated source coordinates or extra source scan.
   const laneOf=role=>role>=2?role-1:0;
   const counts=[0,0,0];for(let j=0;j<compact.length;j+=8)counts[laneOf(compact[j+6])]++;
   const lanes=counts.map((n,lane)=>{
    if(!n)return null;
    const key=base+':'+lane;
    let g=groups.get(key);if(!g){g={chunks:[],size:0,hydroRole:lane?lane+1:0,bounds:[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity]};groups.set(key,g);}
    const packed=new Float32Array(n*9);g.chunks.push(packed);g.size+=packed.length;return {g,packed,at:0};
   });
   for(let j=0;j<compact.length;j+=8){
    const lane=lanes[laneOf(compact[j+6])],{g,packed,at:i}=lane;
    const a=xyz(compact[j],compact[j+1]),b=xyz(compact[j+2],compact[j+3]);
    for(let k=0;k<3;k++){packed[i+k]=a[k];packed[i+3+k]=b[k];g.bounds[k]=Math.min(g.bounds[k],a[k]-boundPad,b[k]-boundPad);g.bounds[k+3]=Math.max(g.bounds[k+3],a[k]+boundPad,b[k]+boundPad);}
    packed[i+6]=compact[j+4];packed[i+7]=compact[j+5];packed[i+8]=compact[j+6];lane.at+=9;
   }
 });
  const cells=[];for(const [key,g] of groups){const rows=new Float32Array(g.size);let at=0;for(const part of g.chunks){rows.set(part,at);at+=part.length;}cells.push({key,rows,bounds:g.bounds,hydro:g.hydroRole>0,hydroRole:g.hydroRole});}
 return {cells,counts,bytes:total,segments:total/36};
}
