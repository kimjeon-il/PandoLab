import {roleDependencies,readRoleSnapshot,writeRoleSnapshot} from './analytic-role-snapshot.js';
import {faceCoordinate} from '../geometry/face-outline.js';
import {validatedArchiveClosure} from './globe-analytic-band-reader.js';
import {signedFaceOwnerTable,createHistoricRoleOwnerResolver} from './analytic-vector-world-loader.js';

const columns=90,height=45,count=columns*height,roles=['territory','land','water','lake'];
const fail=m=>{throw Error('Signed face world: '+m);};
const current=(row,day)=>row.from<=day&&day<=row.to;
const addresses=Array.from({length:count},(_,i)=>({x:i%columns,y:Math.floor(i/columns),depth:-4}));

// GPU layout only. The signed edge ranges and skip offsets are immutable
// authoring data. Both directions of a border share one device allocation.
export function bindFaceWorld(layers,physicalNames,previous){
 const prior=new Map(previous?.edges?.map(e=>[e[10],e])),edges=[];
 let reused=0;
 let bytes=new Float32Array(65536),used=count;
 function reserve(n){
  const i=used;used+=n;
  if(used>=16777216)fail('address overflow');
  if(used*4>bytes.length){const next=new Float32Array(Math.max(bytes.length*2,used*4));next.set(bytes);bytes=next;}
  return i;
 }
 const put=(i,a,b,c,d)=>{const p=4*i;bytes[p]=a;bytes[p+1]=b;bytes[p+2]=c;bytes[p+3]=d;};
 const empty=reserve(1);
 bytes.fill(empty,0,count*4);
 const territory=[{kind:'face',face:0,faces:[]}],physical=[{land:false,waters:[]}];
 for(const [k,arcs]of layers.entries()){
  const faces=new Map(),tiles=Array.from({length:count},()=>[]);
  function slot(id){
   if(!id)return 0;
   if(!faces.has(id)){
    let index;
    if(k===0)index=territory.push({kind:'face',face:id,faces:[id]})-1;
    else{
     const name=physicalNames[roles[k]]?.[id]?.id;
     if(k!==1&&typeof name!=='string')fail('unknown physical identity');
     index=physical.push({land:k===1,waters:k===1?[]:[name]})-1;
    }
    faces.set(id,{index,arcs:[],l:180,b:90,r:-180,t:-90});
   }
   return faces.get(id).index;
  }
  function compile(arc){
   const {crossings:tree,hash}=arc;
   const old=hash&&arc.id!=null&&prior.get(k+':'+arc.id);
   if(old&&old[0]===hash&&old[3]-old[2]===tree?.length/7*2){
    // The signed source hash covers the ordered coordinates. Only absolute
    // row addresses move when another edge is inserted or removed.
    const [,first,base,end,...bounds]=old.slice(0,10),start=reserve(end-first),delta=start-first;
    bytes.set(previous.rows.subarray(first*4,end*4),start*4);
    for(let i=base+delta;i<end+delta;i+=2){
     bytes[4*i+3]+=delta;bytes[4*i+4]+=delta;
    }
    reused++;
    return [hash,start,base+delta,end+delta,...bounds];
   }
   const {points}=arc;
   if(!tree?.length||tree.length%7||tree[4]*7!==tree.length||points.length<2)fail('missing edge index');
   const start=reserve(points.length-1),root=reserve(tree.length/7*2);
   const xy=points.map(p=>[faceCoordinate(p[0])/4,faceCoordinate(p[1])/4]);
   // Subtract an exact grid origin before converting to Float32. This
   // preserves close junctions even at high latitude or the dateline.
   const ox=Math.floor(xy[0][0]),oy=Math.floor(xy[0][1]+.5)-.5;
   for(let j=1;j<xy.length;j++)put(start+j-1,xy[j-1][0]-ox,xy[j-1][1]-oy,xy[j][0]-ox,xy[j][1]-oy);
   let cursor=0;
   for(let j=0;j<tree.length;j+=7){
    const l=xy[tree[j]],lo=xy[tree[j+1]],r=xy[tree[j+2]],hi=xy[tree[j+3]];
    const skip=tree[j+4],offset=tree[j+5],n=tree[j+6],p=root+j/7*2;
    if(!l||!lo||!r||!hi||!Number.isInteger(skip)||skip<1||j+7*skip>tree.length||
       !Number.isInteger(n)||n<0||offset!==cursor||offset+n>=xy.length||(n>0)!==(skip===1))fail('invalid crossing range');
    cursor+=n;
    put(p,r[0]-ox,lo[1]-oy,hi[1]-oy,p+skip*2);put(p+1,start+offset,n,l[0]-ox,0);
   }
   if(cursor!==xy.length-1)fail('incomplete crossing coverage');
   return [hash,start,root,root+tree.length/7*2,ox,oy,xy[tree[0]][0],xy[tree[1]][1],xy[tree[2]][0],xy[tree[3]][1]];
  }
  for(const arc of arcs){
   const {left,right}=arc,a=slot(left),b=slot(right),entry=compile(arc);
   const [hash,start,root,end,ox,oy,l,bottom,r,top]=entry;
   if(hash&&arc.id!=null){entry.push(k+':'+arc.id);edges.push(entry);}
   const edge={root,end,start,length:root-start,a,b,ox,oy,
    south:Math.floor(bottom+22.5),north:Math.floor(top+22.5)};
   for(const id of [left,right])if(id){
    const f=faces.get(id);
    f.l=Math.min(f.l,l);f.b=Math.min(f.b,bottom);
    f.r=Math.max(f.r,r);f.t=Math.max(f.t,top);
    f.arcs.push(edge);
   }
  }
  for(const f of faces.values()){
   for(let y=Math.max(0,Math.floor(f.b+22.5));y<=Math.min(44,Math.floor(f.t+22.5));y++){
    const spans=f.arcs.filter(e=>e.south<=y&&e.north>=y);
    if(!spans.length)continue;
    const base=reserve(spans.length*2);
    for(const [i,e]of spans.entries()){
     put(base+i*2,e.root,e.end,e.start,e.length);
     put(base+i*2+1,e.a,e.b,e.ox,e.oy);
    }
    const group={...f,base,arcs:spans};
    for(let x=Math.max(0,Math.floor(f.l+45));x<=Math.min(89,Math.floor(f.r+45));x++)tiles[y*columns+x].push(group);
   }
  }
  for(const [i,list]of tiles.entries())if(list.length){
   const root=reserve(1+list.length*2);
   bytes[i*4+k]=root;put(root,3,root+1,list.length,0);
   for(const [j,f]of list.entries()){
    put(root+1+j*2,f.l,f.b,f.r,f.t);put(root+2+j*2,f.index,f.base,f.arcs.length,0);
   }
  }
 }
 return {edges,reused,rows:bytes.slice(0,used*4),rootCount:count,rootCols:columns,rootRows:height,territory,physical};
}

