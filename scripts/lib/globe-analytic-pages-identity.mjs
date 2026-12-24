import {createHash} from 'node:crypto';
import {createPhysicalBandReader} from '../../src/rendering/globe-analytic-physical-band-reader.js';
import {validatedArchiveClosure} from '../../src/rendering/globe-analytic-band-reader.js';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const fail=msg=>{throw Object.assign(Error('ARTIFACT_DEPLOY_DATA_PIN: '+msg),{code:'ARTIFACT_DEPLOY_DATA_PIN'});};
const base='assets/data/analytic-source/';
export function verifyAnalyticPagesArchive(a,historyBounds,files,bytesFor,catalogs){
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
 check(a.countryLabels,base+'labels-'+a.countryLabels?.sha256+'.json.gz');
 check(historyBounds,base+'inspection-'+historyBounds?.sha256+'.json.gz');
 if([...files.keys()].some(p=>p.startsWith('assets/data/globe-preview/')||p.startsWith('assets/data/display-boundaries/')))fail('Legacy mesh/stroke bytes entered analytic artifact');
 return true;
}
