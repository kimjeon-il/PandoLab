import {createHash}from'node:crypto';
import {gzipSync,gunzipSync}from'node:zlib';
import {createAnalyticBandReader}from'../../src/rendering/globe-analytic-band-reader.js';
import {createPhysicalBandReader}from'../../src/rendering/globe-analytic-physical-band-reader.js';
import {buildAnalyticHierarchy}from'../../src/rendering/globe-analytic-hierarchy-source.js';
import {createCanonicalTileCompiler}from'../../src/rendering/globe-analytic-compiler.js';
import {packVectorCell}from'../../src/rendering/analytic-vector-pack.js';
import {VECTOR_ROOT_COLS,VECTOR_ROOT_ROWS}from'../../src/rendering/analytic-vector-world.js';
import {buildHistoricRoleProgramIndex,planHistoricVectorRoleEpochs}from'./globe-analytic-vector-world.mjs';
import {bundleHistoricRolePrograms}from'./globe-analytic-vector-transport.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex'),base='assets/data/analytic-source/';
const roles=['territory','land','water','lake'];
const options={vectorFastUniform:true,maxEdges:48,maxFaces:16,maxDepth:6,maxBudgetDepth:8,maxOverflowDepth:10,exactOnlyFallback:true,maxExactEdges:512,maxExactFaces:128};
function jsonAsset(value,prefix,emit){
 const raw=Buffer.from(JSON.stringify(value)),bytes=gzipSync(raw,{level:6,mtime:0}),id=sha(bytes),url=base+prefix+id+'.json.gz';emit(url,bytes);
 return {url,sha256:id,decodedSha256:sha(raw),encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
}
// Explicit preview date only. The output is the same reusable role epoch
// transport as the future full historical index, never a date-wide raster
// or a duplicate country mesh. Public default keeps its current assets
// until a complete range and actual navigation checks are admitted.
export async function buildHistoricRoleWorldPreview({archive,physical,readGenerated,readSourceBytes,rawIndex,day,emit,reuse,progress=()=>{}}){
 const manifestBytes=readGenerated(archive.manifest.url),pbytes=readGenerated(physical.manifest.url);
 if(sha(manifestBytes)!==archive.manifestSha256||sha(pbytes)!==physical.manifestSha256)throw Error('Historical preview source pin mismatch');
 const manifest=JSON.parse(manifestBytes),pmanifest=JSON.parse(pbytes),sourceDigest=archive.sourceDigest,pins={sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256};
 const compilerDigest=sha(Buffer.concat(['src/rendering/globe-analytic-compiler.js','src/rendering/analytic-vector-arrangement.js','src/rendering/analytic-vector-pack.js','src/rendering/analytic-vector-world.js','src/rendering/globe-analytic-rational.js','src/rendering/globe-analytic-hierarchy-source.js'].map(readSourceBytes).concat([Buffer.from(JSON.stringify(options))])));
 const reader=await createAnalyticBandReader(manifest,{sourceDigest,manifestSha256:archive.manifestSha256,getChunk:async id=>readGenerated(archive.chunkBase+id+'.gz')});
 const pr=createPhysicalBandReader(pmanifest,physical.manifestSha256,async spec=>{const b=readGenerated(physical.chunkBase+spec.sha256+'.gz');if(sha(b)!==spec.sha256||b.length!==spec.compressedBytes)throw Error('Historical physical source transfer mismatch');return gunzipSync(b,{maxOutputLength:spec.decodedBytes});});
 const roots=[],assets={},owners=new Map(),staged=new Map(),stage=(path,bytes)=>{const prior=staged.get(path);if(prior&&sha(prior)!==sha(bytes))throw Error('Historical role asset conflict');if(!prior)staged.set(path,bytes);};
 for(let y=0;y<VECTOR_ROOT_ROWS;y++){
  const min=y*4-90,max=min+4,scope=await reader(min,max,{projectedDay:day}),hierarchy=buildAnalyticHierarchy(rawIndex,scope,{projectedDay:day}),scopes={territory:{...scope,hierarchy}};
  for(const role of roles.slice(1))scopes[role]=await pr.readScope(day,role,min,max);
  const compilers=Object.fromEntries(roles.map(role=>[role,createCanonicalTileCompiler(scopes[role],options)])),addresses=Array.from({length:VECTOR_ROOT_COLS},(_,x)=>({depth:-4,x,y}));
  const planned=Object.fromEntries(roles.map(role=>[role,planHistoricVectorRoleEpochs({source:scopes[role],compiler:compilers[role],addresses,from:day,to:day})]));
  const plans=addresses.map((address,i)=>({address,roles:Object.fromEntries(roles.map(role=>[role,planned[role].roots[i].epochs]))}));
  const index=await buildHistoricRoleProgramIndex({...pins,compilerDigest,from:day,to:day,roots:plans,reuse,emit:stage,
   async compile({address,role,day}){const c=compilers[role];try{return c.materializeVectorDisplay(day,address);}catch{return packVectorCell(await c.materializeAsync(day,address));}}});
  roots.push(...index.roots);for(const [id,desc]of Object.entries(index.assets)){const old=assets[id];if(old&&JSON.stringify(old)!==JSON.stringify(desc))throw Error('Conflicting historical role receipt');assets[id]=desc;}
  for(const [face,rows]of scope.ownerHistories){const ids=rows.find(r=>r.from<=day&&day<=r.to)?.ids??[],old=owners.get(face);if(old&&JSON.stringify(old)!==JSON.stringify(ids))throw Error('Conflicting historical owner timeline');owners.set(face,ids);}
  for(const c of Object.values(compilers))c.releaseDate();progress('historic role preview source band '+min+'..'+max);
 }
 const index=bundleHistoricRolePrograms({schema:1,...pins,from:day,to:day,roots,assets},{read:path=>{const b=staged.get(path);if(!b)throw Error('Missing historical role asset '+path);return b;},emit:stage,remove:path=>staged.delete(path)});
 for(const [path,bytes]of staged)emit(path,bytes);
 const ownerTable={schema:1,sourceDigest,archiveSha256:pins.archiveSha256,from:day,to:day,histories:[...owners].sort((a,b)=>a[0]-b[0]).map(([face,ids])=>[face,[{from:day,to:day,ids}]])};
 return {...pins,range:{from:day,to:day},index:jsonAsset(index,'historic-role-index-',emit),owners:jsonAsset(ownerTable,'historic-role-owners-',emit)};
}
