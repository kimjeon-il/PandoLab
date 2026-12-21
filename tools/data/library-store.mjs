import {planSourceGeometryArchive,archiveStoredResources,packLibraryGzip} from './library-archive.mjs';
import {assertVerifiedScopedWorldRetirement,buildScopedWorldRetirement} from '../build/build-scoped-world-retirement.mjs';
import {INDEPENDENT_WORLD_RETIREMENT_IDS} from '../../src/data/world-bundle-manifest.js';
import {assertTerritorialRetirement,assertBuiltinRetirement,assertNoRetiredReferences,planTerritorialRetirement,retirementDisplayPath,retirementWorldPath,verifiedMixedCurrentWorld} from '../gis/territorial-retirement.mjs';
import {isDeepStrictEqual} from 'node:util';
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,unlinkSync,writeFileSync} from "node:fs";
import {dirname,resolve} from "node:path";
import {gunzipSync,gzipSync} from "node:zlib";
import {contentFiles,contentHash,removeContentLink,replaceLibraryFile,shareContentFile} from "./library-content.mjs";
import {assertHistoricalStorageChanges} from "../gis/historical-display-storage.mjs";
import {assertHistoricalSourceStorageChanges,worldPolygonsDisplayEvidencePath} from "../gis/historical-display-review.mjs";
import {readBuiltinCountry,readBuiltinCountryStoredBytes,refreshBuiltinReadIndex} from "./builtin-country-bytes.mjs";
import {builtinCountryAssets,builtinCountryFileSpecs,builtinGeometryFiles,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {decodeTerritorialSource} from './territorial-source-codec.mjs';
import {assertOriginalAuthoringSourceStorageChanges,assertTerritorialSourceResourceBytes} from './territorial-original-authoring.mjs';
import {defaultRoot,gitOptions,git,libraryConfig,libraryCheckout,libraryMaterializedRoot,libraryReportRoot,librarySharedCheckout,libraryOwnerId,safeChild,decodeArchiveEntry,decodeArchiveEntries,withLibraryLock,withReviewPreparationLock,organizationTree} from "./library-context.mjs";
import {reportRegistry,writeReportRegistry,checkedReportPath,assertReportSubject} from "./library-reports.mjs";
import {compactOwnedCheckout,libraryWriteLeases,scopesOverlap,prepareOwnedLibraryData,ownedMaterializedView} from "./library-runtime.mjs";
import {libraryStoragePath, preserveClassifiedStorage} from './library-storage-paths.mjs';
import {assertModernFreeze} from './modern-boundary-freeze.mjs';

function validateExpectedLibraryRevision(expectedRevision) {
  if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{40}$/.test(expectedRevision))) {
    throw Error('Expected library revision must be a 40-character lowercase hexadecimal SHA.');
  }
}

function validateExpectedBranch(expectedBranch) {
  if (expectedBranch !== undefined && !['main', 'work/active'].includes(expectedBranch)) throw Error('Invalid expected library branch.');
}

function archiveFile(path,bytes,direct,put){
  direct ||= path.startsWith('assets/data/builtin-world/generated/v1/faces/');
  direct ||= /^assets\/data\/hydro\/v\d+\.\d+\.\d+\/(?:manifest\.json|hydro\.bin)$/.test(path);
  const sha256=contentHash(bytes);
  const sourceGeometry=path.startsWith('assets/data/territorial-entities/source/geometries/');
  const packed=direct?bytes:(sourceGeometry?packLibraryGzip(bytes):gzipSync(bytes,{level:9}));
  const chunked=!direct&&planSourceGeometryArchive(path,packed,{sha256,bytes:bytes.length});
  if(chunked){
    for(const [stored,part] of chunked.outputs)put(stored,part);
    return chunked.entry;
  }
  const identity=direct||packed.length>=bytes.length;
  const encoding=identity?'identity':'gzip';
  const stored=libraryStoragePath(path,{sha256,encoding,direct});
  put(stored,identity?bytes:packed);
  return {stored,encoding,sha256,bytes:bytes.length};
}

function directRuntimeDirectories(index){
  return new Set(Object.entries(index.files).filter(([path,entry])=>path.startsWith('assets/data/')&&path===entry.stored).map(([path])=>dirname(path)));
}

export async function storeGrwlHydroEdition({root=defaultRoot,manifestBytes,binary,original}){
  const {GRWL_SOURCE}=await import('../gis/grwl-hydro.mjs');
  const {GRWL_HYDRO_VERSION}=await import('../gis/build-grwl-hydro.mjs');
  const {manifestRoles,verifyPackedIndex}=await import('../checks/check-current-hydro-layout.mjs');
  const manifest=JSON.parse(manifestBytes);
  if(manifest.version!==GRWL_HYDRO_VERSION||manifest.sources?.grwl?.sha256!==GRWL_SOURCE.sha256||
    contentHash(original)!==GRWL_SOURCE.sha256||binary.length!==manifest.container?.bytes||
    contentHash(binary)!==manifest.container.sha256)throw Error('Verified GRWL source and Hydro container required');
  for(const role of manifestRoles(manifest)){
    if(contentHash(binary.subarray(role.offset,role.offset+role.bytes))!==role.sha256)
      throw Error('GRWL Hydro section does not match its manifest');
  }
  verifyPackedIndex(manifest,binary);
  const baselineRevision=libraryConfig(root).revision,sourceRevision=git(root,['rev-parse','HEAD']);
  const prefix='assets/data/hydro',release=prefix+'/v'+GRWL_HYDRO_VERSION;
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision,kind:'GRWL Hydro',
    advanceWorkBranch:true,prepare:readBaseline=>{
      const previous=JSON.parse(readBaseline(prefix+'/v0.13.4/manifest.json'));
      if(previous.container.sha256!==manifest.sources.naturalEarthLakes.packageSha256||
        previous.container.sha256!==manifest.sources.inheritedNames.packageSha256)
        throw Error('GRWL candidate does not match the pinned lake and name baseline');
      return new Map([
        [release+'/manifest.json',manifestBytes],
        [release+'/hydro.bin',binary],
        [prefix+'/sources/grwl/'+GRWL_SOURCE.file,original],
      ]);
    }});
}

export async function storeGrwlHydronymEdition({root=defaultRoot,bindings}){
  const {applyGrwlHydronyms,GRWL_HYDRO_VERSION}=await import('../gis/build-grwl-hydro.mjs');
  const baselineRevision=libraryConfig(root).revision,sourceRevision=git(root,['rev-parse','HEAD']);
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision,kind:'GRWL river names',
    advanceWorkBranch:true,prepare:read=>{
      const previous='assets/data/hydro/v'+GRWL_HYDRO_VERSION;
      const {manifest,binary}=applyGrwlHydronyms({
        manifest:JSON.parse(read(previous+'/manifest.json')),binary:read(previous+'/hydro.bin'),bindings,
      });
      const release='assets/data/hydro/v'+manifest.version;
      return new Map([
        [release+'/manifest.json',Buffer.from(JSON.stringify(manifest,null,2)+'\n')],
        [release+'/hydro.bin',binary],
      ]);
    }});
}

export async function storeGrwlMainstemEdition({root=defaultRoot,baselineRevision,manifest,binary}){
  const {GRWL_HYDRONYM_VERSION,GRWL_MAINSTEM_VERSION}=await import('../gis/build-grwl-hydro.mjs');
  const {manifestRoles,verifyPackedIndex}=await import('../checks/check-current-hydro-layout.mjs');
  validateExpectedLibraryRevision(baselineRevision);
  const receipt=manifest.sources?.reviewedGrwlMainstems;
  if(manifest.version!==GRWL_MAINSTEM_VERSION||receipt?.packageVersion!==GRWL_HYDRONYM_VERSION||
    binary.length!==manifest.container.bytes||contentHash(binary)!==manifest.container.sha256)
    throw Error('Invalid reviewed GRWL mainstem edition');
  for(const role of manifestRoles(manifest)){
    if(contentHash(binary.subarray(role.offset,role.offset+role.bytes))!==role.sha256)
      throw Error('Reviewed GRWL section differs');
  }
  verifyPackedIndex(manifest,binary);
  const sourceRevision=git(root,['rev-parse','HEAD']);
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision,kind:'reviewed GRWL mainstem names',
    advanceWorkBranch:true,prepare:read=>{
      const base=JSON.parse(read('assets/data/hydro/v'+GRWL_HYDRONYM_VERSION+'/manifest.json'));
      if(base.container.sha256!==receipt.packageSha256||base.sources.grwl.sha256!==manifest.sources.grwl.sha256||
        !isDeepStrictEqual(base.sources.reviewedGrwlHydronyms,manifest.sources.reviewedGrwlHydronyms))
        throw Error('Reviewed GRWL names or source baseline differs');
      const path='assets/data/hydro/v'+manifest.version;
      return new Map([
        [path+'/manifest.json',Buffer.from(JSON.stringify(manifest,null,2)+'\n')],
        [path+'/hydro.bin',binary],
      ]);
    }});
}

export async function storeReviewedHydroLakeEdition({root=defaultRoot,baselineRevision,manifest,binary}){
  const {REVIEWED_HYDRO_LAKE_BASE_VERSION,REVIEWED_HYDRO_LAKE_VERSION}=await import('../gis/build-grwl-hydro.mjs');
  const {manifestRoles,verifyPackedIndex}=await import('../checks/check-current-hydro-layout.mjs');
  validateExpectedLibraryRevision(baselineRevision);
  const localComparison=manifest.version==='0.14.7';
  const receiptKey=localComparison?'reviewedLakeDisplay':'reviewedLakeUpdates';
  const receipt=manifest.sources?.[receiptKey];
  const verifiedComparison=localComparison&&receipt?.packageVersion==='0.14.6'&&
    /^[a-f0-9]{64}$/.test(receipt.comparison?.sha256??'')&&
    /^[a-f0-9]{64}$/.test(receipt.comparison?.htmlSha256??'')&&
    Array.isArray(receipt.retained)&&Array.isArray(receipt.lakes)&&
    receipt.lakes.length+receipt.retained.length===manifest.stats?.featureCount&&
    new Set([...receipt.lakes,...receipt.retained]).size===manifest.stats.featureCount;
  if((localComparison?!verifiedComparison:(manifest.version!==REVIEWED_HYDRO_LAKE_VERSION||receipt?.packageVersion!==REVIEWED_HYDRO_LAKE_BASE_VERSION))||
    !Array.isArray(receipt.lakes)||!receipt.lakes.length||
    binary.length!==manifest.container.bytes||contentHash(binary)!==manifest.container.sha256)
    throw Error('Invalid reviewed Hydro lake edition');
  for(const role of manifestRoles(manifest)){
    if(contentHash(binary.subarray(role.offset,role.offset+role.bytes))!==role.sha256)
      throw Error('Reviewed Hydro lake section differs');
  }
  verifyPackedIndex(manifest,binary);
  const sourceRevision=git(root,['rev-parse','HEAD']);
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision,kind:'reviewed Hydro lake polygon',
    retainPin:localComparison,
    prepare:read=>{
      const base=JSON.parse(read('assets/data/hydro/v'+receipt.packageVersion+'/manifest.json'));
      const {[receiptKey]: _review, ...inheritedSources}=manifest.sources;
      if(base.container.sha256!==receipt.packageSha256||
        !isDeepStrictEqual(base.sources,inheritedSources))
        throw Error('Reviewed Hydro lake source baseline differs');
      const path='assets/data/hydro/v'+manifest.version;
      return new Map([
        [path+'/manifest.json',Buffer.from(JSON.stringify(manifest,null,2)+'\n')],
        [path+'/hydro.bin',binary],
      ]);
    }});
}

export async function storeDirectIslands({root=defaultRoot,baselineRevision,periods,world}){
  validateExpectedLibraryRevision(baselineRevision);
  if(!baselineRevision||baselineRevision!==libraryConfig(root).revision)throw Error('Direct islands require a pinned edition');
  const {buildDirectIslandPublication}=await import('../build/build-builtin-world.mjs');
  const {readProjectGenerationContext}=await import('../build/project-generation-context.mjs');
  const generation=readProjectGenerationContext({root,projectId:'default-world'});
  const removalReceipts=new Map();
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision:git(root,['rev-parse','HEAD']),
    kind:'direct island administration',removalReceipts,prepare:read=>{
      const proof=assertVerifiedScopedWorldRetirement(world.files);
      const bundle=JSON.parse(world.files.get(generation.catalogs.world));
      if(JSON.parse(world.proofBytes).kind!=='direct-islands'||contentHash(world.proofBytes)!==proof.patchReceiptSha256||
        proof.baselineWorldSha256!==contentHash(read(generation.catalogs.world))||
        proof.baselineCurrentWorldSha256!==contentHash(read(generation.source('territorialCurrentWorld')))||
        bundle.derivation.scopedRetirement.patchReceiptSha256!==proof.patchReceiptSha256)
        throw Error('Inconsistent island publication inputs');
      const remove=path=>removalReceipts.set(path,{path,sha256:contentHash(read(path))});
      const files=buildDirectIslandPublication({generation,read,periods,remove});
      const receipts=generation.source('territorialSourceRoot')+'/retirements/sha256-';
      const history=Buffer.from(JSON.stringify({baselineRevision,periods,originals:[...removalReceipts.values()],
        patch:proof.patchReceiptSha256})+'\n');
      files.set(receipts+contentHash(history)+'.json',history);
      files.set(receipts+proof.patchReceiptSha256+'.json',world.proofBytes);
      for(const [path,bytes] of world.files)files.set(path,bytes);
      return files;
    }});
}

export async function storeBuiltinIslandInclusion({root=defaultRoot,baselineRevision,inclusion}){
  const {buildBuiltinIslandInclusion}=await import('../build/build-builtin-world.mjs');
  if(!baselineRevision||baselineRevision!==libraryConfig(root).revision)throw Error('Island inclusion requires the reviewed edition');
  return storeBuiltinWorldSelection({root,baselineRevision,kind:'dated island inclusion',
    build:inputs=>buildBuiltinIslandInclusion({...inclusion,...inputs})});
}

export async function storeSmallIslandDisplay({root=defaultRoot,baselineRevision,physical,territorial}){
 const {removePhysicalLandComponents}=await import('./physical-land-storage.mjs');
 const {removeBuiltinDisplayComponents}=await import('./builtin-country-bytes.mjs');
 const manifestPath='assets/data/physical-land/v1/manifest.json';
 if(baselineRevision!==libraryConfig(root).revision)throw Error('Island review pin changed');
 return storeLocalViewerEdition({root,baselineRevision,sourceRevision:git(root,['rev-parse','HEAD']),
  kind:'reviewed small island display',prepareRemoteWorkBranch:true,prepare:(read,readBatch)=>{
   const {manifest,files}=removePhysicalLandComponents(JSON.parse(read(manifestPath)),read,physical);
   files.set(manifestPath,Buffer.from(JSON.stringify(manifest)+'\n'));
   const index=JSON.parse(read(builtinIndexPath));
   const changed=removeBuiltinDisplayComponents(index,path=>read(builtinDirectory+path),paths=>{
    const result=new Map();
    for(let i=0;i<paths.length;i+=16){
     const batch=readBatch(paths.slice(i,i+16).map(path=>builtinDirectory+path));
     for(const [key,value] of batch)result.set(key.slice(builtinDirectory.length),value);
    }
    return result;
   },territorial);
   for(const [path,value] of changed)files.set(builtinDirectory+path,value);
   return files;
  }});
}

export async function storeBuiltinAffiliations({root=defaultRoot,updates,reviewedAffiliationInputs}){
  const {buildBuiltinWorldAffiliationPublication}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'affiliation',
    build:inputs=>buildBuiltinWorldAffiliationPublication({...inputs,updates,reviewedAffiliationInputs})});
}

