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
// readVerifiedChunk(spec) authenticates compressedBytes/sha256 and bounds decoded size.
export function createPhysicalBandReader(manifest,expectedManifestSha256,readVerifiedChunk){
 if(hash(manifest)!==expectedManifestSha256||manifest.schemaVersion!==1||manifest.format!==FORMAT||typeof readVerifiedChunk!=='function')fail('untrusted manifest');
 const frames=manifest.frames;
 if(!Array.isArray(frames)||!frames.length||frames[0].from!==manifest.from||frames.at(-1).to!==manifest.to||frames.some((f,i)=>!validDay(f.from)||!validDay(f.to)||f.from>f.to||i&&next(frames[i-1].to)!==f.from))fail('invalid frame calendar');
 const geometry=new Map(),palette=new Map();
 for(const [id,g] of Object.entries(manifest.geometry)){
  if(!hex(id)||hash(g)!==id||!Object.hasOwn(PHYS,g.role)||g.closedPlanarVerified!==true||g.bands.length!==36)fail('invalid geometry spec');
  for(const [i,b] of g.bands.entries())if(JSON.stringify(b.bounds)!==JSON.stringify([-90+5*i,-85+5*i])||!Array.isArray(b.chunks)||b.chunks.some(s=>!hex(s.sha256)||!hex(s.contentSha256)||![s.decodedBytes,s.compressedBytes,s.rowCount].every(x=>Number.isSafeInteger(x)&&x>0)))fail('invalid band spec');
  const ids=new Map(g.identities);if(ids.size!==g.identities.length||[...ids].some(([id,key])=>!Number.isSafeInteger(id)||id<=0||typeof key!=='string'||JSON.parse(key)[0]!==g.role))fail('invalid physical identity');geometry.set(id,{...g,ids});
 }
 for(const [id,p]of Object.entries(manifest.palette)){if(!hex(id)||hash(p)!==id)fail('invalid palette spec');palette.set(id,p);}
 for(const f of frames){
  for(const role of Object.keys(PHYS)){
   const g=geometry.get(f.geometry[role]),p=palette.get(f.palette[role]);if(!g||g.role!==role||!p||Object.keys(p).length!==g.ids.size||[...g.ids].some(([id,key])=>!p[id]||JSON.stringify([p[id].role,p[id].id])!==key))fail('stale frame identity');
  }
  const lakes=geometry.get(f.geometry.lake).ids;if(!Array.isArray(f.hiddenLakeFaces)||new Set(f.hiddenLakeFaces).size!==f.hiddenLakeFaces.length||f.hiddenLakeFaces.some(id=>!lakes.has(id)))fail('invalid hidden lake faces');
 }
 if(new Set(frames.map(f=>f.geometry.lake)).size!==1)fail('builtin lake geometry changed');
 function at(day){if(!validDay(day)||day<manifest.from||day>manifest.to)fail('day outside archive');let lo=0,hi=frames.length;while(lo<hi){const mid=(lo+hi)>>>1;if(frames[mid].to<day)lo=mid+1;else hi=mid;}return frames[lo];}
 function frame(day,{zoom=Infinity,lakesVisible=true}={}){
  if(typeof zoom!=='number'||Number.isNaN(zoom)||zoom<0||typeof lakesVisible!=='boolean')fail('invalid visibility');
  const f=at(day),hidden=new Set(f.hiddenLakeFaces),lake=palette.get(f.palette.lake);
  return {day,geometry:{...f.geometry},palette:{land:palette.get(f.palette.land),water:palette.get(f.palette.water),lake:Object.fromEntries(Object.entries(lake).map(([id,q])=>[id,{...q,active:lakesVisible&&!hidden.has(+id)&&q.minZoom<=zoom}]))}};
 }
 async function readScope(day,role,min,max,{signal}={}){
  if(!Object.hasOwn(PHYS,role)||!Number.isFinite(min)||!Number.isFinite(max)||min>=max||min< -90||max>90)fail('bad scope');
  const f=at(day),g=geometry.get(f.geometry[role]),seen=new Map(),specs=new Map(),faces=new Set();
  for(const b of g.bands)if(b.bounds[1]>min&&b.bounds[0]<max)for(const spec of b.chunks)specs.set(spec.sha256,spec);
  for(const spec of specs.values()){
   signal?.throwIfAborted();
   const bytes=await readVerifiedChunk(spec,{signal}),text=decode.decode(bytes);if(bytes.byteLength!==spec.decodedBytes||sha256String(text)!==spec.contentSha256)fail('raw chunk integrity');
   const rows=JSON.parse(text);if(!Array.isArray(rows)||rows.length!==spec.rowCount)fail('row count mismatch');
   for(const row of rows){
    const [id,left,right,sourceSha256,points]=row;if(!Number.isSafeInteger(id)||id<=0||!Array.isArray(points)||points.length<2||!hex(sourceSha256)||hash(points)!==sourceSha256||[left,right].filter(Boolean).length!==1||!g.ids.has(left||right))fail('invalid exact raw run');
    if(seen.has(id)){if(JSON.stringify(seen.get(id))!==JSON.stringify(row))fail('conflicting shared run');continue;}
    if(!points.slice(1).some((p,i)=>{const a=cmp(rat(points[i][1]),rat(min)),b=cmp(rat(p[1]),rat(min)),c=cmp(rat(points[i][1]),rat(max)),d=cmp(rat(p[1]),rat(max));return !(a<0&&b<0||c>0&&d>0)}))continue;
    seen.set(id,row);faces.add(left||right);
   }
  }
  const rows=[...seen.values()].sort((a,b)=>a[0]-b[0]),faceIds=[...faces].sort((a,b)=>a-b);
  return {segments:rows.map(([arcId,left,right,sourceSha256,points])=>({arcId,left,right,sourceSha256,points,offset:0,from:null,to:null})),arcEditions:rows.map(([id,,,sourceSha256])=>[id,{base:sourceSha256,variants:[]}]),ownerHistories:faceIds.map(id=>[id,[{from:MIN,to:MAX,ids:[g.ids.get(id)]}]]),physicalUnion:{role:PHYS[role],faceIds},latitudeEnvelope:[-90,90],bandBounds:[min,max],closedPlanarVerified:true,localKey:hash([FORMAT,role,min,max,rows.map(([id,left,right,h])=>[id,left,right,h]),faceIds.map(id=>[id,g.ids.get(id)])])};
 }
 return Object.freeze({frame,readScope});
}
