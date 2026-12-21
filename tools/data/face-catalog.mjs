import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {encodeArcBlock} from '../../src/data/polygon-coordinate-block.js';
import {boundaryArcPackPath,boundaryRecipePath,BOUNDARY_ARC_PACK_BYTES,BOUNDARY_ARC_POINTS} from '../../src/data/builtin-boundary-arcs.js';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods,facePrefix,worldPrefix,startDay,lastDay,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles} from './builtin-country-bytes.mjs';
import {createBuiltinGeometryReader,sameBuiltinGeometryCoordinates} from './builtin-geometry-bytes.mjs';
import {factorBuiltinBoundaryArcs} from './builtin-boundary-arc-storage.mjs';
import {packLibraryGzip} from './library-archive.mjs';
import {modernShapes} from './modern-boundary-freeze.mjs';
import {exactBoundaryPartition} from './face-parity.mjs';
import {caspianCorrection,correctCaspian} from './lsib-caspian.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const key=r=>JSON.stringify([r.id,r.version]);

// Existing export readers understand directed slices of immutable arc packs.
// Emit only shared coordinates and indices, never one coordinate file per date.
function packOutlines(arcs,outputs,files){
  function write(path,raw){
    const bytes=packLibraryGzip(Buffer.from(raw)),sha256=hash(bytes),file=path(sha256);
    files.set(file,bytes);
    return {file,sha256,compressedBytes:bytes.length,encoding:'gzip',decodedBytes:raw.length};
  }
  let batch=[],size=12;
  function flush(){
    if(!batch.length)return;
    const spec=write(boundaryArcPackPath,encodeArcBlock(batch.map(a=>a.path)));
    batch.forEach((a,i)=>Object.assign(a,{spec,i}));
    batch=[];size=12;
  }
  const used=new Set(outputs.flatMap(({outline})=>outline.polygons.flat(2).map(Math.abs)));
  const spans=arcs.map((path,index)=>{
    if(!used.has(index+1))return [];
    const parts=[];
    for(let i=0;i<path.length-1;i+=BOUNDARY_ARC_POINTS-1){
      const part={path:path.slice(i,i+BOUNDARY_ARC_POINTS)},bytes=1+24*part.path.length;
      if(size+bytes>BOUNDARY_ARC_PACK_BYTES)flush();
      batch.push(part);parts.push(part);size+=bytes;
    }
    return parts;
  });
  flush();
  const reader=createBuiltinGeometryReader(file=>files.get(file));
  return outputs.map(({ref,outline})=>{
    const packs=new Map();
    const polygons=outline.polygons.map(p=>p.map(r=>r.flatMap(signed=>{
      const slices=spans[Math.abs(signed)-1];
      return (signed>0?slices:slices.slice().reverse()).map(({path,spec,i})=>{
        if(!packs.has(spec))packs.set(spec,packs.size);
        return [packs.get(spec),i,signed>0?0:path.length-1,signed>0?path.length-1:0];
      });
    })));
    const arcPacks=[...packs.keys()];
    const recipe=Buffer.from(JSON.stringify({schemaVersion:1,trailingNewline:false,
      packs:arcPacks.map(p=>p.sha256),polygons}));
    const bytes=Buffer.from(JSON.stringify(outline.geometry));
    const asset={...ref,...write(boundaryRecipePath,recipe),type:'MultiPolygon',
      recipeBytes:recipe.length,decodedBytes:bytes.length,contentSha256:hash(bytes),arcPacks};
    reader(asset);
    return asset;
  });
}

