import {resourceKey,resourceUpdate} from '../runtime/resource-dependency-policy.js';
import {roleDependencies,readRoleSnapshot,writeRoleSnapshot} from './analytic-role-snapshot.js';
import {viewerMemoryProfile} from './render-cache-budget.js';
import {faceCoordinate,inspectionPageLookup} from '../geometry/face-outline.js';
import {validatedArchiveClosure} from './globe-analytic-band-reader.js';
import {signedFaceOwnerTable,createHistoricRoleOwnerResolver} from './analytic-vector-world-loader.js';
import {createStatelessWorkerLane} from '../runtime/stateless-worker-lane.js';
import {workerAssetUrl} from '../runtime/worker-asset-url.js';

const columns=90,height=45,count=columns*height,roles=['territory','land','water','lake'];
const fail=m=>{throw Error('Signed face world: '+m);};
const current=(row,day)=>row.from<=day&&day<=row.to;
const addresses=Array.from({length:count},(_,i)=>({x:i%columns,y:Math.floor(i/columns),depth:-4}));

// GPU layout only. The signed edge ranges and skip offsets are immutable
// authoring data. Both directions of a border share one device allocation.
function indexEdges(previous){
 return new Map(previous?.edges?.map(entry=>[entry[10],entry]));
}
function reusable(old,hash,tree){
 return old&&old[0]===hash&&old[3]-old[2]===tree?.length/7*2;
}
export function bindFaceWorld(layers,physicalNames,previous,path,prior=indexEdges(previous)){
 // The first pass only counts addresses. Never resize or slice a world buffer.
 const length=layout(null);
 return layout(new Float32Array(length*4));
 function layout(bytes){
  const edges=[];
  let reused=0;
  let used=count;
  function reserve(n){
   const i=used;used+=n;
   if(used>=16777216)fail('address overflow');
   if(bytes&&used*4>bytes.length)fail('layout overflow');
   return i;
  }
  const put=(i,a,b,c,d)=>{const p=4*i;bytes[p]=a;bytes[p+1]=b;bytes[p+2]=c;bytes[p+3]=d;};
  const empty=reserve(1);
  if(bytes)bytes.fill(empty,0,count*4);
  const territory=[{kind:'face',face:0,faces:[]}],physical=[{land:false,waters:[]}];
  for(const [k,arcs]of layers.entries()){
   const perArcBounds=k===0||k===1;
   const faces=new Map(),tiles=bytes?Array.from({length:count},()=>[]):new Uint32Array(count);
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
    if(reusable(old,hash,tree)||old&&old[0]===hash&&arc.reuseOnly){
     // The signed source hash covers the ordered coordinates. Only absolute
     // row addresses move when another edge is inserted or removed.
     const [,first,base,end,...bounds]=old.slice(0,10),start=reserve(end-first),delta=start-first;
     if(bytes)bytes.set(previous.rows.subarray(first*4,end*4),start*4);
     if(bytes)for(let i=base+delta;i<end+delta;i+=2){
      bytes[4*i+3]+=delta;bytes[4*i+4]+=delta;
     }
     reused++;
     return [hash,start,base+delta,end+delta,...bounds];
    }
    const points=k===0&&path?path(arc.refs,bytes?null:tree):arc.points,flat=points instanceof Float64Array;
    const size=flat?points.length/2:points.length;
    if(!tree?.length||tree.length%7||tree[4]*7!==tree.length||size<2||!Number.isInteger(size))fail('missing edge index');
    const start=reserve(size-1),root=reserve(tree.length/7*2);
    const x=i=>(flat?points[i*2]:faceCoordinate(points[i][0]))/4;
    const y=i=>(flat?points[i*2+1]:faceCoordinate(points[i][1]))/4;
    const ox=Math.floor(x(0)),oy=Math.floor(y(0)+.5)-.5;
    if(bytes){
     let u=x(0)-ox,v=y(0)-oy;
     for(let j=1;j<size;j++){
      const a=x(j)-ox,b=y(j)-oy;
      put(start+j-1,u,v,a,b);u=a;v=b;
     }
     let cursor=0;
     for(let j=0;j<tree.length;j+=7){
      const skip=tree[j+4],offset=tree[j+5],n=tree[j+6],p=root+j/7*2;
      for(let i=0;i<4;i++)if(!Number.isInteger(tree[j+i])||tree[j+i]<0||tree[j+i]>=size)fail('invalid crossing point');
      if(!Number.isInteger(skip)||skip<1||j+7*skip>tree.length||
         !Number.isInteger(n)||n<0||offset!==cursor||offset+n>=size||(n>0)!==(skip===1))fail('invalid crossing range');
      cursor+=n;
      put(p,x(tree[j+2])-ox,y(tree[j+1])-oy,y(tree[j+3])-oy,p+skip*2);
      // The next preorder record after this subtree starts at its end
      // vertex. Keep its local ordinate for a whole-run parity test.
      const next=j+7*skip,last=next===tree.length?size-1:tree[next+5];
      if(!Number.isInteger(last)||last<=offset||last>=size)fail('invalid crossing endpoint');
      put(p+1,start+offset,n,x(tree[j])-ox,y(last)-oy);
     }
     if(cursor!==size-1)fail('incomplete crossing coverage');
    }
    return [hash,start,root,root+tree.length/7*2,ox,oy,x(tree[0]),y(tree[1]),x(tree[2]),y(tree[3])];
   }
   for(const arc of arcs){
    const {left,right}=arc,a=slot(left),b=slot(right),entry=compile(arc);
    const [hash,start,root,end,ox,oy,l,bottom,r,top]=entry;
    if(bytes&&hash&&arc.id!=null){entry.push(k+':'+arc.id);edges.push(entry);}
    // Entirely east of a ray origin, a connected arc contributes only
    // its endpoints. Compare the same local Float32 ordinates as the GPU.
    // An open crossing must remain eligible all the way to the date line.
    const west=perArcBounds&&bytes&&bytes[start*4+1]===bytes[root*4+7]?l:-45;
    const edge={root,end,start,length:root-start,a,b,ox,oy,bottom,top,r,west,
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
     const spans=bytes?f.arcs.filter(e=>e.south<=y&&e.north>=y):null;
     let n=spans?.length??0;
     if(!bytes)for(const e of f.arcs)if(e.south<=y&&e.north>=y)n++;
     if(!n)continue;
     const base=reserve(n*2);
     // Batch long arc lists by latitude. The CPU picker and stroke pass
     // still consume every original reference at the same stride.
     // Negative pointers mark territory and land with one extra bounds row
     // per arc, interleaved after each eight-arc header.
     const bounds=n>=16?reserve(Math.ceil(n/8)+(perArcBounds?n:0)):0;
     const batches=perArcBounds&&bounds?-bounds:bounds;
     if(bytes&&bounds){
      spans.sort((a,b)=>a.bottom-b.bottom);
      for(let j=0;j<spans.length;j+=8){
       const header=bounds+j/8+(perArcBounds?j:0);
       let north=-Infinity,east=-Infinity,west=Infinity;
       for(let m=j;m<Math.min(j+8,spans.length);m++){
        const e=spans[m];
        north=Math.max(north,e.top);east=Math.max(east,e.r);
        if(perArcBounds){
         west=Math.min(west,e.west);
         put(header+1+m-j,e.bottom,e.top,e.r,e.west);
        }
       }
       put(header,spans[j].bottom,north,east,perArcBounds?west:0);
      }
     }
     if(bytes)for(const [i,e]of spans.entries()){
      put(base+i*2,e.root,e.end,e.start,e.length);
      put(base+i*2+1,e.a,e.b,e.ox,e.oy);
     }
     const group=bytes?{...f,base,batches,n}:null;
     for(let x=Math.max(0,Math.floor(f.l+45));x<=Math.min(89,Math.floor(f.r+45));x++){
      const tile=y*columns+x;
      if(bytes)tiles[tile].push(group);else tiles[tile]++;
     }
    }
   }
   for(const [i,list]of tiles.entries()){
    const n=bytes?list.length:list;
    if(!n)continue;
    const root=reserve(1+n*2);
    if(!bytes)continue;
    bytes[i*4+k]=root;put(root,3,root+1,list.length,0);
    for(const [j,f]of list.entries()){
     put(root+1+j*2,f.l,f.b,f.r,f.t);put(root+2+j*2,f.index,f.base,f.n,f.batches);
    }
   }
  }
  if(!bytes)return used;
  if(used*4!==bytes.length)fail('inconsistent layout');
  return {edges,reused,rows:bytes,rootCount:count,rootCols:columns,rootRows:height,territory,physical};
 }
}

