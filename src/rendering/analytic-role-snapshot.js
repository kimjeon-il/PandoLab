import {workerAssetUrl} from '../runtime/worker-asset-url.js';
// One OPFS replacement atomically commits the pages and their signed directory.
// Rows are transferred as subviews. Never concatenate a complete world and
// all of its stroke buffers, even temporarily.
const file='pandolab-signed-world.bin',limit=256*1024*1024;
const layout=7,pageBytes=1024*1024,footerBytes=72;
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
const encode=value=>encoder.encode(JSON.stringify(value));
async function footer(blob,budget){
 if(blob.size<=footerBytes||blob.size>Math.min(limit,budget))return null;
 const bytes=await blob.slice(blob.size-footerBytes).arrayBuffer();
 const view=new DataView(bytes),length=view.getUint32(4,true);
 if(view.getUint32(0,true)!==layout||!length||length>pageBytes||length>=blob.size-footerBytes)return null;
 return {end:blob.size-footerBytes-length,sha:decoder.decode(new Uint8Array(bytes,8))};
}
async function openSnapshot(storage,budget){
 if(!storage?.getDirectory||!globalThis.crypto?.subtle)return null;
 try{
  const directory=await storage.getDirectory();
  const blob=await (await directory.getFileHandle(file)).getFile(),info=await footer(blob,budget);
  return info?{blob,info}:null;
 }catch{return null;}
}
const receipt=s=>[s.sha256,s.contentSha256,s.start,s.rowCount];
export function roleDependencies(archive,frame){
 const {vertex,run,owner}=archive.pools;
 // Include partition order: face slots and absolute offsets are positional.
 const geometry=JSON.stringify([layout,vertex.map(receipt),run.map(receipt),
  [...new Map(archive.bands.flatMap(b=>b.chunks.map(s=>[s.sha256,receipt(s)]))).values()],
  frame.geometry,frame.palette]);
 const owners=JSON.stringify(Object.entries(owner).map(([id,s])=>[id,receipt(s)]));
 return {geometry,owners};
}
// Bound read-ahead to three private slices. Settle read failures locally so
// abandoning a corrupt directory never strands rejected promises.
async function* verifiedPages(blob,records,end,needed){
 const queue=[];
 let pos=0;
 for(const [kind,n,sha] of records){
  if(!['rows','edges','faces','physical','chains','cells','strokes'].includes(kind)||
      !Number.isSafeInteger(n)||n<=0||n>pageBytes||pos+n>end)return;
  const start=pos;pos+=n;
  if(!needed(kind))continue;
  const read=blob.slice(start,pos).arrayBuffer().then(async bytes=>{
   if(bytes.byteLength===n&&await hash(bytes)===sha)return bytes;
   bytes.transfer?.(0);
   return null;
  }).catch(()=>null);
  queue.push(read.then(bytes=>({kind,n,bytes})));
  if(queue.length===3)yield await queue.shift();
 }
 if(pos!==end)return;
 while(queue.length)yield await queue.shift();
 yield {kind:'end'};
}
// An early read can overlap Core startup, but consumption is authorized
// only by the effective date, geometry layout and current owner receipts.
export function primeRoleSnapshot(budget,storage=globalThis.navigator?.storage){
 const opened=openSnapshot(storage,budget);
 let stop=null,cancelled=false;
 let job=opened.then(handle=>{
  if(!handle||cancelled)return null;
  if(typeof Worker==='undefined'||storage!==globalThis.navigator?.storage)return readPages(null,null,handle);
  // Hashing and reconstructing 100+ MiB competes with document admission.
  // Only a File handle goes out. The verified typed buffers transfer back.
  return new Promise((resolve,reject)=>{
   const worker=new Worker(workerAssetUrl(new URL('./workers/analytic-role-snapshot-worker.js',import.meta.url)),{type:'module'});
   const timer=setTimeout(()=>finish(null,Error('Snapshot verification timed out')),6000);
   function finish(value,error){
    clearTimeout(timer);worker.terminate();stop=null;
    if(error)reject(error);else resolve(value);
   }
   stop=()=>finish(null);
   worker.onmessage=({data})=>{
    if(data.strokes)data.saved.world.rows.strokes=data.strokes;
    finish(data.saved);
   };
   worker.onerror=event=>{event.preventDefault();finish(null,Error(event.message));};
   worker.onmessageerror=()=>finish(null,Error('Invalid snapshot response'));
   try{worker.postMessage(handle);}catch(error){finish(null,error);}
  });
 }).catch(error=>{console.debug('Snapshot unavailable, reading signed pages',error);return null;});
 return {
  available:opened.then(Boolean),
  take(keys,day){
   if(!job)return null;
   const current=job;job=null;
   return current.then(async saved=>{
    if(!saved?.world)return saved;
    const {meta,world}=saved;
    if(day<meta.from||day>meta.to||meta.geometry!==await hash(encoder.encode(keys.geometry))){
     delete world.rows.strokes;
     return {previous:{rows:world.rows,edges:world.edges}};
    }
    return {world,active:meta.owners===await hash(encoder.encode(keys.owners))?saved.active:null};
   });
  },
  clear(){cancelled=true;stop?.();job=null;}
 };
}
export function readRoleSnapshot(keys,day,budget,storage=globalThis.navigator?.storage){
 return readPages(keys,day,openSnapshot(storage,budget));
}
export async function readPages(keys,day,opened){
 try{
  const handle=await opened;
  if(!handle)return null;
  const {blob,info}=handle;
  const raw=await blob.slice(info.end,blob.size-footerBytes).arrayBuffer();
  if(await hash(raw)!==info.sha)return null;
  const m=JSON.parse(decoder.decode(raw));
  if(m.layout!==layout||typeof m.from!=='string'||typeof m.to!=='string'||m.from>m.to||!Number.isSafeInteger(m.length)||m.length<4050*4||m.length%4||
     !Number.isSafeInteger(m.bytes)||m.bytes<0||m.bytes%36||m.length*4+m.bytes>info.end)return null;
  let exact=!keys||day>=m.from&&day<=m.to&&m.geometry===await hash(encoder.encode(keys.geometry));
  const restoreOwners=!keys||exact&&m.owners===await hash(encoder.encode(keys.owners));
  const rows=new Float32Array(m.length),edges=[],territory=[],physical=[],cells=[],damaged=[];
  let active=restoreOwners?new Map():null,strokes=exact,complete=false;
  let rowOffset=0,cellBytes=0,cellIndex=0,cellOffset=0,received=0;
  const needed=kind=>kind==='rows'||kind==='edges'||exact&&(
   kind==='chains'?!!active:kind==='cells'||kind==='strokes'?strokes:true);
  for await(const {kind,n,bytes} of verifiedPages(blob,m.pages,info.end,needed)){
   if(kind==='end'){complete=true;break;}
   if(!needed(kind)){bytes?.transfer?.(0);continue;}
   if(!bytes){
    if(kind==='rows'){
     damaged.push([rowOffset/16,(rowOffset+n)/16]);
     rowOffset+=n;exact=false;
    }else if(kind==='chains')active=null;
    else if(kind==='cells'||kind==='strokes'){strokes=false;cells.length=0;}
    else if(kind!=='edges')exact=false;
    continue;
   }
   if(kind==='rows'){
    if(n%4||rowOffset+n>rows.byteLength)return null;
    new Uint8Array(rows.buffer,rowOffset,n).set(new Uint8Array(bytes));
    rowOffset+=n;
    // Release the private slice now. Waiting for GC can retain a second
    // world across a rapid reload even though only one page is in use.
    bytes.transfer?.(0);
   }else if(kind==='strokes'){
    if(n%4||received+n>m.bytes)return null;
    received+=n;
    // A cell can cross any number of page boundaries.
    for(let start=0;start<n;){
     const target=cells[cellIndex]?.rows;
     if(!target)return null;
     const count=Math.min(target.byteLength-cellOffset,n-start);
     new Uint8Array(target.buffer,cellOffset,count).set(new Uint8Array(bytes,start,count));
     start+=count;cellOffset+=count;
     if(cellOffset===target.byteLength){cellIndex++;cellOffset=0;}
    }
    bytes.transfer?.(0);
   }else{
    const list=JSON.parse(decoder.decode(bytes));
    if(!Array.isArray(list))return null;
    if(kind==='edges')edges.push(...list);
    else if(kind==='physical')physical.push(...list);
    else if(kind==='faces')for(const face of list)territory.push({kind:'face',face,faces:face?[face]:[]});
    else if(kind==='chains'){
     if(active)for(const [face,chain] of list)active.set(face,chain);
    }else if(kind==='cells'){
     for(const {length,...cell} of list){
      if(!Number.isSafeInteger(length)||length<=0||length%9||(cellBytes+=length*4)>m.bytes)return null;
      cells.push({...cell,rows:new Float32Array(length)});
     }
    }else return null;
   }
  }
  if(!complete||rowOffset!==rows.byteLength)return null;
  // Only previously verified signed edges may be copied into a rebuilt
  // world. Never expose a partial row buffer as a drawable or pickable map.
  if(!exact){
   const intact=damaged.length?edges.filter(([,first,,end])=>!damaged.some(([lo,hi])=>first<hi&&lo<end)):edges;
   return {previous:{rows,edges:intact}};
  }
  if(territory[0]?.face!==0)return null;
  if(active&&(active.size+1!==territory.length||territory.some(({face})=>face&&!active.has(face))))return null;
  if(strokes){
   if(received!==m.bytes||cellBytes!==m.bytes||cellIndex!==cells.length||cellOffset)return null;
   rows.strokes={cells,counts:m.counts,bytes:m.bytes,segments:m.bytes/36};
  }
  return {world:{rows,edges,territory,physical,rootCount:4050,rootCols:90,rootRows:45},active,...(!keys?{meta:m}:{})};
 }catch(error){
  if(error.name!=='NotFoundError')console.debug('Ignoring unavailable world cache',error);
  return null;
 }
}
export async function writeRoleSnapshot(keys,range,world,active,budget,storage=globalThis.navigator?.storage,checkpoint){
 const {rows}=world,strokes=rows.strokes;
 if(!storage?.getDirectory||!globalThis.crypto?.subtle||!strokes)return false;
 const max=Math.min(limit,budget);
 if(rows.byteLength+strokes.bytes+footerBytes>max)return false;
 let stream;
 try{
  const dir=await storage.getDirectory(),pages=[];
  await checkpoint?.();
  stream=await (await dir.getFileHandle(file,{create:true})).createWritable();
  await checkpoint?.();
  let total=footerBytes;
  async function page(kind,data){
   if(!data.byteLength||data.byteLength>pageBytes||(total+=data.byteLength)>max)throw Error('Snapshot page exceeds budget');
   pages.push([kind,data.byteLength,await hash(data)]);
   await checkpoint?.();
   await stream.write(data);
   // Pause before encoding or packing the next page, not after it.
   await checkpoint?.();
  }
  async function records(kind,list,project){
   let chunk=[];
   for(const item of list){
    chunk.push(project?project(item):item);
    if(chunk.length===2048){await page(kind,encode(chunk));chunk=[];}
   }
   if(chunk.length)await page(kind,encode(chunk));
  }
  for(let i=0;i<rows.length;i+=pageBytes/4)await page('rows',rows.subarray(i,i+pageBytes/4));
  await records('edges',world.edges);
  await records('faces',world.territory,x=>x.face);
  await records('physical',world.physical);
  await records('chains',active);
  await records('cells',strokes.cells,({rows:data,...cell})=>({...cell,length:data.length}));
  let pending,used=0,left=strokes.bytes;
  for(const {rows:data} of strokes.cells){
   if(!data.length||data.length%9||data.byteLength>left)throw Error('Invalid stroke count');
   for(let i=0;i<data.byteLength;){
    pending??=new Uint8Array(Math.min(pageBytes,left));
    const n=Math.min(pending.length-used,data.byteLength-i);
    pending.set(new Uint8Array(data.buffer,data.byteOffset+i,n),used);
    i+=n;used+=n;left-=n;
    if(used===pending.length){await page('strokes',pending);pending=null;used=0;}
   }
  }
  if(left!==0||used)throw Error('Incomplete world strokes');
  const meta=encode({layout,geometry:await hash(encoder.encode(keys.geometry)),owners:await hash(encoder.encode(keys.owners)),
   ...range,length:rows.length,bytes:strokes.bytes,counts:strokes.counts,pages});
  if(meta.length>pageBytes||total+meta.length>max){await stream.abort();return false;}
  const tail=new Uint8Array(footerBytes),view=new DataView(tail.buffer);
  view.setUint32(0,layout,true);view.setUint32(4,meta.length,true);
  tail.set(encoder.encode(await hash(meta)),8);
  await checkpoint?.();
  await stream.write(meta);await stream.write(tail);
  await checkpoint?.();
  await stream.close();return true;
 }catch(error){
  if(stream?.abort)await stream.abort().catch(()=>{});
  if(error.name!=='AbortError')console.debug('World cache write unavailable',error);
  return false;
 }
}
