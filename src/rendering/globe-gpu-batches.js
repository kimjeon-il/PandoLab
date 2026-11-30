// Small packets use vertex attributes instead of four texture fetches per
// quad vertex. This avoids paying the texture indirection for sparse batches,
// while keeping large packets in the compact indexed format.
export function useDirectGlobeStrokeAttributes(packet, limit = 2048) {
  return packet.count>0&&packet.count<=limit;
}
// Expand small immutable packets once; no destination ranges or incremental writes.
export function createDirectGlobeStrokePacket(packet) {
  const output={...packet};
  for(const name of ['start','startLow','end','endLow'])output[name]=new Float32Array(packet.count*3);
  const points=packet.points,indices=packet.endpointIndices;
  for(let segment=0;segment<packet.count;segment++){
    const a=indices[segment*2]*6,b=indices[segment*2+1]*6,at=segment*3;
    for(let axis=0;axis<3;axis++){
      output.start[at+axis]=points[a+axis];output.startLow[at+axis]=points[a+axis+3];
      output.end[at+axis]=points[b+axis];output.endLow[at+axis]=points[b+axis+3];
    }
  }
  return output;
}

// GPU identity follows immutable packet bytes and shader semantics rather
// than a catalog ordinal, date, URL or viewport-specific descriptor alias.
const gpuRowIdentities=new WeakMap();
function gpuRowIdentity(row){
  let identity=gpuRowIdentities.get(row);
  if(!identity){identity=[row.role??row.kind??null,row.role==='water'?row.id??null:null,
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
  maxTriangles:65_536,maxVertices:262_144,maxChunks:64,
});
// Assign fixed membership before viewport filtering. A loaded catalog page
// contains the complete original run, even when neighboring pages are absent.
// Do not combine across an ordinal gap, a historical family, a cell or a LOD.
export const globeMeshCellKey=row=>row.cell==null?null:String(row.cell);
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
      cell===null||group.cell!==cell){
      group={scope,key:row.key,first:ordinal,last:ordinal,count:0,triangles:0,vertices:0,cell};
    }
    group.count++;group.triangles+=triangles;group.vertices+=vertices;group.last=ordinal;
    result.push({...row,gpuBatchKey:group.key});
  }
  return result;
}

/** Merge consecutive compatible packets within a known spatial cell.
  * Preserve painter order and each source packet's spatial sub-index. */
export function groupGlobeGpuMeshes(rows, compatibility, {
  maxTriangles=GLOBE_GPU_MESH_BATCH_LIMITS.maxTriangles,
  maxVertices=GLOBE_GPU_MESH_BATCH_LIMITS.maxVertices,
  maxChunks=GLOBE_GPU_MESH_BATCH_LIMITS.maxChunks,
}={}) {
  const result=[];
  for(const row of rows) {
    const packet=row.mesh.packet,triangles=packet.indices.length/3,vertices=packet.positions.length/3;
    const style=compatibility(row),cell=globeMeshCellKey(row),prior=result.at(-1);
    if(prior&&prior.style===style&&prior.batchKey===row.gpuBatchKey&&cell!==null&&prior.cell===cell&&
      prior.rows.length<maxChunks&&prior.triangles+triangles<=maxTriangles&&prior.vertices+vertices<=maxVertices) {
      prior.rows.push(row);prior.triangles+=triangles;prior.vertices+=vertices;
    }else result.push({rows:[row],style,batchKey:row.gpuBatchKey,cell,triangles,vertices});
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
