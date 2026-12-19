import {readWordPlanes,writeWordPlanes,readMeshIndices,writeMeshIndices} from './mesh-index-planes.js';
import { globeVector } from './globe-camera.js';

export const GLOBE_MESH_MAGIC = 0x314d4750; // PGM1
export const GLOBE_MESH_HEADER_BYTES = 16;
// One byte per triangle only for water meshes. The three low bits mark
// original polygon edges, never spatial chunk cuts or triangulation seams.
export const GLOBE_MESH_SHORES = 0x80000000;
const PACKED_GLOBE_MESH_MAGIC = 0x334d4750; // PGM3
const INDEXED_GLOBE_STROKE_MAGIC = 0x33534750; // PGS3
const INDEXED_GLOBE_STROKE_HEADER_BYTES = 20;

function invalidGlobeMesh() { throw new Error('Invalid globe mesh'); }

function meshLayout(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < GLOBE_MESH_HEADER_BYTES) invalidGlobeMesh();
  const header = new DataView(buffer);
  const magic = header.getUint32(0, true);
  const count = header.getUint32(4, true), indexCount = header.getUint32(8, true), slotFlags = header.getUint32(12, true);
  const slotCount=slotFlags&~GLOBE_MESH_SHORES,shoreCount=slotFlags&GLOBE_MESH_SHORES?indexCount/3:0;
  const vectorWords = count * 3;
  const high = GLOBE_MESH_HEADER_BYTES, low = high + vectorWords * 4;
  const index = low + vectorWords * 4, slot = index + indexCount * 4;
  if (!count || !indexCount || indexCount % 3 || (slotCount !== 0 && slotCount !== count) ||
      slot + slotCount * 2 + shoreCount !== buffer.byteLength) invalidGlobeMesh();
  return { magic, count, vectorWords, indexCount, slotCount, high, low, index, slot, shoreCount };
}

function meshBufferWithMagic(source, magic) {
  const result = new ArrayBuffer(source.byteLength);
  new Uint8Array(result, 0, GLOBE_MESH_HEADER_BYTES).set(new Uint8Array(source, 0, GLOBE_MESH_HEADER_BYTES));
  const header=new DataView(result);
  header.setUint32(0, magic, true);
  if(header.getUint32(12,true)&GLOBE_MESH_SHORES){
    const start=source.byteLength-header.getUint32(8,true)/3;
    new Uint8Array(result,start).set(new Uint8Array(source,start));
  }
  return result;
}

// Native vertices are integer microdegrees. Use them as a predictor only
// when all six GPU words match. Arbitrary vertices keep their literal bits.
function projectedWords(lon,lat,values,divide=false) {
  const point=globeVector(divide?[lon/1e6,lat/1e6]:[lon*1e-6,lat*1e-6]);
  for(let k=0;k<3;k++){
    values[k]=point[k];
    values[k+3]=point[k]-values[k];
  }
}
const literalTag=0x7fc00000;
function packPositions(buffer,packed,{count,high,low},interleaved=false) {
  const values=new Float32Array(buffer,high,count*6);
  const words=new Uint32Array(buffer,high,count*6);
  const bytes=new Uint8Array(packed,high,count*24);
  const candidate=new Float32Array(6),bits=new Uint32Array(candidate.buffer);
  let prevX=0,prevY=0;
  for(let i=0;i<count;i++){
    const a=i*(interleaved?6:3),b=a+(interleaved?3:(low-high)/4);
    const x=values[a]+values[b],y=values[a+1]+values[b+1],z=values[a+2]+values[b+2];
    const lon=Math.round(Math.atan2(y,x)*(180e6/Math.PI));
    const lat=Math.round(Math.atan2(z,Math.hypot(x,y))*(180e6/Math.PI));
    // Decimal GeoJSON and integer mesh input can round differently.
    // Store the matching predictor only when all six words are exact.
    let mode=0;
    for(;mode<2;mode++){
      projectedWords(lon,lat,candidate,mode===1);
      let k=0;
      while(k<3&&bits[k]===words[a+k]&&bits[k+3]===words[b+k])k++;
      if(k===3)break;
    }
    if(mode<2&&Number.isFinite(lon+lat)) {
      writeWordPlanes(bytes,6*count,i,lon-prevX);
      writeWordPlanes(bytes,6*count,i+count,lat-prevY);
      writeWordPlanes(bytes,6*count,i+2*count,literalTag+mode);
      prevX=lon;prevY=lat;
    } else {
      if(!Number.isFinite(values[a+2]))invalidGlobeMesh();
      for(let k=0;k<6;k++)writeWordPlanes(bytes,6*count,i+k*count,words[k<3?a+k:b+k-3]);
    }
  }
}

