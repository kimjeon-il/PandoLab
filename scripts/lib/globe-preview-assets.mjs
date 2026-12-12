import {loadPhysicalLandGeometry,neutralLandAsset,physicalSceneContextKey} from '../../src/data/physical-land-patch.js';
import {partitionGlobeSpatialCatalog,describeGlobeTerritorialChunks} from '../../src/rendering/globe-spatial-catalog.js';
import {buildGlobeCatalogPacks} from './globe-catalog-packs.mjs';
import {createGlobeCoasts} from './globe-coast.mjs';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { globeVector } from '../../src/rendering/globe-camera.js';
import { GLOBE_LODS, GLOBE_FINE_LOD, GLOBE_LOD_VERSION, validateGlobeLodChunks } from '../../src/rendering/globe-lod.js';
import {encodeGlobeHistoricalViews} from '../../src/rendering/globe-history-index.js';
import {partitionGlobeHistoryCatalog} from '../../src/rendering/globe-history-catalog.js';
import {partitionGlobePhysicalCatalog} from '../../src/rendering/globe-physical-catalog.js';
import {globeSpatialPrimitiveOrder,globePrimitiveBounds,globePrimitiveOwner} from '../../src/rendering/globe-spatial-partition.js';
import { decodeGlobeMesh, decodeGlobeStrokes, packGlobeMesh, GLOBE_MESH_HEADER_BYTES, GLOBE_MESH_MAGIC, GLOBE_MESH_SHORES,
  createGlobeStrokePointTable, encodeIndexedGlobeStrokes, globeTerritoryKey } from '../../src/rendering/globe-mesh.js';
import { decodePolygonMesh } from '../../src/rendering/polygon-mesh-codec.js';
import { applyPreparedMeshDelta, preparedMeshDeltaLayout } from '../../src/data/prepared-mesh-delta.js';
import { decodeHydroIndex, decodeHydroMetadata, decodeHydroPack } from '../../src/data/hydro-pack.js';
import { hydroDisplayStages } from '../../src/map/map-display-zoom.js';
import { readBuiltinGeometryRows } from './builtin-geometry-packs.mjs';
import { validateBuiltinReadIndex } from '../../src/data/builtin-country-files.js';
import { resolveBuiltinWorldGeometry } from '../../src/data/builtin-world-loader.js';
import { compareTemporalKeys, parseTemporal, temporalFollowingDay } from '../../src/document/temporal.js';
import { coordinateBounds } from '../../src/geometry/coordinate-bounds.js';
import { buildHistoryPreviewBounds } from './history-preview-bounds.mjs';
import {buildCountryBoundarySeed} from './country-boundary-seed.mjs';
import {resolveCountryLabelPositions} from './country-label-anchor.mjs';
import { buildRenderableBoundarySegments, densifyBoundarySegmentsForProjection } from '../../src/geometry/geographic-boundary.js';
import { createCountrySharedBoundaryState } from '../../src/rendering/country-shared-boundary-state.js';
import { createCountryBoundaryOutput } from '../../src/rendering/country-boundary-output.js';
import { filterOpposingBoundaryInteriors } from '../../src/geometry/territorial-internal-boundaries.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const archivePath = url => url.startsWith('assets/data/') ? url : 'assets/data/' + url;
const toBuffer = value => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);

function writePosition(high, low, offset, longitude, latitude) {
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(latitude) > 90) throw new Error('Invalid globe mesh coordinate');
  const vector = globeVector([longitude, latitude]);
  for (let axis = 0; axis < 3; axis++) {
    const index = offset + axis;
    high[index] = vector[axis];
    low[index] = vector[axis] - high[index];
  }
}

export function encodeGlobeMesh({ coordinates, indices, slots = new Uint16Array(0), units = 1 }) {
  const vertexCount = coordinates.length / 2;
  if (!Number.isInteger(vertexCount) || !(indices instanceof Uint32Array) || !(slots instanceof Uint16Array)) {
    throw new Error('Invalid globe mesh input');
  }
  const buffer = new ArrayBuffer(GLOBE_MESH_HEADER_BYTES + vertexCount * 24 + indices.byteLength + slots.byteLength);
  const header = new DataView(buffer);
  [GLOBE_MESH_MAGIC, vertexCount, indices.length, slots.length].forEach((value, index) => header.setUint32(index * 4, value, true));
  const offset = GLOBE_MESH_HEADER_BYTES + vertexCount * 24;
  new Uint32Array(buffer, offset, indices.length).set(indices);
  new Uint16Array(buffer, offset + indices.byteLength, slots.length).set(slots);
  const mesh = decodeGlobeMesh(buffer);
  for (let i = 0; i < vertexCount; i++) {
    writePosition(mesh.positions, mesh.residuals, i * 3, coordinates[i * 2] * units, coordinates[i * 2 + 1] * units);
  }
  return buffer;
}

export function combineGlobeCountryMeshes(rows,{slotOffset=0}={}) {
  const vertices = new Float64Array(rows.reduce((count, row) => count + row.vertices.length, 0));
  const indices = new Uint32Array(rows.reduce((count, row) => count + row.indices.length, 0));
  const slots = new Uint16Array(vertices.length / 2);
  let vertexOffset = 0, first = 0;
  const countrySlots = rows.map(({ id, geometry, vertices: points, indices: triangles, units = 1 }, index) => {
    const slot=index+slotOffset;
    const count = triangles.length;
    if (slot > 65535 || points.length % 2 || count % 3) throw Error('Invalid resolved territorial mesh layout');
    for (let i = 0; i < points.length; i++) vertices[vertexOffset * 2 + i] = points[i] * units;
    for (let i = 0; i < count; i++) {
      if (triangles[i] >= points.length / 2) throw Error('Invalid resolved territorial mesh index');
      indices[first + i] = vertexOffset + triangles[i];
    }
    const nextVertex = vertexOffset + points.length / 2;
    slots.fill(slot, vertexOffset, nextVertex);
    const result = { id, geometry, first, count };
    first += count;
    vertexOffset = nextVertex;
    return result;
  });
  return { countrySlots, buffer: encodeGlobeMesh({ coordinates: vertices, indices, slots }) };
}

