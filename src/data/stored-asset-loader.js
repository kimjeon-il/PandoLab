import { waitForConsumer, acquireSharedRequest } from '../runtime/async-request.js';
import { fetchWithRetry, isRetryableHttpStatus, withRetry, delayWithSignal, waitForStartupPhase } from '../runtime/reliability-core.js';
import { createExternalRuntimeDataFetch } from './external-runtime-data.js';
import { createStoredAssetCache, hasImmutableAssetHash } from './stored-asset-cache.js';
import { decodeStoredBuffer, validateAssetLength } from './asset-decompression.js';

export function storedTransfer(spec){
 if(!spec.pack)return spec;
 const {sha256,bytes,offset}=spec.pack;
 if(!hasImmutableAssetHash(sha256)||!hasImmutableAssetHash(spec.sha256)||
    !spec.url.endsWith('/'+spec.sha256+'.gz')||!Number.isSafeInteger(bytes)||bytes<=0||bytes>32*1024*1024||
    !Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(spec.compressedBytes)||
    spec.compressedBytes<=0||offset+spec.compressedBytes>bytes)throw Error('Invalid signed block range');
 const url=spec.url.slice(0,-67)+sha256+'.bin';
 return {url,sha256,compressedBytes:bytes,decodedBytes:bytes,encoding:'identity'};
}

const assetFlightsByScope = new WeakMap();
const processingTimedOut=error=>['PL-ASSET-VERIFY-TIMEOUT','PL-ASSET-DECODE-TIMEOUT'].includes(error?.code);
// Shared stored-byte cache, integrity and decoding owner for packed world and catalog assets.
export function createStoredAssetLoader({startupAssets=null,transferGate=null,decodeGate=null,packBudget=16*1024**2,dataRevision, resolveUrl, report = () => {}, fetchFn = globalThis.fetch, cacheStorage = globalThis.caches, cachePolicy = 'revision', deferCacheWrite = false, reserveDeferredWrite = null, subtle = globalThis.crypto?.subtle,cacheTimeoutMs=1500,processingTimeoutMs=60000}) {
 const flightScope = cacheStorage || fetchFn;
 if (!assetFlightsByScope.has(flightScope))assetFlightsByScope.set(flightScope, new Map());
 const storedFlights = assetFlightsByScope.get(flightScope);
 fetchFn = createExternalRuntimeDataFetch({meta:globalThis.PANDOLAB_BUILD_META, fetchFn});
 const storedCache = createStoredAssetCache({dataRevision, cacheStorage, cachePolicy,cacheTimeoutMs});
 const {storedKey, findStored, openDataCache,
   cacheStoredBuffer, touch:touchStoredContent,optional:optionalCache,deleteEntry} = storedCache;

async function consumeStoredResponse(response, spec, phase, key, label, source, touch = () => {}, signal = null) {
  const startedAt = performance.now();
  let storedBytes = 0;
  const expectedStored = Number(spec.compressedBytes || 0);
  function received(length) {
    storedBytes += length;
    if(expectedStored>0&&storedBytes>expectedStored)throw Error(`${label} 저장 크기가 올바르지 않습니다.`);
    touch();
    report(phase, key, `${label}: ${source === 'cache' ? '저장된 데이터를 읽는' : '다운로드하는'} 중입니다.`, storedBytes, expectedStored);
  }
  signal?.throwIfAborted();
  let storedBuffer;
  if (response.body && typeof TransformStream === 'function') {
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        received(chunk.byteLength);
        controller.enqueue(chunk);
      },
    }), signal ? { signal } : undefined);
    storedBuffer = await new Response(stream).arrayBuffer();
  } else {
    storedBuffer = await response.arrayBuffer();
    signal?.throwIfAborted();
    received(storedBuffer.byteLength);
  }
  return {
    storedBuffer,
    source,
    transferredBytes: source === 'network' ? storedBytes : 0,
    storedBytes,
    readMs: performance.now() - startedAt,
  };
}