// Stream the existing PGM3 transport directly from shared integer points.
// No projection, triangulation, or source precision data on this path.
// The packet Worker restores high/low GPU words and applies the owner slot.
export function packGridMesh(refs,indices,blocks,stride) {
  const n=refs.length;
  const buffer=new ArrayBuffer(GLOBE_MESH_HEADER_BYTES+n*26+indices.byteLength);
  new Uint32Array(buffer,0,4).set([PACKED_GLOBE_MESH_MAGIC,n,indices.length,n]);
  const bytes=new Uint8Array(buffer,GLOBE_MESH_HEADER_BYTES,n*24);
  let lon=0,lat=0;
  for(let i=0;i<n;i++){
    const ref=refs[i],block=blocks[Math.floor(ref/stride)],j=2*(ref%stride);
    if(!block||j+2>block.length||Math.abs(block[j])>180e6)invalidGlobeMesh();
    writeWordPlanes(bytes,6*n,i,block[j]-lon);
    writeWordPlanes(bytes,6*n,i+n,block[j+1]-lat);
    writeWordPlanes(bytes,6*n,i+2*n,literalTag);
    lon=block[j];lat=block[j+1];
  }
  writeMeshIndices(new Uint8Array(buffer,GLOBE_MESH_HEADER_BYTES+n*24,indices.byteLength),indices);
  return buffer;
}

/** Reorder coordinate words and encode index differences before gzip. */
export function packGlobeMesh(buffer) {
  const layout=meshLayout(buffer);
  const { magic, indexCount, slotCount, index, slot } = layout;
  if (magic !== GLOBE_MESH_MAGIC) invalidGlobeMesh();
  const packed = meshBufferWithMagic(buffer, PACKED_GLOBE_MESH_MAGIC);
  packPositions(buffer,packed,layout);
  packIndices(buffer,packed,index,indexCount);
  const slots = new Uint16Array(buffer, slot, slotCount);
  const slotBytes = new Uint8Array(packed, slot, slotCount * 2);
  for (let i = 0; i < slotCount; i++) {
    slotBytes[i] = slots[i];
    slotBytes[i + slotCount] = slots[i] >>> 8;
  }
  return packed;
}

function packIndices(buffer,packed,index,indexCount) {
  const indices = new Uint32Array(buffer, index, indexCount);
  const indexBytes = new Uint8Array(packed, index, indexCount * 4);
  writeMeshIndices(indexBytes,indices);
}

function restoreGeometry(buffer,restored,{count,high,index,indexCount},interleaved=false) {
  const bytes=new Uint8Array(buffer,high,count*24),words=new Uint32Array(restored,high,count*6);
  const candidate=new Float32Array(6),bits=new Uint32Array(candidate.buffer);
  let lon=0,lat=0;
  for(let i=0;i<count;i++){
    const tag=readWordPlanes(bytes,6*count,i+2*count);
    const predicted=tag===literalTag||tag===literalTag+1;
    if(predicted){
      lon+=readWordPlanes(bytes,6*count,i);
      lat+=readWordPlanes(bytes,6*count,i+count);
      if(Math.abs(lon)>180e6||Math.abs(lat)>90e6)invalidGlobeMesh();
      projectedWords(lon,lat,candidate,tag===literalTag+1);
    }
    for(let k=0;k<6;k++)words[interleaved?i*6+k:i*3+(k<3?k:count*3+k-3)]=predicted?bits[k]:readWordPlanes(bytes,6*count,i+k*count);
  }
  const indexBytes = new Uint8Array(buffer, index, indexCount * 4);
  const indices = new Uint32Array(restored, index, indexCount);
  readMeshIndices(indexBytes,indices,count);
}

function restoreGlobeMesh(buffer, layout) {
  const {slot,slotCount}=layout;
  const restored = meshBufferWithMagic(buffer, GLOBE_MESH_MAGIC);
  restoreGeometry(buffer,restored,layout);
  const slotBytes = new Uint8Array(buffer, slot, slotCount * 2);
  const slots = new Uint16Array(restored, slot, slotCount);
  for (let i = 0; i < slotCount; i++) slots[i] = slotBytes[i] | (slotBytes[i + slotCount] << 8);
  return restored;
}

