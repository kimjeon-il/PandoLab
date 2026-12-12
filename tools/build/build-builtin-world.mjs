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
import {addBuiltinWorldFormalName,applyBuiltinAffiliation,compileBuiltinWorldCatalog,readBuiltinWorldFormalNames,replaceBuiltinWorldCountryNames} from "./builtin-world-compiler.mjs";
import {builtinSubunitId} from "../../src/document/territorial-display-identity.js";
import {loadBuiltinDisplayPolicy,validateBuiltinDisplayPolicy} from "../gis/builtin-display-policy.mjs";
import {encodeBuiltinCountries,finalizeBuiltinWorldFiles,readBuiltinCountryStoredBytes,readBuiltinCountry} from "../data/builtin-country-bytes.mjs";
import {isDeepStrictEqual} from 'node:util';
import {readProjectGenerationContext} from './project-generation-context.mjs';
import {assertTerritorialRetirement,assertBuiltinRetirement,assertNoRetiredReferences,readRetirementReceipt,planTerritorialRetirement,mixedRetirementPublicationPlan,existingColombiaRetirementPublicationPlan,verifiedMixedCurrentWorld} from '../gis/territorial-retirement.mjs';
import {assertIndexedTerritorialChunk} from '../data/territorial-metadata-projection.mjs';
import {selectTerritorialChunkBytes} from '../data/territorial-chunk-compression.mjs';
import {normalizeTimelineRecords} from '../../src/document/timeline-records.js';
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

/** Publish source affiliation metadata and both derivative catalogs without touching geometry or parent records. */
export function buildBuiltinWorldAffiliationPublication({generation,read,updates}) {
 return buildBuiltinWorldSourcePublication({generation,read,updates,edit({id,value,raw,chunk,entry,country,isChild}){
  if(!isChild)throw Error('Affiliation requires one known child source: '+id);
  if(Object.keys(value).length!==1||!['affiliationType','affiliationTypeHistory'].some(key=>Object.hasOwn(value,key)))
   throw Error('Expected one affiliation field: '+id);
  const items=[raw,chunk,entry,country.identity.properties];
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

function buildBuiltinWorldSourcePublication({generation,read,updates,edit,timelineTables=[]}) {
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
  if(!entry||!builtin||revisions[id]!==entry.sha256)throw Error('Unpaired territorial source: '+id);
  const sourcePath=sourceRoot+'/'+entry.file;
  const sourceBytes=read(sourcePath);
  assertIndexedTerritorialChunk(entry,sourceBytes);
  const raw=JSON.parse(read(rawPath)),chunk=JSON.parse(gunzipSync(sourceBytes));
  const country=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(builtin,file=>read(builtinRoot+'/'+file))));
  if(raw.entityId!==id||chunk.entityId!==id||country.entityId!==projectId)
   throw Error('Territorial source file identity mismatch: '+id);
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
 if(!isDeepStrictEqual(index.geometryAssets,before.geometryAssets)||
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
  policy:{...policy,replacements:[],parentRelations:[]},displayPolicy:{...displayPolicy,subunits,territoryMerges:[]}});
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
