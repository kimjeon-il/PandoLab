import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {encodeArcBlock} from '../../src/data/polygon-coordinate-block.js';
import {boundaryArcPackPath,boundaryRecipePath,BOUNDARY_ARC_PACK_BYTES,BOUNDARY_ARC_POINTS} from '../../src/data/builtin-boundary-arcs.js';
import {builtinCountryAssets,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods,facePrefix,worldPrefix,startDay,lastDay,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {readBuiltinCountryStoredBytes,encodeBuiltinCountries,finalizeBuiltinWorldFiles} from './builtin-country-bytes.mjs';
import {createBuiltinGeometryReader} from './builtin-geometry-bytes.mjs';
import {packLibraryGzip} from './library-archive.mjs';
import {modernShapes} from './modern-boundary-freeze.mjs';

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
  const spans=arcs.map(path=>{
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
    for(const {ref,from,to,faces} of timeline){
      if(!refs.has(key(ref)))throw Error('Missing catalog period '+entry.entityId+' '+from);
      if(!prior.has(key(ref))&&!outputs.has(key(ref)))
        outputs.set(key(ref),{ref,outline:outline({faces,day:from})});
      if(!updated.some(b=>b.geometryRef.id===ref.id&&startDay(b.validFrom)<=from&&(b.validTo??lastDay)>=from)||
         !updated.some(b=>b.geometryRef.id===ref.id&&startDay(b.validFrom)<=to&&(b.validTo??lastDay)>=to))
        throw Error('Incomplete face coverage '+entry.entityId+' '+from);
    }
    for(const row of [...updated,...sources]){
      const ref=row.geometryRef;
      if(ref.id.startsWith(prefix)&&!timeline.some(p=>p.ref.id===ref.id&&p.from<=startDay(row.validFrom)&&p.to>=(row.validTo??lastDay)))
        throw Error('Stale territorial face interval '+entry.entityId);
    }
    if(JSON.stringify(updated)===JSON.stringify(bindings)&&JSON.stringify(sources)===JSON.stringify(descriptor.sourceBindings)
      &&JSON.stringify([...refs.values()])===JSON.stringify(descriptor.geometryRefs))continue;
    descriptor.timelineRecords.geometryBindings=updated;
    descriptor.sourceBindings=sources;
    const history=descriptor.identity.properties.metadata?.historicalTimeline;
    if(history)history.geometryBindings=structuredClone(sources);
    descriptor.geometryRefs=[...refs.values()];
    entry.coverage=updated.map(({validFrom,validTo})=>({validFrom,validTo}));
    changed.push(descriptor);
  }
  if(!changed.length)return {files,removed:[],count:0};
  index.geometryAssets.push(...packOutlines(arcs,[...outputs.values()],files));
  encodeBuiltinCountries(index,changed,files);
  finalizeBuiltinWorldFiles(index,files,{previousIndex:previous,faceEdition:true});
  validateBuiltinReadIndex(index);
  const live=new Set(index.geometryAssets.map(key));
  for(const descriptor of changed)for(const row of descriptor.sourceBindings){
    if(!live.has(key(row.geometryRef)))throw Error('Missing territorial source attribution '+descriptor.entityId);
  }
  const modern=modernShapes(index);
  if(modern.size!==original.size||[...original].some(([id,d])=>modern.get(id)!==d))
    throw Error('Modern territory changed during face conversion');
  const retained=new Set(builtinCountryAssets(index).map(s=>s.file));
  const removed=builtinCountryAssets(previous).filter(s=>!retained.has(s.file));
  return {files,removed,count:changed.length,created:outputs.size};
}