/** GPU attributes share one buffer in the draw layout. */
export function decodeGlobeMesh(buffer,historySlot) {
  const layout = meshLayout(buffer);
  const { magic, count, vectorWords, indexCount, slotCount, high, low, index, slot } = layout;
  if (magic === PACKED_GLOBE_MESH_MAGIC) buffer = restoreGlobeMesh(buffer, layout);
  else if (magic !== GLOBE_MESH_MAGIC) invalidGlobeMesh();
  const positions = new Float32Array(buffer, high, vectorWords);
  const residuals = new Float32Array(buffer, low, vectorWords);
  const indices = new Uint32Array(buffer, index, indexCount);
  const slots = new Uint16Array(buffer, slot, slotCount);
  if(historySlot!==undefined){
    if(!Number.isInteger(historySlot)||historySlot<0||historySlot>65535||!slotCount||slots.some(value=>value!==0))
      throw Error('Invalid historical globe slot');
    slots.fill(historySlot);
  }
  if (magic === GLOBE_MESH_MAGIC) for (const vertex of indices) if (vertex >= count) invalidGlobeMesh();
  if(!layout.shoreCount)return Object.freeze({ positions, residuals, indices, slots });
  const shores=new Uint8Array(buffer,slot+slotCount*2,layout.shoreCount);
  let shoreCount=0;
  for(const bits of shores){
    if(bits>7)invalidGlobeMesh();
    shoreCount+=(bits&1)+((bits>>1)&1)+(bits>>2);
  }
  return Object.freeze({positions,residuals,indices,slots,shores,shoreCount});
}

/** Exact endpoint words and optional cumulative distance at each end of a dash segment. */
// The transfer packet contains only geometry. A catalog binding describes
// each run of local owner slots and any cumulative dash distances.
const STROKE_GEOMETRY_MAGIC=0x34534750;
function strokeLayout(segments,points) {
  return {count:points,high:12,index:12+points*24,indexCount:segments*2};
}

export function packStrokeGeometry(packet) {
  const {points,endpointIndices,count}=packet;
  const layout=strokeLayout(count,points.length/6);
  const raw=new ArrayBuffer(layout.index+count*8);
  new Uint32Array(raw,layout.high,points.length).set(new Uint32Array(points.buffer,points.byteOffset,points.length));
  new Uint32Array(raw,layout.index).set(endpointIndices);
  const packed=new ArrayBuffer(raw.byteLength);
  new Uint32Array(packed,0,3).set([STROKE_GEOMETRY_MAGIC,count,layout.count]);
  packPositions(raw,packed,layout,true);
  packIndices(raw,packed,layout.index,layout.indexCount);
  return packed;
}

export function decodeStoredStrokes(buffer,spec) {
  if (!spec.strokeId) return decodeGlobeStrokes(buffer);
  const [magic,count,points]=new Uint32Array(buffer,0,3);
  const layout=strokeLayout(count,points);
  if(magic!==STROKE_GEOMETRY_MAGIC||!count||!points||points>count*2||layout.index+count*8!==buffer.byteLength)
    throw Error('Invalid stroke geometry');
  const restored=new ArrayBuffer(buffer.byteLength);
  restoreGeometry(buffer,restored,layout,true);
  const runs=spec.ownerRuns;
  const ownerGroups=new Uint16Array(runs?count:0);
  if(runs){
    let start=0;
    for(let i=0;i<runs.length;i+=2){
      const end=runs[i],owner=runs[i+1];
      if(!Number.isInteger(end)||end<=start||end>count||!Number.isInteger(owner)||owner<0||owner>65535)
        throw Error('Invalid stroke owner run');
      ownerGroups.fill(owner,start,end);start=end;
    }
    if(start!==count)throw Error('Incomplete stroke owner coverage');
  }
  const result={count,points:new Float32Array(restored,12,points*6),
    endpointIndices:new Uint32Array(restored,layout.index,count*2),ownerGroups};
  if(spec.dashWords){
    const data=atob(spec.dashWords);
    if(data.length!==count*8)throw Error('Invalid stroke dash distances');
    result.dashDistances=new Float32Array(Uint8Array.from(data,c=>c.charCodeAt(0)).buffer);
  }
  return result;
}

