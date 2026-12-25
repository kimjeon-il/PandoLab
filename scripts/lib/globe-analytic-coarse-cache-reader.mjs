import {createHash} from 'node:crypto';
import {closeSync,openSync,readSync,readFileSync,lstatSync,realpathSync,fstatSync} from 'node:fs';
import {resolve,dirname,relative,isAbsolute,sep} from 'node:path';
import {deserialize} from 'node:v8';
import {inflateRawSync} from 'node:zlib';
import {createMapRecordRecipe} from './map-build-recipes.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex'),hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s),kind='historical-vector-role-content-v1';
const fail=()=>{throw Error('Invalid private historical role cache reference');};
const inside=(root,target)=>{const r=relative(root,target);return r===''||r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
export const historicRoleContentKey=(recipe,id)=>sha(JSON.stringify([recipe,kind,id]));
export function historicRoleContentRecipe(readSourceBytes){return createMapRecordRecipe(readSourceBytes)(kind);}
export function checkedPrivateCachePath(path,{root,stage,proofPath}){
 const absolute=resolve(path);
 if(inside(resolve(root),absolute)||inside(resolve(stage),absolute)||inside(absolute,resolve(stage))||inside(resolve(proofPath),absolute)||inside(absolute,resolve(proofPath)))fail();
 if(realpathSync(absolute)!==absolute||!lstatSync(absolute).isDirectory())fail();return absolute;
}
function regular(path){const s=lstatSync(path);if(!s.isFile()||s.isSymbolicLink())fail();return s;}
const MAX_INDEX=128*1024*1024;
function readIndex(path){
 const at=resolve(path,'index.json'),s=regular(at);if(s.size<1||s.size>MAX_INDEX)fail();const raw=readFileSync(at);
 if(raw.length!==s.size)fail();const index=JSON.parse(raw),recordFile=resolve(path,'records.bin'),size=regular(recordFile).size;
 if(index.schema!=='pando-map-build-reuse-v1'||index.bytes!==size||!Array.isArray(index.records))fail();
 const rows=new Map();
 for(const [key,e]of index.records){if(!hex(key)||rows.has(key)||!hex(e?.sha256)||!Number.isSafeInteger(e.offset)||!Number.isSafeInteger(e.bytes)||e.offset<0||e.bytes<1||e.offset+e.bytes>size||!Number.isSafeInteger(e.decodedBytes)||e.decodedBytes<1||!Array.isArray(e.children)||e.children.some(c=>!hex(c)))fail();rows.set(key,e);}
 return {rows,recordFile,size,indexSha256:sha(raw)};
}
// The selected output index should contain every used record. On a pure
// cache hit finish() intentionally emits an empty archive; only then read
// the original previous archive. A partial or corrupt nonempty output fails.
export function bindHistoricRoleCache({output,previous,proof,recipe,scope}){
 const path=checkedPrivateCachePath(output,scope);let index=readIndex(path),selected=path;
 if(index.rows.size===0&&previous){selected=checkedPrivateCachePath(previous,scope);index=readIndex(selected);}
 const keys=Object.keys(proof.exact.assets).map(id=>historicRoleContentKey(recipe,id));
 if(new Set(keys).size!==keys.length||keys.some(k=>!index.rows.has(k)))fail();
 return {schema:'pando-historic-role-cache-reference-v1',path:selected,indexSha256:index.indexSha256,recordsBytes:index.size,recipe};
}
export function openHistoricRoleCache(reference,{proof,recipe,scope}){
 if(reference?.schema!=='pando-historic-role-cache-reference-v1'||!hex(recipe)||reference.recipe!==recipe||!hex(reference.indexSha256))fail();
 const path=checkedPrivateCachePath(reference.path,scope),index=readIndex(path);
 if(index.indexSha256!==reference.indexSha256||index.size!==reference.recordsBytes)fail();
 const fd=openSync(index.recordFile,'r');let closed=false;
 try{
  if(fstatSync(fd).size!==index.size)fail();
  const selected=new Map();
  for(const [id,a]of Object.entries(proof.exact.assets)){
   const e=index.rows.get(historicRoleContentKey(recipe,id));
   if(!e||!hex(id)||a.sha256!==id||e.children.length||e.bytes>a.compressedBytes+65536||e.decodedBytes>a.compressedBytes+65536)fail();selected.set(id,{a,e});
  }
  return {readExact(a){
   const r=selected.get(a.sha256);if(closed||!r||JSON.stringify(a)!==JSON.stringify(r.a))fail();const {e}=r,b=Buffer.allocUnsafe(e.bytes);let n=0;
   while(n<b.length){const got=readSync(fd,b,n,b.length-n,e.offset+n);if(!got)fail();n+=got;}
   if(sha(b)!==e.sha256)fail();const decoded=inflateRawSync(b,{maxOutputLength:e.decodedBytes});
   if(decoded.length!==e.decodedBytes)fail();const value=deserialize(decoded);
   if(!(value instanceof Uint8Array)||value.byteLength!==a.compressedBytes||sha(value)!==a.sha256)fail();return value;
  },close(){if(!closed){closed=true;closeSync(fd);}}};
 }catch(error){closeSync(fd);throw error;}
}
