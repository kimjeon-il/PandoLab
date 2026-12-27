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

export function queryVectorWorld(world,lon,lat){
 if(!Number.isFinite(lon)||!Number.isFinite(lat)||lon< -180||lon>=180||lat< -90||lat>=90)return null;
 const xf=(lon+180)/4,yf=(lat+90)/4,x=Math.floor(xf),y=Math.floor(yf);
 const paged=world.pagedRows,row=paged?paged.rowAt:i=>world.rows.subarray(i*4,i*4+4),root=paged?paged.roots.subarray((y*VECTOR_ROOT_COLS+x)*4,(y*VECTOR_ROOT_COLS+x+1)*4):row(y*VECTOR_ROOT_COLS+x);
 if(root[0]<0)return null;
 function query(index,u,v){
  if(index<0)return 0;
  u=f32(u);v=f32(v);let n=row(index);
  if(n[0]===3){
   const px=f32(x-45+u),py=f32(y-22.5+v);
   for(let i=0;i<n[2];i++){
    const base=n[1]+2*i,b=row(base);
    if(px<b[0]||py<b[1]||px>b[2]||py>b[3])continue;
    const f=row(base+1);let inside=false;
    for(let j=0;j<f[2];j++){
     const arc=row(f[1]+2*j);
     const origin=row(f[1]+2*j+1),qx=f32(x-45-origin[2]+u),qy=f32(y-22.5-origin[3]+v);
     for(let p=arc[0];p<arc[1];){
      const box=row(p);
      if(qx>=box[0]||qy<box[1]||qy>=box[2]){p=box[3];continue;}
      const leaf=row(p+1);p+=2;
      for(let k=0;k<leaf[1];k++){
       const e=row(leaf[0]+k);
       if((e[1]>qy)===(e[3]>qy))continue;
       const t=f32(f32(qy-e[1])/f32(e[3]-e[1]));
       if(qx<f32(e[0]+f32(f32(e[2]-e[0])*t)))inside=!inside;
      }
     }
    }
    if(inside)return f[0];
   }
   return 0;
  }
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