const emptyChunkBounds=()=>[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];
// Spatially sort the primitives, retaining distinct owner runs in their
// original painter order when their displayed colors can differ. A large
// primitive may itself exceed the span; isolate it instead of weakening
// the spatial rule for every following primitive.
export function* globeSpatialChunkRanges(packet,{maxPrimitives=65_536,span=.45,cellDivisions=8,preserveOwnerOrder=true}={}){
  const order=globeSpatialPrimitiveOrder(packet,{preserveOwnerOrder});
  let first=0,bounds=emptyChunkBounds();
  const primitive=emptyChunkBounds();
  const descriptor=(end)=>{
    const center=[0,1,2].map(axis=>(bounds[axis]+bounds[axis+3])/2);
    const cell=center.map(value=>Math.max(0,Math.min(cellDivisions-1,Math.floor((value+1)*cellDivisions/2)))).join(':');
    return {ids:order.subarray(first,end),bounds,first,end,cell};
  };
  for(let i=0;i<order.length;i++){
    globePrimitiveBounds(packet,order[i],primitive);
    let extent=0;
    for(let axis=0;axis<3;axis++)extent=Math.max(extent,Math.max(bounds[axis+3],primitive[axis+3])-Math.min(bounds[axis],primitive[axis]));
    if(i>first&&(i-first>=maxPrimitives||extent>span)){
      yield descriptor(i);first=i;bounds=emptyChunkBounds();
    }
    for(let axis=0;axis<3;axis++){
      bounds[axis]=Math.min(bounds[axis],primitive[axis]);bounds[axis+3]=Math.max(bounds[axis+3],primitive[axis+3]);
    }
  }
  if(first<order.length)yield descriptor(order.length);
}
export function* globeMeshChunks(buffer,{maxTriangles=65_536,span=.45,cellDivisions=8,boundaryIndices}={}){
  const mesh=decodeGlobeMesh(buffer),{positions,residuals,indices,slots}=mesh;
  const edgeCount=positions.length/3;
  const edgeKey=(a,b)=>Math.min(a,b)*edgeCount+Math.max(a,b);
  const shores=new Set();
  if(boundaryIndices)for(let i=0;i<boundaryIndices.length;i+=2)shores.add(edgeKey(boundaryIndices[i],boundaryIndices[i+1]));
  const oldHigh=new Uint32Array(positions.buffer,positions.byteOffset,positions.length),oldLow=new Uint32Array(residuals.buffer,residuals.byteOffset,residuals.length);
  for(const {ids,bounds,first,end,cell} of globeSpatialChunkRanges(mesh,{maxPrimitives:maxTriangles,span,cellDivisions})){
    const remap=new Map(),vertices=[],local=new Uint32Array(ids.length*3);
    let at=0;
    for(const triangle of ids)for(let i=triangle*3;i<triangle*3+3;i++){
      const old=indices[i];let id=remap.get(old);
      if(id===undefined){id=vertices.length;remap.set(old,id);vertices.push(old);}
      local[at++]=id;
    }
    const count=vertices.length,slotCount=slots.length?count:0;
    const endOffset=GLOBE_MESH_HEADER_BYTES+count*24+local.byteLength+slotCount*2;
    const result=new ArrayBuffer(endOffset+(boundaryIndices?ids.length:0));
    if(boundaryIndices){
      const flags=new Uint8Array(result,endOffset);
      for(let t=0;t<ids.length;t++){
        const base=ids[t]*3;
        for(let i=0;i<3;i++){
          const edge=edgeKey(indices[base+i],indices[base+(i+1)%3]);
          if(shores.delete(edge))flags[t]|=1<<i;
        }
      }
    }
    const header=new DataView(result);
    [GLOBE_MESH_MAGIC,count,local.length,slotCount|(boundaryIndices?GLOBE_MESH_SHORES:0)].forEach((value,i)=>header.setUint32(i*4,value,true));
    const high=new Uint32Array(result,GLOBE_MESH_HEADER_BYTES,count*3),low=new Uint32Array(result,GLOBE_MESH_HEADER_BYTES+count*12,count*3);
    const localSlots=new Uint16Array(result,GLOBE_MESH_HEADER_BYTES+count*24+local.byteLength,slotCount),owners=new Set();
    for(let i=0;i<count;i++){
      const vertex=vertices[i];
      for(let axis=0;axis<3;axis++){high[i*3+axis]=oldHigh[vertex*3+axis];low[i*3+axis]=oldLow[vertex*3+axis];}
      if(slotCount){localSlots[i]=slots[vertex];owners.add(slots[vertex]);}
    }
    new Uint32Array(result,GLOBE_MESH_HEADER_BYTES+count*24,local.length).set(local);
    yield {buffer:result,bounds,first,end,cell,slots:[...owners].sort((a,b)=>a-b)};
  }
}
export function* globeStrokeChunks(buffer,{maxSegments=65_536,span=.45,cellDivisions=8,preserveOwnerOrder=true}={}){
  const packet=decodeGlobeStrokes(buffer);
  const sourceWords=new Uint32Array(packet.points.buffer,packet.points.byteOffset,packet.points.length);
  for(const {ids,bounds,first,end,cell} of globeSpatialChunkRanges(packet,{maxPrimitives:maxSegments,span,cellDivisions,preserveOwnerOrder})){
    const table=createGlobeStrokePointTable(ids.length*2),remap=new Map(),owners=new Set();
    const endpointIndices=new Uint32Array(ids.length*2),ownerGroups=new Uint16Array(packet.ownerGroups.length?ids.length:0);
    const dashDistances=packet.dashDistances?new Float32Array(ids.length*2):undefined;
    for(let i=0;i<ids.length;i++){
      const segment=ids[i];
      for(let side=0;side<2;side++){
        const old=packet.endpointIndices[segment*2+side];
        let local=remap.get(old);
        if(local===undefined){local=table.intern(sourceWords,old*6);remap.set(old,local);}
        endpointIndices[i*2+side]=local;
      }
      if(ownerGroups.length){ownerGroups[i]=packet.ownerGroups[segment];owners.add(ownerGroups[i]);}
      if(dashDistances){
        dashDistances[i*2]=packet.dashDistances[segment*2];
        dashDistances[i*2+1]=packet.dashDistances[segment*2+1];
      }
    }
    yield {buffer:encodeIndexedGlobeStrokes({count:ids.length,points:table.finish(),endpointIndices,ownerGroups,dashDistances}),
      bounds,first,end,cell,slots:[...owners].sort((a,b)=>a-b)};
  }
}