async function hasStoredAsset(spec) {
  const match = await findStored(await openDataCache(), spec, resolveUrl(spec));
  if (!match) return false;
  try {match.response.body?.cancel().catch(() => {});} catch {}
  return true;
}

function validateStoredSize(storedBuffer, spec, label) {
  const expectedBytes = Number(spec.compressedBytes || 0);
  if (expectedBytes > 0 && storedBuffer.byteLength !== expectedBytes) throw new Error(`${label} 저장 크기가 올바르지 않습니다.`);
}

async function validateStoredAsset(storedBuffer, spec, label, signal=null) {
  validateStoredSize(storedBuffer, spec, label);
  const expectedHash = String(spec.sha256 || '').toLowerCase();
  if (!expectedHash) return;
  if (!subtle) throw new Error(`${label} 무결성을 확인할 수 없습니다.`);
  const digest = await waitForStartupPhase(()=>subtle.digest('SHA-256', storedBuffer),{signal,timeoutMs:processingTimeoutMs,code:'PL-ASSET-VERIFY-TIMEOUT',message:`${label} 무결성 검증 응답 시간 초과`});
  const actualHash = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  if (actualHash !== expectedHash) throw new Error(`${label} 무결성 검증에 실패했습니다.`);
}


async function downloadStoredAsset({url,spec,phase,key,label,signal,attempt}) {
  let responseHeaders;
  const read=await fetchWithRetry(url,{cache:attempt===1?'default':'reload',signal},{
    fetchFn,maxAttempts:1,timeoutMs:30000,
    consume:(response,{touch,signal:requestSignal})=>{
      if(!response.ok)throw Object.assign(new Error(`${label} 요청에 실패했습니다. (${response.status})`),{httpStatus:response.status});
      responseHeaders=response.headers;
      return consumeStoredResponse(response,spec,phase,key,label,'network',touch,requestSignal);
    },
  });
  signal?.throwIfAborted();
  await validateStoredAsset(read.storedBuffer,spec,label,signal);
  return {read,responseHeaders};
}

function persistDownload(cache,cacheKey,read,responseHeaders,phase,key,label) {
  const started=performance.now();
  report(phase,`${key}-cache-write`,`${label}: 다운로드한 데이터를 저장하는 중입니다.`,0,1);
  return cacheStoredBuffer(cache,cacheKey,read.storedBuffer,responseHeaders).then(cached=>{
    const cacheWriteMs=performance.now()-started;
    report(phase,`${key}-cache-write`,`${label}: 저장을 마쳤습니다.`,1,1,true,{cached});
    return {cached,cacheWriteMs};
  });
}

async function readImmutableCache(cache,spec,url,phase,key,label,signal) {
  signal.throwIfAborted();
  const match=await findStored(cache,spec,url);
  if (!match) return null;
  try {
    signal.throwIfAborted();
    const read=await optionalCache(cache,()=>consumeStoredResponse(match.response,spec,phase,key,label,'cache',undefined,signal));if(!read)return null;
    await validateStoredAsset(read.storedBuffer,spec,label,signal);
    signal.throwIfAborted();
    touchStoredContent(cache,match.key,match.response.headers);
    return read;
  } catch (error) {
    if (signal.aborted || error?.name==='AbortError' || processingTimedOut(error)) throw error;
    await deleteEntry(cache,match.key);
    report(phase,`${key}-cache-repair`,`${label}: 손상된 저장 데이터를 지웠습니다.`,1,1,true,{source:'cache',recovered:true});
    return null;
  }
}

