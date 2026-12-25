import {createDirectPagedRoles} from './analytic-paged-role-authority.js';
import {createGlobeRangeCuller} from './globe-spatial-partition.js';
import {globeVector} from './globe-camera.js';
import {decodeVectorWorldChunk,mergeVectorWorldChunks,decodeVectorRoleProgram,mergeVectorRolePrograms,VECTOR_ROOT_COLS,VECTOR_ROOT_ROWS} from './analytic-vector-world.js';
import {packedStrokeFrameIdentity} from './analytic-packed-stroke-roles.js';
import {buildVectorPointCertificates} from './analytic-vector-certificates.js';
import {touchLruEntry,setLruEntry,trimLruEntries} from '../runtime/lru-cache.js';
import {waitForConsumer} from '../runtime/async-request.js';

const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const fail=m=>{throw Error('Vector map: '+m);};
const key=(x,y)=>y*VECTOR_ROOT_COLS+x;
const boundsCache=new Map();
function cartesianBounds(x,y,count){
 const k=[x,y,count].join(':');let box=boundsCache.get(k);if(box)return box;
 const west=-180+x*4,east=west+count*4,south=-90+y*4,north=south+4;
 const lon=[west,east,...[-180,-90,0,90,180].filter(v=>v>west&&v<east)],lat=[south,north,...[0].filter(v=>v>south&&v<north)];
 box=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];
 for(const l of lon)for(const p of lat){const v=globeVector([l,p]);for(let i=0;i<3;i++){box[i]=Math.min(box[i],v[i]-1e-12);box[i+3]=Math.max(box[i+3],v[i]+1e-12);}}
 boundsCache.set(k,box);return box;
}
// Bound the geographic tile as an exact sphere patch (not screen samples).
// Include a small pixel padding for anti-alias and border shader probes.
export function planVectorWorldChunks(chunks,c,padding=8,{horizonPadding=1e-7}={}){
 const test=createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,padding,{horizonPadding});
 return chunks.filter(t=>test(cartesianBounds(t.x,t.y,t.count))).sort((a,b)=>a.y-b.y||a.x-b.x);
}
export function validateVectorWorldIndex(index,expected){
 if(index.schema!==1||index.day!==expected.day||index.sourceDigest!==expected.sourceDigest||index.archiveSha256!==expected.archiveSha256||index.physicalSha256!==expected.physicalSha256||JSON.stringify(index.range)!==JSON.stringify(expected.range)||!Array.isArray(index.chunks))fail('source index identity');
 const coverage=new Set(),assets=new Map(),bundles=new Map();
 function receipt(a){
  if(!hex(a?.sha256)||!hex(a.decodedSha256)||a.encoding!=='gzip'||a.url!=='assets/data/analytic-source/vector-'+a.sha256+'.bin.gz'||![a.compressedBytes,a.decodedBytes].every(n=>Number.isSafeInteger(n)&&n>0)||a.decodedBytes>64*1024*1024)fail('chunk descriptor');
  if(assets.has(a.sha256)){if(JSON.stringify(assets.get(a.sha256))!==JSON.stringify(a))fail('conflicting chunk digest');return;}
  assets.set(a.sha256,a);
  if(a.bundle){
   const b=a.bundle,o=a.bundleOffset;
   if(!hex(b.sha256)||b.url!=='assets/data/analytic-source/vector-bundle-'+b.sha256+'.bin'||b.encoding!=='identity'||!Number.isSafeInteger(b.compressedBytes)||b.compressedBytes<1||b.compressedBytes>2*1024*1024||b.decodedBytes!==b.compressedBytes||!Number.isSafeInteger(o)||o<0||o+a.compressedBytes>b.compressedBytes)fail('invalid vector bundle member');
   let group=bundles.get(b.sha256);
   if(!group){group={spec:b,ranges:[]};bundles.set(b.sha256,group);}
   else if(JSON.stringify(group.spec)!==JSON.stringify(b))fail('conflicting vector bundle');
   group.ranges.push([o,o+a.compressedBytes]);
  }else if(a.bundleOffset!==undefined)fail('orphan vector bundle offset');
 }

 for(const t of index.chunks){
  const {x,y,count,asset:a}=t;
  if(![x,y,count].every(Number.isSafeInteger)||x<0||y<0||y>=VECTOR_ROOT_ROWS||count<1||count>8||x+count>VECTOR_ROOT_COLS)fail('chunk descriptor');
  receipt(a);
  if(t.coarseAsset){if(t.coarseTolerance!==.025)fail('coarse vector descriptor');receipt(t.coarseAsset);}

  for(let j=0;j<count;j++){const k=key(x+j,y);if(coverage.has(k))fail('overlapping geographic roots');coverage.add(k);}
 }
 if(coverage.size!==VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS)fail('incomplete world vector roots');
 for(const {spec,ranges}of bundles.values()){
  let end=0;for(const [from,to]of ranges.sort((a,b)=>a[0]-b[0])){if(from!==end)fail('vector bundle gap or overlap');end=to;}
  if(end!==spec.compressedBytes)fail('incomplete vector bundle coverage');
 }
 return index;
}
function coarseFits(t,c){
 const pixelsPerDegree=c.camera.frame.focal/c.camera.frame.distance*Math.PI/180;
 const rasterDpr=c.width>0&&c.height>0?Math.min(c.width/c.viewportWidth,c.height/c.viewportHeight):c.dpr??1;
 const cssError=pixelsPerDegree*t.coarseTolerance;
 return !!t.coarseAsset&&cssError<=.25&&cssError*rasterDpr<=.75;
}
export function vectorWorldDisplayChunks(index,c,padding=8,options){
 return planVectorWorldChunks(index.chunks,c,padding,options).map(t=>coarseFits(t,c)?{...t,asset:t.coarseAsset,lod:'coarse'}:{...t,lod:'exact'});
}
// The visible horizon is not a cache boundary. Reserve a bounded adjacent
// geographic footprint with a conservative rotation margin; keep the exact
// current-view requirement separate so small camera changes reuse one plan.
// The per-file full root table (4050 vec4 rows) is removed on decode.
// Admission must account for one shared root table plus program/dictionary
// bytes, not the disk-only overhead repeated in every compressed transport.
const ROOT_TABLE_BYTES=VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS*16;
export function estimateVectorPlanResidentBytes(rows){return rows.reduce((n,t)=>{const bytes=t.asset.decodedBytes??0;return n+(bytes>=ROOT_TABLE_BYTES?bytes-ROOT_TABLE_BYTES:bytes);},ROOT_TABLE_BYTES);}
export const historicRoleCoarseFits=c=>coarseFits({coarseAsset:true,coarseTolerance:.025},c);
function transportBytes(rows){const packs=new Map();for(const {asset}of rows){const a=asset.bundle??asset;packs.set(a.sha256,a.compressedBytes??Infinity);}return [...packs.values()].reduce((n,b)=>n+b,0);}
export function vectorWorldNavigationChunks(index,c,{reserveBudget=12*1024*1024}={}){
 const visible=vectorWorldDisplayChunks(index,c),size=estimateVectorPlanResidentBytes;
 const currentBytes=size(visible),allowance=Math.min(reserveBudget,Math.max(2*1024*1024,currentBytes*.35)),extent=Math.min(c.viewportWidth,c.viewportHeight);
 for(const fraction of [.24,.16,.08]){
  const padding=Math.max(8,Math.round(extent*fraction)),expanded=vectorWorldDisplayChunks(index,c,padding,{horizonPadding:padding});
  if(size(expanded)<=currentBytes+allowance)return expanded;
 }
 return visible;
}
// Network admission for immutable compressed transport groups is separate
// from native vector decode. Only groups intersecting a requested view enter
// this bounded cache, and revisits reuse them without new network transfers.
const decodedBundle=b=>b?.memberEncoding==='decoded',bundleMemberLength=a=>decodedBundle(a.bundle)?a.decodedBytes:a.compressedBytes;
export function createVectorBundleLoader({load,cacheBytes=16*1024*1024,concurrent=6}){
 const rows=new Map(),flights=new Map();let generation=0;
 function get(spec){
  const id=spec.sha256,old=touchLruEntry(rows,id);if(old)return Promise.resolve(old);
  if(flights.has(id))return flights.get(id);
  const g=generation;
  const job=Promise.resolve(load(spec)).then(bytes=>{
   if(!(bytes instanceof ArrayBuffer)||bytes.byteLength!==(decodedBundle(spec)?spec.decodedBytes:spec.compressedBytes))fail('invalid vector bundle bytes');
   if(g===generation&&bytes.byteLength<=cacheBytes){setLruEntry(rows,id,bytes);trimLruEntries(rows,null,cacheBytes,b=>b.byteLength);}
   return bytes;
  });
  flights.set(id,job);job.finally(()=>{if(flights.get(id)===job)flights.delete(id);}).catch(()=>{});return job;
 }
 async function prepare(assets,signal){
  const specs=[...new Map(assets.filter(a=>a.bundle).map(a=>[a.bundle.sha256,a.bundle])).values()];
  // Never prefetch more than the resident compressed window.
  if(specs.reduce((n,s)=>n+(decodedBundle(s)?s.decodedBytes:s.compressedBytes),0)>cacheBytes)return;
  let i=0;await Promise.all(Array.from({length:Math.min(concurrent,specs.length)},async()=>{
   for(;;){signal?.throwIfAborted();const j=i++;if(j>=specs.length)return;await get(specs[j]);}
  }));
 }
 async function read(asset){
  const bytes=await get(asset.bundle);return bytes.slice(asset.bundleOffset,asset.bundleOffset+bundleMemberLength(asset));
 }
 async function withBundle(spec,use){const bytes=await get(spec);return use(asset=>{if(asset.bundle?.sha256!==spec.sha256)fail('vector bundle group mismatch');return bytes.slice(asset.bundleOffset,asset.bundleOffset+bundleMemberLength(asset));});}
 return Object.freeze({prepare,read,withBundle,clear(){generation++;rows.clear();flights.clear();}});
}
export function createVectorWorldLoader({load,prepareBundles=null,cacheBytes=32*1024*1024,planBytes=48*1024*1024,globalPlanBudget=0,concurrent=8}){
 const chunks=new Map(),flights=new Map(),plans=new Map(),flightBytes=new Map(),queue=[];let closed=false,activeGets=0,foreground=0,sourcePreflight=null,sourcePreflightAssembled=0,sourcePreflightAdopted=0;const preparedSourcePlans=new WeakSet();
 const limit=Math.max(1,Math.floor(concurrent)),bytesOf=value=>value.rows.byteLength+(value.rootPointers?.byteLength??0)+(value.certificate?.slots.byteLength??0);
 // Both foreground and queued-intent consumers share one bounded set of
 // chunk requests. A flight is entered before waiting for an admission
 // slot so an actual frame can join without issuing a second decode.
 function pump(){
  while(!closed&&activeGets<limit&&queue.length){
   const {t,id,resolve,reject}=queue.shift();activeGets++;
   Promise.resolve().then(()=>load(t.asset)).then(raw=>{
    const chunk=decodeVectorWorldChunk(raw),wanted=Array.from({length:t.count},(_,i)=>key(t.x+i,t.y));
    if(JSON.stringify(chunk.addresses.map(a=>key(a.x,a.y)))!==JSON.stringify(wanted))fail('root descriptor mismatch');
    if(!closed&&bytesOf(chunk)<=cacheBytes){setLruEntry(chunks,id,chunk);trimLruEntries(chunks,null,cacheBytes,bytesOf);}
    return chunk;
   }).then(resolve,reject).finally(()=>{activeGets--;pump();});
  }
 }
 function get(t){
  const id=t.asset.sha256,old=touchLruEntry(chunks,id);if(old)return Promise.resolve(old);
  if(flights.has(id))return flights.get(id);
  const job=new Promise((resolve,reject)=>queue.push({t,id,resolve,reject})).finally(()=>{flights.delete(id);flightBytes.delete(id);});
  flights.set(id,job);flightBytes.set(id,t.asset.decodedBytes+(t.asset.compressedBytes??0));pump();return job;
 }
 function samePreflightContext(a,b){return ['day','generation','sourceDigest','contextRevision','navigationEpoch','width','height','viewportWidth','viewportHeight','dpr'].every(k=>Object.is(a[k],b[k]));}
 function plannedCovers(job,index,c){return job.index===index&&samePreflightContext(job.context,c)&&!job.controller.signal.aborted&&planVectorWorldChunks(index.chunks,c).every(t=>job.locations.has(t.y+':'+t.x));}
 function adoptPrepared(world){if(preparedSourcePlans.delete(world))sourcePreflightAdopted++;return world;}
 async function prepare(index,c,{signal}={},internal=null){
  if(closed)fail('disposed');signal?.throwIfAborted();
  const candidate=internal?null:sourcePreflight;
  if(candidate){
   if(plannedCovers(candidate,index,c)){
    candidate.users++;
    try{const world=await waitForConsumer(candidate.promise,signal);signal?.throwIfAborted();if(world.covers(c))return adoptPrepared(world);}
    catch(error){signal?.throwIfAborted();if(closed)throw error;}
    finally{candidate.users--;if(!candidate.live&&!candidate.users)candidate.controller.abort();}
   }else if(!candidate.users){candidate.live=false;candidate.controller.abort();}
  }
  const check=()=>{signal?.throwIfAborted();if(internal&&!internal.users&&!internal.canContinue())throw new DOMException('Exact source preflight no longer admitted','AbortError');};
  foreground++;
  try{
  const recent=[...plans].reverse();
  for(const [priorKey,prior]of recent)if(prior.index===index&&prior.covers(c)){touchLruEntry(plans,priorKey);return internal?prior:adoptPrepared(prior);}
  let needed=internal?.needed??vectorWorldNavigationChunks(index,c,{reserveBudget:Math.min(16*1024*1024,Math.floor(planBytes*.25))});
  // If the local navigation reserve already needs every transport bundle,
  // completing the global coarse table adds no network bytes. Preserve a
  // single whole-world table immediately when the resident budget allows.
  // Otherwise begin viewport-first and promote on a later nonresident view.
  if(!internal&&globalPlanBudget>0&&index.chunks.every(t=>coarseFits(t,c))){
   const global=index.chunks.map(t=>({...t,asset:t.coarseAsset,lod:'coarse'})),localTransport=transportBytes(needed),globalTransport=transportBytes(global);
   const sameTransport=Number.isFinite(localTransport)&&globalTransport<=localTransport;
   if(estimateVectorPlanResidentBytes(global)<=globalPlanBudget&&(sameTransport||recent.some(([,p])=>p.index===index)))needed=global;
  }
  if(!needed.length)fail('empty visible vector plan');
  const hashes=needed.map(t=>t.asset.sha256),k=JSON.stringify(hashes);
  const previous=touchLruEntry(plans,k);if(previous&&previous.index===index)return internal?previous:adoptPrepared(previous);
  const bundleJob=prepareBundles?prepareBundles(needed.filter(t=>!chunks.has(t.asset.sha256)&&!flights.has(t.asset.sha256)).map(t=>t.asset),signal):null;
  if(!internal&&bundleJob)await bundleJob;
  if(internal&&bundleJob)bundleJob.catch(()=>{});
  check();
  const promiseRows=Array(needed.length),order=needed.map((_,i)=>i);let cursor=0;
  // Keep the existing early overlap: launch standalone reads while the
  // shared bundle transport uploads. Original root order is unchanged.
  if(internal)order.sort((a,b)=>Number(!!needed[a].asset.bundle)-Number(!!needed[b].asset.bundle));
  const reads=Array.from({length:Math.min(Math.max(1,concurrent),needed.length)},async()=>{
   for(;;){check();const i=order[cursor++];if(i===undefined)return;promiseRows[i]=await get(needed[i]);}
  });
  await Promise.all(internal&&bundleJob?[bundleJob,...reads]:reads);
  check();
  const world=mergeVectorWorldChunks(promiseRows),keys=new Set(hashes),locations=new Map(needed.map(t=>[t.y+':'+t.x,t.lod]));
  const complete=locations.size===index.chunks.length&&index.chunks.every(t=>locations.has(t.y+':'+t.x)),allExact=complete&&needed.every(t=>t.lod==='exact'),uniformCoarse=complete&&needed.every(t=>t.lod==='coarse'&&t.coarseTolerance===needed[0].coarseTolerance);
  // A complete world has no geometric coverage test. For uniform coarse
  // coverage only the existing scalar screen-error threshold can change.
  const certificate=complete&&uniformCoarse&&estimateVectorPlanResidentBytes(needed)+world.rootCount*64*16<=Math.min(globalPlanBudget,planBytes)?buildVectorPointCertificates(world,8):null;
  // Frame admission, fallback admission and the final GPU validation often
  // ask the same immutable camera for coverage. Share one cull result across
  // those checks; a changed camera or raster/viewport still rechecks it.
  let coverageMemo=null;
  function localCoverage(c){
   const k=[c.viewportWidth,c.viewportHeight,c.width,c.height,c.dpr];
   if(coverageMemo?.camera===c.camera&&k.every((v,i)=>Object.is(v,coverageMemo.key[i])))return coverageMemo;
   const visible=planVectorWorldChunks(index.chunks,c),geometry=complete||visible.every(t=>locations.has(t.y+':'+t.x));
   const precision=visible.every(t=>keys.has((coarseFits(t,c)?t.coarseAsset:t.asset).sha256)||locations.get(t.y+':'+t.x)==='exact');
   return coverageMemo={camera:c.camera,key:k,geometry,precision};
  }
  const result={...world,certificate,index,day:index.day,range:index.range,sourceDigest:index.sourceDigest,archiveSha256:index.archiveSha256,physicalSha256:index.physicalSha256,
   covers:context=>allExact||uniformCoarse&&coarseFits(needed[0],context)||(!uniformCoarse&&localCoverage(context).precision),
   coversGeometry:context=>complete||localCoverage(context).geometry};
  if(internal){sourcePreflightAssembled++;preparedSourcePlans.add(result);}
  if(!closed&&bytesOf(result)<=planBytes){setLruEntry(plans,k,result);trimLruEntries(plans,null,planBytes,bytesOf);}
  return result;
  }finally{foreground--;}
 }
 // Assemble only a bounded exact plan for a real queued pinch, using
 // the normal authenticated chunk flights and plan cache. A foreground
 // camera may join this one assembly only when exact coverage already
 // follows from its selected chunk addresses. No GPU state is touched.
 async function preflight(index,c,{signal,canContinue=()=>true}={}){
  if(closed||foreground||sourcePreflight||signal?.aborted||!canContinue()||historicRoleCoarseFits(c)||[...plans.values()].some(p=>p.index===index&&p.covers(c)))return false;
  const needed=vectorWorldNavigationChunks(index,c,{reserveBudget:Math.min(16*1024*1024,Math.floor(planBytes*.25))});
  if(!needed.length||needed.some(t=>t.lod!=='exact'||!Number.isSafeInteger(t.asset.decodedBytes)||t.asset.decodedBytes<=0||!Number.isSafeInteger(t.asset.compressedBytes)||t.asset.compressedBytes<=0))return false;
  const missing=[...new Map(needed.filter(t=>!chunks.has(t.asset.sha256)&&!flights.has(t.asset.sha256)).map(t=>[t.asset.sha256,t.asset])).values()];
  const chunkReserve=missing.reduce((n,a)=>n+a.decodedBytes+a.compressedBytes,0)+[...chunks.values()].reduce((n,v)=>n+bytesOf(v),0)+[...flightBytes.values()].reduce((n,v)=>n+v,0);
  const planReserve=ROOT_TABLE_BYTES+needed.reduce((n,t)=>n+t.asset.decodedBytes,0)+[...plans.values()].reduce((n,v)=>n+bytesOf(v),0);
  // Reserve the full decoded receipts, not merely the estimated merged
  // rows. No resident plan or chunk may be evicted for speculative work.
  if(chunkReserve>cacheBytes||planReserve>planBytes)return false;
  const controller=new AbortController(),job={index,context:c,needed,locations:new Set(needed.map(t=>t.y+':'+t.x)),controller,users:0,live:true,canContinue};
  sourcePreflight=job;
  const cancel=()=>{job.live=false;if(!job.users)controller.abort();};
  signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
  job.promise=prepare(index,c,{signal:controller.signal},job).finally(()=>{signal?.removeEventListener('abort',cancel);if(sourcePreflight===job)sourcePreflight=null;});
  try{const world=await waitForConsumer(job.promise,signal);return !closed&&!signal?.aborted&&world.covers(c);}
  finally{job.live=false;if(!job.users)controller.abort();}
 }
 // Bundle transfers and standalone exact asset reads may overlap the
 // accepted GPU frame. Standalone reads use the normal verified get()
 // path, never a second speculative raw cache or assembled render plan.
 async function prefetch(index,c,{signal}={}){
  if(closed||!prepareBundles||signal?.aborted||foreground||historicRoleCoarseFits(c)||[...plans.values()].some(p=>p.index===index&&p.covers(c)))return false;
  const needed=vectorWorldNavigationChunks(index,c,{reserveBudget:Math.min(16*1024*1024,Math.floor(planBytes*.25))});
  const missing=needed.filter(t=>t.lod==='exact'&&!chunks.has(t.asset.sha256)&&!flights.has(t.asset.sha256));
  // Reserve conservatively by the complete authenticated decoded+packed
  // lengths, without evicting any currently resident chunk for speculation.
  let available=Math.max(0,cacheBytes-[...chunks.values()].reduce((n,v)=>n+bytesOf(v),0)-[...flightBytes.values()].reduce((n,v)=>n+v,0));
  const standalone=[];for(const t of missing){const a=t.asset;if(a.bundle)continue;const reserve=a.decodedBytes+a.compressedBytes;if(!Number.isFinite(reserve)||reserve<=0||reserve>available)continue;available-=reserve;standalone.push(t);}
  let cursor=0;
  const bundleJob=prepareBundles(missing.filter(t=>t.asset.bundle).map(t=>t.asset),signal);
  const chunkJobs=Array.from({length:Math.min(limit,standalone.length)},async()=>{for(;;){
   signal?.throwIfAborted();if(closed||foreground||flights.size>=limit)return;
   const t=standalone[cursor++];if(!t)return;await get(t);
  }});
  await Promise.all([bundleJob,...chunkJobs]);return !closed&&!signal?.aborted;
 }
 return Object.freeze({prepare,prefetch,preflight,clear(){closed=true;sourcePreflight?.controller.abort();sourcePreflight=null;for(const row of queue.splice(0))row.reject(new DOMException('Vector loader disposed','AbortError'));chunks.clear();flights.clear();flightBytes.clear();plans.clear();},stats:()=>({sourcePreflightAssembled,sourcePreflightAdopted,chunks:chunks.size,plans:plans.size,bytes:[...chunks.values(),...plans.values()].reduce((n,v)=>n+bytesOf(v),0)})});
}

