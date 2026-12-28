// One OPFS replacement atomically commits the pages and their signed directory.
// Rows are transferred as subviews. Never concatenate a complete world and
// all of its stroke buffers, even temporarily.
const file='pandolab-signed-world.bin',limit=256*1024*1024;
const layout=4,pageBytes=1024*1024,footerBytes=72;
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
export async function hasRoleSnapshot(storage=globalThis.navigator?.storage){
 if(!storage?.getDirectory)return false;
 try{
  const directory=await storage.getDirectory();
  return !!await footer(await (await directory.getFileHandle(file)).getFile(),limit);
 }catch{return false;}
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
export async function readRoleSnapshot(keys,day,budget,storage=globalThis.navigator?.storage){
 if(!storage?.getDirectory||!globalThis.crypto?.subtle)return null;
 try{
  const dir=await storage.getDirectory(),blob=await (await dir.getFileHandle(file)).getFile();
  const info=await footer(blob,budget);
  if(!info)return null;
  const raw=await blob.slice(info.end,blob.size-footerBytes).arrayBuffer();
  if(await hash(raw)!==info.sha)return null;
  const m=JSON.parse(decoder.decode(raw));
  if(m.layout!==layout||!Number.isSafeInteger(m.length)||m.length<4050*4||m.length%4||
     !Number.isSafeInteger(m.bytes)||m.bytes<0||m.bytes%36||m.length*4+m.bytes>info.end)return null;
  const exact=day>=m.from&&day<=m.to&&m.geometry===await hash(encoder.encode(keys.geometry));
  const restoreOwners=exact&&m.owners===await hash(encoder.encode(keys.owners));
  const rows=new Float32Array(m.length),edges=[],territory=[],physical=[],cells=[],active=restoreOwners?new Map():null;
  let pos=0,rowOffset=0,cellBytes=0,cellIndex=0,cellOffset=0,received=0;
  for(const [kind,n,sha] of m.pages){
   if(!Number.isSafeInteger(n)||n<=0||n>pageBytes||pos+n>info.end)return null;
   const bytes=await blob.slice(pos,pos+n).arrayBuffer();pos+=n;
   if(bytes.byteLength!==n||await hash(bytes)!==sha)return null;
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
    if(!exact){bytes.transfer?.(0);continue;}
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
    // A different frame can only reuse the signed edge ranges.
    if(!exact&&kind!=='edges')continue;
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
  if(pos!==info.end||rowOffset!==rows.byteLength||received!==m.bytes)return null;
  if(!exact)return {previous:{rows,edges}};
  if(cellBytes!==m.bytes||cellIndex!==cells.length||cellOffset||territory[0]?.face!==0)return null;
  if(active&&(active.size+1!==territory.length||territory.some(({face})=>face&&!active.has(face))))return null;
  rows.strokes={cells,counts:m.counts,bytes:m.bytes,segments:m.bytes/36};
  return {world:{rows,edges,territory,physical,rootCount:4050,rootCols:90,rootRows:45},active};
 }catch(error){
  if(error.name!=='NotFoundError')console.debug('Ignoring unavailable world cache',error);
  return null;
 }
}
export async function writeRoleSnapshot(keys,range,world,active,budget,storage=globalThis.navigator?.storage){
 const {rows}=world,strokes=rows.strokes;
 if(!storage?.getDirectory||!globalThis.crypto?.subtle||!strokes)return false;
 const max=Math.min(limit,budget);
 if(rows.byteLength+strokes.bytes+footerBytes>max)return false;
 let stream;
 try{
  const dir=await storage.getDirectory(),pages=[];
  stream=await (await dir.getFileHandle(file,{create:true})).createWritable();
  let total=footerBytes;
  async function page(kind,data){
   if(!data.byteLength||data.byteLength>pageBytes||(total+=data.byteLength)>max)throw Error('Snapshot page exceeds budget');
   pages.push([kind,data.byteLength,await hash(data)]);
   await stream.write(data);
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
  await stream.write(meta);await stream.write(tail);
  await stream.close();return true;
 }catch(error){
  if(stream?.abort)await stream.abort().catch(()=>{});
  console.debug('World cache write unavailable',error);return false;
 }
}
