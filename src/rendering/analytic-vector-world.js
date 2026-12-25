// A spatial root lookup addresses vector programs, not texels representing
// countries. A program consists of a quadtree, exact-slab line endpoints
// and sample IDs. Its rows remain independent of camera zoom and resolution.
export const VECTOR_ROOT_DEPTH=-4;
export const VECTOR_ROOT_COLS=90;
export const VECTOR_ROOT_ROWS=45;
const ROOT_COUNT=VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS;
const ROLES=['territory','land','water','lake'];
const EMPTY={kind:'face',face:0,faces:[]};
const EMPTY_PHYSICAL={land:false,waters:[]};
const LIMIT=2**24;
const f32=Math.fround;
const check=(v,m)=>{if(!v)throw Error('Vector world: '+m);};

export function mergeVectorWorldPacks(entries,{physicalNames={}}={}){
 let rowCount=ROOT_COUNT;
 for(const entry of entries)for(const role of ROLES){
  const p=entry.roles[role];if(!p)continue;
  check(p.children.length%4===0,'invalid child rows');
  rowCount+=p.nodes.length+p.children.length/4+p.slabs.length+p.runs.length;
 }
 check(rowCount<LIMIT,'GPU pointer precision limit');
 const rows=new Float32Array(rowCount*4);rows.fill(-1,0,ROOT_COUNT*4);
 const territory=[EMPTY],physical=[EMPTY_PHYSICAL],td=new Map([[JSON.stringify(EMPTY),0]]),pd=new Map([[JSON.stringify(EMPTY_PHYSICAL),0]]);
 const sampleSlot=(s,role)=>{
  let value,dict,list;
  if(role==='territory'){value=s;dict=td;list=territory;}
  else{
   const waters=role==='land'?[]:s.faces.map(face=>{
    const item=physicalNames[role]?.[face];check(typeof item?.id==='string','unknown physical face');return item.id;
   });
   value={land:role==='land'&&s.faces.length>0,waters:[...new Set(waters)]};dict=pd;list=physical;
  }
  const key=JSON.stringify(value);let id=dict.get(key);
  if(id===undefined){id=list.length;check(id<LIMIT,'sample precision limit');list.push(value);dict.set(key,id);}
  return id;
 };
 let next=ROOT_COUNT;
 const put=(at,values)=>rows.set(values,4*at);
 for(const {address,roles} of entries){
  const {depth,x,y}=address;
  check(depth===VECTOR_ROOT_DEPTH&&x>=0&&x<VECTOR_ROOT_COLS&&y>=0&&y<VECTOR_ROOT_ROWS,'invalid root address');
  const root=y*VECTOR_ROOT_COLS+x;
  check(rows[root*4]===-1&&roles.territory,'duplicate or incomplete root');
  for(let k=0;k<ROLES.length;k++){
   const role=ROLES[k],p=roles[role];if(!p)continue;
   const n=next,ch=n+p.nodes.length,s=ch+p.children.length/4,r=s+p.slabs.length;
   const slots=p.samples.map(v=>sampleSlot(v,role));
   rows[root*4+k]=n;
   for(let j=0;j<p.nodes.length;j++){
    const [type,a,b]=p.nodes[j];
    if(type===0){check(Number.isInteger(slots[a]),'unknown sample');put(n+j,[0,slots[a],0,0]);}
    else if(type===1){check(a%4===0,'misaligned child table');put(n+j,[1,ch+a/4,0,0]);}
    else if(type===2)put(n+j,[2,s+a,b,0]);
    else throw Error('Vector world: unknown node type');
   }
   for(let j=0;j<p.children.length;j+=4)put(ch+j/4,p.children.slice(j,j+4).map(a=>n+a));
   for(let j=0;j<p.slabs.length;j++){const [lo,hi,start,count]=p.slabs[j];put(s+j,[lo,hi,r+start,count]);}
   for(let j=0;j<p.runs.length;j++){const [lo,hi,id]=p.runs[j];check(Number.isInteger(slots[id]),'unknown run sample');put(r+j,[lo,hi,slots[id],0]);}
   next=r+p.runs.length;
  }
 }
 check(next===rowCount,'row accounting mismatch');
 return {rows,territory,physical,rootCount:ROOT_COUNT,rootCols:VECTOR_ROOT_COLS,rootRows:VECTOR_ROOT_ROWS};
}
// Compact one ordered historical batch without a binary encode/decode
// round trip. Keep absolute logical program pointers; merging the chunks
// relocates them exactly as for the immutable current-world assets.
export function packSparseVectorWorldChunk(entries,{physicalNames={},histories=[]}={}){
 const world=mergeVectorWorldPacks(entries,{physicalNames}),addresses=entries.map(e=>e.address);
 const rootPointers=new Float32Array(addresses.length*4);
 for(const [i,a]of addresses.entries()){const root=a.y*VECTOR_ROOT_COLS+a.x;rootPointers.set(world.rows.subarray(root*4,root*4+4),i*4);}
 return {addresses,rootPointers,rows:world.rows.slice(ROOT_COUNT*4),territory:world.territory,physical:world.physical,histories};
}
// Content-addressable role programs are independent of date, root address,
// owner history and paint. The existing exact f32 display arrangement is
// encoded without duplicating the whole-world root table in each payload.
const ROLE_PROGRAM_ARRAYS=['nodes','children','slabs','runs'];
const roleProgramCount=lengths=>4*(lengths[0]+lengths[2]+lengths[3])+lengths[1];
export function encodeVectorRoleProgram(pack){
 const lengths=ROLE_PROGRAM_ARRAYS.map(k=>pack[k]?.length);
 check(lengths.every(v=>Number.isSafeInteger(v)&&v>=0)&&lengths[0]>0&&lengths[1]%4===0,'invalid role program lengths');
 const count=roleProgramCount(lengths);check(count<LIMIT*4,'role program size limit');
 const header=new TextEncoder().encode(JSON.stringify({schema:1,lengths,samples:pack.samples,maxSlabs:pack.maxSlabs,maxRuns:pack.maxRuns,maxDepth:pack.maxDepth}));
 const offset=Math.ceil((4+header.length)/4)*4,raw=new Uint8Array(offset+count*4),v=new DataView(raw.buffer);
 v.setUint32(0,header.length,true);raw.set(header,4);
 let at=offset;
 function write(x){check(Number.isFinite(x)&&Object.is(f32(x),x),'role program value precision');v.setFloat32(at,x,true);at+=4;}
 for(const k of ROLE_PROGRAM_ARRAYS)if(k==='children')for(const x of pack[k])write(x);else for(const row of pack[k]){check(row.length===4,'role program row width');for(const x of row)write(x);}
 check(at===raw.length,'role program extent');return raw;
}
export function decodeVectorRoleProgram(raw){
 const bytes=raw instanceof Uint8Array?raw:new Uint8Array(raw);
 check(bytes.length>=4,'short role program');const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),n=v.getUint32(0,true);
 check(n>0&&n<=bytes.length-4,'role program header size');
 const metadata=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(4,4+n))),{lengths,samples}=metadata;
 check(metadata.schema===1&&Array.isArray(lengths)&&lengths.length===4&&lengths.every(x=>Number.isSafeInteger(x)&&x>=0)&&lengths[0]>0&&lengths[1]%4===0,'role program metadata');
 check(Array.isArray(samples)&&samples.length>0&&samples.length<LIMIT&&samples.every(s=>s?.kind==='face'&&Number.isSafeInteger(s.face)&&s.face>=0&&Array.isArray(s.faces)&&s.faces.every((f,i)=>Number.isSafeInteger(f)&&f>0&&(!i||s.faces[i-1]<f))&&(s.faces.length?s.faces.includes(s.face):s.face===0)),'role program samples');
 check([metadata.maxSlabs,metadata.maxRuns,metadata.maxDepth].every(x=>Number.isSafeInteger(x)&&x>=0),'role program maxima');
 const count=roleProgramCount(lengths),offset=Math.ceil((4+n)/4)*4;
 check(count<LIMIT*4&&bytes.length===offset+count*4,'role program byte extent');
 const little=new Uint8Array(new Uint32Array([1]).buffer)[0]===1,payload=bytes.subarray(offset);
 let values;
 if(little){const aligned=payload.byteOffset%4?Uint8Array.from(payload):payload;values=new Float32Array(aligned.buffer,aligned.byteOffset,count);}
 else{values=new Float32Array(count);for(let j=0;j<count;j++)values[j]=v.getFloat32(offset+j*4,true);}
 const [nn,nc,ns,nr]=lengths,isIndex=(x,end)=>Number.isInteger(x)&&x>=0&&x<end;
 for(let j=0;j<nn;j++){const i=j*4,kind=values[i],x=values[i+1],count=values[i+2];
  if(kind===0)check(isIndex(x,samples.length),'role uniform sample');
  else if(kind===1){check(isIndex(x,nc)&&x%4===0&&x+4<=nc,'role child offset');for(let k=0;k<4;k++){const child=values[nn*4+x+k];check(isIndex(child,nn)&&child>j,'role child pointer');}}
  else{check(kind===2&&isIndex(x,ns)&&Number.isInteger(count)&&count>0&&x+count<=ns,'role slab pointer');}
 }
 let start=nn*4+nc;
 for(let j=0;j<ns;j++){const i=start+j*4,lo=values[i],hi=values[i+1],x=values[i+2],n=values[i+3];check(Number.isFinite(lo)&&Number.isFinite(hi)&&lo<=hi&&isIndex(x,nr)&&Number.isInteger(n)&&n>0&&x+n<=nr,'role slab interval');}
 start+=ns*4;
 for(let j=0;j<nr;j++){const i=start+j*4;check(Number.isFinite(values[i])&&Number.isFinite(values[i+1])&&isIndex(values[i+2],samples.length),'role run interval');}
 return {metadata,values};
}
// Directly relocate the verified typed programs to the same GPU table as
// mergeVectorWorldPacks(), with no per-row JSON reconstruction.
export function mergeVectorRolePrograms(entries,{physicalNames={}}={}){
 let rowCount=ROOT_COUNT;
 for(const entry of entries)for(const role of ROLES){const p=entry.roles[role];if(p){const [n,ch,s,r]=p.metadata.lengths;rowCount+=n+ch/4+s+r;}}
 check(rowCount<LIMIT,'GPU pointer precision limit');
 const rows=new Float32Array(rowCount*4);rows.fill(-1,0,ROOT_COUNT*4);
 const territory=[EMPTY],physical=[EMPTY_PHYSICAL],td=new Map([[JSON.stringify(EMPTY),0]]),pd=new Map([[JSON.stringify(EMPTY_PHYSICAL),0]]);
 function slot(sample,role){
  const isTerritory=role==='territory',list=isTerritory?territory:physical,dict=isTerritory?td:pd;
  const value=isTerritory?sample:{land:role==='land'&&sample.faces.length>0,waters:role==='land'?[]:[...new Set(sample.faces.map(f=>{const id=physicalNames[role]?.[f]?.id;check(typeof id==='string','unknown physical face');return id;}))]};
  const key=JSON.stringify(value);let id=dict.get(key);if(id===undefined){id=list.length;check(id<LIMIT,'sample precision limit');list.push(value);dict.set(key,id);}return id;
 }
 let next=ROOT_COUNT;
 for(const {address,roles} of entries){
  const {depth,x,y}=address;check(depth===VECTOR_ROOT_DEPTH&&Number.isInteger(x)&&Number.isInteger(y)&&x>=0&&x<VECTOR_ROOT_COLS&&y>=0&&y<VECTOR_ROOT_ROWS,'invalid root address');
  const root=y*VECTOR_ROOT_COLS+x;check(rows[root*4]===-1&&roles.territory,'duplicate or incomplete root');
  for(let k=0;k<ROLES.length;k++){
   const role=ROLES[k],p=roles[role];if(!p)continue;
   const [nn,nc,ns,nr]=p.metadata.lengths,ar=p.values,n=next,ch=n+nn,s=ch+nc/4,r=s+ns;
   const ids=p.metadata.samples.map(v=>slot(v,role));rows[root*4+k]=n;
   for(let j=0;j<nn;j++){const a=j*4,b=(n+j)*4,kind=ar[a],v=ar[a+1];rows[b]=kind;if(kind===0){check(Number.isInteger(ids[v]),'unknown sample');rows[b+1]=ids[v];}else if(kind===1)rows[b+1]=ch+v/4;else{check(kind===2,'unknown node type');rows[b+1]=s+v;rows[b+2]=ar[a+2];}}
   let offset=nn*4;
   for(let j=0;j<nc;j++)rows[ch*4+j]=n+ar[offset+j];offset+=nc;
   for(let j=0;j<ns;j++){const a=offset+j*4,b=(s+j)*4;rows[b]=ar[a];rows[b+1]=ar[a+1];rows[b+2]=r+ar[a+2];rows[b+3]=ar[a+3];}offset+=ns*4;
   for(let j=0;j<nr;j++){const a=offset+j*4,b=(r+j)*4;rows[b]=ar[a];rows[b+1]=ar[a+1];check(Number.isInteger(ids[ar[a+2]]),'unknown run sample');rows[b+2]=ids[ar[a+2]];}
   next=r+nr;
  }
 }
 check(next===rowCount,'row accounting mismatch');
 return {rows,territory,physical,rootCount:ROOT_COUNT,rootCols:VECTOR_ROOT_COLS,rootRows:VECTOR_ROOT_ROWS};
}

