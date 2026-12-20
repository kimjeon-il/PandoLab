import fs from 'node:fs';
import {assertHistoricalCompiledChanges,worldPolygonsViewerGeometry} from "../gis/historical-display-review.mjs";
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {execFileSync} from 'node:child_process';
import {withLibraryOutputs} from "../data/library-runtime.mjs";
import {libraryConfig,libraryCheckout,decodeArchiveEntry,readLibraryDataFile} from "../data/library-context.mjs";
import {readTerritorialSources,readTerritorialSource,entityFileName,territorialSourceRoot,territorialDataRoot} from "../data/territorial-entity-sources.mjs";
import {normalizeTerritorialLibraryEntity,normalizeTerritorialLibraryIndex} from "../gis/territorial-library.js";
import {decodeTerritorialSource,encodeTerritorialSource} from '../data/territorial-source-codec.mjs';
import {territorialSourceLayout,validateTerritorialSourceGeometry} from '../../src/data/territorial-source-format.js';
import {territorialIndexEntry} from '../gis/territorial-index-entry.js';
import {INDEPENDENT_WORLD_RETIREMENT_IDS,MINOR_OUTLYING_ISLAND_FEATURE_IDS} from '../../src/data/world-bundle-manifest.js';
import {buildCurrentWorld,indexedTerritorialWorldView} from "../data/territorial-current-world.mjs";
import {addBuiltinWorldFormalName,applyBuiltinAffiliation,compileBuiltinWorldCatalog,compileBuiltinWorldColorBindings,readBuiltinWorldFormalNames,replaceBuiltinWorldCountryNames} from "./builtin-world-compiler.mjs";
import {builtinSubunitId} from "../../src/document/territorial-display-identity.js";
import {loadBuiltinDisplayPolicy,validateBuiltinDisplayPolicy} from "../gis/builtin-display-policy.mjs";
import {encodeBuiltinCountries,finalizeBuiltinWorldFiles,readBuiltinCountryStoredBytes,readBuiltinCountry} from "../data/builtin-country-bytes.mjs";
import {sameBuiltinGeometryCoordinates} from '../data/builtin-geometry-bytes.mjs';
import {isDeepStrictEqual} from 'node:util';
import {readProjectGenerationContext} from './project-generation-context.mjs';
import {assertTerritorialRetirement,assertBuiltinRetirement,assertNoRetiredReferences,readRetirementReceipt,planTerritorialRetirement,mixedRetirementPublicationPlan,existingColombiaRetirementPublicationPlan,verifiedMixedCurrentWorld} from '../gis/territorial-retirement.mjs';
import {retainAbsorbedTerritory} from '../gis/territorial-retirement.mjs';
import {factorBuiltinBoundaryArcs} from '../data/builtin-boundary-arc-storage.mjs';
import {assertIndexedTerritorialChunk} from '../data/territorial-metadata-projection.mjs';
import {selectTerritorialChunkBytes} from '../data/territorial-chunk-compression.mjs';
import {normalizeTimelineRecords} from '../../src/document/timeline-records.js';
import {composeHistoricalTerritories,historicalContinuationRecipients,remapContinuationAdjustments} from './historical-identity-composition.mjs';
import {compareTemporal,normalizeTemporalInterval,parseTemporal,temporalIntervalsOverlap} from '../../src/document/temporal.js';
export {finalizeBuiltinWorldFiles};

const output=fileURLToPath(new URL("../../assets/data/builtin-world/generated/v1/",import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
// A removal can be activated only from this owner's executed producer, not a
// caller-authored file map. The proof binds immutable content, not mutable state.
const retirementPublications=new WeakMap();
const retirementInputDigest=({retirement,sourceIndex,previousSourceIndex,view,policy,displayPolicy})=>sha(JSON.stringify({retirement,sourceIndex,previousSourceIndex,view,policy,displayPolicy}));
function rememberRetirementPublication(files,input){
 retirementPublications.set(files,{input:retirementInputDigest(input),files:new Map([...files].map(([file,bytes])=>[file,sha(bytes)]))});
 return files;
}
export function recordBuiltinWorldInputs(index,sourceRevisions,view,policy){
 const ordered=Object.fromEntries(Object.entries(sourceRevisions).sort(([a],[b])=>a.localeCompare(b,'en')));
 index.inputHashes={entities:sha(JSON.stringify(ordered)),sourceRevisions:ordered,view:sha(JSON.stringify(view)),policy:sha(JSON.stringify(policy))};
 return index;
}
function loadFormalNamesForProject(generation){
 return readBuiltinWorldFormalNames(JSON.parse(readLibraryDataFile(generation.source('formalCountryNames'))));
}
export function buildBuiltinWorldPublication({input=null,previousIndex=null,readPreviousGeometry=null,policyFile=new URL("../../assets/data/historical-world/policy.json",import.meta.url)}={}){
 const policy=input?.policy||JSON.parse(fs.readFileSync(policyFile));
 // Explicit entities/readSource are caller-verified inputs (for example, an
 // already verified scoped authoring batch). Default readers verify stored chunks.
 const entities=input?.entities||readTerritorialSources(territorialSourceRoot,{sourceIndex:input?.sourceIndex});
 const view=input?.view||indexedTerritorialWorldView(input?.sourceIndex);
 const currentWorld=input?.currentWorld;
 const formalNames=input?input.formalNames:loadFormalNamesForProject(readProjectGenerationContext());
 const {index,countries,coverageReport}=compileBuiltinWorldCatalog({entities,view,currentWorld,policy,displayPolicy:input?.displayPolicy||loadBuiltinDisplayPolicy(),formalNames});
 // In the full compiler, previously verified geometry resources are a
 // content-addressed cache. Name/flag/property changes may replace the small
 // country descriptor but cannot re-gzip the unchanged source coordinates.
 if(previousIndex?.geometryAssets?.length){
   const known=new Map(previousIndex.geometryAssets.map(asset=>[JSON.stringify([asset.id,asset.version]),asset]));
   for(const asset of index.geometryAssets||[])known.set(JSON.stringify([asset.id,asset.version]),asset);
   index.geometryAssets=[...known.values()];
 }
 const files=encodeBuiltinCountries(index,countries,new Map());
 recordBuiltinWorldInputs(index,input?.sourceIndex?Object.fromEntries(input.sourceIndex.entities.filter(row=>!['river','lake'].includes(row.entityType)).map(row=>[row.entityId,row.sha256])):
  Object.fromEntries(entities.map(row=>[row.entityId,sha(JSON.stringify(row))])),view,policy);
 finalizeBuiltinWorldFiles(index,files,{previousIndex,readPreviousGeometry});
 files.set('coverage-report.json',Buffer.from(JSON.stringify(coverageReport)+'\n'));
 return files;
}
export function buildBuiltinWorldNamePublication({entityIds,sourceIndex,previousIndex,readSource=null,readPreviousSource,readCountry,formalNames=null}) {
 if(!entityIds?.length||new Set(entityIds).size!==entityIds.length)throw Error('Explicit unique name scope required');
 if(!readPreviousSource&&entityIds.some(id=>!formalNames?.has(id)))
  throw Error('Formal names must match the selected source identities');
 readSource??=id=>readTerritorialSource(id,territorialSourceRoot,{sourceIndex});
 const index=structuredClone(previousIndex),files=new Map();
 const revisions={...index.inputHashes.sourceRevisions};
 for(const id of entityIds){
  const mapping=index.sourceIdentities.filter(row=>row.sourceEntityIds.includes(id));
  if(mapping.length!==1)throw Error(`Name-only update requires one Viewer identity: ${id}`);
  const entry=index.entities.find(row=>row.entityId===mapping[0].projectEntityId);
  if(!entry)throw Error(`Missing named country: ${id}`);
  const stored=readBuiltinCountryStoredBytes(entry,readCountry);
  const country=JSON.parse(gunzipSync(stored));
  if(country.entityId!==entry.entityId)throw Error('Name scope identity mismatch');
  if(mapping[0].sourceEntityIds.length>1&&country.identity.properties.metadata.historicalTimeline?.entityId!==id)
   throw Error(`Name-only update requires the recorded composite representative: ${id}`);
  const source=sourceIndex?.entities.find(row=>row.entityId===id),formalName=formalNames?.get(id);
  let next;
  if(formalName&&(!readPreviousSource||source&&source.sha256===revisions[id])){
   next=addBuiltinWorldFormalName(country,formalName);
  }else{
   if(!source)throw Error(`Missing named source: ${id}`);
   const entity=readSource(id),prior=readPreviousSource(id);
   if(entity.entityId!==id||prior.entityId!==id)throw Error('Name scope identity mismatch');
   const unnamed=({names,alternateNames,nameVersions,...rest})=>rest;
   if(JSON.stringify(unnamed(entity))!==JSON.stringify(unnamed(prior)))throw Error(`Name-only scope includes non-name changes: ${id}`);
   next=replaceBuiltinWorldCountryNames(country,entity,formalName);
   revisions[id]=source.sha256;
  }
  for(const [file,bytes] of encodeBuiltinCountries(index,[next],new Map()))files.set(file,bytes);
 }
 const ordered=Object.fromEntries(Object.entries(revisions).sort(([a],[b])=>a.localeCompare(b,'en')));
 index.inputHashes.sourceRevisions=ordered;index.inputHashes.entities=sha(JSON.stringify(ordered));
 return finalizeBuiltinWorldFiles(index,files,{previousIndex});
}

/** Repack country ownership and existing dated records; never retrace or regenerate geometry. */
export function buildBuiltinWorldContinuationPublication({generation,read,entityIds}) {
 if(!Array.isArray(entityIds)||!entityIds.length||new Set(entityIds).size!==entityIds.length)
  throw Error('An explicit, unique historical continuation scope is required');
 const cfg=historicalContinuationRecipients();
 const targetScope=new Set(entityIds);
 const alias=new Set(entityIds.flatMap(id=>{
  const rows=cfg.get(id);if(!rows)throw Error('Unknown reviewed continuation: '+id);return rows;
 }));
 const indexPath=generation.catalogs.territorial;
 const dir=path.posix.dirname(indexPath),coveragePath=dir+'/coverage-report.json';
 const prior=JSON.parse(read(indexPath)),index=structuredClone(prior);
 const fromParents=prior.readIndex.records.parentRelations.filter(row=>alias.has(row.parentId)).map(row=>row.objectRef.id);
 const ids=new Set([...alias,...entityIds,...fromParents]);
 const countries=[...ids].map(id=>{
  const entry=prior.entities.find(row=>row.entityId===id);
  if(!entry)throw Error('Continuation references a missing descriptor: '+id);
  return JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>read(dir+'/'+file))));
 });
 const edited=composeHistoricalTerritories(index,countries,entityIds);
 if(edited.aliases.size!==alias.size)throw Error('Partial historical continuation cannot be published');
 const files=encodeBuiltinCountries(index,edited.countries,new Map());
 finalizeBuiltinWorldFiles(index,files,{previousIndex:prior});
 const a=index.readIndex.records,b=prior.readIndex.records;
 const unchanged=r=>!ids.has(r.objectRef.id);
 if(!isDeepStrictEqual(index.geometryAssets,prior.geometryAssets)||
    Object.keys(b).some(k=>Array.isArray(b[k])&&!isDeepStrictEqual(a[k].filter(unchanged),b[k].filter(unchanged))))
  throw Error('Historical continuation changed an unrelated country or geometry bytes');
 const types=new Map(index.geometryAssets.map(x=>[JSON.stringify([x.id,x.version]),x.type]));
 normalizeTimelineRecords(a,{entities:index.readIndex.identities.map(x=>({objectRef:{domain:'territorial',id:x.id},entityKind:x.properties.entityKind})),
   geometryType:r=>types.get(JSON.stringify([r.id,r.version]))||''});
 const coverage=JSON.parse(read(coveragePath));
 coverage.adjustments=remapContinuationAdjustments(coverage.adjustments,edited.aliases);
 coverage.entities=coverage.entities.filter(x=>!alias.has(x.entityId)).map(r=>{
  if(!targetScope.has(r.entityId))return r;
  const c=edited.countries.find(q=>q.entityId===r.entityId);
  const e=index.entities.find(q=>q.entityId===r.entityId);
  return {...r,lifetime:c.identity.properties.metadata.historicalTimeline.lifetime,availability:e.coverage};
 });
 files.set('coverage-report.json',Buffer.from(JSON.stringify(coverage)+'\n'));
 return new Map([...files].map(([file,bytes])=>[dir+'/'+file,bytes]));
}

