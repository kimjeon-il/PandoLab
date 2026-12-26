import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {decodeVectorRoleProgram,encodeVectorRoleProgram} from '../../src/rendering/analytic-vector-world.js';
import {generalizeVectorRoleProgram,HISTORIC_ROLE_COARSE_TOLERANCE} from '../../src/rendering/analytic-vector-role-lod.js';
import {createHistoricRoleProgramLoader} from '../../src/rendering/analytic-vector-world-loader.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),base='assets/data/analytic-source/',roles=['territory','land','water','lake'];
const next=d=>{const n=new Date(d+'T00:00:00Z');n.setUTCDate(n.getUTCDate()+1);return n.toISOString().slice(0,10);};
const fail=()=>{throw Error('Historical coarse-only derivation verification failed');};
const unbundled=({bundle,bundleOffset,...rest})=>rest;
export const historicCoarseProofSha256=proof=>sha(Buffer.from(JSON.stringify(proof)));
function pins(index){return Object.fromEntries(['sourceDigest','archiveSha256','physicalSha256','from','to','windows'].filter(k=>index[k]!==undefined).map(k=>[k,index[k]]));}
// Exact index has already passed canonical compiler/cache receipt admission.
// Independently replay the actual LOD formula for every distinct exact payload.
// Nothing is represented as proof merely because it came from the derived cache.
export function deriveHistoricCoarseOnly(exact,{readExact,emit=()=>{}}){
 if(exact.coarseOnly||exact.coarseByExact||exact.coarseTolerance!==undefined)fail();
 createHistoricRoleProgramLoader({index:exact,pins:pins(exact),load:()=>{}}).clear();
 const refs=new Set(exact.roots.flatMap(r=>roles.flatMap(role=>r.roles[role].map(row=>row[2]))));
 if(refs.size!==Object.keys(exact.assets).length)fail();
 const assets={},byExact={};
 for(const id of [...refs].sort()){
  const a=exact.assets[id],packed=readExact(a);
  if(!packed||a.bundle||a.sha256!==id||packed.byteLength!==a.compressedBytes||sha(packed)!==id)fail();
  const raw=gunzipSync(packed,{maxOutputLength:a.decodedBytes});
  if(raw.length!==a.decodedBytes||sha(raw)!==a.decodedSha256)fail();
  const program=decodeVectorRoleProgram(raw),low=Buffer.from(encodeVectorRoleProgram(generalizeVectorRoleProgram(program,HISTORIC_ROLE_COARSE_TOLERANCE)));
  if(!same(program.metadata.samples,decodeVectorRoleProgram(low).metadata.samples))fail();
  const bytes=gzipSync(low,{level:6,mtime:0}),cid=sha(bytes);
  byExact[id]=cid;
  if(!assets[cid]){const a={url:base+'role-program-'+cid+'.bin.gz',sha256:cid,decodedSha256:sha(low),encoding:'gzip',compressedBytes:bytes.length,decodedBytes:low.length};assets[cid]=a;emit(a.url,bytes);}
 }
 const windowStarts=new Set((exact.windows??[]).map(w=>w.from));
 const roots=exact.roots.map(root=>({address:root.address,roles:Object.fromEntries(roles.map(role=>{
  const list=[];for(const [from,to,id]of root.roles[role]){const cid=byExact[id],prev=list.at(-1);if(prev&&prev[2]===cid&&next(prev[1])===from&&!windowStarts.has(from))prev[1]=to;else list.push([from,to,cid]);}return[role,list];
 }))}));
 const proof={schema:1,mode:'verified-historic-coarse-only-v1',exact,byExact};
 return {proof,index:{schema:1,...pins(exact),coarseOnly:true,coarseTolerance:HISTORIC_ROLE_COARSE_TOLERANCE,coarseDerivationSha256:historicCoarseProofSha256(proof),roots,assets}};
}
// Private proof + exact payload spool/cache are REQUIRED by publication gate.
// Public artifact alone cannot prove equivalence to omitted canonical bytes.
export function verifyHistoricCoarseOnlyPublication(index,proof,readExact){
 if(!proof||typeof readExact!=='function'||proof.schema!==1||proof.mode!=='verified-historic-coarse-only-v1'||index.coarseDerivationSha256!==historicCoarseProofSha256(proof))fail();
 const derived=deriveHistoricCoarseOnly(proof.exact,{readExact});
 const strip=i=>({...i,assets:Object.fromEntries(Object.entries(i.assets).sort(([a],[b])=>a.localeCompare(b)).map(([id,a])=>[id,unbundled(a)]))});
 if(!same(proof.byExact,derived.proof.byExact)||!same(strip(index),strip(derived.index)))fail();
 return true;
}