export function queryVectorWorld(world,lon,lat){
 if(!Number.isFinite(lon)||!Number.isFinite(lat)||lon< -180||lon>=180||lat< -90||lat>=90)return null;
 const xf=(lon+180)/4,yf=(lat+90)/4,x=Math.floor(xf),y=Math.floor(yf);
 const paged=world.pagedRows,row=paged?paged.rowAt:i=>world.rows.subarray(i*4,i*4+4),root=paged?paged.roots.subarray((y*VECTOR_ROOT_COLS+x)*4,(y*VECTOR_ROOT_COLS+x+1)*4):row(y*VECTOR_ROOT_COLS+x);
 if(root[0]<0)return null;
 function query(index,u,v){
  if(index<0)return 0;
  u=f32(u);v=f32(v);let n=row(index);
  for(let depth=0;depth<24&&n[0]===1;depth++){
   const dx=u>=.5?1:0,dy=v>=.5?1:0;u=f32(2*u-dx);v=f32(2*v-dy);n=row(row(n[1])[dx+2*dy]);
  }
  if(n[0]===0)return n[1];check(n[0]===2,'invalid leaf');
  let lo=n[1],hi=lo+n[2];
  while(lo+1<hi){const m=(lo+hi)>>1;if(v>=row(m)[0])lo=m;else hi=m;}
  const slab=row(lo),t=f32(f32(v-slab[0])/f32(slab[1]-slab[0]));
  lo=slab[2];hi=lo+slab[3];
  while(lo<hi){const m=(lo+hi)>>1,r=row(m),cut=f32(r[0]+f32(f32(r[1]-r[0])*t));if(u<cut)hi=m;else lo=m+1;}
  return row(Math.min(lo,slab[2]+slab[3]-1))[2];
 }
 const code=Array.from(root,i=>query(i,xf-x,yf-y));
 return {territory:world.territory[code[0]],land:world.physical[code[1]],water:world.physical[code[2]],lake:world.physical[code[3]]};
}

