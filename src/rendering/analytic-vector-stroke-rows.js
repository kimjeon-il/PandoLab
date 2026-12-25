// Render-only boundary extraction from the existing vector arrangement.
// Each record: root-relative [x0,y0,x1,y1,leftSlot,rightSlot,role,seam].
// A raw slot transition is retained even if its present-day owners coincide;
// the paint state decides visibility, so no era or camera can change geometry.
// This does not tessellate territory interiors or modify source rows.
export function visitVectorStrokeChunks(world,visit){
 const {rows,pagedRows:paged,rootCols:cols,rootRows:height,rootCount}=world,shift=paged?Math.log2(paged.pageRows):0,mask=paged?paged.pageRows-1:0,scalar=paged?i=>{if(i<rootCount*4)return paged.roots[i];const r=i>>>2,page=paged.pages[r>>>shift];if(!page)throw Error('Missing active vector stroke page');return page[(r&mask)*4+(i&3)];}:i=>rows[i],rowCount=paged?.usedRows??rows?.length/4;
 if((!(rows instanceof Float32Array)&&!paged)||!Number.isSafeInteger(rootCount)||rootCount!==cols*height||(!paged&&rows.length%4))throw Error('Invalid vector stroke source');
 const counts=[0,0,0,0];let segments=[];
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

// Low-zoom display only: join exact endpoints and simplify within a
// documented root-coordinate bound. Raw slots and branch junctions remain
// intact. Splitting long projected chords does not change the source line.
export function compactVectorStrokeChunk(rows,{toleranceRoot=0,maxSpanRoot=.25}={}){
 if(!(rows instanceof Float64Array)||rows.length%8||!Number.isFinite(toleranceRoot)||toleranceRoot<0||!Number.isFinite(maxSpanRoot)||maxSpanRoot<=0)throw Error('Invalid vector stroke compression settings');
 const groups=new Map(),out=[];
 for(let i=0;i<rows.length;i+=8){
  const [x,y,u,v,a,b,role,seam]=rows.subarray(i,i+8),key=role+':'+Math.min(a,b)+':'+Math.max(a,b);
  let g=groups.get(key);if(!g){g={a,b,role,points:new Map(),edges:[]};groups.set(key,g);}
  function point(x,y){const k=x+':'+y;let p=g.points.get(k);if(!p){p={x,y,edges:[]};g.points.set(k,p);}return p;}
  const p=point(x,y),q=point(u,v),id=g.edges.length;if(p===q)continue;
  g.edges.push({p,q,seam,used:false});p.edges.push(id);q.edges.push(id);
 }
 const sq=toleranceRoot*toleranceRoot;
 function appendPath(points,g,seam){
  if(points.length<2)return;
  const keep=new Uint8Array(points.length);keep[0]=keep[points.length-1]=1;
  const stack=[[0,points.length-1]];
  while(stack.length){
   const [lo,hi]=stack.pop(),a=points[lo],b=points[hi],dx=b.x-a.x,dy=b.y-a.y,len=dx*dx+dy*dy;
   let largest=sq,at=-1;
   for(let i=lo+1;i<hi;i++){const p=points[i],t=len?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/len)):0;
    const d=(p.x-a.x-t*dx)**2+(p.y-a.y-t*dy)**2;if(d>largest){largest=d;at=i;}}
   if(at>=0){keep[at]=1;stack.push([lo,at],[at,hi]);}
  }
  if(points[0]===points.at(-1)&&keep.reduce((n,v)=>n+v,0)<4)keep.fill(1);
  let prior=points[0];
  for(let i=1;i<keep.length;i++){
   if(!keep[i])continue;const p=points[i],dx=p.x-prior.x,dy=p.y-prior.y;
   const n=Math.max(1,Math.ceil(Math.hypot(dx,dy)/maxSpanRoot-1e-12));
   if(dx||dy)for(let j=0;j<n;j++)out.push(prior.x+dx*j/n,prior.y+dy*j/n,prior.x+dx*(j+1)/n,prior.y+dy*(j+1)/n,g.a,g.b,g.role,seam);
   prior=p;
  }
 }
 for(const g of groups.values()){
  function trace(id,start){
   let node=start,seam=0;const points=[node];
   while(id>=0){const e=g.edges[id];if(e.used)break;e.used=true;seam=Math.max(seam,e.seam);node=e.p===node?e.q:e.p;points.push(node);if(node.edges.length!==2)break;id=node.edges.find(i=>!g.edges[i].used)??-1;}
   appendPath(points,g,seam);
  }
  for(const p of g.points.values())if(p.edges.length!==2)for(const id of p.edges)if(!g.edges[id].used)trace(id,p);
  for(let i=0;i<g.edges.length;i++)if(!g.edges[i].used)trace(i,g.edges[i].p);
 }
 return new Float64Array(out);
}