// Historical programs use independent role content IDs, not one complete
// world file per date. load() must authenticate the immutable asset receipt
// and return its decoded bytes, just like the current-world loader.
const HISTORIC_ROLES=['territory','land','water','lake'];
const historicDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const nextHistoricDay=d=>{const value=new Date(d+'T00:00:00Z');value.setUTCDate(value.getUTCDate()+1);return value.toISOString().slice(0,10);};
export function historicRoleWindows(value,pins=value){
 const from=value?.from,to=value?.to,windows=value?.windows??[{from,to}],expected=pins?.windows??[{from,to}];
 if(!historicDay(from)||!historicDay(to)||!Array.isArray(windows)||!windows.length||windows[0]?.from!==from||windows.at(-1)?.to!==to||JSON.stringify(windows)!==JSON.stringify(expected))fail('historic role calendar windows');
 for(const [i,w]of windows.entries())if(!historicDay(w.from)||!historicDay(w.to)||w.from>w.to||i&&windows[i-1].to>=w.from)fail('historic role calendar window ordering');
 return windows.map(w=>({from:w.from,to:w.to}));
}
function historicRoleCovers(windows,day){return windows.some(w=>w.from<=day&&day<=w.to);}
function historicRoleEpochs(list,windows,assets){
 if(!Array.isArray(list)||!list.length)fail('historic role epoch coverage');
 let cursor=0;
 for(const w of windows){
  let expected=w.from,done=false;
  while(cursor<list.length){const r=list[cursor++];if(!Array.isArray(r)||r.length!==3||!historicDay(r[0])||!historicDay(r[1])||r[0]!==expected||r[0]>r[1]||r[1]>w.to||!assets.has(r[2]))fail('historic role epoch range');
   if(r[1]===w.to){done=true;break;}expected=nextHistoricDay(r[1]);}
  if(!done)fail('historic role epoch coverage');
 }if(cursor!==list.length)fail('historic role epoch outside windows');
}
export function createHistoricRoleProgramLoader({index,pins,load,withBundle=null,decodeBundleMember=null,cacheBytes=32*1024*1024,storedBudget=0,planBytes=48*1024*1024,pagedBudget=0,pagedPhysicalManifest=null,prepareBundles=null,packedStrokeProvider=null,packedStrokeScratchBytes=0,concurrent=8}){
 if(index?.schema!==1||!['sourceDigest','archiveSha256','physicalSha256'].every(k=>hex(index[k])&&index[k]===pins?.[k])||!historicDay(index.from)||!historicDay(index.to)||index.from>index.to||!Array.isArray(index.roots)||typeof load!=='function')fail('historic role index identity');
 const windows=historicRoleWindows(index,pins),assets=new Map(Object.entries(index.assets??{})),coarseOnly=index.coarseOnly===true;
 if(coarseOnly!==(pins?.coarseOnly===true)||coarseOnly&&(index.coarseByExact||index.coarseTolerance!==.025||!hex(index.coarseDerivationSha256)||index.coarseDerivationSha256!==pins.coarseDerivationSha256)||!coarseOnly&&(index.coarseOnly!==undefined||index.coarseDerivationSha256!==undefined))fail('historic coarse-only identity');
 const bundles=new Map();
 for(const [id,a]of assets){
  if(!hex(id)||a?.sha256!==id||!hex(a.decodedSha256)||a.encoding!=='gzip'||a.url!=='assets/data/analytic-source/role-program-'+id+'.bin.gz'||![a.decodedBytes,a.compressedBytes].every(n=>Number.isSafeInteger(n)&&n>0)||a.decodedBytes>64*1024*1024)fail('historic role asset receipt');
  if(a.bundle){const b=a.bundle,o=a.bundleOffset,raw=decodedBundle(b),extent=raw?b.decodedBytes:b.compressedBytes,size=bundleMemberLength(a);
   if(!hex(b.sha256)||b.url!=='assets/data/analytic-source/vector-bundle-'+b.sha256+(raw?'.bin.gz':'.bin')||b.encoding!==(raw?'gzip':'identity')||!Number.isSafeInteger(b.compressedBytes)||b.compressedBytes<1||b.compressedBytes>2*1024*1024||raw&&(!hex(b.decodedSha256)||!Number.isSafeInteger(b.decodedBytes)||b.decodedBytes<1||b.decodedBytes>8*1024*1024)||!raw&&(b.memberEncoding!==undefined||b.decodedBytes!==b.compressedBytes)||!Number.isSafeInteger(o)||o<0||o+size>extent)fail('historic role bundle receipt');
   let group=bundles.get(b.sha256);if(!group){group={spec:b,ranges:[]};bundles.set(b.sha256,group);}else if(JSON.stringify(group.spec)!==JSON.stringify(b))fail('historic role conflicting bundle');group.ranges.push([o,o+size]);
  }else if(a.bundleOffset!==undefined)fail('historic role orphan bundle offset');
 }
 for(const {spec,ranges}of bundles.values()){let end=0;for(const [a,b]of ranges.sort((x,y)=>x[0]-y[0])){if(a!==end)fail('historic role bundle gap');end=b;}if(end!==(decodedBundle(spec)?spec.decodedBytes:spec.compressedBytes))fail('historic role bundle extent');}
 const roots=new Map(),exactIds=new Set(),validAddress=a=>a?.depth===-4&&Number.isInteger(a.x)&&Number.isInteger(a.y)&&a.x>=0&&a.x<VECTOR_ROOT_COLS&&a.y>=0&&a.y<VECTOR_ROOT_ROWS;
 for(const item of index.roots){
  const a=item.address;if(!validAddress(a)||roots.has(key(a.x,a.y)))fail('historic role root duplicate or invalid');
  const roles={};
  for(const role of HISTORIC_ROLES){const list=item.roles?.[role];historicRoleEpochs(list,windows,assets);for(const row of list)exactIds.add(row[2]);
   roles[role]=list.map(row=>[...row]);
  }roots.set(key(a.x,a.y),roles);
 }
 const coarseByExact=coarseOnly?new Map([...exactIds].map(id=>[id,id])):index.coarseByExact?new Map(Object.entries(index.coarseByExact)):null;
 if(coarseByExact&&(index.coarseTolerance!==.025||coarseByExact.size!==exactIds.size||[...exactIds].some(id=>!assets.has(coarseByExact.get(id)))))fail('coarse role program coverage');
 if(coarseOnly&&exactIds.size!==assets.size)fail('unreferenced historic coarse-only asset');
 if(!coarseByExact&&index.coarseTolerance!==undefined)fail('coarse role receipt without programs');
 const selectId=(id,coarse)=>coarse?coarseByExact.get(id):id;
 // Admit a bounded calendar window against the union of its authenticated
 // coarse programs, not against one date or an arbitrary fragment limit.
 // Old and new published frames may coexist; retain two certificate plans
 // per varying window and let the normal plan LRU retain additional ones
 // whenever its measured resident budget permits.
 const bindingKey=names=>JSON.stringify(Object.entries(names??{}).map(([face,item])=>[face,item?.id]));
 let paged=null;const pagedWindows=[],pagedRawUses=new Map();
 if(pagedBudget>0&&coarseByExact&&roots.size===VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS){
  let uses=new Map(),certBytes=0,maxPages=0;const pageRows=16384,pageBytes=pageRows*16,limit=Math.min(planBytes,pagedBudget),certSize=VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS*(64*16+16);
  // If an old, very broad window cannot fit the resident arena, keep the
  // modern window eligible. Flat rendering remains the existing fallback.
  for(const w of [...windows].reverse()){
   const roleUses=new Map(),events=new Set([w.from]);
   for(const data of roots.values())for(const role of HISTORIC_ROLES){
    let last=null;for(const [from,to,exact]of data[role]){
     if(to<w.from||from>w.to)continue;const id=coarseByExact.get(exact);
     roleUses.set(role+':'+id,{role,id});
     if(last!==null&&last!==id&&from>w.from)events.add(from);last=id;
    }
   }
   const bindings=new Map();let bounded=true;
   if(pagedPhysicalManifest){
    const frames=pagedPhysicalManifest.frames?.filter(f=>f.from<=w.to&&w.from<=f.to)??[];let expected=w.from,lastBinding=null;
    for(const f of frames){
     if(f.from>expected||f.to<expected){bounded=false;break;}
     const water=pagedPhysicalManifest.palette?.[f.palette?.water],lake=pagedPhysicalManifest.palette?.[f.palette?.lake];
     if(!water||!lake){bounded=false;break;}const pair=[bindingKey(water),bindingKey(lake)],signature=JSON.stringify(pair);bindings.set(signature,pair);
     if(lastBinding!==null&&lastBinding!==signature&&f.from>w.from)events.add(f.from);lastBinding=signature;
     if(f.to>=w.to){expected=null;break;}expected=nextHistoricDay(f.to);
    }
    if(expected!==null||!bindings.size)bounded=false;
   }else if(w.from===w.to)bindings.set('singleton:'+w.from,null);
   else bounded=false;
   if(!bounded)continue;
   const candidate=new Map(uses);
   for(const {role,id}of roleUses.values()){
    if(role==='water'||role==='lake')for(const [signature,pair]of bindings){const key=pair?pair[role==='water'?0:1]:signature;candidate.set(role+':'+id+':'+key,assets.get(id).decodedBytes);}
    else candidate.set(role+':'+id,assets.get(id).decodedBytes);
   }
   const cap=ROOT_TABLE_BYTES+[...candidate.values()].reduce((n,b)=>n+b,0),pages=Math.ceil(cap/pageBytes),cert=certBytes+Math.min(2,events.size)*certSize;
   if(!Number.isSafeInteger(pages)||pages<=0||pages*pageRows>2048*2048||pages*pageBytes+cert>limit)continue;
   uses=candidate;maxPages=pages;certBytes=cert;pagedWindows.push({...w,bindings});
  }
  if(pagedWindows.length&&maxPages>0){paged=createDirectPagedRoles({pageRows,maxPages});for(const key of uses.keys()){const id=key.split(':',3)[1];pagedRawUses.set(id,(pagedRawUses.get(id)??0)+1);}}
 }
 const cache=new Map(),stored=new Map(),flights=new Map(),plans=new Map(),usage=new Map(),installedIds=new Set();let closed=false,storedBytes=0;
 for(const item of index.roots)for(const role of HISTORIC_ROLES)for(const [from,to,id]of item.roles[role]){const prior=usage.get(id);if(prior){if(from<prior.from)prior.from=from;if(to>prior.to)prior.to=to;}else usage.set(id,{from,to});}
 const shared=new Set([...usage].filter(([,r])=>r.from<=index.from&&r.to>=index.to).flatMap(([id])=>coarseByExact?[id,coarseByExact.get(id)]:[id]));
 function retainStored(id,bytes){
  if(closed||!Number.isFinite(storedBudget)||storedBudget<=0||!(bytes instanceof ArrayBuffer)||bytes.byteLength>storedBudget)return;
  const old=stored.get(id);if(old){storedBytes-=old.byteLength;stored.delete(id);}stored.set(id,bytes);storedBytes+=bytes.byteLength;
  while(storedBytes>storedBudget){let victim;for(const key of stored.keys())if(!shared.has(key)){victim=key;break;}victim??=stored.keys().next().value;const value=stored.get(victim);stored.delete(victim);storedBytes-=value.byteLength;}
 }
 function idAt(list,day){let lo=0,hi=list.length;while(lo<hi){const m=(lo+hi)>>>1;if(list[m][1]<day)lo=m+1;else hi=m;}return list[lo][2];}
 function get(id,loadMember=load,retainDecoded=true){
  const old=touchLruEntry(cache,id);if(old)return Promise.resolve(old.program);if(flights.has(id))return flights.get(id);
  const asset=assets.get(id),job=Promise.resolve().then(()=>{const packed=touchLruEntry(stored,id);return packed&&decodeBundleMember?decodeBundleMember(asset,packed):loadMember(asset);}).then(raw=>{
   if(raw?.byteLength!==asset.decodedBytes)fail('historic role program byte receipt');
   const program=decodeVectorRoleProgram(raw);if(retainDecoded&&!closed&&asset.decodedBytes<=cacheBytes){setLruEntry(cache,id,{program,bytes:asset.decodedBytes});trimLruEntries(cache,null,cacheBytes,r=>r.bytes);}return program;
  }).finally(()=>flights.delete(id));flights.set(id,job);return job;
 }
 async function prepare(day,addresses,{physicalNames={},signal,coarse=false,context}={}){
  if(coarseOnly&&(!coarse||!context||!(context.camera.view.zoom<5)||!historicRoleCoarseFits(context)))fail('historic coarse-only zoom admission');
  if(closed||coarse&&!coarseByExact||!historicDay(day)||!historicRoleCovers(windows,day)||!Array.isArray(addresses)||!addresses.length)fail('historic role date or plan');
  signal?.throwIfAborted();const seen=new Set(),wanted=addresses.map(address=>{
   if(!validAddress(address))fail('historic role root missing or duplicate');
   const id=key(address.x,address.y),roles=roots.get(id);if(!roles||seen.has(id))fail('historic role root missing or duplicate');seen.add(id);
   return{address,ids:HISTORIC_ROLES.map(role=>selectId(idAt(roles[role],day),coarse))};
  });
  // Geometry can be reused even when paint or dated owner histories change.
  // The physical program's numeric face IDs must still map to the same IDs.
  const physicalKey=HISTORIC_ROLES.slice(1).map(role=>Object.entries(physicalNames[role]??{}).map(([face,item])=>[face,item?.id]));
  const admittedWindow=pagedWindows.find(w=>w.from<=day&&day<=w.to),binding=JSON.stringify([bindingKey(physicalNames.water),bindingKey(physicalNames.lake)]),admitted=admittedWindow&&(admittedWindow.bindings.has(binding)||admittedWindow.bindings.has('singleton:'+day)),direct=!!(paged&&coarse&&wanted.length===VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS&&admitted);
  const planKey=JSON.stringify([direct,wanted.map(r=>[r.address.x,r.address.y,r.ids]),direct?binding:physicalKey]),prior=touchLruEntry(plans,planKey);if(prior)return prior;
  const tx=direct?paged.begin(physicalNames):null,records=new Map(),missing=new Map();
  if(tx)for(const row of wanted)for(const [i,role]of HISTORIC_ROLES.entries()){const id=row.ids[i],k=role+':'+id;if(records.has(k))continue;const existing=tx.lookup(role,id);if(existing)records.set(k,existing);else{let neededRoles=missing.get(id);if(!neededRoles)missing.set(id,neededRoles=new Set());neededRoles.add(role);}}
  const needed=tx?[...missing.keys()]:[...new Set(wanted.flatMap(r=>r.ids))],loaded=new Map(),byTransport=new Map();let cursor=0;
  // Concurrent workers own independent transport groups. Process members of
  // a group together so its compressed bytes are not evicted midway through
  // decoding, and another worker does not spend its slot on the same fetch.
  for(const id of needed){const a=assets.get(id),transport=a.bundle?.sha256??id;if(!byTransport.has(transport))byTransport.set(transport,[]);byTransport.get(transport).push(id);}
  const groups=[...byTransport.values()];
  await Promise.all(Array.from({length:Math.min(Math.max(1,Math.min(concurrent,8)),groups.length)},async()=>{for(;;){
   signal?.throwIfAborted();const i=cursor++;if(i>=groups.length)return;const group=groups[i],bundle=assets.get(group[0]).bundle;
   async function readGroup(loadMember){for(const id of group){signal?.throwIfAborted();const program=await get(id,loadMember,!tx);signal?.throwIfAborted();if(tx){for(const role of missing.get(id))records.set(role+':'+id,tx.install(role,id,program));}else loaded.set(id,program);}}
   if(bundle&&withBundle&&decodeBundleMember&&group.some(id=>!cache.has(id)&&!flights.has(id)&&!stored.has(id)))await withBundle(bundle,read=>readGroup(async a=>{const packed=read(a),raw=await decodeBundleMember(a,packed);// A directly installed program is already authoritative in the paged arena.
      // Keep a second raw member copy only if another admitted role or
      // physical binding can need the same original bytes.
      if(!tx||(pagedRawUses.get(a.sha256)??0)>1)retainStored(a.sha256,packed);return raw;}));
   else await readGroup(load);
  }}));
  signal?.throwIfAborted();if(closed)fail('historic role loader disposed');
  let world;
  if(tx){for(const r of wanted)tx.attach(r.address,Object.fromEntries(HISTORIC_ROLES.map((role,i)=>[role,records.get(role+':'+r.ids[i])])));const pending=tx.finish();world=pending.world;world.certificate=buildVectorPointCertificates(world,8);signal?.throwIfAborted();paged.commit(pending);for(const row of wanted)for(const id of row.ids)installedIds.add(id);}
  else world=mergeVectorRolePrograms(wanted.map(r=>({address:r.address,roles:Object.fromEntries(HISTORIC_ROLES.map((role,i)=>[role,loaded.get(r.ids[i])]))})),{physicalNames});
  // Keep the existing global far-view exact point certificates; otherwise
  // replacing the old vector transport would add expensive GPU lookups.
  if(!tx&&coarse&&wanted.length===VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS&&world.rows.byteLength+world.rootCount*64*16<=planBytes)world.certificate=buildVectorPointCertificates(world,8);
  // Preview derivative readiness contract. Exact source table remains active;
  // only choose this path for complete admitted coarse worlds. The surface
  // may request it asynchronously and keep its original vector worker fallback.
  if(coarseOnly&&coarse&&world.certificate&&wanted.length===VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS&&packedStrokeProvider){
   const frame=packedStrokeFrameIdentity(index,day,physicalNames);if(frame){world.packedStrokeScratchBytes=packedStrokeScratchBytes;world.requestPackedStrokePlan=(c,options,{signal,maxWorkingBytes}={})=>{if(closed||!(c.camera?.view?.zoom<5)||!historicRoleCoarseFits(c))return Promise.resolve(null);return packedStrokeProvider(frame,world,{context:{...c,coarseAdmitted:true},options,signal,maxWorkingBytes});};}
  }
  const planSize=w=>(w.pagedRows?w.pagedRows.roots.byteLength+w.territory.length*16+w.physical.length*16:w.rows.byteLength)+(w.certificate?.slots.byteLength??0),remaining=Math.max(0,planBytes-(paged?.stats().bytes??0));
  if(planSize(world)<=remaining){setLruEntry(plans,planKey,world);trimLruEntries(plans,null,remaining,planSize);}
  return world;
 }
 const globalAddresses=roots.size===VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS?Object.freeze(index.roots.map(r=>r.address)):null;
 const globalPlan=globalAddresses?Object.freeze({addresses:globalAddresses,coarse:true,global:true,...(coarseOnly?{coarseOnly:true}:{})}):null;let globalAdmissionDay=null,globalAdmission=false;
 function displayPlan(day,c){
  if(closed||!historicDay(day)||!historicRoleCovers(windows,day))fail('historic role date or plan');
  const coarse=!!coarseByExact&&historicRoleCoarseFits(c);if(coarseOnly&&(!coarse||!(c.camera.view.zoom<5)))fail('historic coarse-only zoom admission');
  const local=()=>({addresses:planHistoricVectorNavigationRoots(c,-4),coarse,global:false,...(coarseOnly?{coarseOnly:true}:{})});
  if(!coarse||!globalAddresses)return local();
  if(globalAdmissionDay!==day){
   let bytes=ROOT_TABLE_BYTES;
   for(const data of roots.values())for(const role of HISTORIC_ROLES)bytes+=assets.get(selectId(idAt(data[role],day),true)).decodedBytes;
   // Count every root attachment (not merely distinct compressed files).
   // Both the index and admission budget are fixed for this loader.
   globalAdmission=bytes+VECTOR_ROOT_COLS*VECTOR_ROOT_ROWS*64*16<=planBytes;globalAdmissionDay=day;
  }
  return globalAdmission?globalPlan:local();
 }
 // Start bounded immutable transfer in parallel with the document's date
 // switch; never start a second page-arena transaction or source compiler.
 // The actual frame still owns admission and all byte/geometry validation.
 async function prefetch(day,c,{signal}={}){
  if(closed||!prepareBundles||signal?.aborted)return false;const plan=displayPlan(day,c);
  if(!plan.global||!plan.coarse)return false;
  const needed=new Set();for(const address of plan.addresses)for(const role of HISTORIC_ROLES){const id=selectId(idAt(roots.get(key(address.x,address.y))[role],day),true);if(!installedIds.has(id)&&!cache.has(id)&&!stored.has(id)&&!flights.has(id))needed.add(id);}
  if(!needed.size)return true;
  await prepareBundles([...needed].map(id=>assets.get(id)),signal);return !closed&&!signal?.aborted;
 }
 return Object.freeze({prepare,displayPlan,prefetch,clear(){closed=true;cache.clear();stored.clear();storedBytes=0;flights.clear();plans.clear();installedIds.clear();paged=null;},stats:()=>({programs:cache.size,plans:plans.size,bytes:[...cache.values()].reduce((n,r)=>n+r.bytes,0),storedMembers:stored.size,storedBytes,paged:paged?.stats()})});
}

