import {readPhysicalGeometry} from './globe-physical-geometry.mjs';
import {neutralLandAsset,physicalSceneContextKey} from '../../src/data/physical-land-patch.js';
import {resolvePhysicalWaterObjects,hiddenBuiltinLakeIds,physicalWaterContextKey,physicalWaterReferenceView} from '../../src/data/physical-water-model.js';
import {timelineObjectKey} from '../../src/document/timeline-records.js';
import {coordinateBounds} from '../../src/geometry/coordinate-bounds.js';
export async function prepareGlobePhysical({physical,source,physicalChunks,landSurface,month,development,historyMonths,reuse,pinnedDependency,baseDependencies}) {
  const physicalContexts=new Map(),waterParts=new Map();
    const replacementIds=physical.waterObjects.geometries.flatMap(row=>(row.replaces??[]).map(ref=>ref.id));
    const lakeStarts=physical.waterObjects.builtinLakeStarts??[];
    const waterIds=[...new Set([...physical.waterObjects.identities.map(row=>row.objectRef.id),...replacementIds,...lakeStarts.map(row=>row.id)])];
    async function preparePhysical(target){
      const selected=resolvePhysicalWaterObjects(physical.waterObjects,target)
        .sort((a,b)=>timelineObjectKey(a.objectRef).localeCompare(timelineObjectKey(b.objectRef)));
      const coastEdition=neutralLandAsset(physical.modernCoast?.asset,physical.neutralLandPeriods,target);
      const landSpec=coastEdition??physical.asset;
      const hidden=hiddenBuiltinLakeIds(physical.waterObjects,target);
      const identity=physicalSceneContextKey(physicalWaterContextKey(selected,hidden),landSpec);
      if(physicalContexts.has(identity))return physicalContexts.get(identity);
      const land=landSpec?[landSurface.landParts.get(landSpec.sha256)]:[];
      if(landSpec&&!land[0])throw Error('Missing prepared land edition');
      const waters=[];
      for(const row of selected){
        const asset=row.assets.asset,id=row.objectRef.id;
        if(!waterParts.has(asset.sha256)){
          const geometry=readPhysicalGeometry({asset,source,reuse,pinnedDependency});
          const chunks=physicalChunks(geometry,id);
          waterParts.set(asset.sha256,{chunks,bounds:coordinateBounds(geometry.coordinates)});
        }
        const {chunks,bounds}=waterParts.get(asset.sha256);
        const {entityKind:category,layerId:layer_id,name,source:waterSource,sourceId}=row.identity;
        const provenance=row.assets.coastlineProvenance;
        waters.push({id,chunks,feature:{id,__awBounds:bounds,properties:{pandolab_id:id,category,layer_id,name,source:provenance?.source||waterSource,source_id:provenance?.sourceId||sourceId||id,physical_water:true}}});
      }
      const visibility=physicalWaterReferenceView(physical.waterObjects,selected,true,hidden);
      const hiddenLakeIds = waterIds.filter(id => !visibility.isActive(id));
      const descriptor = { identity, land, landKey: landSpec?.sha256, waters, hiddenLakeIds };
      physicalContexts.set(identity,descriptor);
      return descriptor;
    }
  const basePhysical=await preparePhysical(development?.target??month);
  const physicalRecords=physical.waterObjects.timelineRecords;
  const coastRecords={lifetimes:lakeStarts,geometryBindings:physical.neutralLandPeriods??[]};
  const timeline=[];
  if(!development){
    await preparePhysical(null);
    for(const target of historyMonths(month,physicalRecords,coastRecords)){
      const {identity}=await preparePhysical(target);
      if(timeline.at(-1)?.identity!==identity)timeline.push({month:target,identity});
    }
  }else timeline.push({month:development.target??month,identity:basePhysical.identity});
  return {basePhysical,physicalContexts,timeline,dependencies:baseDependencies()};
}
