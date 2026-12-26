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
import {HISTORIC_ROLE_COARSE_TOLERANCE}from'../../src/rendering/analytic-vector-role-lod.js';
import {displayAtlasDateRange}from'../../src/rendering/analytic-display-atlas.js';
import {planHistoricPhysicalVectorRoleEpochs}from'./globe-analytic-role-epochs.mjs';
import {planHistoricVectorRoleEpochsSpatial}from'./globe-analytic-role-spatial-epochs.mjs';
import {historicTerritoryPlanKey,historicPhysicalPlanKey,getHistoricRolePlan}from'./globe-analytic-role-plan-cache.mjs';
import {buildPackedHistoricStrokePreview}from'./globe-analytic-packed-stroke-preview.mjs';
import {deriveHistoricCoarseOnly} from './globe-analytic-coarse-only-publication.mjs';
import {historicCoarseRoleAsset}from'./globe-analytic-role-coarse-cache.mjs';
import {mkdtempSync,readFileSync,writeFileSync,unlinkSync,rmSync}from'node:fs';
import {tmpdir}from'node:os';
import {join}from'node:path';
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
export async function buildHistoricRoleWorldPreview({archive,physical,readGenerated,readSourceBytes,rawIndex,day,range=null,modernWorld=null,displayLod=false,coarseOnly=false,packedStrokePreview=false,retainPrivateDerivation=null,emit,reuse,progress=()=>{}}){
 if(packedStrokePreview&&!coarseOnly)throw Error('Packed stroke pilot requires coarse-only preview');
 if(coarseOnly&&(!displayLod||typeof retainPrivateDerivation!=='function'))throw Error('Coarse-only publication requires private exact derivation retention');
 const requested={from:range?.from??day,to:range?.to??day};
 const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
 if(!validDay(requested.from)||!validDay(requested.to)||requested.from>requested.to)throw Error('Invalid historic role range');
 const manifestBytes=readGenerated(archive.manifest.url),pbytes=readGenerated(physical.manifest.url);
 if(sha(manifestBytes)!==archive.manifestSha256||sha(pbytes)!==physical.manifestSha256)throw Error('Historical preview source pin mismatch');
 const manifest=JSON.parse(manifestBytes),pmanifest=JSON.parse(pbytes),sourceDigest=archive.sourceDigest,pins={sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256};
 const windows=[requested];let modernWindow=null;
 if(modernWorld){
  const expected=displayAtlasDateRange(manifest,pmanifest,modernWorld.day);
  if(JSON.stringify(expected)!==JSON.stringify(modernWorld.range)||expected.from<=requested.to)throw Error('Invalid shared modern role calendar');
  modernWindow={...expected};windows.push(modernWindow);
 }
 const from=windows[0].from,to=windows.at(-1).to,calendar=windows.length>1?{windows}:{};
 const compilerDigest=sha(Buffer.concat(['src/rendering/globe-analytic-compiler.js','src/rendering/analytic-vector-arrangement.js','src/rendering/analytic-vector-pack.js','src/rendering/analytic-vector-world.js','src/rendering/globe-analytic-rational.js','src/rendering/globe-analytic-hierarchy-source.js'].map(readSourceBytes).concat([Buffer.from(JSON.stringify(options))])));
 const reader=await createAnalyticBandReader(manifest,{sourceDigest,manifestSha256:archive.manifestSha256,getChunk:async id=>readGenerated(archive.chunkBase+id+'.gz')});
 const pr=createPhysicalBandReader(pmanifest,physical.manifestSha256,async spec=>{const b=readGenerated(physical.chunkBase+spec.sha256+'.gz');if(sha(b)!==spec.sha256||b.length!==spec.compressedBytes)throw Error('Historical physical source transfer mismatch');return gunzipSync(b,{maxOutputLength:spec.decodedBytes});});
 const roots=[],assets={},ownerWindows=windows.map(()=>new Map()),staged=new Map(),spool=windows.length===1&&from===to?null:mkdtempSync(join(tmpdir(),'pandolab-role-programs-'));
 let ordinal=0;
 // A complete historic edition can contain hundreds of MB. Hold only the
 // current band's compiler and a file receipt per staged compressed program;
 // transport bundles read one bounded group at a time without duplicating
 // the whole source archive in process memory.
 function stage(path,bytes){const digest=sha(bytes),prior=staged.get(path);if(prior){if(prior.digest!==digest)throw Error('Historical role asset conflict');return;}
  if(spool){const file=join(spool,String(ordinal++));writeFileSync(file,bytes);staged.set(path,{file,digest});}else staged.set(path,{bytes,digest});
 }
 function read(path){const row=staged.get(path);if(!row)throw Error('Missing historical role asset '+path);return row.file?readFileSync(row.file):row.bytes;}
 function remove(path){const row=staged.get(path);if(row?.file)unlinkSync(row.file);staged.delete(path);}
 try{
  for(let y=0;y<VECTOR_ROOT_ROWS;y++){
   const min=y*4-90,max=min+4,bandRoots=[];
   for(const [windowIndex,window]of windows.entries()){
   const sharedModern=window===modernWindow,from=sharedModern?modernWorld.day:window.from,to=sharedModern?modernWorld.day:window.to,single=from===to;
   const projection=single?{projectedDay:from}:{},scope=await reader(min,max,projection),hierarchy=buildAnalyticHierarchy(rawIndex,scope,projection),territory={...scope,hierarchy};
   const addresses=Array.from({length:VECTOR_ROOT_COLS},(_,x)=>({depth:-4,x,y})),compilers={};
   const territoryCompiler=()=>compilers.territory??=createCanonicalTileCompiler(territory,options);
   const territoryKey=historicTerritoryPlanKey({scope:territory,hierarchy,addresses,from,to,compilerDigest});
   const planned={territory:await getHistoricRolePlan({reuse,key:territoryKey,addresses,from,to,compute:()=>(single?planHistoricVectorRoleEpochs:planHistoricVectorRoleEpochsSpatial)({source:territory,compiler:territoryCompiler(),addresses,from,to})})};
   for(const role of roles.slice(1)){
    const key=historicPhysicalPlanKey({manifest:pmanifest,role,addresses,from,to,compilerDigest});
    planned[role]=await getHistoricRolePlan({reuse,key,addresses,from,to,compute:async()=>{
     if(single){const s=await pr.readScope(from,role,min,max);compilers[role]=createCanonicalTileCompiler(s,options);return planHistoricVectorRoleEpochs({source:s,compiler:compilers[role],addresses,from,to});}
     return planHistoricPhysicalVectorRoleEpochs({frames:pmanifest.frames,reader:pr,role,from,to,addresses,createCompiler:s=>createCanonicalTileCompiler(s,options)});
    }});
   }
   const plans=addresses.map((address,i)=>({address,roles:Object.fromEntries(roles.map(role=>[role,planned[role].roots[i].epochs]))}));
   let physicalCompiler=null,physicalKey=null;
   try{
    const index=await buildHistoricRoleProgramIndex({...pins,compilerDigest,from,to,roots:plans,reuse,emit:stage,
     async compile({address,role,day,sourceKey}){
      let c=role==='territory'?territoryCompiler():compilers[role];
      if(!c){const key=role+' '+day;if(key!==physicalKey){physicalCompiler?.releaseDate();physicalCompiler=createCanonicalTileCompiler(await pr.readScope(day,role,min,max),options);physicalKey=key;}c=physicalCompiler;}
      // The range planner and representative compiler must agree, even when
      // a nonconsecutive date returned to a prior identical regional key.
      if(c.vectorEpochFingerprint(day,address).structuralKey!==sourceKey)throw Error('Historical role epoch compiler mismatch');
      try{return c.materializeVectorDisplay(day,address);}catch{return packVectorCell(await c.materializeAsync(day,address));}
     }});
    for(const [i,row]of index.roots.entries()){
     const epochs=sharedModern?Object.fromEntries(roles.map(role=>[role,[[window.from,window.to,row.roles[role][0][2]]]])):row.roles;
     if(!bandRoots[i])bandRoots[i]={address:row.address,roles:Object.fromEntries(roles.map(role=>[role,[]]))};
     if(JSON.stringify(bandRoots[i].address)!==JSON.stringify(row.address))throw Error('Historic window root mismatch');
     for(const role of roles)bandRoots[i].roles[role].push(...epochs[role]);
    }
    for(const [id,desc]of Object.entries(index.assets)){const old=assets[id];if(old&&JSON.stringify(old)!==JSON.stringify(desc))throw Error('Conflicting historical role receipt');assets[id]=desc;}
    for(const [face,rows]of scope.ownerHistories){
     const history=rows.filter(r=>r.from<=window.to&&window.from<=r.to).map(r=>({from:r.from<window.from?window.from:r.from,to:r.to>window.to?window.to:r.to,ids:r.ids}));
     const owners=ownerWindows[windowIndex],old=owners.get(face);if(old&&JSON.stringify(old)!==JSON.stringify(history))throw Error('Conflicting historical owner timeline');owners.set(face,history);
    }
   }finally{physicalCompiler?.releaseDate();for(const c of Object.values(compilers))c.releaseDate();}
   }
   roots.push(...bandRoots);progress('historic role preview source band '+min+'..'+max);
  }
  const coarseByExact={};
  if(displayLod&&!coarseOnly){const formulaDigest=sha(Buffer.concat(['src/rendering/analytic-vector-role-lod.js','src/rendering/analytic-vector-display-lod.js','src/rendering/analytic-vector-world.js'].map(readSourceBytes)));
   for(const [id,a]of Object.entries(assets)){
    const {descriptor:desc,bytes}=historicCoarseRoleAsset({exact:a,read,formulaDigest,reuse}),cid=desc.sha256;
    coarseByExact[id]=cid;const prior=assets[cid];if(prior&&JSON.stringify(prior)!==JSON.stringify(desc))throw Error('Historical coarse role conflict');if(!prior){assets[cid]=desc;stage(desc.url,bytes);}
   }
  }
  const lod=displayLod&&!coarseOnly?{coarseByExact,coarseTolerance:HISTORIC_ROLE_COARSE_TOLERANCE}:{};
  let index={schema:1,...pins,from,to,...calendar,...lod,roots,assets};
  let strokeIndex=null;
  if(coarseOnly){
   const {proof,index:coarse}=deriveHistoricCoarseOnly(index,{readExact:a=>read(a.url),emit:stage});
   // Caller must save proof and exact bytes to a private durable verifier
   // store BEFORE deleting the temporary exact spool. Never publish them.
   await retainPrivateDerivation(proof,a=>read(a.url),reuse);
   for(const [id,a]of Object.entries(index.assets))if(!coarse.assets[id])remove(a.url);
   if(packedStrokePreview){const strokes=buildPackedHistoricStrokePreview(coarse,{physicalReader:pr,physicalFrames:pmanifest.frames,readRole:a=>{const packed=read(a.url);if(sha(packed)!==a.sha256)throw Error('Packed stroke source member digest');return gunzipSync(packed,{maxOutputLength:a.decodedBytes});},emit:stage,read,remove,progress});strokeIndex=jsonAsset(strokes,'historic-stroke-index-',stage);if(strokeIndex.decodedBytes>16*1024*1024)throw Error('Packed stroke index budget');}
   // Transport groups all selected members as coarse without changing the
   // existing bundler contract or exposing a fake exact→coarse map.
   const {coarseByExact:_unused,...packed}=bundleHistoricRolePrograms({...coarse,coarseByExact:Object.fromEntries(Object.keys(coarse.assets).map(id=>[id,id]))},{read,emit:stage,remove,outerGzip:displayLod});
   index=packed;
  }else index=bundleHistoricRolePrograms(index,{read,emit:stage,remove,outerGzip:displayLod});
  for(const path of staged.keys()){emit(path,read(path));remove(path);}
  const owners=new Map();for(const windowOwners of ownerWindows)for(const [face,rows]of windowOwners){const prior=owners.get(face)??[];prior.push(...rows);owners.set(face,prior);}
  const ownerTable={schema:1,sourceDigest,archiveSha256:pins.archiveSha256,from,to,...calendar,histories:[...owners].sort((a,b)=>a[0]-b[0])};
  return {...pins,range:{from,to},...calendar,...(displayLod?{coarseTolerance:HISTORIC_ROLE_COARSE_TOLERANCE}:{}),...(coarseOnly?{coarseOnly:true,coarseDerivationSha256:index.coarseDerivationSha256}:{}),...(strokeIndex?{strokeIndex}:{}),index:jsonAsset(index,'historic-role-index-',emit),owners:jsonAsset(ownerTable,'historic-role-owners-',emit)};
 }finally{if(spool)rmSync(spool,{recursive:true,force:true});}
}
