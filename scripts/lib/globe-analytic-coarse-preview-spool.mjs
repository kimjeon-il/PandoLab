import {createHash} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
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
export function retainPreviewCoarseProof(path,proof,readExact,{limit=LIMIT}={}){
 const raw=Buffer.from(JSON.stringify(proof)),{assets,bytes}=entries(proof,limit);
 if(raw.length>MAX_PROOF||bytes+raw.length>limit||existsSync(path))fail();
 mkdirSync(dirname(path),{recursive:true});mkdirSync(path,{mode:0o700});
 try{
  for(const [id,a]of assets){const packed=readExact(a);if(!packed||packed.byteLength!==a.compressedBytes||sha(packed)!==id)fail();writeFileSync(resolve(path,id+'.gz'),packed,{flag:'wx',mode:0o600});}
  // Written last: interrupted staging cannot masquerade as complete proof.
  writeFileSync(resolve(path,'proof.json'),raw,{flag:'wx',mode:0o600});
  return {schema:'pando-historic-coarse-preview-v1',sha256:historicCoarseProofSha256(proof),files:assets.length,bytes:bytes+raw.length};
 }catch(error){rmSync(path,{recursive:true,force:true});throw error;}
}
export function openPreviewCoarseProof(path,receipt,{limit=LIMIT}={}){
 const dir=lstatSync(path);if(!dir.isDirectory()||dir.isSymbolicLink()||receipt?.schema!=='pando-historic-coarse-preview-v1'||!hex(receipt.sha256))fail();
 const bounded=(name,size)=>{const at=resolve(path,name),s=lstatSync(at);if(!s.isFile()||s.isSymbolicLink()||s.size!==size)fail();return at;};
 const length=lstatSync(resolve(path,'proof.json')).size;if(length<1||length>MAX_PROOF)fail();
 const raw=readFileSync(bounded('proof.json',length)),proof=JSON.parse(raw),{assets,bytes}=entries(proof,limit);
 if(sha(raw)!==receipt.sha256||historicCoarseProofSha256(proof)!==receipt.sha256||bytes+length>limit||receipt.files!==assets.length||receipt.bytes!==bytes+length)fail();
 const names=new Set(readdirSync(path));if(names.size!==assets.length+1||!names.delete('proof.json'))fail();
 for(const [id,a]of assets){if(!names.delete(id+'.gz'))fail();bounded(id+'.gz',a.compressedBytes);}
 const byId=new Map(assets);
 return {proof,readExact(a){const e=byId.get(a.sha256);if(!e||JSON.stringify(a)!==JSON.stringify(e))fail();const b=readFileSync(bounded(a.sha256+'.gz',a.compressedBytes));if(sha(b)!==a.sha256)fail();return b;}};
}
export function removePreviewCoarseProof(path){if(existsSync(path))rmSync(path,{recursive:true,force:true});}
export function consumePreviewCoarseProof(path,receipt,verify){
 try{return verify(openPreviewCoarseProof(path,receipt));}finally{removePreviewCoarseProof(path);}
}
export function rejectPreviewOnlyDeployment(evidence){
 if(evidence?.historicCoarseOnlyPreview||evidence?.deploymentIdentity?.historicCoarseOnlyPreview)throw Error('Historic coarse-only preview cannot be deployed without independent private proof verification');
}