export function decodeGlobeStrokes(buffer) {
  const fail = () => {throw Error('Invalid globe stroke packet');};
  if (!(buffer instanceof ArrayBuffer)||buffer.byteLength<INDEXED_GLOBE_STROKE_HEADER_BYTES)fail();
  const header = new DataView(buffer);
  if (header.getUint32(0, true)!==INDEXED_GLOBE_STROKE_MAGIC)fail();
  const count = header.getUint32(4, true), dashCount = header.getUint32(8, true),
    ownerCount = header.getUint32(12, true), pointCount = header.getUint32(16, true);
  const pointOffset = INDEXED_GLOBE_STROKE_HEADER_BYTES, indexOffset = pointOffset+pointCount*24,
    ownerOffset = indexOffset+count*8, ownerEnd = ownerOffset+ownerCount*2,
    dashOffset = dashCount ? Math.ceil(ownerEnd/4)*4 : ownerEnd;
  if ((dashCount!==0&&dashCount!==count*2)||(ownerCount!==0&&ownerCount!==count)||
    pointCount>count*2||(count>0&&pointCount===0)||dashOffset+dashCount*4!==buffer.byteLength)fail();
  const points = new Float32Array(buffer, pointOffset, pointCount*6),
    endpointIndices = new Uint32Array(buffer, indexOffset, count*2);
  if (endpointIndices.some(index => index>=pointCount))fail();
  return Object.freeze({count, points, endpointIndices,
    ownerGroups:new Uint16Array(buffer, ownerOffset, ownerCount),
    ...(dashCount?{dashDistances:new Float32Array(buffer,dashOffset,dashCount)}:{})});
}

export function globeStrokePoint(packet, segment, side) {
 const offset = packet.endpointIndices[segment*2+side]*6, points = packet.points;
 return [points[offset]+points[offset+3], points[offset+1]+points[offset+4], points[offset+2]+points[offset+5]];
}

/** Intern six exact float32 words; no rounding, tolerance or string keys. */
export function createGlobeStrokePointTable(maxPoints) {
 let points = new Uint32Array(Math.min(maxPoints, 1024)*6), count = 0, table = new Uint32Array(2048);
 function hash(words, offset) {
  return Math.imul(words[offset], 2654435761)^Math.imul(words[offset+1], 2246822519)^Math.imul(words[offset+2], 3266489917)^
   Math.imul(words[offset+3], 668265263)^Math.imul(words[offset+4], 374761393)^words[offset+5];
 }
 function growTable() {
  table = new Uint32Array(table.length*2);
  const mask = table.length-1;
  for (let index = 0; index<count; index++) {
   let bucket = hash(points, index*6)&mask;
   while (table[bucket])bucket = (bucket+1)&mask;
   table[bucket] = index+1;
  }
 }
 function intern(words, offset = 0) {
  if ((count+1)*2>table.length)growTable();
  const mask = table.length-1;
  let bucket = hash(words, offset)&mask;
  while (table[bucket]) {
   const index = table[bucket]-1, at = index*6;
   let equal = true;
   for (let axis = 0; axis<6; axis++)if (points[at+axis]!==words[offset+axis]) {equal = false; break;}
   if (equal)return index;
   bucket = (bucket+1)&mask;
  }
  if (count>=maxPoints)throw Error('Globe stroke point capacity exceeded');
  if ((count+1)*6>points.length) {
   const next = new Uint32Array(Math.min(maxPoints, Math.max(count+1, points.length/3))*6);
   next.set(points); points = next;
  }
  const index = count++;
  for (let axis = 0; axis<6; axis++)points[index*6+axis] = words[offset+axis];
  table[bucket] = index+1; return index;
 }
 return Object.freeze({intern, finish:() => new Float32Array(points.slice(0, count*6).buffer)});
}

