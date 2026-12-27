import {faceCoordinate} from '../geometry/face-outline.js';
import {validatedArchiveClosure} from './globe-analytic-band-reader.js';
import {signedFaceOwnerTable,createHistoricRoleOwnerResolver} from './analytic-vector-world-loader.js';

const columns=90,height=45,count=columns*height,roles=['territory','land','water','lake'];
const fail=m=>{throw Error('Signed face world: '+m);};
const current=(row,day)=>row.from<=day&&day<=row.to;
const addresses=Array.from({length:count},(_,i)=>({x:i%columns,y:Math.floor(i/columns),depth:-4}));

// GPU layout only. The signed edge ranges and skip offsets are immutable
// authoring data. Both directions of a border share one device allocation.
export function bindFaceWorld(layers,physicalNames){
 let bytes=new Float32Array(65536),used=count;
 function reserve(n){
  const i=used;used+=n;
  if(used>=16777216)fail('address overflow');
  if(used*4>bytes.length){const next=new Float32Array(Math.max(bytes.length*2,used*4));next.set(bytes);bytes=next;}
  return i;
 }
 const put=(i,a,b,c,d)=>{bytes.set([a,b,c,d],4*i);};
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
  for(const {points,crossings:tree,left,right}of arcs){
   if(!tree?.length||tree.length%7||tree[4]*7!==tree.length||points.length<2)fail('missing edge index');
   const a=slot(left),b=slot(right),start=reserve(points.length-1),root=reserve(tree.length/7*2);
   const xy=points.map(p=>p.map(v=>faceCoordinate(v)/4));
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
   const edge={root,end:root+tree.length/7*2,start,length:xy.length-1,a,b,ox,oy,
    south:Math.floor(xy[tree[1]][1]+22.5),north:Math.floor(xy[tree[3]][1]+22.5)};
   for(const id of [left,right])if(id){
    const f=faces.get(id);
    f.l=Math.min(f.l,xy[tree[0]][0]);f.b=Math.min(f.b,xy[tree[1]][1]);
    f.r=Math.max(f.r,xy[tree[2]][0]);f.t=Math.max(f.t,xy[tree[3]][1]);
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
 return {rows:bytes.slice(0,used*4),rootCount:count,rootCols:columns,rootRows:height,territory,physical};
}

export async function openSignedFaceWorld({archive,physical,spec,json,disposed,pageBudget=32*1024**2}){
 const pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,from:physical.from,to:physical.to};
 if(archive.format!=='signed-face-index'||!validatedArchiveClosure(archive,pins.sourceDigest)||
    spec.chunkBase!=='assets/data/analytic-source/chunks/'||spec.physical.chunkBase!=='assets/data/analytic-physical/chunks/')fail('source identity');
 const pools=archive.pools,cache=new Map(),pending=new Map();
 let retained=0,quietAfter=0;
 async function fetchPages(list,base=spec.chunkBase,signal){
  const pages=[...new Map(list.map(s=>[s.sha256,s])).values()];
  let cursor=0;
  const result=new Map();
  await Promise.all(Array.from({length:Math.min(4,pages.length)},async()=>{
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
     const job=json({...s,url:base+key+'.gz',encoding:'gzip',decodedSha256:s.contentSha256})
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
 const ownerPages=await fetchPages(Object.values(pools.owner));
 const owners=signedFaceOwnerTable(archive,pins,ownerPages),ownerResolver=createHistoricRoleOwnerResolver(owners,pins);
 const histories=new Map(owners.histories);
 const parts=await fetchPages([...pools.vertex,...pools.run,...archive.bands.flatMap(b=>b.chunks)]);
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
 async function layer(id,signal){
  const g=physical.geometry[id],blocks=await fetchPages(g.bands.flatMap(b=>b.chunks),spec.physical.chunkBase,signal);
  const seen=new Map();
  for(const rows of blocks.values())for(const [arc,left,right,hash,points,crossings]of rows){
   if(seen.has(arc)&&seen.get(arc).hash!==hash)fail('conflicting physical edge');
   seen.set(arc,{left,right,points,crossings,hash});
  }
  return [...seen.values()];
 }
 let last;
 const loader={
  displayPlan:()=>({addresses}),
  async prepare(day,requested,{physicalNames,signal}){
   signal?.throwIfAborted();
   const frame=physical.frames.find(f=>current(f,day));
   if(!frame||requested.length!==count)fail('missing date or root');
   const active=new Set();
   for(const [id,rows]of histories)if(rows.some(r=>current(r,day)&&r.ids.length))active.add(id);
   const territory=[],selected=[];
   for(const rows of arcs.values())for(const a of rows)if(a){
    const left=active.has(a.left)?a.left:0,right=active.has(a.right)?a.right:0;
    if(!left&&!right)continue;
    const v=a.variants.find(r=>current(r,day))??a;
    selected.push(v,left,right);
    territory.push({left,right,points:path(v),crossings:v.crossings});
   }
   const key=JSON.stringify([frame.geometry,frame.palette]);
   if(last?.key===key&&last.selected.length===selected.length&&selected.every((v,i)=>last.selected[i]===v))return last.world;
   const layers=[territory];
   for(const k of roles.slice(1))layers.push(await layer(frame.geometry[k],signal));
   signal?.throwIfAborted();
   const world=bindFaceWorld(layers,physicalNames);
   if(world.territory.length!==active.size+1)fail('missing active face boundary');
   last={world,selected,key};return world;
  },
  async warmHistory(signal){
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
  clear(){cache.clear();last=null;retained=0;},
  noteNavigation(){quietAfter=performance.now()+300;},stats:()=>({pages:cache.size,retained})
 };
 return {loader,ownerResolver};
}
