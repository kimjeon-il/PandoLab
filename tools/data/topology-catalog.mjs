import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {builtinIdentityRegistry} from '../../src/data/builtin-country-identity.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods,lastDay,startDay,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {parseTemporal,temporalFollowingDay} from '../../src/document/temporal.js';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles,applyReviewedDisplayCoalescences} from './builtin-country-bytes.mjs';

// Core admits immutable, byte-checked resources. Only their digest and size
// live in the catalog. The viewer projects coordinates from its signed runs.
function bindTerritories(descriptor,timeline,definition){
  const id=descriptor.entityId,records=descriptor.timelineRecords,props=descriptor.identity.properties;
  if(definition?.names){
    for(const {start,end,previous,name} of definition.names){
      const matches=records.propertyBindings.filter(r=>r.property==='name'&&r.validFrom===start&&r.validTo===end);
      if(!name||matches.length!==1||matches[0].value.name!==previous||matches[0].value.names.ko.common!==previous)
        throw Error('Changed historical name '+id+' '+start);
      matches[0].value.name=matches[0].value.names.ko.common=name;
    }
  }
  if(records.geometryBindings.length&&(!definition||definition.names)){
    for(const {from,to} of timeline){
      if(!records.geometryBindings.some(r=>startDay(r.validFrom)<=from&&(r.validTo??lastDay)>=from)||
        !records.geometryBindings.some(r=>startDay(r.validFrom)<=to&&(r.validTo??lastDay)>=to))
        throw Error('Extend existing coverage explicitly '+id+' '+from);
    }
    return;
  }
  const objectRef={domain:'territorial',id};
  const record=(kind,i,dates)=>({id:'historical-world:'+kind+':'+id+':'+i,objectRef,...dates});
  if(definition){
    const {start,end,notes,urls}=definition;
    if(!notes||!urls?.length||!start||!end||start>end)throw Error('Missing period evidence '+id);
    const span={validFrom:start,validTo:end};
    const meta=props.metadata,h=meta.historicalTimeline;
    if(definition.prepend){
      // Earlier geometry for an existing entity. Never rewrite its later
      // identifiers, ownership, names or flag history at the join.
      const {parents,flags}=definition.prepend;
      const next=d=>temporalFollowingDay(parseTemporal(d).startKey);
      const follows=(a,b)=>a&&b&&String(next(a))===String(parseTemporal(b).startKey);
      const first=rows=>rows.map(r=>r.validFrom).sort()[0];
      const existingFlags=records.propertyBindings.filter(r=>r.property==='flag');
      if(records.lifetimes.length!==1||records.lifetimes[0].validFrom!==start||
         !follows(end,first(records.geometryBindings))||!follows(end,first(records.parentRelations))||
         timeline[0].from!==start||!parents.length||parents[0].validFrom!==start||
         parents.at(-1).validTo!==end||parents.some((r,i)=>!r.parentId||r.parentId===id||
           !r.validTo||r.validFrom>r.validTo||i&&!follows(parents[i-1].validTo,r.validFrom)))
        throw Error('Invalid earlier ownership '+id);
      const prior=parents.map(({validFrom,validTo,parentId})=>({
        ...record('earlier-parent',validFrom,{validFrom,validTo}),parentId,coverageMode:'explicit'}));
      const earlier=flags.map(({validFrom,validTo,value},i)=>{
        if(!validFrom||!validTo||validFrom<start||validTo<validFrom||
           i&&flags[i-1].validTo>=validFrom||existingFlags.some(f=>f.validFrom<=validTo)||
           value.policy!=='embedded'||!value.embeddedDataUrl?.startsWith('data:image/svg+xml;base64,'))
          throw Error('Invalid earlier flag '+id+' '+validFrom);
        return {...record('earlier-flag',validFrom,{validFrom,validTo}),property:'flag',value};
      });
      records.parentRelations.unshift(...prior);
      records.propertyBindings.push(...earlier);
      props.notes=[props.notes,notes,...urls].filter(Boolean).join('\n');
    }else if(definition.extendFrom){
      const [life]=records.lifetimes,previous=definition.extendFrom;
      const names=records.propertyBindings.filter(r=>r.property==='name'&&r.validTo===previous);
      if(records.lifetimes.length!==1||life.validFrom!==start||life.validTo!==previous||end<=previous||
        names.length!==1||records.parentRelations.length!==1||records.parentRelations[0].validFrom!==start||
        records.parentRelations[0].validTo!==previous||records.parentRelations[0].parentId!==definition.previousParent)
        throw Error('Changed history before territory extension '+id);
      // Only the final name follows the lifetime. Flags and other dated
      // attributes retain their own evidence windows.
      life.validTo=names[0].validTo=end;
      if(definition.parents){
        const parents=definition.parents;
        if(!Array.isArray(parents)||parents[0]?.validFrom!==start||parents.at(-1)?.validTo!==end||
          parents.some((r,i)=>typeof r.parentId!=='string'||r.parentId===id||r.validFrom>r.validTo||
            i&&String(parseTemporal(r.validFrom).startKey)!==String(temporalFollowingDay(parseTemporal(parents[i-1].validTo).startKey))))
          throw Error('Incomplete parent history '+id);
        records.parentRelations=definition.parents.map(({validFrom,validTo,parentId},i)=>({
          ...record('parentRelations',i,{validFrom,validTo}),parentId,coverageMode:'explicit'}));
      }else records.parentRelations[0].validTo=end;
      props.notes=[props.notes,notes].filter(Boolean).join('\n');
    }else{
      if(records.lifetimes.length>1||records.propertyBindings.length>1||records.parentRelations.length>1||
        records.parentRelations.some(r=>r.parentId)||records.propertyBindings.some(r=>r.property!=='name')||
        records.lifetimes.some(r=>start>r.validFrom||!r.validTo||end<r.validTo))throw Error('Cannot replace independent history '+id);
      props.notes=notes;
      records.lifetimes=[record('lifetimes',0,span)];
      const names=definition.nameHistory??[{...span,name:props.name}];
      if(!Array.isArray(names)||names[0]?.validFrom!==start||names.at(-1)?.validTo!==end||
        names.some((r,i)=>!r.name?.trim()||!r.validFrom||!r.validTo||r.validFrom>r.validTo||
          i&&String(parseTemporal(r.validFrom).startKey)!==String(temporalFollowingDay(parseTemporal(names[i-1].validTo).startKey))))
        throw Error('Incomplete territorial name history '+id);
      records.propertyBindings=names.map(({validFrom,validTo,name},i)=>({
        ...record('names',i,{validFrom,validTo}),property:'name',
        value:{name,nameExplicit:true,names:name===props.name?meta.nameDetails:{ko:{common:name}}}}));
      records.parentRelations=[];
      if(definition.reviewKind)meta.reviewKind=definition.reviewKind;
    }
    if(!definition.prepend){
      h.lifetime=span;
      h.sourceInfo={sourceId:id+'-history',title:notes,urls:[...new Set([...(h.sourceInfo?.urls??[]),...urls])]};
    }
  }
  records.geometryBindings=[];
  descriptor.sourceBindings=[];
  for(const [i,{from,to,ref}] of timeline.entries()){
    if(!records.lifetimes.some(r=>startDay(r.validFrom)<=from&&(r.validTo??lastDay)>=to))
      throw Error('Face outside lifetime '+id+' '+from+' '+to);
    const span={validFrom:from,validTo:to===lastDay?null:to};
    records.geometryBindings.push({...record('geometryBindings',i,span),geometryRef:ref});
    descriptor.sourceBindings.push({objectRef,...span,geometryRef:ref,sourceVersionId:id+':faces:'+from});
  }
  if(!records.parentRelations.length)records.parentRelations=records.lifetimes.map(({validFrom,validTo},i)=>({
    ...record('parentRelations',i,{validFrom,validTo}),parentId:'',coverageMode:'explicit'}));
}