export function buildFaceCatalog(data,read){
  const prefix=data.parent==='world'?worldPrefix:facePrefix;
  const previous=JSON.parse(read('index.json')),index=structuredClone(previous);
  const original=modernShapes(previous),periods=facePeriods(data);
  const prior=new Map(previous.geometryAssets.map(a=>[key(a),a]));
  const files=new Map(),changed=[],outputs=new Map();
  const modernOwners=[],decode=createBuiltinGeometryReader(read);
  const {arcs,outline}=createFaceOutlines(data);
  for(const entry of index.entities){
    const timeline=periods.get(entry.entityId);
    if(!timeline)continue;
    const descriptor=JSON.parse(gunzipSync(readBuiltinCountryStoredBytes(entry,read)));
    const bindings=descriptor.timelineRecords.geometryBindings;
    const split=rows=>rows.flatMap(row=>splitFaceBinding(row,timeline));
    const updated=split(bindings),sources=split(descriptor.sourceBindings);
    // Source attribution may retain a shorter historical interval than
    // the display timeline (e.g. the 1995 Caspian review). Keep both.
    const refs=new Map([...updated,...sources].map(b=>[key(b.geometryRef),b.geometryRef]));
    for(const {ref,from,to,faces} of [...timeline].sort((a,b)=>Number(b.to===lastDay)-Number(a.to===lastDay))){
      if(!refs.has(key(ref)))throw Error('Missing catalog period '+entry.entityId+' '+from);
      if(!prior.has(key(ref))&&!outputs.has(key(ref))){
        const shape=outline({faces,day:from});
        if(to===lastDay){
          // Keep the export's original winding, start point and byte digest.
          // New topology junctions must partition the exact original edges.
          const current=bindings.find(row=>!row.validTo);
          const asset=current&&prior.get(key(current.geometryRef));
          let source=asset&&JSON.parse(decode(asset));
          const correction=['KAZ','TKM'].includes(entry.entityId)&&asset?.id.startsWith('historical-world:')&&
            JSON.stringify(data.caspian)===JSON.stringify(caspianCorrection);
          if(correction)source=correctCaspian(source,entry.entityId,asset.contentSha256,true);
          if(!source||(!sameBuiltinGeometryCoordinates(source,shape.geometry)&&!exactBoundaryPartition(source,data,faces,from)))
            throw Error('Modern boundary requires review '+entry.entityId);
          let recipe={...asset,...ref};
          if(correction){
            const raw=Buffer.from(JSON.stringify(source)+'\n'),stored=packLibraryGzip(raw),sha256=hash(stored);
            const file='geometries/sha256-'+sha256+'.json.gz';
            files.set(file,stored);
            recipe={...ref,type:source.type,file,encoding:'gzip',sha256,compressedBytes:stored.length,decodedBytes:raw.length,contentSha256:hash(raw)};
            original.set(entry.entityId,recipe.contentSha256);
          }
          index.geometryAssets.push(recipe);
          prior.set(key(ref),recipe);
          if(!recipe.arcPacks)modernOwners.push(entry.entityId);
        }else outputs.set(key(ref),{ref,outline:shape});
      }
      if(!updated.some(b=>b.geometryRef.id===ref.id&&startDay(b.validFrom)<=from&&(b.validTo??lastDay)>=from)||
         !updated.some(b=>b.geometryRef.id===ref.id&&startDay(b.validFrom)<=to&&(b.validTo??lastDay)>=to))
        throw Error('Incomplete face coverage '+entry.entityId+' '+from);
    }
    for(const row of [...updated,...sources]){
      const ref=row.geometryRef;
      if(ref.id.startsWith(prefix)&&!timeline.some(p=>p.ref.id===ref.id&&p.from<=startDay(row.validFrom)&&p.to>=(row.validTo??lastDay)))
        throw Error('Stale territorial face interval '+entry.entityId);
    }
    const reviews=new Map();
    for(const batch of data.decisions?.batches??[])for(const {from,to,claims,ids,reason} of batch.decisions){
      if(!claims.includes(entry.entityId))continue;
      const group=JSON.stringify([from,to,claims,ids,reason]);
      if(!reviews.has(group))reviews.set(group,{from,to,claims,ids,reason,count:0});
      reviews.get(group).count++;
    }
    if(JSON.stringify(updated)===JSON.stringify(bindings)&&JSON.stringify(sources)===JSON.stringify(descriptor.sourceBindings)
      &&JSON.stringify([...refs.values()])===JSON.stringify(descriptor.geometryRefs)
      &&JSON.stringify([...reviews.values()])===JSON.stringify(descriptor.identity.properties.metadata?.territorialReviews??[]))continue;
    descriptor.timelineRecords.geometryBindings=updated;
    descriptor.sourceBindings=sources;
    if(reviews.size){
      const metadata=descriptor.identity.properties.metadata??={};
      metadata.territorialReviews=[...reviews.values()];
      const display=new Set(bindings.map(b=>key(b.geometryRef)));
      const attribution=entry.geometryRefs.filter(r=>!display.has(key(r))&&r.id.startsWith('historical-world:'))
        .map(r=>({contentSha256:prior.get(key(r)).contentSha256,revision:data.decisions.batches.at(-1).base}));
      if(attribution.length)metadata.sourceOnlyDigests=attribution;
    }
    const history=descriptor.identity.properties.metadata?.historicalTimeline;
    if(history)history.geometryBindings=structuredClone(sources);
    descriptor.geometryRefs=[...refs.values()];
    entry.coverage=updated.map(({validFrom,validTo})=>({validFrom,validTo}));
    changed.push(descriptor);
  }
  if(!changed.length)return {files,removed:[],count:0};
  if(outputs.size)index.geometryAssets.push(...packOutlines(arcs,[...outputs.values()],files));
  encodeBuiltinCountries(index,changed,files);
  if(modernOwners.length)factorBuiltinBoundaryArcs({index,previousIndex:previous,entityIds:modernOwners,files,read});
  finalizeBuiltinWorldFiles(index,files,{previousIndex:previous,faceEdition:true});
  validateBuiltinReadIndex(index);
  const live=new Set(index.geometryAssets.map(key));
  for(const descriptor of changed)for(const row of descriptor.sourceBindings){
    if(!live.has(key(row.geometryRef)))throw Error('Missing territorial source attribution '+descriptor.entityId);
  }
  const modern=modernShapes(index);
  if(modern.size!==original.size||[...original].some(([id,d])=>modern.get(id)!==d))
    throw Error('Modern territory changed during face conversion '+[...original].filter(([id,d])=>modern.get(id)!==d).map(([id])=>id));
  const retained=new Set(builtinCountryAssets(index).map(s=>s.file));
  const removed=builtinCountryAssets(previous).filter(s=>!retained.has(s.file));
  return {files,removed,count:changed.length,created:outputs.size};
}
