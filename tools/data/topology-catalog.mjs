import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods,lastDay,startDay,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles} from './builtin-country-bytes.mjs';

// Core admits immutable, byte-checked resources. Only their digest and size
// live in the catalog. The viewer projects coordinates from its signed runs.
export function topologyCatalog(data,read){
  const previous=JSON.parse(read('index.json')),index=structuredClone(previous);
  const periods=facePeriods(data),assets=new Map(),files=new Map(),changed=[];
  const {outline}=createFaceOutlines(data,new Map(data.shared.links));
  for(const entry of index.entities){
    const timeline=periods.get(entry.entityId);
    if(!timeline&&entry.geometryRefs.length)throw Error('Missing face owner '+entry.entityId);
    if(!timeline)continue;
    const descriptor=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,read)));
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
  index.geometryAssets=[...assets.values()];
  encodeBuiltinCountries(index,changed,files);
  finalizeBuiltinWorldFiles(index,files,{previousIndex:previous,faceEdition:true});
  validateBuiltinReadIndex(index);
  const retained=new Set(builtinCountryAssets(index).map(s=>s.file));
  return {files,removed:builtinCountryAssets(previous).filter(s=>!retained.has(s.file)),count:changed.length};
}
