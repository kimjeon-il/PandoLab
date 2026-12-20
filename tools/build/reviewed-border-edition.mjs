import {applyPhysicalLandPatch} from '../../src/data/physical-land-patch.js';
import {decodePolygonBlock,encodePolygonBlock} from '../../src/data/polygon-coordinate-block.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {coordinateBounds} from '../../src/geometry/coordinate-bounds.js';
import {area as polygonArea} from '../../src/geometry/polygon-geometry-utils.js';
import {temporalIntervalsOverlap,compareTemporal,parseTemporal,temporalFollowingDay} from '../../src/document/temporal.js';
import {decodeTerritorialSource,encodeTerritorialSource} from '../data/territorial-source-codec.mjs';
import {selectTerritorialChunkBytes} from '../data/territorial-chunk-compression.mjs';
import {assertIndexedTerritorialChunk} from '../data/territorial-metadata-projection.mjs';
import {encodeBuiltinCountries,finalizeBuiltinWorldFiles,readBuiltinCountry,sameCountryGeometry} from '../data/builtin-country-bytes.mjs';
import {builtinGeometryFiles} from '../../src/data/builtin-country-files.js';
import {approvedLsibSource} from '../data/lsib-display-sources.mjs';
import {assertHistoricalCompiledChanges,assertHistoricalDisplayChanges,assertHistoricalSourceStorageChanges,historicalComponentSubset,historicalLsibDisplayEvidencePath,lsibDisplayEvidencePath,readHistoricalLsibDisplayEvidence,readWorldPolygonsPartition,worldPolygonsCompositionGeometry,worldPolygonsDisplayEvidencePath,worldPolygonsReviewedGeometry,worldPolygonsViewerGeometry} from '../gis/historical-display-review.mjs';
import {assertHistoricalStorageChanges} from '../gis/historical-display-storage.mjs';
import {assertOriginalAuthoringSourceStorageChanges} from '../data/territorial-original-authoring.mjs';
import {historicalWorldClipper as clip} from '../gis/historical-world-territories.mjs';
import {territorialIndexEntry} from '../gis/territorial-index-entry.js';
import {territorialLifetimeIntervals} from '../gis/territorial-library.js';
import {gunzipSync,gzipSync} from 'node:zlib';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const coordinateDigest=points=>digest(JSON.stringify(points));
const geometryDigest=geometry=>coordinateDigest([geometry.type,geometry.coordinates]);
const jsonBytes=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
const geometryBytes=value=>Buffer.from(JSON.stringify(value)+'\n');
const builtinDirectory=indexPath=>indexPath.slice(0,indexPath.lastIndexOf('/')+1);
const readGeometryAt=(read,indexPath)=>{
 const directory=builtinDirectory(indexPath);
 return file=>read(directory+file);
};
const fail=message=>{throw Error('Reviewed shared border: '+message);};
const parts=g=>g.type==='Polygon'?[g.coordinates]:g.coordinates;
const shaPattern=/^[a-f0-9]{64}$/;
const point=p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&Math.abs(p[0])<=180&&Math.abs(p[1])<=90;
const chain=c=>Array.isArray(c)&&c.length>=2&&c.every(point)&&!equal(c[0],c.at(-1))
 &&c.every((p,i)=>!i||!equal(p,c[i-1]));
const overlaps=(a,b)=>a[0]<=b[2]&&b[0]<=a[2]&&a[1]<=b[3]&&b[1]<=a[3];
const dateOverlap=(a,b)=>temporalIntervalsOverlap(a,b);
const issued=new WeakMap();

function locate(geometry,coordinates){
 const matches=[];
 for(const [polygonIndex,[ring]] of parts(geometry).entries()){
  for(let startIndex=0;startIndex+coordinates.length<=ring.length;startIndex++){
   if(!equal(ring[startIndex],coordinates[0]))continue;
   if(coordinates.every((p,i)=>equal(p,ring[startIndex+i])))
    matches.push({polygonIndex,ringIndex:0,startIndex,endIndex:startIndex+coordinates.length-1});
  }
 }
 return matches;
}

/** The receipt supplies the untouched published endpoints, including any bridge
 * to the archived line. Both countries must contain the same old reciprocal arc. */
export function applyReviewedSharedArcs(before,changes){
 if(!Array.isArray(before)||before.length!==2||!Array.isArray(changes)||!changes.length)fail('paired sections required');
 const [left,right]=before.map(g=>structuredClone(g)),targets=[[],[]];
 for(const change of changes){
  const old=change.before,next=change.after;
  if(!chain(old)||coordinateDigest(old)!==change.beforeSha256)fail('stale section preimage');
  if(!chain(next)||equal(old,next)||!equal(old[0],next[0])||!equal(old.at(-1),next.at(-1)))fail('invalid fixed section endpoints');
  const forward=locate(left,old),reverse=locate(left,old.toReversed());
  const peerForward=locate(right,old),peerReverse=locate(right,old.toReversed());
  if(forward.length+reverse.length!==1||peerForward.length+peerReverse.length!==1||forward.length!==peerReverse.length)
   fail('unique reciprocal section preimages required');
  targets[0].push({...(forward[0]??reverse[0]),coordinates:forward.length?next:next.toReversed()});
  targets[1].push({...(peerReverse[0]??peerForward[0]),coordinates:peerForward.length?next:next.toReversed()});
 }
 for(const [i,geometry] of [left,right].entries()){
  const ranges=targets[i].sort((a,b)=>a.polygonIndex-b.polygonIndex||b.startIndex-a.startIndex);
  for(const [j,t] of ranges.entries()){
   const preceding=ranges[j-1];
   if(preceding?.polygonIndex===t.polygonIndex&&t.endIndex>preceding.startIndex)fail('overlapping section preimages');
   parts(geometry)[t.polygonIndex][0].splice(t.startIndex,t.endIndex-t.startIndex+1,...t.coordinates);
  }
 }
 return [left,right];
}

const sectionBounds=({before,after})=>coordinateBounds([before,after]);

export function validateReviewedPair(before,after,changes,label){
 for(const g of after)if(!globalThis.PandoLabPolygonGeometry.normalizePolygonGeometry(g))fail('empty '+label+' country');
 if(clip.intersection(...after.map(parts)).length)fail(label+' pair overlaps');
 // An exact splice replaces one chain between fixed endpoints. Its winding
 // contribution is unchanged outside the bounds of the old and new chains.
 // Clip each edition before comparing so untouched coastlines do not enter
 // the same polygon operation twice.
 return changes.map(change=>{
  const bounds=sectionBounds(change);
  const [west,south,east,north]=bounds;
  const padding=.001;
  const left=Math.max(-180,west-padding),right=Math.min(180,east+padding);
  const bottom=Math.max(-90,south-padding),top=Math.min(90,north+padding);
  const window=[[[[left,bottom],[right,bottom],[right,top],[left,top],[left,bottom]]]];
  const withinWindow=geometry=>clip.intersection(parts(geometry),window);
  const original=before.map(withinWindow),updated=after.map(withinWindow);
  if(clip.xor(clip.union(...original),clip.union(...updated)).length)fail(label+' pair exterior changed');
  return {bounds,before:original,after:updated};
 });
}

export function reviewedBorderTouchesNeighbor(geometry,sections){
 // A neighbor intersects a changed area exactly when its intersections with
 // a country's old and new territory differ. Clip to the neighbor first to
 // avoid computing a symmetric difference along the entire shared arc.
 for(const polygon of parts(geometry)){
  const bounds=coordinateBounds(polygon);
  for(const {bounds:footprint,before,after} of sections){
   if(!overlaps(bounds,footprint))continue;
   for(const [i,oldSide] of before.entries()){
    const previous=clip.intersection([polygon],oldSide);
    const current=clip.intersection([polygon],after[i]);
    if(!equal(previous,current)&&(!previous.length||!current.length||clip.xor(previous,current).length))return true;
   }
  }
 }
 return false;
}

function liesOnEdge([x,y],[ax,ay],[bx,by]){
 const dx=bx-ax,dy=by-ay,px=x-ax,py=y-ay,extent=dx*dx+dy*dy;
 const progress=px*dx+py*dy;
 return Math.abs(px*dy-py*dx)<=1e-12&&progress>=-1e-12&&progress<=extent+1e-12;
}

function carriesArc(section,arc){
 const {before,after}=section;
 if(!chain(before)||!chain(after)||!chain(arc))return false;
 const at=after.findIndex(p=>equal(p,arc[0])),end=at+arc.length;
 return at>=0&&equal(after.slice(at,end),arc)&&at<=2&&after.length-end<=2
  &&(at!==2||liesOnEdge(after[1],before[0],before[1]))
  &&(after.length-end!==2||liesOnEdge(after[end],before.at(-2),before.at(-1)));
}