/** Refresh the dated color property without regenerating any territory geometry. */
export function buildBuiltinWorldColorPublication({generation,read,entityIds}) {
 if(!Array.isArray(entityIds)||!entityIds.length||new Set(entityIds).size!==entityIds.length)
  throw Error('An explicit, unique historical color scope is required');
 const pathToIndex=generation.catalogs.territorial, dir=path.posix.dirname(pathToIndex);
 const prior=JSON.parse(read(pathToIndex)),index=structuredClone(prior),changed=[];
 for(const id of entityIds){
  const entry=index.entities.find(row=>row.entityId===id);
  if(!entry)throw Error('Unknown dated color identity: '+id);
  const country=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>read(dir+'/'+file))));
  const rows=country.timelineRecords;
  const managed=row=>row.property==='color'&&row.id.startsWith('historical-world:colors:');
  const old=rows.propertyBindings.filter(managed);
  const next=compileBuiltinWorldColorBindings(id,rows.lifetimes,country.identity.properties.metadata?.colorHistory);
  if(isDeepStrictEqual(old,next))continue;
  rows.propertyBindings=[...rows.propertyBindings.filter(row=>!managed(row)),...next];
  changed.push(country);
 }
 if(!changed.length)return new Map();
 const files=encodeBuiltinCountries(index,changed,new Map());
 finalizeBuiltinWorldFiles(index,files,{previousIndex:prior});
 const a=index.readIndex.records,b=prior.readIndex.records;
 const ids=new Set(entityIds);
 const unchanged=r=>r.property!=='color'||!ids.has(r.objectRef.id);
 if(!isDeepStrictEqual(index.geometryAssets,prior.geometryAssets)||
    !isDeepStrictEqual(index.readIndex.identities,prior.readIndex.identities)||
    Object.keys(b).some(k=>!isDeepStrictEqual(k==='propertyBindings'?a[k].filter(unchanged):a[k],k==='propertyBindings'?b[k].filter(unchanged):b[k])))
  throw Error('Color-only publication touched other territorial data');
 return new Map([...files].map(([name,bytes])=>[dir+'/'+name,bytes]));
}

/** Publish source affiliation metadata and both derivative catalogs without touching geometry or parent records. */
export function buildBuiltinWorldAffiliationPublication({generation,read,updates,reviewedAffiliationInputs}) {
 return buildBuiltinWorldSourcePublication({generation,read,updates,reviewedAffiliationInputs,edit({id,value,raw,chunk,entry,country,isChild}){
  if(!isChild)throw Error('Affiliation requires one known child source: '+id);
  if(Object.keys(value).length!==1||!['affiliationType','affiliationTypeHistory'].some(key=>Object.hasOwn(value,key)))
   throw Error('Expected one affiliation field: '+id);
  const items=entry?[raw,chunk,entry,country.identity.properties]:[country.identity.properties];
  const nextMetadata=items.map(item=>{
   const next=structuredClone(item.metadata??{});
   applyBuiltinAffiliation(next,value);
   return next;
  });
  if(items.every((item,i)=>isDeepStrictEqual(item.metadata,nextMetadata[i])))return false;
  items.forEach((item,i)=>{item.metadata=nextMetadata[i];});
  return true;
 }});
}

/** Introduce a dated dependency whose complete island outline is already admitted.
 * Project-authored historical administrations own their bindings independently
 * of the modern successor's original geometry and lifetime.
 */
export function buildHistoricalIslandDependencyPublication({baseline,read,dependencies}){
 const root='assets/data/builtin-world/generated/v1/',indexPath=root+'index.json';
 const previous=JSON.parse(read(indexPath)),index=structuredClone(previous);
 const coverage=JSON.parse(read(root+'coverage-report.json'));
 const countries=[],files=new Map();
 const entries=new Map(index.entities.map(row=>[row.entityId,row]));
 const bindings=previous.readIndex.records;
 const types=new Map(index.geometryAssets.map(row=>[JSON.stringify([row.id,row.version]),row.type]));
 const seen=new Set();
 for(const row of dependencies){
  const {id,donor,parent,name,formalName,affiliation,validFrom,validTo,sources,notes}=row;
  const period={validFrom,validTo};
  if(!/^state:[a-z0-9-]+$/.test(id)||entries.has(id)||seen.has(id)||
     !entries.has(donor)||!entries.has(parent)||parent===donor||
     !name||!formalName||!affiliation||!Array.isArray(sources)||new Set(sources).size<2||
     !sources.every(url=>typeof url==='string'&&url.startsWith('https://')))
   throw Error('Invalid historical island dependency '+id);
  normalizeTemporalInterval(validFrom,validTo);
  const nextDay=shiftDisplayDay(validTo,1);
  const donorRows=bindings.geometryBindings.filter(b=>b.objectRef.id===donor);
  const transferred=row.componentIndices!==undefined;
  const successor=donorRows.find(b=>b.validFrom===nextDay);
  if(!successor||(!transferred&&(donorRows.length!==1||successor.validTo!==null||
     bindings.lifetimes.some(b=>b.objectRef.id===donor&&temporalIntervalsOverlap(b,period)))))
   throw Error('Island dependency differs from the reviewed successor start '+id);
  if(!bindings.lifetimes.some(b=>b.objectRef.id===parent&&
      (!b.validFrom||b.validFrom<=validFrom)&&(!b.validTo||b.validTo>=validTo)))
   throw Error('Historical administering state is absent in dependency period '+id);
  let geometryRef=structuredClone(successor.geometryRef),asset=index.geometryAssets.find(g=>
   g.id===geometryRef.id&&g.version===geometryRef.version);
  if(!asset||!['Polygon','MultiPolygon'].includes(asset.type))throw Error('Missing admitted island '+donor);
  let geometry;
  if(transferred){
   const country=readBuiltinCountry(entries.get(donor),previous,file=>read(root+file));
   const shape=ref=>country.geometries.find(g=>isDeepStrictEqual({id:g.id,version:g.version},ref))?.geojson;
   const admitted=shape(geometryRef),prior=donorRows.find(b=>b.validTo===validTo),before=prior&&shape(prior.geometryRef);
   const modern=shape(donorRows.at(-1).geometryRef),indices=row.componentIndices;
   if([admitted,before,modern].some(g=>g?.type!=='MultiPolygon')||!Array.isArray(indices)||!indices.length||
      indices.some((n,i)=>!Number.isInteger(n)||n<0||n>=admitted.coordinates.length||(i>0&&n<=indices[i-1])))
    throw Error('Invalid island transfer components '+id);
   const matches=(part,other)=>other.coordinates.some(coordinates=>sameBuiltinGeometryCoordinates({type:'Polygon',coordinates:part},{type:'Polygon',coordinates}));
   const gained=admitted.coordinates.flatMap((part,i)=>matches(part,before)?[]:[i]);
   if(!isDeepStrictEqual(indices,gained)||indices.some(i=>!matches(admitted.coordinates[i],modern)))
    throw Error('Island components differ from the dated transfer or modern donor '+id);
   geometry={type:'MultiPolygon',coordinates:indices.map(i=>admitted.coordinates[i])};
   geometryRef={id:'historical-world:'+sha(JSON.stringify(geometry)),version:1};
   asset={contentSha256:sha(JSON.stringify(geometry)+'\n'),type:geometry.type};
   types.set(JSON.stringify([geometryRef.id,geometryRef.version]),geometry.type);
  }
  const evidence=Buffer.from(JSON.stringify({schemaVersion:1,baseline,...row,geometryRef,
   contentSha256:asset.contentSha256})+'\n');
  const evidenceHash=sha(evidence),reference='assets/data/builtin-world/source/historical-island-dependencies/'+evidenceHash+'.json';
  files.set(reference,evidence);
  const objectRef={domain:'territorial',id},versionId=id+':022:'+validFrom;
  const sourceBinding={objectRef,...period,geometryRef,sourceVersionId:versionId};
  const record=(table,extra={})=>({id:'historical-world:'+table+':'+id+':0',objectRef,...period,...extra});
  const names={ko:{common:name,formal:formalName}};
  const identity={type:'Feature',id,geometry:null,properties:{schemaVersion:7,entityKind:'general',
   name,style:{},locked:false,notes,metadata:{nameDetails:names,historicalStatus:affiliation,
    administeringEntityId:parent,affiliationType:affiliation,defaultColor:null,
    historicalTimeline:{entityId:id,sourceEntityIds:[id],lifetime:period,
     geometryVersions:[{versionId,...period,certainty:'high',sourceId:'reviewed-island-dependency',
      geometrySha256:asset.contentSha256,historicalProvenance:{donor,geometryRef,source:{reference,sha256:evidenceHash}}}],
     geometryBindings:[sourceBinding],islandDependencyEvidence:{reference,sha256:evidenceHash}}},
    sourceFolderId:'',sourceEntityId:'',sourceGeometryVersion:''}};
  const parentFlag=bindings.propertyBindings.find(b=>b.objectRef.id===parent&&b.property==='flag'&&
   (!b.validFrom||b.validFrom<=validFrom)&&(!b.validTo||b.validTo>=validTo));
  const propertyBindings=[record('names',{property:'name',value:{name,nameExplicit:true,names}})];
  if(parentFlag&&!transferred)propertyBindings.push(record('flags',{property:'flag',value:structuredClone(parentFlag.value)}));
  const country={...(geometry?{schemaVersion:2,geometries:[{...geometryRef,geojson:geometry}]}:{schemaVersion:3,geometryRefs:[geometryRef]}),entityId:id,identity,
   sourceBindings:[sourceBinding],timelineRecords:{schemaVersion:3,lifetimes:[record('lifetimes')],
    geometryBindings:[record('geometryBindings',{geometryRef})],
    parentRelations:[record('parentRelations',{parentId:parent,coverageMode:'explicit'})],propertyBindings}};
  countries.push(country);
  index.entities.push({entityId:id,coverage:[period]});
  index.sourceIdentities.push({projectEntityId:id,sourceEntityIds:[id],sourceFeatureIds:[]});
  coverage.entities.push({entityId:id,lifetime:period,availability:[period]});
  seen.add(id);
 }
 if(!countries.length)throw Error('Historical island dependency scope is empty');
 const generated=finalizeBuiltinWorldFiles(index,encodeBuiltinCountries(index,countries,new Map()),{previousIndex:previous});
 if(!isDeepStrictEqual(index.geometryAssets.filter(asset=>previous.geometryAssets.some(old=>old.id===asset.id&&old.version===asset.version)),previous.geometryAssets))throw Error('Island dependency changed admitted coordinates');
 const affected=new Set([...seen,...dependencies.map(row=>row.parent)]);
 const scoped=Object.fromEntries(Object.entries(index.readIndex.records).map(([key,value])=>
  [key,Array.isArray(value)?value.filter(b=>affected.has(b.objectRef.id)):value]));
 normalizeTimelineRecords(scoped,{entities:index.readIndex.identities.filter(o=>affected.has(o.id))
  .map(o=>({objectRef:{domain:'territorial',id:o.id},entityKind:o.properties.entityKind})),
  geometryType:ref=>types.get(JSON.stringify([ref.id,ref.version]))??''});
 for(const [file,bytes] of generated)files.set(root+file,bytes);
 files.set(root+'coverage-report.json',Buffer.from(JSON.stringify(coverage)+'\n'));
 return files;
}