// Each packed render-only instance has two Cartesian unit endpoints and
// its raw adjacent slot pair/role. Grouping is geographical, not temporal;
// a camera change selects existing cells, never recomputes vertices.
export function buildVectorStrokeGpuLods(world,options,{maxTotalBytes=64*1024*1024}={}){
 if(!Array.isArray(options)||!options.length||!(maxTotalBytes>0))throw Error('Invalid GPU stroke levels');
 const rad=Math.PI/180,rootLongitude=360/world.rootCols,rootLatitude=180/world.rootRows;
 const xyz=(x,y)=>{const l=(x*rootLongitude-180)*rad,p=(y*rootLatitude-90)*rad,c=Math.cos(p);return [c*Math.cos(l),c*Math.sin(l),Math.sin(p)];};
 const states=options.map(({toleranceRoot=.0025,maxSpanRoot=.25,cellRoots=8,maxBytes=24*1024*1024})=>{
  if(!Number.isInteger(cellRoots)||cellRoots<1||!Number.isFinite(maxBytes)||maxBytes<=0)throw Error('Invalid GPU stroke budget');
  return {groups:new Map(),total:0,toleranceRoot,maxSpanRoot,cellRoots,maxBytes,boundPad:Math.max(1e-6,(maxSpanRoot*Math.max(rootLongitude,rootLatitude)*rad)**2),dropped:false};
 });
 let allocated=0;
 function drop(state){allocated-=state.total;state.total=0;state.groups.clear();state.dropped=true;}
 const {counts}=visitVectorStrokeChunks(world,(root,source)=>{
  for(let index=0;index<states.length;index++){
   const state=states[index];if(state.dropped)continue;
   const {toleranceRoot,maxSpanRoot,cellRoots,maxBytes,boundPad,groups}=state;
   const compact=compactVectorStrokeChunk(source,{toleranceRoot,maxSpanRoot});if(!compact.length)continue;
   const count=compact.length/8,bytes=count*36;
   if(index===0&&allocated+bytes>maxTotalBytes)for(const finer of states.slice(1).reverse())if(!finer.dropped&&allocated+bytes>maxTotalBytes)drop(finer);
   if(state.total+bytes>maxBytes||allocated+bytes>maxTotalBytes){if(index===0)throw Error('GPU vector stroke budget exceeded');drop(state);continue;}
   state.total+=bytes;allocated+=bytes;
   const x=root%world.rootCols,y=Math.floor(root/world.rootCols),base=Math.floor(x/cellRoots)+':'+Math.floor(y/cellRoots);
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
  }
 });
 const lods=states.filter(s=>!s.dropped).map(s=>{
  const cells=[];for(const [key,g] of s.groups){const rows=new Float32Array(g.size);let at=0;for(const part of g.chunks){rows.set(part,at);at+=part.length;}cells.push({key,rows,bounds:g.bounds,hydro:g.hydroRole>0,hydroRole:g.hydroRole});}
  return {cells,counts,bytes:s.total,segments:s.total/36,toleranceRoot:s.toleranceRoot,maxSpanRoot:s.maxSpanRoot};
 });
 return {lods,counts,bytes:allocated};
}
export function buildVectorStrokeGpuCells(world,options={}){
 return buildVectorStrokeGpuLods(world,[options],{maxTotalBytes:options.maxBytes??24*1024*1024}).lods[0];
}
// Resolve only semantic visibility and channel when ownership/physical paint
// actually changes. The source endpoints stay cached; camera movement never
// runs this routine. Width/alpha remain GPU uniforms.
export function filterVectorStrokeCells(source,owner,physical,roles=null,enabledRoles=0,cache=null){
 if(!(owner instanceof Uint8Array)||!(physical instanceof Uint8Array))throw Error('Missing stroke style identities');
 function channel(a,b,role){
  if(a===b||a<0||b<0)return -1;
  const l=a*4,r=b*4;
  if(role===0){
   if(l+3>=owner.length||r+3>=owner.length)throw Error('Stroke owner slot outside palette');
   if(owner[l]===owner[r]&&owner[l+1]===owner[r+1])return -1;
   const internal=(owner[l+2]!==0||owner[l+3]!==0)&&owner[l+2]===owner[r+2]&&owner[l+3]===owner[r+3];
   const selected=roles?Math.max(roles[l],roles[r],internal?0:Math.max(roles[l+1],roles[r+1])):0;
   return selected>0&&selected<7&&(enabledRoles&(1<<selected))?4+selected:internal?1:0;
  }
  if(role===1)return (a>0)===(b>0)?-1:0;
  if(l+1>=physical.length||r+1>=physical.length)throw Error('Stroke physical slot outside palette');
  return physical[l]===physical[r]&&physical[l+1]===physical[r+1]?-1:role;
 }
 const cells=[];let bytes=0;
 function changed(a,b,slots){
  if(a===b)return false;
  if(!a||!b)return true;
  for(const slot of slots){const i=slot*4;for(let j=0;j<4;j++)if(a[i+j]!==b[i+j])return true;}
  return false;
 }
 for(const cell of source.cells){
  const input=cell.rows,prior=cache?.get(cell.key);
  let political=prior?.political,hydro=prior?.hydro;
  if(cache&&!prior){
   const p=new Set(),h=new Set();
   for(let i=0;i<input.length;i+=9){const role=input[i+8],slots=role===0?p:role>=2?h:null;if(slots){slots.add(input[i+6]);slots.add(input[i+7]);}}
   political=Uint32Array.from(p);hydro=Uint32Array.from(h);
  }
  if(prior&&(!political.length||(prior.enabledRoles===enabledRoles&&!changed(prior.owner,owner,political)&&!changed(prior.roles,roles,political)))&&(!hydro.length||!changed(prior.physical,physical,hydro))){
   prior.owner=owner;prior.physical=physical;prior.roles=roles;prior.enabledRoles=enabledRoles;
   if(prior.visible){cells.push(prior.visible);bytes+=prior.visible.rows.byteLength;}
   continue;
  }
  const channels=new Int8Array(input.length/9);let count=0;
  // MAX blending is idempotent: drawing the same ordered float32 endpoints
  // and same resolved channel twice contributes exactly the same coverage.
  // Deduplicate only bit-identical render records, never the source slots,
  // other channels, reversed paths, or nearby coordinates. A bounded hash
  // table is per spatial cell and avoids allocating strings per segment.
  const bits=new Uint32Array(input.buffer,input.byteOffset,input.length),size=2**Math.ceil(Math.log2(Math.max(2,channels.length*2))),seen=new Uint32Array(size);
  for(let i=0,j=0;i<input.length;i+=9,j++){
   const role=channel(input[i+6],input[i+7],input[i+8]);channels[j]=role;if(role<0)continue;
   let h=role+1;for(let k=0;k<6;k++)h=Math.imul(h^bits[i+k],16777619);
   let at=h&(size-1),duplicate=false;
   while(seen[at]){
    const prior=seen[at]-1,offset=prior*9;
    if(channels[prior]===role&&bits[offset]===bits[i]&&bits[offset+1]===bits[i+1]&&bits[offset+2]===bits[i+2]&&bits[offset+3]===bits[i+3]&&bits[offset+4]===bits[i+4]&&bits[offset+5]===bits[i+5]){duplicate=true;break;}
    at=(at+1)&(size-1);
   }
   if(duplicate){channels[j]=-1;continue;}
   seen[at]=j+1;count++;
  }
  let visible=null;
  if(count){
   if(prior?.visible&&channels.length===prior.channels.length&&channels.every((v,i)=>v===prior.channels[i]))visible=prior.visible;
   else{
    const rows=new Float32Array(count*9);let at=0;
    for(let i=0,j=0;i<input.length;i+=9,j++)if(channels[j]>=0){for(let k=0;k<6;k++)rows[at+k]=input[i+k];rows[at+6]=channels[j];at+=9;}
    visible={key:cell.key,rows,bounds:cell.bounds};
   }
   cells.push(visible);bytes+=visible.rows.byteLength;
  }
  cache?.set(cell.key,{political,hydro,owner,physical,roles,enabledRoles,channels,visible});
 }
 return {cells,bytes,segments:bytes/36};
}
