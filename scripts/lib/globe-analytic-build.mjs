import {decodeAnalyticRows,encodeAnalyticRows} from '../../src/geometry/analytic-transfer.js';
import {encodePool,decodePool} from '../../src/geometry/territory-pool.js';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {buildInspection,countryAreaCalculator} from './globe-analytic-inspection.mjs';
import {prepareTopology,indexedBands} from './globe-analytic-topology.mjs';
import {createAnalyticInputReader,analyticWorldRoot} from './globe-analytic-source.mjs';
import {validateBands} from './globe-analytic-band-archive.mjs';
import {validatedArchiveClosure} from '../../src/rendering/globe-analytic-band-reader.js';
const hash=b=>createHash('sha256').update(b).digest('hex');
const manifestHash=m=>hash(JSON.stringify(m));
export const analyticBuildMode='analytic-source-v1';
export const analyticChunkBase='assets/data/analytic-source/chunks/';
// Root tiles at depth -4 are 4 degrees tall and start at -90.
export const analyticBandGrid=Object.freeze(Array.from({length:45},(_,i)=>[-90+4*i,-86+4*i]));
export function analyticManifestSpec(manifest){
 const json=Buffer.from(JSON.stringify(manifest)),sha256=hash(json);
 return {url:'assets/data/analytic-source/manifest-'+sha256+'.json',sha256,encoding:'identity',compressedBytes:json.length,decodedBytes:json.length};
}
function verifiedChunk(bytes,spec){
 if(!Buffer.isBuffer(bytes)||bytes.length!==spec.compressedBytes||hash(bytes)!==spec.sha256)throw Error('Invalid analytic cached chunk');
 const raw=gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});
 if(raw.length!==spec.decodedBytes||hash(raw)!==spec.contentSha256)throw Error('Invalid analytic cached decoded chunk');
}
// Stable groups keep unrelated edits from shifting every later pack. Members
// remain individually compressed and verified, even on a single shared flight.
export function packAnalyticMembers(base,entries,emit){
 const max=1536*1024;
 let group=[],bytes=0;
 function flush(){
  if(!group.length)return;
  if(group.length===1)emit(base+group[0].spec.sha256+'.gz',group[0].bytes);
  else{
   const body=Buffer.concat(group.map(e=>e.bytes),bytes),sha256=hash(body);
   let offset=0;
   for(const e of group){
    e.spec.pack={sha256,bytes,offset};offset+=e.bytes.length;
   }
   emit(base+sha256+'.bin',body);
  }
  group=[];bytes=0;
 }
 for(const [i,entry] of entries.entries()){
  if(i%32===0||bytes+entry.bytes.length>max)flush();
  group.push(entry);bytes+=entry.bytes.length;
 }
 flush();
}

function encodePage(rows,codec){
 const raw=Buffer.from(encodeAnalyticRows(rows,codec)),bytes=gzipSync(raw,{level:6});
 const spec={codec,sha256:hash(bytes),compressedBytes:bytes.length,contentSha256:hash(raw),decodedBytes:raw.length,rowCount:rows.length};
 const decoded=decodeAnalyticRows(raw,spec);
 if(codec==='physical'){
  if(JSON.stringify(decoded)!==JSON.stringify(rows))throw Error('Lossy physical transfer');
 }else{
  const span=({refs,from,to,sourceSha256,ranges,crossings})=>({refs,from,to,sourceSha256,ranges,crossings});
  for(const [i,r]of rows.entries()){
   const want={id:r.id,left:r.left,right:r.right,bands:r.bands,...span(r),variants:r.variants.map(span)};
   if(JSON.stringify(decoded[i])!==JSON.stringify(want))throw Error('Lossy signed arc transfer');
  }
 }
 return {spec,bytes};
}

