import {decodeStoredBuffer} from './asset-decompression.js';
// The data archive owns byte identity; viewer paths are only logical names.
const HEX = /^[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{40}$/;
const SAFE = /^(?:assets\/data|archive\/blobs)\/[A-Za-z0-9._/-]+$/;
const validPath = value => SAFE.test(value) && !value.split('/').some(part => !part || part === '.' || part === '..');

// Pages may store large JSON catalogs as immutable gzip files. Their logical
// paths and decoded bytes remain identical to the pinned library edition.
export function validatePackedRuntimeData(entries) {
  if(!entries||typeof entries!=='object'||Array.isArray(entries))throw new TypeError('Invalid packed runtime catalogs');
  for(const [path,entry] of Object.entries(entries)) {
    if(!validPath(path)||!path.startsWith('assets/data/')||!path.endsWith('.json')||
       !HEX.test(entry?.sha256||'')||!HEX.test(entry?.decodedSha256||'')||
       entry.url!==path+'.'+entry.sha256+'.gz'||!Number.isSafeInteger(entry.bytes)||entry.bytes<=0||
       !Number.isSafeInteger(entry.decodedBytes)||entry.decodedBytes<=entry.bytes)
      throw new TypeError('Invalid packed runtime catalog: '+path);
  }
  return entries;
}
async function verifyPackedBytes(bytes,size,expected,label) {
  if(bytes.byteLength!==size)throw new Error('Packed runtime catalog length mismatch: '+label);
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  if(Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('')!==expected)
    throw new Error('Packed runtime catalog hash mismatch: '+label);
}
function packedRuntimeFetch(entries,fetchFn) {
  validatePackedRuntimeData(entries);
  return async(input,init={})=>{
    const request=input instanceof Request?input:null;
    const url=new URL(request?.url??input,globalThis.location?.href);
    const marker=url.pathname.lastIndexOf('/assets/data/');
    if(marker<0||(globalThis.location?.origin&&url.origin!==globalThis.location.origin))return fetchFn(input,init);
    const path=decodeURIComponent(url.pathname.slice(marker+1)),entry=entries[path];
    if(!entry||!Object.hasOwn(entries,path))return fetchFn(input,init);
    const headers=new Headers(init.headers??request?.headers);
    if(headers.has('Range'))throw new Error('Packed runtime catalogs require a full request');
    const direct=new URL(url);direct.pathname=url.pathname.slice(0,marker+1)+entry.url;
    direct.search='';direct.hash='';
    const response=await fetchFn(direct.href,{signal:init.signal??request?.signal,cache:init.cache});
    if(!response.ok)return response;
    const stored=await response.arrayBuffer();
    await verifyPackedBytes(stored,entry.bytes,entry.sha256,path);
    const {buffer:decoded}=await decodeStoredBuffer(stored,{encoding:'gzip',decodedBytes:entry.decodedBytes},'startup',path,path,init.signal??request?.signal);
    await verifyPackedBytes(decoded,entry.decodedBytes,entry.decodedSha256,path);
    return new Response(decoded,{headers:{'Content-Type':'application/json','Content-Length':String(decoded.byteLength)}});
  };
}

export function validateExternalRuntimeData(value) {
  if (!value || !REVISION.test(value.revision || '') || !value.files || typeof value.files !== 'object')
    throw new TypeError('Invalid external runtime data identity');
  for (const [path, entry] of Object.entries(value.files)) {
    if (!validPath(path) || !path.startsWith('assets/data/') || !validPath(entry?.stored || '')
        || !['identity', 'gzip'].includes(entry.encoding) || !HEX.test(entry.sha256 || '')
        || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0)
      throw new TypeError('Invalid external runtime data entry: ' + path);
    if (entry.segments && (!Array.isArray(entry.segments) || entry.encoding !== 'identity'
        || entry.segments.some(part => !Number.isSafeInteger(part.offset) || part.offset < 0
          || !Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.offset + part.bytes > entry.bytes
          || !HEX.test(part.sha256 || '')))) throw new TypeError('Invalid external data segments: ' + path);
  }
  return value;
}

export async function fetchReleaseRange(location,fetchFn,signal,segment=null){
  if(location.blocks){
    const {blocks,baseline,bytes,sha256}=location;
    if(segment||!Number.isSafeInteger(bytes)||bytes<1||bytes>128*1024**2||!Array.isArray(blocks)||
       !blocks.length||blocks.length>4096||baseline?.blocks)throw Error('Invalid world manifest layout');
    const original=baseline?new Uint8Array(await fetchReleaseRange(baseline,fetchFn,signal)):null;
    const output=new Uint8Array(bytes);
    let cursor=0;
    for(const b of blocks){
      if(b.blocks||!Number.isSafeInteger(b.bytes)||b.bytes<=0||cursor+b.bytes>bytes)throw Error('Invalid world manifest span');
      if(b.original&&(!original||!Number.isSafeInteger(b.start)||b.start<0))throw Error('Invalid manifest offset');
      const part=b.original?original.subarray(b.start,b.start+b.bytes):new Uint8Array(await fetchReleaseRange(b,fetchFn,signal));
      if(b.original)await verifyPackedBytes(part,b.bytes,b.sha256,'manifest block');
      output.set(part,cursor);cursor+=b.bytes;
    }
    if(cursor!==bytes)throw Error('Incomplete world manifest');
    await verifyPackedBytes(output,bytes,sha256,'world manifest');
    return output.buffer;
  }
  const {tag,object,offset,length,encoding,bytes,sha256}=location;
  if(!/^library-data-(?:[a-f0-9]{12}|[a-f0-9]{40})$/.test(tag)||!HEX.test(object)||!HEX.test(sha256)||
     ![offset,length,bytes].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=128*1024**2)||
     !['identity','gzip'].includes(encoding))throw Error('Invalid release range');
  const first=offset+(segment?.offset??0),size=segment?.bytes??length;
  const url='https://github.com/kimjeon-il/PandoLab-Data/releases/download/'+tag+'/'+object;
  if(!size&&bytes===0)return new ArrayBuffer(0);
  const response=await fetchFn(url,{credentials:'omit',signal,headers:{Range:'bytes='+first+'-'+(first+size-1)}});
  if(response.status!==206)throw Error('Expected a partial release response');
  let data=await response.arrayBuffer();
  if(data.byteLength!==size)throw Error('Unexpected release range length');
  if(encoding==='gzip')data=(await decodeStoredBuffer(data,{encoding:'gzip',decodedBytes:bytes},'startup',object,object,signal)).buffer;
  await verifyPackedBytes(data,segment?.bytes??bytes,segment?.sha256??sha256,object);
  return data;
}

