import {readPhysicalMember} from './globe-analytic-physical-band.mjs';
import {displayAtlasDateRange} from '../../src/rendering/analytic-display-atlas.js';
// Build a current-month world-fit display cache from the authenticated source.
// This is a small raster of sampled source face identities, not a mesh or
// an alternate national boundary dataset. Exact geometry remains separate.
import {createHash} from 'node:crypto';import {gunzipSync,gzipSync} from 'node:zlib';
import {createAnalyticBandReader} from '../../src/rendering/globe-analytic-band-reader.js';
import {createPhysicalBandReader} from '../../src/rendering/globe-analytic-physical-band-reader.js';
import {createCanonicalTileCompiler} from '../../src/rendering/globe-analytic-compiler.js';
import {buildAnalyticHierarchy} from '../../src/rendering/globe-analytic-hierarchy-source.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
export async function buildAnalyticDisplayAtlas({archive,physical,readGenerated,rawIndex,day,emit,w=1440,h=720,progress=()=>{}}){
 if(w!==h*2||w%360||h%180||w*h>4*1024*1024)throw Error('Invalid world atlas resolution');
 const manifestBytes=readGenerated(archive.manifest.url),physicalBytes=readGenerated(physical.manifest.url);
 if(sha(manifestBytes)!==archive.manifestSha256||sha(physicalBytes)!==physical.manifestSha256)throw Error('Display atlas source pin mismatch');
 const manifest=JSON.parse(manifestBytes),pmanifest=JSON.parse(physicalBytes),sourceDigest=archive.sourceDigest,range=displayAtlasDateRange(manifest,pmanifest,day);
 const reader=await createAnalyticBandReader(manifest,{sourceDigest,manifestSha256:archive.manifestSha256,getChunk:async (k,s)=>readGenerated(archive.chunkBase+k+(s.packed?'.bin':'.gz'))});
 const pr=createPhysicalBandReader(pmanifest,physical.manifestSha256,async spec=>{const b=readPhysicalMember(readGenerated,physical.chunkBase,spec);if(b.length!==spec.compressedBytes||sha(b)!==spec.sha256)throw Error('Display atlas physical chunk mismatch');return gunzipSync(b,{maxOutputLength:spec.decodedBytes});});
 const palette=pr.frame(day).palette,ti=Buffer.alloc(w*h*2),pi=Buffer.alloc(w*h*2),territory=[{kind:'face',face:0,faces:[]}],pSamples=[{land:false,waters:[]}],tkeys=new Map([[JSON.stringify(territory[0]),0]]),pkeys=new Map([[JSON.stringify(pSamples[0]),0]]),histories=new Map();
 const slot=(s,rows,keys)=>{const key=JSON.stringify(s);let id=keys.get(key);if(id===undefined){id=rows.length;if(id>=65535)throw Error('Display atlas dictionary overflow');keys.set(key,id);rows.push(s);}return id;};
 for(const band of manifest.bands){const [min,max]=band.bounds,scope=await reader(min,max,{projectedDay:day}),c=createCanonicalTileCompiler({...scope,hierarchy:buildAnalyticHierarchy(rawIndex,scope,{projectedDay:day})}),t=c.displaySampler(day),pc={};
  for(const role of ['land','water','lake'])pc[role]=createCanonicalTileCompiler(await pr.readScope(day,role,min,max));const ps=Object.fromEntries(Object.entries(pc).map(([k,v])=>[k,v.displaySampler(day)]));
  for(let y=(min+90)*h/180;y<(max+90)*h/180;y++)for(let x=0;x<w;x++){
   const p=[(x+.5)*360/w-180,(y+.5)*180/h-90],q=t(p);if(q.kind==='hold')throw Error('World atlas territorial hold '+p+' '+q.reason);
   const s={kind:q.kind,face:q.face??0,faces:q.faces};for(const f of s.faces){const ids=scope.ownerHistories.get(f)?.[0]?.ids??[],prior=histories.get(f);if(prior&&JSON.stringify(prior)!==JSON.stringify(ids))throw Error('Atlas inconsistent face ownership');histories.set(f,ids);}
   let land=false;const waters=[];for(const role of ['land','water','lake']){const r=ps[role](p);if(r.kind==='hold')throw Error('World atlas physical hold '+role+' '+p+' '+r.reason);if(role==='land')land=r.faces.length>0;else for(const f of r.faces){const item=palette[role][f];if(!item)throw Error('Missing atlas physical identity');waters.push(item.id);}}
   const i=2*(y*w+x);ti.writeUInt16LE(slot(s,territory,tkeys),i);pi.writeUInt16LE(slot({land,waters:[...new Set(waters)]},pSamples,pkeys),i);
  }
  c.releaseDate();for(const v of Object.values(pc))v.releaseDate();progress('world display atlas band '+min+'..'+max);
 }
 const head=Buffer.from(JSON.stringify({schema:1,day,range,sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256,w,h,territory,physical:pSamples,histories:[...histories].sort((a,b)=>a[0]-b[0])})),size=Buffer.alloc(4);size.writeUInt32LE(head.length);const raw=Buffer.concat([size,head,ti,pi]),bytes=gzipSync(raw,{level:9,mtime:0}),hash=sha(bytes),url='assets/data/analytic-source/display-atlas-'+hash+'.bin.gz';emit(url,bytes);
 return {day,range,sourceDigest,archiveSha256:archive.manifestSha256,physicalSha256:physical.manifestSha256,width:w,height:h,asset:{url,sha256:hash,decodedSha256:sha(raw),encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length}};
}
