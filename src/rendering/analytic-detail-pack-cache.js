import {setLruEntry,touchLruEntry,trimLruEntries} from '../runtime/lru-cache.js';

// Immutable downloaded packs outlive individual views. Keep a bounded set of
// decoded hot packs and a separate, much smaller compressed copy so moving
// away and back need not ask the network even after decoded eviction.
export function createAnalyticDetailPackCache({decodedBudget,storedBudget,load,decode}){
 const bytesOf=v=>v.byteLength;
 if(![decodedBudget,storedBudget].every(n=>Number.isSafeInteger(n)&&n>=0)||typeof load!=='function'||typeof decode!=='function')throw Error('Invalid detail pack cache');
 const decoded=new Map(),stored=new Map(),flights=new Map();let generation=0,loads=0,decodes=0,decodedHits=0,storedHits=0;
 const admit=(map,key,value,budget)=>{if(value.byteLength<=budget){setLruEntry(map,key,value);trimLruEntries(map,null,budget,bytesOf);}};
 const matches=(spec,value,size)=>{if(value.byteLength!==size)throw Error('Detail pack length mismatch '+spec.sha256);};
 function get(spec){
  const key=spec.sha256;if(!/^[a-f0-9]{64}$/.test(key)||![spec.decodedBytes,spec.compressedBytes].every(n=>Number.isSafeInteger(n)&&n>0))return Promise.reject(Error('Invalid detail pack descriptor'));
  const ready=touchLruEntry(decoded,key);if(ready!==undefined){matches(spec,ready,spec.decodedBytes);touchLruEntry(stored,key);decodedHits++;return Promise.resolve(ready);}
  const prior=flights.get(key);if(prior){if(prior.decodedBytes!==spec.decodedBytes||prior.compressedBytes!==spec.compressedBytes)return Promise.reject(Error('Conflicting detail pack descriptor'));return prior.job;}
  const g=generation,packed=touchLruEntry(stored,key);
  const job=(async()=>{
   let value;
   if(packed!==undefined){matches(spec,packed,spec.compressedBytes);storedHits++;decodes++;value=await decode(spec,packed);}
   else{loads++;const r=await load(spec);value=r.value;const b=r.storedBuffer;if(!(b instanceof ArrayBuffer))throw Error('Unverified detail stored representation');matches(spec,b,spec.compressedBytes);if(g===generation&&r.cacheStored!==false)admit(stored,key,b,storedBudget);}
   if(!(value instanceof Uint8Array))throw Error('Invalid decoded detail representation');matches(spec,value,spec.decodedBytes);
   if(g===generation)admit(decoded,key,value,decodedBudget);return value;
  })();
  const flight={job,decodedBytes:spec.decodedBytes,compressedBytes:spec.compressedBytes};flights.set(key,flight);job.finally(()=>{if(flights.get(key)===flight)flights.delete(key);}).catch(()=>{});
  return job;
 }
 return Object.freeze({get,clear(){generation++;decoded.clear();stored.clear();flights.clear();},stats:()=>({decodedEntries:decoded.size,storedEntries:stored.size,decodedBytes:[...decoded.values()].reduce((n,v)=>n+v.byteLength,0),storedBytes:[...stored.values()].reduce((n,v)=>n+v.byteLength,0),loads,decodes,decodedHits,storedHits,pending:flights.size})});
}

// Packed plans are already GPU-ready index textures. Keep recent plans
// independently of the hot decoded pack window and only evict for capacity.
export function createAnalyticDetailPlanCache(budget){
 if(!Number.isSafeInteger(budget)||budget<0)throw Error('Invalid detail plan cache budget');
 const rows=new Map(),bytesOf=v=>v.detail.bytes.byteLength+v.detail.lookup.byteLength;
 return Object.freeze({get:k=>touchLruEntry(rows,k),put(k,v){if(bytesOf(v)<=budget){setLruEntry(rows,k,v);trimLruEntries(rows,null,budget,bytesOf);}return v;},clear(){rows.clear();},stats:()=>({entries:rows.size,bytes:[...rows.values()].reduce((n,v)=>n+bytesOf(v),0)})});
}