export async function storeBuiltinHistoricalContinuations({root=defaultRoot,entityIds}){
  const {buildBuiltinWorldContinuationPublication}=await import('../build/build-builtin-world.mjs');
  const {readProjectGenerationContext}=await import('../build/project-generation-context.mjs');
  const baselineRevision=libraryConfig(root).revision,sourceRevision=git(root,['rev-parse','HEAD']);
  const generation=readProjectGenerationContext({root,projectId:'default-world'});
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision,prepareRemoteWorkBranch:true,
    kind:'reviewed historical territorial continuations',
    prepare:read=>buildBuiltinWorldContinuationPublication({generation,read,entityIds})});
}

export async function storeBuiltinHistoricalColors({root=defaultRoot,entityIds}){
  const {buildBuiltinWorldColorPublication}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'dated territorial color',
    build:inputs=>buildBuiltinWorldColorPublication({...inputs,entityIds})});
}

export async function storeBuiltinShortNames({root=defaultRoot,updates}){
  const {buildBuiltinWorldShortNamePublication}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'historical short name',
    build:inputs=>buildBuiltinWorldShortNamePublication({...inputs,updates})});
}

export async function storeBuiltinLifetimes({root=defaultRoot,updates,baselineRevision}){
  const {buildBuiltinWorldLifetimePublication}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'source lifetime',baselineRevision,
    build:inputs=>buildBuiltinWorldLifetimePublication({...inputs,updates})});
}

export async function storeBuiltinParentWindows({root=defaultRoot,windows}){
  const {extendBuiltinParentWindows}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'historical parent',
    build:inputs=>extendBuiltinParentWindows({...inputs,windows})});
}

export async function storeBuiltinProvisionalCoverage({root=defaultRoot,updates,baselineRevision}){
  const {buildBuiltinWorldProvisionalCoveragePublication}=await import('../build/build-builtin-world.mjs');
  return storeBuiltinWorldSelection({root,kind:'provisional historical display dates',baselineRevision,
    build:inputs=>buildBuiltinWorldProvisionalCoveragePublication({...inputs,updates})});
}