/** Set the Korean display name of a previously undated historical name, retaining its full form. */
export function buildBuiltinWorldShortNamePublication({generation,read,updates}) {
 return buildBuiltinWorldSourcePublication({generation,read,updates,timelineTables:['propertyBindings'],edit({id,value,raw,chunk,entry,country,isChild}){
  if(!isChild||typeof value!=='string'||!value||value.trim()!==value)
   throw Error('Expected one historical child short name: '+id);
  const items=[raw,chunk,entry], previous=raw.names?.ko;
  const priorBindings=country.timelineRecords.propertyBindings.filter(row=>row.property==='name');
  if(!previous||previous===value||items.some(item=>Object.hasOwn(item,'nameVersions')||!isDeepStrictEqual(item.names,raw.names))
   ||priorBindings.length!==1||priorBindings[0].value.names.ko.common!==previous||priorBindings[0].value.names.ko.formal)
   throw Error('Expected one paired historical name without a formal override: '+id);
  const names=structuredClone(priorBindings[0].value.names);
  names.ko={...names.ko,common:value,formal:previous};
  for(const item of items){
   item.names={...item.names,ko:value};
   item.nameVersions=[{validFrom:null,validTo:null,names:structuredClone(names)}];
  }
  const next=replaceBuiltinWorldCountryNames(country,raw);
  const bindings=next.timelineRecords.propertyBindings.filter(row=>row.property==='name');
  if(!isDeepStrictEqual(bindings,[{...priorBindings[0],value:{...priorBindings[0].value,name:value,names}}]))
   throw Error('Short name compilation changed additional name data: '+id);
  country.identity=next.identity;
  country.timelineRecords=next.timelineRecords;
  return true;
 }});
}

/** Correct historical existence dates independently of admitted map coverage. */
export function buildBuiltinWorldLifetimePublication({generation,read,updates}) {
 return buildBuiltinWorldSourcePublication({generation,read,updates,timelineTables:['lifetimes','propertyBindings'],edit({id,value,raw,chunk,entry,country}){
  const timeline=country.identity.properties.metadata.historicalTimeline;
  const previous=raw.lifetime, records=country.timelineRecords;
  const fields=['validFrom','validTo'];
  const patch=typeof value==='string'?{validTo:value}:value;
  if(!patch||Object.keys(patch).some(field=>!fields.includes(field))||
    timeline?.entityId!==id||Array.isArray(previous)||!previous?.validTo||
    records.lifetimes.length!==1||!fields.every(field=>entry[field]===previous[field]&&records.lifetimes[0][field]===previous[field])||
    ![chunk,entry,timeline].every(item=>isDeepStrictEqual(item.lifetime,previous)))
   throw Error('Expected one paired historical lifetime: '+id);
  const next={...previous,...patch};
  for(const field of fields)if(next[field]!==previous[field]){
   const day=parseTemporal(next[field],{nullable:false});
   if(day.precision!=='date'||day.canonical!==next[field])throw Error('Expected an exact lifetime date: '+id);
  }
  if(isDeepStrictEqual(next,previous))return false;
  normalizeTemporalInterval(next.validFrom,next.validTo);
  const lower=row=>next.validFrom&&(!row.validFrom||compareTemporal(row.validFrom,next.validFrom)<0);
  const upper=row=>next.validTo&&(!row.validTo||compareTemporal(row.validTo,next.validTo,{leftBoundary:'end',rightBoundary:'end'})>0);
  const clamp=row=>({...row,...(lower(row)?{validFrom:next.validFrom}:{}),...(upper(row)?{validTo:next.validTo}:{})});
  if([...records.geometryBindings,...records.parentRelations].some(row=>lower(row)||upper(row)))
   throw Error('Lifetime change would remove admitted map coverage: '+id);
  for(const item of [raw,chunk,entry,timeline]){
   item.lifetime={...next};
   item.geometryVersions=item.geometryVersions.map(row=>{
    if(!temporalIntervalsOverlap(row,next))throw Error('Lifetime change would remove a source geometry version: '+id);
    return clamp(row);
   });
  }
  Object.assign(entry,next);
  Object.assign(records.lifetimes[0],next);
  records.propertyBindings=records.propertyBindings.filter(row=>temporalIntervalsOverlap(row,next)).map(row=>{
   const adjusted=clamp(row);
   if(row.property==='name'&&!raw.nameVersions?.length&&row.validFrom===previous.validFrom)
    adjusted.validFrom=next.validFrom;
   return adjusted;
  });
  return true;
 }});
}

const shiftDisplayDay=(date,delta)=>new Date(Date.parse(date+'T00:00:00Z')+delta*86_400_000).toISOString().slice(0,10);

/** Use an adjoining historical version for each missing display interval. */
export function provisionalDisplayGaps(bindings,scope) {
 if(!bindings.length)throw Error('Provisional display requires existing geometry');
 for(const {validFrom,validTo} of [scope,...bindings]){
  normalizeTemporalInterval(validFrom,validTo);
  for(const day of [validFrom,validTo])if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day??''))
   throw Error('Provisional display requires bounded exact days');
 }
 const ordered=[...bindings].sort((a,b)=>a.validFrom.localeCompare(b.validFrom,'en'));
 const gaps=[];
 let cursor=scope.validFrom;
 for(const donor of ordered){
  if(donor.validFrom<cursor)throw Error('Display periods overlap or begin outside the selected scope');
  if(donor.validTo>scope.validTo)throw Error('Display period ends outside the selected scope');
  if(cursor<donor.validFrom)gaps.push({validFrom:cursor,validTo:shiftDisplayDay(donor.validFrom,-1),donor});
  cursor=shiftDisplayDay(donor.validTo,1);
 }
 if(cursor<=scope.validTo)gaps.push({validFrom:cursor,validTo:scope.validTo,donor:ordered.at(-1)});
 return gaps;
}

