import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {builtinIdentityRegistry} from '../../src/data/builtin-country-identity.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {createOutlineLookup} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {facePeriods,lastDay,startDay,splitFaceBinding,resolveDisplayPeriod} from '../../scripts/lib/globe-face-periods.mjs';
import {parseTemporal,temporalFollowingDay} from '../../src/document/temporal.js';
import {normalizeTimelineRecords} from '../../src/document/timeline-records.js';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles,applyReviewedDisplayCoalescences} from './builtin-country-bytes.mjs';

// Core admits immutable, byte-checked resources. Only their digest and size
// live in the catalog. The viewer projects coordinates from its signed runs.
function matchesDatedParents(existing,parents,start,end){
  const expected=existing.filter(r=>startDay(r.validFrom)<=end&&(r.validTo??lastDay)>=start)
    .map(r=>[startDay(r.validFrom)<start?start:r.validFrom,(r.validTo??lastDay)>end?end:(r.validTo??lastDay),r.parentId]);
  return expected.length>0&&expected[0][0]===start&&expected.at(-1)[1]===end&&
    expected.every((r,i)=>!i||String(temporalFollowingDay(parseTemporal(expected[i-1][1]).endKey))===String(parseTemporal(r[0]).startKey))&&
    JSON.stringify(expected)===JSON.stringify(parents.map(r=>[r.validFrom,r.validTo,r.parentId]));
}

// A reviewed founding batch can arrive after a different part of the same
// dependency has already been mapped. Reconcile only one adjacent, unmapped
// interval. Never replace existing political records with the incoming ones.
function completeDatedCoverage(descriptor,timeline,d,registry){
  const {entityId:id,timelineRecords:r,identity:{properties:p}}=descriptor;
  const reject=()=>{throw Error('Cannot replace independent history '+id);};
  const [life]=r.lifetimes,[name]=r.propertyBindings,[parent]=r.parentRelations;
  const [proposed]=d.parents??[];
  if(!d.notes||!d.urls?.length||d.name!==p.name||d.nameHistory||d.members||d.lifetimeStart||
      !registry?.objects.some(c=>(!d.countryId||c.countryId===d.countryId)&&
        c.regimes.some(g=>g.regimeId===d.code&&g.legacyRuntimeId===id))||
      r.lifetimes.length!==1||r.propertyBindings.length!==1||r.parentRelations.length!==1||
      name.property!=='name'||name.value.name!==p.name||name.validFrom!==life.validFrom||name.validTo!==life.validTo||
      d.parents?.length!==1||parent.coverageMode!=='explicit'||parent.parentId!==proposed.parentId||
      proposed.validFrom!==d.start||proposed.validTo!==d.end||d.end!==life.validTo||parent.validTo!==d.end||
      !d.end||!timeline.length||timeline.at(-1).to!==d.end)reject();
  const adjacent=(a,b)=>a&&b&&String(temporalFollowingDay(parseTemporal(a).endKey))===String(parseTemporal(b).startKey);
  const old=[...r.geometryBindings].sort((a,b)=>a.validFrom.localeCompare(b.validFrom));
  if(old.some((row,i)=>!row.validTo||(i&&!adjacent(old[i-1].validTo,row.validFrom)))||
     timeline.some((row,i)=>i&&!adjacent(timeline[i-1].to,row.from)))reject();
  const first=old[0].validFrom,last=old.at(-1).validTo;
  if(d.start<first&&timeline[0].from===d.start&&last===d.end&&parent.validFrom===first){
    const end=timeline.find(t=>adjacent(t.to,first))?.to;
    if(!end)reject();
    const prepend={parents:[{...proposed,validTo:end}],flags:[]};
    if(d.start<startDay(life.validFrom)){
      const history=p.metadata.historicalTimeline.lifetime;
      if(life.validFrom!==first||history?.validFrom!==first)reject();
      life.validFrom=name.validFrom=history.validFrom=d.start;
    }
    return bindTerritories(descriptor,timeline,{id,start:d.start,end,notes:d.notes,urls:d.urls,prepend});
  }
  if(!adjacent(last,d.start)||first!==timeline[0].from||startDay(life.validFrom)>first||
      startDay(parent.validFrom)>d.start)reject();
  const added=timeline.filter(t=>t.to>=d.start);
  if(!added.length||added[0].from>d.start)reject();
  for(const {from,to,ref} of added){
    const validFrom=from<d.start?d.start:from;
    const binding={objectRef:life.objectRef,validFrom,validTo:to,geometryRef:ref};
    r.geometryBindings.push({...binding,id:'historical-world:geometryBindings:'+id+':'+validFrom});
    descriptor.sourceBindings.push({...binding,sourceVersionId:id+':faces:'+validFrom});
  }
  p.notes=[p.notes,d.notes,...d.urls].filter(Boolean).join('\n');
}

