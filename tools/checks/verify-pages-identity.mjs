import {validateGlobeSpatialCatalog,collectGlobeSpatialPages} from '../../src/rendering/globe-spatial-catalog.js';
// P2 publication gate. Validate the exact staged Viewer identities before
// uploading a Pages artifact. Deployment only reads the verified receipt.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {gunzipSync} from 'node:zlib';
import {validatePackedRuntimeData} from '../../src/data/external-runtime-data.js';
import {sharedSourceManifest} from '../build/package-shared-core-assets.mjs';
import {MAP_PROJECT_ROLES,mapProjectResourcePath,mapProjectResourcePaths,
  validateMapProjectManifest} from '../../src/data/map-project-manifest.js';
import {previewCoarseProofPath,previewCoarseAllowed,consumePreviewCoarseProof,removePreviewCoarseProof,rejectPreviewOnlyDeployment} from '../../scripts/lib/globe-analytic-coarse-preview-spool.mjs';
import {historicRoleContentRecipe} from '../../scripts/lib/globe-analytic-coarse-cache-reader.mjs';
import {verifyAnalyticPagesArchive} from '../../scripts/lib/globe-analytic-pages-identity.mjs';
import {validateMapCatalogCoherence} from '../../scripts/lib/map-catalog-coherence.mjs';
import {resolveGlobeCatalogPacks,resolveGlobeMeshPacks} from '../../src/rendering/globe-catalog-packs.js';
import {requireGlobeLodVersion,validateGlobeLodChunks} from '../../src/rendering/globe-lod.js';
import {validateGlobeHistoryDirectory,validateGlobeHistoryPage} from '../../src/rendering/globe-history-catalog.js';
import {validateGlobePhysicalCatalog,collectGlobePhysicalPages} from '../../src/rendering/globe-physical-catalog.js';
import { pagesFileNeedsByteCheck, stagedFileIdentity } from '../../scripts/lib/pages-file-receipts.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const HASH=/^[a-f0-9]{64}$/;
const COMMIT=/^[a-f0-9]{40}$/;
const fail=(code,reason)=>{throw Object.assign(new Error(code+': '+reason),{code});};
const load=(root,path)=>JSON.parse(readFileSync(resolve(root,path),'utf8'));
const gitHead=root=>execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();

function checkOwnership({root,evidence,expectedCommit}){
  if(evidence?.schema!=='pando-web-pages-staging'||!COMMIT.test(evidence.sourceCommit||'')
    ||!COMMIT.test(evidence.dataCommit||'')||!Array.isArray(evidence.files))
    fail('ARTIFACT_DEPLOY_RECEIPT','Missing committed Pages evidence');
  const head=gitHead(root);
  if(evidence.sourceCommit!==head||(expectedCommit&&head!==expectedCommit))
    fail('ARTIFACT_DEPLOY_SOURCE','Pages evidence belongs to another source commit');
  const pin=load(root,'config/library-data.json');
  if(evidence.dataCommit!==pin.revision||evidence.dataRepository!==pin.repository)
    fail('ARTIFACT_DEPLOY_DATA_PIN','Pages evidence differs from this commit’s library pin');
  const files=new Map();
  for(const file of evidence.files){
    if(typeof file.path!=='string'||file.path.startsWith('/')||file.path.split('/').some(x=>!x||x==='.'||x==='..')
      ||files.has(file.path)||!HASH.test(file.sha256||'')
      ||!Number.isSafeInteger(file.bytes)||file.bytes<0)
      fail('ARTIFACT_DEPLOY_RECEIPT','Invalid, duplicate or unsafe published file identity');
    files.set(file.path,file);
  }
  const source=sharedSourceManifest(root),toolchain=load(root,'config/toolchain-versions.json');
  return {head,pin,files,source,toolchain};
}

