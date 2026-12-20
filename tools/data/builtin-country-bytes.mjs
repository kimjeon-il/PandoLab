import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {BUILTIN_COUNTRY_MAX_STORED_BYTES,builtinCountryFileSpecs,builtinCountryAssets,builtinGeometryAssets,builtinGeometryFiles,materializeBuiltinCountry,compileBuiltinReadIndex} from "../../src/data/builtin-country-files.js";
import {packLibraryGzip} from './library-archive.mjs';
import {createBuiltinGeometryReader,sameBuiltinGeometryCoordinates} from './builtin-geometry-bytes.mjs';
import {factorBuiltinBoundaryArcs} from './builtin-boundary-arc-storage.mjs';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fields=['entityId','file','encoding','sha256','compressedBytes','decodedBytes'];
const same=(a,b)=>a&&b&&['encoding','sha256','compressedBytes','decodedBytes'].every(key=>a[key]===b[key]);
const refKey=ref=>JSON.stringify([ref.id,ref.version]);

/** Only incoming owners are re-encoded. Coordinate identity is independent of
 * country names/flags, and immutable payloads are shared across logical refs. */
export function encodeBuiltinCountries(index,countries,files){
 const geometries=new Map((index.geometryAssets||[]).map(asset=>[refKey(asset),asset]));
 const byContent=new Map((index.geometryAssets||[]).map(asset=>[asset.contentSha256,asset]));
 for(const country of countries){
  const entry=index.entities.find(row=>row.entityId===country.entityId);
  if(!entry)throw Error('Missing builtin descriptor owner: '+country.entityId);
  let descriptor;
  if(country.schemaVersion===3){
   if(Object.hasOwn(country,'geometries')||!Array.isArray(country.geometryRefs))throw Error('Invalid country descriptor');
   descriptor=structuredClone(country);
  }else{
   if(country.schemaVersion!==2||!Array.isArray(country.geometries))throw Error('Invalid compiled country');
   for(const geometry of country.geometries){
    const serialized=JSON.stringify(geometry.geojson);
    const decoded=Buffer.from(serialized+'\n'),contentSha256=hash(decoded),key=refKey(geometry);
    const prior=geometries.get(key);
    // Existing arc recipes can preserve canonical JSON without a trailing LF.
    // Reuse the exact retained bytes when the geometry has that identity.
    if(prior&&prior.contentSha256===hash(serialized))continue;
    if(prior&&prior.contentSha256!==contentSha256)throw Error('Conflicting immutable geometry identity: '+geometry.id);
    let resource=byContent.get(contentSha256);
    if(!resource){
     const stored=packLibraryGzip(decoded),sha256=hash(stored),file='geometries/sha256-'+sha256+'.json.gz';
     resource={type:geometry.geojson.type,file,encoding:'gzip',sha256,contentSha256,compressedBytes:stored.length,decodedBytes:decoded.length};
     files.set(file,stored);byContent.set(contentSha256,resource);
    }
    geometries.set(key,{id:geometry.id,version:geometry.version,...Object.fromEntries(Object.entries(resource).filter(([name])=>!['id','version'].includes(name)))});
   }
   descriptor=Object.fromEntries(Object.entries(country).map(([key,value])=>key==='geometries'
    ?['geometryRefs',value.map(({id,version})=>({id,version}))]:[key,key==='schemaVersion'?3:structuredClone(value)]));
  }
  entry.geometryRefs=structuredClone(descriptor.geometryRefs);
  const decoded=Buffer.from(JSON.stringify(descriptor)+'\n'),stored=packLibraryGzip(decoded),sha256=hash(stored);
  const file='countries/'+country.entityId.replaceAll(':','-')+'-sha256-'+sha256+'.json.gz';
  files.set(file,stored);Object.assign(entry,{file,encoding:'gzip',sha256,compressedBytes:stored.length,decodedBytes:decoded.length});
 }
 const used=new Set(index.entities.flatMap(entry=>(entry.geometryRefs||[]).map(refKey)));
 index.geometryAssets=[...geometries].filter(([key])=>used.has(key)).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([,asset])=>asset);
 index.storageLayout='descriptor-geometries-v1';
 return files;
}