/** Fill bounded display gaps without changing coordinates or admitted intervals. */
export function buildBuiltinWorldProvisionalCoveragePublication({generation,read,updates}) {
 const indexPath=generation.catalogs.territorial,builtinRoot=path.posix.dirname(indexPath);
 const coveragePath=builtinRoot+'/coverage-report.json',coverage=JSON.parse(read(coveragePath));
 const changed=new Map();
 const files=buildBuiltinWorldSourcePublication({generation,read,updates,timelineTables:['geometryBindings','parentRelations'],
  edit({id,value,raw,chunk,entry,country,catalogEntry,previousIndex}){
   if(typeof value!=='string'||country.entityId!==id||!raw.parentEntityId||Array.isArray(raw.lifetime))
    throw Error('Expected a historical member and its first display day: '+id);
   const scope={validFrom:value,validTo:raw.lifetime.validTo};
   const contains=(period,range)=>(!period.validFrom||period.validFrom<=range.validFrom)&&(!period.validTo||period.validTo>=range.validTo);
   const parent=previousIndex.entities.find(row=>row.entityId===raw.parentEntityId);
   if(!contains(raw.lifetime,scope)||!parent?.coverage.some(row=>contains(row,scope)))
    throw Error('Provisional display extends outside the member or parent coverage: '+id);
   const records=country.timelineRecords;
   const gaps=provisionalDisplayGaps(country.sourceBindings,scope);
   if(!gaps.length)return false;
   const timeline=country.identity.properties.metadata.historicalTimeline;
   for(const {validFrom,validTo,donor} of gaps){
    const original=records.geometryBindings.find(row=>contains(row,donor)&&isDeepStrictEqual(row.geometryRef,donor.geometryRef));
    const relation=records.parentRelations.find(row=>row.parentId===parent.entityId&&contains(row,donor));
    if(!original||!relation||timeline?.entityId!==id)throw Error('Missing paired admitted historical binding: '+id);
    const dated={validFrom,validTo},versionId=donor.sourceVersionId+':provisional:'+validFrom;
    for(const item of [raw,chunk,entry,timeline]){
     const version=item.geometryVersions.find(row=>row.versionId===donor.sourceVersionId);
     if(!version||item.geometryVersions.some(row=>temporalIntervalsOverlap(row,dated)))
      throw Error('Invalid provisional source geometry preimage: '+id);
     const resource=version.geometryResource;
     const addition={...(resource?{geometryResource:{...resource,logicalRef:{id:id+':'+versionId,version:1}}}:{}),
      ...(version.geometry?{geometry:version.geometry}:{}),sourceId:version.sourceId,
      ...(version.sourceRights?{sourceRights:version.sourceRights}:{}),...dated,versionId,certainty:'provisional',
      provisionalReuseOf:donor.sourceVersionId,notes:'Existing historical geometry reused pending period-specific reconstruction.'};
     if(resource)validateTerritorialSourceGeometry(addition,id);
     item.geometryVersions.push(addition);
    }
    country.sourceBindings.push({...donor,...dated,sourceVersionId:versionId});
    records.geometryBindings.push({...original,...dated,id:original.id+':provisional:'+validFrom});
    records.parentRelations.push({...relation,...dated,id:relation.id+':provisional:'+validFrom});
   }
   for(const rows of [country.sourceBindings,records.geometryBindings,records.parentRelations])
    rows.sort((a,b)=>a.validFrom.localeCompare(b.validFrom,'en'));
   entry.geometryVersionCount=entry.geometryVersions.length;
   catalogEntry.coverage=[scope];
   const row=coverage.entities.find(row=>row.entityId===id);
   if(!row)throw Error('Missing historical coverage row: '+id);
   Object.assign(row,{lifetime:raw.lifetime,availability:[scope]});
   changed.set(id,gaps.map(({validFrom,validTo,donor})=>({validFrom,validTo,sourceVersionId:donor.sourceVersionId})));
   return true;
  }});
 if(!changed.size)return files;
 const index=JSON.parse(files.get(indexPath));
 const ids=new Set([...changed.keys(),...index.readIndex.records.parentRelations
  .filter(row=>changed.has(row.objectRef.id)).map(row=>row.parentId)]);
 const records=Object.fromEntries(Object.entries(index.readIndex.records).map(([key,value])=>
  [key,Array.isArray(value)?value.filter(row=>ids.has(row.objectRef.id)):value]));
 const types=new Map(index.geometryAssets.map(({id,version,type})=>[JSON.stringify([id,version]),type]));
 normalizeTimelineRecords(records,{
  entities:index.readIndex.identities.filter(row=>ids.has(row.id))
   .map(row=>({objectRef:{domain:'territorial',id:row.id},entityKind:row.properties.entityKind})),
  geometryType:ref=>types.get(JSON.stringify([ref.id,ref.version]))??'',
 });
 coverage.provisionalDisplay=[...(coverage.provisionalDisplay??[]),...[...changed].map(([entityId,intervals])=>({entityId,intervals}))];
 files.set(coveragePath,Buffer.from(JSON.stringify(coverage)+'\n'));
 return files;
}

// An isolated territory temporarily administered as part of a sibling. The
// source, indexed library and Viewer each keep their own approved coordinates.
export function buildBuiltinIslandInclusion({generation,read,island,recipient,validFrom,validTo,nameVersions,evidence}){
 const root=generation.source('territorialSourceRoot'),catalog=generation.catalogs.territorial;
 const dir=path.posix.dirname(catalog),coveragePath=dir+'/coverage-report.json';
 const coverage=JSON.parse(read(coveragePath));
 const exact=day=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&shiftDisplayDay(day,0)===day;
 if(!island||!recipient||island===recipient||!exact(validFrom)||!exact(validTo)||validFrom>validTo||
    !Array.isArray(evidence)||!evidence.length)throw Error('Invalid island inclusion');
 const previous=shiftDisplayDay(validFrom,-1),next=shiftDisplayDay(validTo,1);
 const addedGeometry={},extra=new Map(),updates=new Map([[island,null],[recipient,null]]);
 let donor;
 function combine(host,part){
  const polygons=g=>g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[];
  const a=polygons(host),b=polygons(part);
  function bounds(parts){
   const box=[180,90,-180,-90];
   for(const polygon of parts)for(const [x,y] of polygon[0]){
    box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);
    box[2]=Math.max(box[2],x);box[3]=Math.max(box[3],y);
   }
   return box;
  }
  const x=bounds(a),y=bounds(b);
  if(!a.length||!b.length||!(x[2]<y[0]||y[2]<x[0]||x[3]<y[1]||y[3]<x[1]))
   throw Error('Island inclusion requires disjoint territorial extents');
  return {type:'MultiPolygon',coordinates:[...a,...b]};
 }
 const files=buildBuiltinWorldSourcePublication({generation,read,updates,addedGeometry,
  timelineTables:['lifetimes','geometryBindings','parentRelations','propertyBindings'],
  edit({id,raw,chunk,entry,country,catalogEntry,previousIndex,isChild}){
   const records=country.timelineRecords,timeline=country.identity.properties.metadata.historicalTimeline;
   const original=readBuiltinCountry(catalogEntry,previousIndex,file=>read(dir+'/'+file));
   const source=decodeTerritorialSource(raw,file=>read(root+'/'+file));
   const start=raw.lifetime.validFrom,relation=records.parentRelations[0];
   if(!isChild||!start||start>=validFrom||raw.lifetime.validTo||!relation?.parentId||timeline?.entityId!==id||
      ![raw,chunk,entry,timeline].every(row=>isDeepStrictEqual(row.lifetime,raw.lifetime)&&row.geometryVersions.length===1&&
       row.geometryVersions[0].validFrom===null&&row.geometryVersions[0].validTo===null&&
       row.geometryVersions[0].versionId===country.sourceBindings[0]?.sourceVersionId)||
      original.geometries.length!==1||country.sourceBindings.length!==1||
      ![records.lifetimes,records.geometryBindings,records.parentRelations,records.propertyBindings].every(rows=>
       rows.length===1&&rows[0].validFrom===start&&rows[0].validTo===null)||records.propertyBindings[0].property!=='name'||
      raw.nameVersions||chunk.nameVersions)throw Error('Expected one continuous child territory: '+id);
   const periods=[{validFrom:start,validTo:previous},{validFrom,validTo},{validFrom:next,validTo:null}];
   const split=(rows,intervals)=>intervals.map((period,i)=>({...rows[0],...period,...(i&&rows[0].id?{id:rows[0].id+':'+period.validFrom}:{})}));
   if(id===island){
    donor={parent:relation.parentId,source:source.geometryVersions[0].geometry,chunk:chunk.geometryVersions[0].geometry,
     display:original.geometries[0].geojson};
    const separate=[periods[0],periods[2]];
    for(const row of [raw,chunk,entry,timeline])row.lifetime=separate;
    delete entry.validFrom;delete entry.validTo;
    catalogEntry.coverage=separate;
    Object.assign(coverage.entities.find(row=>row.entityId===country.entityId),{lifetime:separate,availability:separate});
    for(const table of ['lifetimes','geometryBindings','parentRelations','propertyBindings'])records[table]=split(records[table],separate);
    country.sourceBindings=split(country.sourceBindings,separate);
    return true;
   }
   if(relation.parentId!==donor.parent)throw Error('Island and host must share a sovereign');
   const versionId=id+':includes:'+island+':'+validFrom;
   function extend(item,part){
    const base=item.geometryVersions[0];
    const before={...base,versionId:base.versionId+':before:'+validFrom,validTo:previous};
    const during={versionId,validFrom,validTo,certainty:base.certainty,sourceId:base.sourceId,
     historicalProvenance:{administrativeInclusion:{entityId:island,evidence}}};
    if(part)during.geometry=combine(base.geometry,part);
    item.geometryVersions=[before,during,{...base,validFrom:next}];
    return before.versionId;
   }
   if(nameVersions){
    if(nameVersions[0]?.validFrom!==start||nameVersions.at(-1).validTo!==null||
      nameVersions.some((v,i)=>i&&shiftDisplayDay(nameVersions[i-1].validTo,1)!==v.validFrom))
     throw Error('Expected continuous host names');
    source.nameVersions=chunk.nameVersions=nameVersions;
   }
   extend(source,donor.source);
   extend(chunk,donor.chunk);
   const encoded=encodeTerritorialSource(source),resource=encoded.descriptor.geometryVersions[1].geometryResource;
   if(encoded.descriptor.geometryVersions[2].geometryResource.sha256!==raw.geometryVersions[0].geometryResource.sha256)
    throw Error('Island inclusion changed original coordinates');
   extra.set(root+'/'+resource.file,encoded.geometries.get(resource.file));
   Object.assign(raw,encoded.descriptor);
   Object.assign(entry,territorialIndexEntry(chunk,entry));
   const priorId=extend(timeline,null),geojson=combine(original.geometries[0].geojson,donor.display);
   Object.assign(addedGeometry,{id:'historical-world:'+sha(JSON.stringify(geojson)),version:1});
   records.geometryBindings=split(records.geometryBindings,periods);
   records.geometryBindings[1].geometryRef=addedGeometry;
   country.sourceBindings=split(country.sourceBindings,periods);
   country.sourceBindings[0].sourceVersionId=priorId;
   Object.assign(country.sourceBindings[1],{geometryRef:addedGeometry,sourceVersionId:versionId});
   country.schemaVersion=2;delete country.geometryRefs;
   country.geometries=[...original.geometries,{...addedGeometry,geojson}];
   if(nameVersions)Object.assign(country,replaceBuiltinWorldCountryNames(country,chunk));
   return true;
  }});
 files.set(coveragePath,Buffer.from(JSON.stringify(coverage)+'\n'));
 for(const [file,bytes] of extra)files.set(file,bytes);
 return files;
}

// Split only at changes of administration. Source versions and display bindings
// have independent intervals (several historical versions can share one shape).
export function islandIntervals(row,periods){
 const cuts=new Set();
 for(const p of periods)for(const date of [p.validFrom,p.validTo&&shiftDisplayDay(p.validTo,1)])
  if(date&&(!row.validFrom||date>row.validFrom)&&(!row.validTo||date<=row.validTo))cuts.add(date);
 const starts=[row.validFrom,...[...cuts].sort()];
 return starts.map((validFrom,i)=>({
  validFrom,validTo:i+1<starts.length?shiftDisplayDay(starts[i+1],-1):row.validTo,
  active:periods.filter(p=>validFrom&&validFrom>=p.validFrom&&(!p.validTo||validFrom<=p.validTo))
 }));
}

