import {Worker} from 'node:worker_threads';
import {availableParallelism,totalmem} from 'node:os';
import {createHash} from 'node:crypto';
import {gunzipSync,gzipSync} from 'node:zlib';
import {createAnalyticBandReader} from '../../src/rendering/globe-analytic-band-reader.js';
import {createPhysicalBandReader} from '../../src/rendering/globe-analytic-physical-band-reader.js';
import {prepareAnalyticHierarchy} from '../../src/rendering/globe-analytic-hierarchy-source.js';
import {VECTOR_ROOT_ROWS,VECTOR_ROOT_COLS,encodeVectorRoleProgram,decodeVectorRoleProgram} from '../../src/rendering/analytic-vector-world.js';
import {displayAtlasDateRange} from '../../src/rendering/analytic-display-atlas.js';

const sha=b=>createHash('sha256').update(b).digest('hex');
const base='assets/data/analytic-source/';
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
 const frame=pr.frame(day),palette=frame.palette,chunks=[];
 const prepared=prepareAnalyticHierarchy(rawIndex,{projectedDay:day});
 const preferred=manifest.preferredRange&&manifest.preferredRange.from<=day&&day<=manifest.preferredRange.to;
 function restore(sourceKey,y,min,max){
  if(!sourceKey)return false;
  const cached=reuse?.get('analytic-vector-band',sourceKey);
  if(!cached?.chunks?.length||cached.files?.length!==cached.chunks.length*2||!cached.files.every(([,b,digest])=>sha(b)===digest))return false;
  for(const [path,b]of cached.files)emit(path,b);
  bandResults[y]=cached.chunks;progress('vector world reused band '+min+'..'+max);return true;
 }
 // Bounded to one latitude band in the build process, so global history
 // cannot cause an all-source materialization or memory spike.
 const bandResults=new Array(VECTOR_ROOT_ROWS);let next=0;
 async function buildBand(y){
  const min=-90+y*4,max=min+4;
  const fingerprint=sha(JSON.stringify([y,preferred?null:day,frame.geometry,
   manifest.bands.filter(b=>b.bounds[0]<max&&b.bounds[1]>min).flatMap(b=>b.chunks.filter(s=>!preferred||s.scope!=='history').map(s=>s.contentSha256))]));
  const prior=reuse?.get('analytic-vector-dependencies',fingerprint);
  if(prior&&prior.relations===sha(JSON.stringify(prepared.dependencies(prior.ids)))&&restore(prior.sourceKey,y,min,max))return;
  const scope=await reader(min,max,{projectedDay:day}),hierarchy=prepared.resolve(scope);
  const roles={territory:{...scope,hierarchy}};for(const role of ['land','water','lake'])roles[role]=await pr.readScope(day,role,min,max);
  // The readers already verified editions and selected the active runs.
  // Hash the in-band coordinates, not inactive variants or a whole arc
  // spanning other bands. Physical localKey includes the verified face IDs
  // used by mergeVectorWorldPacks, independent of palette styling.
  const sourceKey=sha(JSON.stringify([y,scope.bandBounds,scope.closedPlanarVerified,
   scope.segments.map(s=>[s.arcId,s.left,s.right,s.offset,s.points]),
   Array.from(scope.ownerHistories,([face,[owner]])=>[face,owner.ids]),
   hierarchy.scopes.map(s=>[s.face,s.childId,s.parentId,s.relationId,s.bbox]),
   hierarchy.relations.map(r=>[r.id,r.objectRef.id,r.parentId,r.coverageMode]),
   roles.land.localKey,roles.water.localKey,roles.lake.localKey
  ]));
  const ids=[...new Set([...scope.ownerHistories.values()].flatMap(rows=>rows.flatMap(r=>r.ids)))].sort();
  reuse?.put('analytic-vector-dependencies',fingerprint,{sourceKey,ids,relations:sha(JSON.stringify(prepared.dependencies(ids)))});
  if(restore(sourceKey,y,min,max))return;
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

// Offline historical source epochs are local to an immutable root/role.
// The caller supplies the verified signed-geometry and hierarchy epoch
// fingerprint, not just a date or a country identifier. No owner or color
// data is embedded in a role program. Persistent reuse is scoped to the
// compiler's exact contract and root address.
export async function buildHistoricRoleProgramIndex({sourceDigest,archiveSha256,physicalSha256,compilerDigest,from,to,roots,compile,emit,reuse,progress=()=>{}}){
 const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v),validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
 const next=d=>{const a=new Date(d+'T00:00:00Z');a.setUTCDate(a.getUTCDate()+1);return a.toISOString().slice(0,10);};
 if(![sourceDigest,archiveSha256,physicalSha256,compilerDigest].every(hex)||!validDay(from)||!validDay(to)||from>to||!Array.isArray(roots)||!roots.length||typeof compile!=='function'||typeof emit!=='function')throw Error('Invalid historical role program input');
 const roleOrder=['territory','land','water','lake'],allAssets={},local=new Map(),written=new Set(),seen=new Set(),result=[],jobs=new Map(),verified=[];
 const sourceCacheKey=(address,role,sourceKey)=>sha(Buffer.from(JSON.stringify(['historical-vector-role-v1',compilerDigest,address,role,sourceKey])));
 async function program(address,role,sourceKey,day){
  const reuseKey=sourceCacheKey(address,role,sourceKey);
  const prior=local.get(reuseKey);if(prior)return prior;
  const cached=reuse?.get('historical-vector-role-v1',reuseKey),cachedBytes=hex(cached?.sha256)?reuse?.get('historical-vector-role-content-v1',cached.sha256):null;let bytes,descriptor;
  if(cachedBytes instanceof Uint8Array&&cached.sha256===sha(cachedBytes)){
   const p=cached,raw=gunzipSync(cachedBytes,{maxOutputLength:p.decodedBytes});
   if(p.url!==base+'role-program-'+p.sha256+'.bin.gz'||p.encoding!=='gzip'||p.compressedBytes!==cachedBytes.byteLength||p.decodedBytes!==raw.byteLength||p.decodedSha256!==sha(raw))throw Error('Invalid cached historical role program');
   bytes=Buffer.from(cachedBytes);descriptor=p;progress('historical role reused '+role+' '+address.x+','+address.y);
  }else{
   const packed=await compile({address,role,sourceKey,day}),raw=Buffer.from(encodeVectorRoleProgram(packed));
   decodeVectorRoleProgram(raw);bytes=gzipSync(raw,{level:6,mtime:0});const digest=sha(bytes);
   descriptor={url:base+'role-program-'+digest+'.bin.gz',sha256:digest,decodedSha256:sha(raw),encoding:'gzip',compressedBytes:bytes.byteLength,decodedBytes:raw.byteLength};
   const existing=reuse?.get('historical-vector-role-content-v1',digest);
   if(!(existing instanceof Uint8Array)||sha(existing)!==digest)reuse?.put('historical-vector-role-content-v1',digest,bytes);
   reuse?.put('historical-vector-role-v1',reuseKey,descriptor);progress('historical role compiled '+role+' '+address.x+','+address.y);
  }
  const id=descriptor.sha256;if(!written.has(id)){emit(descriptor.url,bytes);written.add(id);allAssets[id]=descriptor;}else if(JSON.stringify(allAssets[id])!==JSON.stringify(descriptor))throw Error('Historical role asset conflict');
  local.set(reuseKey,id);return id;
 }
 for(const item of [...roots].sort((a,b)=>a.address.y-b.address.y||a.address.x-b.address.x)){
  const address=item.address,{depth,x,y}=address,root=y*VECTOR_ROOT_COLS+x;
  if(depth!==-4||!Number.isInteger(x)||!Number.isInteger(y)||x<0||x>=VECTOR_ROOT_COLS||y<0||y>=VECTOR_ROOT_ROWS||seen.has(root))throw Error('Invalid historical role root');
  seen.add(root);const roles={};
  for(const role of roleOrder){const epochs=item.roles?.[role];if(!Array.isArray(epochs)||!epochs.length||epochs[0]?.[0]!==from||epochs.at(-1)?.[1]!==to)throw Error('Uncovered historical role epoch');const rows=[];
   for(const [i,epoch]of epochs.entries()){
    const [start,end,key]=epoch;if(epoch.length!==3||!validDay(start)||!validDay(end)||start>end||!hex(key)||i&&next(epochs[i-1][1])!==start)throw Error('Invalid historical role epoch');
    const cacheKey=sourceCacheKey(address,role,key);if(!jobs.has(cacheKey))jobs.set(cacheKey,{address,role,key,start});
    rows.push([start,end,cacheKey]);
   }roles[role]=rows;
  }verified.push({address,roles});
 }
 // Group missing compilation work so the producer can keep a single
 // authenticated source-band compiler for consecutive same-date roots.
 const ordered=[...jobs.values()].sort((a,b)=>a.address.y-b.address.y||roleOrder.indexOf(a.role)-roleOrder.indexOf(b.role)||a.start.localeCompare(b.start)||a.address.x-b.address.x);
 for(const j of ordered)await program(j.address,j.role,j.key,j.start);
 for(const item of verified){
  const roles={};
  for(const role of roleOrder){const rows=[];for(const [start,end,key]of item.roles[role]){const id=local.get(key),prev=rows.at(-1);if(!id)throw Error('Missing compiled historical role program');if(prev&&prev[2]===id)prev[1]=end;else rows.push([start,end,id]);}roles[role]=rows;}
  result.push({address:item.address,roles});
 }
 return {schema:1,sourceDigest,archiveSha256,physicalSha256,from,to,assets:allAssets,roots:result};
}