function createTerritory({id,name,color,start}){
  if(!/^state:[a-z0-9-]+$/.test(id)||!name||!/^#[0-9a-f]{6}$/i.test(color))throw Error('Invalid territory identity '+id);
  const metadata={geographicRegion:'Asia',referenceDate:start,defaultColor:color,nameDetails:{ko:{common:name}},
    historicalTimeline:{entityId:id,geometryVersions:[]}};
  return {schemaVersion:3,entityId:id,identity:{type:'Feature',id,geometry:null,
    properties:{schemaVersion:7,entityKind:'general',name,style:{color},locked:false,metadata}},
    timelineRecords:{schemaVersion:3,lifetimes:[],propertyBindings:[],parentRelations:[],geometryBindings:[]},geometryRefs:[],sourceBindings:[]};
}

export const identityRegistryPath='assets/data/territorial-entities/source/country-identity-registry.json';

export function registerTerritories(index,definitions,read){
  const registry=index.countryObjects;
  if(!registry||!definitions.length)return;
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  if(registry.sourcePath!==identityRegistryPath)throw Error('Unexpected identity registry source');
  const bytes=read(identityRegistryPath),source=JSON.parse(bytes);
  if(hash(bytes)!==registry.sourceSha256||JSON.stringify(source.countryObjects)!==JSON.stringify(registry.objects))
    throw Error('Changed identity registry');
  for(const {id,code,countryId} of definitions){
    if(!/^[A-Z]{3}$/.test(code??''))throw Error('Missing territorial object code '+id);
    const regime={regimeId:code,legacyRuntimeId:id};
    if(countryId===undefined)registry.objects.push({countryId:code,regimes:[regime]});
    else{
      const country=registry.objects.find(c=>c.countryId===countryId);
      if(!country)throw Error('Unknown country for new regime '+id);
      country.regimes.push(regime);
    }
    index.sourceIdentities.push({projectEntityId:id,sourceEntityIds:[id],sourceFeatureIds:[]});
  }
  registry.objects.sort((a,b)=>a.countryId.localeCompare(b.countryId));
  builtinIdentityRegistry(index);
  source.countryObjects=registry.objects;
  const next=Buffer.from(JSON.stringify(source,null,2)+'\n');
  registry.sourceSha256=hash(next);
  return next;
}

export function topologyCatalog(data,read,batches=[],readSource,scope=null){
  const previous=JSON.parse(read('index.json')),index=structuredClone(previous);
  const periods=facePeriods(data),assets=new Map(),files=new Map(),changed=[];
  const coalescences=data.displayCoalescences??[],usedCoalescences=new Set();
  if(!Array.isArray(coalescences))throw Error('Invalid reviewed display coalescences');
  const {outline}=createFaceOutlines(data,new Map(data.shared.links));
  const affected=new Set(batches.flatMap(b=>b.territories.map(t=>t.id)));
  const definitions=new Map(batches.flatMap(b=>(b.definitions??[]).map(d=>[d.id,d])));
  const fresh=new Map();
  for(const id of affected){
    if(!periods.has(id))throw Error('Missing territory '+id);
    if(index.entities.some(e=>e.entityId===id))continue;
    if(!definitions.has(id))throw Error('Missing new identity '+id);
    fresh.set(id,createTerritory(definitions.get(id)));
    index.entities.push({entityId:id,coverage:[],geometryRefs:[]});
  }
  const registry=registerTerritories(index,[...fresh.keys()].map(id=>definitions.get(id)),readSource);
  if(scope){
    const retained=new Set(index.entities.filter(e=>!scope.has(e.entityId)).flatMap(e=>e.geometryRefs.map(r=>r.id)));
    for(const asset of previous.geometryAssets)if(retained.has(asset.id))assets.set(asset.id,asset);
    for(const [i,row] of coalescences.entries())if(!scope.has(row.owner))usedCoalescences.add(i);
  }
  for(const entry of index.entities){
    if(scope&&!scope.has(entry.entityId))continue;
    const timeline=periods.get(entry.entityId);
    if(!timeline&&entry.geometryRefs.length)throw Error('Missing face owner '+entry.entityId);
    if(!timeline)continue;
    const descriptor=fresh.get(entry.entityId)??JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,read)));
    if(affected.has(entry.entityId))bindTerritories(descriptor,timeline,definitions.get(entry.entityId));
    const refs=new Map();
    descriptor.timelineRecords.geometryBindings=descriptor.timelineRecords.geometryBindings.flatMap(row=>splitFaceBinding(row,timeline));
    descriptor.sourceBindings=descriptor.sourceBindings.flatMap(row=>splitFaceBinding(row,timeline));
    entry.coverage=descriptor.timelineRecords.geometryBindings.map(({validFrom,validTo})=>({validFrom,validTo}));
    for(const rows of [descriptor.timelineRecords.geometryBindings,descriptor.sourceBindings]){
      for(const row of rows){
        const from=startDay(row.validFrom),to=row.validTo??lastDay;
        const active=timeline.find(p=>p.from<=from&&p.to>=to);
        if(!active)throw Error('Uncovered face interval '+entry.entityId+' '+from+' '+to);
        const {faces,ref}=active;
        if(!assets.has(ref.id)){
          const {geometry}=outline({faces,day:from});
          const raw=JSON.stringify(geometry);
          assets.set(ref.id,{...ref,type:geometry.type,contentSha256:createHash('sha256').update(raw).digest('hex'),
            decodedBytes:Buffer.byteLength(raw),topology:true});
        }
        row.geometryRef=ref;
        refs.set(ref.id,ref);
      }
    }
    applyReviewedDisplayCoalescences(descriptor,assets,coalescences,usedCoalescences);
    entry.coverage=descriptor.timelineRecords.geometryBindings.map(({validFrom,validTo})=>({validFrom,validTo}));
    const reviews=new Map();
    for(const batch of data.decisions?.batches??[])for(const {from,to,claims,ids,reason} of batch.decisions){
      if(!claims.includes(entry.entityId))continue;
      const key=JSON.stringify([from,to,claims,ids,reason]);
      if(!reviews.has(key))reviews.set(key,{from,to,claims,ids,reason,count:0});
      reviews.get(key).count++;
    }
    const metadata=descriptor.identity.properties.metadata??={};
    if(reviews.size)metadata.territorialReviews=[...reviews.values()];
    else delete metadata.territorialReviews;
    const history=metadata.historicalTimeline;
    if(history)history.geometryBindings=structuredClone(descriptor.sourceBindings);
    descriptor.geometryRefs=[...refs.values()];
    changed.push(descriptor);
  }
  if(usedCoalescences.size!==coalescences.length)throw Error('Unconsumed reviewed display coalescences');
  index.geometryAssets=[...assets.values()];
  encodeBuiltinCountries(index,changed,files);
  finalizeBuiltinWorldFiles(index,files,{previousIndex:previous,faceEdition:true});
  validateBuiltinReadIndex(index);
  const retained=new Set(builtinCountryAssets(index).map(s=>s.file));
  return {files,registry,removed:builtinCountryAssets(previous).filter(s=>!retained.has(s.file)),count:changed.length};
}
