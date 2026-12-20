// Persist compact mesh transport or stroke GPU input with their spatial index. Views of the same
// backing store (including stroke ranges) share one copy on disk and on read.
const types={Float32Array,Float64Array,Int32Array,Uint32Array,Uint16Array,Uint8Array};
const align=n=>Math.ceil(n/8)*8;
const encoder=new TextEncoder();
async function digest(bytes){
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
}
function preparePacket(key,packet){
  const offsets=new Map();
  let size=0;
  const metadata=encoder.encode(JSON.stringify({key,packet},(field,value)=>{
    if(!ArrayBuffer.isView(value))return value;
    // Spatial order is a permutation of [0, count). Widen on read to keep
    // the CPU and GPU contracts identical to an uncached preparation.
    const narrow=field==='order'&&value instanceof Uint32Array&&value.length<=65536;
    if(narrow)value=new Uint16Array(value);
    const {buffer,byteOffset,length}=value;
    if(!offsets.has(buffer)){offsets.set(buffer,size);size+=align(buffer.byteLength);}
    return {viewType:value.constructor.name,offset:offsets.get(buffer)+byteOffset,length,widen:narrow||undefined};
  }));
  const start=align(4+metadata.length);
  return {key,size:start+size,write(bytes){
    new DataView(bytes.buffer,bytes.byteOffset).setUint32(0,metadata.length,true);
    bytes.set(metadata,4);
    for(const [buffer,offset] of offsets)bytes.set(new Uint8Array(buffer),start+offset);
  }};
}

function decodePreparedPacket(key,buffer){
  const length=new DataView(buffer).getUint32(0,true),start=align(4+length);
  const metadata=new TextDecoder().decode(new Uint8Array(buffer,4,length));
  const entry=JSON.parse(metadata,(_,v)=>{
    if(!v?.viewType)return v;
    if(!Object.hasOwn(types,v.viewType)||!Number.isSafeInteger(v.offset)||v.offset<0||!Number.isSafeInteger(v.length)||v.length<0)
      throw Error('Invalid cached packet view');
    const view=new types[v.viewType](buffer,start+v.offset,v.length);
    return v.widen?new Uint32Array(view):view;
  });
  if(entry.key!==key||!entry.packet)throw Error('Cached packet identity mismatch');
  return entry.packet;
}

// Bump when either GPU packet layout or spatial partition policy changes.
export function preparedPacketKey(kind,sources,slot){
  // strokeId hashes the original bound stroke, including owners and dashes.
  const ids=sources.map(s=>s.strokeId??s.sha256);
  return kind+'/'+(slot??'base')+'/'+ids.join('.');
}
const prefix='/.pandolab/pack-v2/';
const limit=4*1024*1024;
// The URL is the membership directory, so eviction cannot orphan an index.
export function preparedIndex(keys){
  const index=new Map();
  for(const {url} of keys){
    const path=new URL(url).pathname;
    if(!path.startsWith(prefix))continue;
    const rows=path.slice(prefix.length).split('~'),group={url,bytes:0};
    if(rows.length>32)continue;
    const entries=[];
    for(const row of rows){
      const split=row.indexOf('-'),size=Number(row.slice(0,split));
      if(split<1||!Number.isSafeInteger(size)||size<=0||size>64*1024*1024)break;
      entries.push([row.slice(split+1),{group,start:group.bytes,end:group.bytes+size}]);
      group.bytes+=size;
    }
    if(entries.length!==rows.length||(entries.length>1&&group.bytes>limit))continue;
    for(const [key,member] of entries)index.set(key,member);
  }
  return index;
}
export async function readPreparedGroup(store,cache,group){
  const response=await cache.match(group.url);
  if(!response)return null;
  if(Number(response.headers.get('x-pandolab-stored-bytes'))!==group.bytes)
    throw Error('Cached packet size mismatch');
  const buffer=await response.arrayBuffer();
  if(buffer.byteLength!==group.bytes||await digest(buffer)!==response.headers.get('x-packet-hash'))
    throw Error('Cached packet checksum mismatch');
  store.touch(cache,group.url,response.headers);
  return buffer;
}
export function restoreMember(key,buffer,{start,end}){
  return decodePreparedPacket(key,start===0&&end===buffer.byteLength?buffer:buffer.slice(start,end));
}
export async function writePreparedGroups(store,cache,pending,reserve,signal,counters,origin=location.origin){
  let rows=[],size=0;
  async function flush(){
    const release=reserve(size);
    if(!release){counters.skipped=(counters.skipped??0)+rows.length;return;}
    try{
      const url=new URL(prefix+rows.map(row=>row.size+'-'+row.key).join('~'),origin).href;
      const bytes=new Uint8Array(size);
      let start=0;
      for(const row of rows){row.write(bytes.subarray(start));start+=row.size;}
      const hash=await digest(bytes);
      if(signal.aborted)return;
      if(await store.cacheStoredBuffer(cache,url,bytes.buffer,{'x-pandolab-derived':'1','x-packet-hash':hash}))
        counters.writes+=rows.length;
      else counters.errors++;
    }catch{counters.errors++;}
    finally{release();}
  }
  for(const {key,ref,stored} of pending){
    if(signal.aborted)return;
    const packet=ref.deref();
    if(!packet){counters.skipped=(counters.skipped??0)+1;continue;}
    let row;
    try{row=preparePacket(key,stored?{stored,spatial:packet.spatial}:packet);}catch{counters.errors++;continue;}
    if(size&&(size+row.size>limit||rows.length>=32)){await flush();rows=[];size=0;}
    if(signal.aborted)return;
    rows.push(row);size+=row.size;
  }
  if(size&&!signal.aborted)await flush();
}
