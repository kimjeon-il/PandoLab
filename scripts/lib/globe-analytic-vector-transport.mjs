import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
const sha=b=>createHash('sha256').update(b).digest('hex');
const base='assets/data/analytic-source/';

// Group existing gzip members by 128° × 16° geographic blocks. This is
// transport only: each exact compressed member and original source remain
// unchanged, including the case where coarse and fine share one member.
export function bundleVectorCoarseChunks(chunks,coarseBytes,emit,{blockCols=32,blockRows=4,groupTag=()=>'',decodedBundle=()=>false,maxDecodedBundleBytes=null}={}) {
 const groups=new Map(),descriptors=new Map(),maxBytes=2*1024*1024;
 for(const row of chunks){
  const c=row.coarseAsset;if(!c)continue;
  const k=Math.floor(row.y/blockRows)+':'+Math.floor(row.x/blockCols)+':'+groupTag(row);
  if(!groups.has(k))groups.set(k,[]);
  groups.get(k).push(c);
 }
 function flush(members){
  if(!members.length)return;
  let packed=Buffer.concat(members.map(m=>m.bytes)),raw=null;
  // For a small set of far-view members, one bounded gzip stream avoids
  // thousands of separate browser stream setups. Verify every original
  // member's exact decoded bytes before changing transport; detail assets
  // retain their independent gzip members.
  if(members.every(m=>decodedBundle(m.spec))&&members.reduce((n,m)=>n+m.spec.decodedBytes,0)<=(maxDecodedBundleBytes??8*1024*1024)){
   const parts=members.map(({spec,bytes})=>{const body=gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});if(body.length!==spec.decodedBytes||sha(body)!==spec.decodedSha256)throw Error('Invalid decoded role bundle member');return body;}),candidate=Buffer.concat(parts),encoded=gzipSync(candidate,{level:6,mtime:0});
   if(encoded.length<=maxBytes&&(maxDecodedBundleBytes===null?encoded.length<=packed.length:encoded.length<packed.length)){packed=encoded;raw=candidate;}
  }
  const digest=sha(packed),bundle={url:base+'vector-bundle-'+digest+(raw?'.bin.gz':'.bin'),sha256:digest,encoding:raw?'gzip':'identity',compressedBytes:packed.length,decodedBytes:raw?.length??packed.length,...(raw?{memberEncoding:'decoded',decodedSha256:sha(raw)}:{})};
  emit(bundle.url,packed);let offset=0;
  for(const {spec,bytes}of members){
   descriptors.set(spec.sha256,{...spec,bundle,bundleOffset:offset});offset+=raw?spec.decodedBytes:bytes.length;
  }
 }
 for(const members of groups.values()){
  let pending=[],size=0,decodedSize=0;
  for(const spec of members){
   if(descriptors.has(spec.sha256)||pending.some(m=>m.spec.sha256===spec.sha256))continue;
   const bytes=coarseBytes.get(spec.sha256);
   if(!bytes||bytes.length!==spec.compressedBytes||sha(bytes)!==spec.sha256)throw Error('Invalid compressed vector bundle member');
   if(bytes.length>maxBytes){emit(spec.url,bytes);descriptors.set(spec.sha256,spec);continue;}
   if(size+bytes.length>maxBytes||maxDecodedBundleBytes!==null&&pending.length&&decodedSize+spec.decodedBytes>maxDecodedBundleBytes){flush(pending);pending=[];size=0;decodedSize=0;}
   pending.push({spec,bytes});size+=bytes.length;decodedSize+=spec.decodedBytes;
  }
  flush(pending);
 }
 return chunks.map(row=>({...row,asset:descriptors.get(row.asset.sha256)??row.asset,
  ...(row.coarseAsset?{coarseAsset:descriptors.get(row.coarseAsset.sha256)}:{})}));
}

