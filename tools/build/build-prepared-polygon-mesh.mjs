import {writeLibraryOutput} from "../data/library-runtime.mjs";
import { createHash } from 'node:crypto';
import { sharedSourceManifest } from "./package-shared-core-assets.mjs";
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {builtinCountryAssets} from "../../src/data/builtin-country-files.js";
import {readBuiltinCountry} from "../data/builtin-country-bytes.mjs";
import "../../src/rendering/workers/polygon-mesh-core.js";
import { decodePolygonMesh, encodePolygonMesh, POLYGON_MESH_FORMAT_VERSION } from "../../src/rendering/polygon-mesh-codec.js";
import "./load-spherical-core.mjs";
import "../../assets/js-vendor/polygon-clipping.min.js";
import { createCanonicalGeometryVersionStore as createGeometryVersionStore } from "../../src/geometry/geometry-version-store.js";
import {parseTemporal,temporalContains,temporalMonthEnd,shiftTemporalMonth} from "../../src/document/temporal.js";
import { resolveWorld } from "../../src/document/timeline-resolver.js";
import { createTerritorialScopeResolver } from "../../src/document/territorial-scope.js";
import {assembleBuiltinWorld,selectBuiltinCountries} from "../../src/data/builtin-world-loader.js";
import {resolvePhysicalWaterObjects,composePhysicalWaterGeometry} from "../../src/data/physical-water-model.js";
import {decodePhysicalResource,applyPhysicalLandPatch,selectPhysicalLandAsset} from '../../src/data/physical-land-patch.js';
import {regionalLandLayout} from '../../src/data/map-project-manifest.js';
import {applyPreparedMeshDelta,preparedMeshDeltaLayout} from '../../src/data/prepared-mesh-delta.js';
import {builtinSubunitId} from "../../src/document/territorial-display-identity.js";
import {decodeTerritorialSource} from '../data/territorial-source-codec.mjs';
import {territorialSourceLayout} from '../../src/data/territorial-source-format.js';
import {loadBuiltinDisplayPolicy} from "../gis/builtin-display-policy.mjs";
import {timelineObjectKey} from "../../src/document/timeline-records.js";
import {readProjectGenerationContext} from './project-generation-context.mjs';

