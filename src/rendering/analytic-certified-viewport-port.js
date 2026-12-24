import {createCertifiedRasterReader} from './globe-analytic-certified-raster-reader.js';
const key=a=>a.depth+'/'+a.x+'/'+a.y;
const fail=m=>{throw Error('Certified viewport: '+m)};
function waitFor(p,signal){if(!signal)return p;signal.throwIfAborted();return new Promise((resolve,reject)=>{const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason??new DOMException('Certified wait cancelled','AbortError'));};signal.addEventListener('abort',abort,{once:true});Promise.resolve(p).then(v=>{signal.removeEventListener('abort',abort);resolve(v)},e=>{signal.removeEventListener('abort',abort);reject(e)});});}
export async function createCertifiedViewportPort({certified,sourceDigest,catalogSha256,sourceArchiveSha256,day,getCertifiedPacked,ensureOwnerScope,ownerIds,compilerOptions={},rootDepth=-4,maxRoots=4}={}){
 if(!certified)return null;
 if(certified.sourceDigest!==sourceDigest||certified.catalogSha256!==catalogSha256||certified.sourceArchiveSha256!==sourceArchiveSha256||!certified.rendererContract||certified.rendererContract.rootDepth<rootDepth||certified.rendererContract.rootDepth>0||JSON.stringify(Object.entries(certified.rendererContract.compilerOptions??{}).sort(([a],[b])=>a.localeCompare(b)))!==JSON.stringify(Object.entries(compilerOptions).sort(([a],[b])=>a.localeCompare(b)))||typeof getCertifiedPacked!=='function'||typeof ensureOwnerScope!=='function'||typeof ownerIds!=='function'||!Number.isSafeInteger(maxRoots)||maxRoots<1||maxRoots>16)fail('stale certified source contract');
 const lifetime=new AbortController(),cache=new Map(),pending=new Map();let closed=false;
 const reader=await createCertifiedRasterReader(certified.manifestBytes,{manifestSha256:certified.manifestSha256,sourceDigest,catalogSha256,sourceArchiveSha256,rendererContract:certified.rendererContract,fetchPacked:(r,kind)=>getCertifiedPacked(r,kind,{signal:lifetime.signal})});
 function live(){if(closed)throw new DOMException('Certified viewport disposed','AbortError');}
 function loadCertifiedRoot(address,{signal}={}){
  live();signal?.throwIfAborted();const k=key(address);
  if(cache.has(k)){const v=cache.get(k);cache.delete(k);cache.set(k,v);return v;}
  if(pending.has(k))return waitFor(pending.get(k),signal);
  const job=(async()=>{const root=await reader.load(day,address);lifetime.signal.throwIfAborted();live();if(root){await ensureOwnerScope(address,{signal:lifetime.signal});lifetime.signal.throwIfAborted();live();}
   const qRoot=root?Object.freeze({header:root.header,query(p){const q=root.query(p);if(q.kind!=='hold'&&q.faces.some(face=>!ownerIds(face).length))return {kind:'hold',reason:'certified face lacks active native owner'};return q;}}):null;
   while(cache.size>=maxRoots)cache.delete(cache.keys().next().value);cache.set(k,qRoot);return qRoot;})().finally(()=>pending.delete(k));
  pending.set(k,job);return waitFor(job,signal);
 }
 return Object.freeze({loadCertifiedRoot,dispose(){if(closed)return;closed=true;lifetime.abort();cache.clear();}});
}