// Publish the signed index and its referenced pools, never copies of
// coordinate sequences clipped to each latitude or each historical window.
function transportFaceIndex(index,read,emit,bounds){
 const {manifest:{chunks},sourceDigest,closure,base}=index;
 const records=new Map(chunks.render.map(r=>[r.content,r]));
 const bands=bounds.map(bounds=>({bounds,chunks:[]}));
 const pools={vertex:[],run:[],owner:{}},links={},runInputs=[];
 // The web directory links existing source pages. No coordinate, polygon or
 // crossing is generated here. Ranges follow the verified pool partitions.
 function partition(pool,id){
  let lo=0,hi=pool.length;
  while(lo+1<hi){
   const mid=(lo+hi)>>1;
   if(pool[mid].start<=id)lo=mid;else hi=mid;
  }
  const page=pool[lo];
  if(!Number.isSafeInteger(id)||!page||id<page.start||id>=page.start+page.rowCount)throw Error('Invalid coordinate dependency');
  return lo;
 }
 const pages=Object.entries(base.pages).filter(([key])=>/^[oa]:/.test(key));
 read.prepare?.([...chunks.vertex,...chunks.run,...pages.map(([,content])=>records.get(content))]);
 function source(spec){
  const bytes=read(analyticWorldRoot+spec.file);
  if(!bytes||hash(bytes)!==spec.sha256)throw Error('Invalid territory block '+spec.file);
  return bytes;
 }
 function rows(spec,bytes){
  const raw=gunzipSync(bytes,{maxOutputLength:spec.size});
  if(raw.length!==spec.size||hash(raw)!==spec.content)throw Error('Invalid territory content');
  const list=JSON.parse(raw);
  if(list.length!==spec.count)throw Error('Incomplete territory page');
  return list;
 }
 for(const pool of ['vertex','run']){
  let start=pool==='run'?1:0;
  const entries=chunks[pool].map(record=>{
   const data=JSON.parse(source(record)),raw=Buffer.from(encodePool(data,pool));
   if(JSON.stringify(decodePool(raw,{pool,rowCount:record.count}))!==JSON.stringify(data))throw Error('Lossy coordinate transport');
   const bytes=gzipSync(raw,{level:6}),spec={pool,sourceSha256:record.sha256,sha256:hash(bytes),contentSha256:hash(raw),decodedBytes:raw.length,compressedBytes:bytes.length,rowCount:record.count,start};
   if(pool==='run')for(const row of data){
    const vertices=new Set();
    for(const ref of row)vertices.add(partition(pools.vertex,ref));
    runInputs.push([...vertices]);
   }
   pools[pool].push(spec);start+=record.count;
   return {spec,bytes};
  });
  packAnalyticMembers(analyticChunkBase,entries,emit);
 }
 const last=new Map(),owners=[];
 for(const [key,content]of pages)if(key.startsWith('o:')){
  const page=Number(key.slice(2)),record=records.get(content),bytes=source(record);
  const spec={sha256:record.sha256,contentSha256:content,decodedBytes:record.size,compressedBytes:bytes.length,rowCount:record.count};
  owners.push({spec,bytes});pools.owner[page]=spec;
  rows(record,bytes).forEach((list,i)=>{
   for(const r of list??[])if(r.ids.length)last.set(page*4096+i,r.to);
  });
 }
 packAnalyticMembers(analyticChunkBase,owners,emit);
 // Closed editions are separate immutable transfers. No runtime date is
 // baked into the archive. A later request still reads the exact same arc.
 const groups=[[],[],[],[]];
 for(const [key,content] of pages)if(key.startsWith('a:')){
  const record=records.get(content);
  if(!Array.isArray(record.bands))throw Error('Missing territorial range membership');
  if(!record.bands.length)continue;
  const parts=groups.map(()=>({arcs:[],end:'0001-01-01',bands:new Set()}));
  for(const arc of rows(record,source(record)))if(arc){
   const l=last.get(arc.left)??'0001-01-01',r=last.get(arc.right)??'0001-01-01',end=l>r?l:r;
   const part=parts[end==='9999-12-31'?0:end>='2000-01-01'?1:end>='1900-01-01'?2:3];
   part.arcs.push(arc);
   if(end>part.end)part.end=end;
   for(const i of arc.bands)part.bands.add(i);
  }
  for(const [i,part]of parts.entries())if(part.arcs.length){
   const entry=encodePage(part.arcs,'arcs');
   Object.assign(entry.spec,{sourceSha256:record.sha256,sourceContentSha256:content,arcCount:part.arcs.length});
   if(i)entry.spec.deferredAfter=part.end;
   const runs=new Set(),vertices=new Set();
   for(const arc of part.arcs)for(const variant of [arc,...arc.variants])for(const ref of variant.refs){
    const id=Math.abs(ref);
    runs.add(partition(pools.run,id));
    for(const page of runInputs[id-1])vertices.add(page);
   }
   links[entry.spec.sha256]={run:[...runs].sort((a,b)=>a-b),vertex:[...vertices].sort((a,b)=>a-b)};
   groups[i].push(entry);
   for(const band of part.bands)bands[band].chunks.push(entry.spec);
  }
 }
 for(const group of groups)packAnalyticMembers(analyticChunkBase,group,emit);
 return {schemaVersion:2,format:'signed-face-index',sourceDigest,closure,bands,pools,links,changeDays:Object.keys(base.events).sort()};
}
export function buildAnalyticArchive({readPinnedData,emit,reuse,bounds=analyticBandGrid,prebuilt=null,preferredDay=null,progress,topology}){
 validateBands(bounds);
 const nativeBytes=readPinnedData(analyticWorldRoot+'manifest.json'),sourceDigest=hash(nativeBytes);
 const identity=[analyticBuildMode,sourceDigest,bounds,...(preferredDay!==null?['preferred-archive-v1']:[])];
 const cached=reuse?.get('analytic-band-manifest',identity);
 const compatible=manifest=>preferredDay===null?manifest?.preferredRange===undefined:!!manifest?.preferredRange&&manifest.preferredRange.from<=preferredDay&&preferredDay<=manifest.preferredRange.to;
 let manifest,cachedChunks=0;
 const native=JSON.parse(nativeBytes);
 if(native.renderIndex||native.chunks.render){
  const index=topology??prepareTopology(readPinnedData,reuse,bounds,preferredDay,progress);
  if(!index.stored||index.sourceDigest!==sourceDigest)throw Error('Wrong signed territory index');
  manifest=transportFaceIndex(index,readPinnedData,emit,bounds);
  index.vertexTransport=manifest.pools.vertex.map(s=>({...s,url:analyticChunkBase+s.sha256+'.gz',encoding:'gzip'}));
 }else if(prebuilt){
  const candidate=prebuilt.manifest;
  if(candidate?.sourceDigest!==sourceDigest||manifestHash(candidate)!==prebuilt.manifestSha256||
     JSON.stringify(candidate.bands.map(b=>b.bounds))!==JSON.stringify(bounds)||!validatedArchiveClosure(candidate,sourceDigest))throw Error('Prebuilt analytic source archive differs from exact native pin');
  if(compatible(candidate)){
   // An imported stream need not share the local partitioning. Never
   // publish the previous native block table under a different edition.
   if(topology&&topology.prior?.sourceDigest!==sourceDigest)delete topology.base.blocks;
   const chunks=new Map(candidate.bands.flatMap(b=>b.chunks).map(spec=>[spec.sha256,spec]));
   for(const [key,spec]of chunks){const bytes=prebuilt.getChunk(key);verifiedChunk(bytes,spec);emit(analyticChunkBase+key+'.gz',bytes);reuse?.put('analytic-band-chunk',spec.contentSha256,{bytes,sha256:key});}
   reuse?.put('analytic-band-manifest',identity,candidate);manifest=candidate;cachedChunks=chunks.size;
  }
 }
 if(!manifest&&(!topology||topology.prior?.sourceDigest===sourceDigest)&&cached?.sourceDigest===sourceDigest&&cached.bands?.length===bounds.length&&compatible(cached)){
  const available=[];
  for(const [i,band] of cached.bands.entries()){
   if(JSON.stringify(band.bounds)!==JSON.stringify(bounds[i]))break;
   const files=band.chunks.map(spec=>[spec,reuse.get('analytic-band-chunk',spec.contentSha256)?.bytes]);
   if(files.some(([,b])=>b===undefined))break;
   for(const [spec,bytes] of files)verifiedChunk(bytes,spec);
   available.push(...files);
  }
  const expected=cached.bands.reduce((n,b)=>n+b.chunks.length,0);
  if(available.length===expected){
   manifest=cached;
   for(const [spec,bytes]of available)emit(analyticChunkBase+spec.sha256+'.gz',bytes);
   cachedChunks=available.length;
  }
 }
 if(!manifest){
  const reader=readPinnedData.part?readPinnedData:createAnalyticInputReader(readPinnedData,null,reuse,progress);
  const index=topology??prepareTopology(reader,reuse,bounds,preferredDay,progress);
  if(index.sourceDigest!==sourceDigest)throw Error('Analytic source pin changed');
  manifest=indexedBands(index,bounds,preferredDay,spec=>{
   const saved=reuse?.get('analytic-band-chunk',spec.contentSha256);
   if(!saved)return;
   verifiedChunk(saved.bytes,spec);
   return saved.bytes;
  },(spec,bytes,reused)=>{
   if(reused)cachedChunks++;
   else reuse?.put('analytic-band-chunk',spec.contentSha256,{bytes,sha256:spec.sha256});
   emit(analyticChunkBase+spec.sha256+'.gz',bytes);
  },progress);
  if(!validatedArchiveClosure(manifest,sourceDigest))throw Error('Invalid indexed source closure');
  if(!topology)index.commit();
  reuse?.put('analytic-band-manifest',identity,manifest);
 }
 if(!validatedArchiveClosure(manifest,sourceDigest))throw Error('Analytic native closure not certified');
 // Keep authoring history and repair coordinates private to the pinned
 // edition. The deployment verifier needs only these source receipts.
 const {vertex,run,render,presentation}=native.chunks;
 const transfers=new Map();
 for(const band of manifest.bands)for(const s of band.chunks)if(s.codec==='arcs'){
  if(!transfers.has(s.sourceContentSha256))transfers.set(s.sourceContentSha256,new Set());
  transfers.get(s.sourceContentSha256).add(s.sha256);
 }
 const evidence=Buffer.from(JSON.stringify({sourceDigest,schemaVersion:native.schemaVersion,parent:native.parent,
  renderIndex:Boolean(native.renderIndex),chunks:{vertex,run,
   render:render?.map(({content,sha256,size,count})=>({content,sha256,size,count,...(transfers.has(content)?{transfers:[...transfers.get(content)]}:{})})),
   presentation:presentation?.map(({content,sha256,bounds,pages,starts})=>({content,sha256,bounds,pages,starts}))}}));
 const packet=gzipSync(evidence,{level:9});
 const nativeManifest={url:'assets/data/analytic-source/receipts-'+sourceDigest+'.json.gz',sourceDigest,
  sha256:hash(packet),encoding:'gzip',compressedBytes:packet.length,decodedBytes:evidence.length};
 emit(nativeManifest.url,packet);
 const spec=analyticManifestSpec(manifest);
 emit(spec.url,Buffer.from(JSON.stringify(manifest)));
 return {sourceDigest,nativeManifest,manifestSha256:spec.sha256,manifest:spec,chunkBase:analyticChunkBase,rootDepth:-4,cachedChunks};
}
export const analyticPhysicalChunkBase='assets/data/analytic-physical/chunks/';
// Pack only after selecting immutable physical sources. The authoring cache
// stays canonical. Transport descriptors participate in layer identity.
function physicalTransport(manifest,bodies,emit){
 const members=new Map(),geometry={},keys=new Map();
 const layers=Object.entries(manifest.geometry);
 // Group by role and layer to keep dated coastlines independently loadable.
 for(const [,layer] of layers){
  const group=[];
  for(const band of layer.bands)for(const s of band.chunks){
   if(members.has(s.sha256))continue;
   const raw=gunzipSync(bodies.get(s.sha256),{maxOutputLength:s.decodedBytes});
   if(raw.length!==s.decodedBytes||hash(raw)!==s.contentSha256)throw Error('Invalid physical source');
   const rows=JSON.parse(raw);
   if(rows.length!==s.rowCount)throw Error('Incomplete physical source');
   const entry=encodePage(rows,'physical');
   members.set(s.sha256,entry.spec);group.push(entry);
  }
  packAnalyticMembers(analyticPhysicalChunkBase,group,emit);
 }
 for(const [id,layer]of layers){
  const bands=layer.bands.map(b=>({...b,chunks:b.chunks.map(s=>members.get(s.sha256))}));
  const value={...layer,bands},key=manifestHash(value);
  keys.set(id,key);geometry[key]=value;
 }
 const frames=manifest.frames.map(f=>({...f,geometry:Object.fromEntries(Object.entries(f.geometry).map(([role,id])=>[role,keys.get(id)]))}));
 return {...manifest,geometry,frames};
}
export async function buildAnalyticPhysicalArchive({physical,hydro,hydroPath,physicalSha256,hydroSha256,readPinnedData,emit,reuse,from='0001-01-01',to='9999-12-31',sourceFactory,prebuilt=null}){
 if(![physicalSha256,hydroSha256].every(h=>/^[a-f0-9]{64}$/.test(h)))throw Error('Missing pinned physical catalog hash');
 const [{prepareAnalyticPhysicalBandArchive},{createGlobeAnalyticPhysicalSource},{createPhysicalBandReader}]=await Promise.all([
  import('./globe-analytic-physical-band.mjs'),import('./globe-analytic-physical.mjs'),import('../../src/rendering/globe-analytic-physical-band-reader.js')]);
 const cacheKey=[analyticBuildMode,'crossings',physicalSha256,hydroSha256,from,to];
 const cached=reuse?.get('analytic-physical-manifest',cacheKey);
 const bodies=new Map();
 let manifest,stats,cachedChunks=0;
 if(prebuilt){
  const candidate=prebuilt.manifest;
  if(prebuilt.physicalSha256!==physicalSha256||prebuilt.hydroSha256!==hydroSha256||
     candidate?.from!==from||candidate?.to!==to||manifestHash(candidate)!==prebuilt.manifestSha256)throw Error('Prebuilt physical archive differs from exact source pair');
  createPhysicalBandReader(candidate,prebuilt.manifestSha256,()=>{throw Error('No publication validation chunk read');});
  const chunks=new Map(Object.values(candidate.geometry).flatMap(g=>g.bands.flatMap(b=>b.chunks)).map(spec=>[spec.sha256,spec]));
  for(const [key,spec]of chunks){const bytes=prebuilt.getChunk(key);verifiedChunk(bytes,spec);bodies.set(key,bytes);reuse?.put('analytic-physical-chunk',key,bytes);}
  reuse?.put('analytic-physical-manifest',cacheKey,candidate);manifest=candidate;cachedChunks=chunks.size;
 }
 if(!manifest&&cached?.from===from&&cached?.to===to){
  createPhysicalBandReader(cached,manifestHash(cached),()=>{throw Error('No cache verification chunk read');});
  const specs=new Map(Object.values(cached.geometry).flatMap(g=>g.bands.flatMap(b=>b.chunks)).map(s=>[s.sha256,s]));
  const available=new Map();let complete=true;
  for(const [key,spec]of specs){
   const bytes=reuse.get('analytic-physical-chunk',key);
   if(bytes===undefined){complete=false;break;}
   verifiedChunk(bytes,spec);available.set(key,bytes);
  }
  if(complete){
   manifest=cached;for(const [key,bytes]of available)bodies.set(key,bytes);cachedChunks=available.size;
  }
 }
 if(!manifest){
  const source=sourceFactory?await sourceFactory({physical,hydro,hydroPath,readPinnedData}):createGlobeAnalyticPhysicalSource({physical,hydro,hydroPath,readPinnedData,maxContexts:2,maxGeometryAssets:3});
  const archive=await prepareAnalyticPhysicalBandArchive({source,physical,from,to,put:(key,bytes,spec)=>{
   if(key!==spec.sha256)throw Error('Invalid analytic physical stream key');
   const prior=reuse?.get('analytic-physical-chunk',key);
   if(prior!==undefined){verifiedChunk(prior,spec);bytes=prior;cachedChunks++;}
   else reuse?.put('analytic-physical-chunk',key,bytes);
   bodies.set(key,bytes);
  }});
  manifest=archive.manifest;stats=archive.stats;
  if(archive.manifestSha256!==manifestHash(manifest))throw Error('Physical archive manifest identity mismatch');
  createPhysicalBandReader(manifest,archive.manifestSha256,()=>{throw Error('No publication validation chunk read');});
  reuse?.put('analytic-physical-manifest',cacheKey,manifest);
 }
 manifest=physicalTransport(manifest,bodies,emit);
 const bytes=Buffer.from(JSON.stringify(manifest)),sha256=hash(bytes),url='assets/data/analytic-physical/manifest-'+sha256+'.json';
 emit(url,bytes);
 return {manifest:{url,sha256,encoding:'identity',compressedBytes:bytes.length,decodedBytes:bytes.length},manifestSha256:sha256,chunkBase:analyticPhysicalChunkBase,from,to,stats,cachedChunks};
}
// Core validates the complete history once, including property bindings and
// parent/lifetime coverage. Geometry presence in PreparedTimelineWorld is
// the intersection of active lifetime and geometry only; parents/properties
// do not change row admission. Compare Core-parsed calendar keys directly.
export async function analyticLabelWorldMembership(territorial,read,months,{parityMonths=[]}={}){
 const [{normalizeTimelineRecords},{parseTemporal,temporalMonthEnd},{resolveBuiltinWorldGeometry}]=await Promise.all([
  import('../../src/document/timeline-records.js'),import('../../src/document/temporal.js'),import('../../src/data/builtin-world-catalog.js')]);
 const assets=new Map(territorial.geometryAssets.map(a=>[JSON.stringify([a.id,a.version]),a]));
 const context={entities:read.identities.map(r=>({objectRef:{domain:'territorial',id:r.id},entityKind:r.properties.entityKind})),geometryType:r=>assets.get(JSON.stringify([r.id,r.version]))?.type??''};
 const normalized=normalizeTimelineRecords(read.records,context);
 const cmp=(a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2];
 const dates=({validFrom,validTo})=>({from:validFrom?parseTemporal(validFrom).startKey:null,to:validTo?parseTemporal(validTo).endKey:null});
 const contains=(r,day)=>(!r.from||cmp(r.from,day)<=0)&&(!r.to||cmp(day,r.to)<=0);
 const life=new Map();
 for(const r of normalized.lifetimes){let a=life.get(r.objectRef.id);if(!a)life.set(r.objectRef.id,a=[]);a.push(dates(r));}
 const rows=normalized.geometryBindings.map(r=>({owner:r.objectRef.id,asset:assets.get(JSON.stringify([r.geometryRef.id,r.geometryRef.version])),...dates(r)}));
 const parity=new Set(parityMonths),result=[];
 for(const month of months){
  const day=temporalMonthEnd(month).endKey,current=rows.filter(r=>contains(r,day)&&life.get(r.owner)?.some(l=>contains(l,day))).sort((a,b)=>a.owner.localeCompare(b.owner));
  if(current.some(r=>!r.asset)||new Set(current.map(r=>r.owner)).size!==current.length)throw Error('Invalid analytic label world membership');
  if(parity.has(month)){
   const key=items=>JSON.stringify(items.map(({owner,asset})=>[owner,asset.id,asset.version]));
   const core=resolveBuiltinWorldGeometry(territorial,read,month).sort((a,b)=>a.owner.localeCompare(b.owner));
   if(key(current)!==key(core))throw Error('Analytic label membership differs from Core '+month);
  }
  result.push(current);
 }
 return result;
}
// Not a mesh: signed inspector outlines plus anchor metadata retain existing
// geometry binding hashes and source policy. The actual renderer uses native
// directed source arcs, never these projected inspection polygons.
export async function buildAnalyticMetadata({territorial,outlineTerritorial=territorial,sharedOutlines=null,topology,month,readPinnedData,emit,computeLabelAnchor,d3Source,reuse,progress=()=>{}}){
 const [{builtinNormalizedRead,builtinRuntimeOwnerMapper},{validateBuiltinReadIndex},{resolveCountryLabelPositions},{globeHistoryMonths},{globeTerritoryKey}]=await Promise.all([
  import('../../src/data/builtin-country-identity.js'),import('../../src/data/builtin-country-files.js'),import('./country-label-anchor.mjs'),import('./globe-history-months.mjs'),import('../../src/rendering/globe-mesh.js')]);
 const read=builtinNormalizedRead(territorial,validateBuiltinReadIndex(territorial));
 const allAssets=new Map(outlineTerritorial.geometryAssets.map(a=>[JSON.stringify([a.id,a.version]),a]));
 let standalone=false;
 if(!sharedOutlines){
  if(!topology){
   topology=prepareTopology(readPinnedData,reuse,analyticBandGrid,null,progress);
   standalone=true;
  }
  const outlineRead=builtinNormalizedRead(outlineTerritorial,validateBuiltinReadIndex(outlineTerritorial));
  sharedOutlines=buildInspection({topology,bindings:outlineRead.records.geometryBindings,allAssets,
   mapOwner:builtinRuntimeOwnerMapper(outlineTerritorial),reuse,emit,progress,readPinnedData,vertices:topology.vertexTransport});
 }
 const {bounds,historyBounds,geometryFor,outlineBoxes}=sharedOutlines;
 const rows=[],slotByKey=new Map(),worldSlots=[],worldKeys=new Set();
 const months=[...new Set([month,...globeHistoryMonths(month,read.records)])];
 progress("analytic Core-normalized label membership");
 const worlds=await analyticLabelWorldMembership(territorial,read,months,{parityMonths:[month,months[1],months[Math.floor(months.length/2)]]});
 for(const current of worlds){
  const slots=current.map(({owner:id,asset})=>{
   const key=globeTerritoryKey(id,asset);
   if(slotByKey.has(key))return slotByKey.get(key);
   const revision=bounds.bindings[key];if(!revision)throw Error('Analytic label source binding missing '+key);
   const slot=rows.length;slotByKey.set(key,slot);rows.push({id,asset,get geometry(){return geometryFor(revision,asset);},boundaryGeometryRevision:revision});return slot;
  });
  const worldKey=JSON.stringify(slots);if(!worldKeys.has(worldKey)){worldKeys.add(worldKey);worldSlots.push(slots);}
 }
 const totalArea=sharedOutlines.anchors?null:countryAreaCalculator(d3Source);
 const areas=new Map(),localAnchors=new Map();
 let computed=0;
 progress("analytic label anchors "+rows.length);
 const containment={},previous=topology?.prior?.containment??{};
 const labels=resolveCountryLabelPositions(rows,worldSlots,feature=>{
  // Verified above against the signed outline. IDs and versions can change
  // without moving any coordinate. Neighbour containment is still dated.
  const key=feature.asset.contentSha256;
  let record=sharedOutlines.anchors?.get(key)??localAnchors.get(key)??reuse?.get('analytic-label-anchor',key);
  if(!record&&sharedOutlines.anchors)throw Error('Missing stored label anchor '+key);
  if(!record){
   const geometry=feature.geometry;
   record={area:totalArea(geometry),label:computeLabelAnchor({geometry})??null};
   reuse?.put('analytic-label-anchor',key,record);computed++;
  }
  localAnchors.set(key,record);areas.set(feature,record.area);
  return record.label;
 },{containsCandidate:(feature,point,test)=>{
  const key=JSON.stringify([feature.asset.contentSha256,...point]);
  return containment[key]??=previous[key]??test();
 },mayContain:(feature,[x,y])=>{
  const boxes=outlineBoxes.get(feature.boundaryGeometryRevision);
  // This exactly matches the existing bounding-box rejection, and delegates
  // all surviving candidates to the original polygon containment routine.
  return !boxes||boxes.some(([l,b,r,t])=>y>=b&&y<=t&&(r-l>180||x>=l&&x<=r));
 }});
 if(topology){
  if(topology.base.containment===undefined||!topology.labelPass)topology.base.containment={};
  topology.labelPass=true;
  Object.assign(topology.base.containment,containment);
 }
 progress('analytic label anchors computed '+computed+' reused '+(rows.length-computed));
 const labelRows=rows.flatMap((row,i)=>{
  const l=labels[i];if(!l?.coordinate)return [];
  const {coordinate,groupAreaKm2,groupWidthKm,fitProfile}=l,area=areas.get(row);
  if(!(area>0))return [];
  return [{id:row.id,geometry:{id:row.asset.id,version:row.asset.version},coordinate,area,groupAreaKm2,groupWidthKm,fitProfile,fitKey:fitProfile?hash(JSON.stringify([fitProfile,coordinate,area,groupWidthKm,groupAreaKm2])):null}];
 });
 function emitJson(kind,data){
  const raw=Buffer.from(JSON.stringify(data)),bytes=gzipSync(raw,{level:6}),sha256=hash(bytes),url='assets/data/analytic-source/'+kind+'-'+sha256+'.json.gz';
  const spec={url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
  emit(url,bytes);return spec;
 }
 progress("analytic outline/label receipts");
 const countryLabels=emitJson('labels',{schemaVersion:1,labels:labelRows});
 if(standalone)topology.commit();
 return {historyBounds,countryLabels,sharedOutlines};
}
