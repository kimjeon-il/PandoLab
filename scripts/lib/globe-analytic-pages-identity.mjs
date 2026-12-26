import {projectAnalyticRenderCatalog,readAnalyticRenderCatalog} from '../../src/rendering/analytic-render-catalog.js';
import {validateVectorWorldIndex,createHistoricRoleProgramLoader,createHistoricRoleOwnerResolver} from '../../src/rendering/analytic-vector-world-loader.js';
import {decodeVectorWorldChunk,mergeVectorWorldChunks,decodeVectorRoleProgram,encodeVectorRoleProgram,mergeVectorRolePrograms} from '../../src/rendering/analytic-vector-world.js';
import {verifyPackedHistoricStrokePreview} from './globe-analytic-packed-stroke-preview.mjs';
import {verifyHistoricCoarseOnlyPublication} from './globe-analytic-coarse-only-publication.mjs';
import {generalizeVectorRoleProgram}from'../../src/rendering/analytic-vector-role-lod.js';
import {decodeDetailIndex} from '../../src/rendering/analytic-detail-atlas.js';
import {gzipSync,gunzipSync} from 'node:zlib';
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
export function verifyHistoricRoleSemanticCoverage(index,owners,facesByProgram,frames,reader){
 const roles=['territory','land','water','lake'];
  const ownerRows=new Map(owners.histories),checked=new Set(),nextDay=d=>{const n=new Date(d+'T00:00:00Z');n.setUTCDate(n.getUTCDate()+1);return n.toISOString().slice(0,10);};
  // Validate each dated program's semantic coverage, including owner changes
  // inside a structurally identical epoch. Retain typed arrays only for the
  // first full-world verification rather than all historical editions.
  for(const row of index.roots)for(const role of roles)for(const [from,to,id]of row.roles[role]){
   const key=JSON.stringify([role,from,to,id]);if(checked.has(key))continue;checked.add(key);
   const faces=facesByProgram.get(id);if(!faces)fail('Missing verified historical role program');
   if(role==='territory')for(const face of faces){const rows=ownerRows.get(face);if(!rows)fail('Historical territory owner missing');let at=from;
    for(const r of rows){if(r.to<at)continue;if(r.from>at||!r.ids.length)break;if(r.to>=to){at=null;break;}at=nextDay(r.to);}
    if(at!==null)fail('Historical territory owner coverage gap');
   }else if(role!=='land')for(const frame of frames){if(frame.to<from||frame.from>to)continue;const p=reader.frame(frame.from<from?from:frame.from).palette[role];for(const face of faces)if(typeof p[face]?.id!=='string')fail('Historic physical role identity coverage gap');}
  }
 return true;
}
export function verifyAnalyticPagesArchive(a,historyBounds,files,bytesFor,catalogs,fullTerritorial=null,{coarseProof=null}={}){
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
 const native=JSON.parse(check(a.nativeManifest,base+'native-manifest-'+a.sourceDigest+'.json',{identity:true,read:true}));
 if(a.nativeManifest.sha256!==a.sourceDigest||native.schemaVersion!==2||native.parent!=='world')fail('Analytic native source manifest mismatch');
 const manifest=JSON.parse(check(a.manifest,base+'manifest-'+a.manifestSha256+'.json',{identity:true,read:true}));
 if(a.manifest.sha256!==a.manifestSha256||!validatedArchiveClosure(manifest,a.sourceDigest))fail('Analytic archive closure mismatch');
 if(manifest.bands.length!==45||manifest.bands.some((b,i)=>b.bounds[0]!==-90+4*i||b.bounds[1]!==-86+4*i||!Array.isArray(b.chunks)))fail('Analytic root latitude grid mismatch');
 for(const b of manifest.bands)for(const spec of b.chunks){
  if(!hex(spec.sha256)||!hex(spec.contentSha256)||!Number.isSafeInteger(spec.rowCount)||spec.rowCount<=0)fail('Invalid exact source chunk');
  check({...spec,url:a.chunkBase+spec.sha256+'.gz',encoding:'gzip'},a.chunkBase+spec.sha256+'.gz');
 }
 const physicalBase='assets/data/analytic-physical/',p=a.physical;
 if(!p||p.from!=='0001-01-01'||p.to!=='9999-12-31'||p.chunkBase!==physicalBase+'chunks/'||!hex(p.manifestSha256)||p.manifest?.sha256!==p.manifestSha256)fail('Missing complete analytic physical archive');
 const physical=JSON.parse(check(p.manifest,physicalBase+'manifest-'+p.manifestSha256+'.json',{identity:true,read:true}));
 if(physical.from!==p.from||physical.to!==p.to)fail('Physical archive date scope mismatch');
 createPhysicalBandReader(physical,p.manifestSha256,()=>{throw Error('No publication validation chunk read');});
 for(const g of Object.values(physical.geometry))for(const b of g.bands)for(const spec of b.chunks)
  check({...spec,url:p.chunkBase+spec.sha256+'.gz',encoding:'gzip'},p.chunkBase+spec.sha256+'.gz');
 if(a.vectorWorld){const d=a.vectorWorld;if(d.sourceDigest!==a.sourceDigest||d.archiveSha256!==a.manifestSha256||d.physicalSha256!==p.manifestSha256||!same(d.range,displayAtlasDateRange(manifest,physical,d.day)))fail('vector world identity mismatch');
  const raw=gunzipSync(check(d.index,base+'vector-index-'+d.index.sha256+'.json.gz',{read:true}),{maxOutputLength:d.index.decodedBytes});
  if(raw.length!==d.index.decodedBytes||sha(raw)!==d.index.decodedSha256)fail('vector index digest mismatch');
  const index=validateVectorWorldIndex(JSON.parse(raw),d),bundles=new Map();for(const row of index.chunks){
   for(const s of [row.asset,row.coarseAsset].filter(Boolean)){
   let packed;if(s.bundle){let bundle=bundles.get(s.bundle.sha256);
    if(!bundle){bundle=check(s.bundle,s.bundle.url,{identity:true,read:true});bundles.set(s.bundle.sha256,bundle);}
    packed=bundle.subarray(s.bundleOffset,s.bundleOffset+s.compressedBytes);
    if(packed.length!==s.compressedBytes||sha(packed)!==s.sha256)fail('vector bundle member digest mismatch');
   }else packed=check(s,base+'vector-'+s.sha256+'.bin.gz',{read:true});
   const b=gunzipSync(packed,{maxOutputLength:s.decodedBytes});
   if(b.length!==s.decodedBytes||sha(b)!==s.decodedSha256)fail('vector chunk digest mismatch');
   const c=decodeVectorWorldChunk(b);if(!same(c.addresses,Array.from({length:row.count},(_,i)=>({depth:-4,x:row.x+i,y:row.y}))))fail('vector chunk coverage mismatch');mergeVectorWorldChunks([c]);}
  }
 }
 if(a.historicRolePrograms){
  const d=a.historicRolePrograms,pins={sourceDigest:a.sourceDigest,archiveSha256:a.manifestSha256,physicalSha256:p.manifestSha256,from:d.range?.from,to:d.range?.to,...(d.windows?{windows:d.windows}:{}),...(d.coarseOnly===true?{coarseOnly:true,coarseDerivationSha256:d.coarseDerivationSha256}:{})};
  if(d.sourceDigest!==pins.sourceDigest||d.archiveSha256!==pins.archiveSha256||d.physicalSha256!==pins.physicalSha256||!certifiedDayOK(pins.from)||!certifiedDayOK(pins.to)||pins.from>pins.to)fail('Historical role preview source range mismatch');
  function jsonAsset(s,prefix){const b=gunzipSync(check(s,base+prefix+s.sha256+'.json.gz',{read:true}),{maxOutputLength:s.decodedBytes});if(b.length!==s.decodedBytes||sha(b)!==s.decodedSha256)fail('Historic role index digest');return JSON.parse(b);}
  const index=jsonAsset(d.index,'historic-role-index-'),owners=jsonAsset(d.owners,'historic-role-owners-');
  if(index.roots?.length!==4050||index.from!==pins.from||index.to!==pins.to||index.coarseTolerance!==d.coarseTolerance)fail('Incomplete historic role world');
  createHistoricRoleProgramLoader({index,pins,load:()=>{throw Error('No publication validation network read');}}).clear();
  if(index.coarseOnly===true){
   if(!coarseProof)fail('Missing private historical coarse-only derivation');
   try{verifyHistoricCoarseOnlyPublication(index,coarseProof.proof,coarseProof.readExact);}catch{fail('Historical coarse-only derivation mismatch');}
  }
  const resolver=createHistoricRoleOwnerResolver(owners,pins),programs=new Map(),facesByProgram=new Map(),bundleLengths=new Map(),ranges=new Map();let currentBundle=null,currentBytes=null;
  const roles=['territory','land','water','lake'],firstIds=new Set(index.roots.flatMap(row=>roles.map(role=>row.roles[role][0][2])));
  for(const [id,s]of Object.entries(index.assets).sort(([a,x],[b,y])=>(x.bundle?.sha256??'~'+a).localeCompare(y.bundle?.sha256??'~'+b))){let packed,raw;
   if(s.bundle){
    const b=s.bundle,decoded=b.memberEncoding==='decoded',extent=decoded?b.decodedBytes:b.compressedBytes,size=decoded?s.decodedBytes:s.compressedBytes;
    if(!hex(b.sha256)||b.url!==base+'vector-bundle-'+b.sha256+(decoded?'.bin.gz':'.bin')||b.encoding!==(decoded?'gzip':'identity')||!positive(b.compressedBytes)||b.compressedBytes>2*1024*1024||decoded&&(!hex(b.decodedSha256)||!positive(b.decodedBytes)||b.decodedBytes>8*1024*1024)||!decoded&&(b.memberEncoding!==undefined||b.compressedBytes!==b.decodedBytes)||!int(s.bundleOffset)||s.bundleOffset<0||s.bundleOffset+size>extent)fail('Invalid historic role bundle');
    if(currentBundle!==b.sha256){const bytes=check(b,b.url,{identity:!decoded,read:true});currentBytes=decoded?gunzipSync(bytes,{maxOutputLength:b.decodedBytes}):bytes;
     if(currentBytes.length!==extent||decoded&&sha(currentBytes)!==b.decodedSha256)fail('Historic role decoded bundle hash');
     currentBundle=b.sha256;bundleLengths.set(b.sha256,currentBytes.length);ranges.set(b.sha256,[]);}
    ranges.get(b.sha256).push([s.bundleOffset,s.bundleOffset+size]);const member=currentBytes.subarray(s.bundleOffset,s.bundleOffset+size);
    if(decoded){raw=member;packed=gzipSync(raw,{level:6,mtime:0});}else packed=member;
    // Re-encode decoded members with the exact registered recipe; the
    // original compressed identity and existing LOD proof stay mandatory.
    if(packed.length!==s.compressedBytes||sha(packed)!==id)fail('Historic role bundle member hash');
   }else packed=check(s,base+'role-program-'+id+'.bin.gz',{read:true});
   raw??=gunzipSync(packed,{maxOutputLength:s.decodedBytes});if(raw.length!==s.decodedBytes||sha(raw)!==s.decodedSha256)fail('Historic role program hash');const program=decodeVectorRoleProgram(raw);if(index.coarseByExact?.[id]){const related=index.assets[index.coarseByExact[id]],coarse=encodeVectorRoleProgram(generalizeVectorRoleProgram(program,index.coarseTolerance));if(!related||sha(Buffer.from(coarse))!==related.decodedSha256||coarse.length!==related.decodedBytes)fail('Historical role LOD derivation mismatch');}facesByProgram.set(id,[...new Set(program.metadata.samples.flatMap(sample=>sample.faces))]);if(firstIds.has(id))programs.set(id,program);
  }
  for(const [id,list]of ranges){let end=0;for(const [lo,hi]of list.sort((a,b)=>a[0]-b[0])){if(lo!==end)fail('Historic role bundle gap');end=hi;}if(end!==bundleLengths.get(id))fail('Historic role bundle extent');}
  const reader=createPhysicalBandReader(physical,p.manifestSha256,()=>{throw Error('No publication validation chunk read');}),palette=reader.frame(pins.from).palette;
  verifyHistoricRoleSemanticCoverage(index,owners,facesByProgram,physical.frames,reader);
  const world=mergeVectorRolePrograms(index.roots.map(row=>({address:row.address,roles:Object.fromEntries(roles.map(role=>[role,programs.get(row.roles[role][0][2])]))})),{physicalNames:palette});
  resolver.resolve(world,pins.from);
  if(d.strokeIndex){
   if(!index.coarseOnly||!coarseProof)fail('Packed stroke preview requires private source verification');
   if(d.strokeIndex.decodedBytes>16*1024*1024)fail('Packed stroke index budget');const strokes=jsonAsset(d.strokeIndex,'historic-stroke-index-');let cachedId=null,cached=null;
   const readRole=s=>{let packed,raw;if(s.bundle){const b=s.bundle;if(cachedId!==b.sha256){const bytes=check(b,b.url,{identity:b.memberEncoding!=='decoded',read:true});cached=b.memberEncoding==='decoded'?gunzipSync(bytes,{maxOutputLength:b.decodedBytes}):bytes;cachedId=b.sha256;}const decoded=b.memberEncoding==='decoded',size=decoded?s.decodedBytes:s.compressedBytes,member=cached.subarray(s.bundleOffset,s.bundleOffset+size);if(decoded)raw=member;else packed=member;}else packed=check(s,s.url,{read:true});if(!raw){if(sha(packed)!==s.sha256)fail('Packed stroke role receipt');raw=gunzipSync(packed,{maxOutputLength:s.decodedBytes});}return raw;};
   const strokeBundles=new Set(Object.values(strokes.assets).map(a=>a.bundle.url));for(const path of files.keys())if(path.startsWith(base+'stroke-bundle-')&&!strokeBundles.has(path))fail('Unreferenced packed stroke bundle');
   verifyPackedHistoricStrokePreview(strokes,index,{physicalReader:reader,physicalFrames:physical.frames,readRole,read:url=>{const s=Object.values(strokes.assets).find(a=>a.bundle.url===url)?.bundle;if(!s)fail('Packed stroke bundle reference');return check(s,url,{identity:s.memberEncoding!=='decoded',read:true});}});
  }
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
  const packed=check(spec,base+kind+'-'+spec?.sha256+'.json.gz',{read:true});
  const raw=gunzipSync(packed,{maxOutputLength:spec.decodedBytes});
  if(raw.length!==spec.decodedBytes)fail('Inspection part length');
  return JSON.parse(raw);
 }
 const history=inspectionPart(historyBounds,'inspection');
 if(history.schemaVersion!==3||!history.cells||!history.bindings||!history.bounds||!history.outlines)fail('Invalid inspection index');
 const references=new Map(),revisions=new Set(Object.values(history.bindings));
 if(revisions.size!==Object.keys(history.outlines).length||revisions.size!==Object.keys(history.bounds).length)fail('Inspection revision count');
 for(const revision of revisions){
  if(!Object.hasOwn(history.bounds,revision)||!Object.hasOwn(history.outlines,revision))fail('Missing inspection revision');
  const part=inspectionPart(history.outlines[revision],'inspection-shape');
  for(const polygon of part.polygons)for(const ring of polygon)for(const ref of ring)
   if(!int(ref)||!ref||Math.abs(ref)>part.paths.length)fail('Invalid signed inspection edge');
  for(const [cell,key]of part.paths){
   if(!int(cell)||!hex(key)||!Object.hasOwn(history.cells,cell))fail('Missing inspection cell');
   const id=cell+':'+key;
   references.set(id,(references.get(id)??0)+1);
  }
 }
 for(const [id,spec]of Object.entries(history.cells)){
  const table=inspectionPart(spec,'inspection-cell');
  for(const [key,[count,path]]of Object.entries(table)){
   const ref=id+':'+key;
   if(!positive(count)||references.get(ref)!==count||!Array.isArray(path)||path.length<2||sha(JSON.stringify(path))!==key)fail('Invalid inspection path');
   references.delete(ref);
  }
 }
 if(references.size)fail('Missing shared inspection path');
 const strokeIndexes=[...files.keys()].filter(p=>p.startsWith(base+'historic-stroke-index-'));if(strokeIndexes.length!==(a.historicRolePrograms?.strokeIndex?1:0)||strokeIndexes.some(p=>p!==a.historicRolePrograms?.strokeIndex?.url)||[...files.keys()].some(p=>p.startsWith(base+'stroke-role-')||!a.historicRolePrograms?.strokeIndex&&p.startsWith(base+'stroke-bundle-')))fail('Unexpected packed stroke publication files');
 if([...files.keys()].some(p=>p.startsWith('assets/data/globe-preview/')||p.startsWith('assets/data/display-boundaries/')))fail('Legacy mesh/stroke bytes entered analytic artifact');
 verifyCertifiedRasterPagesAssets(a.certifiedRaster,a,files,bytesFor);
 return true;
}