// Verify the published spatial-chunk contract, including the separately
// compressed history catalog. Packet bytes remain bound to staging receipts.
export function verifyGlobePreviewIdentity(globe,files,bytesFor,boundary=null,{ verifyBytes = true }={}){
  const invalid=reason=>fail('ARTIFACT_DEPLOY_DATA_PIN',reason);
  const seenPackets=new Set();
  const packet=spec=>{
    if(!spec||!HASH.test(spec.sha256||'')||spec.encoding!=='gzip'
      ||typeof spec.url!=='string'||!spec.url.startsWith('assets/data/globe-preview/')
      ||!spec.url.endsWith('/sha256-'+spec.sha256+'.bin.gz')
      ||!Number.isSafeInteger(spec.compressedBytes)||spec.compressedBytes<=0
      ||!Number.isSafeInteger(spec.decodedBytes)||spec.decodedBytes<=0
      ||files.get(spec.url)?.sha256!==spec.sha256||files.get(spec.url)?.bytes!==spec.compressedBytes)
      invalid('Three.js asset differs from its transfer receipt');
    seenPackets.add(spec.url);
  };
  const rows=(value,label)=>{
    if(!Array.isArray(value))invalid('Missing Three.js '+label+' catalog');
    return value;
  };
  const chunks=(value,label)=>{
    const family=rows(value,label);
    try {validateGlobeLodChunks(family,globe.lodVersion);}
    catch(error){invalid('Invalid Three.js '+label+' LOD: '+error.message);}
    for(const row of family){
      if(!Array.isArray(row?.bounds)||row.bounds.length!==6||!row.bounds.every(Number.isFinite)
        ||row.bounds.slice(0,3).some((min,axis)=>min>row.bounds[axis+3]))
        invalid('Invalid Three.js '+label+' spatial bounds');
      packet(row.spec);
    }
  };
  const physical=context=>{
    validateGlobePhysicalCatalog(context,globe.lodVersion);
    const ids=context.catalog.pages.map((_,i)=>i);
    const descriptors=collectGlobePhysicalPages(context,ids,context.catalog.pages.map(page=>catalogJson(page.spec)),{complete:true});
    for(const row of descriptors)packet(row.spec);
  };
  if(!globe||!Array.isArray(globe.countrySlots)||!Number.isSafeInteger(globe.historySlotCount)
    ||globe.historySlotCount<0)invalid('Missing Three.js map asset manifest');
  const slotCount=globe.countrySlots.length+globe.historySlotCount;
  const owners=rows(globe.borderOwners,'border ownership');
  for(const binding of owners){
    if(!Array.isArray(binding)||![0,1,2].includes(binding[0])||
      binding.some((slot,i)=>i>0&&(!Number.isInteger(slot)||slot<0||slot>=slotCount)))
      invalid('Invalid Three.js border ownership');
  }
  function checkBorder(spec){
    const runs=spec.ownerRuns;
    if(!Array.isArray(runs)||!runs.length||runs.length%2||
      runs.some((id,i)=>i%2&&(!Number.isInteger(id)||id<0||id>=owners.length)))
      invalid('Invalid Three.js border group reference');
  }
  const validCoordinate=point=>Array.isArray(point)&&point.length===2&&point.every(Number.isFinite)
    &&Math.abs(point[0])<=180&&Math.abs(point[1])<=90;
  const validLabel=label=>validCoordinate(label?.coordinate)
    &&Number.isFinite(label.area)&&label.area>=0&&Number.isFinite(label.groupAreaKm2)&&label.groupAreaKm2>0
    &&Number.isFinite(label.groupWidthKm)&&label.groupWidthKm>0;
  function checkLabel({count},label){
    if(!Number.isSafeInteger(count)||count<0||(count===0?label!=null:!validLabel(label)))
      invalid('Three.js country labels differ from rendered slots or have invalid dimensions');
  }
  for(const slot of globe.countrySlots)checkLabel(slot,globe.countryLabels?.[slot.id]);
  if(boundary){
    const compressed=bytesFor(boundary.url);
    if(boundary.encoding!=='gzip'||!Number.isSafeInteger(boundary.decodedBytes)||boundary.decodedBytes<=0
      ||compressed.length!==boundary.compressedBytes||verifyBytes&&digest(compressed)!==boundary.sha256)
      invalid('Boundary display derivative differs from its transfer receipt');
    const bytes=gunzipSync(compressed,{maxOutputLength:boundary.decodedBytes});
    if(bytes.length!==boundary.decodedBytes)invalid('Boundary display derivative size mismatch');
    const {labelAnchors,signatures}=JSON.parse(bytes);
    if(!labelAnchors||!signatures||!globe.countryLabels||Object.entries(labelAnchors).some(([id,row])=>
      !row||row.signature!==signatures[id]||!/^[a-f0-9]+:[a-f0-9]+$/.test(row.signature)
      ||!validCoordinate(row.coordinates)))
      invalid('Invalid label anchor in the verified geometry derivative');
    const labeledSlots=globe.countrySlots.filter(({count})=>count>0);
    if(labeledSlots.length!==Object.keys(globe.countryLabels).length||labeledSlots.some(({id})=>{
      const coordinate=globe.countryLabels[id]?.coordinate;
      return !Object.hasOwn(labelAnchors,id)||coordinate.some((value,i)=>value!==labelAnchors[id].coordinates[i]);
    }))invalid('Three.js country labels differ from the verified geometry derivative');
  }
  try {requireGlobeLodVersion(globe.lodVersion);}
  catch(error){invalid(error.message);}
  packet(globe.graticule);
  packet(globe.hydroMetadata);
  function catalogJson(spec) {
    packet(spec);
    const compressed=bytesFor(spec.url);
    if(compressed.length!==spec.compressedBytes||verifyBytes&&digest(compressed)!==spec.sha256)
      invalid('Three.js history catalog differs from its transfer receipt');
    const decoded=gunzipSync(compressed,{maxOutputLength:spec.decodedBytes});
    if(decoded.length!==spec.decodedBytes)invalid('Three.js history catalog size mismatch');
    return JSON.parse(decoded);
  }
  try {
    const territorial=validateGlobeSpatialCatalog(globe.territorialCatalog,globe.lodVersion,['country','border']);
    const ids=territorial.pages.map((_,i)=>i);
    const pages=territorial.pages.map(page=>catalogJson(page.spec));
    for(const row of collectGlobeSpatialPages(territorial,ids,pages,{complete:true})){
      if(row.role==='border')checkBorder(row.spec);
      packet(row.spec);
    }
    physical(globe.physical);
    const history=validateGlobeHistoryDirectory(catalogJson(globe.historyCatalog),
      {lodVersion:globe.lodVersion,slotCount:globe.historySlotCount});
    const packs=resolveGlobeCatalogPacks(globe.startupCatalogPacks??[],territorial,globe.physical.catalog);
    for(const {spec,slices} of packs.concat([territorial,history,globe.physical.catalog,...history.physicalContexts.map(context=>context.catalog)].flatMap(resolveGlobeMeshPacks))){
      const bytes=bytesFor(spec.url);
      if(files.get(spec.url)?.sha256!==spec.sha256||files.get(spec.url)?.bytes!==spec.compressedBytes||
        bytes.length!==spec.compressedBytes||verifyBytes&&digest(bytes)!==spec.sha256||
        slices.some(({sha256,start,end})=>digest(bytes.subarray(start,end))!==sha256))
        invalid('Globe catalog pack differs from its verified members');
      seenPackets.add(spec.url);
    }
    for(const slot of history.historicalCountries)checkLabel(slot,slot.label);
    if(history.physicalContexts.some(row=>row.identity===globe.physical.identity))invalid('Duplicate base physical context');
    for(const [page,record] of history.pages.entries()) {
      const value=validateGlobeHistoryPage(history,page,catalogJson(record.spec));
      for(const {value:row} of value.entries) {
        if(record.kind==='historicalCountries') {
          chunks(row.countryChunks,'historical country');
        }else{
          chunks(row.chunks,'historical border');
          for(const chunk of row.chunks)checkBorder(chunk.spec);
        }
      }
    }
    for(const context of history.physicalContexts)physical(context);
  }catch(error){
    if(error?.code?.startsWith('ARTIFACT_DEPLOY_'))throw error;
    invalid('Invalid Three.js history catalog: '+error.message);
  }
  return seenPackets.size;
}