export function validateDisplayedBorderAuthority(authority,sections,{baseline,entities,readEvidence}){
 const {source,arcs,kind}=authority;
 if(authority.schemaVersion!==1||authority.baseline!==baseline||!equal(authority.entities,entities)
  ||!Array.isArray(arcs)||!arcs.length||arcs.length!==sections.length||!shaPattern.test(source?.sha256||''))
  fail('invalid display authority scope');
 let features;
 if(kind==='lsib-line-selected-by-natural-earth'){
  if(source.reference!=='tools/historical-library/sources/lsib-11.4/boundaries.geojson.gz'
   ||!shaPattern.test(authority.naturalEarthSha256||''))fail('LSIB and Natural Earth source identities required');
  const bytes=readEvidence(source.reference);
  if(digest(bytes)!==source.sha256)fail('LSIB line archive bytes differ');
  features=JSON.parse(gunzipSync(bytes)).features;
 }else if(kind!=='surveyed-bank-midpoints'||!/^https:\/\//.test(source.reference||''))fail('unsupported display authority');
 for(const [i,arc] of arcs.entries()){
  if(!carriesArc(sections[i],arc.coordinates))fail('display section differs from its source arc');
  if(features){
   const feature=features.find(row=>row.properties.ID===arc.lineId);
   const geometry=feature?.geometry;
   const lines=geometry?.type==='LineString'?[geometry.coordinates]:geometry?.type==='MultiLineString'?geometry.coordinates:[];
   const raw=lines[arc.part];
   const slice=raw?.slice(arc.start,arc.end+1);
   if(!Number.isInteger(arc.part)||!Number.isInteger(arc.start)||!Number.isInteger(arc.end)||arc.start<0||arc.end>=raw?.length
    ||!slice||(!equal(slice,arc.coordinates)&&!equal(slice.toReversed(),arc.coordinates)))fail('display arc is not an exact LSIB line slice');
  }else if(!Array.isArray(arc.banks)||arc.banks.length!==arc.coordinates.length||arc.banks.some((pair,j)=>{
   if(!Array.isArray(pair)||pair.length!==2||!pair.every(point)||equal(pair[0],pair[1]))return true;
   return arc.coordinates[j].some((v,k)=>Math.abs(v-(pair[0][k]+pair[1][k])/2)>1e-12);
  }))fail('surveyed bank midpoint differs');
 }
}

function proveNeighbors({sourceIndex,builtin,policy,ids,binding,rawSections,displaySections,readRaw,readCountry}){
 // Two simultaneous priority cutters subtract their union. This remains true
 // during a dated replacement and for its descendants if the union is equal.
 const cutters=new Map();
 for(const rule of policy.replacements){
  if(!dateOverlap(rule,binding))continue;
  if(ids.includes(rule.targetEntityId))fail('selected country has a dated replacement '+rule.targetEntityId);
  if(!ids.includes(rule.priorityEntityId))continue;
  const list=cutters.get(rule.targetEntityId)||[];
  list.push(rule);cutters.set(rule.targetEntityId,list);
 }
 for(const [id,rules] of cutters){
  if(rules.length!==2||!ids.every(owner=>rules.some(r=>r.priorityEntityId===owner))
    ||!equal([rules[0].validFrom,rules[0].validTo],[rules[1].validFrom,rules[1].validTo])
    ||compareTemporal(rules[0].validFrom,binding.validFrom)>0)fail('dated replacement is not paired '+id);
 }
 if((policy.parentRelations||[]).some(r=>dateOverlap(r,binding)&&[r.entityId,r.parentEntityId].some(id=>ids.includes(id))))
  fail('selected country has a dated parent dependency');
 const footprints=[...rawSections,...displaySections].map(section=>section.bounds);
 const readOnly=[];
 for(const source of sourceIndex.entities){
  const id=source.entityId;
  if(ids.includes(id)||!footprints.some(bounds=>overlaps(bounds,source.bbox))
    ||!territorialLifetimeIntervals(source.lifetime).some(interval=>dateOverlap(interval,binding)))continue;
  if(cutters.has(id)){
   const [rule]=cutters.get(id);
   if(territorialLifetimeIntervals(source.lifetime).some(life=>dateOverlap(life,binding)
    &&(!life.validTo||!rule.validTo||compareTemporal(life.validTo,rule.validTo,{leftBoundary:'end',rightBoundary:'end'})>0)))
    fail('replacement period does not cover '+id);
   readOnly.push({id,reason:'equal paired priority union'});continue;
  }
  const owner=builtin.sourceIdentities.find(row=>row.sourceEntityIds.includes(id));
  if(!owner)continue;
  if(ids.some(selected=>source.parentEntityId===selected))fail('selected country has a child dependency '+id);
  const rawPeer=readRaw(id);
  const historical=readCountry(owner.projectEntityId);
  for(const version of rawPeer.geometryVersions)if(dateOverlap(version,binding)&&reviewedBorderTouchesNeighbor(version.geometry,rawSections))
   fail('raw neighbor affected '+id+' '+version.versionId);
  for(const entry of historical.sourceBindings)if(dateOverlap(entry,binding)){
   const geometry=historical.geometries.find(g=>equal(entry.geometryRef,{id:g.id,version:g.version}));
   if(!geometry||reviewedBorderTouchesNeighbor(geometry.geojson,displaySections))fail('display neighbor affected '+id+' '+entry.validFrom);
  }
  readOnly.push({id,reason:'disjoint from the changed area'});
 }
 return readOnly;
}

export function buildReviewedBorderEdition({baseline,entityIds,receipt,readBaseline,readEvidence,sourceRoot,sourceIndexPath,builtinIndexPath,policyPath}){
 const selected=[...entityIds].sort();
 if(selected.length!==2||selected[0]===selected[1]||selected.some(id=>!/^state:[A-Z]{3}$/.test(id)))fail('exactly two country IDs required');
 const reportFiles=new Map();
 const archived=ref=>{
  if(!ref||!/^reports\/borders\/(?:[\w.-]+\/)*[\w.-]+$/.test(ref.reference)
    ||ref.reference.split('/').some(p=>p==='.'||p==='..')||!shaPattern.test(ref.sha256||''))fail('invalid archived review reference');
  const bytes=readEvidence(ref.reference);
  if(!Buffer.isBuffer(bytes)||digest(bytes)!==ref.sha256)fail('review bytes differ '+ref.reference);
  reportFiles.set(ref.reference,ref.sha256);return bytes;
 };
 const input=JSON.parse(archived(receipt));
 if(input.schemaVersion!==1||input.baseline!==baseline||!equal(input.entities.map(row=>row.entityId),selected))fail('reviewed revision or country scope differs');
 archived(input.visual);
 const json=p=>JSON.parse(readBaseline(p));
 const v2=json(sourceIndexPath),index=json(builtinIndexPath),policy=json(policyPath);
 if(index.inputHashes.policy!==coordinateDigest(policy))fail('reviewed historical policy differs');
 const rawPath=id=>sourceRoot+'/countries/'+id.replace(':','-')+'.json';
 const source=(id,read)=>decodeTerritorialSource(JSON.parse(read(rawPath(id))),p=>read(sourceRoot+'/'+p));
 const countryBase=builtinIndexPath.slice(0,builtinIndexPath.lastIndexOf('/')+1);
 const nativeBase=sourceIndexPath.slice(0,sourceIndexPath.lastIndexOf('/')+1);
 const readCountry=(owner,read=readBaseline,catalog=index)=>{
  const spec=catalog.entities.find(row=>row.entityId===owner);
  if(!spec)fail('country payload missing '+owner);
  return readBuiltinCountry(spec,catalog,p=>read(countryBase+p));
 };
 const old=selected.map(id=>source(id,readBaseline));
 const oldVersions=old.map((entity,i)=>{
  const selection=v2.views[0].selections.find(row=>row.entityId===entity.entityId);
  const version=entity.geometryVersions.find(v=>v.versionId===selection?.geometryVersionId);
  if(!version||version.validTo!==null||input.entities[i].rawBefore!==geometryDigest(version.geometry))fail('source preimage differs '+entity.entityId);
  return version;
 });
 const ownerIds=old.map(entity=>entity.sourceInfo.featureId);
 const countries=ownerIds.map((id,i)=>{
  const identity=index.sourceIdentities.find(row=>row.projectEntityId===id);
  if(!equal(identity?.sourceEntityIds,[selected[i]])||!equal(identity?.sourceFeatureIds,[id]))fail('merged display identity '+id);
  return readCountry(id);
 });
 const bindings=countries.map((country,i)=>{
  const matches=country.sourceBindings.filter(row=>row.sourceVersionId===oldVersions[i].versionId&&row.validTo===null);
  const [row]=matches;
  if(matches.length!==1||!row.validFrom)fail('unsupported current binding '+country.entityId);
  return row;
 });
 const {validFrom,validTo,previousDisplayThrough}=reviewedDisplayPeriod(bindings,oldVersions,input);
 const binding={validFrom,validTo};
 if(countries.some(country=>country.timelineRecords.parentRelations.some(row=>row.parentId&&dateOverlap(row,binding))))
  fail('selected country has a current parent dependency');
 const authority=input.displayAuthority?JSON.parse(archived(input.displayAuthority)):null;
 if(authority)validateDisplayedBorderAuthority(authority,input.sections,{baseline,entities:selected,readEvidence});
 const reviewed=authority?[]:input.entities.map(row=>{
  const origin=JSON.parse(archived(row.origin));
  const rawReview=JSON.parse(archived(row.rebased));
  archived(rawReview.source);archived(rawReview.priorPreparedSourceReview);
  if(rawReview.previousSharedArcReview)archived(rawReview.previousSharedArcReview);
  const originals=origin.sharedArcChanges.map(a=>a.original);
  let previous=-1;
  for(const {original} of rawReview.sharedArcChanges){
   const index=originals.findIndex(candidate=>equal(candidate,original));
   if(index<=previous)fail('rebased original chains differ '+row.entityId);
   previous=index;
  }
  return rawReview;
 });
 const rawChanges=authority?[]:reviewed[0].sharedArcChanges.map(a=>({before:[a.original.coordinates[0],a.original.coordinates.at(-1)],
  beforeSha256:a.previousCoordinatesSha256,after:a.original.coordinates}));
 const beforeRaw=oldVersions.map(v=>v.geometry),afterRaw=authority?beforeRaw:applyReviewedSharedArcs(beforeRaw,rawChanges);
 const beforeDisplay=countries.map((country,i)=>{
  const ref=bindings[i].geometryRef,g=country.geometries.find(g=>g.id===ref.id&&g.version===ref.version);
  if(!g||geometryDigest(g.geojson)!==input.entities[i].displayBefore)fail('display preimage differs '+country.entityId);
  return g.geojson;
 });
 if(!authority&&(input.sections.length!==rawChanges.length||input.sections.some((section,i)=>!carriesArc(section,rawChanges[i].after))))
  fail('display sections must carry the archived arcs in order');
 const afterDisplay=applyReviewedSharedArcs(beforeDisplay,input.sections);
 const rawSections=authority?[]:validateReviewedPair(beforeRaw,afterRaw,rawChanges,'raw');
 const displaySections=validateReviewedPair(beforeDisplay,afterDisplay,input.sections,'display');
 const dependencies=proveNeighbors({sourceIndex:v2,builtin:index,policy,ids:selected,binding,rawSections,displaySections,
  readRaw:id=>source(id,readBaseline),readCountry});

 const files=new Map(),nativeRows=new Map(),outCountries=[];
 const rawScope=selected.flatMap((id,i)=>[rawPath(id),sourceRoot+'/geometries/sha256-'+digest(geometryBytes(afterRaw[i]))+'.json']);
 const provenArcs=authority?authority.arcs.map(arc=>arc.coordinates):rawChanges.map(c=>c.after);
 const anchors=(authority?input.sections:rawChanges).flatMap(({before})=>[before[0],before.at(-1)]);
 const extent=coordinateBounds(input.sections.map(c=>c.after));
 for(const [i,entity] of old.entries()){
  const projected=structuredClone(entity),original=oldVersions[i],row=input.entities[i];
  const version=projected.geometryVersions.find(v=>v.versionId===original.versionId);
  const geometry=afterRaw[i],sha=geometryDigest(geometry),sourceId='dos-lsib-11.4-scoped-shared-arc';
  const resourcePath=rawScope[i*2+1];
  const resource=authority?json(rawPath(entity.entityId)).geometryVersions.find(v=>v.versionId===version.versionId).geometryResource:null;
  const master=authority?{reference:sourceRoot+'/'+resource.file,sha256:resource.sha256}:{reference:resourcePath,sha256:digest(geometryBytes(geometry))};
  const displayReview={schemaVersion:1,status:'passed',entityId:projected.entityId,versionId:version.versionId,
   validFrom:version.validFrom,validTo:version.validTo,geometrySha256:sha,master,source:input.displayAuthority??row.rebased,visual:input.visual,
   comparison:{reference:receipt,arcSha256:coordinateDigest(provenArcs),extent,scaleDenominator:10000000,
    projection:{definition:'+proj=aeqd +ellps=WGS84 +units=m',units:'metre',evidence:receipt}},
   method:'reviewed-display-generalization',reason:authority?.kind==='surveyed-bank-midpoints'?'Shared display line through surveyed bank midpoints.':
    authority?'Exact LSIB line selected using the Natural Earth display route.':'Exact shared LSIB sections with reviewed connections to the pinned display boundary.',
   parameters:{reviewedSectionCount:input.sections.length},topology:{status:'passed',evidence:receipt,
    checks:['validity','shared-boundary','union','gaps-overlaps','connectivity','holes-islands','dates']},
   counterpartVersions:[{entityId:selected[1-i],versionId:oldVersions[1-i].versionId,geometrySha256:geometryDigest(afterRaw[1-i])}],
   fixedAnchors:anchors};
  if(!authority){
   version.geometry=geometry;version.sourceId=sourceId;
   version.modernBoundarySupplement={...original.modernBoundarySupplement,sourceId,geometrySha256:sha,
    status:reviewed[i].status,adoptionMode:reviewed[i].method,priorPreparedAttribution:original.modernBoundarySupplement,
    sourceAdoptionReview:row.rebased,wholeCountryRaw:false};
   projected.sourceInfo={...projected.sourceInfo,sourceId,title:'Prepared current geometry with exact LSIB 11.4 shared arcs',geometrySha256:sha,geometryVersionId:version.versionId};
   const rawOptions={prefixes:rawScope,readEvidence};
   assertOriginalAuthoringSourceStorageChanges(projected,entity,rawOptions);
   assertHistoricalSourceStorageChanges(projected,entity,rawOptions);
   const rawApproved=structuredClone(projected);
   version.historicalProvenance={...version.historicalProvenance,displayDetailReview:displayReview};
   assertHistoricalSourceStorageChanges(projected,rawApproved,{prefixes:[rawPath(entity.entityId)],
    readEvidence:p=>p===resourcePath?geometryBytes(geometry):readEvidence(p)});
   assertHistoricalDisplayChanges(projected,entity);
   const {descriptor,geometries}=encodeTerritorialSource(projected);
   files.set(rawPath(entity.entityId),jsonBytes(descriptor));
   files.set(resourcePath,geometries.get(resourcePath.slice(sourceRoot.length+1)));
   const prior=v2.entities.find(r=>r.entityId===entity.entityId),descriptorBytes=jsonBytes(descriptor);
   const previous=readBaseline(nativeBase+prior.file);
   assertIndexedTerritorialChunk(prior,previous);
   const {stored}=selectTerritorialChunkBytes(descriptorBytes,previous);
   files.set(nativeBase+prior.file,stored);
   nativeRows.set(entity.entityId,territorialIndexEntry(projected,{sha256:digest(stored),compressedBytes:stored.length,
    decodedBytes:descriptorBytes.length,storageLayout:descriptor.storageLayout}));
  }

  const country=structuredClone(countries[i]),oldRef=bindings[i].geometryRef,display=afterDisplay[i];
  const shapeId='historical-world:'+coordinateDigest(display),next={id:shapeId,version:1};
  country.sourceBindings=replaceReviewedDisplayBinding(country.sourceBindings,bindings[i],next,binding,previousDisplayThrough);
  country.timelineRecords.geometryBindings=replaceReviewedDisplayBinding(country.timelineRecords.geometryBindings,bindings[i],next,binding,previousDisplayThrough);
  if(!country.sourceBindings.some(r=>equal(r.geometryRef,next))||!country.timelineRecords.geometryBindings.some(r=>equal(r.geometryRef,next)))
   fail('paired Viewer binding missing '+country.entityId);
  const stillUses=country.timelineRecords.geometryBindings.some(r=>equal(r.geometryRef,oldRef));
  country.geometries=country.geometries.flatMap(g=>g.id===oldRef.id&&g.version===oldRef.version
   ?[...(stillUses?[g]:[]),{...next,geojson:display}]:[g]);
  const entry=country.identity.properties.metadata.historicalTimeline.geometryVersions.find(v=>v.versionId===version.versionId);
  entry.historicalProvenance={...entry.historicalProvenance,displayDetailReview:{...displayReview,
   compiledDerivatives:[{...displayReview,entityId:country.entityId,validFrom,validTo,geometrySha256:geometryDigest(display),
    counterpartVersions:[{entityId:ownerIds[1-i],versionId:oldVersions[1-i].versionId,geometrySha256:geometryDigest(afterDisplay[1-i])}]}]}};
  outCountries.push(country);
 }
 const native={...v2,entities:v2.entities.map(row=>nativeRows.get(row.entityId)||row)};
 if(!authority)files.set(sourceIndexPath,jsonBytes(native));
 const catalogue=structuredClone(index);
 for(const [id,entry] of nativeRows)catalogue.inputHashes.sourceRevisions[id]=entry.sha256;
 catalogue.inputHashes.entities=coordinateDigest(catalogue.inputHashes.sourceRevisions);
 const encoded=encodeBuiltinCountries(catalogue,outCountries,new Map());
 finalizeBuiltinWorldFiles(catalogue,encoded,{previousIndex:index,readPreviousGeometry:file=>readBaseline(countryBase+file)});
 const outside=rows=>rows.filter(row=>!ownerIds.includes(row.entityId));
 if(!equal(outside(catalogue.entities),outside(index.entities)))fail('an unselected Viewer descriptor changed');
 const oldIndex=index.readIndex,newIndex=catalogue.readIndex;
 for(const [table,rows] of Object.entries(oldIndex.records)){
  if(!Array.isArray(rows))continue;
  const retained=records=>records.filter(row=>!ownerIds.includes(row.objectRef.id));
  if(!equal(retained(rows),retained(newIndex.records[table])))fail('an unselected Viewer interval changed '+table);
 }
 for(const [p,b] of encoded)files.set(countryBase+p,b);
 const readNext=p=>files.get(p)??readBaseline(p);
 const generated=(row,read)=>{
  const bytes=read(nativeBase+row.file);
  assertIndexedTerritorialChunk(row,bytes);
  const decoded=JSON.parse(gunzipSync(bytes));
  return decoded.storageLayout?decodeTerritorialSource(decoded,p=>read(sourceRoot+'/'+p)):decoded;
 };
 assertHistoricalStorageChanges({prefixes:[...files.keys()],sourceIndex:native,previousSourceIndex:v2,builtinIndex:catalogue,previousBuiltinIndex:index,
  readSource:row=>generated(row,readNext),readPreviousSource:row=>generated(row,readBaseline),
  readCountry:row=>readCountry(row.entityId,readNext,catalogue),readPreviousCountry:row=>readCountry(row.entityId),
  sourceFileChanged:row=>nativeRows.has(row.entityId),readRawSource:row=>source(row.entityId,readNext),
  countryFileChanged:row=>ownerIds.includes(row.entityId)});
 return issue({baseline,files,reports:Object.fromEntries([...reportFiles].sort(([a],[b])=>a.localeCompare(b))),
  plan:{entities:selected,binding,dependencies,writes:[...files.keys()].sort()}});
}

export function reviewedDisplayPeriod(bindings,versions,{displayValidFrom,previousDisplayThrough}){
 if(displayValidFrom===undefined){
  const {validFrom,validTo}=bindings[0];
  if(previousDisplayThrough!==undefined||bindings.some((row,i)=>row.validFrom!==validFrom||row.validFrom!==versions[i].validFrom))
   fail('an explicit common display period is required');
  return {validFrom,validTo};
 }
 const start=parseTemporal(displayValidFrom),end=parseTemporal(previousDisplayThrough);
 if(start?.precision!=='date'||end?.precision!=='date'||start.canonical!==displayValidFrom||end.canonical!==previousDisplayThrough
  ||!equal(temporalFollowingDay(end.endKey),start.startKey)||bindings.some(row=>row.validFrom&&compareTemporal(row.validFrom,start)>0))
  fail('the display period must begin within both current bindings and immediately follow the retained period');
 return {validFrom:displayValidFrom,validTo:null,previousDisplayThrough};
}

export function replaceReviewedDisplayBinding(rows,before,geometryRef,binding,previousDisplayThrough){
 let replaced=0;
 const next=rows.flatMap(row=>{
  if(!equal(row.geometryRef,before.geometryRef)||row.validFrom!==before.validFrom||row.validTo!==before.validTo)return [row];
  replaced++;
  const revised={...row,...binding,geometryRef};
  const parts=[];
  if(row.validFrom!==binding.validFrom){
   if(!previousDisplayThrough)fail('missing retained display period end');
   if(row.id)revised.id=row.id+':reviewed:'+binding.validFrom;
   parts.push({...row,validTo:previousDisplayThrough});
  }
  parts.push(revised);
  if(binding.validTo!==row.validTo){
   if(!binding.validTo||(row.validTo&&compareTemporal(binding.validTo,row.validTo)>=0))fail('replacement extends outside display interval');
   const following=temporalFollowingDay(parseTemporal(binding.validTo).endKey);
   const start=String(following[0]).padStart(4,'0')+'-'+String(following[1]).padStart(2,'0')+'-'+String(following[2]).padStart(2,'0');
   parts.push({...row,...(row.id?{id:row.id+':retained:'+start}:{}),validFrom:start});
  }
  return parts;
 });
 if(replaced!==1)fail('a unique current display binding is required');
 return next;
}

function findReviewedTimelineBinding(country,binding){
 const rows=country.timelineRecords.geometryBindings.filter(row=>
  (!row.validFrom||(binding.validFrom&&compareTemporal(row.validFrom,binding.validFrom)<=0))&&
  (!row.validTo||(binding.validTo&&compareTemporal(row.validTo,binding.validTo)>=0))&&
  sameCountryGeometry(country,row.geometryRef,binding.geometryRef));
 if(rows.length!==1)return null;
 const [row]=rows;
 if(row.validFrom===binding.validFrom)return {row};
 if(!binding.validFrom||parseTemporal(binding.validFrom).precision!=='date')return null;
 const prior=new Date(Date.parse(binding.validFrom+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 return {row,previousDisplayThrough:prior};
}

export function applyWorldPolygonsDisplay(country,replacements,source,cutover){
 return applyReviewedDisplayGeometry(country,replacements,source,cutover,'worldPolygonsDisplay');
}

export function applyLsibDisplay(country,feature,source,cutover,readBaseline){
 const timeline=country.identity.properties.metadata.historicalTimeline;
 const current=country.sourceBindings.filter(row=>row.validTo===null);
 const [binding]=current;
 const properties=feature.properties;
 if(current.length!==1||country.entityId!==feature.id||timeline.entityId!==properties?.sourceEntityId
  ||!equal(binding.geometryRef,properties.before)||!Array.isArray(properties.wpIds)||!properties.wpIds.length)
  fail('LSIB display candidate differs from the current object or geometry');
 const version=timeline.geometryVersions.find(row=>row.versionId===binding.sourceVersionId);
 const provenance=version?.historicalProvenance;
 const approved=[...(provenance?.lsibDisplay??[]),...(provenance?.worldPolygonsDisplay??[])]
  .find(row=>row.validFrom===binding.validFrom&&row.validTo===binding.validTo);
 const {wpIds,division}=approvedLsibSource({sourceId:timeline.entityId,review:approved},readBaseline);
 if(!equal(properties.wpIds,wpIds)||!equal(properties.divisionSource,division?.source))
  fail('LSIB display differs from the approved World Polygons source');
 assertLsibPolygon(feature.geometry);
 return applyReviewedDisplayGeometry(country,[{binding,geometry:feature.geometry,featureIds:properties.wpIds,
  ...(division?{divisionSource:division.source}:{})}],
  source,cutover,'lsibDisplay');
}

function assertLsibPolygon(geometry){
 if(!['Polygon','MultiPolygon'].includes(geometry?.type)||!Array.isArray(geometry.coordinates)||!parts(geometry).length
  ||parts(geometry).some(polygon=>!Array.isArray(polygon)||!polygon.length||polygon.some(ring=>
   !Array.isArray(ring)||ring.length<4||!equal(ring[0],ring.at(-1))||!ring.every(point))))
  fail('LSIB display candidate requires closed geographic polygon rings');
}

function historicalLsibReplacement(country,row){
 const timeline=country.identity.properties.metadata.historicalTimeline;
 const bindings=country.sourceBindings.filter(binding=>binding.sourceVersionId===row.sourceVersionId
  &&binding.validFrom===row.validFrom&&binding.validTo===row.validTo&&equal(binding.geometryRef,row.before));
 if(country.entityId!==row.entityId||timeline.entityId!==row.sourceEntityId||row.validTo==null||bindings.length!==1)
  fail('historical display binding differs from the selected object, dates or previous shape');
 assertLsibPolygon(row.geometry);
 return {binding:bindings[0],geometry:row.geometry};
}

export function applyHistoricalLsibDisplay(country,row,source){
 return applyReviewedDisplayGeometry(country,[historicalLsibReplacement(country,row)],
  source,undefined,'historicalLsibDisplay');
}

function applyReviewedDisplayGeometry(country,replacements,source,cutover,provenanceField){
 const next=structuredClone(country);
 const timeline=next.identity.properties.metadata.historicalTimeline;
 for(const {binding,geometry,featureId,featureIds,sourceMemberEntityId,divisionSource} of replacements){
  const before=next.geometries.find(g=>equal({id:g.id,version:g.version},binding.geometryRef));
  const version=timeline.geometryVersions.find(v=>v.versionId===binding.sourceVersionId);
  if(!before||!version||!['Polygon','MultiPolygon'].includes(geometry?.type)||!parts(geometry).length)
   fail('invalid World Polygons binding '+country.entityId);
  if(geometryDigest(before.geojson)===geometryDigest(geometry))continue;
  const ref={id:'historical-world:'+coordinateDigest(geometry),version:1};
  const {previousDisplayThrough,validFrom,validTo}=cutover?reviewedDisplayPeriod([binding],[version],cutover):binding;
  const dates={validFrom,validTo};
  const scheduled=findReviewedTimelineBinding(next,binding);
  if(!scheduled)fail('invalid World Polygons timeline binding '+country.entityId);
  next.sourceBindings=replaceReviewedDisplayBinding(next.sourceBindings,binding,ref,dates,previousDisplayThrough);
  next.timelineRecords.geometryBindings=replaceReviewedDisplayBinding(next.timelineRecords.geometryBindings,
   scheduled.row,ref,dates,previousDisplayThrough??scheduled.previousDisplayThrough);
  if(!next.geometries.some(g=>g.id===ref.id&&g.version===ref.version))next.geometries.push({...ref,geojson:geometry});
  const provenance=version.historicalProvenance??={};
  const previousReviews=(provenance[provenanceField]??[]).filter(row=>row.validFrom!==dates.validFrom||row.validTo!==dates.validTo);
  provenance[provenanceField]=[...previousReviews,{...dates,...(featureIds?{featureIds}:featureId?{featureId}:{}),source,
   ...(sourceMemberEntityId?{sourceMemberEntityId}:{}),
   ...(divisionSource?{divisionSource}:{}),
   previousGeometrySha256:geometryDigest(before.geojson),geometrySha256:geometryDigest(geometry)}];
 }
 const retained=[...next.sourceBindings,...next.timelineRecords.geometryBindings];
 next.geometries=next.geometries.filter(g=>retained.some(r=>r.geometryRef.id===g.id&&r.geometryRef.version===g.version));
 return next;
}

export function buildLsibDisplayEdition({baseline,readBaseline,indexPath,sourceBytes,expectedDisplayValidFrom}){
 const evidence=JSON.parse(gunzipSync(sourceBytes));
 const {features,displayValidFrom,previousDisplayThrough}=evidence;
 if(evidence.type!=='FeatureCollection'||evidence.baseline!==baseline||displayValidFrom!==expectedDisplayValidFrom
  ||!Array.isArray(features)||!features.length
  ||new Set(features.map(row=>row.id)).size!==features.length||evidence.method!=='geos-coverage-visvalingam-whyatt')
  fail('LSIB display evidence does not match the pinned Viewer edition');
 const lsib=JSON.parse(readBaseline('tools/historical-library/sources/lsib-11.4/provenance.json'));
 const wp=JSON.parse(gunzipSync(readBaseline(worldPolygonsDisplayEvidencePath())));
 const sourceLayer=[
  ['DoS_WP_11_4','DoS_WP_Shoreline'],
  ['DoS_WP_11_4_G65','DoS_WP_Shoreline_G65'],
 ].some(([polygon,shore])=>evidence.source?.polygonLayer===polygon&&evidence.source?.shorelineLayer===shore);
 if(evidence.source?.lsibVersion!=='11.4'||evidence.source.boundarySha256!==lsib.masterSha256
  ||evidence.source.worldPolygonsSha256!==wp.sourcePackageSha256
  ||!sourceLayer
  ||!Number.isFinite(evidence.toleranceDegrees)||evidence.toleranceDegrees<=0||evidence.toleranceDegrees>=1)
  fail('LSIB display evidence uses an unverified GIS source or tolerance');
 const sha256=digest(sourceBytes),reference=lsibDisplayEvidencePath(sha256);
 const index=JSON.parse(readBaseline(indexPath)),nextIndex=structuredClone(index);
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const bySourceId=new Map(features.map(row=>[row.properties.sourceEntityId,row]));
 for(const {properties} of features){
  if(!properties.divisionSource)continue;
  const {reference:proofPath,sha256:proofHash}=properties.divisionSource;
  const proof=readBaseline(proofPath);
  if(digest(proof)!==proofHash)fail('LSIB retained division evidence differs');
  const division=JSON.parse(gunzipSync(proof)).partitions?.find(row=>row.featureId===properties.wpIds[0]
   &&[row.ownerEntityId,row.memberEntityId].includes(properties.sourceEntityId));
  if(!division||![division.ownerEntityId,division.memberEntityId].every(id=>
   equal(bySourceId.get(id)?.properties.divisionSource,properties.divisionSource)))
   fail('LSIB display requires both sides of the approved division');
 }
 const changed=features.flatMap(feature=>{
  const entry=index.entities.find(row=>row.entityId===feature.id);
  if(!entry)fail('LSIB display candidate has no existing Viewer object '+feature.id);
  const prior=readBuiltinCountry(entry,index,file=>readBaseline(directory+file));
  const next=applyLsibDisplay(prior,feature,{reference,sha256},{displayValidFrom,previousDisplayThrough},readBaseline);
  const replacements=assertHistoricalCompiledChanges(next,prior,{readDisplayEvidence:p=>p===reference?sourceBytes:null});
  // A reviewed division can include the exact retained side to prove the pair.
  if(replacements===0&&feature.properties.divisionSource&&equal(next,prior))return [];
  if(replacements!==1)
   fail('LSIB display candidate did not produce exactly one new display binding '+feature.id);
  return [next];
 });
 if(!changed.length)fail('LSIB display evidence contains no changed geometry');
 const encoded=encodeBuiltinCountries(nextIndex,changed,new Map());
 finalizeBuiltinWorldFiles(nextIndex,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],nextIndex.readIndex.records[field]))fail('LSIB display changed '+field);
 const files=new Map([...encoded].map(([file,bytes])=>[directory+file,bytes]));
 files.set(reference,sourceBytes);
 return issue({baseline,files,reports:{},plan:{changed:changed.map(country=>country.entityId),held:evidence.held}});
}

const replacedDisplayClaims=['worldPolygonsDisplay','lsibDisplay','historicalLsibDisplay'];

function loadReviewedCountries(index,indexPath,entries,readFiles){
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const refs=new Set(entries.flatMap(entry=>entry.geometryRefs.map(ref=>JSON.stringify([ref.id,ref.version]))));
 const files=new Set(entries.flatMap(entry=>(entry.parts??[entry]).map(spec=>spec.file)));
 for(const asset of index.geometryAssets)if(refs.has(JSON.stringify([asset.id,asset.version])))
  for(const spec of builtinGeometryFiles(asset))files.add(spec.file);
 const resources=readFiles([...files].map(file=>directory+file));
 return entries.map(entry=>readBuiltinCountry(entry,index,file=>resources.get(directory+file)));
}

function measuredAlignmentImprovement({beforeMetres, afterMetres}) {
 const metric=value=>Array.isArray(value)&&value.length===2&&value.every(row=>Array.isArray(row)&&row.length===2&&row.every(Number.isFinite));
 return metric(beforeMetres)&&metric(afterMetres)
  &&beforeMetres.every((row,i)=>row.every((value,j)=>value-afterMetres[i][j]>=-.05))
  &&beforeMetres.some((row,i)=>row.some((value,j)=>value-afterMetres[i][j]>=5));
}

function verifyNeAlignmentPartition(candidate, before) {
 const {outer,shared,connected}=candidate.partition;
 const changes=new Map(candidate.changes.map(row=>[row.id,row.geometry]));
 if(candidate.sections.length||!changes.has(candidate.target)||changes.size!==before.size
   ||changes.size!==candidate.changes.length||!Array.isArray(shared)||!shared.length
   ||!Array.isArray(connected)||connected.length!==2||connected[0]===connected[1])
  fail('Invalid NE alignment display partition');
 const exterior={type:'Polygon',coordinates:[outer]};
 assertLsibPolygon(exterior);
 const budget=geometry=>parts(geometry).flat().reduce((sum,ring)=>sum+ring.length-1,0);
 const remaining=new Map();
 const directed=(a,b)=>JSON.stringify([a,b]);
 for(const [id,geometry] of changes){
  assertLsibPolygon(geometry);
  const previous=before.get(id);
  if(!previous||previous.type!==geometry.type||parts(previous).length!==parts(geometry).length
    ||budget(previous)!==budget(geometry)||equal(previous,geometry))
   fail('NE alignment partition changed a display component or its vertex budget');
  if(!globalThis.PandoLabPolygonGeometry.normalizePolygonGeometry(geometry))fail('Empty NE alignment partition member');
  for(const ring of parts(geometry).flat())for(let i=1;i<ring.length;i++){
   const key=directed(ring[i-1],ring[i]);
   if(equal(ring[i-1],ring[i])||remaining.has(key))fail('Duplicate NE alignment partition edge');
   remaining.set(key,id);
  }
 }
 let matchedConnection=false;
 for(const {owners,coordinates} of shared){
  if(!Array.isArray(owners)||owners.length!==2||owners[0]===owners[1]
    ||!owners.every(id=>changes.has(id))||!Array.isArray(coordinates)||coordinates.length<2||!coordinates.every(point))
   fail('Invalid declared NE alignment partition boundary');
  let direction;
  for(let i=1;i<coordinates.length;i++){
   const line=directed(coordinates[i-1],coordinates[i]);
   const reverse=directed(coordinates[i],coordinates[i-1]);
   const left=remaining.get(line),right=remaining.get(reverse);
   const forward=left===owners[0]&&right===owners[1];
   if((!forward&&!(left===owners[1]&&right===owners[0]))||(direction!==undefined&&direction!==forward))
    fail('NE alignment partition boundary must be reciprocal and continuous');
   direction=forward;
   remaining.delete(line);
   remaining.delete(reverse);
  }
  matchedConnection ||= connected.every(id=>owners.includes(id));
 }
 for(let i=1;i<outer.length;i++)if(!remaining.delete(directed(outer[i-1],outer[i])))
  fail('NE alignment partition exterior differs from its reviewed outline');
 if(remaining.size||!matchedConnection)fail('NE alignment partition has an undeclared edge or missing connection');
 const members=[...changes.values()].map(parts);
 for(let i=0;i<members.length;i++)for(let j=i+1;j<members.length;j++){
  if(clip.intersection(members[i],members[j]).length)fail('NE alignment partition overlaps');
 }
 if(clip.xor(clip.union(...members),parts(exterior)).length)fail('NE alignment partition has a gap outside its boundaries');
}

function verifyNeAlignmentCoastalSplit(candidate,before){
 const {target,changes,sections,coastalSplit}=candidate;
 const {partIndex,indices,source}=coastalSplit??{};
 const [start,finish]=Array.isArray(indices)?indices:[];
 const original=before.get(target);
 const [change]=changes;
 const updated=change?.geometry;
 if(changes.length!==1||change.id!==target||sections.length||candidate.partition!==undefined
  ||candidate.coastalMerges!==undefined||candidate.junctions!==undefined
  ||original?.type!=='MultiPolygon'||updated?.type!=='MultiPolygon'
  ||!Number.isInteger(partIndex)||partIndex<0||!original.coordinates[partIndex]
  ||!/^https:\/\//.test(source?.url??'')||!source?.datum||!measuredAlignmentImprovement(coastalSplit))
  fail('Invalid reviewed coastal split');
 assertLsibPolygon(updated);
 const previous=original.coordinates;
 const next=updated.coordinates;
 const mainland=next[partIndex],island=next.at(-1);
 const [old]=previous[partIndex];
 if(next.length!==previous.length+1||island.length!==1
  ||previous.some((polygon,index)=>index!==partIndex&&!equal(polygon,next[index]))
  ||!equal(previous[partIndex].slice(1),mainland.slice(1)))
  fail('A reviewed coastal split changes an unreviewed polygon');
 const [ring]=mainland;
 const [detached]=island;
 if(!Number.isInteger(start)||!Number.isInteger(finish)||start<0||finish<=start||finish>=old.length
  ||ring.length+detached.length-1!==old.length
  ||!equal(old.slice(0,start+1),ring.slice(0,start+1))
  ||!equal(old.slice(finish),ring.slice(-(old.length-finish))))
  fail('A reviewed coastal split changes an unreviewed coast or its vertex budget');
 if(!clip.intersection(previous[partIndex],island).length
  ||clip.union(mainland,island).length!==2
  ||next.slice(0,-1).some(polygon=>clip.intersection(polygon,island).length)
  ||next.slice(0,-1).some((polygon,index)=>index!==partIndex&&clip.intersection(mainland,polygon).length))
  fail('A reviewed coastal split must preserve separated land components');
 const coastEdges=new Set();
 for(let i=start+1;i<=finish;i++){
  coastEdges.add(JSON.stringify([old[i-1],old[i]]));
  coastEdges.add(JSON.stringify([old[i],old[i-1]]));
 }
 const added=clip.difference([mainland,island],[previous[partIndex]]);
 for(const [id,geometry] of before){
  if(id===target)continue;
  for(const polygon of parts(geometry))for(const boundary of polygon)
   for(let i=1;i<boundary.length;i++)
    if(coastEdges.has(JSON.stringify(boundary.slice(i-1,i+1))))fail('A reviewed coastal split changes a shared boundary');
  if(added.length&&clip.intersection(added,parts(geometry)).length)
   fail('A reviewed coastal split overlaps another territory');
 }
}

export function verifyNeAlignmentChanges(candidate, before) {
 if(candidate.coastalSplit!==undefined)return verifyNeAlignmentCoastalSplit(candidate,before);
 if(candidate.partition!==undefined)return verifyNeAlignmentPartition(candidate,before);
 const changed=new Map(candidate.changes.map(row=>[row.id,row.geometry]));
 const target=before.get(candidate.target),updated=changed.get(candidate.target);
 const partIndex=candidate.partIndex??0;
 if(!target||!updated||!['Polygon','MultiPolygon'].includes(target.type)||updated.type!==target.type
   ||!Number.isInteger(partIndex)||partIndex<0||(target.type==='MultiPolygon'&&candidate.partIndex===undefined)
   ||changed.size!==candidate.changes.length||[...changed.keys()].some(id=>!before.has(id)))
  fail('NE alignment requires an unchanged target ring structure');
 const originalParts=parts(target),retainedParts=parts(updated);
 if(partIndex>=originalParts.length)
  fail('NE alignment requires an unchanged target ring structure');
 const sectionsByPart=new Map();
 for(const section of candidate.sections){
  const index=section.partIndex??partIndex;
  if(!Number.isInteger(index)||!originalParts[index])fail('Invalid NE alignment polygon index');
  if(!sectionsByPart.has(index))sectionsByPart.set(index,[]);
  sectionsByPart.get(index).push(section);
 }
 const coastalMerges=candidate.coastalMerges??[];
 if(!Array.isArray(coastalMerges)||(coastalMerges.length&&target.type!=='MultiPolygon'))
  fail('Invalid reviewed coastal component merges');
 const absorbed=new Set();
 for(const merge of coastalMerges){
  const {partIndex:component,intoPartIndex:recipient,source}=merge??{};
  if(!Number.isInteger(component)||originalParts[component]?.length!==1||absorbed.has(component)
    ||sectionsByPart.has(component)||!Number.isInteger(recipient)
    ||!sectionsByPart.get(recipient)?.some(section=>section.status==='corrected'&&section.owner==='COAST')
    ||!/^https:\/\//.test(source?.url??'')||!source?.datum)
   fail('Invalid reviewed coastal component merge');
  absorbed.add(component);
 }
 if(originalParts.length!==retainedParts.length+absorbed.size)
  fail('NE alignment requires an unchanged target ring structure');
 let retainedIndex=0;
 const updatedParts=originalParts.map((_,i)=>absorbed.has(i)?null:retainedParts[retainedIndex++]);
 if(candidate.junctions!==undefined&&!Array.isArray(candidate.junctions))fail('Invalid surveyed junction list');
 const junctions=candidate.junctions??[];
 if(junctions.some(junction=>!sectionsByPart.has(junction.partIndex??partIndex)))
  fail('Surveyed junction has no reviewed polygon');
 if(originalParts.some((part,i)=>!absorbed.has(i)&&(sectionsByPart.has(i)
  ?!equal(part.slice(1),updatedParts[i].slice(1)):!equal(part,updatedParts[i]))))
  fail('NE alignment changes an unreviewed target ring or polygon');
 const edges=new Map();
 for(const [id,geometry] of before)if(id!==candidate.target)for(const part of parts(geometry))for(const chain of part)
  for(let i=1;i<chain.length;i++)edges.set(JSON.stringify([chain[i],chain[i-1]]),id);
 for(const index of absorbed){
  const ring=originalParts[index][0];
  for(let i=1;i<ring.length;i++){
   const a=ring[i-1],b=ring[i];
   if(edges.has(JSON.stringify([a,b]))||edges.has(JSON.stringify([b,a])))
    fail('A reviewed coastal component merge changes a shared boundary');
  }
 }
 const moves=new Map(),replayed=new Map([...before].map(([id,geometry])=>[id,structuredClone(geometry)]));
 const recordMove=(position,updated,owners)=>{
  const key=JSON.stringify(position);
  if(moves.has(key)||!point(updated))fail('NE alignment has a conflicting or invalid coordinate');
  moves.set(key,{position:updated,owners});
 };
 const targetEdges=new Set();
 for(const part of originalParts)for(const chain of part)for(let i=1;i<chain.length;i++)
  targetEdges.add(JSON.stringify([chain[i-1],chain[i]]));
 for(const [selected,sections] of sectionsByPart){
  const ring=originalParts[selected][0],next=updatedParts[selected][0];
  if(!ring||!next||next.length!==ring.length)fail('NE alignment requires an unchanged target ring structure');
  const endpoints=new Map();
  const first=sections[0],last=sections.at(-1),lastIndex=ring.length-1;
  if(first.status==='corrected'&&last.status==='corrected'&&first.owner===last.owner
    &&first.indices[0]===0&&last.indices[1]===lastIndex
    &&equal(ring[0],ring[lastIndex])&&equal(next[0],next[lastIndex])&&!equal(ring[0],next[0])){
   endpoints.set(0,next[0]);endpoints.set(lastIndex,next[0]);
   recordMove(ring[0],next[0],first.owner==='COAST'?[candidate.target]:[candidate.target,first.owner]);
  }
  for(const junction of junctions.filter(row=>(row.partIndex??partIndex)===selected)){
   const {index,before:prior,after:updated,peers,third,source}=junction;
   const coastal=junction.kind==='coast';
   const last=ring.length-1;
   if(!Number.isInteger(index)||index<0||index>=last||endpoints.has(index)
     ||(junction.kind!==undefined&&!coastal)
     ||!equal(ring[index],prior)||equal(prior,updated)||!point(updated)
     ||!equal(updated,next[index])||!/^https:\/\//.test(source?.url??'')||!source?.datum)
    fail('Invalid surveyed junction');
   const preceding=index===0?last-1:index-1;
   const arms=[edges.get(JSON.stringify([ring[preceding],prior])),edges.get(JSON.stringify([prior,ring[index+1]]))];
   const neighbours=arms.filter(owner=>owner!==undefined);
   if(!Array.isArray(peers)||peers.length!==(coastal?1:2)||new Set(arms).size!==2
     ||neighbours.length!==peers.length||!neighbours.every(owner=>before.has(owner)&&peers.includes(owner)))
    fail('Surveyed junction does not connect the declared neighbours');
   const a=third?.before,b=third?.after;
   if(!Array.isArray(a)||!Array.isArray(b)||a.length<2||a.length!==b.length||!a.every(point)||!b.every(point)
     ||!equal(a[0],prior)||!equal(b[0],updated)||!equal(a.at(-1),b.at(-1))
     ||!third.sourceId||!measuredAlignmentImprovement(third))
    fail('Invalid surveyed junction third arm');
   for(let i=1;i<a.length;i++){
    const forward=JSON.stringify([a[i-1],a[i]]),backward=JSON.stringify([a[i],a[i-1]]);
    const left=edges.get(forward),right=edges.get(backward);
    const valid=coastal
      ?!targetEdges.has(forward)&&!targetEdges.has(backward)
        &&((left===peers[0]&&right===undefined)||(right===peers[0]&&left===undefined))
      :left!==right&&peers.includes(left)&&peers.includes(right);
    if(!valid)fail('Invalid surveyed junction third arm ownership');
    if(i<a.length-1&&!equal(a[i],b[i]))recordMove(a[i],b[i],peers);
   }
   endpoints.set(index,updated);
   if(index===0)endpoints.set(last,updated);
   recordMove(prior,updated,[candidate.target,...peers]);
  }
  let cursor=0;
  for(const section of sections){
   const {owner,indices:[start,finish],status}=section;
   if(start!==cursor||!Number.isInteger(finish)||finish<=start||finish>=ring.length
    ||!equal(endpoints.get(start)??ring[start],next[start])||!equal(endpoints.get(finish)??ring[finish],next[finish]))
    fail('NE alignment sections must cover the ring at verified endpoints');
   for(let edge=start;edge<finish;edge++)if((edges.get(JSON.stringify(ring.slice(edge,edge+2)))??'COAST')!==owner)
    fail('NE alignment changes the existing shared boundary ownership');
   const actual=next.slice(start,finish+1),original=ring.slice(start,finish+1);
   if(status==='held'&&!equal(actual,original))fail('NE alignment changes a held section');
   if(status==='corrected'){
    if(equal(actual,original)||!measuredAlignmentImprovement(section))
     fail('NE alignment has no measured positional improvement');
    for(let i=start+1;i<finish;i++)if(!equal(ring[i],next[i])){
     recordMove(ring[i],next[i],[candidate.target,owner]);
    }
   }else if(status!=='held')fail('Unknown NE alignment section result');
   cursor=finish;
  }
  if(cursor!==ring.length-1)fail('NE alignment must review the complete exterior');
 }
 if(!moves.size)fail('NE alignment must include a coordinate correction');
 for(const [id,geometry] of replayed)for(const part of parts(geometry))for(const chain of part)
  for(let i=0;i<chain.length;i++){
   const edit=moves.get(JSON.stringify(chain[i]));
   if(edit&&edit.owners.includes(id))chain[i]=edit.position;
  }
 if(absorbed.size){
  const geometry=replayed.get(candidate.target);
  geometry.coordinates=geometry.coordinates.filter((_,i)=>!absorbed.has(i));
 }
 for(const [id,geometry] of replayed)if(!equal(geometry,changed.get(id)??before.get(id)))
  fail('NE alignment differs from the reciprocal shared boundary for '+id);
}

export function buildReviewedNeAlignment({baseline,readBaseline,readBaselineFiles,indexPath,sourceBytes}){
 const input=JSON.parse(sourceBytes);
 if(input.schemaVersion!==1||input.baseline!==baseline||input.method!=='ne-connected-arc-displacement'
  ||input.projection!=='EPSG:3035'||!Array.isArray(input.scope)||new Set(input.scope).size!==input.scope.length
  ||!Array.isArray(input.changes)||!Array.isArray(input.sections))
  fail('Invalid NE display alignment evidence');
 const index=JSON.parse(readBaseline(indexPath)),next=structuredClone(index);
 const lsib=JSON.parse(readBaseline('tools/historical-library/sources/lsib-11.4/provenance.json'));
 const world=JSON.parse(gunzipSync(readBaseline(worldPolygonsDisplayEvidencePath())));
 if(input.source?.boundarySha256!==lsib.masterSha256||input.source?.worldPolygonsSha256!==world.sourcePackageSha256
  ||input.source?.shorelineLayer!=='DoS_WP_Shoreline')
  fail('NE alignment GIS source identity differs');
 const entries=input.scope.map(id=>index.entities.find(row=>row.entityId===id));
 if(entries.some(row=>!row))fail('NE alignment references an absent Viewer object');
 const countries=loadReviewedCountries(index,indexPath,entries,readBaselineFiles);
 const source=new Map(countries.map(country=>{
  const rows=country.sourceBindings.filter(row=>row.validTo===null),[binding]=rows;
  if(rows.length!==1)fail('NE alignment requires one open display binding');
  const geometry=country.geometries.find(row=>equal({id:row.id,version:row.version},binding.geometryRef))?.geojson;
  if(!geometry)fail('NE alignment is missing its current shape');
  return [country.entityId,{country,binding,geometry}];
 }));
 verifyNeAlignmentChanges(input,new Map([...source].map(([id,row])=>[id,row.geometry])));
 const sha256=digest(sourceBytes),reference='assets/data/builtin-world/source/ne-alignment/'+sha256+'.json';
 const changed=input.changes.map(feature=>{
  const {country,binding}=source.get(feature.id);
  if(!equal(binding.geometryRef,feature.before))fail('NE alignment shape preimage changed');
  assertLsibPolygon(feature.geometry);
  return applyReviewedDisplayGeometry(country,[{binding,geometry:feature.geometry}],{reference,sha256},undefined,'neAlignment');
 });
 const encoded=encodeBuiltinCountries(next,changed,new Map());
 finalizeBuiltinWorldFiles(next,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],next.readIndex.records[field]))fail('NE alignment changed '+field);
 const undated=row=>({...row,geometryRef:null});
 if(!equal(index.readIndex.records.geometryBindings.map(undated),next.readIndex.records.geometryBindings.map(undated)))
  fail('NE alignment changed geometry binding dates');
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const files=new Map([...encoded].map(([path,bytes])=>[directory+path,bytes]));
 files.set(reference,sourceBytes);
 return issue({baseline,files,reports:{},plan:{changed:changed.map(row=>row.entityId),reference}});
}

function replaceReviewedSplineReach(geometry,before,after,captureExterior){
 const found=[];
 for(const polygon of parts(geometry))for(const ring of polygon){
  const count=ring.length-1;
  if(before.length>count+1)continue;
  const body=ring.slice(0,-1),copy=body.concat(body);
  for(let start=0;start<count;start++)
   if(equal(copy[start],before[0])&&equal(copy.slice(start,start+before.length),before)){
    const end=start+before.length-1;
    const replacement=end<=count
     ?ring.slice(0,start).concat(after,ring.slice(end+1))
     :after.slice(0,-1).concat(copy.slice(end,start+count),[after[0]]);
    found.push({polygon,ring,replacement});
   }
 }
 if(found.length!==1)fail('Spline reach must occur exactly once in its owner ring');
 const {polygon,ring,replacement}=found[0];
 if(replacement.length<4)fail('Spline reach collapses its owner ring');
 const originalExterior=captureExterior&&ring===polygon[0]?ring.slice():null;
 ring.splice(0,ring.length,...replacement);
 return {polygon,originalExterior};
}

function splineEdgeKey(a,b){
 const left=JSON.stringify(a),right=JSON.stringify(b);
 return left<right?left+'|'+right:right+'|'+left;
}

function validSplineMetrics(rows){
 return Array.isArray(rows)&&rows.length===2&&rows.every(row=>row
  &&[row.p95,row.maximum,row.above1km,row.longestAbove1km].every(v=>Number.isFinite(v)&&v>=0)
  &&row.maximum>=row.p95&&row.longestAbove1km<=row.above1km);
}

function acceptedSplineMetrics(rows){
 return validSplineMetrics(rows)&&rows.every(row=>row.p95<=1000&&row.maximum<=2000&&row.longestAbove1km<=1000);
}

function validSplineReference(reference,ownerCount){
 const coast=ownerCount===1;
 if(!reference?.layer||!Array.isArray(reference.featureIds)||!reference.featureIds.length
  ||!reference.featureIds.every(Number.isSafeInteger)
  ||!Array.isArray(reference.interval)||reference.interval.length!==2
  ||!reference.interval.every(n=>Number.isFinite(n)&&n>=0)
  ||reference.interval[0]===reference.interval[1])return false;
 if(!reference.source)return reference.layer===(coast?'DoS_WP_Shoreline':'DoS_LSIB_11_4');
 const {url,edition,license,sha256}=reference.source;
 return reference.kind===(coast?'coast':'border')&&URL.canParse(url)&&new URL(url).protocol==='https:'
  &&typeof edition==='string'&&edition.trim().length>0&&typeof license==='string'&&license.trim().length>0
  &&shaPattern.test(sha256);
}

function collectHeldSplineEdges(geometry,sections){
 const held=new Set();
 const rings=parts(geometry).map(polygon=>polygon.map(ring=>{
  const body=ring.slice(0,-1);
  const coordinates=body.filter((coordinate,index)=>!equal(coordinate,body[(index+1)%body.length]));
  if(coordinates.length<3)fail('Spline review has a degenerate boundary ring');
  return {coordinates,covered:new Uint8Array(coordinates.length)};
 }));
 for(const row of sections){
  const ring=Array.isArray(row.ring)&&rings[row.ring[0]]?.[row.ring[1]];
  if(!ring)fail('Spline review must account for the entire country boundary');
  const {coordinates,covered}=ring;
  const start=coordinates.findIndex(point=>equal(point,row.from));
  if(start<0)fail('Spline review must account for the entire country boundary');
  const count=coordinates.length;
  let end=start;
  do{
   const edge=end%count;
   if(covered[edge])fail('Spline review must account for the entire country boundary exactly once');
   covered[edge]=1;
   if(row.status==='held')held.add(splineEdgeKey(coordinates[edge],coordinates[(edge+1)%count]));
   end++;
  }while(end-start<count&&!equal(coordinates[end%count],row.to));
  if(!equal(coordinates[end%count],row.to))
   fail('Spline review must account for the entire country boundary');
 }
 if(rings.some(polygon=>polygon.some(({covered})=>covered.includes(0))))
  fail('Spline review must account for the entire country boundary');
 return held;
}

export function verifySplineAlignmentChanges(receipt,initial){
 const {target,edits,changes}=receipt;
 if(!initial.has(target)||!Array.isArray(edits)||!Array.isArray(changes)
  ||(!edits.length&&!receipt.sections?.length)||new Set(changes.map(row=>row.id)).size!==changes.length)
  fail('Invalid spline reach receipt');
 const held=receipt.sections?collectHeldSplineEdges(initial.get(target),receipt.sections):new Set();
 const indexed=new Map();
 for(const [id,geometry] of initial)for(const polygon of parts(geometry))for(const ring of polygon){
  for(let i=1;i<ring.length;i++){
   const key=splineEdgeKey(ring[i-1],ring[i]);
   if(!indexed.has(key))indexed.set(key,new Set());
   indexed.get(key).add(id);
  }
 }
 const replay=new Map(),used=new Set();
 function claimEdges(coordinates,owners){
  const expected=[...owners].sort();
  for(let i=1;i<coordinates.length;i++){
   const key=splineEdgeKey(coordinates[i-1],coordinates[i]);
   if(held.has(key))fail('Spline reach attempts to change a held edge');
   if(used.has(key)||!equal([...indexed.get(key)??[]].sort(),expected))
    fail('Spline reach changes boundary ownership or repeats a previously edited edge');
   used.add(key);
  }
 }
 for(const {owners,before,after,reference,metricsBefore,metricsAfter,absorbedCoasts=[],detachedCoast} of edits){
  if(!Array.isArray(owners)||!owners.length||owners.length>2||owners[0]!==target
   ||new Set(owners).size!==owners.length||owners.some(id=>!initial.has(id))
   ||!Array.isArray(before)||!Array.isArray(after)||before.length<2||after.length<2
   ||!before.every(point)||!after.every(point)||equal(before,after)
   ||!validSplineReference(reference,owners.length)
   ||!validSplineMetrics(metricsBefore)||!acceptedSplineMetrics(metricsAfter))
   fail('Invalid verified spline reach');
  const closedCoast=owners.length===1&&before.length>=4&&after.length>=4
   &&equal(before[0],before.at(-1))&&equal(after[0],after.at(-1));
  if(!closedCoast&&(!equal(before[0],after[0])||!equal(before.at(-1),after.at(-1))))
   fail('A spline reach must keep its fixed endpoints');
  if(!Array.isArray(absorbedCoasts)||absorbedCoasts.length&&(owners.length!==1||!reference.source))
   fail('Coastal components require an independently sourced shoreline splice');
  if(detachedCoast!==undefined&&(owners.length!==1||absorbedCoasts.length||!reference.source||
   !detachedCoast?.reference?.source||!validSplineReference(detachedCoast.reference,1)||
   !acceptedSplineMetrics(detachedCoast.metricsAfter)))
   fail('Invalid separated coastal component');
  claimEdges(before,owners);
  owners.forEach((id,index)=>{
   if(!replay.has(id))replay.set(id,structuredClone(initial.get(id)));
   const [oldArc,newArc]=index?[before.toReversed(),after.toReversed()]:[before,after];
   const geometry=replay.get(id);
   const {polygon:enclosingCoast,originalExterior}=replaceReviewedSplineReach(geometry,oldArc,newArc,Boolean(detachedCoast));
   if(detachedCoast){
    const {ring}=detachedCoast;
    if(geometry.type!=='MultiPolygon'||enclosingCoast.length!==1||!originalExterior||!Array.isArray(ring)||ring.length<4||
     !ring.every(point)||!equal(ring[0],ring.at(-1)))fail('Invalid separated coastal component');
    const component=[ring], oldFace=[originalExterior];
    const split=clip.union(enclosingCoast,component);
    const retainedArea=polygonArea(clip.intersection(oldFace,split));
    const componentArea=polygonArea([component]);
    if(split.length!==2||retainedArea<polygonArea([oldFace])*.67||!componentArea||
     polygonArea(clip.intersection(oldFace,component))<componentArea*.5||
     geometry.coordinates.some(polygon=>clip.intersection(component,polygon).length)||
     [...initial].some(([key,neighbor])=>key!==id&&clip.intersection(component,parts(replay.get(key)??neighbor)).length))
     fail('Invalid separated coastal component');
    geometry.coordinates.push(component);
   }
   for(const ring of absorbedCoasts){
    if(geometry.type!=='MultiPolygon'||!Array.isArray(ring)||ring.length<4||
     !ring.every(point)||!equal(ring[0],ring.at(-1)))fail('Invalid absorbed coastal ring');
    claimEdges(ring,owners);
    const component=geometry.coordinates.find(polygon=>polygon.length===1&&equal(polygon[0],ring));
    const componentArea=component?polygonArea([component]):0;
    if(!componentArea||component===enclosingCoast||
     polygonArea(clip.intersection([enclosingCoast],[component]))<componentArea*.67)
     fail('The revised shoreline must cover the absorbed coastal component');
    geometry.coordinates.splice(geometry.coordinates.indexOf(component),1);
   }
  });
 }
 if(replay.size!==changes.length||changes.some(change=>!equal(change.geometry,replay.get(change.id))))
  fail('Spline edition must include the exact reciprocal changes');
 for(const geometry of replay.values())assertLsibPolygon(geometry);
 return replay;
}

export function buildReviewedSplineAlignment({baseline,readBaseline,readBaselineFiles,indexPath,receipts}){
 if(!receipts.length)fail('Spline edition requires reviewed country receipts');
 const documents=receipts.map(bytes=>JSON.parse(bytes));
 const index=JSON.parse(readBaseline(indexPath)),next=structuredClone(index);
 const lsib=JSON.parse(readBaseline('tools/historical-library/sources/lsib-11.4/provenance.json'));
 const coast=JSON.parse(gunzipSync(readBaseline(worldPolygonsDisplayEvidencePath())));
 const entities=new Map(index.entities.map(row=>[row.entityId,row]));
 const targets=new Set(),scope=new Set();
 for(const document of documents){
  if(document.schemaVersion!==1||document.baseline!==baseline||document.method!=='boundary-approximation-spline'
   ||!(document.projection==='EPSG:3035'||/^EPSG:32[67](?:0[1-9]|[1-5][0-9]|60)$/.test(document.projection))||targets.has(document.target)
   ||document.source?.boundarySha256!==lsib.masterSha256||document.source?.worldPolygonsSha256!==coast.sourcePackageSha256
   ||document.source?.shorelineLayer!=='DoS_WP_Shoreline'||!entities.has(document.target)
   ||!Array.isArray(document.sections)||!document.sections.length
   ||document.sections.some(row=>!['corrected','retained','held','shared-reused','outside-scope'].includes(row.status)
     ||(row.status==='retained'&&(!row.reason||!row.checkedAgainst))||(row.status==='held'&&!row.reason))
   ||!Array.isArray(document.edits)||document.sections.filter(row=>row.status==='corrected').length!==
    document.edits.reduce((count,edit)=>count+1+(edit.absorbedCoasts?.length??0),0)
   ||!Array.isArray(document.scope)||!document.scope.includes(document.target)
   ||!document.scope.every(id=>entities.has(id)))
   fail('Spline receipt differs from its pinned source, target or edition');
  targets.add(document.target);
  for(const id of document.scope)scope.add(id);
 }
 const countries=loadReviewedCountries(index,indexPath,[...scope].map(id=>entities.get(id)),readBaselineFiles);
 const byId=new Map(countries.map(country=>{
  const rows=country.sourceBindings.filter(row=>row.validTo===null);
  if(rows.length!==1)fail('Spline alignment requires one open display binding');
  const binding=rows[0];
  const geometry=country.geometries.find(row=>equal({id:row.id,version:row.version},binding.geometryRef))?.geojson;
  if(!geometry)fail('Spline alignment is missing its preimage');
  return [country.entityId,{country,binding,geometry}];
 }));
 const geometries=new Map([...byId].map(([id,row])=>[id,row.geometry]));
 const proofFiles=new Map(),changedIds=new Map();
 for(const [i,document] of documents.entries()){
  const bytes=receipts[i],sha256=digest(bytes),reference='assets/data/builtin-world/source/spline-alignment/'+sha256+'.json';
  for(const change of document.changes)
   if(!equal(change.before,byId.get(change.id)?.binding.geometryRef))
    fail('Spline alignment changed geometry preimage');
  const localScope=new Map(document.scope.map(id=>[id,geometries.get(id)]));
  for(const [id,geometry] of verifySplineAlignmentChanges(document,localScope)){
   geometries.set(id,geometry);
   changedIds.set(id,{reference,sha256});
  }
  proofFiles.set(reference,bytes);
 }
 if(!changedIds.size)
  return issue({baseline,files:proofFiles,reports:{},plan:{changed:[],targets:[...targets],references:[...proofFiles.keys()]}});
 const changed=[...changedIds].map(([id,source])=>{
  const {country,binding}=byId.get(id);
  return applyReviewedDisplayGeometry(country,[{binding,geometry:geometries.get(id)}],source,undefined,'splineAlignment');
 });
 const encoded=encodeBuiltinCountries(next,changed,new Map());
 finalizeBuiltinWorldFiles(next,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],next.readIndex.records[field]))fail('Spline alignment changed '+field);
 const undated=row=>({...row,geometryRef:null});
 if(!equal(index.readIndex.records.geometryBindings.map(undated),next.readIndex.records.geometryBindings.map(undated)))
  fail('Spline alignment changed geometry binding dates');
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const files=new Map([...encoded].map(([path,bytes])=>[directory+path,bytes]));
 for(const [path,bytes] of proofFiles)files.set(path,bytes);
 return issue({baseline,files,reports:{},plan:{changed:[...changedIds.keys()],targets:[...targets],references:[...proofFiles.keys()]}});
}


