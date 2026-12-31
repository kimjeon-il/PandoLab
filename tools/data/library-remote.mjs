import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {open,lstat,link,unlink,statfs} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {archiveChunkBytes,decodeLibraryArchiveBytes} from './library-archive.mjs';
import {containedPath,contentHash} from './library-content.mjs';

import {channel} from 'node:diagnostics_channel';
export const libraryTransfers=channel('pando.library.transfers');

const schema='pando-remote-file-v1';
const digest=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const identity=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/');

// Synchronous library preparation reads only selected ranges of public assets.
// Verify the decoded member even when a proxy serves a cached range.
function download(tag,id,start,length){
  if(!/^library-data-[0-9a-f]{12}$/.test(tag)||!digest(id))throw Error('Invalid release asset');
  const url='https://github.com/kimjeon-il/PandoLab-Data/releases/download/'+tag+'/'+id;
  const args=['-fsSL','--proto','=https','--proto-redir','=https','--max-time','180','--retry','2'];
  if(length!==undefined)args.push('--range',start+'-'+(start+length-1));
  const bytes=execFileSync('curl',[...args,url],{maxBuffer:(length??128*1024**2)+1024});
  libraryTransfers.publish({tag,id,start,bytes:bytes.length});
  return bytes;
}

export function publicCatalog({tag,object,revision},get=download){
  const compressed=get(tag,object);
  if(contentHash(compressed)!==object)throw Error('Catalog digest mismatch');
  const catalog=JSON.parse(gunzipSync(compressed,{maxOutputLength:64*1024**2}));
  if(catalog.schema!=='pando-public-data-v1'||catalog.revision!==revision||!catalog.files)
    throw Error('Wrong library edition');
  const packs=new Map();
  function prefetch(paths){
    const counts=new Map();
    for(const path of paths){
      const id=catalog.files[path]?.object;
      if(id)counts.set(id,(counts.get(id)??0)+1);
    }
    for(const [id,n] of counts)if(n>=16&&!packs.has(id)){
      const bytes=get(tag,id);
      if(contentHash(bytes)!==id)throw Error('Invalid public pack digest');
      if(packs.size>=3)packs.delete(packs.keys().next().value);
      packs.set(id,bytes);
    }
  }
  function read(path){
    if(!Object.hasOwn(catalog.files,path))throw Error('Missing library asset: '+path);
    const {offset,length,object,encoding,bytes,sha256}=catalog.files[path];
    if(![offset,length,bytes].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=128*1024**2)||
        !digest(object)||!digest(sha256)||!['identity','gzip'].includes(encoding))
      throw Error('Invalid library asset: '+path);
    const part=length?(packs.get(object)?.subarray(offset,offset+length)??get(tag,object,offset,length)):Buffer.alloc(0);
    if(part.length!==length)throw Error('Unexpected library range: '+path);
    return decodeLibraryArchiveBytes(part,{stored:path,encoding,bytes,sha256});
  }
  function location(path){
    if(!Object.hasOwn(catalog.files,path))throw Error('Missing library asset: '+path);
    return {...catalog.files[path],tag};
  }
  return {read,prefetch,location,decode:entry=>decodeLibraryArchiveBytes(read(entry.stored),entry,{readStored:read})};
}

// Only reviewed public inputs belong here. No repository or visibility changes.
export async function libraryReleaseStore(releaseId,{writable=false}={}){
  const repository='kimjeon-il/PandoLab-Data';
  if(!Number.isSafeInteger(releaseId)||releaseId<=0)throw Error('Expected a numeric release ID');
  const token=process.env.GH_TOKEN||(writable?execFileSync('gh',['auth','token','--hostname','github.com'],{encoding:'utf8'}).trim():null);
  const api='https://api.github.com/repos/'+repository;
  const release='/releases/'+releaseId;
  async function request(url,options={}){
    const response=await fetch(url,{...options,signal:AbortSignal.timeout(600000),
      headers:{...(token?{Authorization:'Bearer '+token}:{}),Accept:'application/vnd.github+json',...options.headers}});
    if(!response.ok)throw Error('GitHub release request failed: HTTP '+response.status);
    return response;
  }
  const info=await (await request(api+release,{redirect:'error'})).json();
  if(!info.tag_name.startsWith('library-data-')||(writable&&!info.draft))
    throw Error('Uploads require a library data draft');
  if(!info.draft&&!writable){
    if(!/^library-data-[a-z0-9-]+$/.test(info.tag_name))throw Error('Invalid library release tag');
    return {read(id,limit){
      if(!digest(id))throw Error('Invalid release object');
      return execFileSync('curl',['-fsSL','--proto','=https','--proto-redir','=https','--max-time','300',
        'https://github.com/'+repository+'/releases/download/'+info.tag_name+'/'+id],{maxBuffer:limit+1});
    }};
  }
  const assets=new Map();
  for(let page=1;page<=10;page++){
    const items=await (await request(api+release+'/assets?per_page=100&page='+page)).json();
    for(const item of items)assets.set(item.name,item);
    if(items.length<100)break;
  }
  return {
    async putIfAbsent(id,data){
      if(!digest(id)||contentHash(data)!==id)throw Error('Invalid upload identity');
      if(assets.has(id))return;
      if(assets.size>=1000)throw Error('Release asset limit reached');
      if(!writable)throw Error('Read-only library release');
      const target='https://uploads.github.com/repos/'+repository+release+'/assets?name='+id;
      const response=await request(target,{method:'POST',redirect:'error',headers:{'Content-Type':'application/octet-stream'},body:data});
      const item=await response.json();
      if(item.name!==id||item.size!==data.length||item.state!=='uploaded')throw Error('Incomplete release upload');
      assets.set(id,item);
    },
    async read(id,limit){
      const item=assets.get(id);
      if(!item||!Number.isSafeInteger(item.id)||item.size>limit||item.state!=='uploaded')
        throw Error('Missing or oversized release asset: '+id);
      const response=await request(api+'/releases/assets/'+item.id,{headers:{Accept:'application/octet-stream'}});
      const data=Buffer.allocUnsafe(item.size);
      let offset=0;
      for await(const chunk of response.body){
        if(offset+chunk.length>data.length)throw Error('Oversized release response');
        data.set(chunk,offset);
        offset+=chunk.length;
      }
      if(offset!==data.length)throw Error('Incomplete release response');
      return data;
    }
  };
}

