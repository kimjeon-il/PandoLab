import {worldFaceRoot,needsWorldFaces,createFaceTiers,readGlobeFaces} from './globe-territorial-faces.mjs';
import {countryLabelMetadata,historicalCountryDescriptor} from './globe-country-assets.mjs';
import {prepareAlignedGlobeLand} from './globe-land-alignment.mjs';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {decodePhysicalResource,neutralLandAsset} from '../../src/data/physical-land-patch.js';
import {partitionGlobeSpatialCatalog,describeGlobeTerritorialChunks} from '../../src/rendering/globe-spatial-catalog.js';
import {createGlobeCoasts} from './globe-coast.mjs';
import {GLOBE_LODS,GLOBE_FINE_LOD,GLOBE_LOD_VERSION} from '../../src/rendering/globe-lod.js';
import {decodeGlobeMesh,globeTerritoryKey} from '../../src/rendering/globe-mesh.js';
import {combineGlobeCountryMeshes,encodeGlobeStrokes} from './globe-packet-geometry.mjs';
import {regionalBoundaryEdges,globeBorderGroups,prepareCoast,internalBorder,bindGlobeBorders} from './globe-border-geometry.mjs';
import {createHistoricalContacts} from './globe-border-contacts.mjs';
import {cachedContacts} from './globe-contact-pairs.mjs';
import {readBuiltinGeometryRows} from './builtin-geometry-packs.mjs';
import {validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {resolveBuiltinWorldGeometry} from '../../src/data/builtin-world-loader.js';
import {buildHistoryPreviewBounds} from './history-preview-bounds.mjs';
import {buildCountryBoundarySeed} from './country-boundary-seed.mjs';
import {resolveCountryLabelPositions} from './country-label-anchor.mjs';
import {globeHistoryMonths} from './globe-history-months.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
function buildGraticule(){
  const coordinates=[];
  for(let lon=-180;lon<180;lon+=10)for(let lat=-90;lat<90;lat+=2.5)
    coordinates.push(lon,lat,lon,lat+2.5);
  for(let lat=-80;lat<=80;lat+=10)for(let lon=-180;lon<180;lon+=2.5)
    coordinates.push(lon,lat,lon+2.5,lat);
  return encodeGlobeStrokes(coordinates);
}

export async function prepareGlobeTerritory({faceEdition,readPinnedData,territorial,physical,month,development,startup,dated,regional,sharedLand,readGeometryAssets,geometryCache,reuse,progress,source,physicalChunks,pinnedDependency,preparedMeshSpec,meshInputIdentity,readCountryMeshInputs,meshTiers,retainCountryMeshes,emit,emitMeshChunks,rememberChunks,lodChunks,emitBorderLods,attachAssets,captureAssets,computeLabelAnchor,boundaryIdentity,baseDependencies}) {
  // A single dated view can share all bound packets, even after a name
  // change or when another month selects exactly the same topology.
  const administrations=new Set(territorial.readIndex.identities.filter(row=>
    row.properties.metadata?.occupationHistory?.some(entry=>entry.phase==='wartime')).map(row=>row.id));
  async function singleViewBorders(rows,groups,roots){
    const key=development&&reuse?[
      rows.map(f=>[f.id,f.boundaryGeometryRevision??f.asset.contentSha256,roots.get(f.id),administrations.has(f.id)]),
      groups.map(g=>[g.key,g.hash]),GLOBE_LODS,
    ]:null;
    const cached=key&&reuse.get('bound-strokes',key);
    if(cached){attachAssets(cached);return cached;}
    const {base,borderOwners}=bindGlobeBorders(rows,rows.length,groups,roots,[],[],administrations,reuse);
    const value=await captureAssets(()=>({owners:borderOwners,chunks:emitBorderLods(base)}));
    attachAssets(value);
    if(key)reuse.put('bound-strokes',key,value);
    return value;
  }

    const read=validateBuiltinReadIndex(territorial);
    const resolve=target=>resolveBuiltinWorldGeometry(territorial,read,target).sort((a,b)=>a.owner.localeCompare(b.owner));
    const baseRows=resolve(development?.target??month);
    const requiresFaces=read.records.geometryBindings.some(row=>row.geometryRef.id.startsWith('territorial-face:'));
    if(requiresFaces&&!faceEdition)throw Error('Territorial catalog requires its pinned face edition');
    const unified=territorial.geometryAssets.some(a=>a.topology);
    if(unified&&territorial.geometryAssets.some(a=>!a.topology))throw Error('Mixed territorial catalog');
    const faceTiers=faceEdition&&(requiresFaces||read.records.geometryBindings.some(row=>row.objectRef.id==='state:soviet-union'))
      ?createFaceTiers(unified?readGlobeFaces(readPinnedData,worldFaceRoot):
        readGlobeFaces(readPinnedData,undefined,needsWorldFaces(read.records.geometryBindings)),read.records.geometryBindings,reuse):null;
    function readRows(rows,previous=[]){
      const ordinary=rows.filter(row=>!faceTiers?.resolve(row.owner,row.asset));
      if(unified&&ordinary.length)throw Error('Incomplete territorial topology');
      const legacy=ordinary.length?readBuiltinGeometryRows(ordinary,readGeometryAssets,previous.filter(f=>!f.outline),geometryCache):[];
      let i=0;
      return rows.map(({owner:id,asset})=>{
        const outline=faceTiers?.boundary(id,asset);
        return outline?{id,asset,outline,geometry:outline.geometry,boundaryGeometryRevision:outline.revision}:legacy[i++];
      });
    }
    const features=readRows(baseRows);
    const computeContacts = cachedContacts(reuse);
    // Keep source order deterministic regardless of tier completion order.
    let countryChunks,countrySlots,preparedCountries;
    if(!dated){
    const baseRowsToBuild=features.filter(f=>!f.outline);
    const baseMeshSpecs = readCountryMeshInputs(baseRowsToBuild);
    const tiers=GLOBE_LODS.map(()=>[]);
    progress('country tessellation '+features.length);
    const built=new Map();
    await meshTiers(baseRowsToBuild,baseMeshSpecs,(rows,i)=>built.set(baseRowsToBuild[i],rows));
    for(const f of features)(built.get(f)??faceTiers(f)).forEach((row,i)=>tiers[i].push(row));
    progress('country partitions and compression');
    countryChunks=lodChunks(lod=>{
      const packet=combineGlobeCountryMeshes(tiers[lod.id]);
      tiers[lod.id]=null;
      if(lod.id===GLOBE_FINE_LOD)preparedCountries=packet;
      return emitMeshChunks(packet.buffer,'countries/',lod);
    });
    countrySlots=preparedCountries.countrySlots;
    }
    const readGeometry = async spec => decodePhysicalResource(spec,source(spec));
    const landSurface=sharedLand??{landParts:new Map(),coastLand:new Map(),groups:new Map(),prepare:prepareCoast};
    landSurface.prepare=prepareCoast;
    const {landParts,coastLand}=landSurface,selectCoasts=createGlobeCoasts(landSurface,reuse);
    async function prepareLand(target){
      const coastEdition=neutralLandAsset(physical.modernCoast?.asset,physical.neutralLandPeriods,target);
      const landSpec=coastEdition??physical.asset;
      if(landSpec){
        if(!landParts.has(landSpec.sha256)){
          if(sharedLand)throw Error('Related project requested an unprepared land edition');
          progress("land alignment");
          // An explicit coastline edition owns its entire validity window.
          // Only the undated fallback needs its exterior reconciled with the
          // approved modern territory snapshot, once for all historical views.
          const alignTerritorialExterior=!coastEdition||coastEdition.alignTerritorialExterior===true;
          const modern=dated&&alignTerritorialExterior&&!regional?readRows(resolve(month)):features;
          const aligned=!regional&&alignTerritorialExterior&&modern.length>0;
          const shape=await prepareAlignedGlobeLand({landSpec,modern,aligned,readGeometry,reuse,pinnedDependency});
          progress("land tessellation");
          coastLand.set(landSpec.sha256,{sha256:aligned?sha256(JSON.stringify(shape)):landSpec.sha256,geometry:shape,
            included:aligned?new Set(modern.map(f=>f.outline?.revision??f.asset.contentSha256)):null});
          const chunks=physicalChunks(shape,'neutral-land');
          landParts.set(landSpec.sha256,{id:'neutral-land',chunks});
        }
      }
      return landSpec?.sha256;
    }
    const baseLandKey=await prepareLand(development?.target??month);
    if(!development)await prepareLand(null);
    const rootsOf=rows=>new Map(rows.map(({owner,rootId})=>[owner,rootId]));
    const coastRecords={lifetimes:[],geometryBindings:physical.neutralLandPeriods??[]};
    const keys=rows=>rows.map(({owner,asset})=>globeTerritoryKey(owner,asset));
    const signatureOf=(keys,roots,landKey)=>JSON.stringify([keys,[...roots.values()],landKey]);
    const align=feature=>feature.outline?feature:{...feature,boundaryGeometryRevision:feature.asset.contentSha256};
    const baseRoots=rootsOf(baseRows);
    const baseKeys=keys(baseRows),slotByKey=new Map(baseKeys.map((key,slot)=>[key,slot]));
    const baseSignature=signatureOf(baseKeys,baseRoots,baseLandKey),worlds=new Map(),versions=new Map(),timeline=[];
    // Reserve identifiers from metadata only. Never renumber an existing GPU slot
    // according to the order in which developers visit historical dates.
    const historyKeys=dated?startup.keys:development?[...new Set(read.records.geometryBindings
      .filter(row=>row.objectRef.domain==='territorial')
      .map(row=>globeTerritoryKey(row.objectRef.id,row.geometryRef))
      .filter(key=>!slotByKey.has(key)))].sort():null;
    const targets=development?[month]:globeHistoryMonths(month,read.records,coastRecords);
    for(const target of targets){
      const landKey=await prepareLand(target);
      const rows=target===month?baseRows:resolve(target),versionKeys=keys(rows),roots=rootsOf(rows),signature=signatureOf(versionKeys,roots,landKey);
      const prior=timeline.at(-1);
      if(!prior||prior.signature!==signature)timeline.push({month:target,signature});
      if(worlds.has(signature))continue;
      worlds.set(signature,{month:target,keys:versionKeys,roots,landKey});
      rows.forEach((row,index)=>{
        const key=versionKeys[index];
        if(!slotByKey.has(key))versions.set(key,row);
      });
    }
    const versionFeatures=readRows([...versions.values()],features);
    const historyBounds=dated||development&&!faceTiers?{development:true}:emit(Buffer.from(JSON.stringify(buildHistoryPreviewBounds(
      territorial,[...features,...versionFeatures],readGeometryAssets,geometryCache,faceTiers,development))),'inspection/');
    const featureBySlot=[...features,...versionFeatures].map(align);
    versionFeatures.forEach((feature,index)=>slotByKey.set(globeTerritoryKey(feature.id,feature.asset),countrySlots.length+index));
    progress("label anchors "+featureBySlot.length);

    const labels=resolveCountryLabelPositions(featureBySlot,Array.from(worlds.values(),world=>world.keys.map(key=>slotByKey.get(key))),feature=>{
      const inputs = [feature.id, feature.boundaryGeometryRevision];
      const cached = reuse?.get('label-anchor', inputs);
      if (cached !== undefined) return cached;
      const result = computeLabelAnchor(feature);
      return reuse ? reuse.put('label-anchor', inputs, result ?? null) : result;
    });
    progress("current borders");
    const boundarySeed=buildCountryBoundarySeed({features:features.map(align),labels,month,...boundaryIdentity,computeContacts});
    const countryLabels=dated?null:countryLabelMetadata(decodeGlobeMesh(preparedCountries.buffer),countrySlots,labels);
    if(boundarySeed.spec.month!==month)throw Error('Three.js boundaries were prepared for another month');
    const {segments:sharedBoundaries}=JSON.parse(gunzipSync(boundarySeed.bytes,{maxOutputLength:boundarySeed.spec.decodedBytes}));
    const baseGroups=globeBorderGroups(regional?regionalBoundaryEdges(features,baseRoots).values():sharedBoundaries);
    progress("coast groups");
    const coastSlots=new Map();
    // A coast has a mask slot but no political owners. Identical sections
    // keep that slot across changes of sovereignty and water-only periods.
    selectCoasts(coastLand.get(baseLandKey),features,(_cell,_segments,group)=>{
      baseGroups.push(group);
      const ref={base:group.key};
      coastSlots.set(group.hash,ref);
      return ref;
    });

    if(dated){
      const reserved=new Map([...startup.base,...historyKeys].map((key,i)=>[key,i]));
      const active=baseKeys.map(key=>reserved.get(key));
      if(active.some(slot=>slot===undefined))throw Error('Unreserved development territory');
      const changed=features.flatMap((feature,i)=>active[i]>=startup.base.length?[i]:[]);
      const historicalCountries=[],pending=[];
      for(const j of changed){
        const tiers=faceTiers?.(features[j]),slot=active[j];
        if(tiers)historicalCountries.push({...historicalCountryDescriptor(tiers,slot,labels[j],features[j].id,lodChunks,emitMeshChunks),slot});
        else pending.push(j);
      }
      const rows=pending.map(i=>features[i]);
      await meshTiers(rows,readCountryMeshInputs(rows),(tiers,i)=>{
        const j=pending[i],slot=active[j];
        historicalCountries.push({...historicalCountryDescriptor(tiers,slot,labels[j],features[j].id,lodChunks,emitMeshChunks),slot});
      });
      const bound=await singleViewBorders(featureBySlot,baseGroups,baseRoots);
      const owners=bound.owners.map(([mode,...ids])=>[mode,...ids.map(i=>active[i])]);
      const historicalBorders=bound.chunks.length?[{chunks:bound.chunks}]:[];
      const view={slots:active.sort((a,b)=>a-b),borderChanges:[],borders:historicalBorders.map((_,i)=>i)};
      return {historicalCountries,historicalBorders,owners,view,
        landSurface:sharedLand??{landParts,coastLand,groups:landSurface.groups}};
    }
    const historicalCountries=new Array(versionFeatures.length);
    const missing=[],indices=[],sliceKeys=[];
    versionFeatures.forEach(({id,asset,geometry},index)=>{
      const slot=countrySlots.length+index;
      const tiers=faceTiers?.(versionFeatures[index]);
      if(tiers){
        historicalCountries[index]=historicalCountryDescriptor(tiers,slot,labels[slot],id,lodChunks,emitMeshChunks);
        return;
      }
      const spec=preparedMeshSpec(geometry);
      const key=reuse&&[id,asset.id,asset.version,asset.contentSha256,labels[slot],meshInputIdentity(spec)];
      const hit=reuse?.get('historical-country',key);
      if(hit){
        retainCountryMeshes(asset,spec);
        attachAssets(hit);
        // Stored history packets use owner zero. Only directory membership
        // changes if an earlier period was inserted or dropped.
        historicalCountries[index]={...hit.descriptor,countryChunks:hit.chunks.map(row=>({...row,slots:[slot]}))};
      }else{
        indices.push(index);
        sliceKeys.push(key);
        missing.push(versionFeatures[index]);
      }
    });
    progress('historical tessellation '+missing.length+'/'+versionFeatures.length);
    await meshTiers(missing,readCountryMeshInputs(missing),(rows,i)=>{
      const index=indices[i],slot=countrySlots.length+index;
      const descriptor=historicalCountryDescriptor(rows,slot,labels[slot],missing[i].id,lodChunks,emitMeshChunks);
      historicalCountries[index]=descriptor;
      if(reuse)rememberChunks('historical-country',sliceKeys[i],descriptor.countryChunks,descriptor);
    });
    progress('historical borders '+worlds.size);
    // Reuse contact topology across the dated catalog views.
    // The partition output only re-encodes owner groups touched by changed shapes.
    const partitionSlots=new Map(),normalHistory=[],historicalViews=[],viewBySignature=new Map([[baseSignature,-1]]);
    const baseHashes=new Map(baseGroups.map(group=>[group.key,group.hash]));
    const contactsForView=createHistoricalContacts({reuse,computeContacts,regional});
    for(const [signature,world] of worlds){
      if(signature===baseSignature)continue;
      const orderedSlots=world.keys.map(key=>slotByKey.get(key));
      const partitions=orderedSlots.map(slot=>featureBySlot[slot]);
      const manifest=contactsForView(partitions,world);
      for(const {id,group} of manifest){
        const ownerIds=JSON.parse(id);
        const dashed=internalBorder(ownerIds,world.roots),key=group.hash+':'+Number(dashed);
        const matchesBase=group.hash===baseHashes.get(id)&&dashed===internalBorder(ownerIds,baseRoots);
        if(matchesBase){partitionSlots.set(id,{base:true});continue;}
        if(!partitionSlots.has(key))partitionSlots.set(key,{historical:
          normalHistory.push({group,dashed})-1});
        partitionSlots.set(id,partitionSlots.get(key));
      }
      const activeBase=new Set(),activeHistory=[];
      const coasts=selectCoasts(coastLand.get(world.landKey),partitions,(_cell,_segments,group)=>{
        if(!coastSlots.has(group.hash))coastSlots.set(group.hash,{historical:
          normalHistory.push({group,dashed:false})-1});
        return coastSlots.get(group.hash);
      });
      for(const row of coasts.values()){
        if(row.base)activeBase.add(row.base);else activeHistory.push(row.historical);
      }
      for(const {id} of manifest){
        const row=partitionSlots.get(id);
        if(row.base)activeBase.add(id);else activeHistory.push(row.historical);
      }
      viewBySignature.set(signature,historicalViews.length);
      historicalViews.push({slots:orderedSlots.sort((a,b)=>a-b),
        hiddenBorders:baseGroups.flatMap(({key},slot)=>activeBase.has(key)?[]:[slot]),borders:[...new Set(activeHistory)]});
    }
    progress("border partitions and compression");
    const single=development?await singleViewBorders(featureBySlot,baseGroups,baseRoots):null;
    const {base,historical,borderOwners}=single?{historical:[],borderOwners:single.owners}:
      bindGlobeBorders(featureBySlot,countrySlots.length,baseGroups,baseRoots,normalHistory,historicalViews,administrations,reuse);
    const borderChunks=single?single.chunks:emitBorderLods(base);
    const historicalBorders=historical.map(groups=>({chunks:emitBorderLods(groups)}));
    const territorialCatalog=partitionGlobeSpatialCatalog(describeGlobeTerritorialChunks({countryChunks,borderChunks},GLOBE_LOD_VERSION),
      GLOBE_LOD_VERSION,page=>emit(Buffer.from(JSON.stringify(page)),'catalog/territorial/'));
    const graticule=emit(buildGraticule());
    return {
      countrySlots, countryLabels, borderOwners, graticule, territorialCatalog,
      boundarySeed, historyBounds, historyKeys, historicalCountries, historicalBorders, timeline, viewBySignature, historicalViews,
      // A related project borrows the world's geometry and coast group cache.
      landSurface: sharedLand ? null : {landParts,coastLand,groups:landSurface.groups},
      dependencies: baseDependencies(),
    };
  }