export async function openSignedFaceWorld({archive,physical,spec,json,disposed,pageBudget=32*1024**2,storage=globalThis.navigator?.storage}){
 const pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,from:physical.from,to:physical.to};
 if(archive.format!=='signed-face-index'||!validatedArchiveClosure(archive,pins.sourceDigest)||
    spec.chunkBase!=='assets/data/analytic-source/chunks/'||spec.physical.chunkBase!=='assets/data/analytic-physical/chunks/')fail('source identity');
 const pools=archive.pools,cache=new Map(),pending=new Map();
 let retained=0,quietAfter=0;
 const memory=globalThis.navigator?.deviceMemory??4;
 const parallel=memory<=2?6:memory<=4?12:20;
 const waiting=[];
 let free=parallel;
 async function download(spec,signal){
  if(free)free--;else await new Promise(resolve=>waiting.push(resolve));
  try{signal?.throwIfAborted();return await json(spec,signal);}
  finally{if(waiting.length)waiting.shift()();else free++;}
 }
 async function fetchPages(list,base=spec.chunkBase,signal){
  const pages=[...new Map(list.map(s=>[s.sha256,s])).values()];
  let cursor=0;
  const result=new Map();
  await Promise.all(Array.from({length:Math.min(parallel,pages.length)},async()=>{
   while(cursor<pages.length){
    signal?.throwIfAborted();
    if(disposed())throw new DOMException('Source disposed','AbortError');
    const s=pages[cursor++],key=s.sha256;
    if(![key,s.contentSha256].every(h=>/^[a-f0-9]{64}$/.test(h)))fail('invalid page');
    const hit=cache.get(key);
    if(hit){
     cache.delete(key);cache.set(key,hit);result.set(key,hit.rows);continue;
    }
    if(!pending.has(key)){
     const job=download({...s,url:base+key+'.gz',encoding:'gzip',decodedSha256:s.contentSha256})
      .finally(()=>pending.delete(key));
     pending.set(key,job);
    }
    const rows=await pending.get(key);
    if(!Array.isArray(rows)||rows.length!==s.rowCount)fail('page length');
    result.set(key,rows);
    if(!disposed()&&base===spec.physical.chunkBase&&!cache.has(key)&&s.decodedBytes<=pageBudget){
     cache.set(key,{rows,size:s.decodedBytes});retained+=s.decodedBytes;
     while(retained>pageBudget){
      const first=cache.keys().next().value;
      retained-=cache.get(first).size;cache.delete(first);
     }
    }
   }
  }));
  return new Map(pages.map(s=>[s.sha256,result.get(s.sha256)]));
 }
 let resolver,ownerJob,geometryJob,last,restored=false;
 const bindings=new WeakMap();
 const ownerResolver={resolve(world,day){
  const cached=bindings.get(world);
  if(cached?.day===day)return cached.active;
  if(!resolver)fail('unprepared owner date');
  return resolver.resolve(world,day);
 }};
 function loadOwners(){
  if(!ownerJob)ownerJob=fetchPages(Object.values(pools.owner)).then(pages=>{
   resolver=createHistoricRoleOwnerResolver(signedFaceOwnerTable(archive,pins,pages),pins);
   return resolver;
  }).catch(error=>{ownerJob=null;throw error;});
  return ownerJob;
 }
 async function geometry(){
 // Interleave members so that twenty decode slots do not all wait for
 // the same transfer. Bound the window to the loader's retained packs.
 const groups=new Map(),pages=[];
 for(const page of [...pools.vertex,...pools.run]){
  const key=page.pack?.sha256??page.sha256;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(page);
 }
 const queue=[...groups.values()];
 while(queue.length){
  const batch=queue.splice(0,Math.min(6,parallel));
  for(let i=0;i<Math.max(...batch.map(g=>g.length));i++)for(const g of batch)if(g[i])pages.push(g[i]);
 }
 const parts=await fetchPages([...pages,...archive.bands.flatMap(b=>b.chunks)]);
 function pool(kind,base){
  const result=[];
  for(const s of pools[kind]){
   if(s.start!==base+result.length)fail('broken vertex or run partition');
   for(const row of parts.get(s.sha256))result.push(row);
  }
  return result;
 }
 const vertices=pool('vertex',0),runs=pool('run',1);
 const arcs=new Map();
 for(const band of archive.bands)for(const s of band.chunks)if(!arcs.has(s.sha256))arcs.set(s.sha256,parts.get(s.sha256));
 const arcIds=new Set();
 for(const rows of arcs.values())for(const arc of rows)if(arc){
  if(!Number.isSafeInteger(arc.id)||arc.id<=0||arcIds.has(arc.id))fail('duplicate or invalid signed edge');
  arcIds.add(arc.id);
 }
 if(arcIds.size!==archive.closure.arcCount)fail('incomplete signed edge coverage');
 parts.clear();
 const paths=new WeakMap();
 function path(v){
  if(paths.has(v))return paths.get(v);
  const points=[];
  for(const ref of v.refs){
   const run=runs[Math.abs(ref)-1];
   if(!run||run.length<2)fail('unknown shared run');
   for(let j=0;j<run.length;j++){
    const point=vertices[run[ref>0?j:run.length-1-j]];
    if(!point)fail('unknown shared vertex');
    if(!j&&points.length){if(points.at(-1)!==point)fail('disconnected run');}
    else points.push(point);
   }
  }
  paths.set(v,points);return points;
 }
 return {arcs,path};
 }
 async function layer(id,signal){
  const g=physical.geometry[id],blocks=await fetchPages(g.bands.flatMap(b=>b.chunks),spec.physical.chunkBase,signal);
  const seen=new Map();
  for(const rows of blocks.values())for(const [arc,left,right,hash,points,crossings]of rows){
   if(seen.has(arc)&&seen.get(arc).hash!==hash)fail('conflicting physical edge');
   seen.set(arc,{id:arc,left,right,points,crossings,hash});
  }
  return [...seen.values()];
 }
 function interval(day){
  if(!archive.changeDays)return {from:day,to:day};
  let from=physical.from,to=physical.to;
  for(const start of archive.changeDays){
   if(start<=day)from=start;
   else{const d=new Date(start+'T00:00:00Z');d.setUTCDate(d.getUTCDate()-1);to=d.toISOString().slice(0,10);break;}
  }
  return {from,to};
 }
 const budget=Math.min(pageBudget*3,256*1024*1024);
 const loader={
  displayPlan:()=>({addresses}),
  async prepare(day,requested,{physicalNames,signal}){
   signal?.throwIfAborted();
   const frame=physical.frames.find(f=>current(f,day));
   if(!frame||requested.length!==count)fail('missing date or root');
   const key=JSON.stringify([frame.geometry,frame.palette]);
   if(last?.key===key&&last.range.from<=day&&day<=last.range.to){
    bindings.set(last.world,{day,active:last.active});return last.world;
   }
   const range=interval(day),keys=roleDependencies(archive,frame);
   let previous=last?.world;
   if(!last){
    const saved=await readRoleSnapshot(keys,day,budget,storage);
    signal?.throwIfAborted();
    previous=saved?.previous??saved?.world;
    if(saved?.world){
     const {world}=saved,active=saved.active??(await loadOwners()).activeFor(day);
     if(active.size+1===world.territory.length&&world.territory.every(s=>!s.face||active.has(s.face))){
      signal?.throwIfAborted();
      bindings.set(world,{day,active});restored=true;
      last={world,range,key,keys,active,persist:!saved.active};
      return world;
     }
    }
   }
   geometryJob??=geometry().catch(error=>{geometryJob=null;throw error;});
   const [owners,natural,{arcs,path}]=await Promise.all([loadOwners(),
    Promise.all(roles.slice(1).map(k=>layer(frame.geometry[k],signal))),geometryJob]);
   signal?.throwIfAborted();
   const active=owners.activeFor(day);
   const territory=[],selected=[];
   for(const rows of arcs.values())for(const a of rows)if(a){
    const left=active.has(a.left)?a.left:0,right=active.has(a.right)?a.right:0;
    if(!left&&!right)continue;
    const v=a.variants.find(r=>current(r,day))??a;
    selected.push(v,left,right);
    territory.push({id:a.id,left,right,hash:v.sourceSha256,get points(){return path(v);},crossings:v.crossings});
   }
   const same=last?.key===key&&last.selected?.length===selected.length&&selected.every((v,i)=>last.selected[i]===v);
   const world=same?last.world:bindFaceWorld([territory,...natural],physicalNames,previous);
   if(world.territory.length!==active.size+1)fail('missing active face boundary');
   bindings.set(world,{day,active});
   last={world,selected,key,keys,range,active,persist:true};return world;
  },
  async persist(){
   if(!last?.persist||!last.world.rows.strokes||disposed())return false;
   const {world,keys,range,active}=last;
   last.persist=false;
   return writeRoleSnapshot(keys,range,world,active,budget,storage);
  },
  async warmHistory(signal){
   await loader.persist();
   const seen=new Set();
   for(const g of Object.values(physical.geometry))for(const band of g.bands){
    signal.throwIfAborted();
    while(performance.now()<quietAfter){await new Promise(resolve=>setTimeout(resolve,100));signal.throwIfAborted();}
    const todo=band.chunks.filter(s=>!seen.has(s.sha256)&&!cache.has(s.sha256));
    if(!todo.length)continue;
    if(todo.reduce((n,s)=>n+s.decodedBytes,retained)>pageBudget)return;
    await fetchPages(todo,spec.physical.chunkBase,signal);
    for(const s of todo)seen.add(s.sha256);
   }
  },
  clear(){cache.clear();geometryJob=ownerJob=resolver=last=null;retained=0;},
  noteNavigation(){quietAfter=performance.now()+300;},stats:()=>({restored,reusedEdges:last?.world.reused??0,pages:cache.size,retained})
 };
 return {loader,ownerResolver};
}
