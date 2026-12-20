import { setLruEntry, trimLruCount } from '../runtime/lru-cache.js';
// Best-effort persistent byte cache maintenance. The cache is an acceleration
// layer; the canonical source and integrity checks remain authoritative.
const states = new WeakMap();
const MAX_BYTES = 512*1024*1024, MAX_ENTRIES = 4096, MAX_AGE_MS = 120*86400000;
const keyOf = value => String(value?.url??value);
function stateFor(cache) {
  let state = states.get(cache);
  if (!state) {state = {touches:new Map(), metadata:new Map(), writes:0, task:null, last:0}; states.set(cache, state);}
  return state;
}
export function touchStoredContent(cache, key, headers = null) {
  if (!cache)return;
  const state = stateFor(cache), id = keyOf(key);
  if (headers) {
    setLruEntry(state.metadata,id,entryMetadata(headers));
    trimLruCount(state.metadata,MAX_ENTRIES);
  }
  setLruEntry(state.touches, id, Date.now());
  trimLruCount(state.touches, MAX_ENTRIES);
}
// Immutable keys identify the bytes. Reconcile membership with CacheStorage
// on maintenance, opening bodies only for keys unknown to this cache owner.
function entryMetadata(headers) {
  const size = Number(headers.get('x-pandolab-stored-bytes')||headers.get('content-length')||0);
  return {cost:Number.isSafeInteger(size)&&size>0?size:0,stored:Number(headers.get('x-pandolab-stored-at')||0),
    derived:headers.get('x-pandolab-derived')==='1'};
}
export function maintainStoredContent(cache, {force = false} = {}) {
  if (!cache||typeof cache.keys!=='function')return Promise.resolve();
  const state = stateFor(cache);
  if (state.task)return force&&!state.forced
    ? state.task.then(()=>maintainStoredContent(cache,{force:true})) : state.task;
  state.forced=force;
  if (!force&&++state.writes<64&&Date.now()-state.last<300000)return Promise.resolve();
  state.writes = 0; state.last = Date.now();
  state.task = (async() => {
    const now = Date.now(), rows = []; let bytes = 0;
    for (const key of await cache.keys()) {
      const id = keyOf(key);
      if (id.startsWith(globalThis.location?.origin+'/.pandolab/pack-v1/')) {
        if (await cache.delete(key).catch(()=>false)) {
          state.metadata.delete(id); state.touches.delete(id); continue;
        }
      }
      let metadata = state.metadata.get(id);
      if (!metadata || force) {
        const response = await cache.match(key).catch (() => null);
        if (!response) continue;
        metadata = entryMetadata(response.headers);
        response.body?.cancel().catch(() => {});
        setLruEntry(state.metadata,id,metadata);
        trimLruCount(state.metadata,MAX_ENTRIES);
      }
      bytes+=metadata.cost;
      rows.push({key,id,...metadata,last:state.touches.get(id)||metadata.stored});
    }
    // A prepared copy can be regenerated locally. Never evict a download
    // just to protect a recently produced derivative.
    rows.sort((a,b)=>Number(b.derived)-Number(a.derived)||a.last-b.last);
    let count = rows.length;
    const target = force?MAX_BYTES*.75:MAX_BYTES, targetEntries = force?Math.floor(MAX_ENTRIES*.75):MAX_ENTRIES;
    for (const row of rows) {
      const expired = row.last>0&&now-row.last>MAX_AGE_MS;
      if (!expired&&count<=targetEntries&&bytes<=target)continue;
      if (!row.derived&&now-(state.touches.get(row.id)||0)<60000)continue; // in-use reads/writes
      if (await cache.delete(row.key).catch (() => false)) {state.metadata.delete(row.id); state.touches.delete(row.id); bytes-=row.cost; count--;}
    }
  })().catch (() => {}).finally(() => {state.task = null;});
  return state.task;
}
