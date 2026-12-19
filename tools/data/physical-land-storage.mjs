import {createHash} from 'node:crypto';
import {encodePolygonBlock} from '../../src/data/polygon-coordinate-block.js';
import {decodePhysicalResource,loadPhysicalLandGeometry,applyPhysicalLandPatch,physicalLandPatchSchema} from '../../src/data/physical-land-patch.js';
import {regionalLandLayout} from '../../src/data/map-project-manifest.js';
import {readFileSync,existsSync,mkdirSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {gunzipSync,gzipSync} from 'node:zlib';
import {defaultRoot,libraryConfig,libraryCheckout,decodeArchiveEntry,gitOptions} from './library-context.mjs';
import {withLibraryOutputs} from './library-runtime.mjs';
import {storeLibraryData} from './library-store.mjs';
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Remove reviewed whole display components while retaining all dated land patches. */
export function removePhysicalLandComponents(manifest,read,{baseParts,otherParts,otherUrl}){
 const next=structuredClone(manifest),files=new Map(),cache=new Map();
 const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
 function unpack(spec){
  const bytes=read(spec.url);
  if(hash(bytes)!==spec.sha256||bytes.length!==spec.compressedBytes)throw Error('Physical land preimage changed');
  return decodePhysicalResource(spec,gunzipSync(bytes));
 }
 function pack(spec,value,store=true){
  const binary=spec.url.endsWith('.bin.gz');
  const raw=binary?encodePolygonBlock(value):Buffer.from(JSON.stringify(value));
  const bytes=gzipSync(raw,{level:1});bytes[9]=3;
  const sha256=hash(bytes),url=spec.url.replace(/[^/]+$/,`land-sha256-${sha256}${binary?'.bin.gz':'.json.gz'}`);
  if(store)files.set(url,bytes);
  if(binary&&digest(decodePhysicalResource({url},raw))!==digest(value))throw Error('Land codec changed coordinates');
  return {...spec,url,sha256,compressedBytes:bytes.length,decodedBytes:raw.length};
 }
 const base=unpack(manifest.asset),removed=new Set(baseParts);
 const filter=(value,indices)=>{
  if([...indices].some(i=>!Number.isInteger(i)||!value.coordinates[i])||indices.size>=value.coordinates.length)throw Error('Invalid land component selection');
  return {...value,coordinates:value.coordinates.filter((_,i)=>!indices.has(i))};
 };
 const reduced=filter(base,removed),baseSpec=pack(manifest.asset,reduced);
 const deleted=new Set([...removed].map(i=>base.coordinates[i]));
 const reindex=i=>i-baseParts.filter(j=>j<i).length;
 const retained=i=>{if(removed.has(i))throw Error('Removed land referenced by dated patch');return reindex(i);};
 function segments(rings){for(const ring of rings)for(const segment of ring)if(segment.base)segment.base.polygon=retained(segment.base.polygon);}
 function convert(spec){
  if(spec.url===manifest.asset.url)return baseSpec;
  if(cache.has(spec.url))return cache.get(spec.url);
  let result;
  if(spec.storageLayout===regionalLandLayout){
   if(spec.base.url!==manifest.asset.url)throw Error('Unexpected dated land base');
   const patch=unpack(spec.replacement),target=applyPhysicalLandPatch(base,patch);
   const expected={...target,coordinates:target.coordinates.filter(p=>!deleted.has(p))};
   if(target.coordinates.length-expected.coordinates.length!==removed.size)throw Error('Dated land contains a changed removed component');
   for(const row of patch.replacements){
    if(baseParts.some(i=>i>=row.start&&i<row.start+row.deleteCount))throw Error('Removed land intersects dated replacement');
    row.start=reindex(row.start);for(const polygon of row.polygons)segments(polygon.rings);
   }
   for(const group of patch.ringReplacements){group.polygon=retained(group.polygon);for(const row of group.replacements)segments(row.rings);}
   Object.assign(patch,{basePolygonCount:reduced.coordinates.length,resultPolygonCount:expected.coordinates.length,
    baseContentSha256:digest(reduced),resultContentSha256:digest(expected)});
   if(digest(applyPhysicalLandPatch(reduced,patch))!==patch.resultContentSha256)throw Error('Dated land changed outside selected components');
   result={...pack(spec,expected,false),base:baseSpec,replacement:pack(spec.replacement,patch),contentSha256:patch.resultContentSha256};
  }else if(spec.url===otherUrl){result=pack(spec,filter(unpack(spec),new Set(otherParts)));}
  else throw Error('Unexpected physical land asset '+spec.url);
  cache.set(spec.url,result);return result;
 }
 next.asset=baseSpec;
 for(const row of next.waterObjects.geometries)row.land=convert(row.land);
 for(const row of next.neutralLandPeriods??[])row.asset=convert(row.asset);
 if(next.modernCoast)next.modernCoast.asset=convert(next.modernCoast.asset);
 return {manifest:next,files};
}

// Stable anchors preserve existing order even when inserted regions shift every
// later index. Gaps alone become replacements; duplicate coordinates are exact.
function sequenceChanges(before,after,keyFor=digest,onMatch=()=>{}){
 const positions=new Map();after.forEach((value,i)=>{const key=keyFor(value);if(!positions.has(key))positions.set(key,[]);positions.get(key).push(i);});
 const anchors=[[-1,-1]];let last=-1;
 before.forEach((value,i)=>{const candidates=positions.get(keyFor(value));if(!candidates)return;
  let lo=0,hi=candidates.length;while(lo<hi){const mid=(lo+hi)>>1;if(candidates[mid]<=last)lo=mid+1;else hi=mid;}
  if(lo<candidates.length){last=candidates[lo];anchors.push([i,last]);onMatch(i,last);}
 });
 anchors.push([before.length,after.length]);const changes=[];
 for(let i=1;i<anchors.length;i++){
  const [a,b]=anchors[i-1],[x,y]=anchors[i];
  if(x>a+1||y>b+1)changes.push({start:a+1,deleteCount:x-a-1,values:after.slice(b+1,y),beforeSha256:digest(before.slice(a+1,x))});
 }
 return changes;
}

/** Factor an existing approved result without normalization or GIS computation. */
function createPhysicalLandPatch(base,target,{validFrom,validTo}){
 if(base?.type!=='MultiPolygon'||target?.type!=='MultiPolygon'||!Array.isArray(base.coordinates)||!Array.isArray(target.coordinates)
   ||typeof validFrom!=='string'||(validTo!==null&&(typeof validTo!=='string'||validFrom>validTo)))throw Error('Approved land inputs and an unambiguous validity window are required');
 const points=new Map();
 base.coordinates.forEach((polygon,p)=>polygon.forEach((ring,r)=>ring.forEach((point,i)=>{
  const key=JSON.stringify(point);if(!points.has(key))points.set(key,[]);points.get(key).push([p,r,i]);
 })));
 function encodeRing(ring){
  const segments=[];let i=0,literals=[];
  const flush=()=>{if(literals.length){segments.push({points:literals});literals=[];}};
  while(i<ring.length){
   let best=null;
   for(const [polygon,r,start]of points.get(JSON.stringify(ring[i]))||[])for(const step of [1,-1]){
    const original=base.coordinates[polygon][r];let count=1;
    while(i+count<ring.length&&start+count*step>=0&&start+count*step<original.length
     &&JSON.stringify(original[start+count*step])===JSON.stringify(ring[i+count]))count++;
    if(count>=3&&(!best||count>best.count))best={polygon,ring:r,start,count,step};
   }
   if(best){flush();segments.push({base:best});i+=best.count;}else{literals.push(ring[i]);i++;}
  }
  flush();return segments;
 }
 const patch={schema:physicalLandPatchSchema,validFrom,validTo,baseContentSha256:digest(base),resultContentSha256:digest(target),
  basePolygonCount:base.coordinates.length,resultPolygonCount:target.coordinates.length,replacements:[],ringReplacements:[]};
 const changes=sequenceChanges(base.coordinates,target.coordinates,polygon=>digest(polygon[0]),(i,j)=>{
  const rings=sequenceChanges(base.coordinates[i],target.coordinates[j]);
  if(rings.length)patch.ringReplacements.push({polygon:i,replacements:rings.map(({values,...row})=>({...row,rings:values.map(encodeRing)}))});
 });
 for(const {values,...change}of changes)patch.replacements.push({...change,polygons:values.map(polygon=>({rings:polygon.map(encodeRing)}))});
 if(JSON.stringify(applyPhysicalLandPatch(base,patch))!==JSON.stringify(target))throw Error('Regional storage changed the approved ordered land result');
 return patch;
}

export async function indexPhysicalCoordinates(manifest,read){
 const next=structuredClone(manifest),files=new Map(),removed=new Map(),converted=new Map();
 const hash=b=>createHash('sha256').update(b).digest('hex');
 const unpack=spec=>{
  const b=files.get(spec.url)??read(spec.url);
  if(hash(b)!==spec.sha256||b.length!==spec.compressedBytes)throw Error('Invalid physical asset '+spec.url);
  const data=gunzipSync(b,{maxOutputLength:spec.decodedBytes});
  if(data.length!==spec.decodedBytes)throw Error('Invalid physical payload');
  return decodePhysicalResource(spec,data);
 };
 function convert(spec){
  if(spec.storageLayout===regionalLandLayout)return {...spec,base:convert(spec.base)};
  if(converted.has(spec.url))return converted.get(spec.url);
  if(spec.url.endsWith('.bin.gz'))return spec;
  if(!spec.url.endsWith('.json.gz'))throw Error('Unknown physical geometry format');
  const shape=unpack(spec),raw=encodePolygonBlock(shape),bytes=gzipSync(raw,{level:9});bytes[9]=3;
  const url=spec.url.replace(/\.json\.gz$/,'.bin.gz');
  const updated={...spec,url,sha256:hash(bytes),compressedBytes:bytes.length,decodedBytes:raw.length};
  files.set(url,bytes);
  if(digest(unpack(updated))!==digest(shape))throw Error('Changed physical geometry '+spec.url);
  removed.set(spec.url,spec.sha256);converted.set(spec.url,updated);
  return updated;
 }
 next.asset=convert(next.asset);
 for(const row of next.waterObjects.geometries){
  row.asset=convert(row.asset);row.land=convert(row.land);
  if(row.land.storageLayout)await loadPhysicalLandGeometry(row.land,{loadGeometry:unpack,loadPatch:unpack});
 }
 if(next.modernCoast)next.modernCoast.asset=convert(next.modernCoast.asset);
 for(const row of next.neutralLandPeriods??[])row.asset=convert(row.asset);
 return {manifest:next,files,removed};
}

/** Publish only the exact storage representation of the pinned physical results. */
function factorPhysicalLandFiles({root=defaultRoot,apply=false,push=false}={}){
 if(push&&!apply)throw Error('Physical publication requires an applied verified conversion');
 const config=libraryConfig(root),checkout=libraryCheckout(root),manifestPath='assets/data/physical-land/v1/manifest.json';
 const archive=JSON.parse(execFileSync('git',[...gitOptions,'show',config.revision+':archive/index.json'],{cwd:checkout,maxBuffer:16*1024*1024}));
 const read=p=>decodeArchiveEntry(checkout,archive.files[p],config.revision),original=read(manifestPath),manifest=JSON.parse(original);
 const targets=new Map();
 for(const row of manifest.waterObjects.geometries){if(row.land.sha256===manifest.asset.sha256||row.land.storageLayout===regionalLandLayout)continue;
  const group=targets.get(row.land.sha256)||{spec:row.land,rows:[]};group.rows.push(row);targets.set(row.land.sha256,group);
 }
 if(!targets.size)return {unchanged:true,revision:config.revision};
 const readGeometry=spec=>{const bytes=read(spec.url);if(bytes.length!==spec.compressedBytes||createHash('sha256').update(bytes).digest('hex')!==spec.sha256)throw Error('Pinned land transfer differs: '+spec.url);
  const decoded=spec.encoding==='gzip'?gunzipSync(bytes):bytes;if(decoded.length!==spec.decodedBytes)throw Error('Pinned land decoded size differs');return decodePhysicalResource(spec,decoded);};
 const base=readGeometry(manifest.asset),files=new Map(),changes=[];
 for(const {spec,rows}of targets.values()){
  const refs=new Set(rows.map(row=>JSON.stringify(row.geometryRef))),bindings=manifest.waterObjects.timelineRecords.geometryBindings.filter(row=>refs.has(JSON.stringify(row.geometryRef)));
  const windows=[...new Set(bindings.map(row=>JSON.stringify([row.validFrom,row.validTo])))];
  if(windows.length!==1)throw Error('Regional land requires an unambiguous shared validity window');
  const [validFrom,validTo]=JSON.parse(windows[0]),patch=createPhysicalLandPatch(base,readGeometry(spec),{validFrom,validTo}),decoded=Buffer.from(JSON.stringify(patch)+'\n'),bytes=gzipSync(decoded,{level:9});bytes[9]=10;
  const sha256=createHash('sha256').update(bytes).digest('hex'),url='assets/data/physical-land/v1/replacements/sha256-'+sha256+'.json.gz';
  files.set(url,bytes);
  const next={...spec,storageLayout:regionalLandLayout,base:manifest.asset,replacement:{url,encoding:'gzip',sha256,compressedBytes:bytes.length,decodedBytes:decoded.length},contentSha256:patch.resultContentSha256};
  for(const row of rows)row.land=next;
  changes.push({originalSha256:spec.sha256,baseContentSha256:patch.baseContentSha256,resultContentSha256:patch.resultContentSha256,
   beforeCompressedBytes:spec.compressedBytes,afterCompressedBytes:bytes.length,replacements:patch.replacements.length,ringReplacements:patch.ringReplacements.length,validFrom,validTo,exactOrderedGeometry:true});
 }
 manifest.schema='pando-physical-land-v3';files.set(manifestPath,Buffer.from(JSON.stringify(manifest,null,2)+'\n'));
 for(const [p,bytes]of files)if(existsSync(resolve(root,p))){const current=readFileSync(resolve(root,p));if(!current.equals(bytes)&&(p!==manifestPath||!current.equals(original)))throw Error('Preserve unrelated physical output edit: '+p);}
 if(apply)withLibraryOutputs({root,paths:[...files.keys()].map(p=>resolve(root,p))},()=>{
  for(const [p,bytes]of files){const target=resolve(root,p);if(existsSync(target)&&readFileSync(target).equals(bytes))continue;
   mkdirSync(dirname(target),{recursive:true});const temporary=target+'.'+process.pid+'.pending';let created=false;
   try{writeFileSync(temporary,bytes,{flag:'wx'});created=true;renameSync(temporary,target);}finally{if(created&&existsSync(temporary))unlinkSync(temporary);}
  }
 });
 if(!push)return {revision:config.revision,applied:apply,changes};
 const revision=storeLibraryData({root,push:true,prefixes:[...files.keys()]}),stored=JSON.parse(execFileSync('git',[...gitOptions,'show',revision+':archive/index.json'],{cwd:checkout,maxBuffer:16*1024*1024}));
 for(const [p,bytes]of files)if(!decodeArchiveEntry(checkout,stored.files[p],revision).equals(bytes))throw Error('Stored physical bytes differ: '+p);
 return {revision,applied:true,changes,verifiedStoredFiles:files.size};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(factorPhysicalLandFiles({apply:process.argv.includes('--apply'),push:process.argv.includes('--push')})));
