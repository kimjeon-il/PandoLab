import {decodeAnalyticRows,checkedTransferRange} from '../../src/geometry/analytic-transfer.js';
import {decodeInspection} from '../../src/geometry/territory-pool.js';
import {inspectionPageLookup} from '../../src/geometry/face-outline.js';
import {projectAnalyticRenderCatalog,readAnalyticRenderCatalog} from '../../src/rendering/analytic-render-catalog.js';
import {createHistoricRoleOwnerResolver,signedFaceOwnerTable} from '../../src/rendering/analytic-vector-world-loader.js';
import {decodeDetailIndex} from '../../src/rendering/analytic-detail-atlas.js';
import {gunzipSync} from 'node:zlib';
import {decodeAnalyticDisplayAtlas,displayAtlasDateRange} from '../../src/rendering/analytic-display-atlas.js';
import {tileBounds} from '../../src/rendering/globe-analytic-rational.js';
import {createHash} from 'node:crypto';
import {createPhysicalBandReader} from '../../src/rendering/globe-analytic-physical-band-reader.js';
import {validatedArchiveClosure} from '../../src/rendering/globe-analytic-band-reader.js';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fail=msg=>{throw Object.assign(Error('ARTIFACT_DEPLOY_DATA_PIN: '+msg),{code:'ARTIFACT_DEPLOY_DATA_PIN'});};
const base='assets/data/analytic-source/';
const certifiedBase='assets/data/analytic-certified-raster/',certifiedChunks=certifiedBase+'chunks/',same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),int=Number.isSafeInteger,positive=x=>int(x)&&x>0;
const certifiedDayOK=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&d>='0001-01-01'&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
export function verifyCertifiedRasterPagesAssets(c,parent,files,bytesFor){
 if(c==null)return true;
 if(c.sourceDigest!==parent.sourceDigest||c.catalogSha256!==parent.territorialCatalogSha256||c.sourceArchiveSha256!==parent.manifestSha256||![c.sourceDigest,c.catalogSha256,c.sourceArchiveSha256,c.manifestSha256,c.rendererContract?.implementationSha256].every(hex)||c.chunkBase!==certifiedChunks||c.manifest?.sha256!==c.manifestSha256||!int(c.rootDepth)||c.rootDepth< -4||c.rootDepth>0||!int(c.N)||c.N<2||c.N>256||(c.N&(c.N-1))||c.rendererContract.rootDepth!==c.rootDepth||c.rendererContract.N!==c.N)fail('Certified parent source/catalog/recipe pin mismatch');
 const expected=new Map();function check(path,digest,size){if(!hex(digest)||!positive(size))fail('Invalid certified payload receipt');if(expected.has(path)){if(expected.get(path)!==size)fail('Conflicting certified CAS receipt');return null;}const record=files.get(path),bytes=bytesFor(path);if(record?.sha256!==digest||record?.bytes!==size||!bytes||bytes.length!==size||sha(bytes)!==digest)fail('Staged certified payload hash/size mismatch '+path);expected.set(path,size);return bytes;}
 const url=certifiedBase+'manifest-'+c.manifestSha256+'.json',spec=c.manifest;if(spec.url!==url||spec.encoding!=='identity'||spec.decodedBytes!==spec.compressedBytes||spec.decodedBytes>4*1024*1024)fail('Invalid certified manifest receipt');const m=JSON.parse(check(url,spec.sha256,spec.compressedBytes));
 if(m.schemaVersion!==1||m.format!=='source-certified-raster-archive-v1'||m.sourceDigest!==c.sourceDigest||m.catalogSha256!==c.catalogSha256||m.sourceArchiveSha256!==c.sourceArchiveSha256||!same(m.rendererContract,c.rendererContract)||m.rootDepth!==c.rootDepth||m.N!==c.N||!Array.isArray(m.roots)||!m.roots.length||m.roots.length>32||!Array.isArray(m.artifacts)||!m.artifacts.length||m.artifacts.length>512)fail('Invalid admitted certified archive');
 const adr=a=>{if(!a||Object.keys(a).length!==3||a.depth!==c.rootDepth||!int(a.x)||!int(a.y))fail('Invalid certified root address');tileBounds(a);return [a.depth,a.x,a.y].join('/');};const artifacts=new Map(),used=new Set(),roots=new Set(),cas=new Map();
 for(const a of m.artifacts){if(!hex(a.key)||artifacts.has(a.key)||!hex(a.canonicalRootSha256)||!a.raster||!a.fallback||!positive(a.raster.canonicalCells)||!int(a.fallback.leafCount)||a.fallback.leafCount<0||a.fallback.leafCount>a.raster.canonicalCells||!int(a.fallback.fallbackCells)||a.fallback.fallbackCells<0||a.fallback.fallbackCells>c.N*c.N||a.fallback.rasterPayloadSha256!==a.raster.payloadSha256)fail('Invalid certified canonical artifact pair');adr(a.root);artifacts.set(a.key,a);
  for(const [type,p] of [['raster',a.raster],['fallback',a.fallback]]){const max=type==='raster'?4*1024*1024:16*1024*1024;if(!hex(p.payloadSha256)||!hex(p.decodedSha256)||!positive(p.compressedBytes)||p.compressedBytes>max+65536||!positive(p.decodedBytes)||p.decodedBytes>max)fail('Invalid certified compressed artifact receipt');const sig=[p.decodedSha256,p.decodedBytes,p.compressedBytes],prior=cas.get(p.payloadSha256);if(prior&&!same(prior,sig))fail('Conflicting certified payload receipt');cas.set(p.payloadSha256,sig);}}
 for(const r of m.roots){const k=adr(r.address);if(roots.has(k)||!Array.isArray(r.calendar)||!r.calendar.length)fail('Invalid certified root calendar');roots.add(k);let prev=null;for(const row of r.calendar){const a=artifacts.get(row.artifact);if(!hex(row.key)||row.key!==row.artifact||!a||adr(a.root)!==k||!certifiedDayOK(row.from)||!certifiedDayOK(row.to)||row.from>row.to||prev&&prev>=row.from)fail('Invalid certified root/date artifact binding');prev=row.to;used.add(row.artifact);}}
 if(used.size!==artifacts.size)fail('Unreferenced certified artifact');for(const [key,[,,size]] of cas)check(certifiedChunks+key+'.gz',key,size);for(const path of files.keys())if(path.startsWith(certifiedBase)&&!expected.has(path))fail('Unreferenced certified asset '+path);return true;
}
export function verifyAnalyticPagesArchive(a,historyBounds,files,bytesFor,catalogs,fullTerritorial=null){
 const check=(spec,expectedUrl,{identity=false,read=false}={})=>{
  if(!spec||!hex(spec.sha256)||spec.url!==expectedUrl||spec.encoding!==(identity?'identity':'gzip')||
    !Number.isSafeInteger(spec.compressedBytes)||spec.compressedBytes<=0||
    !Number.isSafeInteger(spec.decodedBytes)||spec.decodedBytes<=0||
    identity&&spec.decodedBytes!==spec.compressedBytes||
    files.get(spec.url)?.sha256!==spec.sha256||files.get(spec.url)?.bytes!==spec.compressedBytes)fail('Analytic asset receipt mismatch '+expectedUrl);
  if(read){const b=bytesFor(spec.url);if(sha(b)!==spec.sha256||b.length!==spec.compressedBytes)fail('Analytic asset bytes mismatch '+expectedUrl);return b;}
 };
 if(a.schemaVersion!==1||a.renderer!=='analytic-source-v1'||a.rootDepth!==-4||a.chunkBase!==base+'chunks/'||!hex(a.sourceDigest)||!hex(a.manifestSha256)||
    a.territorialCatalogSha256!==catalogs.territorial.sha256||a.physicalCatalog!==catalogs.physicalLand.catalog||a.physicalCatalogSha256!==catalogs.physicalLand.sha256||
    a.hydroCatalog!==catalogs.lakes.catalog||a.hydroCatalogSha256!==catalogs.lakes.sha256||catalogs.preparedMeshes.current!==false||!a.coreRead)
   fail('Analytic project catalogs disagree');
 const receipt=check(a.nativeManifest,base+'receipts-'+a.sourceDigest+'.json.gz',{read:true});
 const raw=gunzipSync(receipt,{maxOutputLength:32*1024**2});
 const native=JSON.parse(raw);
 if(raw.length!==a.nativeManifest.decodedBytes||a.nativeManifest.sourceDigest!==a.sourceDigest||native.sourceDigest!==a.sourceDigest||native.schemaVersion!==2||native.parent!=='world')fail('Analytic native source manifest mismatch');
 const manifest=JSON.parse(check(a.manifest,base+'manifest-'+a.manifestSha256+'.json',{identity:true,read:true}));
 if(a.manifest.sha256!==a.manifestSha256||!validatedArchiveClosure(manifest,a.sourceDigest))fail('Analytic archive closure mismatch');
 if(manifest.bands.length!==45||manifest.bands.some((b,i)=>b.bounds[0]!==-90+4*i||b.bounds[1]!==-86+4*i||!Array.isArray(b.chunks)))fail('Analytic root latitude grid mismatch');
 if(Boolean(native.renderIndex)!==(manifest.format==='signed-face-index'))fail('Territory transport does not match native index');
 const pools=manifest.pools;
 if(pools){
  for(const kind of ['vertex','run']){
   const source=native.chunks[kind];
   if(source.length!==pools[kind].length||source.some((s,i)=>
    pools[kind][i].pool!==kind||pools[kind][i].sourceSha256!==s.sha256||pools[kind][i].rowCount!==s.count))
    fail('Territory coordinate pool differs from native '+kind);
  }
  const records=new Map(native.chunks.render.map(s=>[s.content,s]));
  for(const block of [...Object.values(pools.owner),...manifest.bands.flatMap(b=>b.chunks)]){
   const record=records.get(block.sourceContentSha256??block.contentSha256);
   if(block.codec==='arcs'){
    if(!record||record.sha256!==block.sourceSha256||block.arcCount!==block.rowCount||
       block.arcCount>record.count||!record.transfers?.includes(block.sha256))fail('Arc transfer differs from native receipt');
    continue;
   }
   if(!record||record.sha256!==block.sha256||record.size!==block.decodedBytes||record.count!==block.rowCount)
    fail('Territory index page differs from native source');
  }
 }
 let lastPack,body;
 function member(spec,prefix){
  if(!spec.pack){
   const url=prefix+spec.sha256+'.gz';
   return check({...spec,url,encoding:'gzip'},url,{read:true});
  }
  const {sha256,bytes,offset}=checkedTransferRange(spec),url=prefix+sha256+'.bin';
  if(lastPack!==url){
   body=check({url,sha256,compressedBytes:bytes,decodedBytes:bytes,encoding:'identity'},url,{identity:true,read:true});
   lastPack=url;
  }
  const data=body.subarray(offset,offset+spec.compressedBytes);
  if(body.length!==bytes||sha(data)!==spec.sha256)fail('Invalid pool member');
  return data;
 }
 const shared=pools?[...pools.vertex,...pools.run,...Object.values(pools.owner)]:[];
 for(const spec of [...shared,...manifest.bands.flatMap(b=>b.chunks)]){
  if(!hex(spec.sha256)||!hex(spec.contentSha256)||!Number.isSafeInteger(spec.rowCount)||spec.rowCount<=0)fail('Invalid exact source chunk');
  if(spec.pool)member(spec,a.chunkBase);
 }
 const physicalBase='assets/data/analytic-physical/',p=a.physical;
 if(!p||p.from!=='0001-01-01'||p.to!=='9999-12-31'||p.chunkBase!==physicalBase+'chunks/'||!hex(p.manifestSha256)||p.manifest?.sha256!==p.manifestSha256)fail('Missing complete analytic physical archive');
 const physical=JSON.parse(check(p.manifest,physicalBase+'manifest-'+p.manifestSha256+'.json',{identity:true,read:true}));
 if(physical.from!==p.from||physical.to!==p.to)fail('Physical archive date scope mismatch');
 createPhysicalBandReader(physical,p.manifestSha256,()=>{throw Error('No publication validation chunk read');});
 for(const g of Object.values(physical.geometry))for(const b of g.bands)for(const spec of b.chunks)
  if(spec.codec!=='physical')fail('Invalid physical codec');
 if(a.faceSource!=='signed-face-index'||manifest.format!==a.faceSource||!pools||!native.chunks.presentation)
  fail('Missing signed face source');
 function rows(s,prefix){
  const raw=gunzipSync(member(s,prefix),{maxOutputLength:s.decodedBytes});
  if(raw.length!==s.decodedBytes||sha(raw)!==s.contentSha256)fail('Invalid signed page digest');
  const list=s.codec?decodeAnalyticRows(raw,s):JSON.parse(raw);
  if(!Array.isArray(list)||list.length!==s.rowCount)fail('Invalid signed page length');
  return list;
 }
 const pins={sourceDigest:a.sourceDigest,archiveSha256:a.manifestSha256,from:p.from,to:p.to};
 const ownerPages=new Map(Object.values(pools.owner).map(s=>[s.sha256,rows(s,a.chunkBase)]));
 const table=signedFaceOwnerTable(manifest,pins,ownerPages);
 const owners=createHistoricRoleOwnerResolver(table,pins);
 const visited=new Set(),sides=new Set(),arcIds=new Set();
 const endByFace=new Map();
 for(const [page,spec] of Object.entries(pools.owner))ownerPages.get(spec.sha256).forEach((list,i)=>{
  for(const span of list??[])if(span.ids.length)endByFace.set(Number(page)*4096+i,span.to);
 });
 for(const band of manifest.bands)for(const s of band.chunks)if(!visited.has(s.sha256)){
  visited.add(s.sha256);
  if(s.codec!=='arcs')fail('Invalid signed arc codec');
  if(s.deferredAfter!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(s.deferredAfter))fail('Invalid signed arc lifetime');
  for(const pool of ['run','vertex']){
   const indices=manifest.links?.[s.sha256]?.[pool];
   if(!Array.isArray(indices)||!indices.length||indices.some((i,n)=>
     !Number.isSafeInteger(i)||!pools[pool][i]||(n>0&&i<=indices[n-1])))fail('Invalid signed block dependencies');
  }
  for(const edge of rows(s,a.chunkBase))if(edge){
   if(s.deferredAfter&&[edge.left,edge.right].some(id=>endByFace.get(id)>s.deferredAfter))fail('Deferred active face');

   if(!positive(edge.id)||arcIds.has(edge.id))fail('Duplicate or invalid signed edge');
   arcIds.add(edge.id);
   sides.add(edge.left);sides.add(edge.right);
   for(const part of [edge,...edge.variants])if(!part.crossings?.length||part.crossings[4]*7!==part.crossings.length)
    fail('Missing signed crossing references');
  }
 }
 if(arcIds.size!==manifest.closure.arcCount)fail('Incomplete signed edge coverage');
 for(const face of owners.everActive())if(!sides.has(face))fail('Missing active face boundary');
 for(const g of Object.values(physical.geometry))for(const band of g.bands)for(const s of band.chunks)if(!visited.has(s.sha256)){
  visited.add(s.sha256);
  for(const row of rows(s,p.chunkBase))if(!row[5]?.length||row[5][4]*7!==row[5].length)fail('Missing physical crossing references');
 }
 if(a.displayAtlas){const d=a.displayAtlas;if(d.sourceDigest!==a.sourceDigest||d.archiveSha256!==a.manifestSha256||d.physicalSha256!==p.manifestSha256||!/^\d{4}-\d{2}-\d{2}$/.test(d.day)||d.width!==d.height*2||d.width*d.height>4*1024*1024)fail('Invalid world display atlas identity');if(d.range&&JSON.stringify(d.range)!==JSON.stringify(displayAtlasDateRange(manifest,physical,d.day)))fail('Display atlas date equivalence mismatch');const packed=check(d.asset,base+'display-atlas-'+d.asset?.sha256+'.bin.gz',{read:true}),raw=gunzipSync(packed,{maxOutputLength:d.asset.decodedBytes});if(raw.length!==d.asset.decodedBytes||sha(raw)!==d.asset.decodedSha256)fail('Invalid decoded display atlas');const decoded=decodeAnalyticDisplayAtlas(raw,d);if(decoded.w!==d.width||decoded.h!==d.height)fail('Display atlas grid mismatch');}
 for(const d of a.detailAtlases??[]){if(d.sourceDigest!==a.sourceDigest||d.archiveSha256!==a.manifestSha256||d.physicalSha256!==p.manifestSha256||!same(d.range,displayAtlasDateRange(manifest,physical,d.day)))fail('detail atlas identity mismatch');const raw=gunzipSync(check(d.index,base+'detail-index-'+d.index.sha256+'.json.gz',{read:true}),{maxOutputLength:d.index.decodedBytes});if(raw.length!==d.index.decodedBytes||sha(raw)!==d.index.decodedSha256)fail('detail index digest mismatch');const detail=decodeDetailIndex(raw,d),seen=new Map();for(const t of detail.tiles.values()){const s=t.asset;if(seen.has(s.sha256)){if(!same(seen.get(s.sha256),s))fail('conflicting detail pack');continue;}seen.set(s.sha256,s);const b=gunzipSync(check(s,base+'detail-'+s.sha256+'.bin.gz',{read:true}),{maxOutputLength:s.decodedBytes});if(b.length!==s.decodedBytes||sha(b)!==s.decodedSha256)fail('detail pack digest mismatch');}}
 if(a.renderCatalog){
   const d=a.renderCatalog,raw=gunzipSync(check(d,base+'render-catalog-'+d.sha256+'.json.gz',{read:true}),{maxOutputLength:d.decodedBytes});
   if(d.catalogSha256!==a.territorialCatalogSha256||sha(raw)!==d.decodedSha256||raw.length!==d.decodedBytes||!fullTerritorial)fail('render catalog identity mismatch');
   const packet=JSON.parse(raw);readAnalyticRenderCatalog(packet,a.territorialCatalogSha256);
   if(!same(packet,projectAnalyticRenderCatalog(fullTerritorial,a.territorialCatalogSha256)))fail('render catalog source projection mismatch');
 }
 check(a.countryLabels,base+'labels-'+a.countryLabels?.sha256+'.json.gz');
 function inspectionPart(spec,kind){
  const packed=check(spec,base+kind+'-'+spec?.sha256+(kind==='inspection-shape'?'.bin.gz':'.json.gz'),{read:true});
  const raw=gunzipSync(packed,{maxOutputLength:spec.decodedBytes});
  if(raw.length!==spec.decodedBytes)fail('Inspection part length');
  if(kind==='inspection-shape'){
   const shape=decodeInspection(raw);
   if(spec.format!=='rings'||sha(Buffer.from(JSON.stringify(shape)))!==spec.rawSha256)fail('Inspection body mismatch');
   return shape;
  }
  return JSON.parse(raw);
 }
 const history=inspectionPart(historyBounds,'inspection');
 if(!history.bindings||!history.bounds||!history.outlines)fail('Invalid inspection index');
 if(history.schemaVersion!==4||!same(history.vertices,pools.vertex.map(s=>({...s,url:a.chunkBase+s.sha256+'.gz',encoding:'gzip'}))))
   fail('Inspection vertex pool differs from signed territory source');
 const presentations=new Map((native.chunks.presentation??[]).map(s=>[s.content,s]));
 const revisions=new Set(Object.values(history.bindings));
 if(revisions.size!==Object.keys(history.outlines).length||revisions.size!==Object.keys(history.bounds).length)fail('Inspection revision count');
 for(const revision of revisions){
  if(!Object.hasOwn(history.bounds,revision)||!Object.hasOwn(history.outlines,revision))fail('Missing inspection revision');
  const part=inspectionPart(history.outlines[revision],'inspection-shape');
   const stored=presentations.get(revision);
   if(!stored||stored.sha256!==history.outlines[revision].sourceSha256||!same(stored.bounds,history.bounds[revision])||
     !same(stored.pages,history.outlines[revision].pages))fail('Unbound signed inspection shape');
   const ranges=stored.pages.map((i,k)=>{
    const p=history.vertices[i];
    if(!int(i)||!p||p.start!==stored.starts[i]||(k&&i<=stored.pages[k-1]))fail('Invalid inspection page');
    return p;
   });
   const findPage=inspectionPageLookup(ranges);
   for(const polygon of part.rings)for(const ring of polygon)for(const ref of ring){
    if(!int(ref))fail('Invalid inspection vertex');
    if(ref<0){
     const point=part.repairs[-1-ref];
     if(!Array.isArray(point)||point.length!==2||!point.every(Number.isFinite))fail('Invalid inspection repair');
     continue;
    }
    if(!findPage(ref))fail('Invalid inspection vertex');
   }
 }
 if([...files.keys()].some(p=>p.startsWith('assets/data/globe-preview/')||p.startsWith('assets/data/display-boundaries/')))fail('Legacy mesh/stroke bytes entered analytic artifact');
 verifyCertifiedRasterPagesAssets(a.certifiedRaster,a,files,bytesFor);
 return true;
}