function verifyStagedPagesIdentity({root,stage,evidence,expectedCommit=null,coarseProof=null}={}){
  root=resolve(root);stage=resolve(stage);
  const {head,pin,files,source,toolchain}=checkOwnership({root,evidence,expectedCommit});
  const seen=new Set();
  const bytesFor=path=>{
    const spec=files.get(path);
    if(!spec)fail('ARTIFACT_DEPLOY_MISSING','Missing staged identity: '+path);
    const location=resolve(stage,path),rel=relative(stage,location);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)
      ||!lstatSync(location).isFile()||lstatSync(location).isSymbolicLink())
      fail('ARTIFACT_DEPLOY_RECEIPT','Invalid staged identity path: '+path);
    const bytes=readFileSync(location);
    const matching = pagesFileNeedsByteCheck(evidence, spec)
      ? digest(bytes) === spec.sha256
      : stagedFileIdentity(location) === spec.stagedIdentity;
    if(bytes.length!==spec.bytes||!matching)
      fail('ARTIFACT_DEPLOY_BYTES','Staged identity differs from finalized evidence: '+path);
    seen.add(path);
    return bytes;
  };
  const sandbox=Object.create(null);
  runInNewContext(bytesFor('assets/js/build-meta.js').toString('utf8'),sandbox,
    {filename:'assets/js/build-meta.js',timeout:1000});
  const meta=sandbox.PANDOLAB_BUILD_META;
  const appVersion=String(load(root,'package.json').version||'');
  if(!meta||!Object.isFrozen(meta)||meta.sourceCommit!==head||meta.dataCommit!==pin.revision
    ||meta.appVersion!==appVersion||meta.buildId!==meta.assetRevision
    ||!meta.buildId.startsWith(appVersion+'-build-')||!HASH.test(evidence.frontendInputSha256||''))
    fail('ARTIFACT_DEPLOY_CODE','Generated JS identity differs from the source revision');
  if(!!meta.mapChannel!==(load(root,'config/map-channel.json').enabled===true))
    fail('ARTIFACT_DEPLOY_DATA_PIN','Unexpected map publication mode');
  if(meta.externalRuntimeData?.revision!==undefined && meta.externalRuntimeData.revision!==pin.revision)
    fail('ARTIFACT_DEPLOY_DATA_PIN','External runtime archive differs from the project data pin');
  const coarseMeta=meta.globeAnalytic?.historicRolePrograms,preview=evidence.historicCoarseOnlyPreview;
  if((coarseMeta?.coarseOnly===true)!==!!preview||preview&&(!coarseProof||coarseMeta.coarseDerivationSha256!==preview.sha256))fail('ARTIFACT_DEPLOY_DATA_PIN','Missing or mismatched private preview derivation');
  const project=validateMapProjectManifest(meta.mapProject);
  if(project.projectId!==evidence.projectId)fail('ARTIFACT_DEPLOY_PROJECT','Staged project ID differs from Pages evidence');
  const projectFile=meta.mapProjectManifest;
  const projectBytes=bytesFor(projectFile?.url);
  if(projectFile.sha256!==files.get(projectFile.url).sha256||projectFile.decodedBytes!==projectBytes.length
    ||JSON.stringify(validateMapProjectManifest(JSON.parse(projectBytes)))!==JSON.stringify(project))
    fail('ARTIFACT_DEPLOY_PROJECT','Published project manifest differs from build identity');
  const packed=validatePackedRuntimeData(meta.packedRuntimeData??{}),decodedCatalogs=new Map();
  for(const [path,entry] of Object.entries(packed)){
    const declared=files.get(entry.url),stored=bytesFor(entry.url);
    if(files.has(path)||declared?.sha256!==entry.sha256||declared.bytes!==entry.bytes)
      fail('ARTIFACT_DEPLOY_DATA_PIN','Packed catalog receipt mismatch: '+path);
    const decoded=gunzipSync(stored,{maxOutputLength:entry.decodedBytes});
    if(decoded.length!==entry.decodedBytes||digest(decoded)!==entry.decodedSha256)
      fail('ARTIFACT_DEPLOY_DATA_PIN','Packed catalog decoded identity mismatch: '+path);
    decodedCatalogs.set(path,decoded);
  }
  const catalogReceipt=path=>packed[path]?{sha256:packed[path].decodedSha256,bytes:packed[path].decodedBytes}:files.get(path);
  const paths=mapProjectResourcePaths(project),metadata={};
  const catalogIdentities=paths.map(path=>{
    const bytes=decodedCatalogs.get(path)??bytesFor(path);
    metadata[path]=JSON.parse(bytes.toString('utf8'));
    return [path,catalogReceipt(path).sha256];
  });
  for(const role of MAP_PROJECT_ROLES){
    const path=mapProjectResourcePath(project,role),receipt=meta.projectCatalogs?.[role];
    const declared=catalogReceipt(path);
    if(!receipt||receipt.catalog!==path||receipt.sha256!==declared?.sha256
      ||receipt.bytes!==declared.bytes)
      fail('ARTIFACT_DEPLOY_DATA_PIN','Catalog does not match the selected project: '+role);
  }
  const coherence=validateMapCatalogCoherence(project,metadata,path=>catalogReceipt(path)?.sha256,{analyticOnly:Boolean(meta.globeAnalytic)});
  const territorialPath=mapProjectResourcePath(project,'territorial');
  const coreRead=meta.globeAnalytic?.coreRead??meta.globePreview?.coreRead;
  if(coreRead&&(coreRead.catalogSha256!==catalogReceipt(territorialPath).sha256
    ||coreRead.parts?.length!==3||coreRead.parts.some(spec=>
      spec.url!=='assets/data/core-read/'+spec.sha256+'.bin.gz'||spec.encoding!=='gzip'
      ||files.get(spec.url)?.sha256!==spec.sha256||files.get(spec.url)?.bytes!==spec.compressedBytes)))
    fail('ARTIFACT_DEPLOY_DATA_PIN','Core read packets differ from the selected catalog or byte receipts');
  const boundary=meta.countryBoundarySeed;
  if(boundary&&(!HASH.test(boundary.algorithmSha256||'')||boundary.territorialCatalogSha256!==catalogReceipt(territorialPath).sha256
    ||boundary.worldCatalogSha256!==catalogReceipt(mapProjectResourcePath(project,'world')).sha256
    ||boundary.url!==`assets/data/display-boundaries/sha256-${boundary.sha256}.json.gz`
    ||files.get(boundary.url)?.sha256!==boundary.sha256||files.get(boundary.url)?.bytes!==boundary.compressedBytes))
    fail('ARTIFACT_DEPLOY_DATA_PIN','Boundary display derivative differs from its selected source catalogs or byte receipt');
  if(meta.globeAnalytic){
    if(meta.globePreview||boundary)fail('ARTIFACT_DEPLOY_DATA_PIN','Analytic build published legacy mesh identity');
    verifyAnalyticPagesArchive(meta.globeAnalytic,meta.historyBounds,files,bytesFor,meta.projectCatalogs,metadata[mapProjectResourcePath(project,'territorial')],{coarseProof});
  }else verifyGlobePreviewIdentity(meta.globePreview,files,bytesFor,boundary,{verifyBytes:false});
  if(meta.projectCatalogs.lakes.version!==coherence.hydroVersion
    ||meta.projectCatalogs.preparedMeshes.current!==coherence.preparedMeshesCurrent)
    fail('ARTIFACT_DEPLOY_DATA_PIN','Project catalog role versions disagree');
  const dataRevision='data-'+digest(JSON.stringify([project.projectId,project.resources,catalogIdentities])).slice(0,32);
  if(meta.dataRevision!==dataRevision||!/^data-[a-f0-9]{32}$/.test(dataRevision))
    fail('ARTIFACT_DEPLOY_DATA_REVISION','Generated code uses a different project data revision');
  const core=JSON.parse(bytesFor('assets/wasm/pandolab-core.manifest.json').toString('utf8'));
  if(core.schema!=='pandolab-core-wasm'||core.abiVersion!==1
    ||core.compiler?.name!=='emscripten'||core.compiler.version!==toolchain.emscripten
    ||core.sourceSha256!==source.sourceSha256
    ||JSON.stringify(core.inputs)!==JSON.stringify(source.inputs))
    fail('ARTIFACT_DEPLOY_WASM_SOURCE','Staged WASM ABI, compiler or C++ source is not current');
  for(const type of ['js','wasm']){
    const path='assets/wasm/pandolab-core.'+(type==='js'?'js':'wasm');
    const bytes=bytesFor(path);
    if(core.assets?.[type]?.file!==path.split('/').at(-1)||core.assets[type].sha256!==files.get(path).sha256)
      fail('ARTIFACT_DEPLOY_WASM_BYTES','Compiled Core '+type+' is not its manifest-pinned edition');
    if(type==='wasm'&&(bytes.length<8||!bytes.subarray(0,8).equals(Buffer.from([0,97,115,109,1,0,0,0]))))
      fail('ARTIFACT_DEPLOY_WASM_BYTES','Invalid compiled Core WASM header');
  }
  return Object.freeze({schema:'pando-p2-deploy-identity-v1',verified:true,
    sourceCommit:head,dataCommit:pin.revision,projectId:project.projectId,
    frontendInputSha256:evidence.frontendInputSha256,
    ...(preview?{historicCoarseOnlyPreview:preview.sha256}:{}),
    dataRevision,coreSourceSha256:source.sourceSha256,coreAbiVersion:core.abiVersion,
    coreCompilerVersion:core.compiler.version,
    verifiedPaths:[...seen].sort()});
}