// Keep the native band compiler and its cache recipe unchanged. The transport
// pass consumes its already verified compressed assets and replaces only
// generated logical files; no historical shape or calculation changes.
export function packageVectorWorldTransport(world,{read,emit,remove}){
 const prior=read(world.index.url);
 if(prior.length!==world.index.compressedBytes||sha(prior)!==world.index.sha256)throw Error('Invalid original vector index');
 const raw=gunzipSync(prior,{maxOutputLength:world.index.decodedBytes});
 if(raw.length!==world.index.decodedBytes||sha(raw)!==world.index.decodedSha256)throw Error('Invalid decoded vector index');
 const index=JSON.parse(raw),coarse=new Map();
 for(const row of index.chunks)if(row.coarseAsset&&!coarse.has(row.coarseAsset.sha256))
  coarse.set(row.coarseAsset.sha256,read(row.coarseAsset.url));
 const chunks=bundleVectorCoarseChunks(index.chunks,coarse,emit);
 const output=Buffer.from(JSON.stringify({...index,chunks})),packed=gzipSync(output,{level:6,mtime:0}),digest=sha(packed);
 const spec={url:base+'vector-index-'+digest+'.json.gz',sha256:digest,decodedSha256:sha(output),encoding:'gzip',compressedBytes:packed.length,decodedBytes:output.length};
 emit(spec.url,packed);
 for(const row of chunks)if(row.coarseAsset?.bundle)remove(row.coarseAsset.url);
 if(spec.url!==world.index.url)remove(world.index.url);
 return {...world,index:spec};
}

// Build into a project-local map first. The global Pages membership is
// append-only and may contain assets referenced by another project. Publish
// only the finalized transport files, never delete from that global owner.
export async function stageVectorWorldTransport(build,emit){
 const staged=new Map(),stage=(path,bytes)=>staged.set(path,bytes);
 const world=packageVectorWorldTransport(await build(stage),{
  read:path=>{const bytes=staged.get(path);if(!bytes)throw Error('Missing staged vector asset '+path);return bytes;},
  emit:stage,remove:path=>staged.delete(path)
 });
 for(const [path,bytes]of staged)emit(path,bytes);
 return world;
}

// Each role program is already compressed and content-addressed. Group its
// first geographic use in 24° × 40° blocks, never copy a member
// because a second date/root references it. Read members lazily so a large
// all-era edition does not allocate another complete compressed archive.
export function bundleHistoricRolePrograms(index,{read,emit,remove,outerGzip=false}){
 const members=[],seen=new Set(),assets=index.assets,coverage=new Map(),multi=!!index.from&&!!index.to&&index.from<index.to,coarseMap=index.coarseByExact??null,coarseIds=new Set(Object.values(coarseMap??{}));
 for(const {address,roles}of index.roots)for(const role of ['territory','land','water','lake'])for(const [from,to,exact]of roles[role]){
  const ids=coarseMap?[exact,coarseMap[exact]]:[exact];
  for(const id of new Set(ids)){
   if(multi){const prior=coverage.get(id);if(!prior)coverage.set(id,[from,to]);else{if(from<prior[0])prior[0]=from;if(to>prior[1])prior[1]=to;}}
   if(seen.has(id))continue;const spec=assets[id];if(!spec||spec.sha256!==id)throw Error('Unregistered historical role program');
   seen.add(id);const globalCoarse=coarseMap&&coarseIds.has(id);members.push({x:globalCoarse?0:address.x,y:globalCoarse?0:address.y,asset:spec,coarseAsset:spec});
  }
 }
 if(seen.size!==Object.keys(assets).length)throw Error('Unreferenced historical role program');
 // A date-local asset must not force downloading other historical variants
 // merely because they share a geographic block. Long-lived content gets
 // its own lane, and other members are grouped by earliest active month.
 // Coarse whole-globe admission uses the same bounded 2MiB bundles but
 // combines its small spatial groups, so the first parallel load does
 // not open hundreds of tiny requests. Exact detail stays geographic.
 const groupTag=row=>{const id=row.asset.sha256,lod=coarseMap?(coarseIds.has(id)?'coarse:':'exact:'):'';if(!multi)return lod;const [first,last]=coverage.get(id);return lod+(first<=index.from&&last>=index.to?'stable':'epoch:'+first.slice(0,7));};
 const packaged=bundleVectorCoarseChunks(members,{get:id=>read(assets[id].url)},emit,{blockCols:6,blockRows:10,groupTag,decodedBundle:spec=>outerGzip&&coarseIds.has(spec.sha256)}),nextAssets={};
 for(const row of packaged){const spec=row.coarseAsset;nextAssets[spec.sha256]=spec;if(spec.bundle)remove(spec.url);}
 return {...index,assets:nextAssets};
}