export function readBuiltinCountry(entry,index,read,{sharedGeometries}={}){
 const decoded=gunzipSync(readBuiltinCountryStoredBytes(entry,read),{maxOutputLength:entry.decodedBytes+1});
 if(decoded.length!==entry.decodedBytes)throw Error('Invalid builtin descriptor decoded bytes');
 const descriptor=JSON.parse(decoded);
 if(JSON.stringify(descriptor.geometryRefs)!==JSON.stringify(entry.geometryRefs))throw Error('Builtin descriptor geometry manifest mismatch');
 const all=new Map(builtinGeometryAssets(index).map(asset=>[refKey(asset),asset])),geometries=new Map();
 const readGeometry=createBuiltinGeometryReader(read);
 for(const ref of descriptor.geometryRefs){
  const asset=all.get(refKey(ref));if(!asset)throw Error('Missing builtin geometry descriptor');
  const cacheKey=JSON.stringify([asset.file,asset.contentSha256]);
  let geometry=sharedGeometries?.get(cacheKey);
  if(!geometry){
   geometry=JSON.parse(readGeometry(asset));
   sharedGeometries?.set(cacheKey,geometry);
  }
  geometries.set(refKey(ref),geometry);
 }
 return materializeBuiltinCountry(descriptor,geometries);
}
export function readBuiltinCountryStoredBytes(entry,read){
 const specs=builtinCountryFileSpecs(entry);
 const chunks=specs.map(spec=>{
  const bytes=read(spec.file);
  if(!Buffer.isBuffer(bytes)||bytes.length!==spec.compressedBytes||hash(bytes)!==spec.sha256)throw Error('Invalid country bytes: '+spec.file);
  return bytes;
 });
 const bytes=chunks.length===1?chunks[0]:Buffer.concat(chunks,entry.compressedBytes);
 if(bytes.length!==entry.compressedBytes||hash(bytes)!==entry.sha256)throw Error('Invalid country bytes: '+entry.entityId);
 return bytes;
}

// The display interval can be compacted without changing the dated source
// bindings or their original geometry references. The last reference keeps
// the exact current display bytes when the interval reaches the present.
export function coalesceBuiltinGeometryPeriods(country,approvedPairs,equalGeometry){
 const approved=new Map(approvedPairs.map(pair=>[pair.right,pair]));
 if(approved.size!==approvedPairs.length)throw Error('Duplicate approved geometry interval');
 const result=[];
 let previousId;
 for(const row of country.timelineRecords.geometryBindings){
  const pair=approved.get(row.id),prior=result.at(-1);
  const leftId=previousId;previousId=row.id;
  if(!pair){result.push(structuredClone(row));continue;}
  const from=Date.parse(row.validFrom+'T00:00:00Z'),through=Date.parse(prior?.validTo+'T00:00:00Z');
  if(!prior||pair.left!==leftId||!Number.isFinite(from)||from-through!==86400000||row.objectRef.id!==prior.objectRef.id
    ||row.objectRef.domain!==prior.objectRef.domain||!equalGeometry(prior.geometryRef,row.geometryRef))
   throw Error('Approved geometry interval is no longer identical and adjacent: '+row.id);
  prior.validTo=row.validTo;
  prior.geometryRef=structuredClone(row.geometryRef);
  approved.delete(row.id);
 }
 if(approved.size)throw Error('Missing approved geometry interval');
 return {...country,timelineRecords:{...country.timelineRecords,geometryBindings:result}};
}

export function sameCountryGeometry(country,left,right){
 if(refKey(left)===refKey(right))return true;
 const a=country.geometries.find(g=>refKey(g)===refKey(left)),b=country.geometries.find(g=>refKey(g)===refKey(right));
 if(!a||!b)throw Error('Missing source or display geometry');
 return sameBuiltinGeometryCoordinates(a.geojson,b.geojson);
}

