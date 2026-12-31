import {checkedTransferRange} from '../../src/geometry/analytic-transfer.js';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {rat,cmp} from '../../src/rendering/globe-analytic-rational.js';
import {parseTemporal,temporalFollowingDay} from '../../src/document/temporal.js';
const FORMAT='pando-analytic-physical-band-v1', MIN='0001-01-01', MAX='9999-12-31';
const ROLES=['land','water','lake'],PHYS={land:'land',water:'datedWater',lake:'builtinLake'};
const sha=b=>createHash('sha256').update(b).digest('hex');
const hash=v=>sha(JSON.stringify(v));
const fail=m=>{throw Error('Physical band archive: '+m)};
const keyDay=k=>k.map((x,i)=>String(x).padStart(i?2:4,'0')).join('-');
const DAY=d=>{const p=parseTemporal(d,{nullable:false});if(p.precision!=='date'||p.canonical!==d||d<MIN||d>MAX)fail('bad day');return d};
const prev=d=>{const a=new Date(d+'T00:00:00Z');a.setUTCDate(a.getUTCDate()-1);return a.toISOString().slice(0,10)};
const next=d=>d===MAX?null:keyDay(temporalFollowingDay(parseTemporal(d,{nullable:false}).endKey));
export function physicalCalendar(physical,from,to){
 DAY(from);DAY(to);if(from>to)fail('reversed calendar');
 const cat=physical.waterObjects,tr=cat.timelineRecords,days=new Set([from]);
 const add=d=>{if(d&&d>=from&&d<=to)days.add(d)};
 for(const r of [...(physical.neutralLandPeriods??[]),...(physical.modernCoast?[physical.modernCoast]:[]),...(tr.lifetimes??[]),...(tr.geometryBindings??[]),...(tr.propertyBindings??[]),...(tr.parentRelations??[]),...(cat.builtinLakeStarts??[])]){
  if(r.validFrom)add(keyDay(parseTemporal(r.validFrom,{nullable:false}).startKey));
  if(r.validTo){const k=parseTemporal(r.validTo,{nullable:false}).endKey;if(keyDay(k)!==MAX)add(keyDay(temporalFollowingDay(k)));}
 }
 const sorted=[...days].sort();return sorted.map((d,i)=>({from:d,to:i+1<sorted.length?prev(sorted[i+1]):to}));
}
import {crossingIndex} from './face-crossings.mjs';
export async function prepareAnalyticPhysicalBandArchive({source,physical,from,to,put,chunkBytes=2*1024*1024,intervals,reuse,restore}){
 if(typeof source?.frame!=='function'||typeof put!=='function'||!Number.isSafeInteger(chunkBytes)||chunkBytes<1024)fail('invalid builder options');
 const calendar=intervals??physicalCalendar(physical,from,to);
 if(!calendar.length||calendar[0].from!==from||calendar.at(-1).to!==to||calendar.some((r,i)=>DAY(r.from)>DAY(r.to)||i&&next(calendar[i-1].to)!==r.from))fail('noncontiguous calendar');
 const written=new Set(),memo=new WeakMap(),geometry={},palette={},frames=[];
 const layers=new Map(),layerKeys=[];
 let rawBytes=0,gzipBytes=0,layerBuilds=0;
 function emit(rows){
  const raw=Buffer.from(JSON.stringify(rows)),bytes=gzipSync(raw,{level:6,mtime:0}),digest=sha(bytes);
  const spec={sha256:digest,contentSha256:sha(raw),compressedBytes:bytes.length,decodedBytes:raw.length,rowCount:rows.length};
  if(!written.has(digest)){put(digest,bytes,spec);written.add(digest);rawBytes+=raw.length;gzipBytes+=bytes.length;}
  return spec;
 }
 function layerSpec(layer,role){
  if(memo.has(layer))return memo.get(layer);
  if(layer.closedPlanarVerified!==true||layer.physicalUnion?.role!==PHYS[role])fail('uncertified physical source');
  const byBand=Array.from({length:36},(_,i)=>({bounds:[-90+5*i,-85+5*i],rows:[]}));const seen=new Set();
  for(const a of layer.arcs){
   if(seen.has(a.id)||!Number.isSafeInteger(a.id)||a.id<=0||hash(a.points)!==a.sourceSha256||a.points.length<2)fail('invalid raw run');seen.add(a.id);
   const sides=[a.left,a.right].filter(Boolean);if(sides.length!==1||!layer.ownerHistories[sides[0]])fail('invalid source run owner');
   const row=[a.id,a.left,a.right,a.sourceSha256,a.points,crossingIndex(a.points)],lo=rat(a.latitude[0]),hi=rat(a.latitude[1]);
   for(const band of byBand)if(cmp(lo,rat(band.bounds[1]))<=0&&cmp(hi,rat(band.bounds[0]))>=0)band.rows.push(row);
  }
  const bands=byBand.map(({bounds,rows})=>{
   rows.sort((a,b)=>a[0]-b[0]);const chunks=[];let pending=[],size=2;
   for(const row of rows){const n=Buffer.byteLength(JSON.stringify(row))+1;if(n>chunkBytes)fail('raw run exceeds chunk budget');if(pending.length&&size+n>chunkBytes){chunks.push(emit(pending));pending=[];size=2;}pending.push(row);size+=n;}
   if(pending.length)chunks.push(emit(pending));return {bounds,chunks};
  });
  const identities=Object.entries(layer.ownerHistories).map(([face,rows])=>{if(rows.length!==1||rows[0].ids.length!==1)fail('unexpected physical owner chain');return [+face,rows[0].ids[0]]}).sort((a,b)=>a[0]-b[0]);
  const spec={role,closedPlanarVerified:true,bands,identities},id=hash(spec);geometry[id]??=spec;memo.set(layer,id);layerBuilds++;return id;
 }
 for(const r of calendar){
  const selection=reuse&&restore&&source.select?await source.select(r.from):null;
  const current=selection?null:await source.frame(r.from,{zoom:Infinity,lakesVisible:true});
  const g={},p={};
  let hiddenLakeFaces;
  for(const role of ROLES){
   const key=selection&&hash([role,selection.keys[role],chunkBytes]);
   let item=key&&layers.get(key);
   if(!item){
    item=key&&reuse.get('analytic-physical-layer',key);
    if(item){
     if(item.geometry.role!==role||hash(item.geometry)!==item.id||hash(item.colors)!==item.palette)fail('invalid retained layer');
     if(!item.geometry.bands.every(b=>b.chunks.every(spec=>written.has(spec.sha256)||restore(spec))))item=null;
    }
    if(!item){
     const f=current??await selection[role]();
     const id=layerSpec(f.layers[role],role);
     const colors=role==='lake'?Object.fromEntries(Object.entries(f.palette.lake).map(([id,{active,...row}])=>[id,row])):f.palette[role];
     item={geometry:geometry[id],id,colors,palette:hash(colors)};
     if(key)reuse.put('analytic-physical-layer',key,item);
    }
    if(key){layers.set(key,item);layerKeys.push(key);}
    geometry[item.id]??=item.geometry;
    palette[item.palette]??=item.colors;
   }
   g[role]=item.id;p[role]=item.palette;
   if(role==='lake')hiddenLakeFaces=Object.entries(item.colors)
    .filter(([face,row])=>selection?!selection.activeLake(row.id):current.palette.lake[face].active!==true)
    .map(([id])=>+id).sort((a,b)=>a-b);
  }
  if(frames.length&&JSON.stringify(frames.at(-1).hiddenLakeFaces)===JSON.stringify(hiddenLakeFaces)&&JSON.stringify(frames.at(-1).geometry)===JSON.stringify(g)&&JSON.stringify(frames.at(-1).palette)===JSON.stringify(p))frames.at(-1).to=r.to;
  else frames.push({...r,geometry:g,palette:p,hiddenLakeFaces});
 }
 if(new Set(frames.map(f=>f.geometry.lake)).size!==1)fail('builtin lake geometry changed');
 const manifest={schemaVersion:1,format:FORMAT,from,to,geometry,palette,frames};
 return {manifest,layerKeys,manifestSha256:hash(manifest),stats:{layerBuilds,uniqueChunks:written.size,rawBytes,gzipBytes,frames:frames.length}};
}

export function readPhysicalMember(read,base,spec){
 if(!spec.pack)return read(base+spec.sha256+'.gz');
 const {sha256,bytes,offset}=checkedTransferRange(spec);
 const body=read(base+sha256+'.bin');
 if(body.length!==bytes||sha(body)!==sha256)fail('invalid physical transfer');
 return body.subarray(offset,offset+spec.compressedBytes);
}