async function loadImmutable(spec,phase,key,label,validate,signal,representation,cachedOnly) {
  const url=resolveUrl(spec),cacheKey=storedKey(spec,url);
  const {flight, release} = acquireSharedRequest(storedFlights, JSON.stringify(['immutable',cacheKey]), entry => {
    entry.cache = openDataCache();
    entry.network = entry.writing = null;
    entry.transferClaimed = false;
    entry.cached = entry.cache.then(opened=>readImmutableCache(opened,spec,url,phase,key,label,entry.controller.signal));
  });
  try {
    let read=await waitForConsumer(flight.cached,signal);
    signal?.throwIfAborted();
    let attempt=0;
    if (!read) {
      if (cachedOnly) return null;
      flight.network??=withRetry(async({attempt:current,signal:flightSignal})=>{
        const fetchBody=()=>downloadStoredAsset({url,spec,phase,key,label,signal:flightSignal,attempt:current});
        const {read,responseHeaders}=await (transferGate
          ?transferGate.run({bytes:spec.compressedBytes,signal:flightSignal,priority:phase==='startup'?2:phase==='prefetch'?-1:1},fetchBody)
          :fetchBody());
        flightSignal.throwIfAborted();
        const cache=await flight.cache;
        flightSignal.throwIfAborted();
        const release=deferCacheWrite&&reserveDeferredWrite?reserveDeferredWrite(read.storedBuffer.byteLength):null;
        flight.writing=deferCacheWrite&&reserveDeferredWrite&&!release?Promise.resolve({cached:false,cacheWriteMs:0}):
          persistDownload(cache,cacheKey,read,responseHeaders,phase,key,label).finally(()=>release?.());
        // A deferred caller may leave before the write settles.
        flight.keepAlive = flight.writing;
        flight.writing.catch(()=>{});
        return {read,attempt:current};
      },{
        signal:flight.controller.signal,maxAttempts:3,baseDelay:500,maxDelay:1000,jitter:0,
        shouldRetry:error=>!processingTimedOut(error)&&(!Number.isFinite(error?.httpStatus)||isRetryableHttpStatus(error.httpStatus)),
        onRetry:({attempt:current})=>report(phase,`${key}-retry`,`${label} 준비를 다시 시도합니다. (${current+1}/3)`,1,1,false,{attempt:current}),
      });
      ({read,attempt}=await waitForConsumer(flight.network,signal));
    }
    signal?.throwIfAborted();
    validateStoredSize(read.storedBuffer,spec,label);
    const unpack=async()=>{
      // Raw buffers may be mutated or transferred by a consumer.
      const input=representation==='stored'||spec.encoding!=='gzip'?read.storedBuffer.slice(0):read.storedBuffer;
      const decoded=representation==='decoded'?await decodeStoredBuffer(input,spec,phase,key,label,signal,report,processingTimeoutMs):
        {buffer:input,decodedBytes:input.byteLength,decompressMs:0};
      if (representation==='decoded') validateAssetLength(decoded,spec,label);
      return {...decoded,value:await validate(decoded.buffer,label)};
    };
    const decoding=decodeGate&&representation==='decoded'?decodeGate.run({signal,bytes:spec.decodedBytes},unpack):unpack();
    // A verified immutable packet may be published before disk-cache I/O
    // completes. Other consumers keep the original synchronous persistence
    // contract; the shared flight remains alive until its write settles.
    const writing=read.source==='cache'?Promise.resolve({cached:true,cacheWriteMs:0}):flight.writing;
    const [decoded,{cached,cacheWriteMs}]=await waitForConsumer(
      Promise.all([decoding,deferCacheWrite&&read.source!=='cache'
        ?{cached:null,cacheWriteMs:null}:writing]),signal);
    signal?.throwIfAborted();
    const cacheHit=read.source==='cache';
    const transferredBytes=flight.transferClaimed?0:read.transferredBytes;
    if (transferredBytes) flight.transferClaimed=true;
    report(phase,key,`${label}: ${cacheHit?'저장된 데이터를 확인했습니다.':'다운로드를 완료했습니다.'}`,
      read.storedBytes,read.storedBytes,true,{source:read.source,cached,...(cached===null?{cacheWritePending:true}:{}),attempt});
    return {...read,...decoded,get storedBuffer(){return read.storedBuffer.slice(0);},transferredBytes,
      cacheWriteMs,milliseconds:read.readMs+(cacheWriteMs??0)+decoded.decompressMs,cacheHit};
  } catch (error) {
    if (!cachedOnly || signal?.aborted || error?.name==='AbortError' || processingTimedOut(error)) throw error;
    return null;
  } finally {release();}
}