export function encodeAdjacentBuiltinGeometryPeriods(previous,read,matches,readBatch){
 const index=structuredClone(previous),files=new Map(),assets=new Map(previous.geometryAssets.map(a=>[refKey(a),a]));
 const keys=new Map(),grouped=new Map();
 const byId=new Map(previous.readIndex.records.geometryBindings.map(b=>[b.id,b]));
 for(const pair of matches){
  const left=byId.get(pair.left),right=byId.get(pair.right);
  if(!left||!right||left.objectRef.id!==pair.owner||right.objectRef.id!==pair.owner
    ||assets.get(refKey(left.geometryRef))?.contentSha256!==pair.leftHash
    ||assets.get(refKey(right.geometryRef))?.contentSha256!==pair.rightHash)
   throw Error('Adjacent geometry approval differs from the stored interval: '+pair.owner);
  if(!grouped.has(pair.owner))grouped.set(pair.owner,[]);
  grouped.get(pair.owner).push(pair);
 }
 if(readBatch){
  const owners=new Set(grouped.keys());
  const resources=new Set(previous.entities.filter(e=>owners.has(e.entityId)).flatMap(builtinCountryFileSpecs).map(s=>s.file));
  for(const pair of matches)if(pair.leftHash!==pair.rightHash)
   for(const ref of [pair.leftRef,pair.rightRef])
    for(const spec of builtinGeometryFiles(assets.get(refKey(ref))))resources.add(spec.file);
  const bytes=readBatch([...resources]);
  read=file=>bytes.get(file);
 }
 const geometryReader=createBuiltinGeometryReader(read);
 const sameGeometry=(left,right)=>{
  const a=assets.get(refKey(left)),b=assets.get(refKey(right));
  if(!a||!b)throw Error('Missing approved geometry asset');
  if(a.contentSha256===b.contentSha256)return true;
  for(const asset of [a,b])if(!keys.has(asset.contentSha256))
   keys.set(asset.contentSha256,JSON.parse(geometryReader(asset)));
  return sameBuiltinGeometryCoordinates(keys.get(a.contentSha256),keys.get(b.contentSha256));
 };
 const descriptors=[];
 for(const [owner,pairs] of grouped){
  const entry=previous.entities.find(e=>e.entityId===owner);
  if(!entry)throw Error('Missing approved country descriptor: '+owner);
  const before=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,read)));
  const after=coalesceBuiltinGeometryPeriods(before,pairs,sameGeometry);
  if(after.timelineRecords.geometryBindings.length!==before.timelineRecords.geometryBindings.length-pairs.length)
   throw Error('Unexpected coalesced interval count: '+owner);
  descriptors.push(after);
 }
 encodeBuiltinCountries(index,descriptors,files);
 for(const asset of index.geometryAssets)if(JSON.stringify(asset)!==JSON.stringify(assets.get(refKey(asset))))
  throw Error('Coalescing altered a geometry asset: '+asset.id);
 // Preserve the exact prior inventory, including any separately retained source assets.
 index.geometryAssets=structuredClone(previous.geometryAssets);
 // The source geometry references and resources are deliberately retained.
 finalizeBuiltinWorldFiles(index,files,{previousIndex:previous});
 for(const descriptor of descriptors){
  const entry=index.entities.find(e=>e.entityId===descriptor.entityId);
  const restored=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,p=>files.get(p)??read(p))));
  if(JSON.stringify(restored)!==JSON.stringify(descriptor))throw Error('Coalesced country readback differs: '+entry.entityId);
 }
 if(JSON.stringify(index.geometryAssets)!==JSON.stringify(previous.geometryAssets))throw Error('Coalescing changed stored geometry assets');
 for(const table of ['lifetimes','parentRelations','propertyBindings'])
  if(JSON.stringify(index.readIndex.records[table])!==JSON.stringify(previous.readIndex.records[table]))throw Error('Coalescing changed '+table);
 return files;
}

