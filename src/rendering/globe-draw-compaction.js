// A compacted GPU stream is the original-order concatenation of selected
// primitive runs. Compare source positions at the same destination position;
// copy only intervals whose source mapping actually changed.
export function planGlobeCompactionUpdates(next, previous = new Uint32Array()) {
  const writes = []; let prior = 0, priorAt = 0, destination = 0;
  function add(first, end, offset) {
    const tail = writes.at(-1);
    if (tail&&tail.end===first&&tail.offset+tail.end-tail.first===offset)tail.end = end;
    else writes.push({first, end, offset});
  }
  for (let i = 0; i<next.length; i+=2) {
    let first = next[i], end = next[i+1];
    while (first<end) {
      while (prior<previous.length&&priorAt+previous[prior+1]-previous[prior]<=destination) {
        priorAt+=previous[prior+1]-previous[prior]; prior+=2;
      }
      if (prior>=previous.length) {
        add(first, end, destination); destination+=end-first; break;
      }
      const priorSource = previous[prior]+destination-priorAt;
      const count = Math.min(end-first, previous[prior+1]-priorSource);
      if (priorSource!==first)add(first, first+count, destination);
      first+=count; destination+=count;
    }
  }
  return writes;
}

export function estimateGlobeDrawWriteBytes(writes,bytesPerPrimitive) {
  if (!writes.length)return 0;
  if (writes.length>32) {
    const first=writes[0],last=writes.at(-1);
    return (last.offset+last.end-last.first-first.offset)*bytesPerPrimitive;
  }
  return writes.reduce((sum,row)=>sum+row.end-row.first,0)*bytesPerPrimitive;
}
export function applyGlobeDrawWrites(attribute, writes, stride = attribute.itemSize) {
  if (!writes.length)return 0;
  attribute.clearUpdateRanges();
  let uploaded = 0;
  // Avoid a driver call for every tiny interleaved interval.
  if (writes.length>32) {
    const first = writes[0].offset*stride, last = writes.at(-1);
    const end = (last.offset+last.end-last.first)*stride;
    attribute.addUpdateRange(first, end-first); uploaded = end-first;
  }else {
    let start = -1, end = -1;
    for (const row of writes) {
      const a = row.offset*stride, b = (row.offset+row.end-row.first)*stride;
      if (a<=end)end = Math.max(end, b);
      else {if (start>=0) {attribute.addUpdateRange(start, end-start); uploaded+=end-start;}start = a; end = b;}
    }
    if (start>=0) {attribute.addUpdateRange(start, end-start); uploaded+=end-start;}
  }
  attribute.needsUpdate = true;
  return uploaded*attribute.array.BYTES_PER_ELEMENT;
}

// Small packets use vertex attributes instead of four texture fetches per
// quad vertex. This avoids paying the texture indirection for sparse batches,
// while keeping large packets in the compact indexed format.
export function useDirectGlobeStrokeAttributes(packet, limit = 2048) {
  return packet.count>0&&packet.count<=limit;
}
export function writeDirectGlobeStrokes(output, packet, writes) {
  const points = packet.points, indices = packet.endpointIndices;
  for (const {first, end, offset} of writes) {
    let at = offset*3;
    for (let segment = first; segment<end; segment++, at+=3) {
      const a = indices[segment*2]*6, b = indices[segment*2+1]*6;
      for (let axis = 0; axis<3; axis++) {
        output.start[at+axis] = points[a+axis]; output.startLow[at+axis] = points[a+axis+3];
        output.end[at+axis] = points[b+axis]; output.endLow[at+axis] = points[b+axis+3];
      }
    }
  }
}

