// One disposable world per origin. Only the immutable preparation result is
// persisted. The active document, paint, owner timeline and GPU stay live.
const file='pandolab-vector-v1.bin',limit=384*1024*1024;
const available=()=>!!globalThis.navigator?.storage?.getDirectory&&!!globalThis.crypto?.subtle;
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
// Only called on a dedicated worker. Bound concurrent copies made by WebCrypto.
async function digestBlocks(count,work){
 let next=0;
 await Promise.all(Array.from({length:Math.min(count,4)},async()=>{
  while(next<count)await work(next++);
 }));
}
export async function readRoleSnapshot(key){
 if(!key||!available())return null;
 let access;
 try{
  const root=await navigator.storage.getDirectory();
  const handle=await root.getFileHandle(file);
  access=await handle.createSyncAccessHandle({mode:'read-only'});
  const size=access.getSize();
  if(size<68||size>limit+32*1024*1024)return null;
  const read=(pos,n)=>{
   const buffer=new Uint8Array(n);
   if(access.read(buffer,{at:pos})!==n)throw Error('Incomplete vector snapshot');
   return buffer.buffer;
  };
  const header=read(0,68),length=new DataView(header).getUint32(64,true);
  if(length>32*1024*1024||length+68>size)return null;
  const decoder=new TextDecoder(),bytesMeta=read(68,length);
  if(await hash(bytesMeta)!==decoder.decode(header.slice(0,64)))throw Error('Invalid snapshot metadata');
  const meta=JSON.parse(decoder.decode(bytesMeta));
  if(meta.layout!==2||meta.key!==key||meta.size>limit||size!==68+length+meta.size)return null;
  const arrays=[],starts=[];let position=68+length;
  for(const {lengths} of meta.chunks){
   starts.push(position);
   for(const n of lengths){
    if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid snapshot extent');
    position+=n*4;
   }
  }
  if(position!==size)throw Error('Invalid snapshot size');
  const blocks=[];
  await digestBlocks(starts.length,async i=>{
   const b=read(starts[i],(starts[i+1]??size)-starts[i]);
   if(await hash(b)!==meta.chunks[i].digest)throw Error('Invalid snapshot block');
   blocks[i]=new Float32Array(b);
  });
  for(const [i,block]of blocks.entries()){
   let pos=0;
   for(const n of meta.chunks[i].lengths){arrays.push(block.subarray(pos,pos+n));pos+=n;}
  }
  const {arena,pageCount,certificate,cells}=meta.data;
  if(arrays.length!==pageCount+cells.length+1)throw Error('Invalid snapshot length');
  arena.pages=arrays.slice(0,pageCount);certificate.slots=arrays[pageCount];
  let bytes=0;cells.forEach((cell,i)=>{cell.rows=arrays[pageCount+1+i];bytes+=cell.rows.byteLength;});
  return {arena,certificate,source:{cells,bytes,segments:bytes/36}};
 }catch(e){if(e.name!=='NotFoundError')console.warn('Ignoring unusable vector snapshot',e);return null;}
 finally{access?.close();}
}
export async function saveRoleSnapshot(key,pages,arena,cert,source){
 if(!key||!available()||!source)return false;
 const {slots,...certificate}=cert;
 const arrays=[...pages,slots,...source.cells.map(c=>c.rows)],size=arrays.reduce((n,a)=>n+a.byteLength,0);
 if(size>limit)return false;
 let stream;
 try{
  const data={arena,pageCount:pages.length,certificate,cells:source.cells.map(({rows,...c})=>c)};
  const chunks=[],blocks=[];
  // Make the storage copy before the Worker transfers the display buffers.
  for(let i=0;i<arrays.length;){
   let end=i,n=0;
   while(end<arrays.length&&n<1024*1024)n+=arrays[end++].length;
   const block=new Float32Array(n),lengths=[];let p=0;
   while(i<end){const a=arrays[i++];block.set(a,p);lengths.push(a.length);p+=a.length;}
   chunks.push({lengths});blocks.push(block);
  }
  const space=await navigator.storage?.estimate?.();
  if(space&&space.quota-space.usage<size*1.25)return false;
  await digestBlocks(blocks.length,async i=>{chunks[i].digest=await hash(blocks[i]);});
  const encoder=new TextEncoder(),meta=encoder.encode(JSON.stringify({layout:2,key,data,chunks,size}));
  if(meta.byteLength>32*1024*1024)return false;
  const header=new Uint8Array(68);
  header.set(encoder.encode(await hash(meta)));
  new DataView(header.buffer).setUint32(64,meta.length,true);
  const root=await navigator.storage.getDirectory();
  const handle=await root.getFileHandle(file,{create:true});
  // Commit only after all blocks have been written. A cancelled write
  // cannot replace a previous complete world.
  stream=await handle.createWritable();
  await stream.write(header);await stream.write(meta);
  for(const block of blocks)await stream.write(block);
  await stream.close();
  return true;
 }catch(e){
  if(stream)await stream.abort().catch(()=>{});
  console.warn('Skipping vector snapshot persistence',e);return false;
 }
}