export function buildDirectIslandPublication({generation,read,periods,remove}){
 const root=generation.source('territorialSourceRoot'),ip=generation.source('territorialSourceIndex');
 const catalog=generation.catalogs.territorial,dir=path.posix.dirname(catalog);
 const coveragePath=dir+'/coverage-report.json',policyPath=generation.source('displayPolicy');
 const coverage=JSON.parse(read(coveragePath)),display=validateBuiltinDisplayPolicy(JSON.parse(read(policyPath)));
 const source=JSON.parse(read(ip)),before=JSON.parse(read(catalog)),index=structuredClone(before);
 const files=new Map(),countries=[],donors=new Map(),retired=new Set(),sourceIds=new Set();
 const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
 const readGeometry=file=>read(root+'/'+file);
 const load=code=>{
  const id='state:'+code,entry=source.entities.find(e=>e.entityId===id);
  const projectId=before.sourceIdentities.find(e=>isDeepStrictEqual(e.sourceEntityIds,[id]))?.projectEntityId;
  const descriptor=before.entities.find(e=>e.entityId===projectId);
  if(!descriptor||!entry||before.inputHashes.sourceRevisions[id]!==entry.sha256)throw Error('Unpaired island input '+code);
  const rawPath=root+'/countries/'+entityFileName(id),chunkPath=path.posix.dirname(ip)+'/'+entry.file;
  const bytes=read(chunkPath);assertIndexedTerritorialChunk(entry,bytes);
  const decode=item=>item.storageLayout?decodeTerritorialSource(item,readGeometry):item;
  const raw=decode(JSON.parse(read(rawPath))),chunk=decode(JSON.parse(gunzipSync(bytes)));
  const country=readBuiltinCountry(descriptor,before,file=>read(dir+'/'+file));
  if(raw.entityId!==id||chunk.entityId!==id||raw.geometryVersions.length!==1||chunk.geometryVersions.length!==1||
     country.entityId!==projectId)throw Error('Unexpected island source versions '+code);
  return {id,entry,rawPath,chunkPath,raw,chunk,country};
 };
 const scope=['CLP',...MINOR_OUTLYING_ISLAND_FEATURE_IDS];
 if(periods.some(p=>!scope.includes(p.island)||!['FRA','USA','GBR'].includes(p.owner)||
    !p.validFrom||[p.validFrom,p.validTo].some(d=>d!==null&&shiftDisplayDay(d,0)!==d)||
    p.validTo&&p.validTo<p.validFrom||new Set(p.evidence).size<2||!p.basis))throw Error('Invalid direct island periods');
 for(const code of scope){
  const rows=periods.filter(p=>p.island===code).sort((a,b)=>a.validFrom.localeCompare(b.validFrom));
  const owner=code==='CLP'?'FRA':'USA';
  if(rows.at(-1)?.owner!==owner||rows.at(-1).validTo!==null||
    rows.some((p,i)=>i&&(!rows[i-1].validTo||rows[i-1].validTo>=p.validFrom))||
    !display.subunits.some(s=>s.sourceCountryId===code&&s.parentId===owner))throw Error('Island ownership mismatch '+code);
  const {id,entry,rawPath,chunkPath,raw,chunk,country}=load(code);
  if(country.entityId!==builtinSubunitId(code)||country.geometries.length!==1||
    !country.timelineRecords.parentRelations.every(r=>r.parentId===owner))throw Error('Unexpected island '+code);
  donors.set(code,{raw:raw.geometryVersions[0].geometry,chunk:chunk.geometryVersions[0].geometry,
    display:country.geometries[0].geojson});
  retired.add(country.entityId);sourceIds.add(id);
  const lineage=source.lineages.find(l=>l.lineageId===entry.lineageId);
  if(!isDeepStrictEqual(lineage?.entityRefs,[id])||lineage.relations.length)throw Error('Shared island lineage '+id);
  for(const file of [rawPath,chunkPath,root+'/lineages/'+entry.lineageId+'.json'])remove(file);
  delete index.inputHashes.sourceRevisions[id];
 }
 const view=indexedTerritorialWorldView(source),viewPath=root+'/views/world.json';
 if(!isDeepStrictEqual(view,JSON.parse(read(viewPath))))throw Error('World view baseline mismatch');
 view.selections=view.selections.filter(s=>!sourceIds.has(s.entityId));
 source.lineages=source.lineages.filter(l=>!l.entityRefs.some(id=>sourceIds.has(id)));
 source.entities=source.entities.filter(e=>!sourceIds.has(e.entityId));
 display.subunits=display.subunits.filter(s=>!scope.includes(s.sourceCountryId));
 index.entities=index.entities.filter(e=>!retired.has(e.entityId));
 index.sourceIdentities=index.sourceIdentities.filter(e=>!retired.has(e.projectEntityId));
 coverage.entities=coverage.entities.filter(e=>!retired.has(e.entityId));
 for(const owner of new Set(periods.map(p=>p.owner))){
  const windows=periods.filter(p=>p.owner===owner);
  const {id,entry,rawPath,chunkPath,raw,chunk,country}=load(owner);
  if(country.entityId!==owner||entry.storageLayout)throw Error('Unexpected receiving owner '+id);
  const compose=(geometry,active,layer)=>active.length?
    retainAbsorbedTerritory(geometry,active.map(p=>donors.get(p.island)[layer])):geometry;
  const version=(base,span)=>({...base,validFrom:span.validFrom,validTo:span.validTo,
   versionId:span.validTo?base.versionId+':through:'+span.validTo:base.versionId,
   ...(span.active.length?{historicalProvenance:{...base.historicalProvenance,administrativeInclusions:span.active}}:{})});
  for(const [item,layer] of [[raw,'raw'],[chunk,'chunk']]){
   const [base]=item.geometryVersions;
   if(base.validFrom||base.validTo)throw Error('Expected complete host baseline '+id);
   item.geometryVersions=islandIntervals(base,windows).map(span=>({
    ...version(base,span),geometry:compose(base.geometry,span.active,layer)
   }));
   normalizeTerritorialLibraryEntity(item);
  }
  const encoded=encodeTerritorialSource(raw);
  files.set(rawPath,json(encoded.descriptor));
  for(const [file,bytes] of encoded.geometries)files.set(root+'/'+file,bytes);
  const decoded=json(chunk),{stored}=selectTerritorialChunkBytes(decoded);
  Object.assign(entry,territorialIndexEntry(chunk,{sha256:sha(stored),compressedBytes:stored.length,decodedBytes:decoded.length}));
  files.set(chunkPath,stored);index.inputHashes.sourceRevisions[id]=entry.sha256;
  const timeline=country.identity.properties.metadata.historicalTimeline;
  const versions=new Map(timeline.geometryVersions.map(v=>[v.versionId,v])),nextVersions=new Map();
  const shapes=new Map(country.geometries.map(g=>[g.id,g])),assets=new Map(),bindings=[];
  country.sourceBindings=country.sourceBindings.flatMap(row=>islandIntervals(row,windows).map(span=>{
   const base=versions.get(row.sourceVersionId),shape=shapes.get(row.geometryRef.id);
   if(!base||!shape)throw Error('Unbound historical source '+id);
   const v=version(base,span);nextVersions.set(v.versionId,v);
   const geojson=compose(shape.geojson,span.active,'display');
   const geometryRef=geojson===shape.geojson?row.geometryRef:{id:'historical-world:'+sha(JSON.stringify(geojson)),version:1};
   assets.set(geometryRef.id,{...geometryRef,geojson});
   const {validFrom,validTo}=span,prior=bindings.at(-1);
   if(prior&&prior.geometryRef.id===geometryRef.id&&prior.validTo&&shiftDisplayDay(prior.validTo,1)===validFrom)
    prior.validTo=validTo;
   else bindings.push({id:'historical-world:geometryBindings:'+owner+':'+bindings.length,objectRef:row.objectRef,validFrom,validTo,geometryRef});
   return {...row,validFrom,validTo,geometryRef,sourceVersionId:v.versionId};
  }));
  timeline.geometryVersions=[...nextVersions.values()];
  country.timelineRecords.geometryBindings=bindings;
  country.geometries=[...assets.values()];countries.push(country);
 }
 indexedTerritorialWorldView(source);
 recordBuiltinWorldInputs(index,index.inputHashes.sourceRevisions,view,JSON.parse(read(generation.source('historicalPolicy'))));
 const output=encodeBuiltinCountries(index,countries,new Map());
 factorBuiltinBoundaryArcs({index,previousIndex:before,files:output,
  entityIds:countries.map(c=>c.entityId),read:file=>read(dir+'/'+file)});
 finalizeBuiltinWorldFiles(index,output,{previousIndex:before});
 // Polynesia's historical provenance cites the archived CLP source.
 // Check live bindings separately from that immutable evidence.
 assertNoRetiredReferences([source,index,coverage,display],retired);
 assertNoRetiredReferences([source.views,source.snapshots,source.lineages,source.entities.map(e=>[e.entityId,e.parentEntityId]),
  index.sourceIdentities,index.inputHashes.sourceRevisions,index.readIndex.records],sourceIds);
 for(const [file,bytes] of output)files.set(dir+'/'+file,bytes);
 files.set(ip,json(source));files.set(viewPath,json(view));files.set(policyPath,json(display));
 files.set(coveragePath,Buffer.from(JSON.stringify(coverage)+'\n'));
 return files;
}

