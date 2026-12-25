import {generalizeVectorWorld} from '../../src/rendering/analytic-vector-display-lod.js';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {createCanonicalTileCompiler} from '../../src/rendering/globe-analytic-compiler.js';
import {packVectorCell} from '../../src/rendering/analytic-vector-pack.js';
import {mergeVectorWorldPacks,encodeVectorWorldChunk,VECTOR_ROOT_COLS} from '../../src/rendering/analytic-vector-world.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const base='assets/data/analytic-source/';
const OPTIONS={vectorFastUniform:true,maxEdges:48,maxFaces:16,maxDepth:6,maxBudgetDepth:8,maxOverflowDepth:10,exactOnlyFallback:true,maxExactEdges:512,maxExactFaces:128};
function asset(raw){const bytes=gzipSync(raw,{level:6,mtime:0}),digest=sha(bytes);return {bytes,descriptor:{url:base+'vector-'+digest+'.bin.gz',sha256:digest,decodedSha256:sha(raw),encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length}};}
export function compileAnalyticVectorBand({roles,palette,day,y}){
 const compilers=Object.fromEntries(Object.entries(roles).map(([role,v])=>[role,createCanonicalTileCompiler(v,OPTIONS)])),bandChunks=[],files=[];
  for(let x=0;x<VECTOR_ROOT_COLS;x+=8){
   const entries=[];
   for(let k=x;k<Math.min(VECTOR_ROOT_COLS,x+8);k++){
    const address={depth:-4,x:k,y},packs={};
    for(const [role,c]of Object.entries(compilers)){
     try{packs[role]=c.materializeVectorDisplay(day,address);}
     catch{packs[role]=packVectorCell(c.materialize(day,address));}
    }
    entries.push({address,roles:packs});
   }
   const world=mergeVectorWorldPacks(entries,{physicalNames:palette}),faces=new Set(world.territory.flatMap(s=>s.faces));
   const histories=[...roles.territory.ownerHistories].filter(([id])=>faces.has(id)).map(([id,rows])=>[id,rows.find(r=>r.from<=day&&day<=r.to)?.ids??[]]);
   const raw=encodeVectorWorldChunk(world,entries.map(e=>e.address),histories),{bytes,descriptor}=asset(raw);
   const coarse=generalizeVectorWorld(world,.025),low=asset(encodeVectorWorldChunk(coarse,entries.map(e=>e.address),histories));
   files.push([descriptor.url,bytes,descriptor.sha256],[low.descriptor.url,low.bytes,low.descriptor.sha256]);bandChunks.push({x,y,count:entries.length,asset:descriptor,coarseAsset:low.descriptor,coarseTolerance:.025});
  }
  for(const c of Object.values(compilers))c.releaseDate();
 return {chunks:bandChunks,files};
}