// Raw face-owner rows are a separate authenticated timeline. Program bytes
// and GPU geometry can remain identical across a transfer of sovereignty.
export function createHistoricRoleOwnerResolver(table,pins){
 if(table?.schema!==1||!['sourceDigest','archiveSha256'].every(k=>hex(table[k])&&table[k]===pins[k])||table.from!==pins.from||table.to!==pins.to||!historicDay(table.from)||!historicDay(table.to)||table.from>table.to||!Array.isArray(table.histories))fail('historic owner source identity');
 const windows=historicRoleWindows(table,pins),histories=new Map(),memo=new WeakMap();
 for(const [face,rows]of table.histories){
  if(!Number.isSafeInteger(face)||face<=0||histories.has(face)||!Array.isArray(rows))fail('historic owner face receipt');
  const list=rows.map(row=>({...row,ids:Array.isArray(row.ids)?[...row.ids]:null}));
  for(const [i,r]of list.entries())if(!historicDay(r.from)||!historicDay(r.to)||r.from>r.to||!r.ids||r.ids.some(id=>typeof id!=='string'||!id)||new Set(r.ids).size!==r.ids.length||i&&list[i-1].to>=r.from)fail('historic owner interval');
  histories.set(face,list);
 }
 function resolve(world,day){
  if(!historicDay(day)||!historicRoleCovers(windows,day)||!Array.isArray(world?.territory))fail('historic owner date or program');
  let dates=memo.get(world);if(!dates){dates=new Map();memo.set(world,dates);}
  const prior=touchLruEntry(dates,day);if(prior)return prior;
  const wanted=new Set(world.activeFaceIds??world.territory.flatMap(s=>s.faces)),out=new Map();
  for(const face of wanted){const list=histories.get(face);if(!list)fail('historic owner missing face '+face);
   let lo=0,hi=list.length;while(lo<hi){const m=(lo+hi)>>>1;if(list[m].to<day)lo=m+1;else hi=m;}
   const row=list[lo];if(!row||row.from>day||!row.ids.length)fail('historic owner inactive face '+face);
   out.set(face,row.ids);
  }setLruEntry(dates,day,out);while(dates.size>4)dates.delete(dates.keys().next().value);return out;
 }
 return Object.freeze({resolve});
}

