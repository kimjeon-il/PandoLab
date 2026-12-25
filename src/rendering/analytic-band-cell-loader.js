import {packVectorCell} from './analytic-vector-pack.js';
import {createAnalyticBandReader} from './globe-analytic-band-reader.js';
import {createCanonicalTileCompiler,verifyCanonicalCell} from './globe-analytic-compiler.js';
import {tileBounds,num} from './globe-analytic-rational.js';
import {buildAnalyticHierarchy} from './globe-analytic-hierarchy-source.js';

const fail=m=>{throw Error('Analytic cell loader: '+m);};
const key=a=>[a.depth,a.x,a.y].join('/');
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
function waitFor(shared,signal){
 if(!signal)return shared;
 signal.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason??new DOMException('Waiter cancelled','AbortError'));};
  signal.addEventListener('abort',abort,{once:true});
  Promise.resolve(shared).then(value=>{signal.removeEventListener('abort',abort);resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(error);});
 });
}
const dateOK=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;

// Source manifest digest must be supplied by admitted project metadata.
// The loader derives cells only from verified source ranges and signed incidence.
// No trust in arbitrary worker-returned content hashes or unrelated source revisions.
export async function createAnalyticBandCellLoader({manifest,manifestSha256,sourceDigest,getChunk,day,readIndex,rootDepth=-4,options={},maxBands=3,maxRoots=128,maxRootBytes=64*1024*1024,maxActiveScopeBytes=32*1024*1024,maxActiveScopes=45}={}){
 if(!dateOK(day)||!Number.isSafeInteger(rootDepth)||rootDepth< -4||rootDepth>0||![maxBands,maxRoots,maxRootBytes,maxActiveScopeBytes,maxActiveScopes].every(n=>Number.isSafeInteger(n)&&n>0))fail('invalid loader contract');
 const readScope=await createAnalyticBandReader(manifest,{manifestSha256,sourceDigest,getChunk});
 const bands=new Map(),roots=new Map(),pendingBands=new Map(),pendingRoots=new Map(),ownerChains=new Map(),activeScopes=new Map(),pendingScopes=new Map(),lifetime=new AbortController();let rootBytes=0,scopeBytes=0,disposed=false;
 function check(){if(disposed)throw new DOMException('Cell loader disposed','AbortError');}
 function scopeFor(address){
  const [,south,,north]=tileBounds(address).map(num);
  const band=manifest.bands.find(b=>b.bounds[0]<=south&&north<=b.bounds[1]);
  if(!band)fail('missing complete source band');
  return band.bounds;
 }
 // Keep bounded active source ranges, not every historical edition. Both
 // fills and strokes can consume the same authenticated date-local geometry.
 function scopeSize(source){let bytes=512+source.ownerHistories.size*128+source.arcEditions.size*256;for(const run of source.segments){bytes+=256+run.points.length*64;for(const p of run.points)for(const v of p)if(typeof v==='string')bytes+=v.length*2;}return bytes;}
 async function activeScope(bounds,{signal}={}){
   check();signal?.throwIfAborted();const k=JSON.stringify(bounds),old=activeScopes.get(k);
   if(old){activeScopes.delete(k);activeScopes.set(k,old);return old.source;}
   if(pendingScopes.has(k))return waitFor(pendingScopes.get(k),signal);
   const job=(async()=>{const source=await readScope(...bounds,{signal:lifetime.signal,projectedDay:day});check();
     const bytes=scopeSize(source);if(bytes<=maxActiveScopeBytes){while(activeScopes.size&&(activeScopes.size>=maxActiveScopes||scopeBytes+bytes>maxActiveScopeBytes)){const [key,v]=activeScopes.entries().next().value;activeScopes.delete(key);scopeBytes-=v.bytes;}activeScopes.set(k,{source,bytes});scopeBytes+=bytes;}return source;
   })().finally(()=>pendingScopes.delete(k));pendingScopes.set(k,job);return waitFor(job,signal);
 }
 async function bandRecordFor(bounds){
  check();const k=JSON.stringify(bounds),old=bands.get(k);
  if(old){bands.delete(k);bands.set(k,old);return old;}
  if(pendingBands.has(k))return pendingBands.get(k);
  const job=(async()=>{
   const source=await activeScope(bounds,{signal:lifetime.signal});
   if(!source.closedPlanarVerified)fail('uncertified source closure');
   for(const [face,rows] of source.ownerHistories){
    const active=rows.find(r=>r.from<=day&&day<=r.to)?.ids??[];
    const prior=ownerChains.get(face);
    if(prior&&JSON.stringify(prior)!==JSON.stringify(active))fail('inconsistent cross-band owner history');
    ownerChains.set(face,active);
   }
   const record={source,compiler:null};
   check();while(bands.size>=maxBands){const [k,c]=bands.entries().next().value;c.compiler?.releaseDate();bands.delete(k);}
   bands.set(k,record);return record;
  })().finally(()=>pendingBands.delete(k));
  pendingBands.set(k,job);return job;
 }
 async function compilerFor(bounds){const r=await bandRecordFor(bounds);check();if(!r.compiler){const hierarchy=readIndex?buildAnalyticHierarchy(readIndex,r.source,{projectedDay:day}):undefined;r.compiler=createCanonicalTileCompiler({...r.source,hierarchy},options);}return r.compiler;}
 function ensureOwnerScope(a,{signal}={}){check();signal?.throwIfAborted();return waitFor(bandRecordFor(scopeFor(a)),signal).then(()=>{check();signal?.throwIfAborted();});}
 function cacheRoot(root){
  const entries=new Map();
  function visit(cell){if(!verifyCanonicalCell(cell))fail('generated cell digest mismatch');entries.set(key(cell.address),cell);for(const child of cell.children)visit(child);}
  visit(root);const bytes=JSON.stringify(root).length*2,k=key(root.address);
  if(bytes>maxRootBytes)return {root,entries,bytes};
  while(roots.size&&(roots.size>=maxRoots||rootBytes+bytes>maxRootBytes)){const [old,v]=roots.entries().next().value;rootBytes-=v.bytes;roots.delete(old);}
  const result={root,entries,bytes};roots.set(k,result);rootBytes+=bytes;return result;
 }
 function validRootDepth(depth){return Number.isInteger(depth)&&depth>=rootDepth&&depth<=0;}
 async function rootRecord(a,{signal}={},depth=rootDepth){
  check();signal?.throwIfAborted();if(!validRootDepth(depth)||a.depth!==depth)fail('invalid root address');tileBounds(a);
  const k=key(a),known=roots.get(k);
  if(known){roots.delete(k);roots.set(k,known);return known;}
  if(pendingRoots.has(k))return waitFor(pendingRoots.get(k),signal);
  const job=(async()=>{
   const c=await compilerFor(scopeFor(a));lifetime.signal.throwIfAborted();check();
   return cacheRoot(await c.materializeAsync(day,a,{signal:lifetime.signal}));
  })().finally(()=>pendingRoots.delete(k));
  pendingRoots.set(k,job);return waitFor(job,signal);
 }
 async function loadRoot(a,o,depth=rootDepth){return (await rootRecord(a,o,depth)).root;}
 async function loadCell(a,{expectedSha256,signal}={},depth=rootDepth){
  if(!validRootDepth(depth)||!hex(expectedSha256)||a.depth<depth||a.depth>20)fail('invalid child pin');
  const distance=a.depth-depth,scale=2**distance;
  const root={depth,x:Math.floor(a.x/scale),y:Math.floor(a.y/scale)};
  const record=await rootRecord(root,{signal},depth);signal?.throwIfAborted();
  const c=record.entries.get(key(a));if(!c||c.sha256!==expectedSha256)fail('derived child digest mismatch');return c;
 }
 async function loadDisplaySampler(a,{signal}={},depth=rootDepth){
   check();signal?.throwIfAborted();if(!validRootDepth(depth)||a.depth!==depth)fail('invalid display root address');
   const c=await compilerFor(scopeFor(a));check();signal?.throwIfAborted();return c.displaySampler(day);
 }
 async function loadVectorPack(a,{signal}={}){
  check();signal?.throwIfAborted();if(!validRootDepth(a.depth))fail('invalid world vector root');
  const c=await compilerFor(scopeFor(a));signal?.throwIfAborted();
  try{return c.materializeVectorDisplay(day,a);}catch{return packVectorCell(await c.materializeAsync(day,a,{signal}));}
 }
 function portForDepth(depth){if(!validRootDepth(depth))fail('invalid source depth');return Object.freeze({loadRoot:(a,o)=>loadRoot(a,o,depth),loadCell:(a,o)=>loadCell(a,o,depth),loadDisplaySampler:(a,o)=>loadDisplaySampler(a,o,depth)});}
 return Object.freeze({loadVectorPack,loadRoot:(a,o)=>loadRoot(a,o),loadCell:(a,o)=>loadCell(a,o),portForDepth,ensureOwnerScope,readStrokeScope:(min,max,{signal}={})=>activeScope([min,max],{signal}),ownerIds(face){return ownerChains.get(face)??[];},clear(){disposed=true;lifetime.abort();for(const c of bands.values())c.compiler?.releaseDate();bands.clear();roots.clear();ownerChains.clear();activeScopes.clear();pendingScopes.clear();rootBytes=0;scopeBytes=0;}});
}