export function encodeVectorWorldChunk(world,addresses,histories){
 const header=new TextEncoder().encode(JSON.stringify({schema:1,territory:world.territory,physical:world.physical,histories,rowCount:world.rows.length/4,addresses}));
 const raw=new Uint8Array(4+header.length+world.rows.byteLength);
 new DataView(raw.buffer).setUint32(0,header.length,true);raw.set(header,4);
 raw.set(new Uint8Array(world.rows.buffer,world.rows.byteOffset,world.rows.byteLength),4+header.length);
 return raw;
}
export function decodeVectorWorldChunk(raw){
 const bytes=raw instanceof Uint8Array?raw:new Uint8Array(raw);
 check(bytes.byteLength>4,'short chunk');
 const n=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0,true);
 check(n>0&&n<=bytes.length-4,'invalid chunk header');
 const h=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(4,4+n)));
 check(h.schema===1&&Array.isArray(h.addresses)&&Array.isArray(h.territory)&&Array.isArray(h.physical)&&Array.isArray(h.histories)&&Number.isSafeInteger(h.rowCount)&&h.rowCount>=ROOT_COUNT&&h.rowCount<LIMIT&&bytes.length===4+n+h.rowCount*16,'chunk format');
 // Each on-disk chunk has a full 4050-entry root table, although only
 // up to eight roots belong to it. Keep the actual root pointers and the
 // program rows only. Pointers retain their original logical indices.
 const data=4+n,view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),rootPointers=new Float32Array(h.addresses.length*4);
 for(let i=0;i<h.addresses.length;i++){
  const {depth,x,y}=h.addresses[i];check(depth===VECTOR_ROOT_DEPTH&&Number.isInteger(x)&&Number.isInteger(y)&&x>=0&&x<VECTOR_ROOT_COLS&&y>=0&&y<VECTOR_ROOT_ROWS,'invalid chunk address');
  const root=y*VECTOR_ROOT_COLS+x;
  for(let j=0;j<4;j++)rootPointers[i*4+j]=view.getFloat32(data+(root*4+j)*4,true);
 }
 return {...h,rootPointers,rows:new Float32Array(Uint8Array.from(bytes.subarray(data+ROOT_COUNT*16)).buffer)};
}
// Relocate only structural pointers. Geometry, winding samples and ownership
// are immutable. Spatial chunk reuse is therefore independent of viewpoint.
export function mergeVectorWorldChunks(chunks){
 let count=ROOT_COUNT;for(const c of chunks)count+=c.rows.length/4-(c.rootPointers?0:ROOT_COUNT);
 check(count<LIMIT,'combined GPU pointer limit');
 const rows=new Float32Array(count*4);rows.fill(-1,0,ROOT_COUNT*4);
 const territory=[EMPTY],physical=[EMPTY_PHYSICAL],td=new Map([[JSON.stringify(EMPTY),0]]),pd=new Map([[JSON.stringify(EMPTY_PHYSICAL),0]]),histories=new Map();
 const remap=(items,list,dict)=>items.map(value=>{
  const key=JSON.stringify(value);let id=dict.get(key);
  if(id===undefined){id=list.length;list.push(value);dict.set(key,id);}return id;
 });
 let next=ROOT_COUNT;
 for(const chunk of chunks){
  const sparse=!!chunk.rootPointers,total=chunk.rows.length/4+(sparse?ROOT_COUNT:0),offset=next-ROOT_COUNT;
  const t=remap(chunk.territory,territory,td),p=remap(chunk.physical,physical,pd);
  for(const [face,ids] of chunk.histories){const prior=histories.get(face);check(!prior||JSON.stringify(prior)===JSON.stringify(ids),'inconsistent ownership');histories.set(face,ids);}
  rows.set(sparse?chunk.rows:chunk.rows.subarray(ROOT_COUNT*4),next*4);
  const visited=new Map(),at=i=>{const j=i-(sparse?ROOT_COUNT:0);return chunk.rows.subarray(4*j,4*j+4);},pointer=i=>{check(Number.isInteger(i)&&i>=ROOT_COUNT&&i<total,'invalid chunk pointer');return i+offset;};
  function visit(i,table){
   const dest=pointer(i),prior=visited.get(i);if(prior){check(prior===table,'cross-role node alias');return dest;}visited.set(i,table);
   const [kind,a,b]=at(i);
   if(kind===0){check(Number.isInteger(table[a]),'invalid uniform sample');rows[dest*4+1]=table[a];}
   else if(kind===1){
    rows[dest*4+1]=pointer(a);
    for(let j=0;j<4;j++)rows[pointer(a)*4+j]=visit(at(a)[j],table);
   }else if(kind===2){
    check(Number.isInteger(b)&&b>0,'invalid slab count');rows[dest*4+1]=pointer(a);
    for(let j=0;j<b;j++){
     const s=a+j,[lo,hi,start,n]=at(s),sd=pointer(s);
     check(Number.isInteger(n)&&n>0&&Number.isFinite(lo)&&Number.isFinite(hi)&&lo<=hi,'invalid slab row');
     rows[sd*4+2]=pointer(start);
     for(let k=0;k<n;k++){const r=start+k,rd=pointer(r),sample=at(r)[2];check(Number.isInteger(table[sample]),'invalid run sample');rows[rd*4+2]=table[sample];}
    }
   }else throw Error('Vector world: invalid chunk node type');
   return dest;
  }
  for(const [rootNumber,a] of chunk.addresses.entries()){
   const {depth,x,y}=a;check(depth===VECTOR_ROOT_DEPTH&&x>=0&&x<VECTOR_ROOT_COLS&&y>=0&&y<VECTOR_ROOT_ROWS,'invalid chunk address');
   const index=y*VECTOR_ROOT_COLS+x,root=sparse?chunk.rootPointers.subarray(rootNumber*4,rootNumber*4+4):at(index);check(root[0]>=ROOT_COUNT&&rows[index*4]===-1,'missing or duplicate root');
   for(let j=0;j<4;j++)if(root[j]>=0)rows[index*4+j]=visit(root[j],j===0?t:p);
  }
  next+=total-ROOT_COUNT;
 }
 return {rows,territory,physical,histories:[...histories],rootCount:ROOT_COUNT,rootCols:VECTOR_ROOT_COLS,rootRows:VECTOR_ROOT_ROWS};
}