function buildBuiltinWorldSourcePublication({generation,read,updates,edit,timelineTables=[],reviewedAffiliationInputs,addedGeometry=null}) {
 if(!(updates instanceof Map)||!updates.size)throw Error('Explicit territorial source scope required');
 const rawRoot=generation.source('territorialSourceRoot');
 const sourceIndexPath=generation.source('territorialSourceIndex');
 const sourceRoot=path.posix.dirname(sourceIndexPath);
 const builtinIndexPath=generation.catalogs.territorial;
 const builtinRoot=path.posix.dirname(builtinIndexPath);
 const source=JSON.parse(read(sourceIndexPath));
 const before=JSON.parse(read(builtinIndexPath)),index=structuredClone(before);
 const files=new Map(),builtinFiles=new Map(),countries=[];
 const children=new Set(before.readIndex.records.parentRelations.filter(row=>row.parentId).map(row=>row.objectRef.id));
 const revisions=index.inputHashes.sourceRevisions;
 for(const [id,value] of updates){
  const matches=before.sourceIdentities.filter(row=>row.sourceEntityIds.includes(id));
  const match=matches[0],projectId=match?.projectEntityId;
  if(matches.length!==1||match.sourceEntityIds.length!==1)
   throw Error('Expected one known territorial source: '+id);
  const rawPath=rawRoot+'/countries/'+entityFileName(id);
  const entry=source.entities.find(row=>row.entityId===id);
  const builtin=before.entities.find(row=>row.entityId===projectId);
  if(!builtin)throw Error('Unpaired territorial source: '+id);
  const country=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(builtin,file=>read(builtinRoot+'/'+file))));
  if(country.entityId!==projectId)throw Error('Territorial descriptor identity mismatch: '+id);
  // Some historical administrations are authored directly in the project.
  // Require a reviewed descriptor and an exact match to its documented status.
  if(!entry){
   const metadata=country.identity.properties.metadata,reviewed=reviewedAffiliationInputs?.get(id);
   if(!reviewed||reviewed.descriptor!==builtin.sha256||Object.hasOwn(revisions,id)||projectId!==id||
      !metadata?.historicalStatus||value.affiliationType!==metadata.historicalStatus||
      !before.readIndex.records.parentRelations.some(row=>row.objectRef.id===id&&row.parentId===metadata.administeringEntityId))
    throw Error('Unpaired territorial source: '+id);
   if(edit({id,value,country,isChild:children.has(projectId)}))countries.push(country);
   continue;
  }
  const sourcePath=sourceRoot+'/'+entry.file;
  const sourceBytes=read(sourcePath);
  assertIndexedTerritorialChunk(entry,sourceBytes);
  const raw=JSON.parse(read(rawPath)),chunk=JSON.parse(gunzipSync(sourceBytes));
  if(raw.entityId!==id||chunk.entityId!==id)
   throw Error('Territorial source file identity mismatch: '+id);
  // A display-only border edition can have its own recorded input. Rebind only
  // an explicitly reviewed pair for an affiliation-only publication.
  if(revisions[id]!==entry.sha256){
   const reviewed=reviewedAffiliationInputs?.get(id);
   if(!reviewed||reviewed.previous!==revisions[id]||reviewed.source!==entry.sha256||
      reviewed.descriptor!==builtin.sha256||!isDeepStrictEqual(raw,chunk)||
      !isDeepStrictEqual(chunk.metadata,entry.metadata)||
      !isDeepStrictEqual(country.identity.properties.metadata?.historicalTimeline?.sourceEntityIds,[id]))
    throw Error('Unpaired territorial source: '+id);
  }
  const format=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  if(!edit({id,value,raw,chunk,entry,country,isChild:children.has(projectId),
   catalogEntry:index.entities.find(row=>row.entityId===projectId),previousIndex:before}))continue;
  const decoded=format(chunk);
  const {stored}=selectTerritorialChunkBytes(decoded,sourceBytes);
  Object.assign(entry,{sha256:sha(stored),compressedBytes:stored.length,decodedBytes:decoded.length});
  revisions[id]=entry.sha256;
  files.set(rawPath,format(raw));
  files.set(sourcePath,stored);
  countries.push(country);
 }
 if(!countries.length)return files;
 index.inputHashes.entities=sha(JSON.stringify(revisions));
 encodeBuiltinCountries(index,countries,builtinFiles);
 finalizeBuiltinWorldFiles(index,builtinFiles,{previousIndex:before});
 const changedIds=new Set(countries.map(country=>country.entityId));
 const sharedRows=(records,table)=>timelineTables.includes(table)?records[table].filter(row=>!changedIds.has(row.objectRef.id)):records[table];
 const originalAssets=addedGeometry?index.geometryAssets.filter(asset=>asset.id!==addedGeometry.id):index.geometryAssets;
 if(!isDeepStrictEqual(originalAssets,before.geometryAssets)||
   Object.keys(before.readIndex.records).some(table=>!isDeepStrictEqual(sharedRows(index.readIndex.records,table),sharedRows(before.readIndex.records,table))))
   throw Error('Territorial source publication changed geometry or timeline records');
 files.set(sourceIndexPath,Buffer.from(JSON.stringify(source,null,2)+'\n'));
 for(const [path,bytes] of builtinFiles)files.set(builtinRoot+'/'+path,bytes);
 return files;
}

/** Extend an approved historical relationship only within the same admitted child and parent geometries. */
export function extendBuiltinParentWindows({generation,read,windows}) {
 if(!(windows instanceof Map)||!windows.size)throw Error('Explicit parent extension scope required');
 const policyPath=generation.source('historicalPolicy'),indexPath=generation.catalogs.territorial;
 const root=path.posix.dirname(indexPath),policy=JSON.parse(read(policyPath));
 const before=JSON.parse(read(indexPath)),index=structuredClone(before);
 if(sha(JSON.stringify(policy))!==before.inputHashes.policy)throw Error('Unpaired historical parent policy');
 const records=before.readIndex.records,validationIds=new Set(),countries=[];
 const projectId=id=>{
  const matches=before.sourceIdentities.filter(row=>row.sourceEntityIds.includes(id));
  if(matches.length!==1)throw Error('Unpaired historical parent identity: '+id);
  return matches[0].projectEntityId;
 };
 const step=(day,delta)=>new Date(Date.parse(day+'T00:00:00Z')+delta*86_400_000).toISOString().slice(0,10);
 for(const [sourceId,scope] of windows){
  const {validFrom,validTo}=scope;
  const rules=policy.parentRelations.filter(row=>row.entityId===sourceId);
  if(rules.length!==1)throw Error('Expected one approved parent policy: '+sourceId);
  const rule=rules[0],childId=projectId(sourceId),parentId=projectId(rule.parentEntityId);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(validTo)||
    validFrom>rule.validFrom||validTo<rule.validTo)
   throw Error('Expected a bounded extension of the approved parent interval: '+sourceId);
  for(const id of [childId,parentId]){
   const bindings=records.geometryBindings.filter(row=>row.objectRef.id===id&&temporalIntervalsOverlap(row,scope));
   if(bindings.length!==1||bindings[0].validFrom>validFrom||(bindings[0].validTo&&bindings[0].validTo<validTo))
    throw Error('Parent extension crosses a geometry change: '+id);
   validationIds.add(id);
  }
  const entry=before.entities.find(row=>row.entityId===childId);
  const country=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>read(root+'/'+file))));
  const rows=country.timelineRecords.parentRelations;
  const anchor=rows.find(row=>row.validFrom===rule.validFrom&&row.validTo===rule.validTo&&row.parentId===parentId);
  if(!anchor||rows.some(row=>row!==anchor&&row.parentId&&temporalIntervalsOverlap(row,scope)))
   throw Error('Parent extension conflicts with existing history: '+childId);
  country.timelineRecords.parentRelations=rows.filter(row=>row!==anchor).flatMap(row=>{
   if(!temporalIntervalsOverlap(row,scope))return [row];
   const retained=[];
   if(!row.validFrom||row.validFrom<validFrom)retained.push({...row,validTo:step(validFrom,-1)});
   if(!row.validTo||row.validTo>validTo)retained.push({...row,validFrom:step(validTo,1)});
   return retained;
  }).concat({...anchor,validFrom,validTo}).sort((a,b)=>(a.validFrom??'').localeCompare(b.validFrom??'','en'));
  Object.assign(rule,{validFrom,validTo});
  rule.basis.scope='Extension within the existing, unchanged Viewer geometry bindings of the child and parent. Geometry and source validity remain unchanged.';
  countries.push(country);
 }
 index.inputHashes.policy=sha(JSON.stringify(policy));
 const files=finalizeBuiltinWorldFiles(index,encodeBuiltinCountries(index,countries,new Map()),{previousIndex:before});
 const next=index.readIndex.records;
 for(const table of ['lifetimes','geometryBindings','propertyBindings'])
  if(!isDeepStrictEqual(next[table],records[table]))throw Error('Parent extension changed an unrelated timeline table: '+table);
 if(!isDeepStrictEqual(index.geometryAssets,before.geometryAssets))throw Error('Parent extension changed geometry assets');
 const scoped=Object.fromEntries(Object.entries(next).map(([name,rows])=>[name,Array.isArray(rows)?
  rows.filter(row=>validationIds.has(row.objectRef.id)):rows]));
 const geometryTypes=new Map(index.geometryAssets.map(({id,version,type})=>[JSON.stringify([id,version]),type]));
 normalizeTimelineRecords(scoped,{
  entities:index.readIndex.identities.filter(row=>validationIds.has(row.id))
   .map(row=>({objectRef:{domain:'territorial',id:row.id},entityKind:row.properties.entityKind})),
  geometryType:ref=>geometryTypes.get(JSON.stringify([ref.id,ref.version])) ?? '',
 });
 return new Map([[policyPath,Buffer.from(JSON.stringify(policy,null,2)+'\n')],
  ...[...files].map(([file,bytes])=>[root+'/'+file,bytes])]);
}

/** Remove an explicitly disproven current identity without altering any surviving
 * country. Source updates already staged elsewhere remain uncompiled revisions. */
export function buildBuiltinWorldRetirementPublication({retirement,sourceIndex,previousSourceIndex,view,policy,
 previousIndex,previousCoverage,displayPolicy=loadBuiltinDisplayPolicy(),readRecovery}){
 const plan=assertTerritorialRetirement({manifest:retirement,previousIndex:previousSourceIndex,index:sourceIndex,displayPolicy,readRecovery});
 if(JSON.stringify(view)!==JSON.stringify(plan.index.views[0]))throw Error('Territorial retirement: unpaired world view');
 if(plan.mixed||plan.existingColombia){
  const {index,coverage,files}=plan.mixed?mixedRetirementPublicationPlan(plan,{readRecovery}):existingColombiaRetirementPublicationPlan(plan,{readRecovery});
  const revisions={...previousIndex.inputHashes.sourceRevisions};
  for(const id of plan.sourceIds)delete revisions[id];
  for(const [id,row] of plan.metadataUpdates)revisions[id]=row.nextEntry.sha256;
  if(plan.existingColombia)revisions['state:COL']=plan.colombianChunk.nextEntry.sha256;
  recordBuiltinWorldInputs(index,revisions,view,policy);
  files.set('coverage-report.json',Buffer.from(JSON.stringify(coverage)+'\n'));
  finalizeBuiltinWorldFiles(index,files,{previousIndex});
  assertBuiltinRetirement({plan,previousSourceIndex,sourceIndex,previousIndex,index,previousCoverage,coverage,policy,readRecovery,
   readDescriptor:entry=>JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>files.get(file))))});
  return rememberRetirementPublication(files,{retirement,sourceIndex,previousSourceIndex,view,policy,displayPolicy});
 }
 const retired=plan.independentId?plan.featureIds:new Set([...plan.featureIds].map(builtinSubunitId));
 const index=structuredClone(previousIndex),coverage=structuredClone(previousCoverage);
 index.entities=index.entities.filter(row=>!retired.has(row.entityId));
 const retainedGeometry=new Set(index.entities.flatMap(row=>row.geometryRefs.map(ref=>JSON.stringify([ref.id,ref.version]))));
 index.geometryAssets=index.geometryAssets.filter(asset=>retainedGeometry.has(JSON.stringify([asset.id,asset.version])));
 index.sourceIdentities=index.sourceIdentities.filter(row=>!retired.has(row.projectEntityId));
 coverage.entities=coverage.entities.filter(row=>!retired.has(row.entityId));
 const revisions={...previousIndex.inputHashes.sourceRevisions};for(const id of plan.sourceIds)delete revisions[id];
 recordBuiltinWorldInputs(index,revisions,view,policy);
 const files=new Map([['coverage-report.json',Buffer.from(JSON.stringify(coverage)+'\n')]]);
 finalizeBuiltinWorldFiles(index,files,{previousIndex});
 assertBuiltinRetirement({plan,previousSourceIndex,sourceIndex,previousIndex,index,previousCoverage,coverage,policy});
 return rememberRetirementPublication(files,{retirement,sourceIndex,previousSourceIndex,view,policy,displayPolicy});
}

