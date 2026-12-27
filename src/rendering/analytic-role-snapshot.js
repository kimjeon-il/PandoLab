// One disposable entry for the most recently opened world. File replacement
// commits the metadata, face table and stroke cells together, even across tabs.
const file='pandolab-signed-world.bin',limit=256*1024*1024;
export async function hasRoleSnapshot(storage=globalThis.navigator?.storage){
 if(!storage?.getDirectory)return false;
 try{
  const directory=await storage.getDirectory();
  return (await (await directory.getFileHandle(file)).getFile()).size>68;
 }catch{return false;}
}
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
const encode=value=>new TextEncoder().encode(JSON.stringify(value));
const layout=2;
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
  if(blob.size<68||blob.size>Math.min(limit,budget))return null;
  const read=(a,b)=>blob.slice(a,b).arrayBuffer(),header=await read(0,68);
  const end=68+new DataView(header).getUint32(64,true);
  if(end>=blob.size||end>40*1024*1024)return null;
  const raw=await read(68,end),decoder=new TextDecoder();
  if(await hash(raw)!==decoder.decode(header.slice(0,64)))return null;
  const m=JSON.parse(decoder.decode(raw));
  if(m.layout!==layout)return null;
  const exact=day>=m.from&&day<=m.to&&m.geometry===keys.geometry;
  const body=await read(end,blob.size);
  if(body.byteLength%4||await hash(body)!==m.body)return null;
  const rows=new Float32Array(body,0,m.length);
  if(rows.length<4050*4||rows.length%4||!m.faces.length||m.faces[0]!==0)return null;
  let offset=m.length;
  const cells=m.cells.map(({length,...cell})=>{
   if(!Number.isSafeInteger(length)||length<0||length%9)throw Error('Invalid stroke count');
   const data=new Float32Array(body,offset*4,length);offset+=length;
   return {...cell,rows:data};
  });
  if(offset*4!==body.byteLength)return null;
  const bytes=body.byteLength-rows.byteLength;
  rows.strokes={cells,counts:m.counts,bytes,segments:bytes/36};
  const territory=m.faces.map(face=>({kind:'face',face,faces:face?[face]:[]}));
  const world={rows,edges:m.edges,territory,physical:m.physical,rootCount:4050,rootCols:90,rootRows:45};
  if(!exact)return {previous:world};
  const active=keys.owners===m.owners?new Map(m.chains):null;
  if(active&&(active.size+1!==m.faces.length||m.faces.some(f=>f&&!active.has(f))))return null;
  return {world,active};
 }catch(error){
  if(error.name!=='NotFoundError')console.debug('Ignoring unavailable world cache',error);
  return null;
 }
}
export async function writeRoleSnapshot(keys,range,world,active,budget,storage=globalThis.navigator?.storage){
 const {rows}=world,strokes=rows.strokes;
 if(!storage?.getDirectory||!globalThis.crypto?.subtle||!strokes)return false;
 const size=rows.byteLength+strokes.bytes;
 if(size>Math.min(limit,budget))return false;
 let stream;
 try{
  const dir=await storage.getDirectory();
  const body=new Float32Array(size/4);
  body.set(rows);
  let offset=rows.length;
  const cells=strokes.cells.map(({rows:data,...cell})=>{
   body.set(data,offset);offset+=data.length;return {...cell,length:data.length};
  });
  if(offset!==body.length)return false;
  const meta=encode({layout,...keys,...range,length:rows.length,body:await hash(body),
   edges:world.edges,faces:world.territory.map(x=>x.face),physical:world.physical,chains:[...active],cells,counts:strokes.counts});
  if(68+meta.length+size>Math.min(limit,budget)||68+meta.length>40*1024*1024)return false;
  const header=new Uint8Array(68);header.set(new TextEncoder().encode(await hash(meta)));
  new DataView(header.buffer).setUint32(64,meta.length,true);
  stream=await (await dir.getFileHandle(file,{create:true})).createWritable();
  for(const data of [header,meta,body])await stream.write(data);
  await stream.close();return true;
 }catch(error){
  if(stream)await stream.abort().catch(()=>{});
  console.debug('World cache write unavailable',error);return false;
 }
}