export function buildArchivedTerritorialRestoration({baseline,donorRevision,indexPath,readBaseline,readDonor,readBaselineFiles,readDonorFiles}){
 if(![baseline,donorRevision].every(revision=>/^[a-f0-9]{40}$/.test(revision))||baseline===donorRevision)
  fail('two distinct archive revisions are required');
 const index=JSON.parse(readBaseline(indexPath)),donorIndex=JSON.parse(readDonor(indexPath)),nextIndex=structuredClone(index);
 const donorsById=new Map(donorIndex.entities.map(row=>[row.entityId,row]));
 const selected=index.entities.filter(row=>donorsById.has(row.entityId));
 const donors=loadReviewedCountries(donorIndex,indexPath,selected.map(row=>donorsById.get(row.entityId)),readDonorFiles);
 const current=loadReviewedCountries(index,indexPath,selected,readBaselineFiles);
 const changed=[],restored=[];
 for(const [i,country] of current.entries()){
  const donor=donors[i];
  const currentTimeline=country.identity.properties.metadata.historicalTimeline;
  const donorTimeline=donor.identity.properties.metadata.historicalTimeline;
  if(currentTimeline.entityId!==donorTimeline.entityId)fail('archived restoration source identity differs '+country.entityId);
  const scheduled=new Map();
  for(const binding of country.sourceBindings){
   const version=currentTimeline.geometryVersions.find(row=>row.versionId===binding.sourceVersionId);
   const provenance=version?.historicalProvenance;
   const sameDates=row=>row.validFrom===binding.validFrom&&row.validTo===binding.validTo;
   const ended=binding.validTo!==null;
   if(ended&&!replacedDisplayClaims.some(key=>provenance?.[key]?.some(sameDates)))continue;
   const options=donor.sourceBindings.filter(row=>row.sourceVersionId===binding.sourceVersionId&&(ended
    ?(row.validFrom===null||(binding.validFrom!==null&&compareTemporal(row.validFrom,binding.validFrom)<=0))
     &&(row.validTo===null||compareTemporal(row.validTo,binding.validTo,{leftBoundary:'end',rightBoundary:'end'})>=0)
    :row.validTo===null));
   if(options.length!==1)fail('archived restoration requires one equivalent donor binding '+country.entityId);
   const previous=binding.geometryRef,next=options[0].geometryRef;
   const archived=donor.geometries.find(geo=>geo.id===next.id&&geo.version===next.version);
   if(!archived)fail('archived restoration geometry is missing '+country.entityId);
   if(equal(previous,next))continue;
   const runtime=findReviewedTimelineBinding(country,binding)?.row;
   if(!runtime)fail('archived restoration has no runtime geometry binding '+country.entityId);
   const priorTarget=scheduled.get(runtime);
   if(priorTarget&&!equal(priorTarget,next))fail('archived restoration conflicts with a shared time interval '+country.entityId);
   scheduled.set(runtime,next);
   binding.geometryRef=structuredClone(next);
   if(!country.geometries.some(geo=>geo.id===next.id&&geo.version===next.version))country.geometries.push(archived);
   if(provenance)for(const key of replacedDisplayClaims)if(provenance[key]){
    const retained=provenance[key].filter(row=>!sameDates(row));
    if(retained.length)provenance[key]=retained;
    else delete provenance[key];
   }
   restored.push({entityId:country.entityId,sourceVersionId:binding.sourceVersionId,validFrom:binding.validFrom,
    validTo:binding.validTo,before:previous,after:next,donorValidFrom:options[0].validFrom,donorValidTo:options[0].validTo});
  }
  if(!scheduled.size)continue;
  for(const [binding,next] of scheduled)binding.geometryRef=structuredClone(next);
  const referenced=[...country.sourceBindings,...country.timelineRecords.geometryBindings];
  country.geometries=country.geometries.filter(geo=>referenced.some(({geometryRef})=>geo.id===geometryRef.id&&geo.version===geometryRef.version));
  changed.push(country);
 }
 if(!changed.length)fail('archived restoration contains no changed geometry');
 const encoded=encodeBuiltinCountries(nextIndex,changed,new Map());
 finalizeBuiltinWorldFiles(nextIndex,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 const {geometryBindings:beforeGeometry,...beforeTables}=index.readIndex.records;
 const {geometryBindings:afterGeometry,...afterTables}=nextIndex.readIndex.records;
 const omitGeometry=rows=>rows.map(({geometryRef,...row})=>row);
 if(!equal(beforeTables,afterTables)||!equal(omitGeometry(beforeGeometry),omitGeometry(afterGeometry)))
  fail('archived restoration changed Viewer timelines');
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const files=new Map([...encoded].map(([file,bytes])=>[directory+file,bytes]));
 const receipt=jsonBytes({schemaVersion:1,baseline,donorRevision,restored});
 files.set('assets/data/builtin-world/source/archived-restorations/'+digest(receipt)+'.json',receipt);
 return issue({baseline,files,reports:{},plan:{changed:changed.map(row=>row.entityId),restored}});
}

const reviewedSudanCoast='reports/borders/validation/ne-world-map-rebase-2026-11-08/historical-modern-reuse-local-20261109/sdn-red-sea-coast-20261110/safe-coast-source-provenance.json';
const reviewedIndonesiaUnion='reports/borders/validation/ne-world-map-rebase-2026-11-08/historical-modern-reuse-local-20261109/idn-complete-modern-union-correction-20261110/source-provenance.json';

function readHistoricalGeometryProof(proof,readBaseline){
 const bytes=readBaseline(proof.reference);
 if(digest(bytes)!==proof.sha256)fail('historical LSIB geometry proof differs');
 return JSON.parse(bytes);
}

function assertHistoricalLsibCoast(row,readBaseline){
 if(row.sourceEntityId!=='state:SDN'||row.donorSourceEntityId!==row.sourceEntityId
  ||row.sourceVersionId!=='state:sudan:1956-2011-r1'||row.validFrom!=='1956-01-01'||row.validTo!=='2011-07-08'
  ||row.review?.reference!==reviewedSudanCoast)
  fail('unreviewed historical LSIB coastline '+row.entityId);
 const {topology}=readHistoricalGeometryProof(row.review,readBaseline);
 const record=readHistoricalGeometryProof(topology,readBaseline);
 if(record.status!=='passed-for-safe-coast-source-change'||!record.allOriginalPoliticalEdgesExact)
  fail('missing protected historical LSIB coastline limits');
}

function readHistoricalLsibDonor(country,sourceEntityId,geometryRef){
 const timeline=country.identity.properties.metadata.historicalTimeline;
 const current=country.sourceBindings.filter(binding=>binding.validTo===null&&equal(binding.geometryRef,geometryRef));
 const [modern]=current;
 const version=timeline.geometryVersions.find(row=>row.versionId===modern?.sourceVersionId);
 if(current.length!==1||timeline.entityId!==sourceEntityId
  ||!version?.historicalProvenance?.lsibDisplay?.some(claim=>claim.validFrom===modern.validFrom&&claim.validTo===null))
  fail('unverified current LSIB display donor '+country.entityId);
 return modern;
}

function assertHistoricalLsibUnion(row,readBaseline,readCountry){
 if(row.sourceEntityId!=='state:IDN'||row.donorSourceEntityId!==row.sourceEntityId
  ||row.review?.reference!==reviewedIndonesiaUnion||row.additionalDonor?.entityId!=='TLS'
  ||row.additionalDonor.sourceEntityId!=='state:TLS')fail('unreviewed historical LSIB union '+row.entityId);
 const review=readHistoricalGeometryProof(row.review,readBaseline);
 const target=review.originalVersion;
 if(target?.versionId!==row.sourceVersionId||target.validFrom!==row.validFrom||target.validTo!==row.validTo
  ||!equal(review.donors?.map(donor=>donor.versionId.split(':').slice(0,2).join(':')),['state:IDN','state:TLS']))
  fail('historical LSIB union differs from the reviewed territorial grouping');
 const {entityId,sourceEntityId,geometryRef}=row.additionalDonor;
 readHistoricalLsibDonor(readCountry(entityId),sourceEntityId,geometryRef);
}

export function buildHistoricalLsibDisplayEdition({baseline,readBaseline,indexPath,sourceBytes,includeSameSource=false}){
 const {data,sha256}=readHistoricalLsibDisplayEvidence(sourceBytes);
 if(data.baseline!==baseline||!data.rows.length)fail('historical LSIB display evidence differs from the pinned Viewer edition');
 const reference=historicalLsibDisplayEvidencePath(sha256),source={reference,sha256};
 const wp=JSON.parse(gunzipSync(readBaseline(worldPolygonsDisplayEvidencePath())));
 const index=JSON.parse(readBaseline(indexPath)),nextIndex=structuredClone(index);
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const entries=new Map(index.entities.map(entry=>[entry.entityId,entry]));
 const countries=new Map(),replacements=new Map(),counts=new Map();
 const readCountry=id=>{
  if(!entries.has(id))fail('missing historical LSIB display object '+id);
  if(!countries.has(id))countries.set(id,readBuiltinCountry(entries.get(id),index,file=>readBaseline(directory+file)));
  return countries.get(id);
 };
 for(const row of data.rows){
  const country=readCountry(row.entityId),donor=readCountry(row.donor);
  const modern=readHistoricalLsibDonor(donor,row.donorSourceEntityId,row.donorGeometryRef);
  const start=parseTemporal(modern.validFrom)?.startKey;
  const prior=start&&donor.sourceBindings.find(binding=>binding.validTo&&binding.sourceVersionId===modern.sourceVersionId
   &&equal(temporalFollowingDay(parseTemporal(binding.validTo).endKey),start));
  if(!prior)fail('missing previous LSIB display donor '+row.donor);
  const scopeApproved=wp.historical.some(review=>review.outcome==='candidate'&&review.entityId===row.sourceEntityId
   &&review.versionId===row.sourceVersionId&&review.donor===row.donorSourceEntityId
   &&(review.validFrom==null||(row.validFrom!=null&&compareTemporal(review.validFrom,row.validFrom)<=0))
   &&compareTemporal(review.validTo,row.validTo,{leftBoundary:'end',rightBoundary:'end'})>=0);
  const sameOutline=equal(prior.geometryRef,row.before);
  if(row.kind==='same-source'){
   if(!includeSameSource||row.entityId!==row.donor||row.sourceVersionId!==prior.sourceVersionId||!sameOutline||row.validTo!==prior.validTo)
    fail('historical LSIB same-source window is outside the selected scope '+row.entityId);
  }else if(row.kind==='reviewed-coast'){
   assertHistoricalLsibCoast(row,readBaseline);
  }else if(row.kind==='reviewed-union'){
   assertHistoricalLsibUnion(row,readBaseline,readCountry);
  }else if(row.kind!=='approved-copy'||!scopeApproved||!sameOutline){
   fail('missing reviewed historical donor relationship '+row.entityId);
  }
  if(row.application==='approved-outline'){
   const geometry=donor.geometries.find(asset=>equal({id:asset.id,version:asset.version},row.donorGeometryRef));
   if(!sameOutline||!equal(row.geometry,geometry?.geojson))fail('historical LSIB outline differs from the approved donor');
  }else if(row.application!=='common-sections')fail('unrecognized historical LSIB display application');
  replacements.set(row.entityId,applyHistoricalLsibDisplay(replacements.get(row.entityId)??country,row,source));
  counts.set(row.entityId,(counts.get(row.entityId)??0)+1);
 }
 const changed=[...replacements.values()];
 for(const country of changed){
  const prior=countries.get(country.entityId);
  const checked=assertHistoricalCompiledChanges(country,prior,{readDisplayEvidence:path=>path===reference?sourceBytes:null});
  if(checked!==counts.get(country.entityId))fail('historical LSIB display did not replace every selected binding '+country.entityId);
 }
 const encoded=encodeBuiltinCountries(nextIndex,changed,new Map());
 finalizeBuiltinWorldFiles(nextIndex,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],nextIndex.readIndex.records[field]))fail('historical LSIB display changed '+field);
 const files=new Map([...encoded].map(([file,bytes])=>[directory+file,bytes]));
 files.set(reference,sourceBytes);
 return issue({baseline,files,reports:{},plan:{changed:changed.map(country=>country.entityId),bindings:data.rows.length,reference}});
}