export function globeHistoryMonths(current,...recordSets){
  const months=new Set(['-999999-01',current]);
  const add=([year,month])=>{
    if(year>999999)return; // Core's exclusive upper sentinel is outside the public calendar.
    const prefix=year<0?'-':year>9999?'+':'';
    months.add(`${prefix}${String(Math.abs(year)).padStart(4,'0')}-${String(month).padStart(2,'0')}`);
  };
  for(const records of recordSets)for(const {validFrom,validTo} of [...records.lifetimes,...records.geometryBindings,...(records.parentRelations??[])]){
    if(validFrom)add(parseTemporal(validFrom).startKey);
    if(validTo)add(temporalFollowingDay(parseTemporal(validTo).endKey));
  }
  return [...months].map(value=>parseTemporal(value)).sort((a,b)=>compareTemporalKeys(a.startKey,b.startKey)).map(row=>row.canonical);
}

export function encodeGlobeStrokes(coordinates, indices, ownerGroups = new Uint16Array(0), dashDistances) {
  const count=indices?indices.length/2:coordinates.length/4;
  if(!Number.isInteger(count)||(ownerGroups.length&&ownerGroups.length!==count))
    throw Error('Invalid globe stroke count');
  const table=createGlobeStrokePointTable(count*2),endpointIndices=new Uint32Array(count*2);
  const scratch=new Float32Array(6),words=new Uint32Array(scratch.buffer),high=scratch.subarray(0,3),low=scratch.subarray(3);
  for(let i=0;i<endpointIndices.length;i++){
    const at=(indices?indices[i]:i)*2;
    writePosition(high,low,0,coordinates[at],coordinates[at+1]);
    endpointIndices[i]=table.intern(words);
  }
  return encodeIndexedGlobeStrokes({count,points:table.finish(),endpointIndices,
    ownerGroups,dashDistances});
}

function buildGraticule(){
  const coordinates=[];
  for(let lon=-180;lon<180;lon+=10)for(let lat=-90;lat<90;lat+=2.5)
    coordinates.push(lon,lat,lon,lat+2.5);
  for(let lat=-80;lat<=80;lat+=10)for(let lon=-180;lon<180;lon+=2.5)
    coordinates.push(lon,lat,lon+2.5,lat);
  return encodeGlobeStrokes(coordinates);
}

export function buildGlobeOutlineStrokes(geometries,slotOffset=0,maxEdgeDegrees=undefined) {
  const edgeIndex = new Map(), coordinates = [], edgeOwners = [];
  const pointKey = ([lon,lat]) => `${lon === 180 ? -180 : lon},${lat}`;
  for (const [index,geometry] of geometries.entries()) {
    const slot=index+slotOffset;
    const segments = densifyBoundarySegmentsForProjection(buildRenderableBoundarySegments(geometry),maxEdgeDegrees);
    for (const [start,end] of segments) {
      const a = pointKey(start), b = pointKey(end);
      if(a===b)continue;
      const key = a < b ? `${a}/${b}` : `${b}/${a}`;
      const edge = edgeIndex.get(key);
      if (edge === undefined) {
        edgeIndex.set(key,edgeOwners.length);
        coordinates.push(...start,...end);
        edgeOwners.push([slot]);
      } else if (edgeOwners[edge].at(-1)!==slot) {
        edgeOwners[edge].push(slot);
      }
    }
  }
  const owners = [], groups = new Map();
  const ownerGroups = Uint16Array.from(edgeOwners, slots => {
    const key = slots.join(',');
    if (!groups.has(key)) {
      if (owners.length>65535) throw Error('Too many globe outline owner groups');
      groups.set(key,owners.length);
      owners.push(slots);
    }
    return groups.get(key);
  });
  return { buffer:encodeGlobeStrokes(coordinates,null,ownerGroups), owners };
}

export function globeBorderGroups(boundaries){
  const groups=new Map();
  for(const {start,end,ownerIds} of boundaries){
    const key=JSON.stringify(ownerIds);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push([start,end]);
  }
  return [...groups].map(([key,segments])=>borderGroup(key,segments));
}

function borderCoordinates(segments,maxEdgeDegrees){
  const rounded=point=>point.map(value=>Math.round(value*1e6)*1e-6);
  const compare=(a,b)=>a[0]-b[0]||a[1]-b[1]||(a.length===4&&(a[2]-b[2]||a[3]-b[3]))||0;
  return densifyBoundarySegmentsForProjection(segments,maxEdgeDegrees).map(([start,end])=>{
    const a=rounded(start),b=rounded(end);
    return compare(a,b)<=0?[...a,...b]:[...b,...a];
  }).sort(compare).flat();
}