export function globeBufferCapacity(current, needed, limit, minimum, empty = 0) {
  if (!needed)return empty;
  if (current>=needed&&needed>current/4)return current;
  return Math.min(limit, Math.max(minimum, 2**Math.ceil(Math.log2(needed))));
}
// GPU identity follows immutable packet bytes and shader semantics rather
// than a catalog ordinal, date, URL or viewport-specific descriptor alias.
const gpuRowIdentities=new WeakMap();
function gpuRowIdentity(row){
  let identity=gpuRowIdentities.get(row);
  if(!identity){identity=[row.role??row.kind??null,row.lod??2,row.role==='water'?row.id??null:null,
    row.minZoom??null,Boolean(row.baseBorder),row.spec?.sha256??row.key];gpuRowIdentities.set(row,identity);}
  return identity;
}
export function globeGpuContentKey(rows,style=null){
  return JSON.stringify([style,rows.map(gpuRowIdentity)]);
}
export function uniqueGlobeGpuKey(key,seen){
  const occurrence=seen.get(key)??0;seen.set(key,occurrence+1);
  return occurrence?key+'#'+occurrence:key;
}

export const GLOBE_GPU_MESH_BATCH_LIMITS = Object.freeze({
  maxTriangles:65_536,maxVertices:262_144,maxChunks:64,maxCellSpan:4,
});
const cellCoordinates=value=>{
  if(value===null||value===undefined)return null;
  const parts=String(value).split(':').map(Number);
  return parts.length===3&&parts.every(Number.isSafeInteger)?parts:null;
};
export function globeMeshCellKey(row) {
  if(row.cell!==undefined&&row.cell!==null)return String(row.cell);
  const bounds=row.bounds;
  if(!Array.isArray(bounds)||bounds.length!==6||!bounds.every(Number.isFinite))return null;
  return bounds.slice(0,3).map((min,axis)=>Math.floor((min+bounds[axis+3]+2)*2)).join(':');
}
export function globeMeshCellState(cell) {
  const coordinates=cellCoordinates(cell);
  return {cellKey:cell===null?null:String(cell),cellBounds:coordinates?[...coordinates,...coordinates]:null};
}
export function canAppendGlobeMeshCell(group,cell,maxCellSpan=GLOBE_GPU_MESH_BATCH_LIMITS.maxCellSpan) {
  const key=cell===null?null:String(cell);
  if(group.cellKey===key)return true;
  const coordinates=cellCoordinates(cell);
  if(!coordinates||!group.cellBounds)return false;
  for(let axis=0;axis<3;axis++) {
    const span=Math.max(group.cellBounds[axis+3],coordinates[axis])-Math.min(group.cellBounds[axis],coordinates[axis]);
    if(span>=maxCellSpan)return false;
  }
  return true;
}
export function includeGlobeMeshCell(group,cell) {
  const key=cell===null?null:String(cell);
  if(group.cellKey===key)return;
  const coordinates=cellCoordinates(cell);
  if(!coordinates)return;
  if(!group.cellBounds)group.cellBounds=[...coordinates,...coordinates];
  else for(let axis=0;axis<3;axis++) {
    group.cellBounds[axis]=Math.min(group.cellBounds[axis],coordinates[axis]);
    group.cellBounds[axis+3]=Math.max(group.cellBounds[axis+3],coordinates[axis]);
  }
}