/** Fetch and verify one logical runtime asset from a single immutable archive. */
export function createExternalRuntimeDataFetch({ meta, fetchFn = globalThis.fetch } = {}) {
  if(meta?.publication)return publishedFetch(meta.publication,fetchFn);
  const external = meta?.externalRuntimeData;
  if (!external) return meta?.packedRuntimeData?packedRuntimeFetch(meta.packedRuntimeData,fetchFn):fetchFn;
  validateExternalRuntimeData(external);
  return async function fetchRuntimeData(input, init = {}) {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : input, globalThis.location?.href);
    if (globalThis.location?.origin && url.origin !== globalThis.location.origin) return fetchFn(input, init);
    const marker = url.pathname.lastIndexOf('/assets/data/');
    if (marker < 0) return fetchFn(input, init);
    const logical = decodeURIComponent(url.pathname.slice(marker + 1));
    const entry = external.files[logical];
    // The generated project manifest is part of the viewer bootstrap, not the archive.
    if (!entry && /^assets\/data\/projects\/[a-z0-9-]+\/manifest\.json$/.test(logical)) return fetchFn(input, init);
    // Code-generated display receipts ship with this Viewer, not the archive.
    if (!entry&&/^assets\/data\/globe-preview\/(?:[a-z-]+\/)*sha256-[a-f0-9]{64}\.bin\.gz$/.test(logical))return fetchFn(input,init);
    if (!entry) throw new Error('Missing pinned external runtime data: ' + logical);
    const headers = new Headers(init.headers || request?.headers);
    const range = headers.get('Range'), match = range && /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = Number(match?.[1]), end = Number(match?.[2]);
    if (range && (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= entry.bytes))
      throw new RangeError('Invalid external runtime data range: ' + logical);
    const segment=entry.location.encoding==='identity'&&range&&entry.segments?.find(part=>part.offset<=start&&part.offset+part.bytes>end);
    let bytes=await fetchReleaseRange(entry.location,fetchFn,init.signal??request?.signal,segment);
    if (!segment && entry.encoding === 'gzip') {
      if (typeof DecompressionStream !== 'function') throw new Error('External archive gzip decoding is unavailable');
      bytes = (await decodeStoredBuffer(bytes,{encoding:'gzip',decodedBytes:entry.bytes},'startup',logical,logical,init.signal??request?.signal)).buffer;
    }
    const expected = segment || entry;
    if (bytes.byteLength !== expected.bytes) throw new Error('External runtime data length mismatch: ' + logical);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== expected.sha256) throw new Error('External runtime data hash mismatch: ' + logical);
    if (!range) return new Response(bytes, { status: 200, headers: { 'Content-Length': String(bytes.byteLength) } });
    const offset = segment?.offset || 0;
    return new Response(bytes.slice(start - offset, end - offset + 1), { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${entry.bytes}`, 'Content-Length': String(end - start + 1),
    } });
  };
}

// The deployable app fixes the channel. A session fixes one manifest, including
// Workers started after a subsequent publication or restoration.
const publicationRoot='https://github.com/kimjeon-il/PandoLab-Data/releases/download/library-data-channels-v1/';
export async function publishedPointer(fetchFn=globalThis.fetch,signal){
  const endpoint='https://api.github.com/repos/kimjeon-il/PandoLab-Data/releases/499295198/assets?per_page=100';
  let latest=null;
  for(let page=1;;page++){
    const timeout=AbortSignal.timeout(10000);
    const response=await fetchFn(endpoint+'&page='+page,{cache:'no-store',credentials:'omit',
      signal:signal?AbortSignal.any([signal,timeout]):timeout});
    if(!response.ok)throw Error('Map pointer HTTP '+response.status);
    const assets=await response.json();
    for(const item of assets){
      if(!/^map-pointer-[1-9][0-9]*$/.test(item.name))continue;
      const pointer=JSON.parse(item.label);
      if(item.state!=='uploaded'||pointer.format!==1||!Number.isSafeInteger(pointer.generation)||
        item.name!=='map-pointer-'+pointer.generation||!REVISION.test(pointer.release)||!HEX.test(pointer.sha256))
        throw Error('Invalid map pointer');
      if(!latest||pointer.generation>latest.generation)latest=pointer;
    }
    if(assets.length<100)break;
  }
  if(!latest)throw Error('Missing published map');
  return latest;
}

export async function openPublishedMap(meta,{fetchFn=globalThis.fetch,signal,pointer,allowFallback=false}={}){
  if(!meta.mapChannel||meta.publication)return meta;
  // Workers must never independently choose a different release.
  if(pointer)return readPublication(meta,pointer,fetchFn,signal);
  const key='pandolab:verified-map:'+meta.assetRevision;
  let previous;
  if(allowFallback){
    try{previous=JSON.parse(globalThis.localStorage.getItem(key));}
    catch(error){console.debug('저장된 지도 판본을 읽지 못했습니다.',error);}
  }
  // Overlap the immutable manifest read with the latest generation check.
  // Do not adopt a speculative release until the pointer agrees or fails.
  const prior=previous&&REVISION.test(previous.release)&&HEX.test(previous.sha256)
    ?readPublication(meta,previous,fetchFn,signal).then(session=>({session}),error=>({error})):null;
  async function readPrevious(){
    const result=await prior;
    signal?.throwIfAborted();
    if(result.error)throw result.error;
    return result.session;
  }
  try{
    const current=await publishedPointer(fetchFn,signal);
    if(previous?.generation>current.generation)throw Error('이전 게시 응답입니다.');
    const session=prior&&current.release===previous.release&&current.sha256===previous.sha256
      ?await readPrevious():await readPublication(meta,current,fetchFn,signal);
    if(allowFallback)globalThis.addEventListener('pandolab:project-changed',()=>{
      try{
        const saved=JSON.parse(globalThis.localStorage.getItem(key));
        if(!saved||saved.generation<=current.generation)globalThis.localStorage.setItem(key,JSON.stringify(current));
      }catch(error){console.debug('지도 판본을 저장하지 못했습니다.',error);}
    },{once:true,signal});
    return session;
  }catch(error){
    signal?.throwIfAborted();
    if(!allowFallback)throw error;
    console.warn('최신 지도 확인 실패',error);
    if(prior){
      try{return await readPrevious();}
      catch(failure){signal?.throwIfAborted();console.warn('저장된 지도 확인 실패',failure);}
    }
    if(!REVISION.test(meta.dataCommit)||!HEX.test(meta.mapProjectManifest?.sha256))throw error;
    return Object.freeze({...meta,mapChannel:false});
  }
}

async function readPublication(meta,current,fetchFn,signal){
  if(current.format!==1||!REVISION.test(current.release)||!HEX.test(current.sha256))
    throw Error('지원하지 않는 지도 판본입니다.');
  const timeout=AbortSignal.timeout(10000);
  const response=await fetchFn(publicationRoot+current.release+'-map.json',{
    signal:signal?AbortSignal.any([signal,timeout]):timeout,cache:'default'});
  if(!response.ok)throw Error('지도 목록 요청 실패 · '+response.status);
  const bytes=await response.arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
  if(hash!==current.sha256)throw Error('공개 지도 목록이 일치하지 않습니다.');
  const {format,metadata,files}=JSON.parse(new TextDecoder().decode(bytes));
  if(format!==1||!REVISION.test(metadata?.dataCommit)||!metadata.dataRevision||!HEX.test(metadata.mapProjectManifest?.sha256)||
      files?.[metadata.mapProjectManifest.url]?.sha256!==metadata.mapProjectManifest.sha256)
    throw Error('잘못된 지도 목록입니다.');
  const {mapProject,mapProjectManifest,projectCatalogs,countryBoundarySeed,
    historyBounds,projectChoices,dataRevision,dataCommit,globePreview}=metadata;
  return Object.freeze({...meta,mapProject,mapProjectManifest,projectCatalogs,
    countryBoundarySeed,historyBounds,projectChoices,dataRevision,dataCommit,
    globePreview:{...globePreview,moduleUrl:meta.globePreview.moduleUrl},
    publication:{release:current.release,sha256:hash,files}});
}

function publishedFetch({release,files},fetchFn){
  return (input,init={})=>{
    const request=input instanceof Request?input:null;
    const url=new URL(request?.url??input,globalThis.location?.href);
    const offset=url.pathname.lastIndexOf('/assets/');
    const path=url.pathname.slice(offset+1);
    if(offset<0||!/^assets\/(data|world-geometry)\//.test(path)||
        (globalThis.location?.origin&&url.origin!==globalThis.location.origin))return fetchFn(input,init);
    const file=files[decodeURIComponent(path)];
    if(!file||!HEX.test(file.sha256)||!REVISION.test(file.release??release))
      throw Error('공개판에서 지도 자료를 찾을 수 없습니다 · '+path);
    const headers=new Headers(init.headers??request?.headers);
    const range=headers.get('Range');
    return fetchFn(publicationRoot+(file.release??release)+'-'+file.sha256,{
      headers:range?{Range:range}:{},signal:init.signal??request?.signal,cache:init.cache,credentials:'omit'
    });
  };
}