function borderGroup(key,segments){
  const coordinatesByLod=GLOBE_LODS.map(lod=>borderCoordinates(segments,lod.maxEdgeDegrees));
  // Equal fine tessellation alone does not prove equal coarse edges if the
  // source segmentation of a historical partition has changed.
  return {key,coordinatesByLod,hash:sha256(JSON.stringify(coordinatesByLod))};
}

function internalBorder(ids,roots) {
  const root=roots.get(ids[0]);
  return ids.length>1&&Boolean(root)&&ids.every(id=>roots.get(id)===root);
}

// Fill cumulative arc distances before the spatial partition reorders edges.
// Each independent chain restarts at a junction; intermediate vertices do not.
function borderDashDistances(coordinates) {
  const nodes=new Map(), edges=[], distances=new Float32Array(coordinates.length/2);
  function endpoint(lon,lat) {
    const key=(lon===180?-180:lon)+':'+lat;
    let node=nodes.get(key);
    if(!node){node={vector:globeVector([lon,lat]),edges:[]};nodes.set(key,node);}
    return node;
  }
  for(let i=0;i<coordinates.length;i+=4) {
    const a=endpoint(coordinates[i],coordinates[i+1]),b=endpoint(coordinates[i+2],coordinates[i+3]);
    const chord=Math.hypot(a.vector[0]-b.vector[0],a.vector[1]-b.vector[1],a.vector[2]-b.vector[2]);
    const edge={a,b,length:2*Math.asin(Math.min(1,chord/2)),index:edges.length,visited:false};
    edges.push(edge);a.edges.push(edge);b.edges.push(edge);
  }
  function trace(node,edge) {
    let distance=0;
    while(!edge.visited) {
      edge.visited=true;
      const forward=node===edge.a, first=edge.index*2+(forward?0:1);
      distances[first]=distance;
      distance+=edge.length;
      distances[edge.index*2+(forward?1:0)]=distance;
      node=forward?edge.b:edge.a;
      if(node.edges.length!==2)break;
      edge=node.edges[0]===edge?node.edges[1]:node.edges[0];
    }
  }
  for(const node of nodes.values())if(node.edges.length!==2)for(const edge of node.edges)trace(node,edge);
  for(const edge of edges)trace(edge.a,edge);
  return distances;
}

export function packGlobeBorders(groups, roots, withOwners=false, lod=GLOBE_LODS[GLOBE_FINE_LOD]){
  const solid={coordinates:[],slots:[]},dashed={coordinates:[],slots:[],distances:[]};
  const owners=[];
  let first=0;
  for(const {key,coordinatesByLod} of groups){
    const ids=key.startsWith('coast:')?[]:JSON.parse(key), points=coordinatesByLod[lod.id], count=points.length/4;
    const isDashed=internalBorder(ids,roots), target=isDashed?dashed:solid;
    if(isDashed)for(const distance of borderDashDistances(points))dashed.distances.push(distance);
    for(const value of points)target.coordinates.push(value);
    if(withOwners)for(let i=0;i<count;i++)target.slots.push(owners.length);
    owners.push({ids,first,count});
    first+=count;
  }
  const encode=({coordinates,slots,distances})=>coordinates.length?
    encodeGlobeStrokes(coordinates,null,Uint16Array.from(slots),distances&&Float32Array.from(distances)):null;
  return {solid:encode(solid),dashed:encode(dashed),owners};
}

function countryLabelMetadata(mesh, slots, labels) {
  const {positions,residuals,indices}=mesh;
  const point=index=>[0,1,2].map(axis=>positions[index*3+axis]+residuals[index*3+axis]);
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  return Object.fromEntries(slots.flatMap(({id,first,count},i)=>{
    const {coordinate,groupAreaKm2,groupWidthKm,fitProfile}=labels[i]??{};
    if(!coordinate||!count)return [];
    let area=0;
    for(let i=first;i<first+count;i+=3){
      const a=point(indices[i]),b=point(indices[i+1]),c=point(indices[i+2]);
      const cross=[b[1]*c[2]-b[2]*c[1],b[2]*c[0]-b[0]*c[2],b[0]*c[1]-b[1]*c[0]];
      area+=2*Math.atan2(Math.abs(dot(a,cross)),1+dot(a,b)+dot(b,c)+dot(c,a));
    }
    const fitKey=fitProfile?sha256(JSON.stringify([fitProfile,coordinate,area,groupWidthKm,groupAreaKm2])):null;
    return [[id,{coordinate,area,groupAreaKm2,groupWidthKm,fitProfile,fitKey}]];
  }));
}

function readGlobeLakes({ hydro, hydroPath, readPinnedData, waterVisibility }) {
  const resource = hydroPath.slice(0, hydroPath.lastIndexOf('/') + 1) + hydro.container.url;
  const bytes = readPinnedData(resource);
  if (bytes.length !== hydro.container.bytes || sha256(bytes) !== hydro.container.sha256) throw new Error('Globe hydro source integrity mismatch');
  const section = ({ offset, bytes: length, sha256: digest }) => {
    const result = bytes.subarray(offset, offset + length);
    if (result.length !== length || sha256(result) !== digest) throw new Error('Globe hydro section integrity mismatch');
    return result;
  };
  const { packSpecs } = decodeHydroIndex(gunzipSync(section(hydro.index)));
  const featureMetadata = decodeHydroMetadata(gunzipSync(section(hydro.metadata.core)));
  const stages = hydroDisplayStages(hydro.stages);
  const shards = new Map(hydro.shards.map(spec => [spec.id, section(spec)]));
  const lakesByZoom = new Map();
  const includeFeature = row => row.category==='lake' && waterVisibility.isActive(row.awId);
  for (const pack of packSpecs.values()) {
    const compressed=shards.get(pack.shard).subarray(pack.offset,pack.offset+pack.length);
    for (const feature of decodeHydroPack(gunzipSync(compressed),pack.id,{featureMetadata,stages,includeFeature})) {
      const zoom=feature.properties.min_zoom;
      if(!lakesByZoom.has(zoom))lakesByZoom.set(zoom,[]);
      lakesByZoom.get(zoom).push(feature);
    }
  }
  return lakesByZoom;
}

