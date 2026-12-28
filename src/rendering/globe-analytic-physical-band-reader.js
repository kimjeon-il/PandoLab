import {decodeAnalyticRows} from '../geometry/analytic-transfer.js';
import {sha256String} from './globe-analytic-sha256.js';
import {rat,cmp} from './globe-analytic-rational.js';
const MIN='0001-01-01',MAX='9999-12-31',FORMAT='pando-analytic-physical-band-v1';
const PHYS={land:'land',water:'datedWater',lake:'builtinLake'};
const hash=v=>sha256String(JSON.stringify(v));
const fail=m=>{throw Error('Physical band reader: '+m)};
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&d>=MIN&&d<=MAX&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const next=d=>{const a=new Date(d+'T00:00:00Z');a.setUTCDate(a.getUTCDate()+1);return a.toISOString().slice(0,10)};
const decode=new TextDecoder('utf-8',{fatal:true});
const compare=(a,b)=>typeof a==='number'&&typeof b==='number'?Math.sign(a-b):cmp(rat(a),rat(b));
const intersects=(points,min,max)=>{for(let i=1;i<points.length;i++){const a=points[i-1][1],b=points[i][1];if(!(compare(a,min)<0&&compare(b,min)<0||compare(a,max)>0&&compare(b,max)>0))return true;}return false;};
const bytesSha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');

// readVerifiedChunk(spec) authenticates compressedBytes/sha256 and bounds decoded size.
export function createPhysicalBandReader(manifest,expectedManifestSha256,readVerifiedChunk,{maxRowCacheBytes=6*1024*1024}={}){
 return openReader(manifest,expectedManifestSha256,readVerifiedChunk,maxRowCacheBytes,hash);
}