export function encodeIndexedGlobeStrokes({count, points, endpointIndices, ownerGroups, dashDistances}) {
 const pointOffset = INDEXED_GLOBE_STROKE_HEADER_BYTES, indexOffset = pointOffset+points.byteLength,
  ownerOffset = indexOffset+endpointIndices.byteLength, ownerEnd=ownerOffset+ownerGroups.byteLength,
  dashCount=dashDistances?.length??0, dashOffset=dashCount?Math.ceil(ownerEnd/4)*4:ownerEnd;
 if(dashCount&&dashCount!==count*2)throw Error('Invalid globe stroke dash distances');
 const buffer = new ArrayBuffer(dashOffset+dashCount*4), header = new DataView(buffer);
 [INDEXED_GLOBE_STROKE_MAGIC, count, dashCount, ownerGroups.length, points.length/6].forEach((value,index)=>header.setUint32(index*4,value,true));
 new Uint32Array(buffer, pointOffset, points.length).set(new Uint32Array(points.buffer, points.byteOffset, points.length));
 new Uint32Array(buffer, indexOffset, endpointIndices.length).set(endpointIndices);
 new Uint16Array(buffer, ownerOffset, ownerGroups.length).set(ownerGroups);
 if(dashCount)new Float32Array(buffer,dashOffset,dashCount).set(dashDistances);
 return buffer;
}

/** Incremental exact-bit merge. Keep the builder and at most one decoded
 * input live; no retained raw group packet cache or cloned spatial trees. */
export function createGlobeStrokeBatchBuilder(maxPoints) {
 const table = createGlobeStrokePointTable(maxPoints);
 let count = 0, capacity = 0, hasOwners = null, hasDashes = null, finished = false;
 let endpointIndices = new Uint32Array(), ownerGroups = new Uint16Array(), dashDistances = new Float32Array();
 function append(packet) {
  if (finished)throw Error('Globe stroke builder already finished');
  if (!packet.count)return;
  const useOwners = Boolean(packet.ownerGroups.length), useDashes=Boolean(packet.dashDistances);
  if (hasOwners!==null&&(useOwners!==hasOwners||useDashes!==hasDashes))throw Error('Incompatible globe stroke packet attributes');
  hasOwners = useOwners; hasDashes=useDashes;
  const needed = count+packet.count;
  if (needed>capacity) {
   capacity = Math.max(needed, Math.ceil(capacity*1.5), 32);
   const next = new Uint32Array(capacity*2); next.set(endpointIndices); endpointIndices = next;
   if (hasOwners) {const next = new Uint16Array(capacity); next.set(ownerGroups); ownerGroups = next;}
   if (hasDashes) {const next = new Float32Array(capacity*2); next.set(dashDistances); dashDistances = next;}
  }
  const words = new Uint32Array(packet.points.buffer, packet.points.byteOffset, packet.points.length);
  const remap = new Uint32Array(packet.points.length/6);
  for (let i = 0; i<remap.length; i++)remap[i] = table.intern(words, i*6);
  for (let i = 0; i<packet.endpointIndices.length; i++)endpointIndices[count*2+i] = remap[packet.endpointIndices[i]];
  if (hasOwners)ownerGroups.set(packet.ownerGroups, count);
  if (hasDashes)dashDistances.set(packet.dashDistances,count*2);
  count = needed;
 }
 function finish() {
  if (finished)throw Error('Globe stroke builder already finished');
  finished = true;
  const result = Object.freeze({count, points:table.finish(), endpointIndices:endpointIndices.slice(0, count*2),
   ownerGroups:ownerGroups.slice(0, hasOwners?count:0),
   ...(hasDashes?{dashDistances:dashDistances.slice(0,count*2)}:{})});
  endpointIndices = ownerGroups = dashDistances = null; return result;
 }
 return {append, finish};
}

export function compactGlobeStrokeRange(packet, first, end) {
 const count = end-first, table = createGlobeStrokePointTable(count*2);
 const words = new Uint32Array(packet.points.buffer, packet.points.byteOffset, packet.points.length);
 const endpointIndices = new Uint32Array(count*2), remap = new Map();
 for (let i = 0; i<endpointIndices.length; i++) {
  const old = packet.endpointIndices[first*2+i];
  let index = remap.get(old);
  if (index===undefined) {index = table.intern(words, old*6); remap.set(old, index);}
  endpointIndices[i] = index;
 }
 return {count, points:table.finish(), endpointIndices,
  ownerGroups:packet.ownerGroups.subarray(first, end),
  ...(packet.dashDistances?{dashDistances:packet.dashDistances.subarray(first*2,end*2)}:{})};
}

export const globeTerritoryKey = (id, geometry) => JSON.stringify([id, geometry?.id, geometry?.version]);

export function writeGlobePosition(high, low, offset, longitude, latitude) {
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
    writeGlobePosition(mesh.positions, mesh.residuals, i * 3, coordinates[i * 2] * units, coordinates[i * 2 + 1] * units);
  }
  return buffer;
}