function bindReviewedHistory(descriptor,d){
  const {entityId:id,timelineRecords:r}=descriptor,props=descriptor.identity.properties;
  const {flags=[],affiliations=[]}=d.history??d;
  if(!d.notes||!d.urls?.length)throw Error('Missing history evidence '+id);
  // Subdivide only the exact reviewed interval, keeping its previous value
  // until each dated replacement has passed the ordinary history guards.
  for(const {property,from,to,periods} of d.history?.splits??[]){
    const matches=r.propertyBindings.filter(t=>t.property===property&&t.validFrom===from&&t.validTo===to);
    if(!['name','flag'].includes(property)||matches.length!==1||!Array.isArray(periods)||
        periods.length<2||periods[0].validFrom!==from||periods.at(-1).validTo!==to||
        periods.some(({validFrom:a,validTo:b},i)=>!a||!b||a>b||startDay(a)!==a||startDay(b)!==b||
          (i&&String(temporalFollowingDay(parseTemporal(periods[i-1].validTo).endKey))!==String(parseTemporal(a).startKey))))
      throw Error('Invalid reviewed property split '+id);
    const [prior]=matches;
    r.propertyBindings.splice(r.propertyBindings.indexOf(prior),1,...periods.map(({validFrom,validTo},i)=>({
      ...structuredClone(prior),id:i?prior.id+':'+validFrom:prior.id,validFrom,validTo
    })));
  }
  for(const {validFrom,validTo,value,previous} of flags){
    const end=validTo??lastDay;
    const overlap=r.propertyBindings.filter(t=>t.property==='flag'&&startDay(t.validFrom)<=end&&
      (t.validTo??lastDay)>=validFrom);
    if(!validFrom||validFrom>end||!r.lifetimes.some(l=>startDay(l.validFrom)<=validFrom&&(l.validTo??lastDay)>=end)||
       !['none','embedded','default'].includes(value.policy)||
       (value.policy==='embedded'&&!/^data:image\/(svg\+xml|png|jpeg);base64,/.test(value.embeddedDataUrl)))
      throw Error('Invalid flag period '+id+' '+validFrom);
    if(previous){
      const [t]=overlap;
      if(overlap.length!==1||t.validFrom!==validFrom||t.validTo!==validTo||t.value.policy!==previous||
         previous==='embedded')throw Error('Changed prior flag '+id);
      t.value=value;
    }else{
      if(overlap.length)throw Error('Flag period already occupied '+id+' '+validFrom);
      r.propertyBindings.push({id:'historical-world:flag:'+id+':'+validFrom,
        objectRef:{domain:'territorial',id},property:'flag',validFrom,validTo,value});
    }
  }
  for(const {validFrom,validTo,parentId,type} of affiliations){
    const types=props.metadata.affiliationTypeHistory??=[];
    if(!type||!parentId||!validFrom||!validTo||validFrom>validTo||
       !r.parentRelations.some(p=>p.parentId===parentId&&startDay(p.validFrom)<=validFrom&&(p.validTo??lastDay)>=validTo)||
       types.some(t=>startDay(t.validFrom)<=validTo&&(t.validTo??lastDay)>=validFrom))
      throw Error('Changed affiliation '+id);
    types.push({validFrom,validTo,type});
    types.sort((a,b)=>a.validFrom.localeCompare(b.validFrom));
  }
  if(d.history)props.notes=[props.notes,d.notes,...d.urls].filter(Boolean).join('\n');
}

