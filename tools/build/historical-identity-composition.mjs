import { temporalIntervalsOverlap } from '../../src/document/temporal.js';
import policy from '../../config/historical-territorial-continuations.json' with {type:'json'};

const cmp=(a,b)=>(a.validFrom??'').localeCompare(b.validFrom??'','en')||(a.validTo??'~').localeCompare(b.validTo??'~','en');
const clock=[ 'lifetimes','geometryBindings','parentRelations','propertyBindings' ];
const dateText=x=>/^\d{4}-\d{2}-\d{2}$/.test(x||'');
const day=(value,n)=>new Date(Date.parse(value+'T00:00:00Z')+n*864e5).toISOString().slice(0,10);
const key=r=>JSON.stringify([r.id,r.version]);
const uniq=(input,get)=>[...new Map(input.map(row=>[get(row),row])).values()];
const intervals=rows=>structuredClone(rows.map(({validFrom,validTo})=>({validFrom,validTo})));

export function historicalContinuationRecipients() {
 if(policy.schemaVersion!==1||!Array.isArray(policy.groups))throw Error('Invalid territory continuation policy');
 const all=new Set(), map=new Map();
 for(const {target,predecessors} of policy.groups){
  if(typeof target!=='string'||!Array.isArray(predecessors)||!predecessors.length)throw Error('Invalid historical continuation');
  for(const id of [target,...predecessors]){
   if(typeof id!=='string'||!id||all.has(id))throw Error('Repeated historical continuation ID: '+id);
   all.add(id);
  }
  map.set(target,predecessors);
 }
 return map;
}

function flagGaps(c) {
 const result=[], style=c.identity.properties.metadata;
 const flags=c.timelineRecords.propertyBindings.filter(row=>row.property==='flag').sort(cmp);
 for(const life of c.timelineRecords.lifetimes){
  let start=life.validFrom;
  if(!dateText(start)||!dateText(life.validTo))throw Error('A historical source must have complete day-precision dates: '+c.entityId);
  const add=(from,to)=>{
   if(from>to)return;
   const uri=style.flagDataUrl;
   if(uri!=null&&typeof uri!=='string')throw Error('Unknown historical flag source: '+c.entityId);
   if(uri&&!/^data:image\/svg\+xml;base64,/.test(uri))throw Error('Historical flag must be a verified embedded asset: '+c.entityId);
   result.push({id:'historical-world:continuation-flag:'+c.entityId+':'+from,objectRef:{domain:'territorial',id:c.entityId},validFrom:from,validTo:to,
    property:'flag',value:{policy:uri?'embedded':'none',embeddedDataUrl:uri||'',defaultCountryId:'',defaultFlagDataUrl:null}});
  };
  for(const f of flags.filter(row=>temporalIntervalsOverlap(row,life))){
   const from=f.validFrom&&f.validFrom>life.validFrom?f.validFrom:life.validFrom;
   const to=f.validTo&&f.validTo<life.validTo?f.validTo:life.validTo;
   if(start<from)add(start,day(from,-1));
   start=day(to,1);
  }
  add(start,life.validTo);
 }
 return result;
}