// Revision entries remain URL- and revision-scoped. Share only verified
// stored bytes for the same attempt; consumer-specific format validation
// and repair/retry policy stay outside the shared transfer.
function acquireRevisionDownload(cache, cacheKey, spec, url, phase, key, label, attempt) {
  const identity = JSON.stringify(['revision', dataRevision, cacheKey, spec.sha256, Number(spec.compressedBytes||0), attempt]);
  return acquireSharedRequest(storedFlights, identity, flight => {
    flight.transferClaimed = false;
    flight.network = downloadStoredAsset({url,spec,phase,key,label,signal:flight.controller.signal,attempt}).then(({read,responseHeaders}) => {
      flight.controller.signal.throwIfAborted();
      flight.writing = persistDownload(cache,cacheKey,read,responseHeaders,phase,key,label);
      flight.keepAlive = flight.writing;
      flight.writing.catch(()=>{});
      return read;
    });
  });
}

async function loadRepresentation(spec, phase, key, label, validate, signal, representation, cachedOnly=false) {
  signal?.throwIfAborted();
  if (cachePolicy==='immutable' && hasImmutableAssetHash(spec.sha256))
    return loadImmutable(spec,phase,key,label,validate,signal,representation,cachedOnly);
  const decode=buffer=>representation==='decoded' ? decodeStoredBuffer(buffer,spec,phase,key,label,signal,report,processingTimeoutMs):Promise.resolve({buffer,decodedBytes:buffer.byteLength,decompressMs:0});
  const url = resolveUrl(spec);
  const cache = await openDataCache(),cacheKey=storedKey(spec,url);
  if (cache) {
    const match=await findStored(cache,spec,url);
    if (match) {
      const cached=match.response;
      try {
        signal?.throwIfAborted();
        const read = await optionalCache(cache,()=>consumeStoredResponse(cached, spec, phase, key, label, 'cache', () => {}, signal));if(!read)throw Error('Optional cached read timed out');
        await validateStoredAsset(read.storedBuffer, spec, label,signal);
        const decoded = await decode(read.storedBuffer);
        const result = {
          ...read,
          ...decoded,
          cacheWriteMs: 0,
          milliseconds: read.readMs + decoded.decompressMs,
        };
        if(representation==='decoded')validateAssetLength(result, spec, label);
        const value = await validate(result.buffer, label);
        signal?.throwIfAborted();
        report(phase, key, `${label}: 저장된 데이터를 확인했습니다.`, Number(spec.compressedBytes || result.storedBytes), Number(spec.compressedBytes || result.storedBytes), true, { source: 'cache' });
        if(cachePolicy==='immutable')touchStoredContent(cache,match.key,match.response.headers);
        return { ...result, value, cacheHit: true };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || processingTimedOut(error)) throw error;
        await deleteEntry(cache,match.key);
        report(phase, `${key}-cache-repair`, `${label}: 손상된 저장 데이터를 지우고 다시 받습니다.`, 1, 1, true, { source: 'cache', recovered: true });
      }
    }
  }

  if(cachedOnly)return null;
  // Aborts and terminal HTTP errors propagate immediately.
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let lease = null;
    try {
      let read, writing;
      if (cachePolicy==='revision'&&hasImmutableAssetHash(spec.sha256)) {
        lease = acquireRevisionDownload(cache, cacheKey, spec, url, phase, key, label, attempt);
        const shared = await waitForConsumer(lease.flight.network, signal);
        signal?.throwIfAborted();
        // Each caller owns its bytes even when a validator transfers/mutates them.
        read = {...shared, storedBuffer:shared.storedBuffer.slice(0)};
        writing = lease.flight.writing;
      } else {
        const downloaded = await downloadStoredAsset({url,spec,phase,key,label,signal,attempt});
        signal?.throwIfAborted();
        read = downloaded.read;
        writing = persistDownload(cache,cacheKey,read,downloaded.responseHeaders,phase,key,label);
      }
      // Settle both persistence and independent format validation before repair/retry.
      // Format validation (including independent content digest) can also
      // run before persistent-cache I/O finishes. Await both on failure.
      const decoding=decode(read.storedBuffer).then(async decoded=>{
        if(representation==='decoded')validateAssetLength(decoded,spec,label);
        const value=await validate(decoded.buffer,label);
        signal?.throwIfAborted();return {decoded,value};
      });
      const [written,unpacked]=await Promise.allSettled([writing,decoding]);
      if(written.status==='rejected')throw written.reason;
      if(unpacked.status==='rejected')throw unpacked.reason;
      const {cached,cacheWriteMs}=written.value,{decoded,value}=unpacked.value;
      const result = {
        ...read,
        ...decoded,
        cacheWriteMs,
        milliseconds: read.readMs + cacheWriteMs + decoded.decompressMs,
      };
      signal?.throwIfAborted();
      if (lease) {
        if (lease.flight.transferClaimed)result.transferredBytes = 0;
        else if (result.transferredBytes)lease.flight.transferClaimed = true;
      }
      report(phase, key, `${label}: 다운로드를 완료했습니다.`, Number(spec.compressedBytes || result.storedBytes), Number(spec.compressedBytes || result.storedBytes), true, { source: 'network', cached, attempt });
      return { ...result, value, cacheHit: false };
    } catch (error) {
      lease?.release();
      lastError = error;
      if (signal?.aborted || error?.name === 'AbortError' || processingTimedOut(error)) throw error;
      if (Number.isFinite(error?.httpStatus) && !isRetryableHttpStatus(error.httpStatus)) throw error;
      if (cache) await deleteEntry(cache,cacheKey);
      if (attempt < 3) {
        report(phase, `${key}-retry`, `${label} 준비를 다시 시도합니다. (${attempt + 1}/3)`, attempt, 3, false, { attempt });
        await delayWithSignal(500 * 2 ** (attempt - 1), signal);
      }
    } finally {lease?.release();}
  }
  throw lastError || new Error(`${label}을 준비하지 못했습니다.`);
}


