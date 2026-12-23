import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods,lastDay,startDay,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles,coalesceBuiltinGeometryPeriods} from './builtin-country-bytes.mjs';

// Core admits immutable, byte-checked resources. Only their digest and size
// live in the catalog. The viewer projects coordinates from its signed runs.
function bindTerritories(descriptor,timeline,definition){
  const id=descriptor.entityId,records=descriptor.timelineRecords,props=descriptor.identity.properties;
  if(records.geometryBindings.length&&!definition){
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
    if(records.lifetimes.length>1||records.propertyBindings.length>1||records.parentRelations.length>1||
      records.parentRelations.some(r=>r.parentId)||records.propertyBindings.some(r=>r.property!=='name')||
      records.lifetimes.some(r=>start>r.validFrom||!r.validTo||end<r.validTo))throw Error('Cannot replace independent history '+id);
    props.notes=notes;
    h.lifetime=span;
    h.sourceInfo={sourceId:id+'-history',title:notes,urls:[...new Set([...(h.sourceInfo?.urls??[]),...urls])]};
    records.lifetimes=[record('lifetimes',0,span)];
    records.propertyBindings=[{...record('names',0,span),property:'name',value:{name:props.name,nameExplicit:true,names:meta.nameDetails}}];
    records.parentRelations=[];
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


// A reviewed display-only equivalence may retain a more detailed reference
// without altering dated canonical face ownership or individual source rows.
// All dates and content hashes are explicit; stale or overlapping approvals fail.
export function applyReviewedDisplayCoalescences(descriptor,assets,approvals,used){
  if(!Array.isArray(approvals))throw Error('Invalid reviewed display coalescences');
  for(const [i,approval] of approvals.entries()){
    if(approval?.owner!==descriptor.entityId)continue;
    const {left,right,preferred,reason}=approval;
    if(!left||!right||!reason||!['left','right'].includes(preferred)||used.has(i))
      throw Error('Invalid reviewed display coalescence '+descriptor.entityId);
    const rows=descriptor.timelineRecords.geometryBindings;
    function match(side){
      const found=rows.filter(r=>r.validFrom===side.from&&r.validTo===side.to&&
        r.geometryRef.id===side.ref.id&&r.geometryRef.version===side.ref.version);
      const asset=assets.get(side.ref.id);
      if(found.length!==1||asset?.contentSha256!==side.contentSha256||asset.version!==side.ref.version)
        throw Error('Stale reviewed display coalescence '+descriptor.entityId+' '+side.from);
      return found[0];
    }
    const a=match(left),b=match(right),selected=structuredClone(preferred==='left'?a.geometryRef:b.geometryRef);
    const merged=coalesceBuiltinGeometryPeriods(descriptor,[{left:a.id,right:b.id}],(l,r)=>
      l.id===left.ref.id&&l.version===left.ref.version&&r.id===right.ref.id&&r.version===right.ref.version);
    const row=merged.timelineRecords.geometryBindings.find(r=>r.id===a.id);
    row.geometryRef=selected;
    descriptor.timelineRecords.geometryBindings=merged.timelineRecords.geometryBindings;
    used.add(i);
  }
}

export function topologyCatalog(data,read,batches=[]){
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
  for(const entry of index.entities){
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
  return {files,removed:builtinCountryAssets(previous).filter(s=>!retained.has(s.file)),count:changed.length};
}