const outlyingIslandNames={
 XBK:['베이커섬','Baker Island'],XHO:['하울랜드섬','Howland Island'],XJA:['존스턴환초','Johnston Atoll'],
 XJV:['자비스섬','Jarvis Island'],XKR:['킹먼암초','Kingman Reef'],XMW:['미드웨이제도','Midway Islands'],
 XNV:['나배사섬','Navassa Island'],XPL:['팔미라환초','Palmyra Atoll'],XWK:['웨이크섬','Wake Island'],
};

export function buildMinorOutlyingIslandPublication({plan,previousSourceIndex,policy,readBaseline,readRecovery}){
 const fail=message=>{throw Error('Outlying islands: '+message);};
 if(!plan.splitOutlyingIslands)fail('explicit aggregate replacement required');
 const {manifest}=plan,receipt=manifest.replacementSource,sourceBytes=readRetirementReceipt(receipt,readRecovery);
 if(receipt.path!=='assets/data/territorial-entities/source/retirements/sha256-'+receipt.sha256+'.json')fail('content-addressed original features required');
 const source=JSON.parse(sourceBytes),codes=MINOR_OUTLYING_ISLAND_FEATURE_IDS;
 if(source.schemaVersion!==1||source.sourceLayer!=='DoS_WP_11_4_G99_5'||source.sourceCrs!=='EPSG:4326'
  ||source.sourcePackageSha256!=='55fab422ef09e35eb48d68141b9ece0ace86d4276dfe332a04dfd401c0bfc80c'
  ||!isDeepStrictEqual(source.features?.map(r=>r.feature.genc),codes)
  ||new Set(source.features.map(r=>r.id)).size!==codes.length)fail('exact nine original features required');
 const sourceRoot='assets/data/territorial-entities/source/',generated='assets/data/territorial-entities/generated/v2/';
 const usa=decodeTerritorialSource(JSON.parse(readBaseline(sourceRoot+'countries/state-USA.json')),file=>readBaseline(sourceRoot+file));
 const usaSelection=plan.index.views[0].selections.find(row=>row.entityId==='state:USA');
 const sourceId='dos-world-polygons-11.4-g99_5',displayFrom='2025-02-24';
 const json=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
 const entities=[],selections=[],sourceFiles=new Map([[receipt.path,sourceBytes]]);
 const nextSourceIndex=structuredClone(plan.index);
 for(const {id,feature,geometry:raw} of source.features){
  const code=feature.genc,[ko,en]=outlyingIslandNames[code],entityId='state:'+code,lineageId=code.toLowerCase();
  if(feature.name!==en||feature.parents!=='c67465de-2c9f-4ea8-8e98-3c99e1942b44'||!Number.isSafeInteger(feature.fid)
   ||!/^[-0-9a-f]{36}$/.test(id)||!/^[a-f0-9]{64}$/.test(feature.wkbSha256)
   ||nextSourceIndex.entities.some(e=>e.entityId===entityId))fail('unverified or duplicate original feature: '+code);
  const geometry=worldPolygonsViewerGeometry(raw);
  if(!isDeepStrictEqual(raw,geometry))fail('original coordinates changed: '+code);
  const versionId=entityId+':'+sourceId;
  const entity=normalizeTerritorialLibraryEntity({schemaVersion:2,entityId,entityKind:'general',lineageId,
   names:{ko,en},alternateNames:[],lifetime:{validFrom:null,validTo:null},parentEntityId:'state:USA',
   geometryVersions:[{versionId,validFrom:displayFrom,validTo:null,geometry,certainty:'high',sourceId}],
   instantiation:{mode:'independent',countryUpdates:{}},
   metadata:{sourceFeatureId:code,representativeGeometryVersionId:versionId,defaultFlagDataUrl:usa.metadata.defaultFlagDataUrl},
   sourceInfo:{sourceId,title:'U.S. Department of State World Polygons 11.4 (99.5% generalized)',license:'U.S. Government work',
    featureId:code,featureProperties:{name:ko},originalFeature:{id,...feature},sourceReview:receipt}});
  if(!isDeepStrictEqual(entity.geometryVersions[0].geometry,geometry))fail('source normalization changed coordinates: '+code);
  const lineage={schemaVersion:2,lineageId,names:{ko,en},entityRefs:[entityId],relations:[]};
  const {descriptor,geometries}=encodeTerritorialSource(entity),decoded=json(descriptor);
  const {stored}=selectTerritorialChunkBytes(decoded);
  const entry=territorialIndexEntry(entity,{sha256:sha(stored),compressedBytes:stored.length,decodedBytes:decoded.length,storageLayout:territorialSourceLayout});
  nextSourceIndex.entities.push(entry);
  nextSourceIndex.lineages.push(lineage);
  sourceFiles.set(sourceRoot+'countries/state-'+code+'.json',decoded);
  sourceFiles.set(sourceRoot+'lineages/'+lineageId+'.json',json(lineage));
  sourceFiles.set(generated+entry.file,stored);
  for(const [file,bytes] of geometries)sourceFiles.set(sourceRoot+file,bytes);
  selections.push({entityId,geometryVersionId:versionId});
  entities.push(entity);
 }
 const previousView=plan.index.views[0],view={...previousView,selections:[...previousView.selections,...selections]};
 nextSourceIndex.views=[view];
 const localView={...view,selections:[usaSelection,...selections]};
 const localSourceIds=new Set(localView.selections.map(row=>row.entityId));
 const localEntries=nextSourceIndex.entities.filter(row=>localSourceIds.has(row.entityId));
 normalizeTerritorialLibraryIndex({schemaVersion:2,entities:localEntries,snapshots:[],views:[localView],
  lineages:nextSourceIndex.lineages.filter(row=>localEntries.some(entry=>entry.lineageId===row.lineageId))
   .map(row=>({...row,entityRefs:row.entityRefs.filter(id=>localSourceIds.has(id)),relations:[]}))});
 const subunits=codes.map(sourceCountryId=>({sourceCountryId,parentId:'USA'}));
 const displayPolicy=validateBuiltinDisplayPolicy({...plan.displayPolicy,subunits:[...plan.displayPolicy.subunits,...subunits]});
 const compiled=compileBuiltinWorldCatalog({entities:[usa,...entities],view:localView,
  policy:{...policy,replacements:[],parentRelations:[]},displayPolicy:{...displayPolicy,subunits,territoryMerges:[],
    controlColors:(displayPolicy.controlColors??[]).map(rule=>({...rule,
      periods:rule.periods.filter(period=>localSourceIds.has(period.entityId))})).filter(rule=>rule.periods.length)}});
 const expectedIds=codes.map(builtinSubunitId),countries=compiled.countries.filter(c=>expectedIds.includes(c.entityId));
 const replacements=buildCurrentWorld({entities,view:{...view,selections}}).features;
 for(const feature of replacements){
  const country=countries.find(c=>c.entityId===builtinSubunitId(feature.id));
  if(country?.geometries.length!==1||!isDeepStrictEqual(country.geometries[0].geojson,feature.geometry)
   ||country.timelineRecords.parentRelations.length!==1||country.timelineRecords.parentRelations[0].parentId!=='USA')
   fail('compiled geometry or parent differs: '+feature.id);
 }
 const files=buildBuiltinWorldRetirementPublication({retirement:manifest,sourceIndex:plan.index,previousSourceIndex,
  view:previousView,policy,previousIndex:plan.previousBuiltinIndex,previousCoverage:plan.previousCoverage,
  displayPolicy:plan.displayPolicy,readRecovery});
 const index=JSON.parse(files.get('index.json')),coverage=JSON.parse(files.get('coverage-report.json'));
 index.entities.push(...compiled.index.entities.filter(e=>expectedIds.includes(e.entityId)));
 index.sourceIdentities.push(...compiled.index.sourceIdentities.filter(e=>expectedIds.includes(e.projectEntityId)));
 coverage.entities.push(...compiled.coverageReport.entities.filter(e=>expectedIds.includes(e.entityId)));
 const revisions={...index.inputHashes.sourceRevisions};
 for(const selection of selections)revisions[selection.entityId]=nextSourceIndex.entities.find(e=>e.entityId===selection.entityId).sha256;
 recordBuiltinWorldInputs(index,revisions,view,policy);
 encodeBuiltinCountries(index,countries,files);
 finalizeBuiltinWorldFiles(index,files,{previousIndex:plan.previousBuiltinIndex});
 files.set('coverage-report.json',json(coverage));
 const retired=new Set(['state:UMI','UMI','umi',builtinSubunitId('UMI')]);
 assertNoRetiredReferences(nextSourceIndex,retired);
 assertNoRetiredReferences(index,retired);
 return {files,sourceFiles,replacements,sourceIndex:nextSourceIndex,displayPolicy,view};
}