/** Remove selected, complete components of immutable display geometry in every owner. */
export function removeBuiltinDisplayComponents(previous,read,readBatch,selection){
 const index=structuredClone(previous),files=new Map(),refs=new Map(),byHash=new Map();
 for(const row of selection){
  if(!byHash.has(row.hash))byHash.set(row.hash,new Set());
  byHash.get(row.hash).add(row.part);
 }
 const assets=previous.geometryAssets.filter(asset=>byHash.has(asset.contentSha256));
 if(new Set(assets.map(asset=>asset.contentSha256)).size!==byHash.size)throw Error('Island selection geometry preimage missing');
 const owners=previous.entities.filter(entry=>entry.geometryRefs.some(ref=>assets.some(asset=>refKey(asset)===refKey(ref))));
 const resources=new Set([...assets.flatMap(builtinGeometryFiles),...owners.flatMap(builtinCountryFileSpecs)].map(spec=>spec.file));
 const bytes=readBatch([...resources]);
 const readGeometry=createBuiltinGeometryReader(file=>bytes.get(file));
 for(const asset of assets){
  const shape=JSON.parse(readGeometry(asset)),parts=byHash.get(asset.contentSha256);
  if(shape.type!=='MultiPolygon'||parts.size>=shape.coordinates.length||[...parts].some(i=>!Number.isInteger(i)||!shape.coordinates[i]))
   throw Error('Invalid selected island component');
  const geojson={...shape,coordinates:shape.coordinates.filter((_,i)=>!parts.has(i))};
  const serialized=JSON.stringify(geojson),ref={id:'historical-world:'+hash(serialized),version:1};
  const decoded=Buffer.from(serialized+'\n'),contentSha256=hash(decoded);
  const existing=index.geometryAssets.find(a=>refKey(a)===refKey(ref));
  if(existing){if(![contentSha256,hash(serialized)].includes(existing.contentSha256))throw Error('Geometry identity conflict');}
  else{
   const stored=packLibraryGzip(decoded),sha256=hash(stored),file='geometries/sha256-'+sha256+'.json.gz';
   files.set(file,stored);index.geometryAssets.push({...ref,type:geojson.type,file,encoding:'gzip',sha256,contentSha256,compressedBytes:stored.length,decodedBytes:decoded.length});
  }
  refs.set(refKey(asset),ref);
 }
 const countries=owners.map(entry=>{
  const descriptor=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>bytes.get(file))));
  const replace=ref=>refs.get(refKey(ref))??ref;
  for(const binding of descriptor.sourceBindings){
   const ref=replace(binding.geometryRef);
   if(ref===binding.geometryRef)continue;
   const version=descriptor.identity.properties.metadata.historicalTimeline.geometryVersions.find(v=>v.versionId===binding.sourceVersionId);
   if(version){const provenance=version.historicalProvenance??={};(provenance.smallIslandDisplay??=[]).push({validFrom:binding.validFrom,validTo:binding.validTo,before:binding.geometryRef,after:ref,scale:10000000});}
   binding.geometryRef=ref;
  }
  for(const binding of descriptor.timelineRecords.geometryBindings)binding.geometryRef=replace(binding.geometryRef);
  descriptor.identity.properties.metadata.historicalTimeline.geometryBindings=structuredClone(descriptor.sourceBindings);
  descriptor.geometryRefs=[...new Map(descriptor.geometryRefs.map(ref=>{const updated=replace(ref);return [refKey(updated),updated];})).values()];
  return descriptor;
 });
 encodeBuiltinCountries(index,countries,files);
 return finalizeBuiltinWorldFiles(index,files,{previousIndex:previous});
}

function decodeReadIndexDescriptor(entry,stored){
 if(!Buffer.isBuffer(stored)||stored.length!==entry.compressedBytes||hash(stored)!==entry.sha256)
  throw Error('Invalid country bytes: '+entry.entityId);
 const decoded=gunzipSync(stored,{maxOutputLength:entry.decodedBytes+1});
 if(decoded.length!==entry.decodedBytes)throw Error('Invalid country decoded size: '+entry.entityId);
 const descriptor=JSON.parse(decoded);
 if(descriptor.entityId!==entry.entityId)throw Error('Invalid country identity: '+entry.entityId);
 return descriptor;
}

// Reuse the rows that are already bound to the exact descriptor bytes.
export function refreshBuiltinReadIndex(index,previousIndex,readStored,{repairIds=[]}={}){
 const prior=new Map(previousIndex.entities.map((entry,i)=>[entry.entityId,previousIndex.readIndex.sourceHashes[i]]));
 const changed=index.entities.filter(entry=>prior.get(entry.entityId)!==entry.sha256);
 const stale=previousIndex.entities.filter(entry=>prior.get(entry.entityId)!==entry.sha256).map(entry=>entry.entityId);
 const repaired=new Set(repairIds);
 if(stale.length!==repaired.size||stale.some(id=>!repaired.has(id)))
  throw Error('Unexpected stale builtin index countries: '+stale.join(', '));
 const descriptors=changed.map(entry=>decodeReadIndexDescriptor(entry,readStored(entry)));
 return compileBuiltinReadIndex(index,descriptors,previousIndex,{replacedStaleHashes:repaired});
}
/** Full output or a delta over the pinned publication. Only supplied countries
 * are split. Unchanged countries and parts stay references and are never read. */