function verifyPagesIdentityReceipt({root,evidence,expectedCommit=null}={}){
  rejectPreviewOnlyDeployment(evidence);
  root=resolve(root);
  const {head,pin,source,toolchain,files}=checkOwnership({root,evidence,expectedCommit});
  const proof=evidence.deploymentIdentity;
  if(proof?.schema!=='pando-p2-deploy-identity-v1'||proof.verified!==true
    ||proof.sourceCommit!==head||proof.dataCommit!==pin.revision
    ||proof.projectId!==evidence.projectId||proof.frontendInputSha256!==evidence.frontendInputSha256
    ||proof.coreSourceSha256!==source.sourceSha256||proof.coreAbiVersion!==1
    ||proof.coreCompilerVersion!==toolchain.emscripten||!/^data-[a-f0-9]{32}$/.test(proof.dataRevision||'')
    ||!Array.isArray(proof.verifiedPaths)||proof.verifiedPaths.some(path=>!files.has(path)))
    fail('ARTIFACT_DEPLOY_RECEIPT','Missing or stale verified code/WASM/data identity');
  for(const required of ['assets/js/build-meta.js','assets/wasm/pandolab-core.js',
    'assets/wasm/pandolab-core.wasm','assets/wasm/pandolab-core.manifest.json'])
    if(!proof.verifiedPaths.includes(required))
      fail('ARTIFACT_DEPLOY_RECEIPT','Identity verification omitted required member: '+required);
  return proof;
}