// Stitch finer source roots into the world-root address space without
// changing any of their edge functions. The caller must prove visible
// subroot coverage before publishing a frame.
export function assembleAdaptiveVectorPacks(entries,depth){
 if(depth===VECTOR_ROOT_DEPTH)return entries;
 check(Number.isInteger(depth)&&depth>VECTOR_ROOT_DEPTH&&depth<=0,'adaptive depth');
 const scale=2**(depth-VECTOR_ROOT_DEPTH),groups=new Map();
 for(const e of entries){check(e.address.depth===depth,'adaptive address mismatch');const x=Math.floor(e.address.x/scale),y=Math.floor(e.address.y/scale),k=y*VECTOR_ROOT_COLS+x;
  let g=groups.get(k);if(!g){g={address:{depth:-4,x,y},entries:new Map()};groups.set(k,g);}g.entries.set(e.address.y*1440+e.address.x,e.roles);
 }
 return [...groups.values()].map(g=>{
  const roles={};
  for(const role of ROLES){
   const nodes=[],children=[],slabs=[],runs=[],samples=[EMPTY],map=new Map([[JSON.stringify(EMPTY),0]]);
   const sample=s=>{const k=JSON.stringify(s);let id=map.get(k);if(id===undefined){id=samples.length;samples.push(s);map.set(k,id);}return id;};
   function append(pack){
    if(!pack){const i=nodes.length;nodes.push([0,0,0,0]);return i;}
    const start=nodes.length,ci=children.length,si=slabs.length,ri=runs.length,ids=pack.samples.map(sample);
    for(const n of pack.nodes){const [kind,a,b]=n;nodes.push(kind===0?[0,ids[a],0,0]:kind===1?[1,ci+a,0,0]:[2,si+a,b,0]);}
    for(const n of pack.children)children.push(n+start);
    for(const [lo,hi,at,count]of pack.slabs)slabs.push([lo,hi,at+ri,count]);
    for(const [lo,hi,id]of pack.runs)runs.push([lo,hi,ids[id],0]);return start;
   }
   function visit(x,y,d){
    if(d===depth)return append(g.entries.get(y*1440+x)?.[role]);
    const localScale=2**(depth-d);
    let any=false;for(let j=0;j<localScale&&!any;j++)for(let i=0;i<localScale;i++)if(g.entries.has((y*localScale+j)*1440+x*localScale+i)){any=true;break;}
    if(!any)return append(null);
    const at=nodes.length;nodes.push(null);const ci=children.length;children.push(0,0,0,0);
    for(let j=0;j<4;j++)children[ci+j]=visit(x*2+j%2,y*2+Math.floor(j/2),d+1);
    nodes[at]=[1,ci,0,0];return at;
   }
   visit(g.address.x,g.address.y,-4);roles[role]={nodes,children,slabs,runs,samples};
  }
  return {address:g.address,roles};
 });
}