// Rendering only consumes palettes on the main thread. Freeze before
// dispatching immutable digest work so no mutation can race admission.
export async function createPhysicalPaletteReader(manifest,expectedManifestSha256){
 function freezeTree(value){
  if(value&&typeof value==='object'){
   for(const child of Object.values(value))freezeTree(child);
   Object.freeze(value);
  }
 }
 freezeTree(manifest);
 const encoder=new TextEncoder(),digests=new Map();
 const inputs=[manifest,...Object.values(manifest.geometry),...Object.values(manifest.palette)];
 await Promise.all(inputs.map(async value=>{
  digests.set(value,await bytesSha(encoder.encode(JSON.stringify(value))));
 }));
 const reader=openReader(manifest,expectedManifestSha256,()=>{throw Error('Main thread physical geometry forbidden');},0,v=>digests.get(v));
 return Object.freeze({frame:reader.frame});
}
function openReader(manifest,expectedManifestSha256,readVerifiedChunk,maxRowCacheBytes,digest){
 if(digest(manifest)!==expectedManifestSha256||manifest.schemaVersion!==1||manifest.format!==FORMAT||typeof readVerifiedChunk!=='function'||!Number.isSafeInteger(maxRowCacheBytes)||maxRowCacheBytes<0)fail('untrusted manifest');
 const frames=manifest.frames;
 if(!Array.isArray(frames)||!frames.length||frames[0].from!==manifest.from||frames.at(-1).to!==manifest.to||frames.some((f,i)=>!validDay(f.from)||!validDay(f.to)||f.from>f.to||i&&next(frames[i-1].to)!==f.from))fail('invalid frame calendar');
 const geometry=new Map(),palette=new Map();
 for(const [id,g] of Object.entries(manifest.geometry)){
  if(!hex(id)||digest(g)!==id||!Object.hasOwn(PHYS,g.role)||g.closedPlanarVerified!==true||g.bands.length!==36)fail('invalid geometry spec');
  for(const [i,b] of g.bands.entries())if(JSON.stringify(b.bounds)!==JSON.stringify([-90+5*i,-85+5*i])||!Array.isArray(b.chunks)||b.chunks.some(s=>!hex(s.sha256)||!hex(s.contentSha256)||![s.decodedBytes,s.compressedBytes,s.rowCount].every(x=>Number.isSafeInteger(x)&&x>0)))fail('invalid band spec');
  const ids=new Map(g.identities);if(ids.size!==g.identities.length||[...ids].some(([id,key])=>!Number.isSafeInteger(id)||id<=0||typeof key!=='string'||JSON.parse(key)[0]!==g.role))fail('invalid physical identity');geometry.set(id,{...g,ids});
 }
 for(const [id,p]of Object.entries(manifest.palette)){if(!hex(id)||digest(p)!==id)fail('invalid palette spec');palette.set(id,p);}
 // Many dates share the same lake geometry and palette. Verify each
 // identity pairing once, keeping frame-specific exclusions independent.
 const verified=new Map();
 for(const f of frames){
  for(const role of Object.keys(PHYS)){
   const g=geometry.get(f.geometry[role]),p=palette.get(f.palette[role]);
   if(!g||g.role!==role||!p)fail('stale frame identity');
   if(!verified.has(g))verified.set(g,new Set());
   if(verified.get(g).has(p))continue;
   if(Object.keys(p).length!==g.ids.size||[...g.ids].some(([id,key])=>!p[id]||JSON.stringify([p[id].role,p[id].id])!==key))fail('stale frame identity');
   verified.get(g).add(p);
  }
  const lakes=geometry.get(f.geometry.lake).ids;if(!Array.isArray(f.hiddenLakeFaces)||new Set(f.hiddenLakeFaces).size!==f.hiddenLakeFaces.length||f.hiddenLakeFaces.some(id=>!lakes.has(id)))fail('invalid hidden lake faces');
 }
 if(new Set(frames.map(f=>f.geometry.lake)).size!==1)fail('builtin lake geometry changed');
 function at(day){if(!validDay(day)||day<manifest.from||day>manifest.to)fail('day outside archive');let lo=0,hi=frames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].to<day)lo=mid+1;else hi=mid;}return frames[lo];}
 const visibilityCache=new WeakMap(),paintCache=new Map();
 function frame(day,{zoom=Infinity,lakesVisible=true}={}){
  if(typeof zoom!=='number'||Number.isNaN(zoom)||zoom<0||typeof lakesVisible!=='boolean')fail('invalid visibility');
  const f=at(day),lake=palette.get(f.palette.lake);let visibility=visibilityCache.get(f);
  if(!visibility){
   const hidden=new Set(f.hiddenLakeFaces),allThresholds=Object.values(lake).map(q=>q.minZoom),validThresholds=allThresholds.every(Number.isFinite);
   // A hidden lake above the current threshold cannot affect paint. Use
   // the admitted palette's full threshold set, independent of the dated
   // hidden subset. Cache the exact relevant hidden IDs once per bucket.
   const thresholds=[...new Set(validThresholds?allThresholds:Object.entries(lake).filter(([id])=>!hidden.has(+id)).map(([,q])=>q.minZoom))].sort((a,b)=>a-b);
   visibility={hidden,thresholds,validThresholds,hiddenKeys:new Map(),paletteKey:JSON.stringify([f.palette.land,f.palette.water,f.palette.lake])};visibilityCache.set(f,visibility);
  }
  const {hidden,thresholds}=visibility;let lo=0,hi=thresholds.length;while(lo<hi){const mid=(lo+hi)>>>1;if(thresholds[mid]<=zoom)lo=mid+1;else hi=mid;}
  let key;
  if(visibility.validThresholds){
   const bucket=lakesVisible?lo:0;
   let hiddenKey=visibility.hiddenKeys.get(bucket);if(hiddenKey===undefined){hiddenKey=bucket?[...hidden].filter(id=>lake[id].minZoom<=thresholds[bucket-1]).sort((a,b)=>a-b).join(','):'';visibility.hiddenKeys.set(bucket,hiddenKey);if(visibility.hiddenKeys.size>8)visibility.hiddenKeys.delete(visibility.hiddenKeys.keys().next().value);}
   key=visibility.paletteKey+':'+bucket+':'+hiddenKey;
  }else key=JSON.stringify([f.from,lakesVisible?lo:-1]);
  let paint=paintCache.get(key);
  if(!paint){paint=Object.freeze({land:palette.get(f.palette.land),water:palette.get(f.palette.water),lake:Object.freeze(Object.fromEntries(Object.entries(lake).map(([id,q])=>[id,Object.freeze({...q,active:lakesVisible&&!hidden.has(+id)&&q.minZoom<=zoom})]))) });}
  paintCache.delete(key);paintCache.set(key,paint);while(paintCache.size>8)paintCache.delete(paintCache.keys().next().value);
  return {day,geometry:{...f.geometry},palette:paint};
 }
 // Adjacent 4-degree display requests share 5-degree archive rows. Cache
 // only verified immutable decoded rows under their exact manifest receipt.
 const chunkRows=new Map();let rowBytes=0;
 async function verifiedRows(spec,signal){
   const key=JSON.stringify([spec.sha256,spec.contentSha256,spec.decodedBytes,spec.compressedBytes,spec.rowCount]),old=chunkRows.get(key);
   if(old){chunkRows.delete(key);chunkRows.set(key,old);return old.rows;}
   const bytes=await readVerifiedChunk(spec,{signal});if(bytes.byteLength!==spec.decodedBytes||await bytesSha(bytes)!==spec.contentSha256)fail('raw chunk integrity');
   const rows=spec.codec?decodeAnalyticRows(bytes,spec):JSON.parse(decode.decode(bytes));if(!Array.isArray(rows)||rows.length!==spec.rowCount)fail('row count mismatch');
   for(const row of rows){
     const [id,left,right,sourceSha256,points]=row;if(!Number.isSafeInteger(id)||id<=0||!Array.isArray(points)||points.length<2||!hex(sourceSha256)||hash(points)!==sourceSha256||[left,right].filter(Boolean).length!==1)fail('invalid exact raw run');
     for(const p of points)Object.freeze(p);Object.freeze(points);Object.freeze(row);
   }
   Object.freeze(rows);signal?.throwIfAborted();while(chunkRows.size&&rowBytes+spec.decodedBytes>maxRowCacheBytes){const [k,v]=chunkRows.entries().next().value;chunkRows.delete(k);rowBytes-=v.bytes;}
   if(spec.decodedBytes<=maxRowCacheBytes){chunkRows.set(key,{rows,bytes:spec.decodedBytes});rowBytes+=spec.decodedBytes;}
   return rows;
 }
 async function readScope(day,role,min,max,{signal}={}){
  if(!Object.hasOwn(PHYS,role)||!Number.isFinite(min)||!Number.isFinite(max)||min>=max||min< -90||max>90)fail('bad scope');
  const f=at(day),g=geometry.get(f.geometry[role]),seen=new Map(),specs=new Map(),faces=new Set();
  for(const b of g.bands)if(b.bounds[1]>min&&b.bounds[0]<max)for(const spec of b.chunks)specs.set(spec.sha256,spec);
  for(const spec of specs.values()){
   signal?.throwIfAborted();
   const rows=await verifiedRows(spec,signal);
   for(const row of rows){
    const [id,left,right,sourceSha256,points]=row;if(!g.ids.has(left||right))fail('invalid exact raw run');
    if(seen.has(id)){if(JSON.stringify(seen.get(id))!==JSON.stringify(row))fail('conflicting shared run');continue;}
    if(!intersects(points,min,max))continue;
    seen.set(id,row);faces.add(left||right);
   }
  }
  const rows=[...seen.values()].sort((a,b)=>a[0]-b[0]),faceIds=[...faces].sort((a,b)=>a-b);
  return {segments:rows.map(([arcId,left,right,sourceSha256,points])=>({arcId,left,right,sourceSha256,points,offset:0,from:null,to:null})),arcEditions:rows.map(([id,,,sourceSha256])=>[id,{base:sourceSha256,variants:[]}]),ownerHistories:faceIds.map(id=>[id,[{from:MIN,to:MAX,ids:[g.ids.get(id)]}]]),physicalUnion:{role:PHYS[role],faceIds},latitudeEnvelope:[-90,90],bandBounds:[min,max],closedPlanarVerified:true,localKey:hash([FORMAT,role,min,max,rows.map(([id,left,right,h])=>[id,left,right,h]),faceIds.map(id=>[id,g.ids.get(id)])])};
 }
 return Object.freeze({frame,readScope});
}