export async function buildGlobePreviewAssets({ territorial, physical, prepared, hydro, hydroPath, month, readPinnedData, readPinnedDataBatch, readGeometryAssets,boundaryIdentity,computeLabelAnchor }) {
  const { resolvePhysicalWaterObjects, physicalWaterContextKey, physicalWaterReferenceView } = await import('../../src/data/physical-water-model.js');
  const { timelineObjectKey } = await import('../../src/document/timeline-records.js');
  const assets = new Map();
  function source(spec) {
    if (spec.encoding !== 'gzip') throw new Error('Unexpected globe preview source encoding: ' + spec.url);
    const bytes = readPinnedData(archivePath(spec.url));
    if (bytes.length !== spec.compressedBytes || sha256(bytes) !== spec.sha256) throw new Error('Globe preview source integrity mismatch: ' + spec.url);
    const result = gunzipSync(bytes, { maxOutputLength: spec.decodedBytes });
    if (result.length !== spec.decodedBytes) throw new Error('Globe preview source size mismatch: ' + spec.url);
    return result;
  }
  function emit(decoded, directory = '', level = 3) {
    const bytes = gzipSync(new Uint8Array(decoded), { level });
    const digest = sha256(bytes);
    const url = 'assets/data/globe-preview/' + directory + 'sha256-' + digest + '.bin.gz';
    assets.set(url, bytes);
    return { url, sha256: digest, encoding: 'gzip', compressedBytes: bytes.length, decodedBytes: decoded.byteLength };
  }
  function preparedMeshSpec(geometry) {
    const digest = sha256(JSON.stringify([geometry.type, geometry.coordinates]));
    return prepared.meshes[digest];
  }
  function readCountryMeshInputs(features) {
    const specs = features.map(feature => preparedMeshSpec(feature.geometry));
    if (readPinnedDataBatch) {
      const paths = new Set();
      for (const spec of specs) {
        if (!spec) continue;
        const inputs = spec.storageLayout === preparedMeshDeltaLayout ? [spec.base, spec.replacement] : [spec];
        for (const input of inputs) paths.add(archivePath(input.url));
      }
      readPinnedDataBatch([...paths]);
    }
    return specs;
  }
  function preparedMesh(spec) {
    if (!spec) return null;
    let packet;
    if (spec.storageLayout === preparedMeshDeltaLayout) {
      const base = source(spec.base);
      if (sha256(base) !== spec.baseContentSha256) throw new Error('Invalid globe polygon delta base');
      packet = applyPreparedMeshDelta(toBuffer(base), toBuffer(source(spec.replacement)), { decodedBytes: spec.decodedBytes });
      if (sha256(new Uint8Array(packet)) !== spec.contentSha256) throw new Error('Invalid globe polygon delta result');
    } else {
      packet = toBuffer(source(spec));
    }
    return decodePolygonMesh(packet, { algorithmVersion: prepared.algorithmVersion, includeStrokeEndpoints: false });
  }
  const emitPackedMesh = (buffer, dir) => emit(packGlobeMesh(buffer), dir, 7);
  const emitMeshChunks=(buffer,dir,lod,boundaryIndices)=>{
    const rows=[];
    for(const {buffer:part,...row} of globeMeshChunks(buffer,{boundaryIndices,maxTriangles:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions}))
      rows.push({...row,lod:lod.id,spec:emitPackedMesh(part,dir)});
    return rows;
  };
  const emitStrokeChunks=(buffer,dir,lod,preserveOwnerOrder=true)=>{
    const rows=[];
    for(const {buffer:part,...row} of globeStrokeChunks(buffer,{maxSegments:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions,preserveOwnerOrder}))
      rows.push({...row,lod:lod.id,spec:emit(part,dir)});
    return rows;
  };
  const lodChunks=build=>validateGlobeLodChunks(GLOBE_LODS.flatMap(build),GLOBE_LOD_VERSION);
  const emitBorderLods=(groups,roots,dir,withOwners=false,exact=null)=>lodChunks(lod=>{
    const {solid,dashed}=lod.id===GLOBE_FINE_LOD&&exact?exact:packGlobeBorders(groups,roots,withOwners,lod);
    return [...(solid?emitStrokeChunks(solid,dir,lod,false):[]),
      ...(dashed?emitStrokeChunks(dashed,dir,lod,false).map(row=>({...row,dashed:true})):[])];
  });
  await import('../../src/rendering/workers/polygon-mesh-core.js');
  const engine = globalThis.PandoLabPolygonMeshCore;
  const physicalMesh=(geometry,id,lod)=>{
    const packet=lod.id===GLOBE_FINE_LOD?preparedMesh(preparedMeshSpec(geometry)):null;
    if(packet)return packet;
    const mesh=engine.buildPolygonMeshFeatures([{id,geometry}],{validate:true,maxEdgeDegrees:lod.maxEdgeDegrees});
    return {positions:Float64Array.from(mesh.positions,value=>value*1e-6),indices:mesh.triangleIndices,boundaryIndices:mesh.lineIndices};
  };
  const read=validateBuiltinReadIndex(territorial);
  const resolve=target=>resolveBuiltinWorldGeometry(territorial,read,target).sort((a,b)=>a.owner.localeCompare(b.owner));
  const baseRows=resolve(month);
  const features=readBuiltinGeometryRows(baseRows,readGeometryAssets);
  const countryMeshRow=(feature,spec,lod=GLOBE_LODS[GLOBE_FINE_LOD])=>{
    const {id,version,contentSha256} = feature.asset;
    const geometry = {id,version,contentSha256};
    const packet = lod.id===GLOBE_FINE_LOD?preparedMesh(spec):null;
    if (packet) return {id:feature.id,geometry,vertices:packet.positions,indices:packet.indices};
    const mesh = engine.buildPolygonMeshFeatures([feature],{validate:true,maxEdgeDegrees:lod.maxEdgeDegrees});
    return {id:feature.id,geometry,vertices:mesh.positions,indices:mesh.triangleIndices,units:1e-6};
  };
  const emitCountryLods=(rows,specs,exactBuffer,dir,slotOffset=0)=>lodChunks(lod=>{
    const buffer=lod.id===GLOBE_FINE_LOD?exactBuffer:
      combineGlobeCountryMeshes(rows.map((feature,index)=>countryMeshRow(feature,specs[index],lod)),{slotOffset}).buffer;
    return emitMeshChunks(buffer,dir,lod);
  });
  const baseMeshSpecs = readCountryMeshInputs(features);
  const preparedCountries = combineGlobeCountryMeshes(features.map((feature,index)=>countryMeshRow(feature,baseMeshSpecs[index])));
  const {countrySlots} = preparedCountries;
  const countryChunks=emitCountryLods(features,baseMeshSpecs,preparedCountries.buffer,'countries/');
  const emitOutlineLods=(geometries,directory,slotOffset=0)=>lodChunks(lod=>{
    const {buffer,owners}=buildGlobeOutlineStrokes(geometries,slotOffset,lod.maxEdgeDegrees);
    const rows=[];
    for(const {buffer:part,slots:groupIds,...row} of globeStrokeChunks(buffer,{maxSegments:8192,span:Math.min(.6,lod.span),cellDivisions:lod.cellDivisions,preserveOwnerOrder:false})){
      const packet=decodeGlobeStrokes(part),remap=new Map(groupIds.map((group,i)=>[group,i]));
      const localOwners=groupIds.map(group=>owners[group]);
      const ownerGroups=Uint16Array.from(packet.ownerGroups,group=>remap.get(group));
      const local=encodeIndexedGlobeStrokes({...packet,ownerGroups});
      rows.push({...row,lod:lod.id,owners:localOwners,ownerSlots:[...new Set(localOwners.flat())].sort((a,b)=>a-b),spec:emit(local,directory)});
    }
    return rows;
  });
  const outlineChunks=emitOutlineLods(features.map(feature=>feature.geometry),'outlines/');
  const readGeometry = async spec => JSON.parse(source(spec));
  const physicalContexts=new Map(),landParts=new Map(),waterParts=new Map(),hydroParts=new Map();
  const coastLand=new Map(),selectCoasts=createGlobeCoasts();
  const hydroSlots=new Map(),hydroObjects=[];
  function hydroSlot(feature){
    const id=String(feature.id),bounds=feature.__awBounds;
    if(!hydroSlots.has(id)){
      if(hydroObjects.length>65535)throw Error('Too many Three.js hydro identities');
      hydroSlots.set(id,hydroObjects.length);
      const {category,layer_id,name,source,source_id}=feature.properties;
      hydroObjects.push({id,properties:{pandolab_id:id,category,layer_id,name,source,source_id},__awBounds:[...bounds]});
    }
    const slot=hydroSlots.get(id),saved=hydroObjects[slot].__awBounds;
    saved[0]=Math.min(saved[0],bounds[0]);saved[1]=Math.min(saved[1],bounds[1]);
    saved[2]=Math.max(saved[2],bounds[2]);saved[3]=Math.max(saved[3],bounds[3]);
    return slot;
  }
  const replacementIds=physical.waterObjects.geometries.flatMap(row=>(row.replaces??[]).map(ref=>ref.id));
  const waterIds=[...new Set([...physical.waterObjects.identities.map(row=>row.objectRef.id),...replacementIds])];
  async function preparePhysical(target){
    const selected=resolvePhysicalWaterObjects(physical.waterObjects,target)
      .sort((a,b)=>timelineObjectKey(a.objectRef).localeCompare(timelineObjectKey(b.objectRef)));
    const landSpec=neutralLandAsset(physical.modernCoast?.asset??physical.asset,physical.neutralLandPeriods,target);
    const identity=physicalSceneContextKey(physicalWaterContextKey(selected),landSpec);
    if(physicalContexts.has(identity))return physicalContexts.get(identity);
    const land=[];
    if(landSpec){
      if(!landParts.has(landSpec.sha256)){
        const shape=await loadPhysicalLandGeometry(landSpec,{loadGeometry:readGeometry,loadPatch:readGeometry});
        coastLand.set(landSpec.sha256,{sha256:landSpec.sha256,geometry:shape});
        const chunks=lodChunks(lod=>{
          const {positions,indices}=physicalMesh(shape,'neutral-land',lod);
          return emitMeshChunks(encodeGlobeMesh({coordinates:positions,indices}),'land/',lod);
        });
        landParts.set(landSpec.sha256,{id:'neutral-land',chunks});
      }
      land.push(landParts.get(landSpec.sha256));
    }
    const waters=[];
    for(const row of selected){
      const asset=row.assets.asset,id=row.objectRef.id;
      if(!waterParts.has(asset.sha256)){
        const geometry=await readGeometry(asset);
        const chunks=lodChunks(lod=>{
          const {positions,indices,boundaryIndices}=physicalMesh(geometry,id,lod);
          return emitMeshChunks(encodeGlobeMesh({coordinates:positions,indices}),'waters/',lod,boundaryIndices);
        });
        waterParts.set(asset.sha256,{chunks,bounds:coordinateBounds(geometry.coordinates)});
      }
      const {chunks,bounds}=waterParts.get(asset.sha256);
      const {entityKind:category,layerId:layer_id,name,source,sourceId}=row.identity;
      waters.push({id,chunks,feature:{id,__awBounds:bounds,properties:{pandolab_id:id,category,layer_id,name,source,source_id:sourceId||id,physical_water:true}}});
    }
    const visibility=physicalWaterReferenceView(physical.waterObjects,selected,true);
    const mask=JSON.stringify(waterIds.map(id=>visibility.isActive(id)));
    if(!hydroParts.has(mask)){
      const lakesByZoom=readGlobeLakes({hydro,hydroPath,readPinnedData,waterVisibility:visibility});
      const lakes=[];
      for(const [minZoom,features] of lakesByZoom){
        const objectSlots=features.map(hydroSlot);
        const chunks=lodChunks(lod=>{
          const mesh=engine.buildPolygonMeshFeatures(features,{validate:true,maxEdgeDegrees:lod.maxEdgeDegrees});
          const slots=Uint16Array.from(mesh.countryIndices,slot=>objectSlots[slot]);
          return emitMeshChunks(encodeGlobeMesh({coordinates:mesh.positions,indices:mesh.triangleIndices,slots,units:1e-6}),'lakes/',lod,mesh.lineIndices);
        });
        lakes.push({chunks,minZoom});
      }
      hydroParts.set(mask,lakes);
    }
    const descriptor={identity,land,landKey:landSpec?.sha256,waters,lakes:hydroParts.get(mask)};
    physicalContexts.set(identity,descriptor);
    return descriptor;
  }
  const basePhysical=await preparePhysical(month);
  await preparePhysical(null);
  const rootsOf=rows=>new Map(rows.map(({owner,rootId})=>[owner,rootId]));
  const physicalRecords=physical.waterObjects.timelineRecords;
  const coastRecords={lifetimes:[],geometryBindings:physical.neutralLandPeriods??[]};
  for(const target of globeHistoryMonths(month,physicalRecords,coastRecords))await preparePhysical(target);
  const keys=rows=>rows.map(({owner,asset})=>globeTerritoryKey(owner,asset));
  const signatureOf=(keys,roots,landKey)=>JSON.stringify([keys,[...roots.values()],landKey]);
  const align=feature=>({...feature,boundaryGeometryRevision:feature.asset.contentSha256});
  const baseRoots=rootsOf(baseRows);
  const baseKeys=keys(baseRows),slotByKey=new Map(baseKeys.map((key,slot)=>[key,slot]));
  const baseSignature=signatureOf(baseKeys,baseRoots,basePhysical.landKey),worlds=new Map(),versions=new Map(),timeline=[];
  for(const target of globeHistoryMonths(month,read.records,physicalRecords,coastRecords)){
    const {identity:physicalIdentity,landKey}=await preparePhysical(target);
    const rows=target===month?baseRows:resolve(target),versionKeys=keys(rows),roots=rootsOf(rows),signature=signatureOf(versionKeys,roots,landKey);
    const prior=timeline.at(-1);
    if(!prior||prior.signature!==signature||prior.physicalIdentity!==physicalIdentity)timeline.push({month:target,signature,physicalIdentity});
    if(worlds.has(signature))continue;
    worlds.set(signature,{month:target,keys:versionKeys,roots,landKey});
    rows.forEach((row,index)=>{
      const key=versionKeys[index];
      if(!slotByKey.has(key))versions.set(key,row);
    });
  }
  const historyDirectory='historical/';
  const versionFeatures=readBuiltinGeometryRows([...versions.values()],readGeometryAssets,features);
  const historyBounds=emit(Buffer.from(JSON.stringify(buildHistoryPreviewBounds(
    territorial,[...features,...versionFeatures],readGeometryAssets))),'inspection/');
  const featureBySlot=[...features,...versionFeatures].map(align);
  versionFeatures.forEach((feature,index)=>slotByKey.set(globeTerritoryKey(feature.id,feature.asset),countrySlots.length+index));
  const labels=resolveCountryLabelPositions(featureBySlot,Array.from(worlds.values(),world=>world.keys.map(key=>slotByKey.get(key))),computeLabelAnchor);
  const boundarySeed=buildCountryBoundarySeed({features,labels,month,...boundaryIdentity});
  const countryLabels=countryLabelMetadata(decodeGlobeMesh(preparedCountries.buffer),countrySlots,labels);
  if(boundarySeed.spec.month!==month)throw Error('Three.js boundaries were prepared for another month');
  const {segments:sharedBoundaries}=JSON.parse(gunzipSync(boundarySeed.bytes,{maxOutputLength:boundarySeed.spec.decodedBytes}));
  const baseGroups=globeBorderGroups(sharedBoundaries);
  const coastSlots=new Map();
  // A coast has a mask slot but no political owners. Identical sections
  // keep that slot across changes of sovereignty and water-only periods.
  selectCoasts(coastLand.get(basePhysical.landKey),features,(cell,segments)=>{
    const group=borderGroup('coast:'+cell,segments);
    baseGroups.push(group);
    const ref={base:group.key};
    coastSlots.set(group.hash,ref);
    return ref;
  });
  const baseBorders=packGlobeBorders(baseGroups,baseRoots,true);
  const borderOwners=baseBorders.owners;
  const borderChunks=emitBorderLods(baseGroups,baseRoots,'borders/',true,baseBorders);
  const historicalMeshSpecs = readCountryMeshInputs(versionFeatures);
  const historicalCountries=versionFeatures.map((feature,index)=>{
    const slot=countrySlots.length+index;
    const packet=combineGlobeCountryMeshes([countryMeshRow(feature,historicalMeshSpecs[index])],{slotOffset:slot});
    return {...packet.countrySlots[0],label:countryLabelMetadata(decodeGlobeMesh(packet.buffer),packet.countrySlots,[labels[slot]])[feature.id]??null,
      countryChunks:emitCountryLods([feature],[historicalMeshSpecs[index]],packet.buffer,historyDirectory+'countries/',slot),
      outlineChunks:emitOutlineLods([feature.geometry],historyDirectory+'outlines/',slot)};
  });
  // Reuse contact topology across the dated catalog views.
  // The partition output only re-encodes owner groups touched by changed shapes.
  const topology=createCountrySharedBoundaryState(),output=createCountryBoundaryOutput();
  const partitionInputs=new Map(),partitionSlots=new Map(),historicalBorders=[],historicalViews=[],viewBySignature=new Map([[baseSignature,-1]]);
  const baseHashes=new Map(baseGroups.map(group=>[group.key,group.hash]));
  let priorRoots=new Map();
  for(const [signature,world] of worlds){
    const orderedSlots=world.keys.map(key=>slotByKey.get(key));
    const partitions=orderedSlots.map(slot=>featureBySlot[slot]);
    topology.replace(partitions);
    const changes=topology.changedEdges();
    const landContacts=new Set(filterOpposingBoundaryInteriors(changes.flatMap(([,edge])=>edge?[edge]:[])));
    output.patch(changes.map(([key,edge])=>[key,landContacts.has(edge)?edge:null]),world.month);
    // A transfer of allegiance can change the stroke even when both shapes are identical.
    const known=[...partitionInputs].filter(([id])=>{
      const ids=JSON.parse(id);
      return internalBorder(ids,priorRoots)===internalBorder(ids,world.roots);
    });
    const {manifest,changed}=output.select(partitions.map(feature=>feature.id),known);
    priorRoots=world.roots;
    partitionInputs.clear();
    for(const {id,revision} of manifest)partitionInputs.set(id,revision);
    for(const {id,ownerIds,segments} of changed){
      const group=borderGroup(id,segments.map(({start,end})=>[start,end]));
      const dashed=internalBorder(ownerIds,world.roots),key=`${id}:${group.hash}:${Number(dashed)}`;
      const matchesBase=group.hash===baseHashes.get(id)&&dashed===internalBorder(ownerIds,baseRoots);
      if(!partitionSlots.has(key))partitionSlots.set(key,matchesBase?{base:true}:{historical:
        historicalBorders.push({chunks:emitBorderLods([group],world.roots,historyDirectory+'borders/')})-1});
      partitionSlots.set(id,partitionSlots.get(key));
    }
    if(signature===baseSignature)continue;
    const activeBase=new Set(),activeHistory=[];
    const coasts=selectCoasts(coastLand.get(world.landKey),partitions,(cell,segments)=>{
      const group=borderGroup('coast:'+cell,segments);
      if(!coastSlots.has(group.hash))coastSlots.set(group.hash,{historical:
        historicalBorders.push({chunks:emitBorderLods([group],world.roots,historyDirectory+'borders/')})-1});
      return coastSlots.get(group.hash);
    });
    for(const row of coasts.values()){
      if(row.base)activeBase.add(row.base);else activeHistory.push(row.historical);
    }
    for(const {id} of manifest){
      const row=partitionSlots.get(id);
      if(row.base)activeBase.add(id);else activeHistory.push(row.historical);
    }
    viewBySignature.set(signature,historicalViews.length);
    historicalViews.push({slots:orderedSlots.sort((a,b)=>a-b),
      hiddenBorders:baseGroups.flatMap(({key},slot)=>activeBase.has(key)?[]:[slot]),borders:activeHistory});
  }
  const hydroMetadata=emit(Buffer.from(JSON.stringify(hydroObjects)),'hydro-pick/');
  const otherPhysical=[...physicalContexts.values()].filter(row=>row!==basePhysical);
  const physicalIndex=new Map([basePhysical,...otherPhysical].map((row,index)=>[row.identity,index]));
  const physicalDirectory=context=>partitionGlobePhysicalCatalog(context,GLOBE_LOD_VERSION,
    page=>emit(Buffer.from(JSON.stringify(page)),'catalog/physical/'));
  const historyDirectoryIndex=partitionGlobeHistoryCatalog({lodVersion:GLOBE_LOD_VERSION,historicalCountries,historicalBorders,
    physicalContexts:otherPhysical.map(physicalDirectory)},page=>emit(Buffer.from(JSON.stringify(page)),'catalog/pages/'));
  const historyCatalog=emit(Buffer.from(JSON.stringify({...historyDirectoryIndex,
    history:encodeGlobeHistoricalViews(historicalViews),historyTimeline:timeline.map(row=>[row.month,viewBySignature.get(row.signature),physicalIndex.get(row.physicalIdentity)])})),'catalog/');
  const territorialCatalog=partitionGlobeSpatialCatalog(describeGlobeTerritorialChunks({countryChunks,borderChunks,outlineChunks},GLOBE_LOD_VERSION),
    GLOBE_LOD_VERSION,page=>emit(Buffer.from(JSON.stringify(page)),'catalog/territorial/'));
  const basePhysicalDirectory=physicalDirectory(basePhysical);
  const startupCatalogPacks=buildGlobeCatalogPacks(territorialCatalog,basePhysicalDirectory.catalog,assets);
  return {assets,historyBounds,boundarySeed,preview:{lodVersion:GLOBE_LOD_VERSION,territorialCatalog,startupCatalogPacks,countrySlots,countryLabels,borderOwners,graticule:emit(buildGraticule()),hydroMetadata,hydroCount:hydroObjects.length,
    hasAlternateBaseBorders:historicalViews.some(({slots})=>slots.length===countrySlots.length&&slots.every((slot,i)=>slot===i)),
    physical:basePhysicalDirectory,physicalMonth:month,historySlotCount:historicalCountries.length,historyCatalog}};
}
