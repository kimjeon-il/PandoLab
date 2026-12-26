// Derive independently verifiable render-only line members from selected
// authenticated coarse vector program and physical binding receipts.
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {decodeVectorRoleProgram,mergeVectorRolePrograms} from '../../src/rendering/analytic-vector-world.js';
import {packedStrokeFrameIdentity,buildPackedStrokePlan,packedStrokeMemberReceipt,validatePackedStrokeIndex,PACKED_STROKE_LODS} from '../../src/rendering/analytic-packed-stroke-roles.js';
import {bundleVectorCoarseChunks} from './globe-analytic-vector-transport.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex'),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),roles=['territory','land','water','lake'],base='assets/data/analytic-source/',req=(c,m)=>{if(!c)throw Error('Packed stroke preview: '+m);};
export const packedStrokePins=i=>Object.fromEntries(['sourceDigest','archiveSha256','physicalSha256','coarseDerivationSha256','from','to','windows'].filter(k=>i[k]!==undefined).map(k=>[k,i[k]]));
const maxBytes=32*1024*1024;
export function buildPackedHistoricStrokePreview(index,{physicalReader,physicalFrames,readRole,emit=()=>{},read,remove=()=>{},verifyOnly=false,outerGzip=true,progress=()=>{}}){
 req(index.coarseOnly===true&&index.coarseTolerance===.025&&index.windows?.length===2&&index.roots.length===4050,'coarse-only preview windows');
 // Only actual program and physical-frame changes, never fabricated date
 // samples. Bound the optional pilot; no all-era promotion.
 const dates=new Set(index.windows.map(w=>w.from));
 for(const r of index.roots)for(const role of roles)for(const e of r.roles[role])dates.add(e[0]);
 for(const r of physicalFrames)if(index.windows.some(w=>w.from<=r.from&&r.from<=w.to))dates.add(r.from);
 req(dates.size<=24,'unbounded pilot calendar');
 const assets={},plans=[],cached=new Map(),firstUse=new Map();let compressed=0;
 for(const day of [...dates].sort()){
  const palette=physicalReader.frame(day).palette,frame=packedStrokeFrameIdentity(index,day,palette);req(frame,'calendar identity');if(plans.some(p=>p.key===frame.key))continue;
  // Stage verification has a one-bundle authenticated reader. Group every
  // distinct member needed by this date before opening its transport; a
  // root's territory/land/water/lake lanes may otherwise alternate stable
  // and epoch bundles thousands of times. Program insertion order does not
  // define sample slots: relocation below still visits the original roots
  // and ordered roles. No additional decoded transport is retained.
  const programs=new Map(),needed=[...new Set(frame.ids.flat())],transport=id=>index.assets[id].bundle?.sha256??id;
  needed.sort((a,b)=>transport(a).localeCompare(transport(b))||a.localeCompare(b));
  for(const id of needed){const spec=index.assets[id],raw=readRole(spec);req(raw.length===spec.decodedBytes&&sha(raw)===spec.decodedSha256,'role decoded receipt');programs.set(id,decodeVectorRoleProgram(raw));}
  const entries=index.roots.map(r=>({address:r.address,roles:Object.fromEntries(roles.map((role,k)=>[role,programs.get(frame.ids[r.address.y*90+r.address.x][k])]))}));
  const world=mergeVectorRolePrograms(entries,{physicalNames:palette});entries.length=0;programs.clear();
  const plan=buildPackedStrokePlan(world,frame,(raw,meta)=>{
   const bytes=gzipSync(raw,{level:6,mtime:0}),id=sha(bytes);if(!assets[id]){compressed+=bytes.length;req(compressed<=maxBytes&&bytes.length<=2*1024*1024,'packed stroke publication cap');const a={url:base+'stroke-role-'+id+'.bin.gz',sha256:id,encoding:'gzip',decodedSha256:sha(raw),compressedBytes:bytes.length,decodedBytes:raw.length,...packedStrokeMemberReceipt(meta)};assets[id]=a;firstUse.set(id,day);if(!verifyOnly)emit(a.url,bytes);}return id;
  },{cached});plans.push(plan);progress('packed historic stroke preview '+day);
 }
 const draft={schema:1,mode:'packed-role-strokes-preview-v1',pins:packedStrokePins(index),lods:PACKED_STROKE_LODS,plans,assets};
 if(verifyOnly)return draft;
 // Group by first use and preserve original logical member receipts.
 // A bounded saving outer gzip inflates once in the client. Both compressed
 // and decoded transport extents are capped for the existing stroke scratch;
 // non-saving/oversized members retain the original identity bundle.
 const members=Object.values(assets).map(asset=>({x:0,y:0,asset,coarseAsset:asset})),packaged=bundleVectorCoarseChunks(members,{get:id=>read(assets[id].url)},(url,bytes)=>emit(url.replace(base+'vector-bundle-',base+'stroke-bundle-'),bytes),{groupTag:r=>firstUse.get(r.asset.sha256),decodedBundle:()=>outerGzip,maxDecodedBundleBytes:outerGzip?2*1024*1024:null}),out={};
 for(const r of packaged){const a=r.coarseAsset;req(a.bundle,'standalone packed stroke asset');out[a.sha256]={...a,bundle:{...a.bundle,url:a.bundle.url.replace(base+'vector-bundle-',base+'stroke-bundle-')}};remove(a.url);}
 return validatePackedStrokeIndex({...draft,assets:out},draft.pins);
}
// Independent stage verifier: rederive selected coarse roles, semantic
// bindings, all root/seam dependencies and exact packed content. Validate
// every published transport byte as well, no private stroke payload spool.
export function verifyPackedHistoricStrokePreview(strokes,index,options){
 validatePackedStrokeIndex(strokes,packedStrokePins(index));
 const derived=buildPackedHistoricStrokePreview(index,{...options,verifyOnly:true});
 const unbundle=i=>Object.fromEntries(Object.entries(i.assets).sort(([a],[b])=>a.localeCompare(b)).map(([id,{bundle,bundleOffset,...rest}])=>[id,rest]));
 req(same(strokes.plans,derived.plans)&&same(unbundle(strokes),unbundle(derived)),'deterministic derivation mismatch');
 const groups=new Map();for(const a of Object.values(strokes.assets)){let g=groups.get(a.bundle.sha256);if(!g)groups.set(a.bundle.sha256,g={spec:a.bundle,members:[]});g.members.push(a);}
 for(const {spec,members}of groups.values()){
  const b=options.read(spec.url),decoded=spec.memberEncoding==='decoded';req(b.length===spec.compressedBytes&&sha(b)===spec.sha256,'bundle digest');
  const body=decoded?gunzipSync(b,{maxOutputLength:spec.decodedBytes}):b;req(body.length===spec.decodedBytes&&(!decoded||sha(body)===spec.decodedSha256),'decoded bundle digest');
  for(const a of members){
   const member=body.subarray(a.bundleOffset,a.bundleOffset+(decoded?a.decodedBytes:a.compressedBytes));
   const raw=decoded?member:gunzipSync(member,{maxOutputLength:a.decodedBytes});
   req(raw.length===a.decodedBytes&&sha(raw)===a.decodedSha256,'member decoded digest');
   // Preserve the exact original compressed identity even when only its
   // decoded bytes are carried by the outer transport.
   const packed=decoded?gzipSync(raw,{level:6,mtime:0}):member;
   req(packed.length===a.compressedBytes&&sha(packed)===a.sha256,'member digest');
  }
 }
 return true;
}
