import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {readAnalyticNativeSource,analyticWorldRoot} from './globe-analytic-source.mjs';
import {streamAnalyticBandArchive} from './globe-analytic-band-archive.mjs';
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
export function buildAnalyticArchive({readPinnedData,emit,reuse,bounds=analyticBandGrid,sourceFactory=readAnalyticNativeSource,prebuilt=null,preferredDay=null,progress}){
 const nativeBytes=readPinnedData(analyticWorldRoot+'manifest.json'),sourceDigest=hash(nativeBytes);
 const identity=[analyticBuildMode,sourceDigest,bounds,...(preferredDay!==null?['preferred-archive-v1']:[])];
 const cached=reuse?.get('analytic-band-manifest',identity);
 const compatible=manifest=>preferredDay===null?manifest?.preferredRange===undefined:!!manifest?.preferredRange&&manifest.preferredRange.from<=preferredDay&&preferredDay<=manifest.preferredRange.to;
 let manifest,cachedChunks=0;
 if(prebuilt){
  const candidate=prebuilt.manifest;
  if(candidate?.sourceDigest!==sourceDigest||manifestHash(candidate)!==prebuilt.manifestSha256||
     JSON.stringify(candidate.bands.map(b=>b.bounds))!==JSON.stringify(bounds)||!validatedArchiveClosure(candidate,sourceDigest))throw Error('Prebuilt analytic source archive differs from exact native pin');
  if(compatible(candidate)){
   const chunks=new Map(candidate.bands.flatMap(b=>b.chunks).map(spec=>[spec.sha256,spec]));
   for(const [key,spec]of chunks){const bytes=prebuilt.getChunk(key);verifiedChunk(bytes,spec);emit(analyticChunkBase+key+'.gz',bytes);reuse?.put('analytic-band-chunk',spec.contentSha256,{bytes,sha256:key});}
   reuse?.put('analytic-band-manifest',identity,candidate);manifest=candidate;cachedChunks=chunks.size;
  }
 }
 if(!manifest&&cached?.sourceDigest===sourceDigest&&cached.bands?.length===bounds.length&&compatible(cached)){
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
  const source=sourceFactory(readPinnedData);
  if(source.sourceDigest!==sourceDigest)throw Error('Analytic source pin changed');
  const archived=streamAnalyticBandArchive(source,bounds,(key,bytes,spec,reused)=>{
   if(key!==spec.sha256)throw Error('Invalid analytic stream key');
   if(reused)cachedChunks++;
   else reuse?.put('analytic-band-chunk',spec.contentSha256,{bytes,sha256:key});
   emit(analyticChunkBase+key+'.gz',bytes);
  },{preferredDay,reuse,progress,readCompressed(contentSha256,decodedBytes){
   const saved=reuse?.get('analytic-band-chunk',contentSha256);
   if(saved===undefined)return;
   verifiedChunk(saved.bytes,{sha256:saved.sha256,compressedBytes:saved.bytes?.length,contentSha256,decodedBytes});
   return saved.bytes;
  }});
  manifest=archived.manifest;
  if(archived.manifestSha256!==manifestHash(manifest)||manifest.sourceDigest!==sourceDigest)
    throw Error('Analytic archive manifest identity mismatch');
  reuse?.put('analytic-band-manifest',identity,manifest);
 }
 if(!validatedArchiveClosure(manifest,sourceDigest))throw Error('Analytic native closure not certified');
 const nativeManifest={url:'assets/data/analytic-source/native-manifest-'+sourceDigest+'.json',sha256:sourceDigest,encoding:'identity',compressedBytes:nativeBytes.length,decodedBytes:nativeBytes.length};
 emit(nativeManifest.url,nativeBytes);
 const spec=analyticManifestSpec(manifest);
 emit(spec.url,Buffer.from(JSON.stringify(manifest)));
 return {sourceDigest,nativeManifest,manifestSha256:spec.sha256,manifest:spec,chunkBase:analyticChunkBase,rootDepth:-4,cachedChunks};
}
export const analyticPhysicalChunkBase='assets/data/analytic-physical/chunks/';
export async function buildAnalyticPhysicalArchive({physical,hydro,hydroPath,physicalSha256,hydroSha256,readPinnedData,emit,reuse,from='0001-01-01',to='9999-12-31',sourceFactory,prebuilt=null}){
 if(![physicalSha256,hydroSha256].every(h=>/^[a-f0-9]{64}$/.test(h)))throw Error('Missing pinned physical catalog hash');
 const [{prepareAnalyticPhysicalBandArchive},{createGlobeAnalyticPhysicalSource},{createPhysicalBandReader}]=await Promise.all([
  import('./globe-analytic-physical-band.mjs'),import('./globe-analytic-physical.mjs'),import('../../src/rendering/globe-analytic-physical-band-reader.js')]);
 const cacheKey=[analyticBuildMode,physicalSha256,hydroSha256,from,to];
 const cached=reuse?.get('analytic-physical-manifest',cacheKey);
 let manifest,stats,cachedChunks=0;
 if(prebuilt){
  const candidate=prebuilt.manifest;
  if(prebuilt.physicalSha256!==physicalSha256||prebuilt.hydroSha256!==hydroSha256||
     candidate?.from!==from||candidate?.to!==to||manifestHash(candidate)!==prebuilt.manifestSha256)throw Error('Prebuilt physical archive differs from exact source pair');
  createPhysicalBandReader(candidate,prebuilt.manifestSha256,()=>{throw Error('No publication validation chunk read');});
  const chunks=new Map(Object.values(candidate.geometry).flatMap(g=>g.bands.flatMap(b=>b.chunks)).map(spec=>[spec.sha256,spec]));
  for(const [key,spec]of chunks){const bytes=prebuilt.getChunk(key);verifiedChunk(bytes,spec);emit(analyticPhysicalChunkBase+key+'.gz',bytes);reuse?.put('analytic-physical-chunk',key,bytes);}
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
   manifest=cached;for(const [key,bytes]of available)emit(analyticPhysicalChunkBase+key+'.gz',bytes);cachedChunks=available.size;
  }
 }
 if(!manifest){
  const source=sourceFactory?await sourceFactory({physical,hydro,hydroPath,readPinnedData}):createGlobeAnalyticPhysicalSource({physical,hydro,hydroPath,readPinnedData,maxContexts:2,maxGeometryAssets:3});
  const archive=await prepareAnalyticPhysicalBandArchive({source,physical,from,to,put:(key,bytes,spec)=>{
   if(key!==spec.sha256)throw Error('Invalid analytic physical stream key');
   const prior=reuse?.get('analytic-physical-chunk',key);
   if(prior!==undefined){verifiedChunk(prior,spec);bytes=prior;cachedChunks++;}
   else reuse?.put('analytic-physical-chunk',key,bytes);
   emit(analyticPhysicalChunkBase+key+'.gz',bytes);
  }});
  manifest=archive.manifest;stats=archive.stats;
  if(archive.manifestSha256!==manifestHash(manifest))throw Error('Physical archive manifest identity mismatch');
  createPhysicalBandReader(manifest,archive.manifestSha256,()=>{throw Error('No publication validation chunk read');});
  reuse?.put('analytic-physical-manifest',cacheKey,manifest);
 }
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
export async function buildAnalyticMetadata({territorial,outlineTerritorial=territorial,sharedOutlines=null,outlineKey,month,readPinnedData,emit,computeLabelAnchor,d3Source,reuse,progress=()=>{}}){
 const [{readGlobeOutlines,createOutlineLookup},{builtinNormalizedRead,builtinRuntimeOwnerMapper},{validateBuiltinReadIndex},{buildHistoryPreviewBounds},{resolveCountryLabelPositions},{globeHistoryMonths},{globeTerritoryKey},{outlineCoordinates},{runInNewContext}]=await Promise.all([
  import('./globe-analytic-outlines.mjs'),import('../../src/data/builtin-country-identity.js'),import('../../src/data/builtin-country-files.js'),import('./history-preview-bounds.mjs'),import('./country-label-anchor.mjs'),import('./globe-history-months.mjs'),import('../../src/rendering/globe-mesh.js'),import('../../src/geometry/face-outline.js'),import('node:vm')]);
 const read=builtinNormalizedRead(territorial,validateBuiltinReadIndex(territorial));
 const allAssets=new Map(outlineTerritorial.geometryAssets.map(a=>[JSON.stringify([a.id,a.version]),a]));
 // Signed outline closure owns one temporary source topology. Once its compact
 // inspector tables are produced, no per-country geometry closure is retained.
 const memo=reuse?{reuse,verified:new Map(),pending:new Map()}:null;
 function signedBounds(){
  const outlineRead=builtinNormalizedRead(outlineTerritorial,validateBuiltinReadIndex(outlineTerritorial));
  const data=readGlobeOutlines(readPinnedData,undefined,{mapOwner:builtinRuntimeOwnerMapper(outlineTerritorial)});
  data.outlineMemo=memo;
  const tiers=createOutlineLookup(data,outlineRead.records.geometryBindings);
  return {bounds:buildHistoryPreviewBounds({...outlineTerritorial,readIndex:outlineRead},tiers),geometryBindings:outlineRead.records.geometryBindings};
 }
 if(!sharedOutlines&&outlineKey){
  const saved=reuse?.get('analytic-outlines',outlineKey);
  if(saved){
   const {bytes,historyBounds}=saved;
   if(hash(bytes)!==historyBounds.sha256)throw Error('Invalid cached analytic outlines');
   const raw=gunzipSync(bytes,{maxOutputLength:historyBounds.decodedBytes});
   if(raw.length!==historyBounds.decodedBytes)throw Error('Invalid cached analytic outline size');
   sharedOutlines={bounds:JSON.parse(raw),historyBounds};
   emit(historyBounds.url,bytes);
  }
 }
 progress(sharedOutlines?'reuse verified analytic outlines':'analytic signed outline construction');
 const outlineData=sharedOutlines??signedBounds(),bounds=outlineData.bounds;
 const geometries=new Map(),verified=new Set(),outlineBoxes=new Map();
 function geometryFor(revision,asset){
  let g=geometries.get(revision);
  if(!g){
   const refs=bounds.outlines[revision];if(!refs)throw Error('Analytic signed outline missing '+revision);
   g={type:'MultiPolygon',coordinates:outlineCoordinates(refs,bounds.arcs)};
  }
  const k=JSON.stringify([asset.id,asset.version]);
  if(!verified.has(k)){
   if(hash(JSON.stringify(g))!==allAssets.get(k)?.contentSha256)throw Error('Analytic outline geometry identity mismatch '+k);
   verified.add(k);
  }
  if(!outlineBoxes.has(revision))outlineBoxes.set(revision,g.coordinates.map(([outer])=>{
   let l=Infinity,r=-Infinity,b=Infinity,t=-Infinity;
   for(const [x,y]of outer){l=Math.min(l,x);r=Math.max(r,x);b=Math.min(b,y);t=Math.max(t,y);}
   return [l,b,r,t];
  }));
  geometries.delete(revision);geometries.set(revision,g);
  while(geometries.size>16)geometries.delete(geometries.keys().next().value);
  return g;
 }
 // Inspector resources must remain valid even for a sub-month version not
 // reached by a month-end label. Validate every admitted binding.
 progress("analytic outline binding identity verification");
 if(!sharedOutlines)for(const {objectRef,geometryRef} of outlineData.geometryBindings){
  const revision=bounds.bindings[globeTerritoryKey(objectRef.id,geometryRef)];
  if(!revision)throw Error('Analytic outline binding missing '+objectRef.id);
  const prior=memo?.verified.get(revision);
  if(prior){
   const key=JSON.stringify([geometryRef.id,geometryRef.version]);
   if(!prior.contentSha256||prior.contentSha256!==allAssets.get(key)?.contentSha256)
    throw Error('Analytic outline geometry identity mismatch '+key);
   verified.add(key);outlineBoxes.set(revision,prior.boxes);
  }else geometryFor(revision,geometryRef);
 }
 if(memo&&!sharedOutlines){
  // Only persist outlines admitted by the signed binding and geometry checks.
  for(const {objectRef,geometryRef} of outlineData.geometryBindings){
   const revision=bounds.bindings[globeTerritoryKey(objectRef.id,geometryRef)];
   const record=memo.pending.get(revision);
   if(!record)continue;
   const asset=allAssets.get(JSON.stringify([geometryRef.id,geometryRef.version]));
   reuse.put('analytic-signed-outline',record.inputKey,{...record,contentSha256:asset.contentSha256,boxes:outlineBoxes.get(revision)});
   memo.pending.delete(revision);
  }
  progress('analytic signed outlines built '+(Object.keys(bounds.outlines).length-memo.verified.size)+' reused '+memo.verified.size);
 }
 geometries.clear();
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
 const vm={};runInNewContext(String(d3Source),vm);const sphereArea=vm.d3.geo.area;
 function totalArea(geometry){
  return geometry.coordinates.reduce((sum,polygon)=>sum+polygon.reduce((v,ring,i)=>{
   const a=sphereArea({type:'Polygon',coordinates:[ring]}),small=Math.min(a,4*Math.PI-a);
   return v+(i?-small:small);
  },0),0);
 }
 const areas=new Map(),localAnchors=new Map();
 let computed=0;
 progress("analytic label anchors "+rows.length);
 const labels=resolveCountryLabelPositions(rows,worldSlots,feature=>{
  // Verified above against the signed outline. IDs and versions can change
  // without moving any coordinate. Neighbour containment is still dated.
  const key=feature.asset.contentSha256;
  let record=localAnchors.get(key)??reuse?.get('analytic-label-anchor',key);
  if(!record){
   const geometry=feature.geometry;
   record={area:totalArea(geometry),label:computeLabelAnchor({geometry})??null};
   reuse?.put('analytic-label-anchor',key,record);computed++;
  }
  localAnchors.set(key,record);areas.set(feature,record.area);
  return record.label;
 },{mayContain:(feature,[x,y])=>{
  const boxes=outlineBoxes.get(feature.boundaryGeometryRevision);
  // This exactly matches the existing bounding-box rejection, and delegates
  // all surviving candidates to the original polygon containment routine.
  return !boxes||boxes.some(([l,b,r,t])=>y>=b&&y<=t&&(r-l>180||x>=l&&x<=r));
 }});
 progress('analytic label anchors computed '+computed+' reused '+(rows.length-computed));
 const labelRows=rows.flatMap((row,i)=>{
  const l=labels[i];if(!l?.coordinate)return [];
  const {coordinate,groupAreaKm2,groupWidthKm,fitProfile}=l,area=areas.get(row);
  if(!(area>0))return [];
  return [{id:row.id,geometry:{id:row.asset.id,version:row.asset.version},coordinate,area,groupAreaKm2,groupWidthKm,fitProfile,fitKey:fitProfile?hash(JSON.stringify([fitProfile,coordinate,area,groupWidthKm,groupAreaKm2])):null}];
 });
 geometries.clear();
 function emitJson(kind,data){
  const raw=Buffer.from(JSON.stringify(data)),bytes=gzipSync(raw,{level:6}),sha256=hash(bytes),url='assets/data/analytic-source/'+kind+'-'+sha256+'.json.gz';
  const spec={url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
  if(kind==='inspection'&&outlineKey)reuse?.put('analytic-outlines',outlineKey,{bytes,historyBounds:spec});
  emit(url,bytes);return spec;
 }
 progress("analytic outline/label receipts");
 const historyBounds=sharedOutlines?.historyBounds??emitJson('inspection',bounds);
 const countryLabels=emitJson('labels',{schemaVersion:1,labels:labelRows});
 return {historyBounds,countryLabels,sharedOutlines:{bounds,historyBounds}};
}