async function readObject(store,id,limit){
  if(!digest(id))throw Error('Invalid remote object hash');
  const data=await store.read(id,limit);
  if(!Buffer.isBuffer(data)||data.length>limit||contentHash(data)!==id)
    throw Error('Remote object failed verification: '+id);
  return data;
}

async function storeObject(store,data){
  const id=contentHash(data);
  await store.putIfAbsent(id,data);
  await readObject(store,id,data.length);
  return id;
}

// A file is addressable only after every part and the descriptor have been
// read back. The caller publishes the returned reference in its own scope.
export async function archiveRemoteFile(store,base,logical){
  const path=containedPath(base,logical);
  const before=await lstat(path,{bigint:true});
  if(!before.isFile()||before.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid original');
  const source=await open(path,'r');
  try{
    const check=async()=>{
      if(identity(before)!==identity(await source.stat({bigint:true}))||
         identity(before)!==identity(await lstat(containedPath(base,logical),{bigint:true})))
        throw Error('Original changed during transfer: '+logical);
    };
    await check();
    const bytes=Number(before.size),hash=createHash('sha256'),parts=[];
    const batch=new Map();
    async function flush(){
      const jobs=await Promise.allSettled([...batch.values()].map(data=>storeObject(store,data)));
      batch.clear();
      for(const job of jobs)if(job.status==='rejected')throw job.reason;
    }
    for(let offset=0;offset<bytes;offset+=archiveChunkBytes){
      const data=Buffer.allocUnsafe(Math.min(archiveChunkBytes,bytes-offset));
      for(let at=0;at<data.length;){
        const {bytesRead}=await source.read(data,at,data.length-at,offset+at);
        if(!bytesRead)throw Error('Truncated original: '+logical);
        at+=bytesRead;
      }
      hash.update(data);
      const id=contentHash(data);
      parts.push(id);
      batch.set(id,data);
      if(batch.size===4)await flush();
    }
    await flush();
    await check();
    const sha256=hash.digest('hex');
    const descriptor=Buffer.from(JSON.stringify({schema,bytes,sha256,parts}));
    if(descriptor.length>1024**2)throw Error('Remote descriptor exceeds limit');
    const object=await storeObject(store,descriptor);
    await check();
    return {object,bytes,sha256};
  }finally{await source.close();}
}

// Consumers must keep output unpublished until the complete hash passes.
export async function readRemoteFile(store,{object,bytes,sha256},write){
  const file=JSON.parse(await readObject(store,object,1024**2));
  if(file.schema!==schema||!Number.isSafeInteger(bytes)||bytes<0||file.bytes!==bytes||
     !digest(sha256)||file.sha256!==sha256||!Array.isArray(file.parts)||
     file.parts.length!==Math.ceil(bytes/archiveChunkBytes))throw Error('Invalid remote file descriptor');
  const hash=createHash('sha256');
  let remaining=bytes;
  for(const id of file.parts){
    const length=Math.min(remaining,archiveChunkBytes);
    const part=await readObject(store,id,length);
    if(part.length!==length)throw Error('Truncated remote part');
    hash.update(part);
    await write(part);
    remaining-=length;
  }
  if(remaining||hash.digest('hex')!==sha256)throw Error('Remote file failed verification');
}

export async function restoreRemoteFile(store,ref,base,logical){
  const output=containedPath(base,logical);
  if(ref.bytes>=1024**3){
    const disk=await statfs(dirname(output));
    if(disk.bavail*disk.bsize<ref.bytes+5*1024**3)throw Error('Remote restore requires 5 GiB headroom');
  }
  const part=join(dirname(output),'.restore-'+randomUUID());
  const handle=await open(part,'wx',0o600);
  try{
    try{
      await readRemoteFile(store,ref,async data=>{await handle.writeFile(data);});
      await handle.sync();
    }finally{await handle.close();}
    // Atomic, no overwrite, even if a writer created the target during download.
    await link(part,containedPath(base,logical));
  }finally{await unlink(part);}
}