// Reuse only complete, verified components of a separately pinned display donor.
export function buildHistoricalComponentReuse({baseline,donorRevision,readBaseline,readDonor,indexPath,updates}){
 const index=JSON.parse(readBaseline(indexPath)),next=structuredClone(index);
 const donorIndex=JSON.parse(readDonor(indexPath));
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const read=(i,id,loader)=>{
  const entry=i.entities.find(e=>e.entityId===id);
  if(!entry)fail('Missing component reuse object '+id);
  return readBuiltinCountry(entry,i,file=>loader(directory+file));
 };
 if(baseline===donorRevision||!updates.length)fail('Explicit component reuse editions are required');
 const countries=new Map(),donors=new Map(),rows=[],seen=new Set();
 for(const {entityId,validFrom,validTo,before,changes,subset} of updates){
  const key=[entityId,validFrom,validTo].join('|');if(seen.has(key))fail('Repeated component reuse window');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(validTo)||validTo<validFrom
   ||(subset?changes!==undefined:!Array.isArray(changes)||!changes.length))
   fail('Invalid component reuse window');
  seen.add(key);
  if(!countries.has(entityId))countries.set(entityId,read(index,entityId,readBaseline));
  const country=countries.get(entityId);
  const matching=country.sourceBindings.filter(b=>b.validFrom<=validFrom&&b.validTo===validTo&&equal(b.geometryRef,before));
  if(matching.length!==1)fail('Missing exact component reuse preimage: '+key);
  const [binding]=matching;
  if(subset){
   if(binding.validFrom!==validFrom)fail('Component selection requires an exact historical window');
   if(!donors.has(entityId))donors.set(entityId,read(donorIndex,entityId,readDonor));
   const donor=donors.get(entityId),live=donor.sourceBindings.filter(b=>b.validTo===null);
   if(live.length!==1||!equal(live[0].geometryRef,subset.donorRef))fail('Component selection donor differs from the open binding');
   const base=donor.geometries.find(g=>equal({id:g.id,version:g.version},subset.donorRef))?.geojson;
   const result=historicalComponentSubset(base,subset.excludedParts,subset.donorRef);
   if(result.selection.donorSha256!==subset.donorSha256||geometryDigest(result.geometry)!==subset.resultSha256)
    fail('Component selection differs from the reviewed shapes');
   rows.push({kind:'verified-component-subset',entityId,sourceEntityId:country.identity.properties.metadata.historicalTimeline.entityId,
    sourceVersionId:binding.sourceVersionId,validFrom,validTo,before,...result});
   continue;
  }
  const original=country.geometries.find(g=>equal({id:g.id,version:g.version},before))?.geojson;
  if(original?.type!=='MultiPolygon')fail('Component reuse requires existing multipart geometry');
  const geometry=structuredClone(original),changed=new Set();
  for(const c of changes){
   if(!Number.isInteger(c.part)||c.part<0||changed.has(c.part)||!geometry.coordinates[c.part]||
      coordinateDigest(geometry.coordinates[c.part])!==c.beforeHash)fail('Component reuse source changed');
   if(!donors.has(c.donor))donors.set(c.donor,read(donorIndex,c.donor,readDonor));
   const donor=donors.get(c.donor);
   const live=donor.sourceBindings.filter(b=>b.validTo===null);
   if(live.length!==1||!equal(live[0].geometryRef,c.donorRef))fail('Component donor must match the pinned open binding');
   const base=donor.geometries.find(g=>equal({id:g.id,version:g.version},c.donorRef))?.geojson;
   const component=parts(base)[c.donorPart];
   if(!component||coordinateDigest(component)!==c.donorHash||c.beforeHash===c.donorHash)fail('Component donor geometry mismatch');
   geometry.coordinates[c.part]=component;changed.add(c.part);
  }
  rows.push({kind:'verified-component-reuse',entityId,sourceEntityId:country.identity.properties.metadata.historicalTimeline.entityId,
   sourceVersionId:binding.sourceVersionId,validFrom,validTo,before,geometry,changes});
 }
 return compileHistoricalReuseRows({baseline,donorRevision,index,next,directory,countries,rows,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
}

export function buildHistoricalModernReuseAlignment({baseline,donorRevision,indexPath,readBaseline,readBaselineFiles,readDonor,readDonorFiles,candidate}){
 if(baseline===donorRevision||candidate.baseline!==baseline||candidate.donorRevision!==donorRevision||!candidate.rows?.length)
  fail('Historical reuse must match both pinned editions');
 const index=JSON.parse(readBaseline(indexPath)),next=structuredClone(index),donorIndex=JSON.parse(readDonor(indexPath));
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const entries=new Map(index.entities.map(entry=>[entry.entityId,entry]));
 const selected=[...new Set(candidate.rows.map(row=>row.entityId))].map(id=>entries.get(id));
 if(selected.some(entry=>!entry))fail('Historical reuse object missing from the pinned baseline');
 const countries=new Map(loadReviewedCountries(index,indexPath,selected,readBaselineFiles).map(row=>[row.entityId,row]));
 const live=new Map(donorIndex.readIndex.records.geometryBindings.filter(row=>row.validTo===null)
  .map(row=>[row.objectRef.id,row.geometryRef.id]));
 const assets=new Set([...index.geometryAssets,...donorIndex.geometryAssets].map(asset=>asset.id));
 const donorAssets=new Map(donorIndex.geometryAssets.map(asset=>[asset.id,asset]));
 const exactDonors=new Set(candidate.rows.filter(row=>row.method==='exact outline').map(row=>row.donors?.[0]?.[2]));
 const exactAssets=[...exactDonors].map(id=>donorAssets.get(id));
 if(exactAssets.some(asset=>!asset))fail('Historical reuse donor binding is missing');
 const donorFiles=readDonorFiles(exactAssets.map(asset=>directory+asset.file));
 const donorGeometry=new Map(exactAssets.map(asset=>{
  const bytes=donorFiles.get(directory+asset.file);
  if(!Buffer.isBuffer(bytes)||digest(bytes)!==asset.sha256)fail('Historical reuse donor geometry bytes differ');
  return [asset.id,JSON.parse(gunzipSync(bytes))];
 }));
 const rows=candidate.rows.map(row=>{
  const country=countries.get(row.entityId);
  if(!row.validTo||!(row.reviewedChanges>0)||!['exact outline','selected components and arcs'].includes(row.method)||!row.donors?.length)
   fail('Historical reuse requires a reviewed dated geometry');
  if(row.donors.some(([id,before,after])=>!assets.has(before)||live.get(id)!==after))
   fail('Historical reuse donor binding differs from the pinned edition');
  if(row.method==='exact outline'){
   const [[,before,after]]=row.donors;
   if(row.donors.length!==1||before!==row.before.id)fail('Historical reuse requires the exact outline preimage');
   if(!equal(parts(row.geometry),parts(donorGeometry.get(after))))fail('Historical reuse result differs from the pinned donor outline');
  }
  return {...row,sourceEntityId:country.identity.properties.metadata.historicalTimeline.entityId};
 });
 return compileHistoricalReuseRows({baseline,donorRevision,index,next,directory,countries,rows,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
}

export function buildHistoricalViewerIntegration({baseline,commonRevision,historyRevision,indexPath,readBaseline,readBaselineFiles,readCommon,readHistory,readHistoryFiles}){
 if(![baseline,commonRevision,historyRevision].every(revision=>/^[a-f0-9]{40}$/.test(revision))
  ||new Set([baseline,commonRevision,historyRevision]).size!==3)fail('Historical integration requires three distinct pinned editions');
 const published=JSON.parse(readBaseline(indexPath)),common=JSON.parse(readCommon(indexPath)),history=JSON.parse(readHistory(indexPath));
 const directory=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const entities=index=>index.entities.map(entity=>entity.entityId);
 for(const edition of [published,history]){
  if(!equal(entities(edition),entities(common))||!equal(edition.sourceIdentities,common.sourceIdentities))
   fail('Historical integration changed the Viewer roster or source identities');
 }
 const bindings=(index,open)=>index.readIndex.records.geometryBindings.filter(row=>(row.validTo===null)===open);
 const withoutGeometry=({geometryRef,...row})=>row;
 const bindingContents=(index,rows)=>{
  const assets=new Map(index.geometryAssets.map(asset=>[JSON.stringify([asset.id,asset.version]),asset.contentSha256]));
  return rows.map(row=>[row,assets.get(JSON.stringify([row.geometryRef.id,row.geometryRef.version]))]);
 };
 const publicOpen=bindings(published,true),historyOpen=bindings(history,true),commonOpen=bindings(common,true);
 const publicDates=publicOpen.map(withoutGeometry);
 if(!equal(publicDates,commonOpen.map(withoutGeometry))
  ||!equal(bindingContents(published,bindings(published,false)),bindingContents(common,bindings(common,false)))
  ||!equal(bindingContents(history,historyOpen),bindingContents(common,commonOpen))
  ||!equal(published.inputHashes,common.inputHashes))
  fail('Historical and current display editions have incompatible changes');
 for(const table of ['lifetimes','parentRelations','propertyBindings']){
  if(!equal(published.readIndex.records[table],common.readIndex.records[table]))
   fail('Published edition changed historical '+table);
 }
 const changed=history.entities.flatMap((entry,i)=>entry.sha256!==common.entities[i].sha256?[i]:[]);
 if(!changed.length)fail('No unpublished historical Viewer objects');
 const locals=loadReviewedCountries(history,indexPath,changed.map(i=>history.entities[i]),readHistoryFiles);
 const currents=loadReviewedCountries(published,indexPath,changed.map(i=>published.entities[i]),readBaselineFiles);
 const versions=identity=>identity.properties.metadata.historicalTimeline.geometryVersions;
 const currentClaims=['coordinateCorrection','coordinateReview'];
 for(const [i,local] of locals.entries()){
  const remote=currents[i],ancestor=common.readIndex.identities[changed[i]];
  const previousOpen=local.sourceBindings.filter(row=>row.validTo===null),currentOpen=remote.sourceBindings.filter(row=>row.validTo===null);
  if(!equal(previousOpen.map(withoutGeometry),currentOpen.map(withoutGeometry)))fail('Current source binding differs for '+local.entityId);
  local.sourceBindings=local.sourceBindings.map(row=>row.validTo===null?currentOpen[0]:row);
  const [publishedDisplay]=remote.timelineRecords.geometryBindings.filter(row=>row.validTo===null);
  local.timelineRecords.geometryBindings=local.timelineRecords.geometryBindings.map(row=>row.validTo===null?publishedDisplay:row);
  if(currentOpen.length){
   const {id,version}=currentOpen[0].geometryRef;
   const geometry=remote.geometries.find(row=>row.id===id&&row.version===version);
   if(!geometry)fail('Current geometry asset missing for '+local.entityId);
   const existing=local.geometries.find(row=>row.id===id&&row.version===version);
   if(existing&&!equal(existing,geometry))fail('Current geometry identity collision for '+local.entityId);
   if(!existing)local.geometries.push(geometry);
  }
  for(const remoteVersion of versions(remote.identity)){
   const old=versions(ancestor).find(row=>row.versionId===remoteVersion.versionId);
   if(equal(old,remoteVersion))continue;
   const {historicalProvenance:remoteProof,...remoteSource}=remoteVersion;
   const {historicalProvenance:oldProof,...oldSource}=old??{};
   const localVersion=versions(local.identity).find(row=>row.versionId===remoteVersion.versionId);
   if(!equal(oldSource,remoteSource)||!localVersion)fail('Published source version conflicts for '+local.entityId);
   for(const key of new Set([...Object.keys(oldProof??{}),...Object.keys(remoteProof??{})])){
    if(equal(oldProof?.[key],remoteProof?.[key]))continue;
    if(!currentClaims.includes(key)||!equal(localVersion.historicalProvenance?.[key],oldProof?.[key]))
     fail('Published coordinate provenance conflicts for '+local.entityId);
    const provenance=localVersion.historicalProvenance??={};
    if(Object.hasOwn(remoteProof??{},key))provenance[key]=remoteProof[key];
    else delete provenance[key];
   }
  }
  const referenced=[...local.sourceBindings,...local.timelineRecords.geometryBindings];
  local.geometries=local.geometries.filter(g=>referenced.some(({geometryRef})=>g.id===geometryRef.id&&g.version===geometryRef.version));
 }
 const next=structuredClone(published);
 next.inputHashes=history.inputHashes;
 const encoded=encodeBuiltinCountries(next,locals,new Map());
 finalizeBuiltinWorldFiles(next,encoded,{previousIndex:published,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 if(!equal(bindingContents(next,bindings(next,true)),bindingContents(published,publicOpen))
  ||!equal(bindingContents(next,bindings(next,false)),bindingContents(history,bindings(history,false))))
  fail('Historical integration changed an expected date or geometry');
 for(const table of ['lifetimes','parentRelations','propertyBindings']){
  if(!equal(next.readIndex.records[table],history.readIndex.records[table]))
   fail('Historical integration changed '+table);
 }
 const files=new Map([...encoded].map(([file,bytes])=>[directory+file,bytes]));
 return issue({baseline,files,reports:{},plan:{changed:locals.map(row=>row.entityId),modernBindings:publicOpen.length}});
}

function compileHistoricalReuseRows({baseline,donorRevision,index,next,directory,countries,rows,readPreviousGeometry}){
 const bytes=gzipSync(Buffer.from(JSON.stringify({schemaVersion:1,method:'lsib-historical-common-display',baseline,donorRevision,rows})+'\n'));
 const sha256=digest(bytes),reference=historicalLsibDisplayEvidencePath(sha256),source={reference,sha256};
 const revisions=new Map();
 const coalesced=new Map();
 for(const [id,original] of countries){
  const selected=rows.filter(row=>row.entityId===id&&row.kind!=='verified-component-reuse');
  if(!selected.length)continue;
  const country=structuredClone(original),groups=new Map();
  country.timelineRecords.geometryBindings=country.timelineRecords.geometryBindings.flatMap(binding=>{
   if(!binding.validTo)return [binding];
   const periods=country.sourceBindings.filter(period=>period.validTo&&period.validFrom>=binding.validFrom
    &&period.validTo<=binding.validTo&&sameCountryGeometry(country,period.geometryRef,binding.geometryRef));
   const chosen=periods.filter(period=>selected.some(row=>row.sourceVersionId===period.sourceVersionId
    &&row.validFrom===period.validFrom&&row.validTo===period.validTo&&equal(row.before,period.geometryRef)));
   if(periods.length<2||!chosen.length)return [binding];
   if(chosen.length!==periods.length)fail('Historical reuse must cover every source period in a shared display binding');
   const slices=periods.map(period=>({...binding,id:binding.id+':source:'+period.validFrom,
    validFrom:period.validFrom,validTo:period.validTo,geometryRef:structuredClone(period.geometryRef)}));
   groups.set(slices[0].id,{binding,slices});
   return slices;
  });
  if(groups.size){coalesced.set(id,groups);revisions.set(id,country);}
 }
 const replacementsByOwner=new Map();
 for(const row of rows){
  const original=countries.get(row.entityId),country=revisions.get(row.entityId)??structuredClone(original);
  const b=row.kind==='verified-component-reuse'&&country.sourceBindings.find(b=>
   b.validFrom<=row.validFrom&&b.validTo===row.validTo&&equal(b.geometryRef,row.before));
  if(b&&b.validFrom!==row.validFrom){
   const previous=new Date(Date.parse(row.validFrom+'T00:00:00Z')-86400000).toISOString().slice(0,10);
   const dates={validFrom:row.validFrom,validTo:b.validTo};
   country.sourceBindings=replaceReviewedDisplayBinding(country.sourceBindings,b,b.geometryRef,dates,previous);
   country.timelineRecords.geometryBindings=replaceReviewedDisplayBinding(country.timelineRecords.geometryBindings,b,b.geometryRef,dates,previous);
  }
  revisions.set(row.entityId,country);
  const replacements=replacementsByOwner.get(row.entityId)??[];
  replacements.push(historicalLsibReplacement(country,row));
  replacementsByOwner.set(row.entityId,replacements);
 }
 for(const [id,replacements] of replacementsByOwner)
  revisions.set(id,applyReviewedDisplayGeometry(revisions.get(id),replacements,source,undefined,'historicalLsibDisplay'));
 for(const [id,result] of revisions){
  const groups=coalesced.get(id);
  if(groups){
   const bindings=new Map(result.timelineRecords.geometryBindings.map(binding=>[binding.id,binding]));
   const sliceIds=new Set([...groups.values()].flatMap(group=>group.slices.map(slice=>slice.id)));
   result.timelineRecords.geometryBindings=result.timelineRecords.geometryBindings.flatMap(row=>{
    const group=groups.get(row.id);
    if(!group)return sliceIds.has(row.id)?[]:[row];
    if(!group.slices.every(slice=>equal(bindings.get(slice.id)?.geometryRef,row.geometryRef)))
     fail('Historical reuse split the geometry of a shared display binding');
    return [{...group.binding,geometryRef:row.geometryRef}];
   });
  }
  const count=assertHistoricalCompiledChanges(result,countries.get(id),{readDisplayEvidence:p=>p===reference?bytes:null});
  if(count!==rows.filter(r=>r.entityId===id).length)fail('Component reuse was not verified for every historical window');
 }
 const encoded=encodeBuiltinCountries(next,[...revisions.values()],new Map());
 finalizeBuiltinWorldFiles(next,encoded,{previousIndex:index,readPreviousGeometry});
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],next.readIndex.records[field]))fail('Component reuse changed '+field);
 if(rows.every(row=>row.kind!=='verified-component-reuse')){
  const bindingIdentity=row=>({...row,geometryRef:row.validTo===null?row.geometryRef:null});
  if(!equal(index.readIndex.records.geometryBindings.map(bindingIdentity),next.readIndex.records.geometryBindings.map(bindingIdentity)))
   fail('Historical reuse changed binding dates, identities or modern shapes');
 }
 const files=new Map([...encoded].map(([p,b])=>[directory+p,b]));
 files.set(reference,bytes);
 return issue({baseline,files,reports:{},plan:{changed:[...revisions.keys()],bindings:rows.length,reference}});
}

export function buildWorldPolygonsDisplayEdition({baseline,readBaseline,indexPath,sourcePath,sourceBytes}){
 const publication=JSON.parse(gunzipSync(sourceBytes));
 const source={reference:sourcePath,sha256:digest(sourceBytes)};
 if(publication.sourceLayer!=='DoS_WP_11_4_G99_5'||publication.sourceCrs!=='EPSG:4326')
  fail('expected World Polygons 11.4 99.5% geometry');
 const composition=sourcePath===worldPolygonsDisplayEvidencePath(source.sha256,'compositions');
 const mapped=composition&&publication.current.some(row=>row.method==='confirmed-original-features');
 const reviewed=sourcePath===worldPolygonsDisplayEvidencePath(source.sha256,'reviewed');
 const partition=sourcePath===worldPolygonsDisplayEvidencePath(source.sha256,'partitions');
 if(composition&&!mapped&&(publication.current.length!==1||publication.current[0].entityId!=='state:PSX'
  ||publication.historical.length))fail('composition is limited to current Palestine');
 if((reviewed||mapped)&&(publication.baseline!==baseline||!publication.current.length||publication.historical.length
  ||new Set(publication.current.map(row=>row.entityId)).size!==publication.current.length
  ||publication.current.some(row=>row.outcome!=='candidate')))fail('exact current reviewed scope required');
 if(mapped&&(typeof publication.displayValidFrom!=='string'||typeof publication.previousDisplayThrough!=='string'
  ||publication.current.some(row=>row.method!=='confirmed-original-features')))fail('current original feature mapping requires an explicit display cutover');
 const index=JSON.parse(readBaseline(indexPath));
 const root=indexPath.slice(0,indexPath.lastIndexOf('/')+1);
 const owners=new Map(index.sourceIdentities.flatMap(row=>row.sourceEntityIds.map(id=>[id,row])));
 const countries=new Map();
 const readCountry=id=>{
  if(!countries.has(id)){
   const entry=index.entities.find(row=>row.entityId===id);
   if(!entry)fail('missing display owner '+id);
   countries.set(id,readBuiltinCountry(entry,index,file=>readBaseline(root+file)));
  }
  return countries.get(id);
 };
 const replacements=new Map(),current=new Map(),skipped=[];
 let originalWorld;
 const cutover=partition||mapped?{displayValidFrom:publication.displayValidFrom,previousDisplayThrough:publication.previousDisplayThrough}:undefined;
 const bind=(row,historical)=>{
  const owner=owners.get(row.entityId);
  if(!owner||!reviewed&&owner.sourceEntityIds.length!==1)return 'composite or missing Viewer identity';
  const country=readCountry(owner.projectEntityId);
  const ownerSourceEntityId=country.identity.properties.metadata.historicalTimeline.entityId;
  const member=reviewed&&row.entityId!==ownerSourceEntityId;
  if(reviewed&&row.ownerSourceEntityId!==ownerSourceEntityId)return 'reviewed Viewer identity differs';
  if(member){
   originalWorld??=JSON.parse(gunzipSync(readBaseline(worldPolygonsDisplayEvidencePath())));
   const original=originalWorld.current.find(feature=>feature.entityId===ownerSourceEntityId&&feature.outcome==='candidate');
   if(owner.sourceEntityIds.length!==2||originalWorld.sourcePackageSha256!==publication.sourcePackageSha256
    ||!equal(original?.candidateIds,[row.ownerFeatureId])||!originalWorld.geometries[row.ownerFeatureId]
    ||!equal(originalWorld.geometries[row.ownerFeatureId],publication.geometries[row.ownerFeatureId]))
    return 'paired original owner feature required';
  }else if(reviewed&&owner.sourceEntityIds.length!==1)return 'explicit composite member required';
  const bindings=country.sourceBindings.filter(b=>b.sourceVersionId===row.versionId&&(historical?b.validTo!==null:b.validTo===null));
  if(!bindings.length)return 'no matching Viewer interval';
  const donor=historical?current.get(row.donor):null;
  if(historical&&!donor)return 'no paired current Viewer donor';
  const featureId=row.candidateIds?.[0],donorGeometry=publication.geometries[featureId];
  if(!composition&&(row.candidateIds?.length!==1||!donorGeometry))return 'no unique polygon';
  if(reviewed&&(!publication.sourceFeatures?.[featureId]?.genc||!shaPattern.test(publication.sourceFeatures[featureId].wkbSha256)))
   return 'verified original source feature required';
  if(!bindings.every(binding=>{
   if(historical&&!equal(binding.geometryRef,donor.before.geometryRef))return false;
   return Boolean(findReviewedTimelineBinding(country,binding));
  }))return 'Viewer geometry or interval differs from the reviewed scope';
  if(!replacements.has(country.entityId))replacements.set(country.entityId,[]);
  const selected=replacements.get(country.entityId);
  const geometry=composition?worldPolygonsCompositionGeometry(publication,row)
   :reviewed?worldPolygonsReviewedGeometry(donorGeometry,row,publication.geometries[row.ownerFeatureId]):worldPolygonsViewerGeometry(donorGeometry,row);
  for(const binding of bindings)
   selected.push({binding,geometry,...(composition?{featureIds:row.candidateIds}:{featureId}),...(member?{sourceMemberEntityId:row.entityId}:{})});
  if(!historical)current.set(row.entityId,{before:bindings[0]});
  return null;
 };
 if(partition){
  if(publication.baseline!==baseline||typeof cutover.displayValidFrom!=='string'||typeof cutover.previousDisplayThrough!=='string'
   ||!Array.isArray(publication.partitions)||!publication.partitions.length)
   fail('exact current partition scope required');
  for(const row of publication.partitions){
   const {owner,member}=readWorldPolygonsPartition(publication,row,readBaseline);
   for(const [sourceId,geometry] of [[row.ownerEntityId,owner],[row.memberEntityId,member]]){
    const target=owners.get(sourceId);
    if(target?.sourceEntityIds.length!==1||replacements.has(target.projectEntityId))
     fail('partition requires distinct existing Viewer objects '+sourceId);
    const country=readCountry(target.projectEntityId);
    const bindings=country.sourceBindings.filter(b=>b.validTo===null);
    if(bindings.length!==1||!findReviewedTimelineBinding(country,bindings[0]))
     fail('partition requires a unique current display binding '+sourceId);
    replacements.set(country.entityId,[{binding:bindings[0],geometry,featureId:row.featureId}]);
    current.set(sourceId,{before:bindings[0]});
   }
  }
 }else{
  for(const [historical,rows] of [[false,publication.current],[true,publication.historical]])
   for(const row of rows)if(row.outcome==='candidate'){
    const reason=bind(row,historical);
    if(reason)skipped.push({entityId:row.entityId,versionId:row.versionId,historical,reason});
   }
 }
 const nextIndex=structuredClone(index), changed=[];
 for(const [id,rows] of replacements){
  const before=readCountry(id),country=applyWorldPolygonsDisplay(before,rows,source,cutover);
  const verified=assertHistoricalCompiledChanges(country,before,{readDisplayEvidence:p=>p===sourcePath?sourceBytes:partition?readBaseline(p):null});
  if(partition&&verified!==1)fail('missing changed partition side '+id);
  if(!equal(country,before))changed.push(country);
 }
 if(!changed.length)fail('no World Polygons display replacements');
 if((reviewed||mapped)&&(skipped.length||current.size!==publication.current.length))
  fail('incomplete reviewed replacements '+JSON.stringify(skipped));
 const encoded=encodeBuiltinCountries(nextIndex,changed,new Map());
 finalizeBuiltinWorldFiles(nextIndex,encoded,{previousIndex:index,readPreviousGeometry:readGeometryAt(readBaseline,indexPath)});
 const files=new Map([...encoded].map(([file,bytes])=>[root+file,bytes]));
 files.set(sourcePath,sourceBytes);
 const changedIds=new Set(changed.map(row=>row.entityId));
 for(const field of ['lifetimes','parentRelations','propertyBindings'])
  if(!equal(index.readIndex.records[field],nextIndex.readIndex.records[field]))fail('World Polygons changed '+field);
 if(!equal(index.entities.filter(row=>!changedIds.has(row.entityId)),nextIndex.entities.filter(row=>!changedIds.has(row.entityId))))
  fail('World Polygons changed an unselected Viewer object');
 return issue({baseline,files,reports:{},plan:{
  current:[...current.keys()],historical:(publication.historical??[]).filter(row=>row.outcome==='candidate'
   &&!skipped.some(s=>s.entityId===row.entityId&&s.versionId===row.versionId)).map(row=>({entityId:row.entityId,versionId:row.versionId})),
  skipped,changed:changed.map(row=>row.entityId),
 }});
}

export function buildReviewedBorderBatch({entityIds,receipts,readBaseline,...options}){
 const expected=[...entityIds].sort(),selected=new Set(),plans=[],files=new Map(),reports={};
 for(const receipt of receipts){
  const ids=JSON.parse(options.readEvidence(receipt.reference)).entities.map(row=>row.entityId);
  for(const id of ids){
   if(!expected.includes(id)||selected.has(id))fail('batch countries must be explicitly selected and disjoint: '+id);
   selected.add(id);
  }
  const edition=buildReviewedBorderEdition({...options,entityIds:ids,receipt,readBaseline:path=>files.get(path)??readBaseline(path)});
  for(const [path,bytes] of edition.files)files.set(path,bytes);
  Object.assign(reports,edition.reports);
  plans.push(edition.plan);
 }
 if(!equal([...selected].sort(),expected))fail('batch review scope differs from the selected countries');
 return issue({baseline:options.baseline,files,reports,plan:{entities:expected,borders:plans,writes:[...files.keys()].sort()}});
}

// A dated display can coalesce adjacent periods. Every original source interval
// must still be covered and every encoded coordinate must survive arc factoring.
// Dated inland water and its dry-land masks must travel with the reviewed
// country edition. Other lakes can reference the same replacement patch.
function addReviewedWater(files,review,readBaseline,checked){
 const path='assets/data/physical-land/v1/manifest.json',data=readBaseline(path);
 if(digest(data)!==review.manifestSha256||!review.bindings.length)fail('stale or empty water review');
 const manifest=JSON.parse(data),catalog=manifest.waterObjects;
 const key=r=>JSON.stringify([r.id,r.version]);
 const geometries=new Map(catalog.geometries.map(g=>[key(g.geometryRef),g]));
 const updates=new Map(),land=new Map();
 let base;
 for(const change of review.bindings){
  const binding=catalog.timelineRecords.geometryBindings.find(b=>b.id===change.id);
  if(!binding||binding.objectRef.id!==review.objectId||binding.validFrom!==change.from||binding.validTo!==change.to)
   fail('water period '+change.id);
  const prior=key(binding.geometryRef),row=geometries.get(prior);
  if(!row||updates.has(prior)||row.asset.sha256!==change.previous||
     catalog.timelineRecords.geometryBindings.some(b=>b!==binding&&key(b.geometryRef)===prior))
   fail('water preimage or shared version '+change.id);
  const packed=checked(change.geometry),raw=gunzipSync(packed),geometry=decodePolygonBlock(raw);
  if(!equal(geometry,decodePolygonBlock(encodePolygonBlock(geometry))))fail('water coordinate round trip');
  const sha256=digest(packed),url=path.slice(0,path.lastIndexOf('/')+1)+'water-sha256-'+sha256+'.bin.gz';
  const ref={id:binding.geometryRef.id,version:binding.geometryRef.version+1};
  if(geometries.has(key(ref))||!change.provenance?.method)fail('water version or provenance');
  updates.set(prior,ref);
  row.asset={url,encoding:'gzip',sha256,compressedBytes:packed.length,decodedBytes:raw.length};
  files.set(url,packed);
  row.coastlineProvenance={...row.coastlineProvenance,displayGeneralization:change.provenance};
  if(!change.land)continue;
  const spec=row.land,old=spec.replacement?.sha256;
  if(!old||old!==change.land.previous||spec.base.sha256!==manifest.asset.sha256)fail('land patch preimage');
  const bytes=checked(change.land.patch),decoded=gunzipSync(bytes),patch=JSON.parse(decoded);
  if(!base){
   const source=readBaseline(manifest.asset.url);
   if(digest(source)!==manifest.asset.sha256)fail('land baseline');
   base=decodePolygonBlock(gunzipSync(source));
  }
  if(patch.validFrom!==change.from||patch.validTo!==change.to||
     digest(JSON.stringify(base))!==patch.baseContentSha256)fail('land patch dates or base');
  const result=Buffer.from(JSON.stringify(applyPhysicalLandPatch(base,patch)));
  if(digest(result)!==patch.resultContentSha256)fail('land patch reconstruction');
  const content=gzipSync(result,{level:1}),hash=digest(content);
  const replacement={...spec.replacement,sha256:digest(bytes),compressedBytes:bytes.length,decodedBytes:decoded.length};
  replacement.url=spec.replacement.url.replace(old,replacement.sha256);
  if(replacement.url===spec.replacement.url||land.has(old))fail('duplicate or immutable land patch');
  files.set(replacement.url,bytes);
  land.set(old,{...spec,replacement,contentSha256:patch.resultContentSha256,
   url:spec.url.replace(spec.sha256,hash),sha256:hash,compressedBytes:content.length,decodedBytes:result.length});
 }
 const replace=spec=>land.get(spec.replacement?.sha256)??spec;
 for(const row of catalog.geometries){
  row.geometryRef=updates.get(key(row.geometryRef))??row.geometryRef;
  row.land=replace(row.land);
 }
 for(const binding of catalog.timelineRecords.geometryBindings)
  binding.geometryRef=updates.get(key(binding.geometryRef))??binding.geometryRef;
 for(const period of manifest.neutralLandPeriods)period.asset=replace(period.asset);
 files.set(path,Buffer.from(JSON.stringify(manifest)+'\n'));
}

// Advance the shared opening of a compiled historical owner. An earlier
// independent interval has its own parent record before later dependencies.
export function extendReviewedDisplayStart(country,entry,review){
 const id=country.entityId,records=country.timelineRecords,metadata=country.identity.properties.metadata;
 const timeline=metadata.historicalTimeline,{priorStart,validFrom}=review;
 const first=country.sourceBindings[0];
 const parent=records.parentRelations[0],name=records.propertyBindings.find(b=>b.property==='name');
 const independentOpening=review.openingParentId==='';
 if(!id.startsWith('state:')||review.entityId!==id||entry.entityId!==id||timeline.entityId!==id||
    review.descriptorSha256!==entry.sha256||!shaPattern.test(entry.sha256)||
    !Array.isArray(review.sources)||new Set(review.sources).size<2||
    review.sources.some(url=>typeof url!=='string'||!url.startsWith('https://'))||
    parseTemporal(validFrom,{nullable:false}).precision!=='date'||compareTemporal(validFrom,priorStart)>=0||
    records.lifetimes.length!==1||metadata.referenceDate!==priorStart||
    (Object.hasOwn(review,'openingParentId')&&!independentOpening)||!parent||parent.validFrom!==priorStart||
    (independentOpening?parent.parentId==='':(records.parentRelations.length!==1||parent.parentId!==''||!name))||
    !equal(timeline.geometryBindings,country.sourceBindings))
  fail('invalid historical display opening '+id);
 const initial=[entry.coverage[0],timeline.lifetime,records.lifetimes[0],first,records.geometryBindings[0],
  timeline.geometryVersions.find(v=>v.versionId===first.sourceVersionId)];
 if(name)initial.push(name);
 if(!independentOpening)initial.push(parent);
 if(initial.some(row=>!row||row.validFrom!==priorStart)||first.objectRef.id!==id||
    !equal(first.geometryRef,records.geometryBindings[0].geometryRef))fail('inconsistent historical opening '+id);
 for(const row of initial)row.validFrom=validFrom;
 if(independentOpening){
  const validTo=new Date(Date.parse(priorStart+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  records.parentRelations.unshift({...parent,id:parent.id+':opening:'+validFrom,validFrom,validTo,parentId:''});
 }
 timeline.geometryBindings=structuredClone(country.sourceBindings);
 metadata.referenceDate=validFrom;
}

export function buildJointDisplayEdition({baseline,countries,readBaseline,receipt,readEvidence,readIndexFromDescriptors}){
 const indexPath='assets/data/builtin-world/generated/v1/index.json',directory=builtinDirectory(indexPath);
 const read=readGeometryAt(readBaseline,indexPath);
 const indexBytes=readBaseline(indexPath),index=JSON.parse(indexBytes);
 const checked=spec=>{
  if(!spec?.reference||!shaPattern.test(spec.sha256))fail('missing joint display evidence');
  const bytes=readEvidence(spec.reference);
  if(!Buffer.isBuffer(bytes)||digest(bytes)!==spec.sha256)fail('changed joint display evidence '+spec.reference);
  return bytes;
 };
 const proof=JSON.parse(checked(receipt));
 if(proof.baseline!==baseline||proof.indexSha256!==digest(indexBytes)||!countries.length)
  fail('stale joint display baseline');
 if(readIndexFromDescriptors)index.readIndex=readIndexFromDescriptors(index);
 const next=structuredClone(index);
 const topology=JSON.parse(checked(proof.topology)),scale=JSON.parse(checked(proof.scale));
 checked(proof.visual);
 const regions=JSON.parse(checked(proof.regions));
 const openings=proof.earlierStart?[].concat(proof.earlierStart).map(reference=>JSON.parse(checked(reference))):[];
 if(openings.length){
  const sources=JSON.parse(readBaseline('assets/data/territorial-entities/generated/v2/index.json'));
  if(new Set(openings.map(row=>row.entityId)).size!==openings.length||openings.some(opening=>
     !countries.some(c=>c.entityId===opening.entityId)||sources.lineages.some(row=>row.entityRefs.includes(opening.entityId))))
   fail('opening requires a selected compiled-only owner');
 }
 if(!regions.regionalUnionChecks.length||regions.regionalUnionChecks.some(x=>!x.valid||x.holes.length)
   ||scale.scaleDenominator!==10000000||topology.sha256!==proof.master.sha256||topology.overlap.length)
  fail('unresolved joint display review');
 const rows=new Map(proof.records.map(row=>[row.id,row]));
 const selected=new Set(),files=new Map();
 let changes=0;
 for(const country of countries){
  const id=country.entityId,entry=index.entities.find(e=>e.entityId===id);
  if(!entry||selected.has(id))fail('unknown or duplicate display owner '+id);
  selected.add(id);
  const before=readBuiltinCountry(entry,index,read);
  const opening=openings.find(row=>row.entityId===id);
  if(opening){
   extendReviewedDisplayStart(before,next.entities.find(e=>e.entityId===id),opening);
   const expected=before.identity.properties.metadata,actual=country.identity.properties.metadata;
   if(!equal(actual.historicalTimeline.lifetime,expected.historicalTimeline.lifetime)||
      actual.referenceDate!==expected.referenceDate||
      !equal(actual.historicalTimeline.geometryBindings,country.sourceBindings)||
      !equal(actual.historicalTimeline.geometryVersions.map(({versionId,validFrom,validTo})=>[versionId,validFrom,validTo]),
             expected.historicalTimeline.geometryVersions.map(({versionId,validFrom,validTo})=>[versionId,validFrom,validTo]))||
      country.timelineRecords.geometryBindings[0].validFrom!==opening.validFrom)
    fail('unexpected historical opening '+id);
  }
  for(const field of ['lifetimes','propertyBindings','parentRelations']){
   if(!equal(before.timelineRecords[field],country.timelineRecords[field]))fail('unexpected '+field+' change '+id);
  }
  const bindings=country.timelineRecords.geometryBindings;
  for(const b of bindings){
   const row=rows.get(b.id),shape=country.geometries.find(g=>g.id===b.geometryRef.id&&g.version===b.geometryRef.version);
   const metric=topology.records[row?.ordinal];
   if(!row||row.owner!==id||b.objectRef.id!==id||row.from!==b.validFrom||row.to!==b.validTo||
      !shape||geometryDigest(shape.geojson)!==row.geometrySha256||metric?.[0]!==b.id||metric[1]!==id||
      metric[4]!==row.wkbSha256||!metric.at(-1)||scale.records[row.ordinal]?.[0]!==b.id)
    fail('unmatched reviewed display '+b.id);
   rows.delete(b.id);
  }
  for(const prior of before.sourceBindings){
   const parts=country.sourceBindings.filter(b=>b.sourceVersionId===prior.sourceVersionId&&dateOverlap(prior,b));
   if(!parts.length||parts[0].validFrom!==prior.validFrom||parts.at(-1).validTo!==prior.validTo||
    parts.some((b,i)=>i&&!equal(temporalFollowingDay(parseTemporal(parts[i-1].validTo).endKey),parseTemporal(b.validFrom).startKey)))
     fail('incomplete source period '+prior.sourceVersionId);
  }
  for(const b of country.sourceBindings){
   if(!before.sourceBindings.some(old=>old.sourceVersionId===b.sourceVersionId&&dateOverlap(b,old))||
      !bindings.some(row=>dateOverlap(row,b)&&sameCountryGeometry(country,row.geometryRef,b.geometryRef)))fail('unbound display '+id);
  }
  changes+=assertHistoricalCompiledChanges(country,before,{readDisplayEvidence:readEvidence});
 }
 if(rows.size||!changes)fail('incomplete joint display scope');
 encodeBuiltinCountries(next,countries,files);
 finalizeBuiltinWorldFiles(next,files,{previousIndex:index,readPreviousGeometry:read});
 for(const country of countries){
  const entry=next.entities.find(e=>e.entityId===country.entityId);
  const restored=readBuiltinCountry(entry,next,p=>files.get(p)??read(p));
  if(!equal(restored.timelineRecords,country.timelineRecords)||!equal(restored.sourceBindings,country.sourceBindings)||
     !equal(restored.geometries,country.geometries))fail('joint arc round trip '+entry.entityId);
 }
 const output=new Map([...files].map(([path,b])=>[directory+path,b]));
 if(proof.water)addReviewedWater(output,JSON.parse(checked(proof.water)),readBaseline,checked);
 return issue({baseline,files:output,reports:{},
  plan:{kind:'joint-display',changes,owners:selected.size,records:proof.records.length}});
}

function issue(result){
 const {baseline,files}=result;
 issued.set(result,{baseline,files:new Map([...files].map(([p,b])=>[p,digest(b)])),reports:{...result.reports}});
 return result;
}

export function assertReviewedBorderEdition(result){
 const proof=issued.get(result);
 if(!proof||proof.baseline!==result.baseline||proof.files.size!==result.files.size||!equal(proof.reports,result.reports))fail('unissued or modified edition');
 for(const [p,b] of result.files)if(!Buffer.isBuffer(b)||proof.files.get(p)!==digest(b))fail('edition bytes changed '+p);
}
