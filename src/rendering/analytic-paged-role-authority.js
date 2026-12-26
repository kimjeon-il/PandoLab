// Direct authoritative role arena: no intermediate merged rows.
// Bounded append-only whole-program reuse; invalid or over-budget plans
// must use the established non-paged renderer.
const ROOTS=4050,LIMIT=2**24,ROLES=['territory','land','water','lake'];
const req=(x,m)=>{if(!x)throw Error('Direct paged roles: '+m);};
const emptyT={kind:'face',face:0,faces:[]},emptyP={land:false,waters:[]};
export function createDirectPagedRoles({pageRows=16384,maxPages,maxSlots=65536}){
 req(Number.isInteger(pageRows)&&pageRows>0&&(pageRows&(pageRows-1))===0&&Number.isInteger(maxPages)&&maxPages>0&&maxPages*pageRows<LIMIT,'page budget');
 const maxRows=maxPages*pageRows,shift=Math.log2(pageRows),mask=pageRows-1;
 const arenaId={};let pages=[],used=ROOTS,revision=0,serial=0,programs=new Map(),territory=[emptyT],physical=[emptyP],td=new Map([[JSON.stringify(emptyT),0]]),pd=new Map([[JSON.stringify(emptyP),0]]);
 function stats(){return{pages:pages.length,bytes:pages.length*pageRows*16,usedRows:used,programs:programs.size,territorySlots:territory.length,physicalSlots:physical.length,revision};}
 function begin(physicalNames={}){
  const token=++serial,nextPages=pages.slice(),nextT=territory.slice(),nextP=physical.slice(),nextTD=new Map(td),nextPD=new Map(pd),newPrograms=new Map(),roots=new Float32Array(ROOTS*4),activeT=new Set(),activeP=new Set(),usedPrograms=new Set(),seen=new Set();roots.fill(-1);let at=used;
  const page=(i,allocate)=>{const p=i>>shift;if(!nextPages[p]&&allocate){req(p<maxPages,'page budget exceeded');nextPages[p]=new Float32Array(pageRows*4);}req(nextPages[p],'missing page');return nextPages[p];};
  const write=(i,a,b,c,d)=>{req(i>=used&&i<maxRows,'unreachable append extent');const p=page(i,true),j=(i&mask)*4;p[j]=a;p[j+1]=b;p[j+2]=c;p[j+3]=d;};
  function mapped(s,k){return k===0?s:{land:k===1&&s.faces.length>0,waters:k===1?[]:[...new Set(s.faces.map(f=>{const id=physicalNames[ROLES[k]]?.[f]?.id;req(typeof id==='string','physical identity');return id;}))]};}
  function slot(value,k){const isT=k===0,m=isT?nextTD:nextPD,list=isT?nextT:nextP,key=JSON.stringify(value);let i=m.get(key);if(i===undefined){i=list.length;req(i<maxSlots,'slot budget exceeded');m.set(key,i);list.push(value);}return i;}
  // Cached records are keyed by authenticated content hash and actual ordered
  // physical-name binding. Avoid decoding unchanged role programs at all.
  const lookup=(role,id)=>{const k=ROLES.indexOf(role);for(const record of (programs.get(role+':'+id)??[])){if(record.names.every(([f,name])=>physicalNames[role]?.[f]?.id===name))return record;}for(const record of (newPrograms.get(role+':'+id)??[])){if(record.names.every(([f,name])=>physicalNames[role]?.[f]?.id===name))return record;}return null;};
  function install(role,id,p){
   req(token===serial,'stale transaction');const k=ROLES.indexOf(role);req(k>=0&&/^[a-f0-9]{64}$/.test(id),'program receipt');
   const existing=lookup(role,id);if(existing)return existing;
   const {metadata:m,values:v}=p,[nn,nc,ns,nr]=m.lengths,ids=m.samples.map(s=>slot(mapped(s,k),k)),count=nn+nc/4+ns+nr,base=at,ch=base+nn,slab=ch+nc/4,run=slab+ns;
   req(at+count<=maxRows,'page budget exceeded');
   for(let j=0;j<nn;j++){const i=j*4,kind=v[i],a=v[i+1];if(kind===0)write(base+j,0,ids[a],0,0);else if(kind===1)write(base+j,1,ch+a/4,0,0);else write(base+j,2,slab+a,v[i+2],0);}
   let off=nn*4;for(let j=0;j<nc;j+=4){const i=off+j;write(ch+j/4,base+v[i],base+v[i+1],base+v[i+2],base+v[i+3]);}off+=nc;
   for(let j=0;j<ns;j++){const i=off+j*4;write(slab+j,v[i],v[i+1],run+v[i+2],v[i+3]);}off+=ns*4;
   for(let j=0;j<nr;j++){const i=off+j*4;write(run+j,v[i],v[i+1],ids[v[i+2]],v[i+3]);}
   at+=count;const names=k<2?[]:[...new Set(m.samples.flatMap(s=>s.faces))].map(f=>[f,physicalNames[role][f].id]),record={ptr:base,count,slots:[...new Set(ids)],names,role};
   const key=role+':'+id;let list=newPrograms.get(key);if(!list)newPrograms.set(key,list=[]);list.push(record);return record;
  }
  function attach(address,roles){req(token===serial,'stale transaction');const {x,y,depth}=address,root=y*90+x;req(depth===-4&&Number.isInteger(x)&&x>=0&&x<90&&Number.isInteger(y)&&y>=0&&y<45&&!seen.has(root)&&roles.territory,'root receipt');seen.add(root);for(const [k,role]of ROLES.entries()){const record=roles[role];if(!record)continue;req(record.role===role,'role record');roots[root*4+k]=record.ptr;usedPrograms.add(record);const active=k===0?activeT:activeP;for(const s of record.slots)active.add(s);}}
  function finish(){
   req(token===serial,'stale transaction');const activeFaces=[...new Set([...activeT].flatMap(i=>nextT[i].faces))],rowAt=i=>{req(Number.isInteger(i)&&i>=ROOTS&&i<at,'row outside admitted extent');const p=page(i,false),j=(i&mask)*4;return p.subarray(j,j+4);};
   const activePages=new Set();for(const r of usedPrograms)for(let i=r.ptr>>shift;i<=(r.ptr+r.count-1)>>shift;i++)activePages.add(i);
   const pagedRows={arenaId,pages:nextPages,pageRows,capacityRows:maxRows,usedRows:at,roots,rowAt,activePages:[...activePages],byteLength:nextPages.length*pageRows*16},world={pagedRows,rootCount:ROOTS,rootCols:90,rootRows:45,territory:nextT,physical:nextP,activeFaceIds:activeFaces};
   return{token,revision,nextPages,nextT,nextP,nextTD,nextPD,newPrograms,world,oldUsed:used,used:at};
  }
  return {lookup,install,attach,finish};
 }
 function prepare(entries,physicalNames={}){const tx=begin(physicalNames);for(const e of entries){const records={};for(const role of ROLES)if(e.roles[role])records[role]=tx.install(role,e.ids[role],e.roles[role]);tx.attach(e.address,records);}return tx.finish();}
 function commit(t){req(t.revision===revision&&t.token===serial,'stale transaction');pages=t.nextPages;used=t.used;territory=t.nextT;physical=t.nextP;td=t.nextTD;pd=t.nextPD;for(const [k,v]of t.newPrograms){const old=programs.get(k);if(old)old.push(...v);else programs.set(k,v);}revision++;return t.world;}
 return {begin,prepare,commit,stats};
}