/** Combine display identities, not states' legal succession, sovereignty, or shape ownership. */
export function composeHistoricalTerritories(index, countries, selectedRecipients=[...historicalContinuationRecipients().keys()]) {
 const cfg=historicalContinuationRecipients(), byId=new Map(countries.map(c=>[c.entityId,c]));
 const active=new Map(selectedRecipients.filter(target=>{
  if(!cfg.has(target))throw Error('Unapproved historical continuation: '+target);
  return byId.has(target)||cfg.get(target).some(id=>byId.has(id));
 }).map(target=>[target,cfg.get(target)]));
 const aliases=new Map([...active].flatMap(([s,ids])=>ids.map(id=>[id,s])));
 const idxEntries=new Map(index.entities.map(row=>[row.entityId,row]));
 const idSources=new Map(index.sourceIdentities.map(row=>[row.projectEntityId,row]));
 for(const [target,predecessors] of active){
  const recipient=byId.get(target), ids=[...predecessors,target];
  const source=predecessors.map(id=>byId.get(id));
  if(!recipient||source.some(x=>!x)||ids.some(id=>!idxEntries.has(id)))
   throw Error('Incomplete historical continuation: '+target);
  for(const [i,c] of [recipient,...source].entries()){
   if(i&&c.schemaVersion!==recipient.schemaVersion)throw Error('Mismatched descriptor families');
   for(const other of [recipient,...source].slice(i+1))for(const interval of c.timelineRecords.lifetimes)
    if(other.timelineRecords.lifetimes.some(r=>temporalIntervalsOverlap(r,interval)))throw Error('Overlapping historical continuations: '+target);
  }
  const histories=[...source,recipient].map(row=>row.identity.properties.metadata.historicalTimeline);
  const mappedCount=ids.filter(id=>idSources.has(id)).length;
  if(mappedCount!==0&&mappedCount!==ids.length)throw Error('Mixed standalone and archive-mapped sources: '+target);
  const newSourceIds=uniq(ids.flatMap(id=>idSources.get(id)?.sourceEntityIds??[id]),x=>x).sort();
  const sourceIdTarget=idSources.get(target);
  // Id and dates stay as evidence on the property rows; only their owner changes.
  const rehome=row=>({...row,objectRef:{...row.objectRef,id:target}});
  for(const c of source){
   const t=c.timelineRecords;
   if(!t.propertyBindings.some(q=>q.property==='name'))throw Error('Historical edition lacks a dated name: '+c.entityId);
   for(const name of clock)recipient.timelineRecords[name].push(...t[name].map(rehome));
   recipient.timelineRecords.propertyBindings.push(...flagGaps(c).map(rehome));
   if(policy.keepPredecessorColorFor.includes(c.entityId)&&c.identity.properties.metadata?.defaultColor){
    const color=c.identity.properties.metadata.defaultColor;
    if(!/^#[0-9a-f]{6}$/i.test(color)||t.propertyBindings.some(q=>q.property==='color'))
     throw Error('Ambiguous historical color: '+c.entityId);
    for(const {validFrom,validTo} of t.lifetimes)recipient.timelineRecords.propertyBindings.push({
     id:'historical-world:continuation-color:'+c.entityId+':'+validFrom,
     objectRef:{domain:'territorial',id:target},validFrom,validTo,property:'color',
     value:{color:Number.parseInt(color.slice(1),16),explicitColor:true}});
   }
   recipient.sourceBindings.push(...c.sourceBindings.map(rehome));
  }
  for(const name of clock)recipient.timelineRecords[name].sort(cmp);
  recipient.sourceBindings.sort(cmp);
  const field=recipient.schemaVersion===3?'geometryRefs':'geometries';
  recipient[field]=uniq([...source.flatMap(c=>c[field]),...recipient[field]],key);
  const meta=recipient.identity.properties.metadata.historicalTimeline;
  meta.sourceEntityIds=newSourceIds;
  meta.lifetime=intervals(recipient.timelineRecords.lifetimes);
  meta.geometryVersions=uniq(histories.flatMap(t=>t.geometryVersions),q=>q.versionId);
  meta.geometryBindings=structuredClone(recipient.sourceBindings);
  meta.continuedFrom=source.map(c=>({entityId:c.entityId,
   sourceInfo:structuredClone(c.identity.properties.metadata.historicalTimeline.sourceInfo??{}),
   notes:c.identity.properties.notes||''}));
  const entry=idxEntries.get(target);
  entry.coverage=ids.flatMap(id=>idxEntries.get(id).coverage).sort(cmp);
  if(sourceIdTarget)sourceIdTarget.sourceEntityIds=newSourceIds;
 }
 for(const c of countries){
  if(aliases.has(c.entityId))continue;
  for(const row of c.timelineRecords.parentRelations)
   if(aliases.has(row.parentId))row.parentId=aliases.get(row.parentId);
 }
 index.entities=index.entities.filter(row=>!aliases.has(row.entityId));
 index.sourceIdentities=index.sourceIdentities.filter(row=>!aliases.has(row.projectEntityId));
 return {countries:countries.filter(row=>!aliases.has(row.entityId)),aliases};
}

export function remapContinuationAdjustments(adjustments,aliases){
 return adjustments.map(row=>({...row,entityId:aliases.get(row.entityId)||row.entityId,
  relatedIds:row.relatedIds.map(id=>aliases.get(id)||id)}));
}