// Enumerate only events in the authenticated source band and its explicit
// hierarchy. Consecutive equal local structure intervals collapse even if
// owner labels changed; returning nonconsecutive keys reuse compiled bytes.
export function planHistoricVectorRoleEpochs({source,compiler,addresses,from,to,progress=()=>{}}){
 const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
 const shift=(value,n)=>{const d=new Date(value+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
 if(!date(from)||!date(to)||from>to||!Array.isArray(addresses)||!addresses.length||typeof compiler.vectorEpochFingerprint!=='function'||source.projectedDay&&!(from===to&&from===source.projectedDay))throw Error('Invalid historical role epoch plan');
 const events=new Set([from]),add=value=>{if(value>from&&value<=to)events.add(value);};
 function interval(r){const a=r.from??r.validFrom??'0001-01-01',b=r.to??r.validTo??'9999-12-31';if(!date(a)||!date(b)||a>b)throw Error('Invalid source epoch interval');add(a);if(b<'9999-12-31')add(shift(b,1));}
 for(const [,rows]of source.ownerHistories??[])for(const row of rows)interval(row);
 for(const a of source.arcs??[])for(const row of a.variants??[])interval(row);
 for(const [,a]of source.arcEditions??[])for(const row of a.variants??[])interval(row);
 for(const row of source.hierarchy?.scopes??[])interval(row);
 for(const row of source.hierarchy?.relations??[])interval(row);
 const days=[...events].sort(),roots=addresses.map(address=>({address,epochs:[]}));
 for(let i=0;i<days.length;i++){
  const day=days[i],end=i+1<days.length?shift(days[i+1],-1):to;
  for(const root of roots){
   const {structuralKey}=compiler.vectorEpochFingerprint(day,root.address),last=root.epochs.at(-1);
   if(last&&last[2]===structuralKey)last[1]=end;else root.epochs.push([day,end,structuralKey]);
  }progress({completed:i+1,total:days.length,day});
 }
 return {events:days,roots};
}
