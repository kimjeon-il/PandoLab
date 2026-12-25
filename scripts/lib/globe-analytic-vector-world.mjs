import {Worker} from 'node:worker_threads';
import {availableParallelism,totalmem} from 'node:os';
import {createHash} from 'node:crypto';
import {gunzipSync,gzipSync} from 'node:zlib';
import {createAnalyticBandReader} from '../../src/rendering/globe-analytic-band-reader.js';
import {createPhysicalBandReader} from '../../src/rendering/globe-analytic-physical-band-reader.js';
import {buildAnalyticHierarchy} from '../../src/rendering/globe-analytic-hierarchy-source.js';
import {VECTOR_ROOT_ROWS} from '../../src/rendering/analytic-vector-world.js';
import {displayAtlasDateRange} from '../../src/rendering/analytic-display-atlas.js';

const sha=b=>createHash('sha256').update(b).digest('hex');
const base='assets/data/analytic-source/';
const stable=v=>JSON.stringify(v,(_,x)=>x instanceof Map?[...x]:x);
function compileBand(data){return new Promise((resolve,reject)=>{const worker=new Worker(new URL('./globe-analytic-vector-band-worker.mjs',import.meta.url),{workerData:data});worker.once('message',value=>{if(value?.error)reject(Error(value.error));else resolve({chunks:value.chunks,files:value.files.map(([path,b,digest])=>[path,Buffer.from(b),digest])});});worker.once('error',reject);worker.once('exit',code=>{if(code)reject(Error('Vector band worker exited '+code));});});}
function asset(raw,name){
 const bytes=gzipSync(raw,{level:6,mtime:0}),digest=sha(bytes);
 return {bytes,descriptor:{url:base+name+digest+(name.endsWith('index-')?'.json.gz':'.bin.gz'),sha256:digest,decodedSha256:sha(raw),encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length}};
}
// Vector programs are built once per immutable source band/date signature.
// A source change elsewhere leaves already verified band programs reusable.
export async function buildAnalyticVectorWorld({archive,physical,readGenerated,rawIndex,day,emit,reuse,progress=()=>{}}){
 const manifestBytes=readGenerated(archive.manifest.url),physicalBytes=readGenerated(physical.manifest.url);
 if(sha(manifestBytes)!==archive.manifestSha256||sha(physicalBytes)!==physical.manifestSha256)throw Error('Vector world source pin mismatch');
 const manifest=JSON.parse(manifestBytes),pmanifest=JSON.parse(physicalBytes),sourceDigest=archive.sourceDigest,range=displayAtlasDateRange(manifest,pmanifest,day);
 const reader=await createAnalyticBandReader(manifest,{sourceDigest,manifestSha256:archive.manifestSha256,getChunk:async k=>readGenerated(archive.chunkBase+k+'.gz')});
 const pr=createPhysicalBandReader(pmanifest,physical.manifestSha256,async spec=>{const bytes=readGenerated(physical.chunkBase+spec.sha256+'.gz');if(bytes.length!==spec.compressedBytes||sha(bytes)!==spec.sha256)throw Error('Vector physical chunk transfer mismatch');return gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});});
 const palette=pr.frame(day).palette,chunks=[];
 // Bounded to one latitude band in the build process, so global history
 // cannot cause an all-source materialization or memory spike.
 const bandResults=new Array(VECTOR_ROOT_ROWS);let next=0;
 async function buildBand(y){
  const min=-90+y*4,max=min+4,scope=await reader(min,max,{projectedDay:day}),hierarchy=buildAnalyticHierarchy(rawIndex,scope,{projectedDay:day});
  const roles={territory:{...scope,hierarchy}};for(const role of ['land','water','lake'])roles[role]=await pr.readScope(day,role,min,max);
  // Pin the exact active source, not the whole project revision. The
  // projectedDay and sourceDigest identify the reader, but are not geometry.
  const sourceKey=sha(stable(Object.entries(roles).map(([role,v])=>[role,v.segments,v.arcs,v.arcEditions,v.ownerHistories,v.latitudeEnvelope,v.bandBounds,v.closedPlanarVerified,v.physicalUnion,v.hierarchy,role==='territory'?null:[...v.ownerHistories.keys()].map(f=>[f,palette[role]?.[f]??null])])));
  const cached=reuse?.get('analytic-vector-band',sourceKey);
  if(cached?.chunks?.length&&cached.files?.length===cached.chunks.length*2&&cached.files.every(([path,b,digest])=>sha(b)===digest)){
   for(const [path,b]of cached.files)emit(path,b);bandResults[y]=cached.chunks;progress('vector world reused band '+min+'..'+max);return;
  }
  const {chunks:bandChunks,files}=await compileBand({roles,palette,day,y});
  for(const [path,b]of files)emit(path,b);
  reuse?.put('analytic-vector-band',sourceKey,{chunks:bandChunks,files});bandResults[y]=bandChunks;progress('vector world source band '+min+'..'+max);
 }
 const concurrency=Math.min(3,availableParallelism(),totalmem()<6*1024**3?1:3);
 await Promise.all(Array.from({length:concurrency},async()=>{for(;;){const y=next++;if(y>=VECTOR_ROOT_ROWS)return;await buildBand(y);}}));
 for(const band of bandResults)chunks.push(...band);
 const index={schema:1,day,range,sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256,chunks};
 const {bytes,descriptor}=asset(Buffer.from(JSON.stringify(index)),'vector-index-');emit(descriptor.url,bytes);
 return {day,range,sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256,index:descriptor};
}