// Assign fixed membership before viewport filtering. A loaded catalog page
// contains the complete original run, even when neighboring pages are absent.
// Do not combine across an ordinal gap, a historical family, or a LOD.
export function fixedGlobeMeshBatches(rows) {
  const result=[];let group=null;
  for(const row of rows){
    const ordinal=row.catalogOrder;
    if(row.kind!=='mesh'||!row.catalogPage||!Number.isSafeInteger(ordinal)||
      !Number.isSafeInteger(row.first)||!Number.isSafeInteger(row.end)||row.end<=row.first){
      group=null;result.push(row);continue;
    }
    const scope=JSON.stringify([row.catalogPage,row.role,row.lod??2,row.historySlot??null,
      row.role==='water'?row.id:null,row.role==='lake'?row.minZoom:null]);
    const triangles=row.end-row.first,vertices=Number.isSafeInteger(row.vertexCount)?row.vertexCount:
      Math.max(0,Math.ceil((row.spec.decodedBytes-16-triangles*12)/24));
    const cell=globeMeshCellKey(row),limits=GLOBE_GPU_MESH_BATCH_LIMITS;
    if(!group||group.scope!==scope||ordinal!==group.last+1||group.count>=limits.maxChunks||
      group.triangles+triangles>limits.maxTriangles||group.vertices+vertices>limits.maxVertices||
      !canAppendGlobeMeshCell(group,cell)){
      group={scope,key:row.key,first:ordinal,last:ordinal,count:0,triangles:0,vertices:0,...globeMeshCellState(cell)};
    }
    includeGlobeMeshCell(group,cell);
    group.count++;group.triangles+=triangles;group.vertices+=vertices;group.last=ordinal;
    result.push({...row,gpuBatchKey:group.key});
  }
  return result;
}

/** Merge consecutive compatible packets in a bounded spatial neighborhood.
  * Preserve painter order and each source packet's spatial sub-index. */
export function groupGlobeGpuMeshes(rows, compatibility, {
  maxTriangles=GLOBE_GPU_MESH_BATCH_LIMITS.maxTriangles,
  maxVertices=GLOBE_GPU_MESH_BATCH_LIMITS.maxVertices,
  maxChunks=GLOBE_GPU_MESH_BATCH_LIMITS.maxChunks,
  maxCellSpan=GLOBE_GPU_MESH_BATCH_LIMITS.maxCellSpan,
}={}) {
  const result=[];
  for(const row of rows) {
    const packet=row.mesh.packet,triangles=packet.indices.length/3,vertices=packet.positions.length/3;
    const style=compatibility(row),cell=globeMeshCellKey(row),prior=result.at(-1);
    if(prior&&prior.style===style&&prior.batchKey===row.gpuBatchKey&&canAppendGlobeMeshCell(prior,cell,maxCellSpan)&&
      prior.rows.length<maxChunks&&prior.triangles+triangles<=maxTriangles&&prior.vertices+vertices<=maxVertices) {
      prior.rows.push(row);prior.triangles+=triangles;prior.vertices+=vertices;includeGlobeMeshCell(prior,cell);
    }else result.push({rows:[row],style,batchKey:row.gpuBatchKey,cell,triangles,vertices,...globeMeshCellState(cell)});
  }
  const seen=new Map();
  return result.map(group=>({...group,key:group.rows.length===1?group.rows[0].key:
    'gpu-batch:'+JSON.stringify(group.rows.map(row=>row.key)),gpuKey:uniqueGlobeGpuKey(globeGpuContentKey(group.rows,group.style),seen)}));
}
export function combineGlobeDrawMeshes(rows) {
  if (rows.length===1)return rows[0].mesh.packet;
  let vertices = 0, indicesCount = 0, hasSlots = false;
  for (const {mesh:{packet}} of rows) {vertices+=packet.positions.length/3;indicesCount+=packet.indices.length;hasSlots||=packet.slots.length>0;}
  const positions = new Float32Array(vertices*3), residuals = new Float32Array(vertices*3), indices = new Uint32Array(indicesCount), slots = new Uint16Array(hasSlots?vertices:0);
  const parts = []; let vertex = 0, at = 0;
  for (const {mesh:{packet}} of rows) {
    positions.set(packet.positions, vertex*3); residuals.set(packet.residuals, vertex*3);
    if (packet.slots.length)slots.set(packet.slots, vertex);
    for (let i = 0; i<packet.indices.length; i++)indices[at+i] = packet.indices[i]+vertex;
    parts.push({packet, index:packet.spatial, offset:at/3});
    vertex+=packet.positions.length/3;at+=packet.indices.length;
  }
  return {positions, residuals, indices, slots, drawParts:parts};
}