// Once an interval belongs to the face edition, a legacy country rebuild
// may still update names and metadata, but cannot replace its boundaries.
export function assertFaceBindingsPreserved(previous,index){
 const select=source=>source?.readIndex?.records?.geometryBindings
  ?.filter(row=>row.geometryRef.id.startsWith('territorial-face:'))
  .map(row=>JSON.stringify([row.objectRef.id,row.validFrom,row.validTo,row.geometryRef.id,row.geometryRef.version])).sort()??[];
 const expected=select(previous);
 if(expected.length&&JSON.stringify(expected)!==JSON.stringify(select(index)))
  throw Error('Retired territorial geometry cannot replace face ownership. Publish the face edition instead.');
}
export function finalizeBuiltinWorldFiles(index,files,{previousIndex=null,readPreviousGeometry=null,faceEdition=false}={}){
 if(index?.schema!=='pandolab-builtin-world'||index.schemaVersion!==2||!Array.isArray(index.entities)||!(files instanceof Map))throw Error('Invalid builtin publication');
 if(previousIndex&&(previousIndex.schema!==index.schema||previousIndex.schemaVersion!==2||!Array.isArray(previousIndex.entities)))throw Error('Invalid previous builtin publication');
 if(previousIndex&&readPreviousGeometry){
  const factored=new Set(previousIndex.geometryAssets.filter(asset=>asset.arcPacks).map(refKey));
  const current=new Map(index.entities.map(entry=>[entry.entityId,entry]));
  const owners=previousIndex.entities.filter(entry=>{
   const next=current.get(entry.entityId);
   return next&&JSON.stringify(next.geometryRefs)!==JSON.stringify(entry.geometryRefs)&&
    entry.geometryRefs.some(ref=>factored.has(refKey(ref)));
  });
  if(owners.length)factorBuiltinBoundaryArcs({index,previousIndex,files,read:readPreviousGeometry,entityIds:owners.map(entry=>entry.entityId)});
 }
 const previous=new Map((previousIndex?.entities||[]).map(row=>[row.entityId,row]));
 if(previousIndex&&previous.size!==previousIndex.entities.length)throw Error('Duplicate previous builtin country');
 const priorFiles=new Map();
 for(const row of previous.values())for(const spec of row.parts||[row])priorFiles.set(spec.file,spec);
 for(const spec of (previousIndex?.geometryAssets||[]).flatMap(builtinGeometryFiles))priorFiles.set(spec.file,spec);
 const readStored=entry=>files.get(entry.file);
 if(previousIndex){
  index.readIndex=refreshBuiltinReadIndex(index,previousIndex,readStored);
  if(!faceEdition)assertFaceBindingsPreserved(previousIndex,index);
 }else{
  const descriptors=index.entities.map(entry=>decodeReadIndexDescriptor(entry,readStored(entry)));
  index.readIndex=compileBuiltinReadIndex(index,descriptors);
 }
 const ids=new Set();
 for(const entry of index.entities){
  if(!entry||ids.has(entry.entityId))throw Error('Invalid builtin country descriptor');ids.add(entry.entityId);
  const prior=previous.get(entry.entityId),unchanged=prior&&fields.every(key=>prior[key]===entry[key]);
  if(files.has(entry.file)){
   const bytes=files.get(entry.file);
   if(!Buffer.isBuffer(bytes)||bytes.length!==entry.compressedBytes||hash(bytes)!==entry.sha256)throw Error('Invalid country bytes: '+entry.entityId);
   delete entry.parts;
   if(bytes.length>BUILTIN_COUNTRY_MAX_STORED_BYTES){
    entry.parts=[];
    for(let start=0;start<bytes.length;start+=BUILTIN_COUNTRY_MAX_STORED_BYTES){
     const chunk=bytes.subarray(start,start+BUILTIN_COUNTRY_MAX_STORED_BYTES),sha256=hash(chunk),file=`country-parts/sha256-${sha256}.bin`;
     entry.parts.push({file,encoding:'identity',sha256,compressedBytes:chunk.length,decodedBytes:chunk.length});files.set(file,chunk);
    }
    files.delete(entry.file);
   }
  }else if(!unchanged)throw Error('Missing exact country bytes: '+entry.entityId);
  delete entry.offset;
 }
 delete index.transport;index.storageLayout='descriptor-geometries-v1';
 const specs=builtinCountryAssets(index),paths=new Set(specs.map(row=>row.file));
 for(const file of files.keys())if(file!=='index.json'&&file!=='coverage-report.json'&&!paths.has(file))throw Error('Unexpected builtin output: '+file);
 for(const spec of specs){
  const unchanged=same(priorFiles.get(spec.file),spec);
  if(files.has(spec.file)){
   const bytes=files.get(spec.file);
   if(!Buffer.isBuffer(bytes)||bytes.length!==spec.compressedBytes||hash(bytes)!==spec.sha256)throw Error('Invalid country bytes: '+spec.file);
   if(unchanged)files.delete(spec.file);
  }else if(!unchanged)throw Error('Missing exact country bytes: '+spec.file);
 }
 files.set('index.json',Buffer.from(JSON.stringify(index)+'\n'));return files;
}