export async function storeBuiltinHistoricalComponentReuse({root=defaultRoot,donorRevision,updates}){
 const {buildHistoricalComponentReuse,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
 validateExpectedLibraryRevision(donorRevision);
 if(!donorRevision)throw Error('Pinned component donor revision is required');
 const baseline=libraryConfig(root).revision,shared=librarySharedCheckout(root);
 git(shared,['merge-base','--is-ancestor',donorRevision,'HEAD']);
 const donor=JSON.parse(git(shared,['show',donorRevision+':archive/index.json']));
 const readDonor=p=>{
  if(!donor.files[p])throw Error('Missing donor archive input: '+p);
  return decodeArchiveEntry(shared,donor.files[p],donorRevision);
 };
 let plan;
 const stored=storeLocalViewerEdition({root,baselineRevision:baseline,sourceRevision:git(root,['rev-parse','HEAD']),
  kind:'historical polygon component reuse',prepare:readBaseline=>{
   const edition=buildHistoricalComponentReuse({baseline,donorRevision,readBaseline,readDonor,updates,
    indexPath:'assets/data/builtin-world/generated/v1/index.json'});
   assertReviewedBorderEdition(edition);plan=edition.plan;
   return edition.files;
  }});
 return {...stored,plan};
}

export async function storeBuiltinHistoricalModernReuse({root=defaultRoot,candidate,prepareRemoteWorkBranch=false}){
 const {buildHistoricalModernReuseAlignment,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
 const {baseline,donorRevision}=candidate;
 validateExpectedLibraryRevision(baseline);
 validateExpectedLibraryRevision(donorRevision);
 const shared=librarySharedCheckout(root);
 if(!donorRevision||baseline!==libraryConfig(root).revision)throw Error('Historical reuse requires the current Viewer pin and a pinned donor');
 git(shared,['merge-base','--is-ancestor',donorRevision,'HEAD']);
 const donor=JSON.parse(git(shared,['show',donorRevision+':archive/index.json']));
 const readDonor=path=>{
  if(!donor.files[path])throw Error('Missing historical reuse donor input: '+path);
  return decodeArchiveEntry(shared,donor.files[path],donorRevision);
 };
 const readDonorFiles=paths=>decodeArchiveEntries(shared,new Map(paths.map(path=>{
  if(!donor.files[path])throw Error('Missing historical reuse donor input: '+path);
  return [path,donor.files[path]];
 })),donorRevision);
 let plan;
 const stored=storeLocalViewerEdition({root,baselineRevision:baseline,sourceRevision:git(root,['rev-parse','HEAD']),
  kind:'reviewed historical modern reuse',prepareRemoteWorkBranch,prepare:(readBaseline,readBaselineFiles)=>{
   const edition=buildHistoricalModernReuseAlignment({baseline,donorRevision,readBaseline,readBaselineFiles,readDonor,readDonorFiles,candidate,
    indexPath:'assets/data/builtin-world/generated/v1/index.json'});
   assertReviewedBorderEdition(edition);
   plan=edition.plan;
   return edition.files;
  }});
 return {...stored,plan};
}

export async function storeHistoricalIslandDependencies({root=defaultRoot,baselineRevision,dependencies}){
 const {buildHistoricalIslandDependencyPublication}=await import('../build/build-builtin-world.mjs');
 validateExpectedLibraryRevision(baselineRevision);
 if(baselineRevision!==libraryConfig(root).revision)throw Error('Historical island dependencies require the reviewed work edition');
 return storeLocalViewerEdition({root,baselineRevision,sourceRevision:git(root,['rev-parse','HEAD']),
  kind:'historical island dependencies',prepareRemoteWorkBranch:true,
  prepare:read=>buildHistoricalIslandDependencyPublication({baseline:baselineRevision,read,dependencies})});
}

export async function storeBuiltinHistoricalViewerIntegration({root=defaultRoot,publicationBaseline,commonRevision}){
 const {buildHistoricalViewerIntegration,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
 const historyRevision=libraryConfig(root).revision,shared=librarySharedCheckout(root);
 for(const revision of [publicationBaseline,commonRevision,historyRevision])validateExpectedLibraryRevision(revision);
 if(!publicationBaseline||!commonRevision)throw Error('Historical publication requires explicit public and common data pins');
 for(const revision of [publicationBaseline,historyRevision])git(shared,['merge-base','--is-ancestor',commonRevision,revision]);
 const sourceRevision=git(root,['rev-parse','HEAD']);
 const archive=revision=>JSON.parse(git(shared,['show',revision+':archive/index.json'])).files;
 const common=archive(commonRevision),history=archive(historyRevision),published=archive(publicationBaseline);
 const same=(a,b)=>a?.sha256===b?.sha256&&a?.bytes===b?.bytes;
 const indexPath='assets/data/builtin-world/generated/v1/index.json';
 const prefix=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const scopedInputs=[];
 for(const path of new Set([...Object.keys(common),...Object.keys(history)])){
  if(!path.startsWith('assets/data/')||path.startsWith(prefix)||same(common[path],history[path]))continue;
  const isHistoricalSource=/^assets\/data\/territorial-entities\/(?:source\/countries\/state-soviet-union[-\w]*\.json|generated\/v2\/(?:state-soviet-union[-\w]*\.json\.gz|index\.json))$/.test(path);
  if(!isHistoricalSource&&!/^assets\/data\/builtin-world\/source\/lsib-11\.4-historical-display\/[a-f0-9]{64}\.json\.gz$/.test(path))
   throw Error('Unexpected input in the historical Viewer release: '+path);
  if(!history[path]||!same(published[path],common[path]))throw Error('Historical Viewer source input conflicts with publication: '+path);
  scopedInputs.push(path);
 }
 const readHistory=path=>decodeArchiveEntry(shared,history[path],historyRevision);
 const readHistoryFiles=paths=>decodeArchiveEntries(shared,new Map(paths.map(path=>[path,history[path]])),historyRevision);
 let plan;
 const stored=storeLocalViewerEdition({root,appRevision:historyRevision,baselineRevision:publicationBaseline,sourceRevision,
  kind:'historical Viewer publication',prepare:(readBaseline,readBaselineFiles)=>{
   const result=buildHistoricalViewerIntegration({baseline:publicationBaseline,commonRevision,historyRevision,indexPath,
    readBaseline,readBaselineFiles,readCommon:path=>decodeArchiveEntry(shared,common[path],commonRevision),readHistory,readHistoryFiles});
   assertReviewedBorderEdition(result);
   plan=result.plan;
   return new Map([...result.files,...readHistoryFiles(scopedInputs)]);
  }});
 return {...stored,plan};
}

export async function storeWorldPolygonsDisplay({root=defaultRoot,sourceBytes,repairDetachedHoles=false,composition=false,reviewed=false,partition=false,pendingRevision}){
  const {buildWorldPolygonsDisplayEdition,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  validateExpectedLibraryRevision(pendingRevision);
  const appRevision=libraryConfig(root).revision,baselineRevision=pendingRevision??appRevision,sourceRevision=git(root,['rev-parse','HEAD']);
  const indexPath='assets/data/builtin-world/generated/v1/index.json';
  if([repairDetachedHoles,composition,reviewed,partition].filter(Boolean).length>1)throw Error('Choose one World Polygons display edition');
  const sourcePath=worldPolygonsDisplayEvidencePath(repairDetachedHoles||composition||reviewed||partition?contentHash(sourceBytes):null,
    partition?'partitions':reviewed?'reviewed':composition?'compositions':'repairs');
  let plan;
  const stored=storeLocalViewerEdition({root,baselineRevision,appRevision,sourceRevision,kind:'World Polygons 99.5% display',
    advanceWorkBranch:true,prepare:readBaseline=>{
      const edition=buildWorldPolygonsDisplayEdition({baseline:baselineRevision,readBaseline,indexPath,sourcePath,sourceBytes});
      assertReviewedBorderEdition(edition);
      plan=edition.plan;
      return edition.files;
    }});
  return {...stored,plan};
}

export async function storeLsibDisplay({root=defaultRoot,sourceBytes,displayValidFrom,historical=false,includeSameSource=false,publicationBaseline}){
  const {buildHistoricalLsibDisplayEdition,buildLsibDisplayEdition,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  validateExpectedLibraryRevision(publicationBaseline);
  const appRevision=libraryConfig(root).revision,baselineRevision=publicationBaseline??appRevision;
  const sourceRevision=git(root,['rev-parse','HEAD']);
  let plan;
  const stored=storeLocalViewerEdition({root,baselineRevision,appRevision,sourceRevision,kind:historical?'historical LSIB 11.4 display':'LSIB 11.4 display',
    advanceWorkBranch:publicationBaseline===undefined,prepare:readBaseline=>{
      const inputs={baseline:baselineRevision,readBaseline,indexPath:'assets/data/builtin-world/generated/v1/index.json',sourceBytes};
      const edition=historical?buildHistoricalLsibDisplayEdition({...inputs,includeSameSource})
        :buildLsibDisplayEdition({...inputs,expectedDisplayValidFrom:displayValidFrom});
      assertReviewedBorderEdition(edition);
      plan=edition.plan;
      return edition.files;
    }});
  return {...stored,plan};
}

export async function storeArchivedTerritorialRestoration({root=defaultRoot,publicationBaseline,donorRevision}){
  const {buildArchivedTerritorialRestoration,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  validateExpectedLibraryRevision(publicationBaseline);
  validateExpectedLibraryRevision(donorRevision);
  if(!publicationBaseline||!donorRevision)throw Error('Archived territorial restoration requires two explicit pins');
  const shared=librarySharedCheckout(root);
  const donor=JSON.parse(git(shared,['show',donorRevision+':archive/index.json'])).files;
  const appRevision=libraryConfig(root).revision,sourceRevision=git(root,['rev-parse','HEAD']);
  let plan;
  const stored=storeLocalViewerEdition({root,appRevision,sourceRevision,baselineRevision:publicationBaseline,
    kind:'archived territorial display restoration',prepare:(readBaseline,readBaselineFiles)=>{
      const edition=buildArchivedTerritorialRestoration({
        baseline:publicationBaseline,donorRevision,indexPath:'assets/data/builtin-world/generated/v1/index.json',
        readBaseline,readBaselineFiles,
        readDonor:path=>decodeArchiveEntry(shared,donor[path],donorRevision),
        readDonorFiles:paths=>decodeArchiveEntries(shared,new Map(paths.map(path=>[path,donor[path]])),donorRevision),
      });
      assertReviewedBorderEdition(edition);
      plan=edition.plan;
      return edition.files;
    }});
  return {...stored,plan};
}

export async function storeReviewedNeAlignment({root=defaultRoot,baselineRevision,sourceBytes,receipts=[sourceBytes]}){
  const {buildReviewedNeAlignment,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  validateExpectedLibraryRevision(baselineRevision);
  if(!baselineRevision||!Array.isArray(receipts)||!receipts.length||!receipts.every(Buffer.isBuffer))
    throw Error('NE alignment requires an explicit baseline and reviewed evidence');
  let plan;
  const stored=storeLocalViewerEdition({root,baselineRevision,appRevision:libraryConfig(root).revision,
    sourceRevision:git(root,['rev-parse','HEAD']),kind:'NE shared-boundary alignment',
    prepare:(readBaseline,readBaselineFiles)=>{
      const files=new Map(),plans=[];
      const read=name=>files.get(name)??readBaseline(name);
      const readFiles=names=>{
        const result=readBaselineFiles(names.filter(name=>!files.has(name)));
        for(const name of names)if(files.has(name))result.set(name,files.get(name));
        return result;
      };
      for(const evidence of receipts){
        const edition=buildReviewedNeAlignment({baseline:baselineRevision,readBaseline:read,readBaselineFiles:readFiles,
          indexPath:'assets/data/builtin-world/generated/v1/index.json',sourceBytes:evidence});
        assertReviewedBorderEdition(edition);
        for(const [name,bytes] of edition.files)files.set(name,bytes);
        plans.push(edition.plan);
      }
      plan=plans.length===1?plans[0]:{changed:[...new Set(plans.flatMap(item=>item.changed))],references:plans.map(item=>item.reference)};
      return files;
    }});
  return {...stored,plan};
}

export async function storeReviewedSplineAlignment({root=defaultRoot,baselineRevision,receipts,prepareRemoteWorkBranch=false}){
  const {buildReviewedSplineAlignment,assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  validateExpectedLibraryRevision(baselineRevision);
  if(!baselineRevision||!Array.isArray(receipts)||!receipts.length||!receipts.every(Buffer.isBuffer))
    throw Error('Spline alignment requires an explicit baseline and reviewed evidence');
  const appRevision=libraryConfig(root).revision;
  if(!prepareRemoteWorkBranch&&baselineRevision!==appRevision)
    git(librarySharedCheckout(root),['merge-base','--is-ancestor',appRevision,baselineRevision]);
  let plan;
  const stored=storeLocalViewerEdition({root,baselineRevision,appRevision,sourceRevision:git(root,['rev-parse','HEAD']),
    kind:'reviewed boundary spline',prepareRemoteWorkBranch,prepare:(readBaseline,readBaselineFiles)=>{
      const edition=buildReviewedSplineAlignment({baseline:baselineRevision,readBaseline,readBaselineFiles,
        indexPath:'assets/data/builtin-world/generated/v1/index.json',receipts});
      assertReviewedBorderEdition(edition);
      plan=edition.plan;
      return edition.files;
    }});
  return {...stored,plan};
}


export async function storeLocalTerritorialRetirement({root=defaultRoot,retirement,engine,replacementSource}){
  const split=retirement?.kind==='split-us-minor-outlying-islands';
  const independent=Object.hasOwn(INDEPENDENT_WORLD_RETIREMENT_IDS,retirement?.kind);
  if(!split&&!independent&&retirement?.kind!=='existing-colombian-territories')throw Error('Explicit scoped territorial retirement manifest required');
  if(split!==Buffer.isBuffer(replacementSource))throw Error('Original outlying-island features required for an aggregate split');
  const {buildBuiltinWorldRetirementPublication,buildMinorOutlyingIslandPublication}=await import('../build/build-builtin-world.mjs');
  const baselineRevision=libraryConfig(root).revision, sourceRevision=git(root,['rev-parse','HEAD']);
  const shared=librarySharedCheckout(root), archive=JSON.parse(git(shared,['show',baselineRevision+':archive/index.json']));
  const read=path=>{
    const entry=archive.files[path];
    if(!entry)throw Error('Missing retirement baseline: '+path);
    return decodeArchiveEntry(shared,entry,baselineRevision);
  };
  const readRecovery=path=>split&&path===retirement.replacementSource?.path?replacementSource:read(path);
  const territorial='assets/data/territorial-entities', builtin='assets/data/builtin-world/generated/v1';
  const indexPath=territorial+'/generated/v2/index.json', viewPath=territorial+'/source/views/world.json';
  const policyPath='assets/data/historical-world/policy.json', worldPath='assets/data/world/current.json';
  const previousSourceIndex=JSON.parse(read(indexPath));
  const plan=planTerritorialRetirement(retirement,previousSourceIndex,{readRecovery:read});
  const {colombianChunk}=plan,policy=JSON.parse(read(policyPath));
  if(plan.existingColombia){
    const oldColombia=plan.previousBuiltinIndex.entities.find(row=>row.entityId==='COL');
    if(retirement.recipient.builtinDescriptor.path!==builtin+'/'+oldColombia?.file
      ||archive.files[retirement.recipient.builtinDescriptor.path]?.sha256!==retirement.recipient.builtinDescriptor.sha256)
      throw Error('Unpaired archived Colombian descriptor');
  }
  for(const [path,receipt] of plan.recoveryReceipts){
    if(receipt.path!==path||archive.files[path]?.sha256!==receipt.sha256)throw Error('Unpaired retirement recovery receipt: '+path);
  }
  const retiredReferences=new Set([...plan.sourceIds,...plan.featureIds,...plan.lineageIds]);
  const adjacent=plan.independentId==='CNM'?['CYN','CYP','ESB','WSB']:['ARG','CHL'];
  const survivingDescriptors=new Map(Object.entries(archive.files)
    .filter(([path])=>path.startsWith(territorial+'/source/countries/')&&!plan.removePaths.includes(path)
      &&(!independent||adjacent.some(id=>path===territorial+'/source/countries/state-'+id+'.json'))));
  for(const bytes of decodeArchiveEntries(shared,survivingDescriptors,baselineRevision).values())
    assertNoRetiredReferences(JSON.parse(bytes),retiredReferences);
  const publication=split?buildMinorOutlyingIslandPublication({plan,previousSourceIndex,policy,readBaseline:read,readRecovery}):{
    sourceIndex:plan.index,view:plan.index.views[0],displayPolicy:plan.displayPolicy,
    sourceFiles:independent?new Map():new Map([[territorial+'/generated/v2/'+colombianChunk.nextEntry.file,colombianChunk.stored]]),
    files:buildBuiltinWorldRetirementPublication({retirement,sourceIndex:plan.index,previousSourceIndex,view:plan.index.views[0],
      policy,previousIndex:plan.previousBuiltinIndex,previousCoverage:plan.previousCoverage,displayPolicy:plan.displayPolicy,readRecovery}),
  };
  const world=await buildScopedWorldRetirement({kind:retirement.kind,worldBytes:read(worldPath),currentWorldBytes:read(retirementWorldPath),
    readAsset:url=>read('assets/data/'+url),engine,replacements:publication.replacements});
  const proof=assertVerifiedScopedWorldRetirement(world.files);
  if(proof.baselineWorldSha256!==archive.files[worldPath].sha256
    ||proof.baselineCurrentWorldSha256!==archive.files[retirementWorldPath].sha256
    ||proof.baselineAssets.some(row=>archive.files[row.path]?.sha256!==row.sha256||archive.files[row.path]?.bytes!==row.bytes))
    throw Error('Scoped world retirement preimages differ from the pinned archive');
  const current=JSON.parse(world.files.get(retirementWorldPath));
  if(split){
    for(const feature of publication.replacements)
      if(!isDeepStrictEqual(current.features.find(row=>row.id===feature.id),feature))
        throw Error('Unpaired outlying-island world feature: '+feature.id);
  }else if(plan.existingColombia&&!isDeepStrictEqual(current.features.find(feature=>feature.id==='COL')?.geometry,colombianChunk.geometry))
    throw Error('Colombian world and territorial chunk geometry differ');
  assertNoRetiredReferences(current,retiredReferences);
  const serialize=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  const files=new Map(world.files);
  for(const [file,bytes] of publication.files)files.set(builtin+'/'+file,bytes);
  for(const [file,bytes] of publication.sourceFiles)files.set(file,bytes);
  files.set(indexPath,serialize(publication.sourceIndex));
  files.set(viewPath,serialize(publication.view));
  if(!independent)files.set(retirementDisplayPath,serialize(publication.displayPolicy));
  const evidence=serialize({schemaVersion:1,baselineRevision,retirement,worldProof:JSON.parse(world.proofBytes)});
  files.set(territorial+'/source/retirements/sha256-'+contentHash(evidence)+'.json',evidence);
  const removalReceipts=new Map(plan.removePaths.map(path=>[path,plan.recoveryReceipts.get(path)]));
  const descriptorPrefix=builtin+'/countries/'+plan.independentId+'-sha256-';
  if(independent)for(const [path,entry] of Object.entries(archive.files)){
    if(!path.startsWith(descriptorPrefix)||!/^[a-f0-9]{64}\.json\.gz$/.test(path.slice(descriptorPrefix.length)))continue;
    if(JSON.parse(gunzipSync(read(path))).entityId!==plan.independentId)throw Error('Retired descriptor identity differs: '+path);
    removalReceipts.set(path,{path,sha256:entry.sha256});
  }
  const stored=storeLocalViewerEdition({root,baselineRevision,sourceRevision,kind:'territorial retirement',advanceWorkBranch:true,
    prepare:()=>files,removalReceipts});
  return {...stored,retired:[...plan.sourceIds],...(split?{registered:publication.replacements.map(f=>f.id)}:{}),world:world.summary};
}

async function storeBuiltinWorldSelection({root,kind,build,baselineRevision=libraryConfig(root).revision}){
  const {readProjectGenerationContext}=await import('../build/project-generation-context.mjs');
  validateExpectedLibraryRevision(baselineRevision);
  const appRevision=libraryConfig(root).revision,sourceRevision=git(root,['rev-parse','HEAD']);
  const generation=readProjectGenerationContext({root,projectId:'default-world'});
  return storeLocalViewerEdition({root,baselineRevision,appRevision,sourceRevision,kind,
    prepare:read=>{
      if(libraryConfig(root).revision!==appRevision)throw Error('Builtin baseline changed before storage');
      return build({generation,read});
    }});
}

// A project catalog is independent of the default world. Keep its local edition
// reachable without advancing either branch of the shared authoring checkout.
export function storeLocalProjectCatalog({root=defaultRoot,projectId,baselineRevision,files}){
  if(!/^[a-z][a-z0-9-]{0,63}$/.test(projectId)||projectId==='default-world')
    throw Error('Invalid regional project ID');
  const prefix='assets/data/projects/'+projectId+'/territorial/';
  const manifest=JSON.parse(readFileSync(resolve(root,'projects',projectId,'manifest.json')));
  if(manifest.projectId!==projectId||manifest.resources.territorial.catalog!==prefix+'index.json')
    throw Error('Project does not own the selected catalog');
  const index=JSON.parse(files.get('index.json'));
  const expected=new Set(['index.json']);
  for(const item of builtinCountryAssets(index)){
    if(!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(item.file)||
       item.file.split('/').some(part=>part==='.'||part==='..')||
       contentHash(files.get(item.file))!==item.sha256)throw Error('Invalid project asset: '+item.file);
    expected.add(item.file);
  }
  if(files.size!==expected.size)throw Error('Unexpected project catalog files');
  return storeLocalViewerEdition({root,baselineRevision,sourceRevision:git(root,['rev-parse','HEAD']),
    kind:projectId,retainPin:true,prepare:()=>new Map([...files].map(([p,b])=>[prefix+p,b]))});
}

export async function storeJointDisplayEdition({root=defaultRoot,edition}){
  const {assertReviewedBorderEdition}=await import('../build/reviewed-border-edition.mjs');
  assertReviewedBorderEdition(edition);
  if(edition.plan.kind!=='joint-display'||!edition.files.has('assets/data/builtin-world/generated/v1/index.json'))
    throw Error('Expected a reviewed joint display edition');
  return storeLocalViewerEdition({root,baselineRevision:edition.baseline,appRevision:libraryConfig(root).revision,sourceRevision:git(root,['rev-parse','HEAD']),
    kind:'joint display',retainPin:true,prepare:()=>edition.files});
}

const builtinDirectory='assets/data/builtin-world/generated/v1/';

// Store the reviewed graph independently of country mesh preparation.
export async function prepareFaceEdition({base,files,root=defaultRoot}){
  validateExpectedLibraryRevision(base);
  const world=files.has(builtinDirectory+'faces/world/manifest.json');
  const prefix=builtinDirectory+'faces/'+(world?'world':'soviet-union')+'/';
  const index=prefix+'manifest.json';
  const manifest=JSON.parse(files.get(index));
  if(!base||manifest.schemaVersion!==1||manifest.parent!==(world?'world':'state:soviet-union')||
      !Number.isSafeInteger(manifest.generation)||manifest.generation!==manifest.approvals.length||
      ![manifest.fingerprint,...manifest.approvals].every(x=>/^[a-f0-9]{64}$/.test(x)))
    throw Error('Invalid face manifest');
  const expected=new Set([index]);
  if(world&&manifest.decisions){
    const path=prefix+'decisions.json';
    if(!files.has(path)||contentHash(files.get(path))!==manifest.decisions)throw Error('Invalid ownership decisions');
    expected.add(path);
  }
  if(world&&manifest.shared){
    const path=prefix+'shared.json';
    if(!files.has(path)||contentHash(files.get(path))!==manifest.shared)throw Error('Invalid shared boundary table');
    expected.add(path);
  }
  if(manifest.variants!==null){
    const path=prefix+'variants.json';
    if(!files.has(path)||contentHash(files.get(path))!==manifest.variants)throw Error('Invalid dated boundaries');
    expected.add(path);
  }
  for(const type of (world?['arc','owner']:['arc','owner','period'])){
    const chunks=manifest.chunks[type];
    if(!Array.isArray(chunks)||!chunks.length)throw Error('Missing face chunks');
    for(const [i,chunk] of chunks.entries()){
      const path=prefix+chunk.file;
      if(chunk.file!==type+'/'+String(i).padStart(5,'0')+'.json'||!files.has(path)||
         contentHash(files.get(path))!==chunk.sha256||JSON.parse(files.get(path)).length!==chunk.count)
        throw Error('Invalid face chunk: '+path);
      expected.add(path);
    }
  }
  if(files.size!==expected.size)throw Error('Unlisted face files');
  const shared=librarySharedCheckout(root);
  const prior=JSON.parse(git(shared,['show',base+':archive/index.json'])).files;
  const removalReceipts=new Map();
  for(const [path,entry] of Object.entries(prior)){
    if(path.startsWith(prefix)&&!files.has(path))removalReceipts.set(path,{path,sha256:entry.sha256});
  }
  const changed=new Map([...files].filter(([path,bytes])=>prior[path]?.sha256!==contentHash(bytes)));
  if(prior[index]){
    const previous=JSON.parse(decodeArchiveEntry(shared,prior[index],base,{fetch:true}));
    if(previous.fingerprint!==manifest.fingerprint||previous.generation>manifest.generation||
       previous.approvals.some((hash,i)=>manifest.approvals[i]!==hash)||
       (previous.generation===manifest.generation&&(changed.size||removalReceipts.size)))
      throw Error('Conflicting territorial face history');
  }
  return prepareFaceCatalog({root,base,changed,removalReceipts,edition:files});
}
const builtinIndexPath=builtinDirectory+'index.json';

// Old editions could leave content-addressed blobs outside archive/index.json.
// Retire only the generated namespaces when switching both face roots at once.
function retiredFaceFiles(shared,base,removed,protectedPaths){
  if(!removed.has(builtinDirectory+'faces/soviet-union/manifest.json'))return [];
  const roots=['boundary-arcs','geometry-recipes','geometries'].map(name=>builtinDirectory+name+'/');
  const paths=git(shared,['ls-tree','-r','--name-only',base,...roots]).split(/\r?\n/);
  return paths.filter(p=>roots.some(root=>p.startsWith(root))&&!removed.has(p)&&!protectedPaths.has(p)
    &&/\/sha256-[0-9a-f]{64}\.(?:json|bin)\.gz$/.test(p));
}

export async function prepareFaceCatalog({root=defaultRoot,base,changed=new Map(),removalReceipts=new Map(),edition=new Map()}){
  validateExpectedLibraryRevision(base);
  const {readGlobeFaces}=await import('../../scripts/lib/globe-territorial-faces.mjs');
  const {buildFaceCatalog}=await import('./face-catalog.mjs');
  const {topologyCatalog}=await import('./topology-catalog.mjs');
  return withReviewPreparationLock(root,()=>storeLocalViewerEdition({root,baselineRevision:base,appRevision:libraryConfig(root).revision,
    sourceRevision:git(root,['rev-parse','HEAD']),kind:'territorial faces',candidate:true,
    removalReceipts,prepare:(read,readMany)=>{
      const world=changed.has(builtinDirectory+'faces/world/manifest.json');
      const input=path=>changed.get(path)??edition.get(path)??read(path);
      const data=world?readGlobeFaces(input,builtinDirectory+'faces/world/'):readGlobeFaces(input);
      const bytes=read(builtinIndexPath),index=JSON.parse(bytes);
      const owners=new Set();
      for(const history of data.owners.values())for(const row of history)for(const id of row.ids)owners.add(id);
      const entries=index.entities.filter(e=>owners.has(e.entityId));
      const current=new Set(index.readIndex.records.geometryBindings.filter(r=>!r.validTo&&owners.has(r.objectRef.id)
        &&!r.geometryRef.id.startsWith('territorial-face:')).map(r=>r.geometryRef.id));
      const specs=[...entries.flatMap(builtinCountryFileSpecs),
        ...world?index.geometryAssets.filter(a=>current.has(a.id)).flatMap(builtinGeometryFiles):[]];
      const batch=readMany([...new Set(specs.map(s=>builtinDirectory+s.file))]);
      batch.set(builtinIndexPath,bytes);
      const result=(data.unified?topologyCatalog:buildFaceCatalog)(data,file=>batch.get(builtinDirectory+file)??read(builtinDirectory+file));
      for(const [file,bytes] of result.files)changed.set(builtinDirectory+file,bytes);
      for(const spec of result.removed){
        const path=builtinDirectory+spec.file;
        removalReceipts.set(path,{path,sha256:spec.sha256});
      }
      return changed;
    }}));
}

export function facePublicationPaths(base,source,root=defaultRoot){
  const shared=librarySharedCheckout(root);
  validateExpectedLibraryRevision(base);
  validateExpectedLibraryRevision(source);
  if(git(shared,['rev-parse',source+'^'])!==base)throw Error('Face publication baseline changed');
  const table=rev=>JSON.parse(git(shared,['show',rev+':archive/index.json'])).files;
  const a=table(base),b=table(source);
  const paths=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(p=>a[p]?.sha256!==b[p]?.sha256);
  if(!paths.length||paths.some(p=>!p.startsWith(builtinDirectory)||
    !/^(index\.json|(?:faces\/(?:soviet-union|world)|countries|country-parts|geometries|geometry-recipes|boundary-arcs)\/.+)$/.test(p.slice(builtinDirectory.length))))
    throw Error('Unexpected face publication scope');
  return paths;
}

// Reviewed historical imports may introduce an entirely new territorial identity
// or fill a previously unrepresented finite period. Keep their runtime edition
// tied to the remote work branch and use the same atomic archive preparation.
export async function prepareReviewedHistoricalSnapshotEdition({root=defaultRoot,baselineRevision,build}){
  validateExpectedLibraryRevision(baselineRevision);
  if(!baselineRevision||typeof build!=='function')throw Error('A pinned historical snapshot builder is required');
  const sourceRevision=git(root,['rev-parse','HEAD']);
  return storeLocalViewerEdition({root,baselineRevision,appRevision:libraryConfig(root).revision,sourceRevision,
    kind:'reviewed historical snapshots',prepareRemoteWorkBranch:true,
    prepare:read=>{
      const files=build(file=>read(builtinDirectory+file));
      if(!(files instanceof Map)||!files.has('index.json'))throw Error('Missing reviewed historical catalog');
      return new Map([...files].map(([file,bytes])=>{
        if(!/^[a-zA-Z0-9._/-]+$/.test(file)||file.split('/').some(part=>!part||part==='.'||part==='..'))
          throw Error('Invalid historical catalog resource path: '+file);
        return [builtinDirectory+file,bytes];
      }));
    }});
}

export async function storeReviewedWorkChanges(payload,{root=defaultRoot}={}){
  const {encodeReview}=await import('./reviewed-boundaries.mjs');
  validateExpectedLibraryRevision(payload.base);
  if(!payload.base)throw Error('Missing review base');
  const shared=librarySharedCheckout(root);
  const reviewRecords=payload.reviewRecords??[payload.reviewRecord];
  if(!Array.isArray(reviewRecords)||!reviewRecords.length||new Set(reviewRecords).size!==reviewRecords.length||reviewRecords.some(id=>!/^[a-f0-9]{64}$/.test(id)))throw Error('Missing review record');
  return withReviewPreparationLock(root,()=>{
    const local=git(shared,['rev-parse','refs/heads/work/active']);
    const remote=git(shared,['rev-parse','refs/remotes/origin/work/active']);
    const base=git(shared,['merge-base',local,remote]);
    // Only journal-owned chains can be reconciled automatically.
    if(base!==local&&base!==remote&&git(shared,['for-each-ref','--format=%(objectname)','refs/pando/review/pending'])!==local)
      throw Error('작업판이 분기되어 원격과 대조가 필요합니다.');
    const latest=base===local?remote:local;
    git(shared,['merge-base','--is-ancestor',payload.base,latest]);
    return storeLocalViewerEdition({root,baselineRevision:latest,appRevision:libraryConfig(root).revision,
      sourceRevision:git(root,['rev-parse','HEAD']),kind:'reviewed boundaries',advanceWorkBranch:true,reviewWork:true,reviewRecords,
      prepare:(read,readBatch)=>encodeReview(payload,read,readBatch)});
  },{batch:reviewRecords.length>1});
}

// Build from the published data tree, never the head of an unrelated edit.
export async function prepareReviewedRelease(base,records,{root=defaultRoot}={}){
  validateExpectedLibraryRevision(base);
  const {encodeReview}=await import('./reviewed-boundaries.mjs');
  return storeLocalViewerEdition({root,baselineRevision:base,appRevision:libraryConfig(root).revision,
    sourceRevision:git(root,['rev-parse','HEAD']),kind:'map release candidate',candidate:true,
    prepare:read=>{
      const changed=new Map();
      for(const record of records){
        const delta=encodeReview(record,path=>changed.get(path)??read(path));
        for(const [path,bytes] of delta)changed.set(path,bytes);
      }
      return changed;
    }});

}

export async function prepareAdjacentGeometryPeriodEdition(base,matches,{root=defaultRoot}={}){
  validateExpectedLibraryRevision(base);
  const {encodeAdjacentBuiltinGeometryPeriods}=await import('./builtin-country-bytes.mjs');
  return storeLocalViewerEdition({root,baselineRevision:base,appRevision:libraryConfig(root).revision,
    sourceRevision:git(root,['rev-parse','HEAD']),kind:'identical adjacent display periods',candidate:true,
    prepare:(read,readBatch)=>{
      const previous=JSON.parse(read(builtinIndexPath));
      const files=encodeAdjacentBuiltinGeometryPeriods(previous,file=>read(builtinDirectory+file),matches,
        paths=>new Map([...readBatch(paths.map(path=>builtinDirectory+path))].map(([path,bytes])=>[path.slice(builtinDirectory.length),bytes])));
      return new Map([...files].map(([file,bytes])=>[builtinDirectory+file,bytes]));
    }});
}

export function storeBuiltinReadIndexRepair({root=defaultRoot,baselineRevision,entityIds,recoveryRevision}){
  validateExpectedLibraryRevision(baselineRevision);
  validateExpectedLibraryRevision(recoveryRevision);
  if(!baselineRevision||!entityIds?.length)throw Error('Repair requires an exact edition and country IDs');
  return storeLocalViewerEdition({root,baselineRevision,appRevision:libraryConfig(root).revision,sourceRevision:git(root,['rev-parse','HEAD']),
    kind:'builtin read index repair',retainPin:true,prepare:(read,readBatch)=>{
      let index, previous;
      const verifiedDescriptors=new Map();
      if(recoveryRevision){
        const shared=librarySharedCheckout(root);
        git(shared,['merge-base','--is-ancestor',recoveryRevision,baselineRevision]);
        const entry=JSON.parse(git(shared,['show',baselineRevision+':archive/index.json'])).files[builtinIndexPath];
        previous=JSON.parse(decodeArchiveEntry(shared,entry,recoveryRevision));
        if(entry.stored!==builtinIndexPath||entry.encoding!=='identity')
          throw Error('Catalog recovery requires a directly stored catalog');
        const current=JSON.parse(git(shared,['show',baselineRevision+':'+entry.stored]));
        const metadata=({...current});
        const oldMetadata=({...previous});
        const entities=metadata.entities,oldEntities=oldMetadata.entities;
        for(const row of [metadata,oldMetadata]){delete row.entities;delete row.readIndex;}
        if(!isDeepStrictEqual(metadata,oldMetadata)||entities.length!==oldEntities.length)
          throw Error('Catalog recovery found changes outside country descriptors');
        const scoped=new Set(entityIds);
        index={...previous,entities:entities.map((row,i)=>{
          const old=oldEntities[i];
          const omitFile=({file,sha256,compressedBytes,decodedBytes,...rest})=>rest;
          if(isDeepStrictEqual(row,old))return row;
          if(!scoped.has(row.entityId)||!isDeepStrictEqual(omitFile(row),omitFile(old)))
            throw Error('Catalog recovery found an unreviewed country change: '+row.entityId);
          const stored=readBuiltinCountryStoredBytes(row,path=>read(builtinDirectory+path));
          const descriptor=JSON.parse(gunzipSync(stored,{maxOutputLength:row.decodedBytes+1}));
          const geometryKey=ref=>JSON.stringify([ref.id,ref.version]);
          const assets=new Map(previous.geometryAssets.map(asset=>[geometryKey(asset),asset]));
          const oldRefs=new Set(old.geometryRefs.map(geometryKey)),added=new Set();
          for(const ref of descriptor.geometryRefs){
            if(oldRefs.has(geometryKey(ref)))continue;
            const asset=assets.get(geometryKey(ref));
            if(!asset)throw Error('Country recovery lacks the geometry catalog entry: '+ref.id);
            for(const part of builtinGeometryFiles(asset))added.add(builtinDirectory+part.file);
          }
          if(added.size)readBatch([...added]);
          verifiedDescriptors.set(row.entityId,stored);
          return {...row,geometryRefs:descriptor.geometryRefs};
        })};
      }else index=previous=JSON.parse(read(builtinIndexPath));
      const readIndex=refreshBuiltinReadIndex(index,previous,
        entry=>verifiedDescriptors.get(entry.entityId)??readBuiltinCountryStoredBytes(entry,path=>read(builtinDirectory+path)),{repairIds:entityIds});
      return new Map([[builtinIndexPath,Buffer.from(JSON.stringify({...index,readIndex})+'\n')]]);
    }});
}

// Check the effective publication, including descriptor files retained from
// the destination. A scoped push must not publish one side of the pair alone.
function checkBuiltinPublication({baseline,candidate,included,read}){
  const descriptorPath=path=>path.startsWith(builtinDirectory+'countries/')||path.startsWith(builtinDirectory+'country-parts/');
  const touched=path=>included(path)&&baseline.files[path]?.sha256!==candidate.files[path]?.sha256;
  const changed=Object.keys({...baseline.files,...candidate.files}).filter(path=>descriptorPath(path)&&touched(path));
  if(!touched(builtinIndexPath)&&!changed.length)return;
  const index=JSON.parse(read(builtinIndexPath));
  validateBuiltinReadIndex(index);
  for(const entry of index.entities)for(const spec of builtinCountryFileSpecs(entry)){
    const path=builtinDirectory+spec.file;
    const receipt=(included(path)?candidate:baseline).files[path];
    if(receipt?.sha256!==spec.sha256||receipt?.bytes!==spec.compressedBytes)
      throw Error('Publication country descriptor differs from builtin index: '+entry.entityId+' ('+path+')');
  }
}

// Keep a verified candidate while another writer uses the checkout. Only
// retry lock acquisition. A changed ref must go back through preparation.
async function commitReviewedEdition(root, revision, commit){
  const deadline=Date.now()+120000;
  for(let delay=250;;delay=Math.min(delay*2,3000)){
    try{
      withLibraryLock(root,commit);
      return {revision};
    }catch(error){
      if(Date.now()>=deadline||error.cause?.code!=='EEXIST'||!/^Library (preparation|storage) is already running/.test(error.message))throw error;
      await new Promise(resolve=>setTimeout(resolve,delay));
    }
  }
}

function storeLocalViewerEdition({root,baselineRevision,appRevision=baselineRevision,sourceRevision,kind,prepare,candidate=false,reviewWork=false,reviewRecords=[],advanceWorkBranch=false,prepareRemoteWorkBranch=false,retainPin=false,removalReceipts=new Map()}){
  const prepareEdition=()=>{
    if(git(root,['rev-parse','HEAD'])!==sourceRevision||(!candidate&&!reviewWork&&git(root,['symbolic-ref','--short','HEAD'])!=='work/active')
      ||libraryConfig(root).revision!==appRevision)
      throw Error('Application revision changed before storing the Viewer edition');
    const shared=librarySharedCheckout(root),head=git(shared,['rev-parse','HEAD']);
    // A remote-based preparation uses pinned archive bytes and a scratch index.
    // Only modes that advance a local ref require clean authoring files.
    if(git(shared,['symbolic-ref','--short','HEAD'])!=='main'
      ||(!prepareRemoteWorkBranch&&git(shared,['status','--porcelain','--untracked-files=no',...(retainPin||reviewWork||candidate)?['--','archive','assets/data']:[]])))
      throw Error('Preserve the library checkout edits before storing the Viewer edition');
    const workRef='refs/heads/work/active';
    const pendingRef='refs/pando/review/pending';
    let local, previousPending='';
    if(reviewWork){
      local=git(shared,['rev-parse',workRef]);
      previousPending=git(shared,['for-each-ref','--format=%(objectname)',pendingRef]);
      if(!advanceWorkBranch)throw Error('Review work branch is required');
      const remote=git(shared,['rev-parse','refs/remotes/origin/work/active']);
      if(previousPending){
        if(previousPending!==local||local!==baselineRevision)throw Error('PANDO_RETRY_HEAD');
      }else{
        if(remote!==baselineRevision)throw Error('PANDO_RETRY_HEAD');
        git(shared,['merge-base','--is-ancestor',local,remote]);
      }
    }else if(prepareRemoteWorkBranch){
      const remote=git(shared,['ls-remote','--exit-code','origin',workRef]).split(/\s+/)[0];
      if(advanceWorkBranch||remote!==baselineRevision)
        throw Error('The remote work branch must match the prepared edition baseline');
      git(shared,['merge-base','--is-ancestor',appRevision,baselineRevision]);
    }else if(retainPin||candidate){
      git(shared,['cat-file','-e',baselineRevision+'^{commit}']);
    }else if(advanceWorkBranch){
      if(git(shared,['rev-parse',workRef])!==baselineRevision)
        throw Error('Local library work branch differs from the Viewer edition baseline');
      if(baselineRevision!==appRevision&&git(shared,['rev-parse',baselineRevision+'^'])!==appRevision)
        throw Error('Pending Viewer edition must directly descend from the paired data pin');
    }else git(shared,['merge-base','--is-ancestor',baselineRevision,head]);
    const baseline=JSON.parse(git(shared,['show',baselineRevision+':archive/index.json']));
    const entryFor=path=>{
      const entry=baseline.files[path];
      if(!entry)throw Error('Missing source in Viewer baseline: '+path);
      return entry;
    };
    const files=prepare(path=>decodeArchiveEntry(shared,entryFor(path),baselineRevision,{fetch:!!candidate}),
      paths=>decodeArchiveEntries(shared,new Map(paths.map(path=>[path,entryFor(path)])),baselineRevision,{fetch:!!candidate}));
    if(files.has(builtinIndexPath))assertModernFreeze(shared,
      ()=>JSON.parse(decodeArchiveEntry(shared,entryFor(builtinIndexPath),baselineRevision)),
      ()=>JSON.parse(files.get(builtinIndexPath)));
    const archived=structuredClone(baseline),directories=directRuntimeDirectories(archived);
    for(const [path,receipt] of removalReceipts){
      if(files.has(path)||receipt.path!==path||baseline.files[path]?.sha256!==receipt.sha256)
        throw Error('Viewer edition has an invalid removal preimage: '+path);
      delete archived.files[path];
    }
    const selected=new Set([...files.keys(),...removalReceipts.keys()]);
    if(!selected.size)return {revision:baselineRevision,retained:prepareRemoteWorkBranch?null:head,files:[]};
    if(libraryWriteLeases(shared).some(lease=>lease.alive&&lease.prefixes.some(p=>[...selected].some(q=>scopesOverlap(p,q)))))
      throw Error('A library writer overlaps the Viewer edition');
    const protectedPaths=new Set(Object.entries(baseline.files).filter(([p])=>!selected.has(p))
      .flatMap(([,spec])=>archiveStoredResources(spec).map(r=>r.stored)));
    const scratch=resolve(shared,'.pando-store','viewer-edition-'+randomUUID()+'.index');
    mkdirSync(dirname(scratch),{recursive:true});
    const date=reviewWork?new Date().toISOString():git(root,['show','-s','--format=%aI',sourceRevision]);
    const env={...process.env,GIT_INDEX_FILE:scratch,GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',
      GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date};
    const run=(args,input)=>execFileSync('git',[...gitOptions,...args],{cwd:shared,env,input,encoding:'utf8',maxBuffer:32*1024*1024}).trim();
    const objects=new Map();
    const mapObject=(path,oid)=>{
      if(protectedPaths.has(path)&&git(shared,['rev-parse',baselineRevision+':'+path])!==oid)
        throw Error('Viewer edition collides with a retained object: '+path);
      if(objects.has(path)&&objects.get(path)!==oid)throw Error('Conflicting Viewer edition object: '+path);
      objects.set(path,oid);
    };
    // Batch only the candidate's own temporary blobs. The scratch index and
    // exact archive readback below still fence publication from other work.
    const pending=[];
    const put=(path,bytes)=>{
      if(!candidate||kind!=='territorial faces')return mapObject(path,run(['hash-object','-w','--stdin'],bytes));
      pending.push({path,bytes});
    };
    function flushBlobs(){
      for(let i=0;i<pending.length;i+=256){
        const batch=pending.slice(i,i+256),paths=[];
        try{
          for(const {bytes} of batch){
            const temp=scratch+'.blob-'+paths.length;
            writeFileSync(temp,bytes,{flag:'wx'});
            paths.push(temp);
          }
          const names=paths.map(p=>p.replaceAll('\\','/'));
          const ids=run(['hash-object','-w','--no-filters','--stdin-paths'],names.join('\n')+'\n').split(/\r?\n/);
          if(ids.length!==batch.length||ids.some(id=>!/^[a-f0-9]{40}$/.test(id)))throw Error('Incomplete face blob batch');
          batch.forEach(({path},n)=>mapObject(path,ids[n]));
        }finally{
          for(const temp of paths)unlinkSync(temp);
        }
      }
    }
    const ident=['-c','user.name=Pando library publisher','-c','user.email=library-publisher@users.noreply.github.com'];
    try{
      run(['read-tree',baselineRevision]);
      for(const [logical,bytes] of files)archived.files[logical]=archiveFile(logical,bytes,directories.has(dirname(logical)),put);
      archived.sourceRevision=sourceRevision;
      put('archive/index.json',Buffer.from(JSON.stringify(archived)+'\n'));
      flushBlobs();
      const removedDirect=[...removalReceipts.keys()].filter(path=>baseline.files[path].stored===path&&!protectedPaths.has(path));
      removedDirect.push(...retiredFaceFiles(shared,baselineRevision,removalReceipts,protectedPaths));
      const removals=removedDirect.map(path=>`0 ${'0'.repeat(40)}\t${path}\0`);
      run(['update-index','-z','--index-info'],removals.concat([...objects].map(([p,oid])=>`100644 ${oid}\t${p}\0`)).join(''));
      // Review starts from the remote tree in a partial clone. Unchanged
      // archive blobs may be remote-only. All replacement bytes are written
      // above and read back below before either review ref can advance.
      const tree=run(advanceWorkBranch&&!reviewWork?['write-tree']:['write-tree','--missing-ok']);
      const revision=run([...ident,'commit-tree',tree,'-p',baselineRevision,'-m','Store '+kind+' Viewer edition'+(reviewWork&&reviewRecords.length?'\n\n'+reviewRecords.map(id=>'Review record: '+id).join('\n'):'')]);
      const readback=decodeArchiveEntries(shared,new Map([...files.keys()].map(p=>[p,archived.files[p]])),revision);
      for(const [p,bytes] of files)if(!readback.get(p).equals(bytes))throw Error('Edition readback differs: '+p);
      for(const [p,entry] of Object.entries(baseline.files))if(!selected.has(p)&&!isDeepStrictEqual(entry,archived.files[p]))
        throw Error('Viewer edition changed an unselected file: '+p);
      if(candidate)return {revision,files:[...selected]};
      if(retainPin){
        run(['update-ref','refs/pando/editions/pin/'+revision,revision,'0'.repeat(40)]);
        return {revision,retained:revision,files:[...selected].sort()};
      }
      if(prepareRemoteWorkBranch)
        return {revision,retained:null,files:[...files.keys()].sort(),removed:[...removalReceipts.keys()].sort()};
      if(reviewWork){
        return commitReviewedEdition(root,revision,()=>{
          if(git(root,['rev-parse','HEAD'])!==sourceRevision||libraryConfig(root).revision!==appRevision)
            throw Error('PANDO_RETRY_HEAD');
          if(!previousPending&&git(shared,['rev-parse','refs/remotes/origin/work/active'])!==baselineRevision)
            throw Error('PANDO_RETRY_HEAD');
          if(libraryWriteLeases(shared).some(l=>l.alive&&l.prefixes.some(p=>[...selected].some(q=>scopesOverlap(p,q)))))throw Error('A library writer overlaps the Viewer edition');
          run(['update-ref','--stdin'],['start',...reviewRecords.map(id=>'create refs/pando/review/records/'+id+' '+revision),'update '+workRef+' '+revision+' '+local,
          (previousPending?'update '+pendingRef+' '+revision+' '+previousPending:'create '+pendingRef+' '+revision),'prepare','commit',''].join('\n'));
        });
      }
      if(advanceWorkBranch){
        git(shared,['update-ref',workRef,revision,baselineRevision]);
        return {revision,retained:revision,files:[...files.keys()].sort(),removed:[...removalReceipts.keys()].sort()};
      }
      // Reachability keeps the edition pinned without moving the authoring tree
      // back to the application's older data or publishing unrelated history.
      const retained=run([...ident,'commit-tree',git(shared,['rev-parse',head+'^{tree}']),'-p',head,'-p',revision,
        '-m','Retain local '+kind+' Viewer edition '+revision]);
      git(shared,['update-ref','refs/heads/main',retained,head]);
      return {revision,retained,files:[...selected].sort()};
    }finally{
      for(const p of [scratch+'.lock',scratch])if(existsSync(p))unlinkSync(p);
    }
  };
  return reviewWork||candidate?prepareEdition():withLibraryLock(root,prepareEdition);
}

export function libraryPublicationRef(branch) {
  // A new work branch must use a fully qualified refs/heads destination.
  // Refuse unexpected names rather than relying on Git's destination guessing.
  if (typeof branch !== 'string' || !/^(?:main|work\/[a-z0-9][a-z0-9-]{0,63})$/.test(branch))
    throw Error('ARTIFACT_LIBRARY_PUBLISH_BRANCH_INVALID: '+String(branch));
  return 'refs/heads/'+branch;
}

export function assertExpectedLibraryRevision({ expectedRevision, expectedBranch, branch, head, remote }) {
  validateExpectedBranch(expectedBranch);
  if (expectedBranch !== undefined && branch !== expectedBranch) throw Error('Library checkout branch differs from expected branch.');
  validateExpectedLibraryRevision(expectedRevision);
  if (expectedRevision === undefined) return;
  if (head !== expectedRevision) throw Error('Library checkout HEAD differs from the expected revision; regenerate against the latest data before storing.');
  if (remote !== expectedRevision) throw Error(`Library remote ${expectedBranch || 'work/active'} differs from the expected revision; regenerate against the latest data before storing.`);
}

export function storeLibraryData({ root = defaultRoot, push = false, prefixes = null, removePaths = [], expectedRevision, expectedBranch, expectedAppBranch, readPreviousCountry,readPreviousSource,retirement=null,worldRetirementFiles=null,materialized,verifyRemoteBytes=false } = {}) {
  if(['existing-colombian-territories','split-us-minor-outlying-islands',...Object.keys(INDEPENDENT_WORLD_RETIREMENT_IDS)].includes(retirement?.kind))
    throw Error('Use --store-local-retirement for the paired archive transition');
  validateExpectedLibraryRevision(expectedRevision);
  if(retirement?.kind==='mixed-current-identity-retirement'){assertVerifiedScopedWorldRetirement(worldRetirementFiles);}else if(worldRetirementFiles)throw Error('Scoped world retirement token requires mixed retirement');
  validateExpectedBranch(expectedBranch);
  if (!prefixes?.length) throw Error("Storage requires explicit library prefixes.");
  if (verifyRemoteBytes && (!push||expectedBranch!=='work/active'||expectedAppBranch!=='work/active'||!expectedRevision
    ||removePaths.length||prefixes.some(path=>!path.startsWith('assets/data/'))))
    throw Error('Remote byte verification requires an exact runtime work/active publication scope');
  for (const path of prefixes) if (path === 'reports' || path.startsWith('reports/')) assertReportSubject(root, path);
  return withLibraryLock(root, () => storeOwnedLibraryData({ root, push, prefixes, removePaths, expectedRevision, expectedBranch, expectedAppBranch, readPreviousCountry,readPreviousSource,retirement,worldRetirementFiles,materialized,verifyRemoteBytes }));
}

/** Publish selected stored runtime bytes without exporting unrelated local history. */
function verifyRemoteRuntimeResources(input){
 const script=`import {createHash} from 'node:crypto';
 const parts=[];for await(const chunk of process.stdin)parts.push(chunk);
 const input=JSON.parse(Buffer.concat(parts)),queue=input.resources.slice();let done=0;
 await Promise.all(Array.from({length:4},async()=>{while(queue.length){const spec=queue.shift();let failure;
  for(let attempt=0;attempt<3;attempt++){try{
   const response=await fetch('https://raw.githubusercontent.com/'+input.repository+'/'+input.revision+'/'+spec.path,{cache:'no-store',signal:AbortSignal.timeout(60000)});
   if(!response.ok)throw Error('Remote archive HTTP '+response.status+': '+spec.path);
   const bytes=Buffer.from(await response.arrayBuffer());
   const oid=createHash('sha1').update(Buffer.from('blob '+bytes.length+'\\0')).update(bytes).digest('hex');
   if(bytes.length!==spec.bytes||oid!==spec.oid)throw Error('Remote archive byte mismatch: '+spec.path);
   failure=null;break;
  }catch(error){failure=error;if(attempt<2)await new Promise(resolve=>setTimeout(resolve,3000));}}
  if(failure)throw failure;done++;if(done%16===0||done===input.resources.length)console.log('Remote runtime objects verified: '+done+'/'+input.resources.length);
 }}));`;
 execFileSync(process.execPath,['--input-type=module','-e',script],{input:JSON.stringify(input),stdio:['pipe','inherit','inherit']});
}

const viewerPinPath='config/library-data.json';
const publisherIdentity=['-c','user.name=Pando library publisher','-c','user.email=library-publisher@users.noreply.github.com'];
const publicationHead=(root,ref)=>git(root,['ls-remote','--exit-code','origin',ref]).split(/\s+/)[0];

function viewerPublicationState(root,ref){
 const head=git(root,['rev-parse','HEAD']);
 if(git(root,['symbolic-ref','HEAD'])!==ref||git(root,['status','--porcelain','--',viewerPinPath]))
  throw Error('Work edition publication requires a clean Viewer data pin on work/active');
 const remote=publicationHead(root,ref);
 if(head!==remote){
  git(root,['fetch','--no-tags','origin',ref]);
  if(git(root,['rev-list','--parents','-n','1',remote])!==remote+' '+head
    ||git(root,['diff','--name-only',head,remote])!==viewerPinPath)
   throw Error('Viewer work/active differs from origin outside a pending data pin; reconcile the branches first');
 }
 return {head,remote};
}

function connectPublishedViewer(root,ref,start,config,revision,assertDataHead){
 const pin={...config,revision};
 let viewerRevision=start.remote;
 if(start.remote===start.head&&config.revision!==revision){
  const scratch=resolve(root,'.library-data','viewer-pin-'+randomUUID()+'.index');
  const env={...process.env,GIT_INDEX_FILE:scratch,GIT_NO_LAZY_FETCH:'1'};
  const run=(args,input)=>execFileSync('git',[...gitOptions,...args],{cwd:root,env,input,encoding:'utf8',stdio:'pipe'}).trim();
  try{
   run(['read-tree',start.head]);
   const oid=run(['hash-object','-w','--stdin'],JSON.stringify(pin,null,2)+'\n');
   run(['update-index','--cacheinfo','100644,'+oid+','+viewerPinPath]);
   const tree=run(['write-tree']);
   viewerRevision=run([...publisherIdentity,'commit-tree',tree,'-p',start.head,'-m','Pin map edition '+revision]);
  }finally{
   for(const path of [scratch+'.lock',scratch])if(existsSync(path))unlinkSync(path);
  }
 }
 const assertLocalViewer=()=>{
  if(git(root,['rev-parse','HEAD'])!==start.head||git(root,['symbolic-ref','HEAD'])!==ref
    ||git(root,['status','--porcelain','--',viewerPinPath]))
   throw Error('Viewer work/active or its pin changed during publication');
 };
 assertLocalViewer();
 if(publicationHead(root,ref)!==start.remote)throw Error('Remote Viewer work/active changed during publication');
 assertDataHead();
 if(viewerRevision!==start.remote)git(root,['push','origin',viewerRevision+':'+ref]);
 if(publicationHead(root,ref)!==viewerRevision)throw Error('Remote Viewer pin verification failed');
 if(viewerRevision!==start.head){
  assertLocalViewer();
  git(root,['merge','--ff-only',viewerRevision]);
 }
 if(git(root,['rev-parse','HEAD'])!==viewerRevision||!isDeepStrictEqual(libraryConfig(root),pin))
  throw Error('Local Viewer pin verification failed');
 assertDataHead();
 return viewerRevision;
}

export function publishLibraryRuntime({root=defaultRoot,prefixes,expectedRemote,sourceRevision,branch='main',updateAppPin=true,connectViewer=false,verifyRemote=verifyRemoteRuntimeResources}={}){
 validateExpectedBranch(branch);
 validateExpectedLibraryRevision(sourceRevision);
 validateExpectedLibraryRevision(expectedRemote);
 if(connectViewer&&(branch!=='work/active'||!sourceRevision))
  throw Error('Connecting the Viewer requires an explicit stored work/active edition');
 if((!connectViewer&&!expectedRemote)||!Array.isArray(prefixes)||!prefixes.length
   ||prefixes.some(path=>!/^assets\/data\/[A-Za-z0-9._/-]+$/.test(path)||path.split('/').some(part=>!part||part==='.'||part==='..')))
  throw Error('Runtime publication requires explicit data prefixes and an expected remote revision');
 return withLibraryLock(root,()=>{
  const shared=librarySharedCheckout(root),config=libraryConfig(root),source=sourceRevision??config.revision,head=git(shared,['rev-parse','HEAD']);
  const workPublication=branch==='work/active';
  if(workPublication&&(git(root,['branch','--show-current'])!==branch||!sourceRevision))
   throw Error('Work branch publication requires the Viewer work branch and an explicit stored edition');
  // Main publication uses a scratch index and a receipt with the original tree.
  // Filter tracked edits here. Thousands of individual asset paths can exceed
  // the Windows process command line limit before Git checks the first one.
  const selectedPaths=new Set(prefixes);
  const included=path=>{
    for(let end=path.length;end>0;end=path.lastIndexOf('/',end-1)){
      if(selectedPaths.has(path.slice(0,end)))return true;
    }
    return false;
  };
  if(git(shared,['branch','--show-current'])!=='main'
   ||(!workPublication&&(git(shared,['diff','--cached','--name-only','--'])
    ||git(shared,['diff','--name-only','--no-renames','-z','--','archive/index.json','assets/data'])
      .split('\0').some(path=>path==='archive/index.json'||included(path)))))
   throw Error('Preserve library source work before runtime publication');
  if(libraryWriteLeases(shared).some(lease=>lease.alive&&lease.prefixes.some(a=>prefixes.some(b=>scopesOverlap(a,b)))))throw Error('Runtime publication overlaps an active writer');
  const ref=libraryPublicationRef(branch);
  const remote=()=>publicationHead(shared,ref);
  const dataStart=remote();
  const parents=workPublication?git(shared,['rev-list','--parents','-n','1',source]).split(/\s+/).slice(1):[];
  const baselineRevision=expectedRemote??parents[0];
  const directCandidate=parents.length===1&&parents[0]===baselineRevision;
  if(connectViewer&&!directCandidate)
   throw Error('The work branch candidate must name its publication baseline as its sole parent');
  if(dataStart!==baselineRevision){
    const canRetry=connectViewer||(workPublication&&!updateAppPin&&directCandidate);
    if(canRetry)git(shared,['fetch','--no-tags','origin',ref]);
    if(!canRetry||git(shared,['rev-list','--parents','-n','1',dataStart])!==dataStart+' '+baselineRevision)
    throw Error('Runtime publication remote '+branch+' advanced; preserve both revisions and retry');
  }
  const viewerStart=connectViewer?viewerPublicationState(root,ref):null;
  if(workPublication&&(connectViewer||updateAppPin)&&config.revision!==dataStart)
   git(shared,['merge-base','--is-ancestor',config.revision,baselineRevision]);
  const baseline=JSON.parse(git(shared,['show',baselineRevision+':archive/index.json'],{allowFetch:true}));
  const candidate=JSON.parse(git(shared,['show',source+':archive/index.json']));
  if(workPublication&&included(builtinIndexPath))assertModernFreeze(shared,
    ()=>JSON.parse(decodeArchiveEntry(shared,baseline.files[builtinIndexPath],baselineRevision)),
    ()=>JSON.parse(decodeArchiveEntry(shared,candidate.files[builtinIndexPath],source)));
  checkBuiltinPublication({baseline,candidate,included,read:path=>{
    const selected=included(path),entry=(selected?candidate:baseline).files[path];
    if(!entry)throw Error('Publication is missing '+path);
    return decodeArchiveEntry(shared,entry,selected?source:baselineRevision);
  }});
  for(const path of new Set([...Object.keys(baseline.files),...Object.keys(candidate.files)])){
   if(!path.startsWith('assets/data/')||included(path))continue;
   const a=baseline.files[path],b=candidate.files[path];
   if(a?.sha256!==b?.sha256||a?.bytes!==b?.bytes)throw Error('Unselected runtime differs from remote '+branch+': '+path);
  }
  const selected=Object.entries(candidate.files).filter(([path])=>included(path));
  const removed=Object.keys(baseline.files).filter(path=>included(path)&&!candidate.files[path]);
  if(!selected.length&&!removed.length)throw Error('Runtime publication selected no stored assets');
  const protectedPaths=new Set(Object.entries(baseline.files).filter(([path])=>!included(path)).flatMap(([,entry])=>archiveStoredResources(entry).map(spec=>spec.stored)));
  const scratch=resolve(shared,'.pando-store','runtime-publication-'+randomUUID()+'.index');mkdirSync(dirname(scratch),{recursive:true});
  const env={...process.env,GIT_INDEX_FILE:scratch,GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0'};
  const run=(args,input)=>execFileSync('git',[...gitOptions,...args],{cwd:shared,env,input,encoding:'utf8',stdio:'pipe',maxBuffer:32*1024*1024}).trim();
  const resources=new Map(),files={...baseline.files};
  try{
   run(['read-tree',baselineRevision]);
   for(const path of removed)delete files[path];
   // Read selected immutable blobs in bounded batches. Large arc editions
   // should not need three separate Git processes per resource on Windows.
   const stored=new Set(),batch=new Map();
   let batchBytes=0;
   const verifyBatch=()=>{
    if(batch.size)decodeArchiveEntries(shared,batch,source);
    batch.clear();batchBytes=0;
   };
   for(const [path,entry]of selected){
    if(batchBytes+entry.bytes>32*1024*1024)verifyBatch();
    batch.set(path,entry);batchBytes+=entry.bytes;
    files[path]=entry;
    for(const spec of archiveStoredResources(entry))stored.add(spec.stored);
   }
   verifyBatch();
   const paths=[...stored],sizes=new Map();
   if(paths.length){
    const headers=run(['cat-file','--batch-check'],paths.map(path=>source+':'+path+'\n').join('')).split('\n');
    for(const [i,path]of paths.entries()){
     const match=/^([0-9a-f]{40}) blob (\d+)$/.exec(headers[i]);
     if(!match)throw Error('Missing publication resource: '+path);
     const oid=match[1],size=Number(match[2]);
     if(size>90*1024*1024)throw Error('Runtime archive object exceeds publication size bound: '+path);
     if(protectedPaths.has(path)&&git(shared,['rev-parse',baselineRevision+':'+path])!==oid)throw Error('Stored path collision with unselected original: '+path);
     resources.set(path,oid);sizes.set(path,size);
    }
   }
   const assembledArchive={...baseline,sourceRevision:candidate.sourceRevision,files};
   if(candidate.sourceRevision===undefined)delete assembledArchive.sourceRevision;
   if(dataStart===source&&dataStart!==baselineRevision&&isDeepStrictEqual(assembledArchive,candidate)){
    // A review can publish the same archive entries with compact JSON. Use
    // the immutable remote archive bytes on retry; the complete tree still
    // has to match after the selected data resources are reconstructed.
    const oid=run(['rev-parse',source+':archive/index.json']);
    resources.set('archive/index.json',oid);
    sizes.set('archive/index.json',Number(run(['cat-file','-s',oid])));
   }else{
    const bytes=Buffer.from(JSON.stringify(assembledArchive,null,2)+'\n');
    resources.set('archive/index.json',run(['hash-object','-w','--stdin'],bytes));
    sizes.set('archive/index.json',bytes.length);
   }
   // A removed transfer may share its underlying bytes with another edition
   // entry. Only unlink direct or content-addressed data with no consumer.
   const retired=new Set();
   for(const path of retiredFaceFiles(shared,baselineRevision,new Set(removed),protectedPaths)){
     if(!stored.has(path))retired.add(path);
   }
   for(const path of removed){
    const entry=baseline.files[path];
    if(entry.stored!==path&&(entry.encoding==='gzip-chunks'||entry.stored!==libraryStoragePath(path,entry)))continue;
    if(!protectedPaths.has(entry.stored)&&!stored.has(entry.stored))retired.add(entry.stored);
   }
   const deletions=[...retired].map(path=>`0 ${'0'.repeat(40)}\t${path}\0`);
   run(['update-index','-z','--index-info'],deletions.concat([...resources].map(([path,oid])=>`100644 ${oid}\t${path}\0`)).join(''));
   const tree=run(['write-tree','--missing-ok']),previousTree=git(shared,['rev-parse',baselineRevision+'^{tree}']);
   if(workPublication&&tree!==previousTree){
    if(parents.length!==1||parents[0]!==baselineRevision)
     throw Error('The work branch candidate must name the expected remote revision as its sole parent');
   }
   let revision=baselineRevision;
   if(dataStart!==baselineRevision){
    if(git(shared,['rev-parse',dataStart+'^{tree}'],{allowFetch:true})!==tree)
     throw Error('The newer remote work edition differs from this publication; reconcile the selected changes');
    revision=dataStart;
   }else if(tree!==previousTree){
    revision=run([...publisherIdentity,'commit-tree',tree,'-p',baselineRevision,'-m','Publish selected runtime assets']);
   }
   if(viewerStart&&viewerStart.head!==viewerStart.remote
      &&!isDeepStrictEqual(JSON.parse(git(root,['show',viewerStart.remote+':'+viewerPinPath])),{...config,revision}))
    throw Error('The remote Viewer pin points to a different edition');
   if(remote()!==dataStart)throw Error('Runtime publication remote '+branch+' changed before push');
   if(revision!==dataStart)run(['push','origin',revision+':'+ref]);
   const assertDataHead=()=>{
    if(remote()!==revision)throw Error('Runtime publication remote revision verification failed');
   };
   assertDataHead();
   verifyRemote({repository:config.repository,revision,resources:[...resources].map(([path,oid])=>({path,oid,bytes:sizes.get(path)}))});
   if(remote()!==revision)throw Error('Runtime publication remote advanced during byte verification');
   // Record ancestry only: source/report editions remain independent of this
   // scoped remote tree. Never push this local receipt or the source HEAD.
   let receipt=null;
   if(!workPublication){
    let recorded=false;try{run(['merge-base','--is-ancestor',revision,head]);recorded=true;}catch(error){if(error.status!==1)throw error;}
    receipt=recorded?head:run(['-c','user.name=Pando library publisher','-c','user.email=library-publisher@users.noreply.github.com','commit-tree',git(shared,['rev-parse',head+'^{tree}']),'-p',head,'-p',revision,'-m','Record scoped runtime publication '+revision]);
    if(!recorded)run(['update-ref','refs/heads/main',receipt,head]);
   }
   let viewerRevision;
   if(connectViewer){
    try{viewerRevision=connectPublishedViewer(root,ref,viewerStart,config,revision,assertDataHead);}
    catch(error){throw Error('Map edition '+revision+' is published. Viewer connection is incomplete; retry the same publication. '+error.message,{cause:error});}
   }else if(updateAppPin){
    if(workPublication&&(git(root,['branch','--show-current'])!==branch||!isDeepStrictEqual(libraryConfig(root),config)))
     throw Error('Viewer branch or data pin changed during work branch publication');
    writeFileSync(resolve(root,'config/library-data.json'),JSON.stringify({...config,revision},null,2)+'\n');
   }
   return {revision,parent:baselineRevision,sourceRevision:source,localReceipt:receipt,paths:selected.map(([path])=>path),removed,storedObjects:resources.size-1,...(connectViewer?{viewerRevision}:{})};
  }finally{for(const path of [scratch+'.lock',scratch])if(existsSync(path))unlinkSync(path);}
 });
}

export function recordReportOwner(root, source, paths, owner = libraryOwnerId(root)) {
  const shared = librarySharedCheckout(root), registry = reportRegistry(root);
  const previous = registry.owners[owner]?.revision || source;
  let revision = source;
  if (previous !== source) {
    const selected = new Set(paths), included = path => selected.has(path);
    const before = JSON.parse(git(shared, ['show', `${previous}:archive/index.json`]));
    const after = JSON.parse(git(shared, ['show', `${source}:archive/index.json`]));
    const files = Object.fromEntries(Object.entries(before.files).filter(([path]) => !included(path)));
    for (const [path, entry] of Object.entries(after.files)) if (included(path)) files[path] = entry;
    const bytes = Buffer.from(JSON.stringify({ ...before, reportLayout: after.reportLayout || before.reportLayout, files }) + '\n');
    const oid = execFileSync('git', [...gitOptions, 'hash-object', '-w', '--stdin'], { cwd: shared, input: bytes, encoding: 'utf8' }).trim();
    const scratch = resolve(shared, '.pando-store/report-owner.index'), env = { ...process.env, GIT_INDEX_FILE: scratch, GIT_NO_LAZY_FETCH: '1' };
    mkdirSync(dirname(scratch), { recursive: true });
    const indexGit = args => execFileSync('git', [...gitOptions, ...args], { cwd: shared, env, encoding: 'utf8', stdio: 'pipe' }).trim();
    try {
      indexGit(['read-tree', previous]);
      const removed = organizationTree(shared, previous).filter(item => included(item.path)).map(item => `0 ${'0'.repeat(40)}\t${item.path}\0`);
      const added = organizationTree(shared, source).filter(item => included(item.path)).map(item => `${item.mode} ${item.oid}\t${item.path}\0`);
      execFileSync('git', [...gitOptions, 'update-index', '-z', '--index-info'], { cwd: shared, env, input: [...removed, ...added, `100644 ${oid}\tarchive/index.json\0`].join(''), stdio: 'pipe' });
      // Untouched entries come from the existing owner tree and may be promised
      // remote blobs. The selected report originals were stored in source.
      const tree = indexGit(['write-tree', '--missing-ok']);
      revision = tree === git(shared, ['rev-parse', `${previous}^{tree}`]) ? previous : git(shared, ['-c', 'user.name=Pando library publisher', '-c', 'user.email=library-publisher@users.noreply.github.com', 'commit-tree', tree, '-p', previous, '-m', 'Record selected report editions']);
    } finally { if (existsSync(scratch)) unlinkSync(scratch); }
  }
  git(shared, ['update-ref', `refs/pando/reports/${owner}`, revision]);
  registry.owners[owner] = { revision }; writeReportRegistry(root, registry);
}

export function assertMixedRetirementWorldPairing({plan,files,prefixes,removePaths,archived,readNew}){
 if(!plan?.mixed||!plan.verifiedRuntimeCountries||!plan.verifiedRuntimeFiles)throw Error('Territorial retirement: verified mixed runtime plan required');const proof=assertVerifiedScopedWorldRetirement(files),hash=b=>createHash('sha256').update(b).digest('hex');
 if(archived.files['assets/data/world/current.json']?.sha256!==proof.baselineWorldSha256||archived.files[retirementWorldPath]?.sha256!==proof.baselineCurrentWorldSha256)throw Error('Territorial retirement: world baseline differs from pinned archive');for(const r of proof.baselineAssets)if(archived.files[r.path]?.sha256!==r.sha256||archived.files[r.path]?.bytes!==r.bytes)throw Error('Territorial retirement: world asset baseline differs from pinned archive');
 const additions={};for(const [id,n]of Object.entries({VNM:4,PHL:4,CHN:1,TWN:1})){const c=plan.verifiedRuntimeCountries.get(id),b=c.sourceBindings.find(b=>b.validTo===null),g=c.geometries.find(g=>g.id===b.geometryRef.id&&g.version===b.geometryRef.version).geojson;additions[id]=g.coordinates.slice(-n);}if(hash(JSON.stringify(Object.fromEntries(Object.entries(additions).sort(([a],[b])=>a.localeCompare(b)))))!==proof.canonicalAdditionsSha256)throw Error('Territorial retirement: world additions differ from verified source-exact components');
 const expected=new Set([...plan.removePaths,'assets/data/territorial-entities/generated/v2/index.json','assets/data/territorial-entities/source/views/world.json',retirementDisplayPath,retirementWorldPath,'assets/data/builtin-world/generated/v1/index.json','assets/data/builtin-world/generated/v1/coverage-report.json',...proof.files.map(r=>r.path),...[...plan.verifiedRuntimeFiles.keys()].map(p=>'assets/data/builtin-world/generated/v1/'+p),...[...plan.metadataUpdates.values()].flatMap(r=>['assets/data/territorial-entities/source/countries/'+r.entityId.replace(':','-')+'.json','assets/data/territorial-entities/generated/v2/'+r.nextEntry.file])]);
 if(!isDeepStrictEqual([...expected].sort(),[...prefixes].sort())||!isDeepStrictEqual([...plan.removePaths].sort(),[...removePaths].sort()))throw Error('Territorial retirement: exact paired source/runtime/world scopes required');
 for(const r of proof.files){const bytes=readNew(r.path);if(!Buffer.isBuffer(bytes)||bytes.length!==r.bytes||hash(bytes)!==r.sha256)throw Error('Territorial retirement: world output differs from verified producer');}for(const [p,b]of plan.verifiedRuntimeFiles)if(!readNew('assets/data/builtin-world/generated/v1/'+p).equals(b))throw Error('Territorial retirement: runtime output bytes differ from verified producer');return proof;
}

export function assertTerritorialStorageScope(prefixes,libraryIndex,previousIndex,{readLineage,readSourceDescriptor,retirement=null,displayPolicy,worldView,readRecovery,removePaths=[],pathExists}={}) {
  let retirementPlan=null;
  if(retirement){
    const plan=assertTerritorialRetirement({manifest:retirement,previousIndex,index:libraryIndex,displayPolicy,readRecovery});
    if(JSON.stringify(worldView)!==JSON.stringify(plan.index.views[0]))throw Error('Territorial retirement requires the exact paired world view source');
    const paired=[...plan.removePaths,'assets/data/territorial-entities/generated/v2/index.json','assets/data/territorial-entities/source/views/world.json',retirementDisplayPath,retirementWorldPath,
      'assets/data/builtin-world/generated/v1/index.json','assets/data/builtin-world/generated/v1/coverage-report.json',...[...plan.metadataUpdates.values()].flatMap(row=>['assets/data/territorial-entities/source/countries/'+row.entityId.replace(':','-')+'.json','assets/data/territorial-entities/generated/v2/'+row.nextEntry.file])];
    if(paired.some(path=>!prefixes.includes(path))||plan.removePaths.some(path=>!removePaths.includes(path))
      ||removePaths.some(path=>path.startsWith('assets/data/territorial-entities/')&&!plan.removePaths.includes(path)))
      throw Error('Territorial retirement requires exact paired paths and explicit removals');
    if(typeof pathExists!=='function'||plan.removePaths.some(path=>pathExists(path)))throw Error('Territorial retirement requires removed active source, lineage and chunk files');
    prefixes=prefixes.filter(path=>!plan.removePaths.includes(path));
    // Authored-but-unpublished source changes are still changes against storage's
    // pin, even though the retirement producer preserves their staged hashes.
    previousIndex={...plan.index,entities:previousIndex.entities.filter(row=>!plan.sourceIds.has(row.entityId))};retirementPlan=plan;
  }
  const base='assets/data/territorial-entities',included=path=>prefixes.some(prefix=>path===prefix||path.startsWith(prefix+'/'));
  if(included(base)){if(retirement)throw Error("Territorial retirement requires bounded file scopes");return;}
  if(!included(base+'/generated/v2/index.json'))throw Error('Scoped territorial storage requires the paired index');
  const previous=new Map(previousIndex.entities.map(row=>[row.entityId,row])),next=new Map(libraryIndex.entities.map(row=>[row.entityId,row]));
  if(next.size!==libraryIndex.entities.length||[...previous.keys()].some(id=>!next.has(id)))throw Error('Scoped territorial storage cannot remove or duplicate catalog membership');
  const additions=libraryIndex.entities.filter(row=>!previous.has(row.entityId));
  for(const entry of libraryIndex.entities)if(previous.get(entry.entityId)?.sha256!==entry.sha256) {
    if(!included(base+'/generated/v2/'+entry.file)||!included(base+'/source/countries/'+entry.entityId.replace(':','-')+'.json'))
      throw Error('Scoped territorial storage requires source, chunk and index together: '+entry.entityId);
  }
  const oldLineages=new Map((previousIndex.lineages||[]).map(row=>[row.lineageId,row])),lineages=new Map((libraryIndex.lineages||[]).map(row=>[row.lineageId,row]));
  const lineageChanged=JSON.stringify(libraryIndex.lineages||[])!==JSON.stringify(previousIndex.lineages||[]);
  if(additions.length||lineageChanged){
    if(lineages.size!==(libraryIndex.lineages||[]).length||[...oldLineages.keys()].some(id=>!lineages.has(id)))throw Error('Scoped registration cannot remove or duplicate a lineage');
    const members=new Set();
    for(const lineage of lineages.values()){
      if(!Array.isArray(lineage.entityRefs)||!lineage.entityRefs.length)throw Error('Scoped registration requires lineage membership');
      for(const id of lineage.entityRefs){if(members.has(id)||next.get(id)?.lineageId!==lineage.lineageId)throw Error('Invalid scoped lineage membership: '+id);members.add(id);}
      const old=oldLineages.get(lineage.lineageId);
      if(old&&(old.entityRefs.some(id=>!lineage.entityRefs.includes(id))||JSON.stringify({...old,entityRefs:[]})!==JSON.stringify({...lineage,entityRefs:[]})))throw Error('Scoped registration must preserve existing lineage metadata and members');
      if(JSON.stringify(old)!==JSON.stringify(lineage)){
        if(!included(base+'/source/lineages/'+lineage.lineageId+'.json')||typeof readLineage!=='function'||JSON.stringify(readLineage(lineage.lineageId))!==JSON.stringify(lineage))throw Error('Scoped registration requires the exact paired lineage source: '+lineage.lineageId);
      }
    }
    if(members.size!==next.size)throw Error('Scoped registration has orphan lineage members');
  }
  if(JSON.stringify(libraryIndex.snapshots||[])!==JSON.stringify(previousIndex.snapshots||[]))throw Error('Scoped registration cannot change reference snapshots');
  if(JSON.stringify(libraryIndex.views||[])!==JSON.stringify(previousIndex.views||[])&&!included(base+'/source/views/world.json'))throw Error('Scoped territorial storage requires paired world view source');
  for(const prefix of prefixes.filter(path=>path.startsWith(base+'/source/'))) {
    if(prefix===base+'/source/views/world.json'){
      if(!Array.isArray(libraryIndex.views)||libraryIndex.views.length!==1||libraryIndex.views[0].id!=='world:catalog')throw Error('Scoped territorial storage requires a supported world view');
      continue;
    }
    if(prefix.startsWith(base+'/source/lineages/')){
      const lineage=[...lineages.values()].find(row=>prefix===base+'/source/lineages/'+row.lineageId+'.json');
      if(!lineage||typeof readLineage!=='function'||JSON.stringify(readLineage(lineage.lineageId))!==JSON.stringify(lineage))throw Error('Scoped registration requires an exact lineage source');
      continue;
    }
    if(prefix.startsWith(base+'/source/geometries/')){
      const referenced=typeof readSourceDescriptor==='function'&&libraryIndex.entities.some(row=>{
        const p=base+'/source/countries/'+row.entityId.replace(':','-')+'.json';
        return included(p)&&readSourceDescriptor(p).geometryVersions.some(v=>base+'/source/'+v.geometryResource.file===prefix);
      });
      if(!referenced)throw Error('Scoped territorial storage requires a referenced source geometry');
      continue;
    }
    const entry=libraryIndex.entities.find(row=>prefix===base+'/source/countries/'+row.entityId.replace(':','-')+'.json');
    if(!entry||!included(base+'/generated/v2/'+entry.file))throw Error('Scoped territorial storage requires explicit paired source files');
  }
  return retirementPlan;
}

export function libraryWriteGitEnvironment(token, base = process.env) {
  if (!token) return base;
  const raw = base.GIT_CONFIG_COUNT ?? '0';
  if (!/^(0|[1-9][0-9]*)$/.test(raw) || Number(raw) > 1024) throw Error('Invalid inherited Git configuration count');
  const count = Number(raw);
  return { ...base, GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: 'http.https://github.com/.extraheader', [`GIT_CONFIG_VALUE_${count}`]: '',
    [`GIT_CONFIG_KEY_${count + 1}`]: 'http.https://github.com/.extraheader',
    [`GIT_CONFIG_VALUE_${count + 1}`]: `AUTHORIZATION: basic ${Buffer.from('x-access-token:' + token).toString('base64')}` };
}

export function runtimeStoreIndex(pinned, current) {
  return { ...pinned, files: {
    ...Object.fromEntries(Object.entries(pinned.files).filter(([path]) => !path.startsWith('reports/'))
      .map(([path, entry]) => [path, preserveClassifiedStorage(path, entry, current.files[path])])),
    ...Object.fromEntries(Object.entries(current.files).filter(([path]) => path.startsWith('reports/'))),
  } };
}

export function storeOwnedLibraryData({ root, push, prefixes, removePaths, reportData, expectedRevision, expectedBranch, expectedAppBranch, readPreviousCountry,readPreviousSource,retirement,worldRetirementFiles,materialized: explicitView,verifyRemoteBytes=false }) {
  if (expectedAppBranch !== undefined &&
      (expectedAppBranch !== 'work/active' || expectedBranch !== 'work/active' || expectedRevision === undefined)) {
    throw Error('Invalid application/library publication pair.');
  }
  const publicationBranch=reportData?'main':git(root,['symbolic-ref','--short','HEAD']);
  if(!publicationBranch)throw Error('Runtime publication requires an explicit application branch.');
  const pairedAppBranch = expectedAppBranch ?? expectedBranch;
  if (pairedAppBranch !== undefined && publicationBranch !== pairedAppBranch) throw Error('Application publication branch differs from expected branch.');
  if (push && publicationBranch === 'work/active' && expectedAppBranch !== publicationBranch) throw Error('Shared work branch requires an explicit scoped library publication.');
  const dataBranch = expectedBranch ?? publicationBranch;
  // Store the owner's current write view. Preparing a different view here can
  // hide unpublished outputs, and absence from a view never means deletion.
  if (reportData && explicitView !== undefined) throw Error('Report storage cannot select a runtime view');
  const materialized = explicitView === undefined ? libraryMaterializedRoot(root) : ownedMaterializedView(root, explicitView);
  let data = reportData;
  if (!data && existsSync(resolve(materialized, '.complete'))) {
    const record = JSON.parse(readFileSync(resolve(materialized, '.cache-owner.json'), 'utf8'));
    if (record.schema !== 'pando-shared-runtime-v1' || record.owner !== libraryOwnerId(root)) throw Error('Unexpected library storage view ownership');
    data = { checkout: libraryCheckout(root), materialized };
  }
  data ||= prepareOwnedLibraryData({ root, fetch: true,
    purpose: prefixes.every(path => path.startsWith('reports/')) ? 'reports' : 'gis', prefixes });
  if (expectedRevision !== undefined) {
    // Check after preparation/fetch and before mutating archived data. A later
    // concurrent publication is still rejected by the normal non-force push.
    const token = process.env.PANDOLAB_LIBRARY_WRITE_TOKEN;
    const env = libraryWriteGitEnvironment(token);
    const remote = execFileSync('git', [...gitOptions, 'ls-remote', '--exit-code', 'origin', `refs/heads/${expectedBranch || 'work/active'}`], { cwd: data.checkout, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\s+/)[0];
    assertExpectedLibraryRevision({ expectedRevision, expectedBranch, branch: git(data.checkout, ['branch', '--show-current']), head: git(data.checkout, ['rev-parse', 'HEAD']), remote });
  }
  if (libraryWriteLeases(librarySharedCheckout(root)).some(lease => lease.alive && lease.owner === libraryOwnerId(root) && lease.prefixes.some(a => prefixes.some(b => scopesOverlap(a, b))))) throw Error('Finish the active library write lease before storing this scope');
  if (git(data.checkout, ['status', '--porcelain'])) throw Error('Preserve existing data checkout edits before storing library material.');
  if (prefixes && (!Array.isArray(prefixes) || !prefixes.length || prefixes.some(path =>
    typeof path !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(part => part === '..' || part === '.')
      || !libraryConfig(root).mounts.some(mount => path === mount || path.startsWith(mount + '/'))))) throw Error('Invalid library storage prefixes.');
  const included = path => !prefixes || prefixes.some(prefix => path === prefix || path.startsWith(prefix + '/'));
  const traversable = path => included(path) || prefixes.some(prefix => prefix.startsWith(path + '/'));
  const pinnedRevision=libraryConfig(root).revision;
  const archived=JSON.parse(git(data.checkout,['show',pinnedRevision+':archive/index.json'],{allowFetch:true}));
  const oldBytes=p=>{const entry=archived.files[p];if(!entry)throw Error('Missing pinned source: '+p);return decodeArchiveEntry(data.checkout,entry,pinnedRevision,{fetch:true});};
  const newBytes=p=>included(p)&&data.materialized&&existsSync(resolve(data.materialized,p))?readFileSync(resolve(data.materialized,p)):oldBytes(p);
  let retirementEvidenceRevision,retirementEvidenceIndex;let retirementReadRecovery;
  if(retirement?.kind==='mixed-current-identity-retirement'){
    retirementEvidenceRevision=git(data.checkout,['rev-parse','HEAD']);retirementEvidenceIndex=JSON.parse(git(data.checkout,['show',retirementEvidenceRevision+':archive/index.json']));git(data.checkout,['merge-base','--is-ancestor',pinnedRevision,retirementEvidenceRevision]);
    const table=index=>Object.entries(index.files).filter(([p])=>p.startsWith('assets/data/')).map(([p,e])=>[p,e.sha256,e.bytes]).sort(([a],[b])=>a.localeCompare(b));if(!isDeepStrictEqual(table(archived),table(retirementEvidenceIndex)))throw Error('Territorial retirement: reviewed runtime pin/HEAD asset tables differ');
    retirementReadRecovery=p=>{if(typeof p!=='string'||!p.startsWith('reports/')||p.split('/').some(x=>!x||x==='.'||x==='..')||!retirementEvidenceIndex.files[p])throw Error('Territorial retirement: archived report recovery required');return decodeArchiveEntry(data.checkout,retirementEvidenceIndex.files[p],retirementEvidenceRevision,{fetch:false});};
  }

  const territorial='assets/data/territorial-entities',generated=territorial+'/generated/v2/';
  const decodeSource=(descriptor,read)=>decodeTerritorialSource(descriptor,file=>read(territorial+'/source/'+file));
  const sourceEntity=(p,read)=>decodeSource(JSON.parse(read(p)),read);
  const previousSource=p=>readPreviousSource?readPreviousSource(p,oldBytes):sourceEntity(p,oldBytes);
  const generatedSelected=prefixes.some(p=>p===territorial||p.startsWith(generated)||generated.startsWith(p+'/'));
  let retirementPlan=null;
  if(generatedSelected){
    const libraryIndex=JSON.parse(newBytes(generated+'index.json')),previousIndex=JSON.parse(oldBytes(generated+'index.json'));
    retirementPlan=assertTerritorialStorageScope(prefixes,libraryIndex,previousIndex,{readLineage:id=>JSON.parse(newBytes(territorial+'/source/lineages/'+id+'.json')),readSourceDescriptor:p=>JSON.parse(newBytes(p)),retirement,removePaths,readRecovery:retirementReadRecovery,pathExists:p=>existsSync(resolve(data.materialized,p)),
      ...(retirement?{displayPolicy:JSON.parse(newBytes(retirementDisplayPath)),worldView:JSON.parse(newBytes(territorial+"/source/views/world.json"))}:{})});
  }
  // Source coordinate resources are immutable CAS bytes, not domain admission.
  // Even a resource-only scope must not replace bytes an unchanged descriptor uses.
  if(data.materialized&&traversable(territorial+'/source/geometries'))for(const file of contentFiles(resolve(data.materialized,territorial+'/source/geometries'))){
    const p=territorial+'/source/geometries/'+file.logical;
    if(included(p))assertTerritorialSourceResourceBytes(p,newBytes(p));
  }
  let evidenceRevision=retirementEvidenceRevision,evidenceIndex=retirementEvidenceIndex,sourceSnapshot;
  const ensureEvidenceSnapshot=()=>{
    // Non-source stores and old admission methods never request a source census.
    if(!evidenceIndex){
      evidenceRevision=git(data.checkout,['rev-parse','HEAD']);
      evidenceIndex=JSON.parse(git(data.checkout,['show',evidenceRevision+':archive/index.json']));
    }
  };
  const readSourceEvidence=reference=>{
    ensureEvidenceSnapshot();
    if(!evidenceIndex.files[reference])throw Error('Missing archived source adoption evidence: '+reference);
    return decodeArchiveEntry(data.checkout,evidenceIndex.files[reference],evidenceRevision,{fetch:false});
  };
  const getSourceSnapshot=()=>{
    if(sourceSnapshot)return sourceSnapshot;
    ensureEvidenceSnapshot();
    git(data.checkout,['merge-base','--is-ancestor',pinnedRevision,evidenceRevision]);
    const prefix=territorial+'/source/countries/',paths=index=>Object.keys(index.files).filter(p=>p.startsWith(prefix)).sort(),countryDescriptorPaths=paths(evidenceIndex),pinnedPaths=paths(archived);
    if(JSON.stringify(countryDescriptorPaths)!==JSON.stringify(pinnedPaths))throw Error('Restoration snapshot: source pin/HEAD country sets differ; rebase census');
    for(const p of countryDescriptorPaths){
      if(evidenceIndex.files[p].sha256!==archived.files[p].sha256||evidenceIndex.files[p].bytes!==archived.files[p].bytes)throw Error('Restoration snapshot: source pin/HEAD descriptor differs; rebase census');
      const descriptor=JSON.parse(readSourceEvidence(p));
      for(const v of descriptor.geometryVersions||[]){const resource=territorial+'/source/'+v.geometryResource?.file,a=archived.files[resource],b=evidenceIndex.files[resource];if(!a||!b||a.sha256!==b.sha256||a.bytes!==b.bytes)throw Error('Restoration snapshot: source pin/HEAD referenced resource differs; rebase census');}
    }
    // Initial raw adoption must authenticate its old scope anchor at the source
    // pin, not at a report-only descendant or in mutable local report files.
    const readPinnedEvidence=reference=>{
      if(typeof reference!=='string'||!/^reports\/(?:[\w.-]+\/)*[\w.-]+\.json$/.test(reference)||reference.split('/').some(p=>p==='.'||p==='..'))throw Error('Restoration snapshot: exact pinned report JSON path required');
      const entry=archived.files[reference];
      if(!entry)throw Error('Restoration snapshot: missing pinned report evidence: '+reference);
      return decodeArchiveEntry(data.checkout,entry,pinnedRevision,{fetch:false});
    };
    sourceSnapshot=Object.freeze({archiveRevision:evidenceRevision,sourcePin:pinnedRevision,countryDescriptorPaths:Object.freeze(countryDescriptorPaths),readPinnedEvidence});
    return sourceSnapshot;
  };
  // Editable source may be stored before its derived chunks are regenerated.
  // Validate the selected source itself, without recreating a second authority.
  if(data.materialized&&traversable(territorial+'/source/countries'))for(const file of contentFiles(resolve(data.materialized,territorial+'/source/countries'))){
    const p=territorial+'/source/countries/'+file.logical;
    if(!included(p)||!p.startsWith(territorial+'/source/countries/')||!p.endsWith('.json')||!existsSync(resolve(data.materialized,p)))continue;
    const bytes=newBytes(p);if(contentHash(bytes)===archived.files[p]?.sha256)continue;
    const raw=sourceEntity(p,newBytes);
    if(raw.schemaVersion!==2||typeof raw.entityId!=='string'||!Array.isArray(raw.geometryVersions)
      ||p!==territorial+'/source/countries/'+raw.entityId.replace(':','-')+'.json')throw Error('Source filename identity/schema mismatch');
    const previous=archived.files[p]?previousSource(p):null;
    // Both gates use one fixed archived revision, never mutable report files.
    assertOriginalAuthoringSourceStorageChanges(raw,previous,{prefixes,readEvidence:readSourceEvidence});
    const metadataCorrection=retirementPlan?.mixed&&retirementPlan.metadataUpdates.get(raw.entityId);
    if(metadataCorrection){if(!isDeepStrictEqual(JSON.parse(newBytes(p)),metadataCorrection.afterDescriptor))throw Error('Territorial retirement: source differs from verified metadata-only correction');}
    else assertHistoricalSourceStorageChanges(raw,previous,{prefixes,readEvidence:readSourceEvidence,getSourceSnapshot,
      sourceDataRevision:pinnedRevision,readCandidateDescriptor:path=>JSON.parse(newBytes(path)),readPreviousDescriptor:path=>JSON.parse(oldBytes(path))});
  }
  const reviewScopes=['assets/data/territorial-entities','assets/data/builtin-world'];
  if(prefixes.some(p=>reviewScopes.some(s=>p===s||p.startsWith(s+'/')||s.startsWith(p+'/')))){
    const sourceBase='assets/data/territorial-entities/generated/v2/',countryBase='assets/data/builtin-world/generated/v1/';
    const sourceIndex=JSON.parse(newBytes(sourceBase+'index.json')),previousSourceIndex=JSON.parse(oldBytes(sourceBase+'index.json'));
    const builtinSelected=prefixes.some(p=>p==='assets/data/builtin-world'||p.startsWith('assets/data/builtin-world/')||'assets/data/builtin-world'.startsWith(p+'/'));
    const builtinIndex=builtinSelected?JSON.parse(newBytes(countryBase+'index.json')):{entities:[]},previousBuiltinIndex=builtinSelected?JSON.parse(oldBytes(countryBase+'index.json')):{entities:[]};
    if(builtinSelected)validateBuiltinReadIndex(builtinIndex);
    if(builtinSelected)assertModernFreeze(librarySharedCheckout(root),()=>previousBuiltinIndex,()=>builtinIndex);
    if(retirement){
     if(retirementPlan.mixed){const paths=Object.keys(archived.files).filter(p=>p.startsWith(territorial+'/source/countries/')).sort();if(!isDeepStrictEqual(paths,[...retirementPlan.sourceCensusPaths].sort()))throw Error('Territorial retirement: authoritative source census incomplete');for(const row of retirementPlan.metadataUpdates.values()){const raw=territorial+'/source/countries/'+row.entityId.replace(':','-')+'.json',chunk=sourceBase+row.nextEntry.file;if(!isDeepStrictEqual(JSON.parse(newBytes(raw)),row.afterDescriptor)||contentHash(newBytes(chunk))!==row.afterChunkReceipt.sha256)throw Error('Territorial retirement: actual survivor metadata output differs');}}

     assertBuiltinRetirement({plan:retirementPlan,readRecovery:retirementReadRecovery,previousSourceIndex,sourceIndex,previousIndex:previousBuiltinIndex,index:builtinIndex,
      previousCoverage:JSON.parse(oldBytes(countryBase+'coverage-report.json')),coverage:JSON.parse(newBytes(countryBase+'coverage-report.json')),
      policy:JSON.parse(newBytes('assets/data/historical-world/policy.json')),
      readDescriptor:entry=>JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>newBytes(countryBase+file))))});
     for(const [p,receipt] of retirementPlan.recoveryReceipts)if(archived.files[p]?.sha256!==receipt.sha256)throw Error('Territorial retirement: recovery differs from pinned archive: '+p);
     if(retirementPlan.mixed)assertMixedRetirementWorldPairing({plan:retirementPlan,files:worldRetirementFiles,prefixes,removePaths,archived,readNew:newBytes});
     const world=JSON.parse(newBytes(retirementWorldPath));if(retirementPlan.mixed&&!isDeepStrictEqual(world,verifiedMixedCurrentWorld(retirementPlan,{readRecovery:retirementReadRecovery})))throw Error('Territorial retirement: current-world output differs');const expected=builtinIndex.sourceIdentities.flatMap(row=>row.sourceFeatureIds),actual=world.features?.map(row=>row.id);
     if(world.type!=='FeatureCollection'||!actual||new Set(actual).size!==actual.length||actual.length!==expected.length||expected.some(id=>!actual.includes(id)))throw Error('Territorial retirement: unpaired current-world identities');
    }
    const source=(entry,read)=>{
      const bytes=read(sourceBase+entry.file);
      if(contentHash(bytes)!==entry.sha256)throw Error('Historical source chunk hash mismatch: '+entry.entityId);
      const descriptor=JSON.parse(gunzipSync(bytes));
      if(descriptor.entityId!==entry.entityId)throw Error('Historical source identity mismatch');
      // Pinned chunks with inline geometry already contain the materialized entity.
      if(read===oldBytes&&entry.storageLayout===undefined&&descriptor.storageLayout===undefined)return descriptor;
      return decodeSource(descriptor,read);
    };
    const country=(entry,index,read)=>readBuiltinCountry(entry,index,file=>read(countryBase+file));
    const previousCountry=readPreviousCountry?entry=>readPreviousCountry(entry,previousBuiltinIndex,file=>oldBytes(countryBase+file))
      :entry=>country(entry,previousBuiltinIndex,oldBytes);
    const verifiedMetadata=retirementPlan?.mixed?retirementPlan.metadataUpdates:new Map(),verifiedRuntime=retirementPlan?.mixed?retirementPlan.verifiedRuntimeCountries:new Map();
    const changedRuntimeFile=spec=>{
     const path=countryBase+spec.file;
     return prefixes.some(prefix=>path===prefix||path.startsWith(prefix+'/'))&&contentHash(newBytes(path))!==archived.files[path]?.sha256;
    };
    const countryFileChanged=entry=>[...(entry.parts||[entry]),...(builtinIndex.geometryAssets||[])
     .filter(asset=>(entry.geometryRefs||[]).some(ref=>ref.id===asset.id&&ref.version===asset.version)).flatMap(builtinGeometryFiles)].some(changedRuntimeFile);
    assertHistoricalStorageChanges({prefixes,sourceIndex:{...sourceIndex,entities:sourceIndex.entities.filter(e=>!verifiedMetadata.has(e.entityId))},previousSourceIndex,builtinIndex:{...builtinIndex,entities:builtinIndex.entities.filter(e=>!verifiedRuntime.has(e.entityId))},previousBuiltinIndex,readSource:e=>source(e,newBytes),readPreviousSource:e=>source(e,oldBytes),readCountry:e=>country(e,builtinIndex,newBytes),readPreviousCountry:previousCountry,sourceFileChanged:e=>{if(!generatedSelected)return false;const p='assets/data/territorial-entities/source/countries/'+e.entityId.replace(':','-')+'.json';return prefixes.some(prefix=>p===prefix||p.startsWith(prefix+'/'))&&contentHash(newBytes(p))!==archived.files[p]?.sha256;},readRawSource:e=>sourceEntity('assets/data/territorial-entities/source/countries/'+e.entityId.replace(':','-')+'.json',newBytes),countryFileChanged});
  }
  const indexPath = resolve(data.checkout, 'archive/index.json');
  // A runtime pin owns all unselected data inputs, independently of the
  // archive checkout's later report or other stored work.
  if(!reportData)try { git(data.checkout,['merge-base','--is-ancestor',libraryConfig(root).revision,'HEAD']); }
  catch(error){if(error.status!==1)throw error;throw Error('Integrate the pinned runtime data revision into this archive history before storing; preserve both histories.',{cause:error});}
  // Report-only storage extends the current archive, independently of the
  // runtime pin. Starting from that older pin would orphan earlier reports.
  const reportOnly = prefixes.every(path => path === 'reports' || path.startsWith('reports/'));
  const currentIndex = JSON.parse(readFileSync(indexPath,'utf8'));
  const index = reportData || reportOnly ? currentIndex : runtimeStoreIndex(JSON.parse(git(data.checkout,['show',`${libraryConfig(root).revision}:archive/index.json`],{allowFetch:true})), currentIndex);
  index.branch=dataBranch;
  const runtimeDirectories = directRuntimeDirectories(index);
  const changed = new Set();
  const put = (path, bytes) => {
    const output = safeChild(data.checkout, path);
    mkdirSync(dirname(output), { recursive: true });
    if (existsSync(output) && readFileSync(output).equals(bytes)) return;
    replaceLibraryFile(librarySharedCheckout(root), output, bytes);
    if (path.startsWith('reports/') && data.checkout === librarySharedCheckout(root)) shareContentFile(librarySharedCheckout(root), output);
    changed.add(path);
  };
  const store = (path, bytes) => {
    const sha256 = contentHash(bytes);
    const isReport = path.startsWith('reports/');
    // Pages overlays these public paths with git archive, independently of a
    // branch's runtime pin. They must remain present in the Git tree.
    const direct = isReport || path.startsWith('assets/data/library-channel/')
      || path.startsWith('assets/data/library-releases/') || runtimeDirectories.has(dirname(path));
    const previous = index.files[path];
    if (previous?.sha256 === sha256 && (direct || ['identity', 'gzip'].includes(previous.encoding)) && previous.stored === libraryStoragePath(path, {
      sha256, encoding: previous.encoding, direct,
    })) return;
    index.files[path]=archiveFile(path,bytes,direct,put);
  };
  if (removePaths.some(path => !included(path) || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(part => part === '..' || part === '.'))) throw Error('Invalid explicit library deletion.');
  const editRoot = resolve(libraryReportRoot(root), '.edits', libraryOwnerId(root));
  for (const path of removePaths) if (path.startsWith('reports/') && existsSync(safeChild(editRoot, path.slice(8)))) {
    throw Error(`Preserve or remove the working original before archiving its deletion: ${path}`);
  }
  const removed = new Set(removePaths);
  const retiredReports = [...removed].filter(path => path.startsWith('reports/'));
  const trackedReports = retiredReports.length ? new Set(git(data.checkout, ['ls-files', '-z', '--', 'reports']).split('\0').filter(Boolean)) : new Set();
  for (const path of retiredReports) {
    const output = checkedReportPath(data.checkout, path);
    if ((existsSync(output) && (!lstatSync(output).isFile() || lstatSync(output).isSymbolicLink()))
      || [...trackedReports].some(file => file.startsWith(path + '/'))) throw Error(`Explicit report deletion must name a plain file: ${path}`);
  }
  const seen = new Set();
  if (verifyRemoteBytes) for (const path of prefixes) {
    const output = safeChild(data.materialized, path);
    if (!existsSync(output)||!lstatSync(output).isFile()) throw Error('Missing release output for byte verification: '+path);
  }
  const visit = (directory, prefix) => {
    if (!traversable(prefix) || !existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (prefix === 'reports' && entry.name.startsWith('.')) continue;
      const path = prefix + '/' + entry.name;
      if (entry.isSymbolicLink()) throw Error(`Unexpected nested library link: ${path}`);
      if (entry.isDirectory()) visit(resolve(directory, entry.name), path);
      else if (entry.isFile() && included(path) && !removed.has(path)) { seen.add(path); store(path, readFileSync(resolve(directory, entry.name))); }
    }
  };
  const managedMounts = libraryConfig(root).mounts.filter(path => path !== 'reports');
  if (!reportData && data.materialized) for (const path of managedMounts) visit(safeChild(data.materialized, path), path);
  // Store only this branch's mutable scope. Shared originals from another
  // branch must never be implicitly imported into a branch publication.
  visit(editRoot, 'reports');
  for (const [path, entry] of Object.entries(index.files)) {
    if (path.startsWith('reports/')) continue;
    // Both unprepared paths and absent generated files stay in the archive
    // until a caller explicitly requests a scoped removal.
    if (!removed.has(path)) continue;
    if (!included(path) || !(path.startsWith('reports/') || managedMounts.some(mount => path.startsWith(mount + '/'))) || seen.has(path)) continue;
    delete index.files[path];
    if (entry.stored === path || path.startsWith('reports/')) {
      if (existsSync(safeChild(data.checkout, path))) removeContentLink(librarySharedCheckout(root),safeChild(data.checkout, path));
      // A sparse path may have no physical copy but still needs index removal.
      if (git(data.checkout, ['ls-files', '--', path])) git(data.checkout, ['update-index', '--force-remove', '--', path]);
    }
  }
  for (const path of retiredReports) {
    delete index.files[path];
    const output = checkedReportPath(data.checkout, path);
    if (existsSync(output)) removeContentLink(librarySharedCheckout(root), output);
  }
  const trackedRetirements = retiredReports.filter(path => trackedReports.has(path));
  if (trackedRetirements.length) execFileSync('git', [...gitOptions, 'update-index', '-z', '--index-info'], {
    cwd: data.checkout, input: trackedRetirements.map(path => `0 ${'0'.repeat(40)}\t${path}\0`).join(''), stdio: ['pipe', 'pipe', 'pipe'],
  });
  index.sourceRevision = git(root, ['rev-parse', 'HEAD']);
  put('archive/index.json', Buffer.from(JSON.stringify(index) + '\n'));
  if (changed.size) execFileSync('git', [...gitOptions, '--literal-pathspecs', 'add', '--sparse', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    cwd: data.checkout, input: [...changed].join('\0') + '\0', stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (git(data.checkout, ['diff', '--cached', '--name-only'])) git(data.checkout, ['-c', 'user.name=Pando library publisher', '-c', 'user.email=library-publisher@users.noreply.github.com', 'commit', '-m', `Store app-produced library material from ${index.sourceRevision}`]);
  const revision = git(data.checkout, ['rev-parse', 'HEAD']);
  const reportPaths = [...seen, ...removed].filter(path => path.startsWith('reports/'));
  if (reportPaths.length) recordReportOwner(root, revision, reportPaths);
  const compaction = compactOwnedCheckout(data.checkout, true);
  if (compaction.status !== 'compacted') throw Error(`Stored library checkout could not be compacted: ${compaction.reason}`);
  if (push) {
    const token = process.env.PANDOLAB_LIBRARY_WRITE_TOKEN;
    const env = libraryWriteGitEnvironment(token);
    execFileSync('git', [...gitOptions, 'push', 'origin', `HEAD:${libraryPublicationRef(dataBranch)}`], { cwd: data.checkout, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const assertRemoteRevision = () => {
      const remote = execFileSync('git', [...gitOptions, 'ls-remote', '--exit-code', 'origin', libraryPublicationRef(dataBranch)], { cwd: data.checkout, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\s+/)[0];
      if (remote !== revision) throw Error('Library remote revision changed after push; preserve the stored commit and retry before advancing the pin.');
    };
    assertRemoteRevision();
    if (verifyRemoteBytes) {
      const storedPaths = new Set(['archive/index.json',...prefixes.flatMap(path=>archiveStoredResources(index.files[path]).map(part=>part.stored))]);
      const resources = [...storedPaths].map(path => {
        const oid=git(data.checkout,['rev-parse',revision+':'+path]);
        return {path,oid,bytes:Number(git(data.checkout,['cat-file','-s',oid]))};
      });
      verifyRemoteRuntimeResources({repository:libraryConfig(root).repository,revision,resources});
      assertRemoteRevision();
    }
  }
  if (!prefixes.every(path => path === 'reports' || path.startsWith('reports/'))) {
    const config = libraryConfig(root); config.revision = revision;
    writeFileSync(resolve(root, 'config/library-data.json'), JSON.stringify(config, null, 2) + '\n');
  }
  return revision;
}