// A transfer owns multiple gzip members. Share only verified immutable
// bytes, retaining a bounded window for adjacent inspection requests.
// In-flight bodies stay addressable until settlement. Only completed,
// verified packs are eviction candidates.
const packs=new Map();
let packBytes=0,packHits=0,packMisses=0;
function trimPacks(){
 for(const [key,entry] of packs){
  if(packBytes<=packBudget)break;
  if(!entry.size)continue;
  packs.delete(key);packBytes-=entry.size;
 }
}
async function loadAsset(spec, phase, key, label, validate, signal = null){
 if(!spec.pack)return loadRepresentation(spec,phase,key,label,validate,signal,'decoded');
 signal?.throwIfAborted();
 const transport=storedTransfer(spec);
 const {sha256,bytes,offset}=spec.pack;
 let entry=packs.get(sha256);
 if(entry){
  packHits++;packs.delete(sha256);packs.set(sha256,entry);
 }else{
  packMisses++;
  entry={size:0};
  packs.set(sha256,entry);
  entry.job=Promise.resolve(startupAssets?.take(transport))
   .then(warmed=>warmed??loadRepresentation(transport,phase,sha256,label,b=>b,null,'stored').then(result=>result.value))
   .then(buffer=>{
    entry.size=buffer.byteLength;packBytes+=entry.size;trimPacks();return buffer;
   },error=>{packs.delete(sha256);throw error;});
 }
 const packed=await waitForConsumer(entry.job,signal);
 if(packed.byteLength!==bytes)throw Error('Invalid signed transfer size');
 const member=packed.slice(offset,offset+spec.compressedBytes);
 const result=await decodeStoredAsset(member,spec,phase,key,label,validate,{signal});
 signal?.throwIfAborted();
 return result;
}
const loadStoredAsset = (spec, phase, key, label, validateStoredBytes, signal = null) => {
 if (typeof validateStoredBytes!=='function')throw new TypeError('A stored-byte format validator is required.');
 return loadRepresentation(spec, phase, key, label, validateStoredBytes, signal,'stored');
};
const loadCachedAsset = (spec, phase, key, label, validate, signal = null) => loadRepresentation(spec, phase, key, label, validate, signal,'decoded', true);
const loadCachedStoredAsset = (spec, phase, key, label, validate, signal = null) => loadRepresentation(spec, phase, key, label, validate, signal,'stored', true);
async function decodeStoredAsset(storedBuffer, spec, phase, key, label, validate, {persist = false,signal=null} = {}) {
 await validateStoredAsset(storedBuffer, spec, label,signal);
 const unpack=async()=>{
  const result = await decodeStoredBuffer(storedBuffer, spec, phase, key, label, signal, report,processingTimeoutMs);
  validateAssetLength(result, spec, label);
  const value = await validate(result.buffer, label);
  if (persist)await cacheStoredBuffer(await openDataCache(), storedKey(spec, resolveUrl(spec)), storedBuffer);
  return {...result, value};
 };
 return decodeGate?decodeGate.run({bytes:spec.decodedBytes,signal},unpack):unpack();
}
return Object.freeze({storedCache,packStats:()=>({packBytes,packHits,packMisses}),loadAsset, loadStoredAsset, loadCachedAsset, loadCachedStoredAsset, hasStoredAsset, decodeStoredAsset, validateStoredAsset});
}

