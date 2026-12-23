import {readGlobeSource} from './globe-source.mjs';
import {prepareGlobeTerritory} from './globe-territorial-assets.mjs';
import {globeHistoryMonths} from './globe-history-months.mjs';
import {createPhysicalChunks} from './globe-physical-chunks.mjs';
import {prepareGlobePhysical} from './globe-physical-assets.mjs';
import {prepareGlobeLakes} from './globe-lake-assets.mjs';
import {createGlobePacketWriter} from './globe-packet-writer.mjs';
import {createGlobeMeshPreparation} from './globe-mesh-preparation.mjs';
import {buildGlobeCatalogPacks,withGlobeMeshPacks} from './globe-catalog-packs.mjs';
import { createHash } from 'node:crypto';
import { GLOBE_LOD_VERSION } from '../../src/rendering/globe-lod.js';
import {encodeGlobeHistoricalViews} from '../../src/rendering/globe-history-index.js';
import {partitionGlobeHistoryCatalog} from '../../src/rendering/globe-history-catalog.js';
import {partitionGlobePhysicalCatalog} from '../../src/rendering/globe-physical-catalog.js';
import { compareTemporalKeys, parseTemporal } from '../../src/document/temporal.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function buildGlobePreviewAssets({
  faceEdition=false, territorial, physical, prepared, hydro, hydroPath, month, readPinnedData,
  boundaryIdentity, computeLabelAnchor, regional = false, worldGlobe, progress = () => {}, reserveMeshPack,
  development, reuse, baseInputs, hydroInputs, acceptBase, experimentalSharedFaces=false, baseDependencies = () => [], clearDependencies = () => {}, pinnedDependency,onRadialFoldHold,radialFoldScope,
}) {
  const assets = new Map();
  const startup=development?.startup;
  const sharedLand=worldGlobe?.landSurface;
  const dated=Boolean(startup);
  const sharedFaces=experimentalSharedFaces&&!development&&!regional;
  if(radialFoldScope&&!sharedFaces)throw Error("Scoped radial repair requires shared faces");
  // Regional catalogs reference world-owned land packets without copying
  // their bytes into a second persistent project cache.
  const transportAssets=sharedLand?{
    get:path=>assets.get(path)??worldGlobe.assets.get(path),
    set:(path,bytes)=>{if(!worldGlobe.assets.has(path))assets.set(path,bytes);},
  }:assets;
  let outputAssets = assets;
  async function captureAssets(build) {
    const parent = outputAssets;
    outputAssets = new Map();
    try {
      return { ...await build(), assets: outputAssets };
    } finally {
      outputAssets = parent;
    }
  }
  function attachAssets(group) {
    for (const [path, bytes] of group.assets) outputAssets.set(path, bytes);
  }
  const source=spec=>readGlobeSource(spec,readPinnedData);
  const {emit,emitMeshChunks,rememberChunks,lodChunks,emitBorderLods}=createGlobePacketWriter({reuse,output:()=>outputAssets,attachAssets});
  const {preparedMeshSpec,meshInputIdentity,physicalMesh,lakeMesh,retainPhysicalMeshes}=
    createGlobeMeshPreparation({prepared,source,pinnedDependency,reuse});
  const physicalChunks=createPhysicalChunks({preparedMeshSpec,meshInputIdentity,physicalMesh,retainPhysicalMeshes,reuse,attachAssets,lodChunks,emitMeshChunks,rememberChunks});
  const buildBase = () => captureAssets(()=>prepareGlobeTerritory({faceEdition,readPinnedData,territorial,physical,month,development,startup,dated,regional,sharedLand,reuse,progress,source,physicalChunks,pinnedDependency,emit,emitMeshChunks,lodChunks,emitBorderLods,attachAssets,captureAssets,computeLabelAnchor,boundaryIdentity,baseDependencies,experimentalSharedFaces:sharedFaces,onRadialFoldHold,radialFoldScope}));
  const base = reuse && !onRadialFoldHold && radialFoldScope===undefined ? await reuse.checkpoint('globe-base', sharedFaces?[...baseInputs,'shared-face-v8-radial-scopes']:baseInputs, buildBase, acceptBase) : await buildBase();
  attachAssets(base);
  clearDependencies();

  const landSurface=sharedLand??base.landSurface;
  const physicalInputs=[physical,sha256(JSON.stringify(prepared)),month,development?.target??null,[...landSurface.landParts].map(([key,row])=>[key,row.chunks.map(({spec})=>spec.sha256)])];
  const buildPhysical=()=>captureAssets(()=>prepareGlobePhysical({physical,source,physicalChunks,landSurface,month,development,historyMonths:globeHistoryMonths,reuse,pinnedDependency,baseDependencies}));
  const physicalResult=reuse?await reuse.checkpoint('globe-physical',physicalInputs,buildPhysical,acceptBase):await buildPhysical();
  attachAssets(physicalResult);
  const {basePhysical,physicalContexts}=physicalResult;
  const timeline=[];
  if(!development){
    const targets=globeHistoryMonths(month,territorial.readIndex.records,physical.waterObjects.timelineRecords,
      {lifetimes:physical.waterObjects.builtinLakeStarts??[],geometryBindings:physical.neutralLandPeriods??[]});
    let territoryIndex=0,physicalIndex=0;
    const atOrBefore=(a,b)=>compareTemporalKeys(parseTemporal(a).startKey,parseTemporal(b).startKey)<=0;
    for(const target of targets){
      while(territoryIndex+1<base.timeline.length&&atOrBefore(base.timeline[territoryIndex+1].month,target))territoryIndex++;
      while(physicalIndex+1<physicalResult.timeline.length&&atOrBefore(physicalResult.timeline[physicalIndex+1].month,target))physicalIndex++;
      const signature=base.timeline[territoryIndex].signature,physicalIdentity=physicalResult.timeline[physicalIndex].identity;
      const prior=timeline.at(-1);
      if(!prior||prior.signature!==signature||prior.physicalIdentity!==physicalIdentity)timeline.push({month:target,signature,physicalIdentity});
    }
  }else if(!dated)timeline.push({month,signature:base.timeline[0].signature,physicalIdentity:basePhysical.identity});
  const lakeInputs = [hydroInputs, [...new Set([...physicalContexts.values()].map(row => JSON.stringify(row.hiddenLakeIds)))]];
  const buildLakes = () => captureAssets(()=>prepareGlobeLakes({hydro,hydroPath,readPinnedData,development,physicalContexts:physicalContexts,progress,reuse,lakeMesh,attachAssets,emitMeshChunks,rememberChunks,lodChunks,emit}));
  const lakes = reuse ? await reuse.checkpoint('globe-lakes', lakeInputs, buildLakes) : await buildLakes();
  attachAssets(lakes);

  progress('globe catalog assembly');
  const {territorialCatalog:territory, historyBounds, boundarySeed, countrySlots, countryLabels,
    borderOwners, graticule, historicalCountries, historicalBorders, viewBySignature, historicalViews} = base;
  const territorialCatalog=dated?null:withGlobeMeshPacks(territory,assets,undefined,undefined,reserveMeshPack);
  const otherPhysical=[...physicalContexts.values()].filter(row=>row!==basePhysical);
  const physicalIndex=new Map([basePhysical,...otherPhysical].map((row,index)=>[row.identity,index]));
  const physicalDirectory=({hiddenLakeIds,...context})=>{
    const directory=partitionGlobePhysicalCatalog({
      ...context,lakes:lakes.byMask.get(JSON.stringify(hiddenLakeIds)),
    },GLOBE_LOD_VERSION,page=>emit(Buffer.from(JSON.stringify(page)),'catalog/physical/'));
    directory.catalog=withGlobeMeshPacks(directory.catalog,transportAssets,undefined,undefined,reserveMeshPack);
    return directory;
  };
  if(dated){
    const physicalContexts=basePhysical.identity===startup.physical?[]:[physicalDirectory(basePhysical)];
    const directory=partitionGlobeHistoryCatalog({lodVersion:GLOBE_LOD_VERSION,historicalCountries,historicalBorders,physicalContexts},
      page=>emit(Buffer.from(JSON.stringify(page)),'catalog/pages/'));
    const catalog=emit(Buffer.from(JSON.stringify({...directory,owners:base.owners,
      history:encodeGlobeHistoricalViews([base.view]),historyTimeline:[[development.target,0,physicalContexts.length]]})),'catalog/');
    return {assets,catalog,landSurface:base.landSurface};
  }
  // Give the startup physical catalog priority over historical prefetch packs.
  const basePhysicalDirectory=physicalDirectory(basePhysical);
  const historyDirectoryIndex=partitionGlobeHistoryCatalog({lodVersion:GLOBE_LOD_VERSION,historicalCountries,historicalBorders,
    physicalContexts:otherPhysical.map(physicalDirectory)},page=>emit(Buffer.from(JSON.stringify(page)),'catalog/pages/'));
  const historyCatalog=emit(Buffer.from(JSON.stringify({...withGlobeMeshPacks(historyDirectoryIndex,assets,historicalViews,countrySlots.length,reserveMeshPack),
    history:encodeGlobeHistoricalViews(historicalViews),historyTimeline:timeline.map(row=>[row.month,viewBySignature.get(row.signature),physicalIndex.get(row.physicalIdentity)])})),'catalog/');
  const startupCatalogPacks=buildGlobeCatalogPacks(territorialCatalog,basePhysicalDirectory.catalog,assets);
  return {assets,historyBounds,boundarySeed,landSurface:sharedLand??base.landSurface,preview:{lodVersion:GLOBE_LOD_VERSION,territorialCatalog,startupCatalogPacks,countrySlots,countryLabels,borderOwners,graticule,hydroMetadata:lakes.hydroMetadata,hydroCount:lakes.hydroCount,
    hasAlternateBaseBorders:historicalViews.some(({slots})=>slots.length===countrySlots.length&&slots.every((slot,i)=>slot===i)),
    physical:basePhysicalDirectory,physicalMonth:month,historySlotCount:base.historyKeys?.length??historicalCountries.length,historyCatalog,
    ...(base.sharedFaceCatalog?{sharedFaceCatalog:base.sharedFaceCatalog}:{}),
    ...development?{developmentHistory:{project:development.project,keys:base.historyKeys}}:{}}};
}
