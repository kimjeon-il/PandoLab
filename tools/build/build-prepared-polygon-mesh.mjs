import {applyPreparedMeshDelta,preparedMeshDeltaLayout} from '../../src/data/prepared-mesh-delta.js';
import {writeLibraryOutput} from "../data/library-runtime.mjs";
import { createHash } from 'node:crypto';
import { sharedSourceManifest } from "./package-shared-core-assets.mjs";
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import "../../src/rendering/workers/polygon-mesh-core.js";
import { decodePolygonMesh, encodePolygonMesh, POLYGON_MESH_FORMAT_VERSION } from "../../src/rendering/polygon-mesh-codec.js";
import "./load-spherical-core.mjs";
import {parseTemporal} from '../../src/document/temporal.js';
import {resolvePhysicalWaterObjects,composePhysicalWaterGeometry} from "../../src/data/physical-water-model.js";
import {decodePhysicalResource,applyPhysicalLandPatch,selectPhysicalLandAsset} from '../../src/data/physical-land-patch.js';
import {regionalLandLayout} from '../../src/data/map-project-manifest.js';
import {timelineObjectKey} from "../../src/document/timeline-records.js";
import {readProjectGenerationContext} from './project-generation-context.mjs';

const defaultRoot=fileURLToPath(new URL("../../",import.meta.url));
function buildPreparedPolygonMeshes({root=defaultRoot,physicalMonth=null,projectId=null,write=writeLibraryOutput,sourceIdentity=sharedSourceManifest}={}) {
const append=physicalMonth!==null;
if(physicalMonth!==null&&(!physicalMonth||parseTemporal(physicalMonth,{nullable:false}).precision!=='month'))throw Error('A physical query month is required.');
const project=projectId===null?null:readProjectGenerationContext({root,projectId});
const catalog=(role,fallback)=>project?.catalogs[role]||fallback;
const destination=dirname(catalog('preparedMeshes','assets/data/prepared-polygons/generated/v2/manifest.json'));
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
 collect(readPhysicalLand(readJson(physicalManifestPath).asset));
 inputHashes[physicalManifestPath]=sha256(readFileSync(resolve(root,physicalManifestPath)));
 const physicalCatalog=readJson(physicalManifestPath);
 if(physicalCatalog.modernCoast)collect(readPhysicalLand(physicalCatalog.modernCoast.asset));
 for(const context of physicalCatalog.waterObjects?.geometries||[]){
  collect(readPhysicalLand(context.land));collect(readPhysicalAsset(context.asset));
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
  precisionDiscards:append?oldManifest.precisionDiscards:[], meshes };
const serialized=JSON.stringify(manifest,null,2)+'\n';
if(serialized!==oldManifestText)write(oldManifestPath,serialized);
return {manifest,count,bytes,reused,selectedDigests:[...geometries.keys()]};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),physical=args.find(a=>a.startsWith('--physical-month=')),project=args.find(a=>a.startsWith('--project='));
 if(args.some(arg=>!['--physical-month=','--project='].some(p=>arg.startsWith(p)))||args.length!==[physical,project].filter(Boolean).length)
  throw Error('Only physical meshes are prepared here. Use --physical-month=YYYY-MM or --project=<id>.');
 const result=buildPreparedPolygonMeshes({projectId:project?project.slice(10):null,physicalMonth:physical?physical.slice(17):null});
 console.log(JSON.stringify({selected:result.count,compressedBytes:result.bytes,reused:result.reused,digests:result.selectedDigests}));
}