export async function openSignedFaceWorld({archive,physical,spec,json,disposed,preload,snapshot,profile=viewerMemoryProfile(),pageBudget=32*1024**2,storage=globalThis.navigator?.storage}){
 const pins={sourceDigest:spec.sourceDigest,archiveSha256:spec.manifestSha256,from:physical.from,to:physical.to};
 if(archive.format!=='signed-face-index'||!validatedArchiveClosure(archive,pins.sourceDigest)||
    spec.chunkBase!=='assets/data/analytic-source/chunks/'||spec.physical.chunkBase!=='assets/data/analytic-physical/chunks/')fail('source identity');
 const pools=archive.pools,cache=new Map(),pending=new Map();
 let retained=0,quietAfter=0,saveAfter=0,writing;
 const lifetime=new AbortController();
 const parallel=profile.parallel;
 const sourceBudget=Math.min(pageBudget,Math.floor(profile.cpuBytes/6));
 const requestedTransfers=new Set();
 let peakPages=0,decoded=0,hits=0,joins=0,skipped=0,prepared=0,reused=0;
 // Neighbouring members often share a single pack. Interleave a bounded
 // number of packs so all slots never queue behind the same network read.
 function ordered(pages){
  const groups=new Map(),out=[];
  for(const page of pages){
   const key=page.pack?.sha256??page.sha256;
   if(!groups.has(key))groups.set(key,[]);
   groups.get(key).push(page);
  }
  const queue=[...groups.values()];
  while(queue.length){
   const batch=queue.splice(0,Math.min(6,parallel));
   for(let i=0;i<Math.max(...batch.map(g=>g.length));i++){
    for(const g of batch)if(g[i])out.push(g[i]);
   }
  }
  return out;
 }
 async function fetchPages(list,base=spec.chunkBase,signal,project=null,decodePage=null){
  const pages=[...new Map(list.map(s=>[s.sha256,s])).values()];
  const queue=ordered(pages);
  let cursor=0;
  const result=new Map();
  await Promise.all(Array.from({length:Math.min(parallel,pages.length)},async()=>{
   while(cursor<pages.length){
    signal?.throwIfAborted();
    if(disposed())throw new DOMException('Source disposed','AbortError');
    const s=queue[cursor++],key=s.sha256;
    if(![key,s.contentSha256].every(h=>/^[a-f0-9]{64}$/.test(h)))fail('invalid page');
    const hit=cache.get(key);
    if(hit){
     hits++;cache.delete(key);cache.set(key,hit);result.set(key,project?await project(hit.rows,s):hit.rows);continue;
    }
    if(!pending.has(key)){
     requestedTransfers.add(s.pack?.sha256??s.sha256);
     decoded+=s.decodedBytes;
     const job=json({...s,url:base+key+'.gz',encoding:'gzip',decodedSha256:s.contentSha256},decodePage?signal:lifetime.signal,decodePage)
      .finally(()=>pending.delete(key));
     pending.set(key,job);
    }else joins++;
    const rows=await pending.get(key);
    signal?.throwIfAborted();
    if(rows.length!==s.rowCount)fail('page length');
    result.set(key,project?await project(rows,s):rows);
    // Compact owner pages live in the resolver, outside the geometry cache.
    if(decodePage||project&&!s.codec)continue;
    const size=rows.byteLength??Math.max(s.decodedBytes*4,rows.length*1536);
    if(!disposed()&&!cache.has(key)&&size<=sourceBudget){
     cache.set(key,{rows,size});retained+=size;
     while(retained>sourceBudget){
      const first=cache.keys().next().value;
      retained-=cache.get(first).size;cache.delete(first);
     }
     peakPages=Math.max(peakPages,retained);
    }
   }
  }));
  return new Map(pages.map(s=>[s.sha256,result.get(s.sha256)]));
 }
 let resolver,ownerJob,last,restored=false;
 const bindings=new WeakMap();
 const ownerResolver={resolve(world,day){
  const cached=bindings.get(world);
  if(cached?.day===day)return cached.active;
  if(!resolver)fail('unprepared owner date');
  return resolver.resolve(world,day);
 }};
 function loadOwners(){
  if(ownerJob)return ownerJob;
  const lane=createStatelessWorkerLane(()=>new Worker(workerAssetUrl(new URL('./workers/analytic-owner-worker.js',import.meta.url)),{type:'module'}),60000);
  // Owned by the shared load, not an individual date request. A failed
  // sibling must not reopen the lane after the batch has been retired.
  const batch=new AbortController(),signal=AbortSignal.any([lifetime.signal,batch.signal]);
  const decode=async bytes=>{
   signal.throwIfAborted();
   const {result}=await lane.acquire().request('map.owner',{bytes},{signal,transfer:[bytes]});
   return result;
  };
  ownerJob=fetchPages(Object.values(pools.owner),spec.chunkBase,signal,null,decode).then(pages=>{
   resolver=createHistoricRoleOwnerResolver(signedFaceOwnerTable(archive,pins,pages),pins);
   return resolver;
  }).finally(()=>{batch.abort();lane.dispose('owner-pages-finished');}).catch(error=>{ownerJob=null;throw error;});
  return ownerJob;
 }
 // A ray can cross a distant border at the same latitude. Select whole
 // latitude strips including one guard strip, never clip by longitude.
 function coverageFor(camera){
  if(profile.tier==='desktop'||!camera?.geographicBounds)return null;
  const [,south,,north]=camera.geographicBounds();
  if(!Number.isFinite(south)||!Number.isFinite(north)||north-south>=120)return null;
  const lo=Math.max(-90,Math.floor((south+90)/8)*8-98);
  const hi=Math.min(90,Math.ceil((north+90)/8)*8-82);
  return lo===-90&&hi===90?null:[lo,hi];
 }
 function inView(band,coverage){
  return !coverage||!band.bounds||band.bounds[0]<=coverage[1]&&band.bounds[1]>=coverage[0];
 }
 async function geometry(day,owners,signal,coverage,prior){
  const findRun=inspectionPageLookup(pools.run),findVertex=inspectionPageLookup(pools.vertex);
  for(const [pool,base] of [[pools.run,1],[pools.vertex,0]]){
   let next=base;
   for(const s of pool){
    if(s.start!==next)fail('broken vertex or run partition');
    next+=s.rowCount;
   }
  }
  const runs=new Set(),vertices=new Set(),arcIds=new Set();
  const selectedPages=new Map(),inactive=new Map();
  for(const band of archive.bands)if(inView(band,coverage))for(const page of band.chunks){
   if(page.deferredAfter&&page.deferredAfter<day)inactive.set(page.sha256,page.arcCount);
   else selectedPages.set(page.sha256,page);
  }
  let excluded=0;
  for(const count of inactive.values())excluded+=count;
  skipped+=inactive.size;
  const indexed=!prior.size;
  if(indexed)for(const key of selectedPages.keys()){
   const link=archive.links?.[key];
   if(!link)fail('missing signed block dependencies');
   for(const i of link.run)runs.add(pools.run[i]);
   for(const i of link.vertex)vertices.add(pools.vertex[i]);
   if(runs.has(undefined)||vertices.has(undefined))fail('unknown linked page');
  }
  const readPool=set=>fetchPages([...set].sort((a,b)=>a.start-b.start),spec.chunkBase,signal);
  // Start indexed reads while ownership is being bound. For a repaired
  // snapshot resolve only the still-missing references below.
  const ownership=owners.then(table=>table.activeFor(day));
  // A historic date can touch every archive page. Retain only its selected
  // edition per edge, in manifest order, before acquiring the next page.
  async function select(rows){
   const active=await ownership,territory=[];
   for(const a of rows)if(a){
    if(!Number.isSafeInteger(a.id)||a.id<=0||arcIds.has(a.id))fail('duplicate or invalid signed edge');
    arcIds.add(a.id);
    if(coverage&&!a.bands.some(i=>inView(archive.bands[i],coverage)))continue;
    const left=active.has(a.left)?a.left:0,right=active.has(a.right)?a.right:0;
    if(!left&&!right)continue;
    const v=a.variants.find(r=>current(r,day))??a;
    if(reusable(prior.get('0:'+a.id),v.sourceSha256,v.crossings)){
     territory.push({id:a.id,left,right,hash:v.sourceSha256,crossings:v.crossings});
     continue;
    }
    for(const ref of v.refs){
     const s=findRun(Math.abs(ref));
     if(!s||!Number.isInteger(ref)||!ref)fail('unknown shared run');
     runs.add(s);
    }
    territory.push({id:a.id,left,right,hash:v.sourceSha256,refs:v.refs,crossings:v.crossings});
   }
   return territory;
  }
  const [active,initialRuns,initialVertices,loaded]=await Promise.all([
   ownership,indexed&&readPool(runs),indexed&&readPool(vertices),
   fetchPages([...selectedPages.values()],spec.chunkBase,signal,select)
  ]);
  const territory=[...loaded.values()].flat();
  loaded.clear();
  if(!coverage&&arcIds.size+excluded!==archive.closure.arcCount)fail('incomplete signed edge coverage');
  arcIds.clear();
  const pages=initialRuns||await readPool(runs);
  function walk(refs,visit,indices){
   let prev,last=0;
   for(const ref of refs){
    const id=Math.abs(ref),s=findRun(id),page=pages.get(s.sha256),i=id-s.start;
    if(!page)fail('missing signed run block');
    const a=page.offsets[i],b=page.offsets[i+1];
    if(indices){
     const end=last+b-a-1;
     for(const j of indices)if(j>=last&&j<=end){
      visit(page.refs[ref>0?a+j-last:b-1-(j-last)],j);
     }
     last=end;continue;
    }
    for(let j=0;j<b-a;j++){
     const v=page.refs[ref>0?a+j:b-1-j];
     if(!j&&prev!==undefined){
      if(prev!==v)fail('disconnected run');
     }else visit(v);
     prev=v;
    }
   }
   return last+1;
  }
  function requireVertex(v){
   const s=findVertex(v);
   if(!s)fail('unknown shared vertex');
   vertices.add(s);
  }
  if(!indexed)for(const a of territory)if(a.refs)walk(a.refs,requireVertex);
  const coords=initialVertices||await readPool(vertices);
  // Only the current edge lives in scratch. Never retain a flattened world.
  let scratch=new Float64Array(4096),used=0;
  function copy(v){
   const s=findVertex(v),page=s&&coords.get(s.sha256);
   if(!page)fail('missing signed vertex block');
   const xy=page.xy,j=(v-s.start)*2;
   if(used>=scratch.length){
    const next=new Float64Array(Math.max(scratch.length*2,used+2));next.set(scratch);scratch=next;
   }
   scratch[used++]=xy[j];scratch[used++]=xy[j+1];
  }
  function path(refs,tree){
   // Sizing reads only the origin and four extrema. The write pass still
   // walks every vertex and verifies continuity, including reversed runs.
   if(tree){
    const size=walk(refs,(v,j)=>{used=j*2;copy(v);},[0,tree[0],tree[1],tree[2],tree[3]]);
    if(size*2>scratch.length){
     const next=new Float64Array(size*2);next.set(scratch);scratch=next;
    }
    return scratch.subarray(0,size*2);
   }
   used=0;walk(refs,copy);return scratch.subarray(0,used);
  }
  return {territory,path,active};
 }
 async function layer(id,signal,coverage){
  const g=physical.geometry[id],blocks=await fetchPages(g.bands.filter(b=>inView(b,coverage)).flatMap(b=>b.chunks),spec.physical.chunkBase,signal,rows=>rows.map(([arc,left,right,hash,points,crossings])=>{
   if(points instanceof Float64Array)return [arc,left,right,hash,points,crossings];
   const xy=new Float64Array(points.length*2);
   for(let i=0;i<points.length;i++){
    xy[i*2]=faceCoordinate(points[i][0]);xy[i*2+1]=faceCoordinate(points[i][1]);
   }
   return [arc,left,right,hash,xy,crossings];
  }));
  const seen=new Map();
  for(const rows of blocks.values())for(const [arc,left,right,hash,points,crossings]of rows){
   if(seen.has(arc)&&seen.get(arc).hash!==hash)fail('conflicting physical edge');
   seen.set(arc,{id:arc,left,right,points,crossings,hash});
  }
  return [...seen.values()];
 }
 function interval(day,frame){
  if(!archive.changeDays)return {from:day,to:day};
  let from=physical.from,to=physical.to;
  for(const start of archive.changeDays){
   if(start<=day)from=start;
   else{const d=new Date(start+'T00:00:00Z');d.setUTCDate(d.getUTCDate()-1);to=d.toISOString().slice(0,10);break;}
  }
  return {from:from<frame.from?frame.from:from,to:to>frame.to?frame.to:to};
 }
 const budget=Math.min(profile.cpuBytes,256*1024*1024);
 const loader={
  displayPlan:()=>({addresses}),
  async prepare(day,requested,{physicalNames,signal,camera}){
   signal?.throwIfAborted();
   const frame=physical.frames.find(f=>current(f,day));
   if(!frame||requested.length!==count)fail('missing date or root');
   const wanted=coverageFor(camera);
   const coverage=last&&(!last.world.coverage||wanted&&last.world.coverage[0]<=wanted[0]&&wanted[1]<=last.world.coverage[1])?last.world.coverage:wanted;
   const input={source:spec.sourceDigest,content:resourceKey(frame.geometry),preparation:resourceKey([frame.palette,coverage]),
    context:null,presentation:day};
   const same=last&&!resourceUpdate(last.input,input).prepare;
   if(same&&last.range.from<=day&&day<=last.range.to){
    reused++;
    bindings.set(last.world,{day,active:last.active});return last.world;
   }
   const range=interval(day,frame),keys=roleDependencies(archive,frame);
   if(coverage)keys.geometry+=JSON.stringify(coverage);
   let previous=last?.world;
   if(!last){
    const saved=await (snapshot?.take(keys,day)??readRoleSnapshot(keys,day,budget,storage));
    signal?.throwIfAborted();
    previous=saved?.previous??saved?.world;
    if(saved?.world){
     const {world}=saved,active=saved.active??(await loadOwners()).activeFor(day);
     world.coverage=coverage;
     if(active.size+1===world.territory.length&&world.territory.every(s=>!s.face||active.has(s.face))){
      signal?.throwIfAborted();
      bindings.set(world,{day,active});restored=true;
      last={world,range,input,keys,active,persist:!saved.active||!world.rows.strokes};
      return world;
     }
    }
   }
   const prior=indexEdges(previous);
   // Terrain and dated ownership are independent. Download both through
   // the same byte-limited loader, with no per-layer barriers.
   const territorial=geometry(day,loadOwners(),signal,coverage,prior);
   const layers=roles.slice(1).map((role,i)=>{
    const id=frame.geometry[role],cached=last?.layers?.[i];
    if(cached?.id===id&&coverage===last.world.coverage)return cached.arcs;
    return layer(id,signal,coverage);
   });
   const [{active,territory,path},...natural]=await Promise.all([territorial,...layers]);
   signal?.throwIfAborted();
   if(disposed())throw new DOMException('Source disposed','AbortError');
   const world=bindFaceWorld([territory,...natural],physicalNames,previous,path,prior);
   prepared++;
   world.coverage=coverage;
   if(!coverage&&world.territory.length!==active.size+1)fail('missing active face boundary');
   const visible=coverage?resolver.resolve(world,day):active;
   bindings.set(world,{day,active:visible});
   // Retain incidence only. The world owns all numeric edge ranges.
   const incidence=natural.map((rows,i)=>({id:frame.geometry[roles[i+1]],
    arcs:rows.map(({id,left,right,hash})=>({id,left,right,hash,reuseOnly:true}))}));
   last={world,input,keys,range,active:visible,layers:incidence,persist:true};return world;
  },
  async persist(waitForIdle){
   if(writing)return writing;
   if(!last?.persist||!last.world.rows.strokes||disposed())return false;
   const target=last,{world,keys,range,active}=target;
   async function checkpoint(){
    if(waitForIdle)await waitForIdle(target);
    if(target!==last||disposed()||lifetime.signal.aborted)throw new DOMException('Snapshot superseded','AbortError');
   }
   writing=writeRoleSnapshot(keys,range,world,active,budget,storage,checkpoint);
   try{
    const saved=await writing;
    if(saved)target.persist=false;
    return saved;
   }finally{writing=null;}
  },
  async warmHistory(signal,isMoving){
   const firstSave=performance.now()+1300;
   const stopped=()=>signal.aborted||disposed()||lifetime.signal.aborted;
   async function waitForIdle(target){
    while(target===last&&!stopped()&&(performance.now()<Math.max(firstSave,saveAfter)||isMoving())){
     await new Promise(resolve=>setTimeout(resolve,100));
    }
    signal.throwIfAborted();
   }
   // Retry only a replacement that arrived during this initial warm-up.
   // A failed storage operation must not start an unbounded retry loop.
   while(last?.persist&&!stopped()){
    const target=last;
    await waitForIdle(target);
    if(stopped())return;
    if(target!==last)continue;
    if(!target.world.rows.strokes){
     await new Promise(resolve=>setTimeout(resolve,100));continue;
    }
    await loader.persist(waitForIdle);
    if(target===last)break;
   }
   if(stopped())return;
   if(!preload||!last)return;
   // Keep background work in verified storage. Never retain a second
   // decoded world, or let speculative reads consume all network slots.
   const day=last.input.presentation,frame=physical.frames.find(f=>current(f,day));
   async function warm(pages,base){
    for(const page of pages){
     const id=page.pack?.sha256??page.sha256;
     if(requestedTransfers.has(id))continue;
     signal.throwIfAborted();
     while(performance.now()<quietAfter){
      await new Promise(resolve=>setTimeout(resolve,100));signal.throwIfAborted();
     }
     if(disposed()||lifetime.signal.aborted)return;
     await preload({...page,url:base+page.sha256+'.gz',encoding:'gzip'},signal);
     requestedTransfers.add(id);
    }
   }
   const arcs=archive.bands.flatMap(b=>b.chunks);
   if(last.world.coverage){
    await warm(arcs.filter(p=>!p.deferredAfter||p.deferredAfter>=day),spec.chunkBase);
    await warm([...pools.run,...pools.vertex],spec.chunkBase);
    for(const id of Object.values(frame.geometry))
     await warm(physical.geometry[id].bands.flatMap(b=>b.chunks),spec.physical.chunkBase);
   }
   if(profile.tier==='low'||globalThis.navigator?.connection?.saveData)return;
   quietAfter=Math.max(quietAfter,performance.now()+1200);
   await warm(arcs.filter(p=>p.deferredAfter&&p.deferredAfter<day),spec.chunkBase);
   for(const [id,g] of Object.entries(physical.geometry))if(!Object.values(frame.geometry).includes(id))
    await warm(g.bands.flatMap(b=>b.chunks),spec.physical.chunkBase);
  },
  clear(){lifetime.abort();cache.clear();ownerJob=resolver=last=null;retained=0;},
  noteNavigation(){const now=performance.now();quietAfter=now+300;saveAfter=now+650;},stats:()=>({restored,hits,joins,skipped,prepared,reused,reusedEdges:last?.world.reused??0,pages:cache.size,retained,peakPages,decoded})
 };
 return {loader,ownerResolver};
}
