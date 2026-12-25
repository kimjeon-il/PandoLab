import { maintainStoredContent, touchStoredContent } from './stored-content-cache.js';

const HASH = /^[a-f0-9]{64}$/;
const openCaches = new WeakMap(), stalledCaches = new WeakSet();
const TIMEOUT=Symbol('optional cache timed out');
function boundedCacheOperation(operation,timeoutMs,onTimeout){
 let timer;const timeout=new Promise(resolve=>{timer=setTimeout(()=>{onTimeout?.();resolve(TIMEOUT);},timeoutMs);});
 return Promise.race([Promise.resolve().then(operation),timeout]).finally(()=>clearTimeout(timer));
}

function cacheHandles(storage) {
  let handles = openCaches.get(storage);
  if (!handles) {handles = new Map(); openCaches.set(storage, handles);}
  return handles;
}

function openStoredCache(storage, name, timeoutMs) {
  const handles = cacheHandles(storage);
  let pending = handles.get(name);
  if (!pending) {
    pending = boundedCacheOperation(()=>storage.open(name),timeoutMs).then(value=>value===TIMEOUT?null:value).catch(() => {
      if (handles.get(name)===pending)handles.delete(name);
      return null;
    });
    handles.set(name, pending);
  }
  return pending;
}

async function deleteStoredCache(storage, name) {
  const removed = await storage.delete(name);
  if (removed)cacheHandles(storage).delete(name);
  return removed;
}

export const hasImmutableAssetHash = value => HASH.test(value || '');

export function createStoredAssetCache({dataRevision, cacheStorage = globalThis.caches, cachePolicy = 'revision', cacheTimeoutMs=1500} = {}) {
  if(!Number.isFinite(cacheTimeoutMs)||cacheTimeoutMs<=0)throw Error('Invalid optional cache deadline');
  const dataCachePrefix = 'pandolab-data-';
  const dataCacheName = dataCachePrefix + dataRevision;
  const immutableWorldCacheName = 'pandolab-world-content-v1';
  const legacyCoreCachePrefix = 'pandolab-core-';
  if (cachePolicy !== 'revision' && cachePolicy !== 'immutable')
    throw new Error('Unsupported stored asset cache policy');
  const activeCacheName = cachePolicy === 'immutable' ? immutableWorldCacheName : dataCacheName;
  let oldCacheCleanupPromise = null;

  function storedKey(spec, url) {
    if (cachePolicy !== 'immutable' || !hasImmutableAssetHash(spec.sha256)) return url;
    try {return new URL('/.pandolab-cache/content/' + spec.sha256, url).href;}
    catch {return url;}
  }

  async function optional(cache,operation){
    if(!cache||stalledCaches.has(cache))return null;
    const value=await boundedCacheOperation(operation,cacheTimeoutMs,()=>stalledCaches.add(cache));
    return value===TIMEOUT?null:value;
  }
  async function findStored(cache, spec, url) {
    if (!cache) return null;
    const key = storedKey(spec, url);
    const response = await optional(cache,()=>cache.match(key)).catch(() => null);
    return response ? {key, response} : null;
  }

  async function openDataCache() {
    if (!cacheStorage) return null;
    return openStoredCache(cacheStorage, activeCacheName,cacheTimeoutMs);
  }

  async function reclaimObsoleteCaches() {
    if (!cacheStorage) return;
    if (!oldCacheCleanupPromise) {
      oldCacheCleanupPromise = boundedCacheOperation(()=>cacheStorage.keys(),cacheTimeoutMs)
        .then(names => names===TIMEOUT?[]:Promise.all(names
          .filter(name => (typeof dataRevision === 'string' && name.startsWith(dataCachePrefix) && name !== dataCacheName)
            || name.startsWith(legacyCoreCachePrefix))
          .map(name => boundedCacheOperation(()=>deleteStoredCache(cacheStorage, name),cacheTimeoutMs))))
        .catch(() => []);
    }
    await oldCacheCleanupPromise;
  }

  async function cacheStoredBuffer(cache, url, storedBuffer, headers = null) {
    if (!cache||stalledCaches.has(cache)) return false;
    const immutable = cachePolicy === 'immutable';
    const write = async () => {
      const metadata = new Headers(headers || undefined);
      if (immutable) {
        metadata.set('x-pandolab-stored-bytes', String(storedBuffer.byteLength));
        metadata.set('x-pandolab-stored-at', String(Date.now()));
      }
      const written=await optional(cache,async()=>{await cache.put(url, new Response(storedBuffer, {headers: metadata}));return true;});
      if(!written)return false;
      if (immutable) {
        touchStoredContent(cache, url, metadata);
        maintainStoredContent(cache);
      }
      return true;
    };
    try {return await write();}
    catch (_) {
      // A failed optional acceleration write must not force original downloads out.
      if(immutable&&headers?.['x-pandolab-derived']==='1')return false;
      await reclaimObsoleteCaches();
      if (immutable) await optional(cache,()=>maintainStoredContent(cache, {force: true}));
      try {return await write();} catch {return false;}
    }
  }

  function touch(cache, key, headers) {
    if (cachePolicy === 'immutable') touchStoredContent(cache, key, headers);
  }

  return Object.freeze({storedKey, findStored, openDataCache, cacheStoredBuffer, touch,optional,deleteEntry:(cache,key)=>optional(cache,()=>cache.delete(key)).catch(()=>false)});
}