function main(args=process.argv.slice(2)){
  const arg=name=>{const i=args.indexOf(name);return i<0?null:args[i+1];};
  const root=arg('--root')||'.',manifest=arg('--manifest');
  if(!manifest)throw Error('Required --manifest FILE');
  const evidence=JSON.parse(readFileSync(resolve(manifest),'utf8'));
  const options={root,evidence,expectedCommit:arg('--expect-commit')||null};
  let result;
  if(args.includes('--receipt-only'))result=verifyPagesIdentityReceipt(options);
  else{
    const stage=arg('--stage');
    if(!stage)throw Error('Required --stage DIR unless --receipt-only');
    const receipt=evidence.historicCoarseOnlyPreview;
    let privatePath=null;
    if(receipt){
      let branch='';try{branch=execFileSync('git',['symbolic-ref','--short','-q','HEAD'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{}
      if(!previewCoarseAllowed(process.env,branch))throw Error('Historic coarse-only private gate is preview-only');
      privatePath=previewCoarseProofPath({root,stage,manifest});
    }
    const verify=coarseProof=>{
      const checked=verifyStagedPagesIdentity({...options,stage,coarseProof});
      writeFileSync(resolve(manifest),JSON.stringify({...evidence,deploymentIdentity:checked},null,2)+'\n');
      return checked;
    };
    try{
    if(receipt?.storage==='cache-v1'&&(!COMMIT.test(evidence.sourceCommit)||gitHead(root)!==evidence.sourceCommit))throw Error('Private historical recipe source commit mismatch');
    const cacheOptions=receipt?.storage==='cache-v1'?{
      cacheRecipe:historicRoleContentRecipe(path=>{
        const b=execFileSync('git',['show',evidence.sourceCommit+':'+path],{cwd:root,maxBuffer:16*1024*1024});
        return /\.(?:[cm]?js|json|css|html|svg|txt|md)$|\/(?:LICENSE|NOTICE)$/i.test(path)?Buffer.from(b.toString('utf8').replaceAll('\r\n','\n')):b;
      }),cacheScope:{root,stage,proofPath:privatePath}
    }:undefined;
    result=privatePath?consumePreviewCoarseProof(privatePath,receipt,verify,cacheOptions):verify(null);
    }catch(error){if(privatePath)removePreviewCoarseProof(privatePath);throw error;}
  }
  console.log('ARTIFACT_DEPLOY_IDENTITY '+JSON.stringify(result));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  try{main();}catch(error){console.error(error.stack);process.exitCode=1;}
