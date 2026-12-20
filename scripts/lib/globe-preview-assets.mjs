import {availableParallelism,freemem} from 'node:os';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {decodePhysicalResource,loadPhysicalLandGeometry,neutralLandAsset,physicalSceneContextKey} from '../../src/data/physical-land-patch.js';
import {partitionGlobeSpatialCatalog,describeGlobeTerritorialChunks} from '../../src/rendering/globe-spatial-catalog.js';
import {buildGlobeCatalogPacks,withGlobeMeshPacks} from './globe-catalog-packs.mjs';
import {alignGlobeLand,createGlobeCoasts} from './globe-coast.mjs';
import {boundarySegmentKey} from '../../src/geometry/boundary-topology-core.js';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { globeVector } from '../../src/rendering/globe-camera.js';
import { GLOBE_LODS, GLOBE_FINE_LOD, GLOBE_LOD_VERSION, validateGlobeLodChunks } from '../../src/rendering/globe-lod.js';
import {encodeGlobeHistoricalViews} from '../../src/rendering/globe-history-index.js';
import {partitionGlobeHistoryCatalog} from '../../src/rendering/globe-history-catalog.js';
import {partitionGlobePhysicalCatalog} from '../../src/rendering/globe-physical-catalog.js';
import {globeSpatialPrimitiveOrder,globePrimitiveBounds} from '../../src/rendering/globe-spatial-partition.js';
import { encodeGlobeMesh, writeGlobePosition, decodeGlobeMesh, decodeGlobeStrokes, packStrokeGeometry, packGlobeMesh, GLOBE_MESH_HEADER_BYTES, GLOBE_MESH_MAGIC, GLOBE_MESH_SHORES,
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
import { computeCountrySharedContacts } from '../../src/geometry/country-contact-core.js';
import { createCountryBoundaryOutput } from '../../src/rendering/country-boundary-output.js';
import { filterOpposingBoundaryInteriors } from '../../src/geometry/territorial-internal-boundaries.js';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const archivePath = url => url.startsWith('assets/data/') ? url : 'assets/data/' + url;
const toBuffer = value => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);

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
export function* globeSpatialChunkRanges(packet,{maxPrimitives=65_536,span=.45,cellDivisions=8,preserveOwnerOrder=true,stableCells=!packet.indices}={}){
  const order=globeSpatialPrimitiveOrder(packet,{preserveOwnerOrder,stableCells});
  // Anchor dense cuts to the geometry. An insertion earlier in Morton order
  // then changes only the adjoining packets, not the entire dated coastline.
  const values=packet.indices?packet.positions:packet.points;
  const words=new Uint32Array(values.buffer,values.byteOffset,values.length);
  const cut=id=>{
    const i=packet.indices?packet.indices[id*3]*3:packet.endpointIndices[id*2]*6;
    const key=Math.imul(words[i],2654435761)^Math.imul(words[i+1],2246822519)^Math.imul(words[i+2],3266489917);
    const mask=!packet.indices&&maxPrimitives>=32768?8191:2047;
    return (key&mask)===0;
  };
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
    if(i>first&&(i-first>=maxPrimitives||extent>span||(stableCells&&i-first>=256&&cut(order[i])))){
      yield descriptor(i);first=i;bounds=emptyChunkBounds();
    }
    for(let axis=0;axis<3;axis++){
      bounds[axis]=Math.min(bounds[axis],primitive[axis]);bounds[axis+3]=Math.max(bounds[axis+3],primitive[axis+3]);
    }
  }
  if(first<order.length)yield descriptor(order.length);
}
export function* globeMeshChunks(buffer,{maxTriangles=65_536,span=.45,cellDivisions=8,boundaryIndices,stableCells=false,includeVertexIds=false}={}){
  const mesh=decodeGlobeMesh(buffer),{positions,residuals,indices,slots}=mesh;
  const edgeCount=positions.length/3;
  const edgeKey=(a,b)=>Math.min(a,b)*edgeCount+Math.max(a,b);
  const shores=new Set();
  if(boundaryIndices)for(let i=0;i<boundaryIndices.length;i+=2)shores.add(edgeKey(boundaryIndices[i],boundaryIndices[i+1]));
  const oldHigh=new Uint32Array(positions.buffer,positions.byteOffset,positions.length),oldLow=new Uint32Array(residuals.buffer,residuals.byteOffset,residuals.length);
  for(const {ids,bounds,first,end,cell} of globeSpatialChunkRanges(mesh,{maxPrimitives:maxTriangles,span,cellDivisions,stableCells})){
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
    yield {buffer:result,bounds,first,end,cell,...(includeVertexIds?{vertices}:{}),slots:[...owners].sort((a,b)=>a-b)};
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
    writeGlobePosition(high,low,0,coordinates[at],coordinates[at+1]);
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

// An administrative project has no neighboring countries along its exterior.
// A province may also be entirely inside its parent. Keep those outlines and
// use the existing owner partitions to draw each shared segment exactly once.
export function regionalBoundaryEdges(features,roots){
  const edges=new Map();
  for(const {id,geometry} of features){
    for(const [start,end] of buildRenderableBoundarySegments(geometry)){
      const key=boundarySegmentKey(start,end);
      const edge=edges.get(key);
      if(!edge)edges.set(key,{start,end,ownerIds:[id]});
      else if(!edge.ownerIds.includes(id))edge.ownerIds.push(id);
    }
  }
  for(const edge of edges.values()){
    const root=roots.get(edge.ownerIds[0]);
    // Where a province follows the national perimeter keep the outer
    // boundary solid. A frontier with a different root stays bilateral.
    if(edge.ownerIds.length>1&&edge.ownerIds.includes(root)&&edge.ownerIds.every(id=>roots.get(id)===root))
      edge.ownerIds=[root];
  }
  return edges;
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

function prepareCoast(cell,segments){return borderGroup('coast:'+cell,segments);}
// Match the fixed display coordinates exactly, including opposite spellings of the dateline.
function globeEdgeKey([x,y],[u,v]){
  const a=(x===180?-180:x)+','+y,b=(u===180?-180:u)+','+v;
  return a<b?a+'|'+b:b+'|'+a;
}
function borderGroup(key,segments){
  const keys=segments.map(([a,b])=>globeEdgeKey(a,b)).sort();
  return {key,segments,hash:sha256(keys.join(';'))};
}

export function globeStrokeBinding({ownerGroups,dashDistances}) {
  const binding={};
  if(ownerGroups.length){
    const runs=[];
    for(let i=1;i<=ownerGroups.length;i++)
      if(ownerGroups[i]!==ownerGroups[i-1])runs.push(i,ownerGroups[i-1]);
    binding.ownerRuns=runs;
  }
  if(dashDistances)binding.dashWords=Buffer.from(dashDistances.buffer,dashDistances.byteOffset,dashDistances.byteLength).toString('base64');
  return binding;
}

function internalBorder(ids,roots) {
  const root=roots.get(ids[0]);
  if(ids.length===1)return Boolean(root)&&root!==ids[0];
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

// Spatial keys are derived from the same unordered endpoints as globeEdgeKey.
// A new contact and a removed contact therefore invalidate the same cell on
// both sides, even when a border changes ownership or crosses the dateline.
function borderCells(segments) {
  const cells=new Map();
  for(const [[x,y],[u,v]] of segments){
    const lon=Math.min(x===180?-180:x,u===180?-180:u);
    const cell=Math.floor((lon+180)/15)+24*Math.floor((Math.min(y,v)+90)/15);
    if(!cells.has(cell))cells.set(cell,[]);
    cells.get(cell).push(x,y,u,v);
  }
  return [...cells].map(([cell,array])=>{
    const points=Float64Array.from(array);
    return {cell,points,hash:sha256(new Uint8Array(points.buffer))};
  });
}

function joinBorderCell(parts) {
  const edges=new Map();
  for(const [local,{points}] of parts.entries()){
    for(let i=0;i<points.length;i+=4){
      const a=[points[i],points[i+1]],b=[points[i+2],points[i+3]];
      const key=globeEdgeKey(a,b);
      let edge=edges.get(key);
      if(!edge){edge={a,b,owners:[]};edges.set(key,edge);}
      if(edge.owners.at(-1)!==local)edge.owners.push(local);
    }
  }
  const groups=new Map();
  for(const {a,b,owners} of edges.values()){
    const id=owners.join(',');
    if(!groups.has(id))groups.set(id,{owners,values:[]});
    groups.get(id).values.push(...a,...b);
  }
  return [...groups.values()].map(({owners,values})=>{
    const points=Float64Array.from(values);
    return {owners,points,hash:sha256(new Uint8Array(points.buffer))};
  });
}

function borderMembership(features,normal,reuse) {
  const cells=new Map(),partsBySource=new Map();
  function add(key,read,token){
    let slices=key&&partsBySource.get(key);
    if(!slices){
      slices=key&&reuse?.get('border-slices',key);
      if(!slices){
        const start=performance.now();
        slices=borderCells(read());
        if(key&&reuse)reuse.put('border-slices',key,slices,performance.now()-start);
      }
      if(key)partsBySource.set(key,slices);
    }
    for(const {cell,hash,points} of slices){
      if(!cells.has(cell))cells.set(cell,[]);
      cells.get(cell).push({token,hash,points});
    }
  }
  normal.forEach(({group},i)=>add(group.hash&&'line:'+group.hash,()=>group.segments,~i));
  features.forEach(({geometry,asset},i)=>add(asset?.contentSha256&&'shape:'+asset.contentSha256,
    ()=>buildRenderableBoundarySegments(geometry),i));
  const membership=new Map();
  for(const cell of [...cells.keys()].sort((a,b)=>a-b)){
    const parts=cells.get(cell);
    const key=parts.map(part=>part.hash);
    let rows=reuse?.get('border-membership',key);
    if(!rows){
      const start=performance.now();
      rows=joinBorderCell(parts);
      if(reuse)reuse.put('border-membership',key,rows,performance.now()-start);
    }
    for(const {owners,points,hash} of rows){
      const tokens=owners.map(local=>parts[local].token).reverse();
      const id=tokens.join(',');
      if(!membership.has(id))membership.set(id,{tokens,pieces:[]});
      membership.get(id).pieces.push({cell,points,hash});
    }
  }
  return membership.values();
}

function unpackSegments(pieces){
  const segments=[];
  for(const {points} of pieces)for(let i=0;i<points.length;i+=4)
    segments.push([[points[i],points[i+1]],[points[i+2],points[i+3]]]);
  return segments;
}

// Only the compact activation masks and the local-to-global slot directory
// depend on the order of views. Cached edges contain no global slot numbers.
export function bindGlobeBorders(features,baseCount,baseGroups,roots,history,views,administrations=new Set(),reuse=null){
  const normal=[...baseGroups.map(group=>({group,dashed:!group.key.startsWith('coast:')&&internalBorder(JSON.parse(group.key),roots)})),...history];
  const masks=normal.map((_,i)=>i<baseGroups.length?1n:0n);
  const lifetimes=features.map((_,i)=>i<baseCount?1n:0n);
  views.forEach((view,i)=>{
    const bit=1n<<BigInt(i+1),hidden=new Set(view.hiddenBorders);
    for(let j=0;j<baseGroups.length;j++)if(!hidden.has(j))masks[j]|=bit;
    for(const j of view.borders)masks[baseGroups.length+j]|=bit;
    for(const j of view.slots)lifetimes[j]|=bit;
    view.borders=[];view.borderChanges=[];delete view.hiddenBorders;
  });
  const borderOwners=[],base=[],buckets=new Map(),chains=new Map();
  for(const {tokens,pieces} of borderMembership(features,normal,reuse)){
      let solid=0n,dashed=0n,active=0n,dashChain;
      const slots=[];
      for(const id of tokens){
        if(id>=0){slots.push(id);active|=lifetimes[id];}
        else if(normal[~id].dashed){dashed|=masks[~id];dashChain=~id;}
        else solid|=masks[~id];
      }
      const admin=slots.find(slot=>administrations.has(features[slot].id));
      if(admin!==undefined)dashChain??='administration:'+admin;
      active|=solid|dashed;
      if(!active)continue;
      const index=borderOwners.length;
      if(index>65535)throw Error('Too many globe border bindings');
      const style=bit=>solid&bit?1:dashed&bit?2:0;
      const initial=style(1n);
      borderOwners.push([initial,...slots]);
      const row={index,dashChain,pieces,get segments(){return unpackSegments(pieces);}};
      if(dashChain!==undefined){
        if(!chains.has(dashChain))chains.set(dashChain,[]);
        chains.get(dashChain).push(row);
      }
      if(active&1n)base.push(row);
      else{
        if(!buckets.has(active))buckets.set(active,[]);
        buckets.get(active).push(row);
      }
      views.forEach((view,i)=>{
        const mode=style(1n<<BigInt(i+1));
        if(mode!==initial)view.borderChanges.push(index*3+mode);
      });
  }
  const historical=[...buckets.values()];
  let index=0;
  for(const mask of buckets.keys()){
    views.forEach((view,i)=>{if(mask&(1n<<BigInt(i+1)))view.borders.push(index);});
    index++;
  }
  // Compute cumulative phase before cutting chains into spatial packets.
  for(const rows of chains.values()){
    const key=[rows.map(row=>row.pieces.map(piece=>piece.hash)),GLOBE_LODS];
    const hit=reuse?.get('border-phase',key);
    if(hit){rows.forEach((row,i)=>{row.dashes=hit[i];});continue;}
    for(const lod of GLOBE_LODS){
      const coords=rows.map(row=>borderCoordinates(row.segments,lod.maxEdgeDegrees));
      const distances=borderDashDistances(coords.flat());
      let start=0;
      rows.forEach((row,i)=>{
        const points=coords[i],end=start+points.length/2;
        (row.dashes??=[]).push({points,distances:distances.subarray(start,end)});
        start=end;
      });
    }
    if(reuse)reuse.put('border-phase',key,rows.map(row=>row.dashes));
  }
  return {borderOwners,base,historical};
}

export function packGlobeBorders(groups,lod=GLOBE_LODS[GLOBE_FINE_LOD]){
  const solid={coordinates:[],slots:[]},dashed={coordinates:[],slots:[],distances:[]};
  for(const row of groups){
    const {index,dashes}=row;
    const dash=dashes?.[lod.id],target=dash?dashed:solid;
    const points=dash?.points??borderCoordinates(row.segments,lod.maxEdgeDegrees);
    if(dash)for(const distance of dash.distances)target.distances.push(distance);
    for(const value of points)target.coordinates.push(value);
    for(let i=0;i<points.length;i+=4)target.slots.push(index);
  }
  const encode=({coordinates,slots,distances})=>coordinates.length?
    encodeGlobeStrokes(coordinates,null,Uint16Array.from(slots),distances&&Float32Array.from(distances)):null;
  return {solid:encode(solid),dashed:encode(dashed)};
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

function readGlobeLakes({ hydro, hydroPath, readPinnedData }) {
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
  const lakes = [];
  const includeFeature = row => row.category==='lake';
  for (const pack of packSpecs.values()) {
    const compressed=shards.get(pack.shard).subarray(pack.offset,pack.offset+pack.length);
    for (const feature of decodeHydroPack(gunzipSync(compressed),pack.id,{featureMetadata,stages,includeFeature})) {
      lakes.push(feature);
    }
  }
  return lakes;
}

// Native contact ordering and reference orientation depend on both operands.
// Keep their order in the key and batch only the missing pairs.
function cachedContacts(reuse) {
  if (!reuse) return computeCountrySharedContacts;
  return pairs => {
    const missing = [], result = [];
    for (const [index, pair] of pairs.entries()) {
      const key = pair.map(row => [row.id, row.geometryKey]);
      const hit = reuse.get('border-contact', key);
      if (hit !== undefined) result[index] = hit;
      else missing.push({ index, key, pair });
    }
    const calculated = computeCountrySharedContacts(missing.map(row => row.pair));
    for (const [index, row] of missing.entries()) {
      result[row.index] = reuse.put('border-contact', row.key, calculated[index]);
    }
    return result;
  };
}

// Each independently prepared mesh uses local indices. Reapply the current
// logical slot and vertex offset when putting the pieces in their usual pack.
function combineLakeMeshes(rows) {
  const positions = new Int32Array(rows.reduce((count, row) => count + row.mesh.positions.length, 0));
  const indices = new Uint32Array(rows.reduce((count, row) => count + row.mesh.triangleIndices.length, 0));
  const lines = new Uint32Array(rows.reduce((count, row) => count + row.mesh.lineIndices.length, 0));
  const slots = new Uint16Array(positions.length / 2);
  let start = 0, triangleOffset = 0, lineOffset = 0;
  for (const { mesh, slot } of rows) {
    positions.set(mesh.positions, start * 2);
    const end = start + mesh.positions.length / 2;
    slots.fill(slot, start, end);
    for (const index of mesh.triangleIndices) indices[triangleOffset++] = index + start;
    for (const index of mesh.lineIndices) lines[lineOffset++] = index + start;
    start = end;
  }
  return { positions, indices, lines, slots };
}

export async function buildGlobePreviewAssets({
  territorial, physical, prepared, hydro, hydroPath, month, readPinnedData, readPinnedDataBatch, readGeometryAssets,
  boundaryIdentity, computeLabelAnchor, regional = false, worldGlobe, progress = () => {},
  development, reuse, geometryCache, baseInputs, hydroInputs, acceptBase, baseDependencies = () => [], pinnedDependency,
}) {
  const { resolvePhysicalWaterObjects, hiddenBuiltinLakeIds, physicalWaterContextKey, physicalWaterReferenceView } = await import('../../src/data/physical-water-model.js');
  const { timelineObjectKey } = await import('../../src/document/timeline-records.js');
  const assets = new Map();
  const startup=development?.startup;
  const sharedLand=worldGlobe?.landSurface;
  const dated=Boolean(startup);
  // Regional catalogs reference world-owned land packets without copying
  // their bytes into a second persistent project cache.
  const transportAssets=sharedLand?{
    get:path=>assets.get(path)??worldGlobe.assets.get(path),
    set:(path,bytes)=>{if(!worldGlobe.assets.has(path))assets.set(path,bytes);},
  }:assets;
  let outputAssets = assets;
  async function captureAssets(build) {
    const parent = outputAssets;
    outputAssets = new Map();
    try {
      return { ...await build(), assets: outputAssets };
    } finally {
      outputAssets = parent;
    }
  }
  function attachAssets(group) {
    for (const [path, bytes] of group.assets) outputAssets.set(path, bytes);
  }
  function source(spec) {
    if (spec.encoding !== 'gzip') throw new Error('Unexpected globe preview source encoding: ' + spec.url);
    const bytes = readPinnedData(archivePath(spec.url));
    if (bytes.length !== spec.compressedBytes || sha256(bytes) !== spec.sha256) throw new Error('Globe preview source integrity mismatch: ' + spec.url);
    const result = gunzipSync(bytes, { maxOutputLength: spec.decodedBytes });
    if (result.length !== spec.decodedBytes) throw new Error('Globe preview source size mismatch: ' + spec.url);
    return result;
  }
  function emit(decoded, directory = '', level = 3) {
    const input=new Uint8Array(decoded);
    const key=reuse&&directory==='paths/'?[sha256(input),level]:null;
    const bytes = key?(reuse.get('stroke-gzip',key)??reuse.put('stroke-gzip',key,gzipSync(input,{level}))):gzipSync(input,{level});
    const digest = sha256(bytes);
    const url = 'assets/data/globe-preview/' + directory + 'sha256-' + digest + '.bin.gz';
    outputAssets.set(url, bytes);
    return { url, sha256: digest, encoding: 'gzip', compressedBytes: bytes.length, decodedBytes: decoded.byteLength };
  }
  function preparedMeshSpec(geometry) {
    if(prepared.algorithmVersion!==engine.MESH_ALGORITHM_REVISION)return null;
    const digest = sha256(JSON.stringify([geometry.type, geometry.coordinates]));
    return prepared.meshes[digest];
  }
  function preparedMeshSources(spec) {
    return !spec ? [] : spec.storageLayout === preparedMeshDeltaLayout ? [spec.base, spec.replacement] : [spec];
  }
  function meshInputIdentity(spec) {
    return [spec, preparedMeshSources(spec).map(input => pinnedDependency?.(archivePath(input.url)))];
  }
  function countryMeshInputs(asset, lod, spec) {
    return [asset.contentSha256, lod.maxEdgeDegrees, meshInputIdentity(spec)];
  }
  function readCountryMeshInputs(features) {
    const specs = features.map(feature => preparedMeshSpec(feature.geometry));
    if (readPinnedDataBatch) {
      const paths = new Set();
      const lod = GLOBE_LODS[GLOBE_FINE_LOD];
      for (const [i, spec] of specs.entries()) {
        if (!spec || reuse?.has('country-mesh', countryMeshInputs(features[i].asset, lod, spec))) continue;
        for (const input of preparedMeshSources(spec)) paths.add(archivePath(input.url));
      }
      if (paths.size) readPinnedDataBatch([...paths]);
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
  function emitPackedMesh(buffer,dir){
    // Current countries share spatial cells, so only repack changed cells.
    if(!reuse||dir!=='countries/')return emit(packGlobeMesh(buffer),dir,7);
    const key=sha256(new Uint8Array(buffer));
    const hit=reuse.get('country-cell',key);
    if(hit){
      outputAssets.set(hit.spec.url,hit.bytes);
      return hit.spec;
    }
    const spec=emit(packGlobeMesh(buffer),dir,7);
    reuse.put('country-cell',key,{spec,bytes:outputAssets.get(spec.url)});
    return spec;
  }
  const emitMeshChunks=(buffer,dir,lod,boundaryIndices,historySlot)=>{
    const rows=[];
    for(const {buffer:part,...row} of globeMeshChunks(buffer,{boundaryIndices,maxTriangles:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions,stableCells:historySlot!==undefined})){
      if(historySlot!==undefined){
        if(row.slots.length!==1||row.slots[0]!==historySlot)throw Error('Unexpected historical mesh owner');
        // The directory binds this single-owner packet to its dated slot.
        // Keep identical slices content-addressable across time.
        decodeGlobeMesh(part).slots.fill(0);
      }
      rows.push({...row,lod:lod.id,spec:emitPackedMesh(part,dir)});
    }
    return rows;
  };
  // Shared path bytes; only fully bound packets can share draw state.
  const strokeGeometry=new Map();
  function emitStroke(part){
    const packet=decodeGlobeStrokes(part),geometry=packStrokeGeometry(packet);
    const digest=sha256(new Uint8Array(geometry));
    if(!strokeGeometry.has(digest))strokeGeometry.set(digest,emit(geometry,'paths/',6));
    return {...strokeGeometry.get(digest),strokeId:sha256(new Uint8Array(part)),...globeStrokeBinding(packet)};
  }
  // A cache entry owns the final bytes as well as their catalog records.
  // Include owner bindings and dash distances in the digest, not just the path.
  function rememberChunks(kind,key,chunks,descriptor) {
    const files=new Map(chunks.map(({spec:{url}})=>[url,outputAssets.get(url)]));
    reuse.put(kind,key,{chunks,descriptor,assets:files});
  }
  const emitStrokeChunks=(buffer,lod,preserveOwnerOrder=true)=>{
    const key=reuse&&preserveOwnerOrder&&[sha256(new Uint8Array(buffer)),lod.id,preserveOwnerOrder];
    const hit=key&&reuse.get('stroke-chunks',key);
    if(hit){attachAssets(hit);return hit.chunks;}
    const rows=[];
    for(const {buffer:part,...row} of globeStrokeChunks(buffer,{maxSegments:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions,preserveOwnerOrder}))
      rows.push({...row,lod:lod.id,spec:emitStroke(part)});
    if(key)rememberChunks('stroke-chunks',key,rows);
    return rows;
  };
  const lodChunks=build=>validateGlobeLodChunks(GLOBE_LODS.flatMap(build),GLOBE_LOD_VERSION);
  const packBorderLods=groups=>lodChunks(lod=>{
    const {solid,dashed}=packGlobeBorders(groups,lod);
    return [...(solid?emitStrokeChunks(solid,lod,false):[]),
      ...(dashed?emitStrokeChunks(dashed,lod,false).map(row=>({...row,dashed:true})):[])];
  });
  function emitBorderLods(groups){
    if(!groups.length)return [];
    // Bind global indices only in the directory. Geometry bytes and cached
    // phase data are independent of insertion of an earlier historical slot.
    const batches=new Map();
    for(const row of groups){
      const origin=row.pieces[0].cell;
      const cell=Math.floor(origin/96)*6+Math.floor(origin%24/4);
      if(!batches.has(cell))batches.set(cell,[]);
      batches.get(cell).push(row);
    }
    const chunks=[];
    for(const batch of batches.values()){
      const key=[GLOBE_LODS,batch.map(row=>[row.pieces.map(piece=>piece.hash),
        row.dashes?.map(dash=>sha256(new Uint8Array(dash.distances.buffer,dash.distances.byteOffset,dash.distances.byteLength)))])];
      const hit=reuse?.get('border-packets',key);
      let local;
      if(hit){attachAssets(hit);local=hit.chunks;}
      else{
        local=packBorderLods(batch.map((row,index)=>({index,dashes:row.dashes,get segments(){return row.segments;}})));
        if(reuse)rememberChunks('border-packets',key,local);
      }
      const bind=slot=>batch[slot].index;
      for(const {spec,slots,...row} of local){
        const ownerRuns=spec.ownerRuns.map((value,i)=>i%2?bind(value):value);
        const strokeId=sha256(JSON.stringify([spec.strokeId,ownerRuns]));
        chunks.push({...row,slots:slots.map(bind),spec:{...spec,ownerRuns,strokeId}});
      }
    }
    return validateGlobeLodChunks(chunks,GLOBE_LOD_VERSION);
  }
  // A single dated view can share all bound packets, even after a name
  // change or when another month selects exactly the same topology.
  const administrations=new Set(territorial.readIndex.identities.filter(row=>
    row.properties.metadata?.occupationHistory?.some(entry=>entry.phase==='wartime')).map(row=>row.id));
  function singleViewBorders(rows,groups,roots){
    const key=development&&reuse?[
      rows.map(f=>[f.id,f.asset.contentSha256,roots.get(f.id),administrations.has(f.id)]),
      groups.map(g=>[g.key,g.hash]),GLOBE_LODS,
    ]:null;
    const cached=key&&reuse.get('bound-strokes',key);
    if(cached){attachAssets(cached);return cached;}
    const {base,borderOwners}=bindGlobeBorders(rows,rows.length,groups,roots,[],[],administrations,reuse);
    const parent=outputAssets;
    outputAssets=new Map();
    try{
      const value={owners:borderOwners,chunks:emitBorderLods(base),assets:outputAssets};
      if(key)reuse.put('bound-strokes',key,value);
      return value;
    }finally{
      const emitted=outputAssets;outputAssets=parent;
      for(const [path,bytes] of emitted)parent.set(path,bytes);
    }
  }
  await import('../../src/rendering/workers/polygon-mesh-core.js');
  const engine = globalThis.PandoLabPolygonMeshCore;
  function physicalChunks(geometry,id){
    const land=id==='neutral-land';
    const spec=preparedMeshSpec(geometry);
    const key=reuse&&[sha256(JSON.stringify(geometry)),land,meshInputIdentity(spec)];
    const cached=reuse?.get('physical-chunks',key);
    if(cached){attachAssets(cached);return cached.chunks;}
    const chunks=lodChunks(lod=>{
      const {positions,indices,boundaryIndices}=physicalMesh(geometry,id,lod,spec,key?.[0]);
      return emitMeshChunks(encodeGlobeMesh({coordinates:positions,indices}),land?'land/':'waters/',lod,land?undefined:boundaryIndices);
    });
    if(reuse)rememberChunks('physical-chunks',key,chunks);
    return chunks;
  }
  const physicalMesh=(geometry,id,lod,fineSpec,geometryKey)=>{
    const spec=lod.id===GLOBE_FINE_LOD?fineSpec:null;
    const inputs=[geometryKey,id==='neutral-land',lod.maxEdgeDegrees,meshInputIdentity(spec)];
    const prior=reuse?.get('physical-mesh',inputs);
    if(prior)return prior;
    const started=performance.now();
    const packet=preparedMesh(spec);
    if(packet)return reuse?reuse.put('physical-mesh',inputs,packet,performance.now()-started):packet;
    const mesh=engine.buildPolygonMeshFeatures([{id,geometry}],{validate:true,fillOnly:id==='neutral-land',maxEdgeDegrees:lod.maxEdgeDegrees});
    const result={positions:Float64Array.from(mesh.positions,value=>value*1e-6),indices:mesh.triangleIndices,boundaryIndices:mesh.lineIndices};
    return reuse?reuse.put('physical-mesh',inputs,result,performance.now()-started):result;
  };
  async function prepareBase() {
    const read=validateBuiltinReadIndex(territorial);
    const resolve=target=>resolveBuiltinWorldGeometry(territorial,read,target).sort((a,b)=>a.owner.localeCompare(b.owner));
    const baseRows=resolve(development?.target??month);
    const features=readBuiltinGeometryRows(baseRows,readGeometryAssets,[],geometryCache);
    const computeContacts = cachedContacts(reuse);
    // Keep source order deterministic regardless of tier completion order.
    async function meshTiers(rows,specs,accept){
      const workers=[];
      const width=Math.max(1,Math.min(4,availableParallelism()-1,Math.floor(freemem()/1024**3/2)));
      async function prepare(i,lane){
        const {id,geometry,asset}=rows[i];
        const identity={id:asset.id,version:asset.version,contentSha256:asset.contentSha256};
        const missing=[];
        const tiers=GLOBE_LODS.map(lod=>{
          const spec=lod.id===GLOBE_FINE_LOD?specs[i]:null;
          const key=countryMeshInputs(asset,lod,spec);
          const hit=reuse?.get('country-mesh',key);
          if(hit)return {id,geometry:identity,...hit};
          const packet=preparedMesh(spec);
          if(packet){
            const mesh={vertices:packet.positions,indices:packet.indices};
            reuse?.put('country-mesh',key,mesh);
            return {id,geometry:identity,...mesh};
          }
          missing.push({key,lod});
        });
        if(missing.length){
          const worker=workers[lane]??=new Worker(new URL('./globe-country-worker.mjs',import.meta.url),{execArgv:[]});
          const pending=once(worker,'message'),started=performance.now();
          worker.postMessage({id,geometry,edges:missing.map(({lod})=>lod.maxEdgeDegrees)});
          const [packets]=await pending;
          missing.forEach(({key,lod},j)=>{
            reuse?.put('country-mesh',key,packets[j],(performance.now()-started)/missing.length);
            tiers[lod.id]={id,geometry:identity,...packets[j]};
          });
        }
        return tiers;
      }
      try{
        for(let i=0;i<rows.length;i+=width){
          const batch=await Promise.all(rows.slice(i,i+width).map((_,lane)=>prepare(i+lane,lane)));
          batch.forEach((tiers,lane)=>accept(tiers,i+lane));
          if(i%50<width)progress('country meshes '+Math.min(i+width,rows.length)+'/'+rows.length);
        }
      }finally{await Promise.all(workers.filter(Boolean).map(worker=>worker.terminate()));}
    }
    let countryChunks,countrySlots,preparedCountries;
    if(!dated){
    const baseMeshSpecs = readCountryMeshInputs(features);
    const tiers=GLOBE_LODS.map(()=>[]);
    progress('country tessellation '+features.length);
    await meshTiers(features,baseMeshSpecs,rows=>rows.forEach((row,i)=>tiers[i].push(row)));
    progress('country partitions and compression');
    countryChunks=lodChunks(lod=>{
      const packet=combineGlobeCountryMeshes(tiers[lod.id]);
      tiers[lod.id]=null;
      if(lod.id===GLOBE_FINE_LOD)preparedCountries=packet;
      return emitMeshChunks(packet.buffer,'countries/',lod);
    });
    countrySlots=preparedCountries.countrySlots;
    }
    const readGeometry = async spec => decodePhysicalResource(spec,source(spec));
    const physicalContexts=new Map(),waterParts=new Map();
    // Related maps share the same pinned physical catalog. Use both the
    // world's aligned substrate and its exact coast input, including historical
    // editions. Never derive a continental exterior from one regional subset.
    const landSurface=sharedLand??{landParts:new Map(),coastLand:new Map(),groups:new Map(),
      prepare:prepareCoast};
    landSurface.prepare=prepareCoast;
    const {landParts,coastLand}=landSurface,selectCoasts=createGlobeCoasts(landSurface,reuse);
    const replacementIds=physical.waterObjects.geometries.flatMap(row=>(row.replaces??[]).map(ref=>ref.id));
    const lakeStarts=physical.waterObjects.builtinLakeStarts??[];
    const waterIds=[...new Set([...physical.waterObjects.identities.map(row=>row.objectRef.id),...replacementIds,...lakeStarts.map(row=>row.id)])];
    async function preparePhysical(target){
      const selected=resolvePhysicalWaterObjects(physical.waterObjects,target)
        .sort((a,b)=>timelineObjectKey(a.objectRef).localeCompare(timelineObjectKey(b.objectRef)));
      const coastEdition=neutralLandAsset(physical.modernCoast?.asset,physical.neutralLandPeriods,target);
      const landSpec=coastEdition??physical.asset;
      const hidden=hiddenBuiltinLakeIds(physical.waterObjects,target);
      const identity=physicalSceneContextKey(physicalWaterContextKey(selected,hidden),landSpec);
      if(physicalContexts.has(identity))return physicalContexts.get(identity);
      const land=[];
      if(landSpec){
        if(!landParts.has(landSpec.sha256)){
          if(sharedLand)throw Error('Related project requested an unprepared land edition');
          progress("land alignment");
          const sourceLand=await loadPhysicalLandGeometry(landSpec,{loadGeometry:readGeometry,loadPatch:readGeometry});
          // An explicit coastline edition owns its entire validity window.
          // Only the undated fallback needs its exterior reconciled with the
          // approved modern territory snapshot, once for all historical views.
          const alignTerritorialExterior=!coastEdition||coastEdition.alignTerritorialExterior===true;
          const modern=dated&&alignTerritorialExterior&&!regional?readBuiltinGeometryRows(resolve(month),readGeometryAssets):features;
          const aligned=!regional&&alignTerritorialExterior&&modern.length>0;
          const shape=aligned?alignGlobeLand(sourceLand,modern):sourceLand;
          progress("land tessellation");
          coastLand.set(landSpec.sha256,{sha256:aligned?sha256(JSON.stringify(shape)):landSpec.sha256,geometry:shape,
            included:aligned?new Set(modern.map(f=>f.asset.contentSha256)):null});
          const chunks=physicalChunks(shape,'neutral-land');
          landParts.set(landSpec.sha256,{id:'neutral-land',chunks});
        }
        land.push(landParts.get(landSpec.sha256));
      }
      const waters=[];
      for(const row of selected){
        const asset=row.assets.asset,id=row.objectRef.id;
        if(!waterParts.has(asset.sha256)){
          const geometry=await readGeometry(asset);
          const chunks=physicalChunks(geometry,id);
          waterParts.set(asset.sha256,{chunks,bounds:coordinateBounds(geometry.coordinates)});
        }
        const {chunks,bounds}=waterParts.get(asset.sha256);
        const {entityKind:category,layerId:layer_id,name,source,sourceId}=row.identity;
        const provenance=row.assets.coastlineProvenance;
        waters.push({id,chunks,feature:{id,__awBounds:bounds,properties:{pandolab_id:id,category,layer_id,name,source:provenance?.source||source,source_id:provenance?.sourceId||sourceId||id,physical_water:true}}});
      }
      const visibility=physicalWaterReferenceView(physical.waterObjects,selected,true,hidden);
      const hiddenLakeIds = waterIds.filter(id => !visibility.isActive(id));
      const descriptor = { identity, land, landKey: landSpec?.sha256, waters, hiddenLakeIds };
      physicalContexts.set(identity,descriptor);
      return descriptor;
    }
    const basePhysical=await preparePhysical(development?.target??month);
    if(!development)await preparePhysical(null);
    const rootsOf=rows=>new Map(rows.map(({owner,rootId})=>[owner,rootId]));
    const physicalRecords=physical.waterObjects.timelineRecords;
    const coastRecords={lifetimes:lakeStarts,geometryBindings:physical.neutralLandPeriods??[]};
    if(!development)for(const target of globeHistoryMonths(month,physicalRecords,coastRecords))await preparePhysical(target);
    const keys=rows=>rows.map(({owner,asset})=>globeTerritoryKey(owner,asset));
    const signatureOf=(keys,roots,landKey)=>JSON.stringify([keys,[...roots.values()],landKey]);
    const align=feature=>({...feature,boundaryGeometryRevision:feature.asset.contentSha256});
    const baseRoots=rootsOf(baseRows);
    const baseKeys=keys(baseRows),slotByKey=new Map(baseKeys.map((key,slot)=>[key,slot]));
    const baseSignature=signatureOf(baseKeys,baseRoots,basePhysical.landKey),worlds=new Map(),versions=new Map(),timeline=[];
    // Reserve identifiers from metadata only. Never renumber an existing GPU slot
    // according to the order in which developers visit historical dates.
    const historyKeys=dated?startup.keys:development?[...new Set(read.records.geometryBindings
      .filter(row=>row.objectRef.domain==='territorial')
      .map(row=>globeTerritoryKey(row.objectRef.id,row.geometryRef))
      .filter(key=>!slotByKey.has(key)))].sort():null;
    const targets=development?[month]:globeHistoryMonths(month,read.records,physicalRecords,coastRecords);
    for(const target of targets){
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
    const versionFeatures=readBuiltinGeometryRows([...versions.values()],readGeometryAssets,features,geometryCache);
    const historyBounds=development?{development:true}:emit(Buffer.from(JSON.stringify(buildHistoryPreviewBounds(
      territorial,[...features,...versionFeatures],readGeometryAssets,geometryCache))),'inspection/');
    const featureBySlot=[...features,...versionFeatures].map(align);
    versionFeatures.forEach((feature,index)=>slotByKey.set(globeTerritoryKey(feature.id,feature.asset),countrySlots.length+index));
    progress("label anchors "+featureBySlot.length);

    const labels=resolveCountryLabelPositions(featureBySlot,Array.from(worlds.values(),world=>world.keys.map(key=>slotByKey.get(key))),feature=>{
      const inputs = [feature.id, feature.asset.contentSha256];
      const cached = reuse?.get('label-anchor', inputs);
      if (cached !== undefined) return cached;
      const result = computeLabelAnchor(feature);
      return reuse ? reuse.put('label-anchor', inputs, result ?? null) : result;
    });
    progress("current borders");
    const boundarySeed=buildCountryBoundarySeed({features:features.map(align),labels,month,...boundaryIdentity,computeContacts});
    const countryLabels=dated?null:countryLabelMetadata(decodeGlobeMesh(preparedCountries.buffer),countrySlots,labels);
    if(boundarySeed.spec.month!==month)throw Error('Three.js boundaries were prepared for another month');
    const {segments:sharedBoundaries}=JSON.parse(gunzipSync(boundarySeed.bytes,{maxOutputLength:boundarySeed.spec.decodedBytes}));
    const baseGroups=globeBorderGroups(regional?regionalBoundaryEdges(features,baseRoots).values():sharedBoundaries);
    progress("coast groups");
    const coastSlots=new Map();
    // A coast has a mask slot but no political owners. Identical sections
    // keep that slot across changes of sovereignty and water-only periods.
    selectCoasts(coastLand.get(basePhysical.landKey),features,(_cell,_segments,group)=>{
      baseGroups.push(group);
      const ref={base:group.key};
      coastSlots.set(group.hash,ref);
      return ref;
    });
    if(dated){
      const reserved=new Map([...startup.base,...historyKeys].map((key,i)=>[key,i]));
      const active=baseKeys.map(key=>reserved.get(key));
      if(active.some(slot=>slot===undefined))throw Error('Unreserved development territory');
      const changed=features.flatMap((feature,i)=>active[i]>=startup.base.length?[i]:[]);
      const historicalCountries=[],rows=changed.map(i=>features[i]);
      await meshTiers(rows,readCountryMeshInputs(rows),(tiers,i)=>{
        const j=changed[i],slot=active[j];
        const packets=tiers.map(row=>combineGlobeCountryMeshes([row],{slotOffset:slot}));
        const packet=packets[GLOBE_FINE_LOD];
        historicalCountries.push({...packet.countrySlots[0],slot,
          label:countryLabelMetadata(decodeGlobeMesh(packet.buffer),packet.countrySlots,[labels[j]])[features[j].id]??null,
          countryChunks:lodChunks(lod=>emitMeshChunks(packets[lod.id].buffer,'historical/countries/',lod,undefined,slot))});
      });
      const bound=singleViewBorders(featureBySlot,baseGroups,baseRoots);
      const owners=bound.owners.map(([mode,...ids])=>[mode,...ids.map(i=>active[i])]);
      const historicalBorders=bound.chunks.length?[{chunks:bound.chunks}]:[];
      const view={slots:active.sort((a,b)=>a-b),borderChanges:[],borders:historicalBorders.map((_,i)=>i)};
      return {basePhysical,physicalContexts,historicalCountries,historicalBorders,owners,view,
        landSurface:sharedLand??{landParts,coastLand,groups:landSurface.groups}};
    }
    const historicalCountries=new Array(versionFeatures.length);
    const missing=[],indices=[],sliceKeys=[];
    versionFeatures.forEach(({id,asset,geometry},index)=>{
      const slot=countrySlots.length+index;
      const key=reuse&&[id,asset.id,asset.version,asset.contentSha256,labels[slot],meshInputIdentity(preparedMeshSpec(geometry))];
      const hit=reuse?.get('historical-country',key);
      if(hit){
        attachAssets(hit);
        // Stored history packets use owner zero. Only directory membership
        // changes if an earlier period was inserted or dropped.
        historicalCountries[index]={...hit.descriptor,countryChunks:hit.chunks.map(row=>({...row,slots:[slot]}))};
      }else{
        indices.push(index);
        sliceKeys.push(key);
        missing.push(versionFeatures[index]);
      }
    });
    progress('historical tessellation '+missing.length+'/'+versionFeatures.length);
    await meshTiers(missing,readCountryMeshInputs(missing),(rows,i)=>{
      const index=indices[i],slot=countrySlots.length+index;
      const packets=rows.map(row=>combineGlobeCountryMeshes([row],{slotOffset:slot}));
      const packet=packets[GLOBE_FINE_LOD];
      const descriptor={...packet.countrySlots[0],label:countryLabelMetadata(decodeGlobeMesh(packet.buffer),packet.countrySlots,[labels[slot]])[missing[i].id]??null,
        countryChunks:lodChunks(lod=>emitMeshChunks(packets[lod.id].buffer,historyDirectory+'countries/',lod,undefined,slot))};
      historicalCountries[index]=descriptor;
      if(reuse)rememberChunks('historical-country',sliceKeys[i],descriptor.countryChunks,descriptor);
    });
    progress('historical borders '+worlds.size);
    // Reuse contact topology across the dated catalog views.
    // The partition output only re-encodes owner groups touched by changed shapes.
    const topology=createCountrySharedBoundaryState({computeContacts}),output=createCountryBoundaryOutput();
    const partitionInputs=new Map(),partitionSlots=new Map(),normalHistory=[],historicalViews=[],viewBySignature=new Map([[baseSignature,-1]]);
    const baseHashes=new Map(baseGroups.map(group=>[group.key,group.hash]));
    let priorRegional=new Map();
    // Cache absolute contact lists, not deltas against the preceding month.
    // Skipped views never advance the incremental topology or its revision map.
    const contactGroups=new Map(),priorGroups=new Map();
    function contactsForView(partitions,world){
      const inputs=reuse&&[regional,partitions.map(f=>[f.id,f.asset.contentSha256,regional?world.roots.get(f.id):null])];
      const cached=reuse?.get('border-view',inputs);
      if(cached){
        const groups=[];
        for(const [id,hash] of cached){
          const group=contactGroups.get(hash)??reuse.get('border-lines',hash);
          if(!group)break;
          contactGroups.set(hash,group);
          groups.push({id,group});
        }
        if(groups.length===cached.length)return groups;
      }
      const start=performance.now();
      if(regional){
        const edges=regionalBoundaryEdges(partitions,world.roots);
        const removed=[...priorRegional.keys()].filter(key=>!edges.has(key)).map(key=>[key,null]);
        output.patch([...removed,...edges],world.month);
        priorRegional=edges;
      }else{
        topology.replace(partitions);
        const changes=topology.changedEdges();
        const landContacts=new Set(filterOpposingBoundaryInteriors(changes.flatMap(([,edge])=>edge?[edge]:[])));
        output.patch(changes.map(([key,edge])=>[key,landContacts.has(edge)?edge:null]),world.month);
      }
      // Allegiance only affects styling below. It cannot move a shared line.
      const {manifest,changed}=output.select(partitions.map(feature=>feature.id),partitionInputs);
      partitionInputs.clear();
      for(const {id,revision} of manifest)partitionInputs.set(id,revision);
      for(const {id,segments} of changed){
        const group=borderGroup(id,segments.map(({start,end})=>[start,end]));
        if(reuse&&!contactGroups.has(group.hash))reuse.put('border-lines',group.hash,group);
        contactGroups.set(group.hash,group);
        priorGroups.set(id,group);
      }
      const groups=manifest.map(({id})=>({id,group:priorGroups.get(id)}));
      if(reuse)reuse.put('border-view',inputs,groups.map(({id,group})=>[id,group.hash]),performance.now()-start);
      return groups;
    }
    for(const [signature,world] of worlds){
      if(signature===baseSignature)continue;
      const orderedSlots=world.keys.map(key=>slotByKey.get(key));
      const partitions=orderedSlots.map(slot=>featureBySlot[slot]);
      const manifest=contactsForView(partitions,world);
      for(const {id,group} of manifest){
        const ownerIds=JSON.parse(id);
        const dashed=internalBorder(ownerIds,world.roots),key=group.hash+':'+Number(dashed);
        const matchesBase=group.hash===baseHashes.get(id)&&dashed===internalBorder(ownerIds,baseRoots);
        if(matchesBase){partitionSlots.set(id,{base:true});continue;}
        if(!partitionSlots.has(key))partitionSlots.set(key,{historical:
          normalHistory.push({group,dashed})-1});
        partitionSlots.set(id,partitionSlots.get(key));
      }
      const activeBase=new Set(),activeHistory=[];
      const coasts=selectCoasts(coastLand.get(world.landKey),partitions,(_cell,_segments,group)=>{
        if(!coastSlots.has(group.hash))coastSlots.set(group.hash,{historical:
          normalHistory.push({group,dashed:false})-1});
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
        hiddenBorders:baseGroups.flatMap(({key},slot)=>activeBase.has(key)?[]:[slot]),borders:[...new Set(activeHistory)]});
    }
    progress("border partitions and compression");
    const single=development?singleViewBorders(featureBySlot,baseGroups,baseRoots):null;
    const {base,historical,borderOwners}=single?{historical:[],borderOwners:single.owners}:
      bindGlobeBorders(featureBySlot,countrySlots.length,baseGroups,baseRoots,normalHistory,historicalViews,administrations,reuse);
    const borderChunks=single?single.chunks:emitBorderLods(base);
    const historicalBorders=historical.map(groups=>({chunks:emitBorderLods(groups)}));
    const territorialCatalog=partitionGlobeSpatialCatalog(describeGlobeTerritorialChunks({countryChunks,borderChunks},GLOBE_LOD_VERSION),
      GLOBE_LOD_VERSION,page=>emit(Buffer.from(JSON.stringify(page)),'catalog/territorial/'));
    const graticule=emit(buildGraticule());
    return {
      basePhysical, physicalContexts, countrySlots, countryLabels, borderOwners, graticule, territorialCatalog,
      boundarySeed, historyBounds, historyKeys, historicalCountries, historicalBorders, timeline, viewBySignature, historicalViews,
      // A related project borrows the world's geometry and coast group cache.
      landSurface: sharedLand ? null : {landParts,coastLand,groups:landSurface.groups},
      dependencies: baseDependencies(),
    };
  }

  const buildBase = () => captureAssets(prepareBase);
  const base = reuse ? await reuse.checkpoint('globe-base', baseInputs, buildBase, acceptBase) : await buildBase();
  attachAssets(base);

  function prepareLakes() {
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

    const byMask = new Map(), geometryKeys = new WeakMap(), workingMeshes = new WeakMap();
    const lakes = readGlobeLakes({ hydro, hydroPath, readPinnedData });
    if(development)for(const lake of lakes)hydroSlot(lake);
    for (const { hiddenLakeIds } of base.physicalContexts.values()) {
      const mask = JSON.stringify(hiddenLakeIds);
      if (byMask.has(mask)) continue;
      progress('lake meshes');
      const hidden = new Set(hiddenLakeIds), byZoom = new Map();
      for (const feature of lakes) {
        if (hidden.has(feature.id)) continue;
        const zoom = feature.properties.min_zoom;
        if (!byZoom.has(zoom)) byZoom.set(zoom, []);
        byZoom.get(zoom).push(feature);
      }
      const levels = [];
      for (const [minZoom, features] of byZoom) {
        const objectSlots = features.map(hydroSlot);
        const inputs=reuse&&features.map((feature,i)=>{
          if(!geometryKeys.has(feature))geometryKeys.set(feature,sha256(JSON.stringify(feature.geometry)));
          return [objectSlots[i],geometryKeys.get(feature)];
        });
        const cached=reuse?.get('lake-chunks',inputs);
        if(cached){
          attachAssets(cached);
          levels.push({chunks:cached.chunks,minZoom});
          continue;
        }
        const chunks = lodChunks(lod => {
          const rows = features.map((feature, index) => {
            if (!workingMeshes.has(feature)) workingMeshes.set(feature, []);
            const tiers = workingMeshes.get(feature);
            const key = [geometryKeys.get(feature), lod.maxEdgeDegrees];
            let mesh = tiers[lod.id] ?? reuse?.get('lake-mesh', key);
            if (!mesh) {
              const started = performance.now();
              const { positions, triangleIndices, lineIndices } = engine.buildPolygonMeshFeatures(
                [feature], { validate: true, maxEdgeDegrees: lod.maxEdgeDegrees });
              mesh = { positions, triangleIndices, lineIndices };
              reuse?.put('lake-mesh', key, mesh, performance.now() - started);
            }
            tiers[lod.id] = mesh;
            return { mesh, slot: objectSlots[index] };
          });
          const { positions, indices, slots, lines } = combineLakeMeshes(rows);
          return emitMeshChunks(encodeGlobeMesh({ coordinates: positions, indices, slots, units: 1e-6 }), 'lakes/', lod, lines);
        });
        if(reuse)rememberChunks('lake-chunks',inputs,chunks);
        levels.push({ chunks, minZoom });
      }
      byMask.set(mask, levels);
    }
    return { byMask, hydroCount: hydroObjects.length,
      hydroMetadata: emit(Buffer.from(JSON.stringify(hydroObjects)), 'hydro-pick/') };
  }

  const lakeInputs = [hydroInputs, [...new Set([...base.physicalContexts.values()].map(row => JSON.stringify(row.hiddenLakeIds)))]];
  const buildLakes = () => captureAssets(prepareLakes);
  const lakes = reuse ? await reuse.checkpoint('globe-lakes', lakeInputs, buildLakes) : await buildLakes();
  attachAssets(lakes);

  progress('globe catalog assembly');
  const {basePhysical, physicalContexts, territorialCatalog:territory, historyBounds, boundarySeed, countrySlots, countryLabels,
    borderOwners, graticule, historicalCountries, historicalBorders, timeline, viewBySignature, historicalViews} = base;
  const territorialCatalog=dated?null:withGlobeMeshPacks(territory,assets);
  const otherPhysical=[...physicalContexts.values()].filter(row=>row!==basePhysical);
  const physicalIndex=new Map([basePhysical,...otherPhysical].map((row,index)=>[row.identity,index]));
  const physicalDirectory=({hiddenLakeIds,...context})=>{
    const directory=partitionGlobePhysicalCatalog({
      ...context,lakes:lakes.byMask.get(JSON.stringify(hiddenLakeIds)),
    },GLOBE_LOD_VERSION,page=>emit(Buffer.from(JSON.stringify(page)),'catalog/physical/'));
    directory.catalog=withGlobeMeshPacks(directory.catalog,transportAssets);
    return directory;
  };
  if(dated){
    const physicalContexts=basePhysical.identity===startup.physical?[]:[physicalDirectory(basePhysical)];
    const directory=partitionGlobeHistoryCatalog({lodVersion:GLOBE_LOD_VERSION,historicalCountries,historicalBorders,physicalContexts},
      page=>emit(Buffer.from(JSON.stringify(page)),'catalog/pages/'));
    const catalog=emit(Buffer.from(JSON.stringify({...directory,owners:base.owners,
      history:encodeGlobeHistoricalViews([base.view]),historyTimeline:[[development.target,0,physicalContexts.length]]})),'catalog/');
    return {assets,catalog,landSurface:base.landSurface};
  }
  const historyDirectoryIndex=partitionGlobeHistoryCatalog({lodVersion:GLOBE_LOD_VERSION,historicalCountries,historicalBorders,
    physicalContexts:otherPhysical.map(physicalDirectory)},page=>emit(Buffer.from(JSON.stringify(page)),'catalog/pages/'));
  const historyCatalog=emit(Buffer.from(JSON.stringify({...withGlobeMeshPacks(historyDirectoryIndex,assets,historicalViews,countrySlots.length),
    history:encodeGlobeHistoricalViews(historicalViews),historyTimeline:timeline.map(row=>[row.month,viewBySignature.get(row.signature),physicalIndex.get(row.physicalIdentity)])})),'catalog/');
  const basePhysicalDirectory=physicalDirectory(basePhysical);
  const startupCatalogPacks=buildGlobeCatalogPacks(territorialCatalog,basePhysicalDirectory.catalog,assets);
  return {assets,historyBounds,boundarySeed,landSurface:sharedLand??base.landSurface,preview:{lodVersion:GLOBE_LOD_VERSION,territorialCatalog,startupCatalogPacks,countrySlots,countryLabels,borderOwners,graticule,hydroMetadata:lakes.hydroMetadata,hydroCount:lakes.hydroCount,
    hasAlternateBaseBorders:historicalViews.some(({slots})=>slots.length===countrySlots.length&&slots.every((slot,i)=>slot===i)),
    physical:basePhysicalDirectory,physicalMonth:month,historySlotCount:base.historyKeys?.length??historicalCountries.length,historyCatalog,
    ...development?{developmentHistory:{project:development.project,keys:base.historyKeys}}:{}}};
}