export function writeBuiltinWorldPublication(files,directory=output,{check=false,readPreviousCountry,retirementInputs=null,
 currentWorldTarget=path.join(territorialDataRoot,'generated/current-world.geojson'),
 displayPolicyTarget=fileURLToPath(new URL('../../assets/data/builtin-world/display-policy-v1.json',import.meta.url))}={}){
 if(['existing-colombian-territories','split-us-minor-outlying-islands',...Object.keys(INDEPENDENT_WORLD_RETIREMENT_IDS)].includes(retirementInputs?.retirement.kind))throw Error('Use --store-local-retirement for the paired archive transition');
 // The index becomes visible only after the emitted payloads and diagnostics.
 // Deltas overlay an existing verified publication; old pinned assets are retained.
 const entries=[...files].filter(([file])=>file!=='index.json');
 if(files.has('index.json'))entries.push(['index.json',files.get('index.json')]);
 let verifiedMixedIds=new Set();
 const changed=[];
 for(const [file,bytes] of entries){
  const target=path.join(directory,file);
  if(fs.existsSync(target)&&fs.readFileSync(target).equals(bytes))continue;
  changed.push({target,bytes});
 }
 if(!files.has('index.json')&&[...files.keys()].some(file=>file.startsWith('countries/')||file.startsWith('country-parts/')))throw Error('Historical country publication requires its paired index');
 if(files.has('index.json')){
  const next=JSON.parse(files.get('index.json')),priorPath=path.join(directory,'index.json'),prior=fs.existsSync(priorPath)?JSON.parse(fs.readFileSync(priorPath)):{entities:[]},old=new Map(prior.entities.map(e=>[e.entityId,e]));
  if(prior.entities.some(entry=>!next.entities.some(row=>row.entityId===entry.entityId))&&!retirementInputs)throw Error('Territorial retirement requires an explicit paired publication manifest');
  if(retirementInputs){
   const {retirement,sourceIndex,previousSourceIndex,view,policy,displayPolicy=loadBuiltinDisplayPolicy(),readRecovery}=retirementInputs;
   const proof=retirementPublications.get(files);
   if(!proof||proof.input!==retirementInputDigest({...retirementInputs,displayPolicy})||proof.files.size!==files.size
    ||[...files].some(([file,bytes])=>proof.files.get(file)!==sha(bytes)))throw Error('Territorial retirement requires unchanged canonical producer output');
   const plan=assertTerritorialRetirement({manifest:retirement,previousIndex:previousSourceIndex,index:sourceIndex,displayPolicy,readRecovery});
   if(!isDeepStrictEqual(prior,plan.previousBuiltinIndex)&&!isDeepStrictEqual(prior,next))throw Error('Territorial retirement: active compiled baseline changed');
   const activeCoverage=JSON.parse(fs.readFileSync(path.join(directory,'coverage-report.json')));
   if(!isDeepStrictEqual(activeCoverage,isDeepStrictEqual(prior,plan.previousBuiltinIndex)?plan.previousCoverage:JSON.parse(files.get('coverage-report.json'))))throw Error('Territorial retirement: active coverage baseline changed');
   if(isDeepStrictEqual(prior,plan.previousBuiltinIndex)&&(!fs.existsSync(currentWorldTarget)||!fs.readFileSync(currentWorldTarget).equals(readRetirementReceipt(retirement.previousCurrentWorld,readRecovery))))throw Error('Territorial retirement: active current-world baseline changed');
   const policyBytes=Buffer.from(JSON.stringify(displayPolicy,null,2)+'\n');
   const activePolicy=fs.readFileSync(displayPolicyTarget);
   if(!activePolicy.equals(isDeepStrictEqual(prior,plan.previousBuiltinIndex)?readRetirementReceipt(retirement.displayPolicy,readRecovery):policyBytes))throw Error('Territorial retirement: active display-policy baseline changed');
   assertBuiltinRetirement({plan,previousSourceIndex,sourceIndex,previousIndex:plan.previousBuiltinIndex,index:next,
    previousCoverage:plan.previousCoverage,coverage:JSON.parse(files.get('coverage-report.json')),policy,
    readRecovery,readDescriptor:entry=>JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,file=>files.get(file)||fs.readFileSync(path.join(directory,file)))))});
   if(plan.mixed)verifiedMixedIds=new Set(plan.verifiedRuntimeCountries.keys());
   const sources=new Map(sourceIndex.entities.map(row=>[row.entityId,row]));
   if(!plan.mixed)for(const row of view.selections)if(next.inputHashes.sourceRevisions[row.entityId]!==sources.get(row.entityId)?.sha256)throw Error('Territorial retirement: current-world input remains uncompiled: '+row.entityId);
   const read=retirementInputs.readSource|| (id=>readTerritorialSource(id,territorialSourceRoot,{sourceIndex}));
   const world=plan.mixed?verifiedMixedCurrentWorld(plan,{readRecovery}):buildCurrentWorld({entities:view.selections.map(row=>read(row.entityId)),view});
   const bytes=Buffer.from(JSON.stringify(world)+'\n');
   for(const candidate of [{target:currentWorldTarget,bytes},{target:displayPolicyTarget,bytes:policyBytes}])if(!fs.existsSync(candidate.target)||!fs.readFileSync(candidate.target).equals(candidate.bytes)){
    const at=changed.findIndex(row=>row.target===path.join(directory,'index.json'));
    changed.splice(at<0?changed.length:at,0,candidate);
   }
  }
  for(const entry of next.entities){const before=old.get(entry.entityId);if(before?.sha256===entry.sha256||verifiedMixedIds.has(entry.entityId))continue;const read=entry=>readBuiltinCountry(entry,next,file=>files.get(file)||fs.readFileSync(path.join(directory,file))),readOld=entry=>readPreviousCountry?readPreviousCountry(entry,prior,file=>fs.readFileSync(path.join(directory,file))):readBuiltinCountry(entry,prior,file=>fs.readFileSync(path.join(directory,file)));assertHistoricalCompiledChanges(read(entry),before?readOld(before):null);}
 }
 if(check){if(changed.length)throw new Error(`Stale builtin world data: ${changed[0].target}`);return;}
 if(!changed.length)return;
 return withLibraryOutputs({paths:changed.map(({target})=>target)},()=>{
  // The old index remains the activation marker until the complete candidate is
  // ready. A failed write restores every changed target, including the projection.
  const backups=new Map(changed.map(({target})=>[target,fs.existsSync(target)?fs.readFileSync(target):null])),written=[];
  try{
   for(const {target,bytes} of changed){fs.mkdirSync(path.dirname(target),{recursive:true});written.push(target);fs.writeFileSync(target,bytes);}
  }catch(error){
   const failures=[];
   for(const target of written.reverse())try{const bytes=backups.get(target);if(bytes===null){if(fs.existsSync(target))fs.unlinkSync(target);}else fs.writeFileSync(target,bytes);}catch(cause){failures.push(new Error('Publication recovery failed: '+target,{cause}));}
   if(failures.length)throw new AggregateError([error,...failures],'Builtin publication failed; recovery is incomplete',{cause:error});
   throw error;
  }
 });
}
async function main(){
 const projectId=process.argv.find(arg=>arg.startsWith('--project='))?.slice(10)||'default-world';
 const root=fileURLToPath(new URL('../../',import.meta.url));
 const arg=name=>process.argv.find(value=>value.startsWith(name+'='))?.slice(name.length+1);
 const selected=arg('--entities'),retirementFile=arg('--retirement-manifest');
 const namesOnly=process.argv.includes('--names-only'),check=process.argv.includes('--check');
 const flags=new Set(['--names-only','--check']);
 const options=new Set(['--project','--entities','--retirement-manifest']);
 for(const value of process.argv.slice(2)){
  if(!flags.has(value)&&!(value.includes('=')&&options.has(value.split('=',1)[0])))throw Error('Unknown builtin world option '+value);
 }
 if(projectId!=='default-world'&&retirementFile)throw Error('Territorial retirement requires a project-paired archive and source retirement manifest');
 if(namesOnly&&!selected)throw Error('--names-only requires --entities');
 if(retirementFile&&(namesOnly||selected))throw Error('Use the dedicated retirement manifest without partial geometry or naming options');
 if(selected&&!namesOnly)throw Error('--entities requires --names-only');
 const generation=readProjectGenerationContext({root,projectId});
 const sourceRoot=path.resolve(root,generation.source('territorialSourceRoot'));
 const sourceIndexPath=generation.source('territorialSourceIndex');
 const sourceIndexAbsolute=path.resolve(root,sourceIndexPath);
 const output=path.dirname(path.resolve(root,generation.catalogs.territorial));
 const readInput=role=>JSON.parse(readLibraryDataFile(generation.source(role),{root}));
 const selectedPolicy=namesOnly?null:readInput('historicalPolicy');
 const selectedDisplayPolicy=namesOnly?null:readInput('displayPolicy');
 const formalNames=loadFormalNamesForProject(generation);
 const selectedRead=id=>readTerritorialSource(id,sourceRoot,{sourceIndex,
  chunkRoot:path.dirname(sourceIndexAbsolute)});
 const sourceIndex=readInput('territorialSourceIndex');
 const priorCatalogPath=path.join(output,'index.json');
 const index=(selected||retirementFile||fs.existsSync(priorCatalogPath))
   ?JSON.parse(fs.readFileSync(priorCatalogPath)):null;
 let files,retirementInputs=null;
 if(retirementFile){
  const retirement=JSON.parse(fs.readFileSync(retirementFile));
  retirementInputs={retirement,sourceIndex,previousSourceIndex:JSON.parse(fs.readFileSync(retirement.previousIndex.path)),
   view:JSON.parse(fs.readFileSync(path.join(territorialSourceRoot,'views/world.json'))),
   policy:JSON.parse(fs.readFileSync(new URL('../../assets/data/historical-world/policy.json',import.meta.url))),displayPolicy:planTerritorialRetirement(retirement,JSON.parse(readRetirementReceipt(retirement.previousIndex))).displayPolicy};
  const input={...retirementInputs,formalNames,previousIndex:JSON.parse(readRetirementReceipt(retirement.previousBuiltinIndex)),previousCoverage:JSON.parse(readRetirementReceipt(retirement.previousCoverage))};
  files=buildBuiltinWorldRetirementPublication(input);
 }else if(namesOnly){
   const ids=selected.split(',').filter(Boolean);
   const root=fileURLToPath(new URL("../../",import.meta.url)),config=libraryConfig(root),checkout=libraryCheckout(root);
   const archive=JSON.parse(execFileSync('git',['-c','maintenance.auto=false','-c','gc.auto=0','show',`${config.revision}:archive/index.json`],{cwd:checkout,maxBuffer:16*1024*1024}));
   files=buildBuiltinWorldNamePublication({entityIds:ids,sourceIndex,previousIndex:index,readSource:selectedRead,formalNames,readCountry:file=>fs.readFileSync(path.join(output,file)),
    readPreviousSource:id=>normalizeTerritorialLibraryEntity(decodeTerritorialSource(JSON.parse(decodeArchiveEntry(checkout,archive.files[`${generation.source('territorialSourceRoot')}/countries/${entityFileName(id)}`],config.revision)),file=>decodeArchiveEntry(checkout,archive.files[generation.source('territorialSourceRoot')+'/'+file],config.revision)))});
   console.log(`Name-only generation: ${ids.length} selected source; geometry and coverage reused without recomputation.`);
 }else files=buildBuiltinWorldPublication({previousIndex:index,readPreviousGeometry:file=>fs.readFileSync(path.join(output,file)),input:{sourceIndex,entities:readTerritorialSources(sourceRoot,{sourceIndex,chunkRoot:path.dirname(sourceIndexAbsolute)}),
   policy:selectedPolicy,displayPolicy:selectedDisplayPolicy,formalNames}});
 writeBuiltinWorldPublication(files,output,{check,retirementInputs});
 console.log(`Builtin world: ${JSON.parse(files.get('index.json')).entities.length} country references; ${[...files.keys()].filter(file=>file.startsWith('countries/')||file.startsWith('country-parts/')).length} bounded files emitted; ${[...files.values()].reduce((n,b)=>n+b.length,0)} output bytes; no aggregate transport`);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