// Historical close-ups compile only geographical roots actually intersecting
// the view. No whole 32-degree pack is generated for a single street-scale
// viewport. Missing subroots are never admitted as visible coverage.
const historicBounds=new Map(),historicPosePlans=new WeakMap();
export function planHistoricVectorRoots(c,depth=-4,padding=8,horizonPadding=1e-7){
 if(!Number.isInteger(depth)||depth< -4||depth>0)fail('historic vector depth');
 const planKey=JSON.stringify([depth,padding,horizonPadding,c.viewportWidth,c.viewportHeight]);let pose=historicPosePlans.get(c.camera);if(!pose){pose=new Map();historicPosePlans.set(c.camera,pose);}const cached=pose.get(planKey);if(cached)return cached;
 const test=createGlobeRangeCuller(c.camera.frame,c.viewportWidth,c.viewportHeight,padding,{horizonPadding}),out=[];
 function visit(x,y,d){
  const k=[d,x,y].join(':');let b=historicBounds.get(k);if(!b){const step=4/2**(d+4),west=x*step-180,east=west+step,south=y*step-90,north=south+step;
  const xs=[west,east,...[-180,-90,0,90,180].filter(v=>v>west&&v<east)],ys=[south,north,...[0].filter(v=>v>south&&v<north)];b=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];
  for(const lon of xs)for(const lat of ys){const v=globeVector([lon,lat]);for(let i=0;i<3;i++){b[i]=Math.min(b[i],v[i]-1e-12);b[i+3]=Math.max(b[i+3],v[i]+1e-12);}}
  if(historicBounds.size>=24000)historicBounds.delete(historicBounds.keys().next().value);historicBounds.set(k,b);}
  if(!test(b))return;
  if(d===depth){out.push({depth:d,x,y});return;}
  for(let j=0;j<4;j++)visit(x*2+j%2,y*2+Math.floor(j/2),d+1);
 }
 for(let y=0;y<VECTOR_ROOT_ROWS;y++)for(let x=0;x<VECTOR_ROOT_COLS;x++)visit(x,y,-4);
 const result=Object.freeze(out.sort((a,b)=>a.y-b.y||a.x-b.x).map(Object.freeze));pose.set(planKey,result);return result;
}

export function planHistoricVectorNavigationRoots(c,depth=-4){const visible=planHistoricVectorRoots(c,depth),limit=visible.length+Math.max(4,Math.floor(visible.length*.18));for(const fraction of [.16,.08,.04]){const padding=Math.max(8,Math.round(Math.min(c.viewportWidth,c.viewportHeight)*fraction)),expanded=planHistoricVectorRoots(c,depth,padding,padding);if(expanded.length<=limit)return expanded;}return visible;}