const defaultRoot=fileURLToPath(new URL("../../",import.meta.url));
function buildPreparedPolygonMeshes({root=defaultRoot,physicalMonth=null,countryIds=null,countryMonths=null,projectId=null,write=writeLibraryOutput,sourceIdentity=sharedSourceManifest}={}) {
if((countryIds===null)!==(countryMonths===null))throw Error('Countries and query months must be supplied together.');
if(countryIds!==null&&(!Array.isArray(countryIds)||!countryIds.length||new Set(countryIds).size!==countryIds.length||countryIds.some(id=>typeof id!=='string'||!id.trim()||id!==id.trim())||!Array.isArray(countryMonths)||!countryMonths.length||countryMonths.some(month=>parseTemporal(month,{nullable:false}).precision!=='month')||physicalMonth!==null))throw Error('Explicit unique countries and query months are required for scoped meshes.');
const append=physicalMonth!==null||countryIds!==null;
if(physicalMonth!==null&&(!physicalMonth||parseTemporal(physicalMonth,{nullable:false}).precision!=='month'))throw Error('A physical query month is required.');
const project=projectId===null?null:readProjectGenerationContext({root,projectId});
const catalog=(role,fallback)=>project?.catalogs[role]||fallback;
const generationInput=(role,fallback)=>project?.source(role)||fallback;
const destination=dirname(catalog('preparedMeshes','assets/data/prepared-polygons/generated/v2/manifest.json'));
const indexPath=catalog('territorial','assets/data/builtin-world/generated/v1/index.json');
const indexRoot=dirname(indexPath);
const sourceIndexPath=generationInput('territorialSourceIndex','assets/data/territorial-entities/generated/v2/index.json');
const physicalManifestPath=catalog('physicalLand','assets/data/physical-land/v1/manifest.json');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(file.endsWith('.gz') ? gunzipSync(readFileSync(resolve(root, file))) : readFileSync(resolve(root, file), 'utf8'));
const geometries = new Map(), inputHashes = {};
function collect(value) {
  if (!value || typeof value !== 'object') return;
  if (['Polygon', 'MultiPolygon'].includes(value.type) && Array.isArray(value.coordinates)) {
    const digest = sha256(JSON.stringify([value.type, value.coordinates]));
    geometries.set(digest, value);
    return;
  }
  Object.values(value).forEach(collect);
}
function source(file,entry=null) {
  if (inputHashes[file]) return;
  inputHashes[file] = sha256(readFileSync(resolve(root,file)));
  const payload=readJson(file);
  if(entry?.storageLayout===territorialSourceLayout){
    collect(decodeTerritorialSource(payload,relative=>{
      const target='assets/data/territorial-entities/source/'+relative;
      const bytes=readFileSync(resolve(root,target));inputHashes[target]=sha256(bytes);
      return bytes;
    }));
  }else collect(payload);
}
const physicalInputs=new Map();
function readPhysicalAsset(spec){
 if(physicalInputs.has(spec.url))return physicalInputs.get(spec.url);
 const raw=readFileSync(resolve(root,spec.url));
 if(raw.length!==spec.compressedBytes||sha256(raw)!==spec.sha256)throw Error('Physical source identity mismatch: '+spec.url);
 inputHashes[spec.url]=sha256(raw);const value=decodePhysicalResource(spec,spec.encoding==='gzip'?gunzipSync(raw):raw);physicalInputs.set(spec.url,value);return value;
}
function readPhysicalLand(spec){
 if(spec.storageLayout===undefined)return readPhysicalAsset(spec);
 if(spec.storageLayout!==regionalLandLayout||!spec.base||spec.base.storageLayout!==undefined||!spec.replacement)throw Error('Invalid regional physical source');
 const base=readPhysicalAsset(spec.base),patch=readPhysicalAsset(spec.replacement),geometry=applyPhysicalLandPatch(base,patch);
 if(sha256(JSON.stringify(base))!==patch.baseContentSha256||patch.resultContentSha256!==spec.contentSha256||sha256(JSON.stringify(geometry))!==spec.contentSha256)throw Error('Regional physical source content mismatch');
 return geometry;
}
const precisionDiscards=[],seenScopes=new Set(),retiredInputs=new Set();
let currentCountryInputs=null,selectedCountryPrefixes=[];
if(physicalMonth){
 const manifestPath=physicalManifestPath,manifest=readJson(manifestPath);
 inputHashes[manifestPath]=sha256(readFileSync(resolve(root,manifestPath)));
 const selected=resolvePhysicalWaterObjects(manifest.waterObjects,physicalMonth).sort((a,b)=>timelineObjectKey(a.objectRef).localeCompare(timelineObjectKey(b.objectRef)));
 const land=selected[0]?.assets.land??manifest.asset;
 if(selected.some(row=>row.assets.land.sha256!==land.sha256))throw Error('Selected waters require one coherent land derivative.');
 const current=selectPhysicalLandAsset(manifest.asset,manifest.modernCoast,land,physicalMonth);
 if(!selected.length&&current===manifest.asset)throw Error('No dated physical context is selected for '+physicalMonth);
 collect(readPhysicalLand(current));
 if(selected.length)collect(composePhysicalWaterGeometry(selected.map(row=>readPhysicalAsset(row.assets.asset))));
}else{
const indexBytes=readFileSync(resolve(root,indexPath)),index=JSON.parse(indexBytes);
inputHashes[indexPath]=sha256(indexBytes);
if(!countryIds)collect(index);
const sourceIndexBytes=readFileSync(resolve(root,sourceIndexPath)),sourceIndex=JSON.parse(sourceIndexBytes);
const selectedIds=countryIds?new Set(countryIds):null,selections=new Map();
let effectiveIds=selectedIds;
if(selectedIds){
 inputHashes[sourceIndexPath]=sha256(sourceIndexBytes);
 currentCountryInputs=new Set(builtinCountryAssets(index).map(row=>indexRoot+'/'+row.file));
 selectedCountryPrefixes=countryIds.map(id=>indexRoot+'/countries/'+id.replaceAll(':','-')+'-sha256-');
 const selectedSources=new Set(index.sourceIdentities.filter(row=>selectedIds.has(row.projectEntityId)).flatMap(row=>row.sourceEntityIds));
 for(const entry of sourceIndex.entities)if(selectedSources.has(entry.entityId))retiredInputs.add(dirname(sourceIndexPath)+'/'+entry.file);
 const known=new Set(index.entities.map(row=>row.entityId));
 if(countryIds.some(id=>!known.has(id)))throw Error('Unknown scoped mesh country');
 const mapping=new Map(index.sourceIdentities.flatMap(row=>row.sourceEntityIds.map(id=>[id,row.projectEntityId])));
 const displayPolicy=project?readJson(generationInput('displayPolicy','')):loadBuiltinDisplayPolicy();
 if(!Array.isArray(displayPolicy.subunits))throw Error('Invalid selected project display policy');
 const subunits=new Map(displayPolicy.subunits.map(row=>[builtinSubunitId(row.sourceCountryId),row.parentId])),neighbors=new Map();
 for(const source of sourceIndex.entities){
  const child=mapping.get(source.entityId),parent=subunits.get(child)||mapping.get(source.parentEntityId)||source.parentEntityId;
  if(!child||!parent||child===parent)continue;
  for(const [a,b]of [[child,parent],[parent,child]]){if(!neighbors.has(a))neighbors.set(a,new Set());neighbors.get(a).add(b);}
 }
 effectiveIds=new Set();
 for(const month of new Set(countryMonths)){
  const wanted=selectBuiltinCountries(index,month),active=new Set(wanted.map(row=>row.entityId));selections.set(month,wanted);
  const required=new Set(countryIds.filter(id=>active.has(id))),queue=[...required];
  for(let at=0;at<queue.length;at++)for(const id of neighbors.get(queue[at])||[])
   if(active.has(id)&&!required.has(id)){required.add(id);queue.push(id);}
  const missing=[...required].filter(id=>!selectedIds.has(id));
  if(missing.length)throw Error('Scoped meshes require active parent/child closure: '+missing.join(','));
  for(const id of required)effectiveIds.add(id);
 }
 if(!effectiveIds.size)throw Error('No selected countries are active in the query months');
}
const countries=index.entities.filter(entry=>!effectiveIds||effectiveIds.has(entry.entityId)).map(entry=>{
 const country=readBuiltinCountry(entry,index,relative=>{
  const file=indexRoot+'/'+relative,bytes=readFileSync(resolve(root,file));
  inputHashes[file]=sha256(bytes);return bytes;
 });
 if(!selectedIds)collect(country);return country;
});
if(!selectedIds){
 source(generationInput('territorialCurrentWorld','assets/data/territorial-entities/generated/current-world.geojson'));
 if(project)collect(readPhysicalLand(readJson(physicalManifestPath).asset));
 else source('assets/data/physical-land/v1/geometry.json.gz');
 inputHashes[physicalManifestPath]=sha256(readFileSync(resolve(root,physicalManifestPath)));
 const physicalCatalog=readJson(physicalManifestPath);
 if(physicalCatalog.modernCoast)collect(readPhysicalLand(physicalCatalog.modernCoast.asset));
 for(const context of physicalCatalog.waterObjects?.geometries||[]){
  collect(readPhysicalLand(context.land));collect(readPhysicalAsset(context.asset));
 }
 for(const entity of sourceIndex.entities)source('assets/data/territorial-entities/generated/v2/'+entity.file,entity);
}
const months=new Set(countryMonths||[]);
if(!selectedIds)for(const country of countries)for(const row of [...country.timelineRecords.geometryBindings,...country.timelineRecords.parentRelations])
 for(const value of [row.validFrom,row.validTo])if(value)for(const offset of [-1,0,1])months.add(shiftTemporalMonth(value.slice(0,-3),offset));

for(const month of [...months].sort()){
 const wanted=selections.get(month)||selectBuiltinCountries(index,month),ids=new Set(wanted.map(row=>row.entityId));
 const active=countries.filter(country=>ids.has(country.entityId));
 const relation=country=>country.timelineRecords.parentRelations.find(row=>temporalContains(row,temporalMonthEnd(month)));
 const needed=new Set();
 if(selectedIds){
  const loaded=new Set(active.map(country=>country.entityId));
  for(const country of active){const parent=relation(country)?.parentId;if(parent&&!loaded.has(parent))throw Error('Scoped meshes require active parent/child closure: '+parent);needed.add(country.entityId);}
 }
 for(const country of active){const row=relation(country);if(row?.parentId){needed.add(country.entityId);needed.add(row.parentId);}}
 let expanded=true;
 while(expanded){expanded=false;for(const country of active)if(needed.has(country.entityId)){
  const parent=relation(country)?.parentId;if(parent&&!needed.has(parent)){needed.add(parent);expanded=true;}
 }}
 if(!needed.size)continue;
 const selected=active.filter(country=>needed.has(country.entityId));
 const signature=JSON.stringify(selected.map(country=>[country.entityId,relation(country)?.parentId,
  country.timelineRecords.geometryBindings.find(row=>temporalContains(row,temporalMonthEnd(month)))?.geometryRef]));
 if(seenScopes.has(signature))continue;seenScopes.add(signature);
 const project=assembleBuiltinWorld({...index,entities:wanted.filter(row=>needed.has(row.entityId))},selected,month);
 if(selectedIds){
  const activeRefs=new Set(project.timelineRecords.geometryBindings.filter(row=>temporalContains(row,temporalMonthEnd(month))).map(row=>JSON.stringify([row.geometryRef.id,row.geometryRef.version])));
  for(const geometry of project.geometries)if(activeRefs.has(JSON.stringify([geometry.id,geometry.version])))collect(geometry.geojson);
 }
 const archive=createGeometryVersionStore(project.geometries),world=resolveWorld(project.territorialEntities,project.timelineRecords,archive,month);
 const features=world.entities.map(row=>({...row.identity,geometry:row.geometry,properties:{...row.identity.properties,parentId:row.parentId}}));
 const byId=new Map(features.map(feature=>[feature.id,feature]));
 const scopes=createTerritorialScopeResolver({clipper:()=>globalThis.polygonClipping,
  entityRepository:{list:()=>features,get:id=>byId.get(id),descendants:id=>world.entities.filter(row=>row.identity.properties.entityKind==='general'&&row.ancestors.includes(id)).map(row=>byId.get(row.id))}});
 for(const id of new Set(world.entities.filter(row=>row.identity.properties.entityKind==='general'&&row.parentId).map(row=>row.parentId))){
  const scope=scopes.scope(id);collect(scope.extent?.geometry);collect(scope.extra?.geometry);
  if(scope.precisionDiscards.length)precisionDiscards.push({id,month,discards:scope.precisionDiscards});
 }
}
}
const engine = globalThis.PandoLabPolygonMeshCore;
const meshes = {};
const algorithmSourceSha256 = sourceIdentity(root).sourceSha256;
const oldManifestPath=resolve(root,`${destination}/manifest.json`);
const oldManifestText=existsSync(oldManifestPath)?readFileSync(oldManifestPath,'utf8'):null;
const oldManifest=oldManifestText===null?null:JSON.parse(oldManifestText);
const reusable=oldManifest?.schemaVersion===2 && oldManifest.meshFormatVersion===POLYGON_MESH_FORMAT_VERSION
  && oldManifest.algorithmVersion===engine.MESH_ALGORITHM_REVISION && oldManifest.maxEdgeDegrees===engine.MAX_RENDER_EDGE_DEGREES;
// Match the runtime's packet algorithm/precision contract. An unrelated Core
// edit (for example reference-image UI) does not change a polygon mesh.
const retainedInputs={...oldManifest?.inputHashes};
if(currentCountryInputs)for(const path of Object.keys(retainedInputs)){
 if(retiredInputs.has(path)){delete retainedInputs[path];continue;}
 if(!(path.startsWith(indexRoot+'/countries/')||path.startsWith(indexRoot+'/country-parts/'))||currentCountryInputs.has(path))continue;
 if(selectedCountryPrefixes.some(prefix=>path.startsWith(prefix)&&/^[a-f0-9]{64}\.json\.gz$/.test(path.slice(prefix.length)))){delete retainedInputs[path];continue;}
 throw Error('Scoped append has a stale country input outside the attributable selection: '+path);
}
if(append){
 if(!reusable)throw Error('Scoped append requires a prepared manifest with the current mesh algorithm and precision.');
 Object.assign(meshes,oldManifest.meshes);
}
let count = 0, bytes = 0, reused = 0;
for (const [digest, geometry] of [...geometries].sort(([a], [b]) => a.localeCompare(b))) {
  const previous=reusable?oldManifest.meshes[digest]:null;
  if(previous?.storageLayout===preparedMeshDeltaLayout){
    const readMesh=spec=>{const raw=readFileSync(resolve(root,spec.url));if(raw.length!==spec.compressedBytes||sha256(raw)!==spec.sha256)throw Error('Prepared mesh transfer mismatch');const bytes=gunzipSync(raw);if(bytes.length!==spec.decodedBytes)throw Error('Prepared mesh decoded size mismatch');return bytes;};
    const base=readMesh(previous.base),delta=readMesh(previous.replacement),array=b=>b.buffer.slice(b.byteOffset,b.byteOffset+b.length);
    if(sha256(base)!==previous.baseContentSha256)throw Error('Prepared mesh base content mismatch');
    const decoded=applyPreparedMeshDelta(array(base),array(delta),{decodedBytes:previous.decodedBytes});
    if(sha256(new Uint8Array(decoded))!==previous.contentSha256)throw Error('Prepared mesh result content mismatch');
    decodePolygonMesh(decoded,{algorithmVersion:engine.MESH_ALGORITHM_REVISION});meshes[digest]=previous;bytes+=previous.replacement.compressedBytes;count++;reused++;continue;
  }
  if(previous && existsSync(resolve(root,previous.url))){
    const stored=readFileSync(resolve(root,previous.url));
    if(stored.length===previous.compressedBytes && sha256(stored)===previous.sha256){
      const decoded=gunzipSync(stored);
      decodePolygonMesh(decoded.buffer.slice(decoded.byteOffset,decoded.byteOffset+decoded.byteLength),{algorithmVersion:engine.MESH_ALGORITHM_REVISION});
      meshes[digest]=previous;bytes+=stored.length;count++;reused++;continue;
    }
  }
  const packet = engine.buildPolygonGeometryPacket(geometry);
  const encoded = Buffer.from(encodePolygonMesh(packet));
  const compressed = gzipSync(encoded, { level: 9, mtime: 0 });
  // The payload is identical across hosts; pin the gzip OS byte too so the
  // published content hashes do not change when generated on Windows.
  compressed[9] = 3;
  const hash = sha256(compressed), url = `${destination}/polygon-mesh-sha256-${hash}.bin.gz`;
  mkdirSync(dirname(resolve(root, url)), { recursive: true }); write(resolve(root, url), compressed);
  meshes[digest] = { url, sha256: hash, encoding: 'gzip', compressedBytes: compressed.length, decodedBytes: encoded.length };
  bytes += compressed.length; count++;
  if (count % 25 === 0) console.log(`Prepared ${count}/${geometries.size} fixed polygon meshes`);
}
const manifest = { schema: 'pandolab-prepared-polygon-meshes', schemaVersion: 2,
  meshFormatVersion: POLYGON_MESH_FORMAT_VERSION,
  algorithmVersion: engine.MESH_ALGORITHM_REVISION, algorithmSourceSha256,
  maxEdgeDegrees: engine.MAX_RENDER_EDGE_DEGREES,
  inputHashes:append?{...retainedInputs,...inputHashes}:inputHashes,
  precisionDiscards:append?[...oldManifest.precisionDiscards.filter(row=>!countryIds||!countryIds.includes(row.id)||!countryMonths.includes(row.month)),...precisionDiscards]:precisionDiscards, meshes };
const serialized=JSON.stringify(manifest,null,2)+'\n';
if(serialized!==oldManifestText)write(oldManifestPath,serialized);
return {manifest,count,bytes,reused,selectedDigests:[...geometries.keys()]};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),physical=args.find(a=>a.startsWith('--physical-month=')),countries=args.find(a=>a.startsWith('--countries=')),months=args.find(a=>a.startsWith('--months=')),project=args.find(a=>a.startsWith('--project='));if(args.some(arg=>!['--physical-month=','--countries=','--months=','--project='].some(p=>arg.startsWith(p)))||args.length!==[physical,countries,months,project].filter(Boolean).length||!!countries!==!!months)throw Error('Use --physical-month=YYYY-MM or --countries=<ids> --months=<YYYY-MM,...>');
 const result=buildPreparedPolygonMeshes({projectId:project?project.slice(10):null,physicalMonth:physical?physical.slice(17):null,countryIds:countries?countries.slice(12).split(','):null,countryMonths:months?months.slice(9).split(','):null});
 console.log(JSON.stringify({selected:result.count,compressedBytes:result.bytes,reused:result.reused,digests:result.selectedDigests}));
}