// A small pinned startup handoff, not a second persistent cache. Speculative
// decoded bytes survive until their first actual consumer even on browsers
// without Cache Storage; each admitted value is transferred only once.
export function createStartupAssetPool(loader,{admission=null,snapshot=null,maxDecodedBytes=24*1024*1024,signal=null}={}) {
 const rows=new Map();let reserved=0;
 const identity=s=>JSON.stringify([s.sha256,s.encoding,s.compressedBytes,s.decodedBytes]);
 function warm(specs,{storedFallback=[],preferStored=false}={}) {
  const jobs=[],fallbackKeys=new Set(storedFallback.filter(Boolean).map(identity));
  for(const spec of specs) {
   if(!spec||!hasImmutableAssetHash(spec.sha256)||![spec.compressedBytes,spec.decodedBytes].every(n=>Number.isSafeInteger(n)&&n>0))continue;
   const key=identity(spec);
   if(rows.has(key))continue;
   // A mandatory gzip index may miss the decoded budget despite its small
   // transfer. Hold its verified compressed bytes in that same budget and
   // decode once when its actual consumer takes it.
   const stored=(preferStored||reserved+spec.decodedBytes>maxDecodedBytes&&fallbackKeys.has(key))&&spec.encoding==='gzip'&&spec.compressedBytes<spec.decodedBytes;
   const bytes=stored?spec.compressedBytes:spec.decodedBytes;
   if(reserved+bytes>maxDecodedBytes)continue;
   reserved+=bytes;
   const load=stored?loader.loadStoredAsset:loader.loadAsset;
   const job=load(spec,'startup',spec.sha256,'지도 초기 자료',buffer=>buffer,signal)
    .then(result=>result.value).catch(()=>null);
   rows.set(key,{job,bytes,stored});jobs.push(job);
  }
  return Promise.all(jobs);
 }
 function take(spec) {
  const key=identity(spec),row=rows.get(key);
  if(!row)return null;
  rows.delete(key);reserved-=row.bytes;
  if(!row.stored)return row.job;
  return row.job.then(async buffer=>{
   if(!buffer)return null;
   signal?.throwIfAborted();
   const result=await loader.decodeStoredAsset(buffer,spec,'startup',spec.sha256,'지도 초기 자료',value=>value);
   signal?.throwIfAborted();
   return result.value;
  }).catch(()=>null);
 }
 return Object.freeze({admission,snapshot,warm,take,clear(){snapshot?.clear();rows.clear();reserved=0;}});
}