function bindTerritories(descriptor,timeline,definition,donor){
  const id=descriptor.entityId,records=descriptor.timelineRecords,props=descriptor.identity.properties;
  if(definition?.names){
    for(const {start,end,previous,name,formal,previousFormal} of definition.names){
      const matches=records.propertyBindings.filter(r=>r.property==='name'&&r.validFrom===start&&r.validTo===end);
      if(!name||matches.length!==1||matches[0].value.name!==previous||matches[0].value.names.ko.common!==previous)
        throw Error('Changed historical name '+id+' '+start);
      const ko=matches[0].value.names.ko;
      if(formal!==undefined){
        if(!formal.trim()||ko.formal!==previousFormal)throw Error('Changed formal name '+id+' '+start);
        ko.formal=formal;
      }
      matches[0].value.name=ko.common=name;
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
    const ongoing=end===null&&(!timeline.length||timeline.at(-1).to===lastDay);
    if(!notes||!urls?.length||!start||(!ongoing&&(!end||start>end)))throw Error('Missing period evidence '+id);
    const span={validFrom:definition.lifetimeStart??start,validTo:end};
    if(definition.lifetimeStart&&(!definition.code||records.lifetimes.length||definition.lifetimeStart>start))
      throw Error('Invalid earlier lifetime '+id);
    const meta=props.metadata,h=meta.historicalTimeline;
    if(definition.firstCoverage){
      // A recorded polity may acquire its first reviewed outline later than
      // its foundation. Keep its existing identity, names, flags and lifetime.
      if(definition.firstCoverage!==true||!definition.parents?.length||
         Object.keys(definition).some(k=>!['id','start','end','notes','urls','firstCoverage','parents'].includes(k))||
         records.geometryBindings.length||descriptor.sourceBindings.length||
         !records.lifetimes.some(r=>startDay(r.validFrom)<=start&&(r.validTo??lastDay)>=end)||
         timeline[0]?.from!==start||timeline.at(-1)?.to!==end||
         timeline.some((r,i)=>i&&String(temporalFollowingDay(parseTemporal(timeline[i-1].to).startKey))!==
           String(parseTemporal(r.from).startKey)))throw Error('Invalid first coverage '+id);
      const existing=records.parentRelations;
      if(existing.length){
        // A first map can cover only part of an already recorded affiliation.
        if(!matchesDatedParents(existing,definition.parents,start,end))
          throw Error('First coverage conflicts with dated parents '+id);
      }else bindPoliticalHistory(descriptor,definition);
      props.notes=[props.notes,notes,...urls].filter(Boolean).join('\n');
    }else if(definition.fillGap){
      // Only bridge an explicitly bounded gap inside an existing lifetime.
      // Keep every dated property, source and geometry record on both sides.
      const next=d=>String(temporalFollowingDay(parseTemporal(d).startKey));
      const before=rows=>rows.find(r=>r.validTo&&next(r.validTo)===String(parseTemporal(start).startKey));
      const after=rows=>rows.find(r=>r.validFrom>end);
      // Reusing the preceding faces can coalesce the two topology periods.
      // Bind only the uncovered days, preserving the prior dated records.
      const periods=timeline.filter(r=>r.from<=end&&r.to>=start)
        .map(r=>({...r,from:r.from<start?start:r.from,to:r.to>end?end:r.to}));
      if(!records.lifetimes.some(r=>startDay(r.validFrom)<=start&&(r.validTo??lastDay)>=end)||
        !periods.length||periods[0].from!==start||periods.at(-1).to!==end||
        periods.some((r,i)=>i&&next(periods[i-1].to)!==String(parseTemporal(r.from).startKey)))
        throw Error('Incomplete territory gap '+id);
      const continuous=records.parentRelations.find(r=>startDay(r.validFrom)<=start&&(r.validTo??lastDay)>=end);
      for(const rows of [records.geometryBindings,descriptor.sourceBindings,...(continuous?[]:[records.parentRelations])]){
        if(!before(rows)||!after(rows)||after(rows).validFrom!==definition.fillGap.resume||
           rows.some(r=>startDay(r.validFrom)<=end&&(r.validTo??lastDay)>=start))
          throw Error('Changed territory gap '+id);
      }
      if(continuous){
        if(continuous.parentId!==definition.fillGap.parentId)throw Error('Changed territory gap parent '+id);
      }else{
        const left=before(records.parentRelations),right=after(records.parentRelations);
        if(left.parentId!==right.parentId||left.coverageMode!==right.coverageMode)
          throw Error('Ambiguous territory gap ownership '+id);
        records.parentRelations.splice(records.parentRelations.indexOf(left)+1,0,
          {...left,...record('parentRelations',start,span)});
      }
      for(const {from,to,ref} of periods){
        const dates={validFrom:from,validTo:to};
        records.geometryBindings.push({...record('geometryBindings',from,dates),geometryRef:ref});
        descriptor.sourceBindings.push({objectRef,...dates,geometryRef:ref,sourceVersionId:id+':faces:'+from});
      }
      for(const rows of [records.geometryBindings,descriptor.sourceBindings])
        rows.sort((a,b)=>startDay(a.validFrom).localeCompare(startDay(b.validFrom)));
      return;
    }else if(definition.prepend){
      // Earlier geometry for an existing entity. Never rewrite its later
      // identifiers, ownership, names or flag history at the join.
      const {parents,flags,resume,extendLifetimeFrom}=definition.prepend;
      const next=d=>temporalFollowingDay(parseTemporal(d).startKey);
      const follows=(a,b)=>a&&b&&String(next(a))===String(parseTemporal(b).startKey);
      const first=rows=>rows.map(r=>r.validFrom).sort()[0];
      const existingFlags=records.propertyBindings.filter(r=>r.property==='flag');
      // An explicitly reviewed later source can leave an unknown interval
      // (e.g. wartime control) empty. Never infer coverage through the gap.
      const joins=rows=>resume!==undefined
        ? resume===first(rows)&&end<resume&&(!donor||donor.id===id&&donor.date===resume)
        : follows(end,first(rows))||(donor?.id===id&&donor.date===first(rows)&&end<donor.date);
      if(extendLifetimeFrom!==undefined){
        // Only the first name follows an explicitly reviewed earlier lifetime.
        // Keep all later regimes, dated flags and affiliations independent.
        const lives=records.lifetimes,names=records.propertyBindings.filter(r=>r.property==='name');
        const matches=rows=>first(rows)===extendLifetimeFrom&&rows.filter(r=>r.validFrom===extendLifetimeFrom).length===1;
        if(!extendLifetimeFrom||start>=extendLifetimeFrom||!matches(lives)||!matches(names)||
           h.lifetime?.validFrom!==extendLifetimeFrom)
          throw Error('Changed lifetime before earlier coverage '+id);
        lives.find(r=>r.validFrom===extendLifetimeFrom).validFrom=start;
        if(definition.prepend.earlierName){
          if(!follows(end,extendLifetimeFrom))throw Error('Incomplete earlier name '+id);
          records.propertyBindings.unshift({...record('names',start,span),property:'name',
            value:{name:definition.prepend.earlierName,nameExplicit:true,names:{ko:{common:definition.prepend.earlierName}}}});
        }else names.find(r=>r.validFrom===extendLifetimeFrom).validFrom=start;
        if(h.lifetime)h.lifetime.validFrom=start;
      }
      // An earlier map can fall inside an already recorded dependency.
      // Compare exactly the covered slices and retain their original IDs.
      const addParents=joins(records.parentRelations);
      if(!records.lifetimes.some(r=>startDay(r.validFrom)<=start&&(r.validTo??lastDay)>=end)||
         !joins(records.geometryBindings)||!Array.isArray(parents)||
         (!addParents&&!matchesDatedParents(records.parentRelations,parents,start,end))||
         timeline[0].from!==start||!parents.length||parents[0].validFrom!==start||
         parents.at(-1).validTo!==end||parents.some((r,i)=>typeof r.parentId!=='string'||r.parentId===id||
           !r.validTo||r.validFrom>r.validTo||i&&!follows(parents[i-1].validTo,r.validFrom)))
        throw Error('Invalid earlier ownership '+id);
      const prior=parents.map(({validFrom,validTo,parentId})=>({
        ...record('earlier-parent',validFrom,{validFrom,validTo}),parentId,coverageMode:'explicit'}));
      const earlier=flags.map(({validFrom,validTo,value},i)=>{
        if(!validFrom||!validTo||validFrom<start||validTo<validFrom||
           i&&flags[i-1].validTo>=validFrom||existingFlags.some(f=>f.validFrom<=validTo)||
           value.policy!=='none'&&(value.policy!=='embedded'||!value.embeddedDataUrl?.startsWith('data:image/svg+xml;base64,')))
          throw Error('Invalid earlier flag '+id+' '+validFrom);
        return {...record('earlier-flag',validFrom,{validFrom,validTo}),property:'flag',value};
      });
      if(addParents)records.parentRelations.unshift(...prior);
      records.propertyBindings.push(...earlier);
      props.notes=[props.notes,notes,...urls].filter(Boolean).join('\n');
      // A continuous face can span multiple lifetimes. Keep the later
      // bindings, including the original source version at the transition.
      let last=null;
      for(const {from,to,ref} of timeline){
        if(from>end)break;
        if(last===null?from!==start:!follows(last,from))throw Error('Incomplete earlier territory '+id);
        const dates={validFrom:from,validTo:to>end?end:to};
        records.geometryBindings.push({...record('geometryBindings',from,dates),geometryRef:ref});
        descriptor.sourceBindings.push({objectRef,...dates,geometryRef:ref,sourceVersionId:id+':faces:'+from});
        last=dates.validTo;
        if(last===end)break;
      }
      if(last!==end)throw Error('Incomplete earlier territory '+id);
      for(const rows of [records.geometryBindings,descriptor.sourceBindings])
        rows.sort((a,b)=>startDay(a.validFrom).localeCompare(startDay(b.validFrom)));
      return;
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
      if(!Array.isArray(names)||names[0]?.validFrom!==span.validFrom||names.at(-1)?.validTo!==end||
        names.some((r,i)=>!r.name?.trim()||!r.validFrom||(r.validTo===null?i!==names.length-1:!r.validTo||r.validFrom>r.validTo)||
          i&&String(parseTemporal(r.validFrom).startKey)!==String(temporalFollowingDay(parseTemporal(names[i-1].validTo).startKey))))
        throw Error('Incomplete territorial name history '+id);
      records.propertyBindings=names.map(({validFrom,validTo,name,formal},i)=>({
        ...record('names',i,{validFrom,validTo}),property:'name',
        value:{name,nameExplicit:true,names:formal?{ko:{common:name,formal}}:
          name===props.name?meta.nameDetails:{ko:{common:name}}}}));
      records.parentRelations=[];
      if(definition.reviewKind)meta.reviewKind=definition.reviewKind;
    }
    if(!definition.prepend&&!definition.firstCoverage){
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
  if(timeline.length&&!records.parentRelations.length)records.parentRelations=records.lifetimes.map(({validFrom,validTo},i)=>({
    ...record('parentRelations',i,{validFrom,validTo}),parentId:'',coverageMode:'explicit'}));
}

function createTerritory({id,name,color,start,geographicRegion='Asia'}){
  if(!/^state:[a-z0-9-]+$/.test(id)||!name||!/^#[0-9a-f]{6}$/i.test(color))throw Error('Invalid territory identity '+id);
  const metadata={geographicRegion,referenceDate:start,defaultColor:color,nameDetails:{ko:{common:name}},
    historicalTimeline:{entityId:id,geometryVersions:[]}};
  return {schemaVersion:3,entityId:id,identity:{type:'Feature',id,geometry:null,
    properties:{schemaVersion:7,entityKind:'general',name,style:{color},locked:false,metadata}},
    timelineRecords:{schemaVersion:3,lifetimes:[],propertyBindings:[],parentRelations:[],geometryBindings:[]},geometryRefs:[],sourceBindings:[]};
}

export const identityRegistryPath='assets/data/territorial-entities/source/country-identity-registry.json';

export function registerTerritories(index,definitions,read,mergers=new Map()){
  const registry=index.countryObjects;
  if(!definitions.length&&!mergers.size)return;
  if(!registry&&!mergers.size)return;
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  if(registry.sourcePath!==identityRegistryPath)throw Error('Unexpected identity registry source');
  const bytes=read(identityRegistryPath),source=JSON.parse(bytes);
  if(hash(bytes)!==registry.sourceSha256||JSON.stringify(source.countryObjects)!==JSON.stringify(registry.objects))
    throw Error('Changed identity registry');
  for(const [id,prior] of mergers){
    const country=registry.objects.find(c=>c.regimes.some(r=>r.legacyRuntimeId===id));
    if(!country?.regimes.some(r=>r.legacyRuntimeId===prior))throw Error('Cannot merge different countries');
    country.regimes=country.regimes.filter(r=>r.legacyRuntimeId!==prior);
    const current=index.sourceIdentities.find(r=>r.projectEntityId===id);
    const previous=index.sourceIdentities.find(r=>r.projectEntityId===prior);
    for(const key of ['sourceEntityIds','sourceFeatureIds','originals'])
      current[key]=[...(current[key]??[]),...(previous[key]??[])];
    index.sourceIdentities=index.sourceIdentities.filter(r=>r!==previous);
    index.entities=index.entities.filter(e=>e.entityId!==prior);
  }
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

function joinEarlierRegime(target,prior){
  const id=target.entityId,records=target.timelineRecords,earlier=prior.timelineRecords;
  const first=records.lifetimes[0].validFrom;
  if(!first||earlier.lifetimes.some(r=>!r.validTo||r.validTo>=first))
    throw Error('Regime lifetimes overlap');
  const rebind=r=>({...r,objectRef:{domain:'territorial',id}});
  for(const table of ['lifetimes','geometryBindings','parentRelations','propertyBindings']){
    const rows=earlier[table].map((r,i)=>({...rebind(r),id:'historical-world:'+table+':'+id+':earlier:'+r.validFrom+':'+i}));
    records[table].unshift(...rows);
  }
  target.sourceBindings.unshift(...prior.sourceBindings.map(rebind));
  const h=target.identity.properties.metadata.historicalTimeline;
  const old=prior.identity.properties.metadata.historicalTimeline;
  h.sourceEntityIds=[...new Set([...(old.sourceEntityIds??[]),...(h.sourceEntityIds??[])])];
  h.geometryVersions=[...(old.geometryVersions??[]),...(h.geometryVersions??[])];
  h.lifetime.validFrom=records.lifetimes[0].validFrom;
  if(old.sourceInfo)h.earlierSourceInfo=old.sourceInfo;
}

// The parent of a new object can change without a change to its boundary.
function bindPoliticalHistory(descriptor,group,{partial=false}={}){
  const records=descriptor.timelineRecords,id=descriptor.entityId;
  const {end,parents}=group;
  const start=group.lifetimeStart??group.start;
  const following=d=>temporalFollowingDay(parseTemporal(d).startKey);
  if(id===group.id){
    // Gaps in the evidence are allowed only without map coverage. Core
    // validates the resulting intervals against both lifetimes and the graph.
    if(!parents?.length||(!partial&&(parents[0].validFrom!==start||parents.at(-1).validTo!==end))||
       parents.some(({validFrom,validTo,parentId},i)=>!validFrom||(validTo===null?i!==parents.length-1:!validTo||validFrom>validTo)||
         typeof parentId!=='string'||parentId===id||group.members?.includes(parentId)||
         (i&&(partial?validFrom<=parents[i-1].validFrom:
           String(following(parents[i-1].validTo))!==String(parseTemporal(validFrom).startKey)))))
      throw Error('Invalid historical parents '+id);
    const [root={id:'historical-world:parentRelations:'+id+':0',objectRef:{domain:'territorial',id},coverageMode:'explicit'}]=records.parentRelations;
    records.parentRelations=parents.map(({validFrom,validTo,parentId})=>({
      ...root,id:root.id+':'+validFrom,validFrom,validTo,parentId}));
    const types=parents.filter(p=>p.type).map(({validFrom,validTo,type})=>({validFrom,validTo,type}));
    if(types.length)descriptor.identity.properties.metadata.affiliationTypeHistory=types;
    return;
  }
  const period=group.memberPeriods?.[id]??group;
  splitParentPeriod(descriptor,period.start,period.end,group.membershipParents?.[id],group.id);
}

function splitParentPeriod(descriptor,start,end,expected,parentId){
  const id=descriptor.entityId,rows=descriptor.timelineRecords.parentRelations;
  const pos=rows.findIndex(r=>startDay(r.validFrom)<=start&&(r.validTo??lastDay)>=end);
  const prior=rows[pos];
  if(!prior||prior.parentId!==expected||prior.coverageMode!=='explicit')
    throw Error('Changed territorial parent '+id);
  const parts=[];
  const stamp=d=>d.map((n,i)=>String(n).padStart(i?2:4,'0')).join('-');
  if(startDay(prior.validFrom)<start){
    const day=new Date(start+'T00:00:00Z');
    day.setUTCDate(day.getUTCDate()-1);
    parts.push({...prior,id:prior.id+':before:'+start,validTo:day.toISOString().slice(0,10)});
  }
  parts.push({...prior,id:prior.id+':member:'+start,validFrom:start,validTo:end,parentId});
  if((prior.validTo??lastDay)>end)parts.push({...prior,validFrom:stamp(temporalFollowingDay(parseTemporal(end).startKey))});
  rows.splice(pos,1,...parts);
}

// The Viewer checks every dated transition, including ones between month ends.
// Validate the edited owners with their parent chains before saving. Ancestors
// supply lifetime and affiliation context without loading their geometry.
function validateTerritoryDates(index,owners,assets){
  const records=index.readIndex.records,scope=new Set(owners);
  const parents=Map.groupBy(records.parentRelations,r=>r.objectRef.id);
  for(const id of scope)for(const r of parents.get(id)??[])if(r.parentId)scope.add(r.parentId);
  const included=r=>scope.has(r.objectRef.id);
  normalizeTimelineRecords({schemaVersion:records.schemaVersion,lifetimes:records.lifetimes.filter(included),
    parentRelations:records.parentRelations.filter(included),propertyBindings:[],
    geometryBindings:records.geometryBindings.filter(r=>owners.has(r.objectRef.id))},{
    entities:index.readIndex.identities.filter(row=>scope.has(row.id)).map(row=>({
      objectRef:{domain:'territorial',id:row.id},entityKind:row.properties.entityKind})),
    geometryType:ref=>{
      const asset=assets.get(ref.id);
      return asset?.version===ref.version?asset.type:'';
    }});
}

// A documented polity can predate its available outlines. Register it without
// reading face chunks. A documented parent does not imply an outline.
export function unmappedTerritories(read,definitions,readSource){
  const previousIndex=JSON.parse(read('index.json')),index=structuredClone(previousIndex);
  const countries=[],files=new Map();
  if(!Array.isArray(definitions)||!definitions.length)throw Error('Missing unmapped territories');
  for(const d of definitions){
    if(index.entities.some(e=>e.entityId===d.id)||(d.parents!==undefined&&(!Array.isArray(d.parents)||!d.parents.length))||d.members||d.prepend||d.fillGap||
       d.names||!d.code||!d.geographicRegion)throw Error('Expected new unmapped territory '+d.id);
    const descriptor=createTerritory(d);
    bindTerritories(descriptor,[],d);
    if(d.flags)bindReviewedHistory(descriptor,d);
    if(d.parents)bindPoliticalHistory(descriptor,d,{partial:true});
    index.entities.push({entityId:d.id,coverage:[],geometryRefs:[]});
    countries.push(descriptor);
  }
  const registry=registerTerritories(index,definitions,readSource);
  encodeBuiltinCountries(index,countries,files);
  finalizeBuiltinWorldFiles(index,files,{previousIndex});
  if(definitions.some(d=>d.parents))validateTerritoryDates(index,new Set(definitions.map(d=>d.id)),new Map());
  return {files,registry};
}

// An outline repair changes the display digest, never face membership or
// dated bindings. Resolve the existing refs (including approved joins) and
// reject changes leaking through a reused ref outside the reviewed ranges.
export function refreshOutlineAssets(data,index,bindings){
  const rows=index.readIndex.records.geometryBindings.filter(r=>r.objectRef.domain==='territorial');
  const targets=new Set();
  const ranges=Map.groupBy(bindings,b=>b.id);
  for(const [id,edits] of ranges){
    const timeline=rows.filter(r=>r.objectRef.id===id);
    const fragments=new Map();
    for(const edit of edits.toSorted((a,b)=>a.start.localeCompare(b.start))){
      const row=timeline.find(r=>startDay(r.validFrom)<=edit.start&&(r.validTo??lastDay)>=edit.end);
      if(!row)throw Error('Unresolved outline interval '+id+' '+edit.start);
      const last=fragments.get(row);
      if(last&&edit.end<=last)continue;
      if(!last?edit.start!==startDay(row.validFrom):edit.start>last&&
        String(temporalFollowingDay(parseTemporal(last).startKey))!==String(parseTemporal(edit.start).startKey))
        throw Error('Incomplete outline repair '+id+' '+edit.start);
      fragments.set(row,edit.end);
    }
    for(const [row,end] of fragments){
      if(end!==(row.validTo??lastDay))throw Error('Incomplete outline repair '+id+' '+end);
      targets.add(row);
    }
  }
  const lookup=createOutlineLookup(data,targets);
  const assets=new Map(index.geometryAssets.map(a=>[a.id,a])),updates=new Map();
  for(const {objectRef,geometryRef} of targets){
    const asset=assets.get(geometryRef.id);
    if(!asset?.topology||asset.version!==geometryRef.version)throw Error('Invalid outline asset '+geometryRef.id);
    const {geometry}=lookup.boundary(objectRef.id,asset);
    const raw=JSON.stringify(geometry),contentSha256=createHash('sha256').update(raw).digest('hex');
    if(contentSha256!==asset.contentSha256)updates.set(asset.id,{type:geometry.type,contentSha256,decodedBytes:Buffer.byteLength(raw)});
  }
  for(const r of rows)if(updates.has(r.geometryRef.id)&&!targets.has(r))
    throw Error('Unreviewed shared outline '+r.objectRef.id+' '+r.validFrom);
  for(const [id,update] of updates)Object.assign(assets.get(id),update);
}

export function topologyCatalog(data,read,batches=[],readSource,scope=null,{boundaryOnly=false,deferIndex=false,periods=facePeriods(data),previous=JSON.parse(read('index.json'))}={}){
  if(boundaryOnly&&batches.length)throw Error('Boundary edits cannot replace territory definitions');
  // Boundary edits replace the read index and asset list, and only assign
  // top-level descriptor fields. Do not clone the complete historical index.
  const index=boundaryOnly?{...previous,entities:previous.entities.map(entry=>({...entry}))}:structuredClone(previous);
  const assets=new Map(),files=new Map(),changed=[];
  const originalAssets=boundaryOnly?new Map(previous.geometryAssets.map(asset=>[asset.id,asset])):null;
  const coalescences=data.displayCoalescences??[],usedCoalescences=new Set();
  if(!Array.isArray(coalescences))throw Error('Invalid reviewed display coalescences');
  const {outline}=createFaceOutlines(data,new Map(data.shared.links));
  const affected=new Set(batches.flatMap(b=>b.territories.map(t=>t.id)));
  const gaps=Map.groupBy(batches.flatMap(b=>b.territories.filter(t=>t.geometry===null)),t=>t.id);
  const definitions=new Map(),histories=new Map();
  for(const batch of batches)for(const d of batch.definitions??[]){
    if(d.history){
      if(histories.has(d.id)||!batch.territories.some(t=>t.id===d.id&&t.historyOnly))
        throw Error('Unreviewed or repeated history '+d.id);
      histories.set(d.id,d);
    }else definitions.set(d.id,d);
  }
  const donors=new Map(batches.flatMap(b=>b.territories.filter(t=>t.reuseFrom).map(t=>[t.id,t.reuseFrom])));
  const federations=[...definitions.values()].filter(d=>d.members);
  for(const group of federations){
    if(index.entities.some(e=>e.entityId===group.id)||group.members.some(id=>!affected.has(id)))
      throw Error('Expected new federation with reviewed members '+group.id);
    affected.add(group.id);
  }
  const fresh=new Map();
  for(const id of affected){
    if(!periods.has(id))throw Error('Missing territory '+id);
    if(index.entities.some(e=>e.entityId===id))continue;
    if(!definitions.has(id))throw Error('Missing new identity '+id);
    fresh.set(id,createTerritory(definitions.get(id)));
    index.entities.push({entityId:id,coverage:[],geometryRefs:[]});
  }
  const mergers=new Map(batches.flatMap(b=>b.territories.filter(t=>t.predecessor).map(t=>[t.id,t.predecessor])));
  for(const prior of mergers.values())if(periods.has(prior))throw Error('Predecessor still active');
  const registry=registerTerritories(index,[...fresh.keys()].map(id=>definitions.get(id)),readSource,mergers);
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
    if(mergers.has(entry.entityId)){
      const prior=previous.entities.find(e=>e.entityId===mergers.get(entry.entityId));
      joinEarlierRegime(descriptor,JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(prior,read))));
    }
    const definition=definitions.get(entry.entityId);
    const period=definition?.parentPeriod;
    if(affected.has(entry.entityId)){
      if(definition?.code&&descriptor.timelineRecords.geometryBindings.length&&definition.parents)
        completeDatedCoverage(descriptor,timeline,definition,index.countryObjects);
      else bindTerritories(descriptor,timeline,period?undefined:definition,donors.get(entry.entityId));
    }
    if(period){
      // Existing colonies retain their dated names, flags, lifetimes and source bindings.
      const {start,end,notes,urls}=definition;
      const {parentId,previousParent}=period;
      if(!affected.has(entry.entityId)||fresh.has(entry.entityId)||!notes||!urls?.length||
        Object.keys(definition).some(k=>!['id','start','end','notes','urls','parentPeriod'].includes(k))||
        !start||!end||startDay(start)!==start||startDay(end)!==end||start>end||
        !parentId||parentId===entry.entityId||typeof previousParent!=='string'||previousParent===parentId||
        !index.entities.some(e=>e.entityId===parentId))
        throw Error('Invalid reviewed parent period '+entry.entityId);
      splitParentPeriod(descriptor,start,end,previousParent,parentId);
      const props=descriptor.identity.properties;
      props.notes=[props.notes,notes,...urls].filter(Boolean).join('\n');
    }
    if(fresh.has(entry.entityId)&&(definition.parents||definition.members))
      bindPoliticalHistory(descriptor,definition);
    if(fresh.has(entry.entityId)&&definition.flags)bindReviewedHistory(descriptor,definition);
    const reviewed=histories.get(entry.entityId);
    if(reviewed){
      bindReviewedHistory(descriptor,reviewed);
      if(reviewed.names)bindTerritories(descriptor,timeline,{names:reviewed.names});
    }
    for(const group of federations)if(group.members.includes(entry.entityId))
      bindPoliticalHistory(descriptor,group);
    const refs=new Map();
    descriptor.timelineRecords.geometryBindings=descriptor.timelineRecords.geometryBindings.flatMap(row=>splitFaceBinding(row,timeline));
    descriptor.sourceBindings=descriptor.sourceBindings.flatMap(row=>splitFaceBinding(row,timeline));
    for(const {start,end} of gaps.get(entry.entityId)??[]){
      if(timeline.some(p=>p.from<=end&&p.to>=start))throw Error('Still mapped inside partition '+entry.entityId);
      // Only remove the reviewed slice. Political history covers the whole interval.
      for(const rows of [descriptor.timelineRecords.geometryBindings,descriptor.sourceBindings]){
        const i=rows.findIndex(r=>r.validFrom===start&&r.validTo===end);
        if(i<0)throw Error('Changed partition dates '+entry.entityId);
        rows.splice(i,1);
      }
    }
    entry.coverage=descriptor.timelineRecords.geometryBindings.map(({validFrom,validTo})=>({validFrom,validTo}));
    for(const rows of [descriptor.timelineRecords.geometryBindings,descriptor.sourceBindings]){
      for(const row of rows){
        const from=startDay(row.validFrom),to=row.validTo??lastDay;
        const active=timeline.find(p=>p.from<=from&&p.to>=to);
        if(!active)throw Error('Uncovered face interval '+entry.entityId+' '+from+' '+to);
        const {faces,ref}=active;
        // A pure boundary edit preserves ownership and reviewed bindings.
        // The reference binds all input edges at this date. Do not rebuild
        // other periods just because the same owner appears in them.
        const existing=originalAssets?.get(ref.id);
        if(existing&&existing.version===ref.version)assets.set(ref.id,existing);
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
    // A changed outline can give the whole country a new reference even
    // when the small reviewed face was untouched. Check final, joined rows.
    const display=data.displayMetadata;
    if(display)for(const group of [display.displayZeroWidthLoopFills,display.displayBorrowedNativeTriangleFills,
      display.displayOwnerMeshInclusions,display.displayOwnerMeshExclusions]){
      for(const review of group??[]){
        if(review.owner!==entry.entityId)continue;
        for(const {from,to,ref} of review.periods){
          const bound=(a,b,r)=>descriptor.timelineRecords.geometryBindings.some(row=>startDay(row.validFrom)===a&&
            (row.validTo??lastDay)===b&&row.geometryRef.id===r.id&&row.geometryRef.version===r.version);
          if(bound(from,to,ref))continue;
          // An exclusion on the discarded side of an authenticated display
          // join stays attached to its original face. Never transfer it to
          // the selected outline, which must already omit that face.
          if(group===display.displayOwnerMeshExclusions&&descriptor.timelineRecords.geometryBindings.some(row=>{
            const a=startDay(row.validFrom),b=row.validTo??lastDay;
            if(a>from||b<to)return false;
            const active=timeline.filter(p=>p.from<=b&&p.to>=a);
            if(active.length<2||!active.some(p=>p.from===from&&p.to===to&&p.ref.id===ref.id&&
              p.ref.version===ref.version&&p.faces.includes(review.face)))return false;
            const selected=resolveDisplayPeriod(data,active,entry.entityId,a,b,row.geometryRef,outline);
            return selected&&!selected.period.faces.includes(review.face);
          }))continue;
          throw Error('Stale reviewed display binding '+entry.entityId+' '+review.face+' '+from);
        }
      }
    }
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
  finalizeBuiltinWorldFiles(index,files,{previousIndex:previous,faceEdition:true,deferIndex});
  if(affected.size)validateTerritoryDates(index,affected,assets);
  validateBuiltinReadIndex(index);
  const retained=new Set(builtinCountryAssets(index).map(s=>s.file));
  return {files,registry,index,removed:builtinCountryAssets(previous).filter(s=>!retained.has(s.file)),count:changed.length};
}
