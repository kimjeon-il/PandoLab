import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {historicRoleContentKey,bindHistoricRoleCache,openHistoricRoleCache} from './globe-analytic-coarse-cache-reader.mjs';
import {historicCoarseProofSha256} from './globe-analytic-coarse-only-publication.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex'),hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const LIMIT=512*1024*1024,MAX_PROOF=64*1024*1024,MAX_FILES=100000;
const fail=()=>{throw Error('Invalid or oversized private historical coarse preview proof');};
const inside=(root,target)=>{const r=relative(root,target);return r===''||r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
export function previewCoarseProofPath({root,stage,manifest}){
 const path=resolve(manifest)+'.historic-coarse-private';if(inside(resolve(root),path)||inside(resolve(stage),path)||inside(path,resolve(stage)))fail();return path;
}
export function previewCoarseAllowed(env=process.env,branch=''){
 return env.ANALYTIC_PREVIEW==='1'&&env.PANDOLAB_ANALYTIC_ONLY==='1'&&env.GITHUB_REF!=='refs/heads/main'&&branch!=='main';
}
function entries(proof,limit=LIMIT){
 if(proof?.schema!==1||proof.mode!=='verified-historic-coarse-only-v1'||!proof.exact?.assets)fail();
 const assets=Object.entries(proof.exact.assets);if(!assets.length||assets.length>MAX_FILES)fail();
 let bytes=0;for(const [id,a]of assets){
  if(!hex(id)||a.sha256!==id||a.bundle||!Number.isSafeInteger(a.compressedBytes)||a.compressedBytes<1||a.compressedBytes>64*1024*1024)fail();
  bytes+=a.compressedBytes;if(bytes>limit)fail();
 }
 return {assets,bytes};
}
// Sibling of staging evidence, never a published viewerPath or persistent
// map reuse artifact. Only this explicit preview handoff survives staging.
export function retainPreviewCoarseProof(path,proof,readExact,{limit=LIMIT,cacheScope=null,recipe=null}={}){
 const raw=Buffer.from(JSON.stringify(proof)),all=entries(proof,Number.MAX_SAFE_INTEGER),kind='historical-vector-role-content-v1';
 if(raw.length>MAX_PROOF||existsSync(path))fail();
 let cached=!!cacheScope;
 if(cacheScope){
  if(!hex(recipe)||typeof cacheScope.has!=='function'||typeof cacheScope.keyFor!=='function'||typeof cacheScope.get!=='function')fail();
  // get() authenticates the cached payload and retains previous dependencies
  // for finish(). A present but rejected record is corruption, not a miss.
  for(const [id,a]of all.assets){
   if(cacheScope.keyFor(kind,id)!==historicRoleContentKey(recipe,id))fail();
   if(!cacheScope.has(kind,id)){cached=false;continue;}
   const bytes=cacheScope.get(kind,id);
   if(!(bytes instanceof Uint8Array)||bytes.byteLength!==a.compressedBytes||sha(bytes)!==id)fail();
  }
 }
 if(cached){
  mkdirSync(dirname(path),{recursive:true});mkdirSync(path,{mode:0o700});
  try{writeFileSync(resolve(path,'proof.json'),raw,{flag:'wx',mode:0o600});
   return {schema:'pando-historic-coarse-preview-v1',sha256:historicCoarseProofSha256(proof),files:all.assets.length,bytes:raw.length,logicalBytes:all.bytes,storage:'pending-cache'};
  }catch(error){rmSync(path,{recursive:true,force:true});throw error;}
 }
 const {assets,bytes}=entries(proof,limit);
 if(raw.length>MAX_PROOF||bytes+raw.length>limit||existsSync(path))fail();
 mkdirSync(dirname(path),{recursive:true});mkdirSync(path,{mode:0o700});
 try{
  for(const [id,a]of assets){const packed=readExact(a);if(!packed||packed.byteLength!==a.compressedBytes||sha(packed)!==id)fail();writeFileSync(resolve(path,id+'.gz'),packed,{flag:'wx',mode:0o600});}
  // Written last: interrupted staging cannot masquerade as complete proof.
  writeFileSync(resolve(path,'proof.json'),raw,{flag:'wx',mode:0o600});
  return {schema:'pando-historic-coarse-preview-v1',sha256:historicCoarseProofSha256(proof),files:assets.length,bytes:bytes+raw.length};
 }catch(error){rmSync(path,{recursive:true,force:true});throw error;}
}
export function completePreviewCoarseCacheProof(path,receipt,{output,previous,recipe,scope}){
 if(receipt?.storage!=='pending-cache'||!hex(receipt.sha256))fail();
 const raw=readFileSync(resolve(path,'proof.json')),proof=JSON.parse(raw);
 if(raw.length!==receipt.bytes||raw.length>MAX_PROOF||sha(raw)!==receipt.sha256)fail();
 const {assets,bytes}=entries(proof,Number.MAX_SAFE_INTEGER);
 if(assets.length!==receipt.files||bytes!==receipt.logicalBytes)fail();
 const reference=bindHistoricRoleCache({output,previous,proof,recipe,scope});
 const ref=Buffer.from(JSON.stringify(reference));if(ref.length>65536)fail();
 writeFileSync(resolve(path,'cache-ref.json'),ref,{flag:'wx',mode:0o600});
 return {...receipt,storage:'cache-v1',bytes:raw.length+ref.length,cacheRefSha256:sha(ref)};
}
export function openPreviewCoarseProof(path,receipt,{limit=LIMIT,cacheRecipe,cacheScope}={}){
 const dir=lstatSync(path);if(!dir.isDirectory()||dir.isSymbolicLink()||receipt?.schema!=='pando-historic-coarse-preview-v1'||!hex(receipt.sha256))fail();
 const bounded=(name,size)=>{const at=resolve(path,name),s=lstatSync(at);if(!s.isFile()||s.isSymbolicLink()||s.size!==size)fail();return at;};
 const length=lstatSync(resolve(path,'proof.json')).size;if(length<1||length>MAX_PROOF)fail();
 const raw=readFileSync(bounded('proof.json',length)),proof=JSON.parse(raw),cache=receipt.storage==='cache-v1';
 const {assets,bytes}=entries(proof,cache?Number.MAX_SAFE_INTEGER:limit);
 if(cache){
  if(!hex(receipt.cacheRefSha256)||!hex(cacheRecipe)||!cacheScope||receipt.logicalBytes!==bytes||receipt.files!==assets.length||sha(raw)!==receipt.sha256||historicCoarseProofSha256(proof)!==receipt.sha256)fail();
  const size=lstatSync(resolve(path,'cache-ref.json')).size;
  if(size<1||size>65536||length+size!==receipt.bytes||readdirSync(path).sort().join(',')!=='cache-ref.json,proof.json')fail();
  const ref=readFileSync(bounded('cache-ref.json',size));
  if(sha(ref)!==receipt.cacheRefSha256)fail();
  const reader=openHistoricRoleCache(JSON.parse(ref),{proof,recipe:cacheRecipe,scope:cacheScope});
  return {proof,...reader};
 }
 if(receipt.storage!==undefined)fail();
 if(sha(raw)!==receipt.sha256||historicCoarseProofSha256(proof)!==receipt.sha256||bytes+length>limit||receipt.files!==assets.length||receipt.bytes!==bytes+length)fail();
 const names=new Set(readdirSync(path));if(names.size!==assets.length+1||!names.delete('proof.json'))fail();
 for(const [id,a]of assets){if(!names.delete(id+'.gz'))fail();bounded(id+'.gz',a.compressedBytes);}
 const byId=new Map(assets);
 return {proof,readExact(a){const e=byId.get(a.sha256);if(!e||JSON.stringify(a)!==JSON.stringify(e))fail();const b=readFileSync(bounded(a.sha256+'.gz',a.compressedBytes));if(sha(b)!==a.sha256)fail();return b;}};
}
export function removePreviewCoarseProof(path){if(existsSync(path))rmSync(path,{recursive:true,force:true});}
export function consumePreviewCoarseProof(path,receipt,verify,options){
 let reader;try{reader=openPreviewCoarseProof(path,receipt,options);return verify(reader);}finally{reader?.close?.();removePreviewCoarseProof(path);}
}
export function rejectPreviewOnlyDeployment(evidence){
 if(evidence?.historicCoarseOnlyPreview||evidence?.deploymentIdentity?.historicCoarseOnlyPreview)throw Error('Historic coarse-only preview cannot be deployed without independent private proof verification');
}
