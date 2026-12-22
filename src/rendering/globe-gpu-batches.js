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
export function globePacketKey(row){
  return (row.kind??'mesh')+':'+(row.spec?.strokeId??row.spec?.sha256??row.key)+(row.historySlot==null?'':':'+row.historySlot);
}
const gpuRowIdentities=new WeakMap();
function gpuRowIdentity(row){
  let identity=gpuRowIdentities.get(row);
  if(!identity){identity=[row.role??row.kind??null,row.role==='water'?row.id??null:null,
    row.minZoom??null,Boolean(row.baseBorder),globePacketKey(row)];if(row.sharedFaceGroup!==undefined)identity.push(row.sharedFaceGroup,row.sharedFaceBase);gpuRowIdentities.set(row,identity);}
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
export function globeMeshStyle(row,role=row.role){
  switch(role){
    case 'country':case 'territory':return 'country';
    case 'land':return 'neutral-land';
    case 'water':return row.id;
    case 'lake':return String(row.minZoom);
    default:return null;
  }
}
function meshSize(row){
  const packet=row.mesh?.packet;
  if(packet)return {triangles:packet.indices.length/3,vertices:packet.positions.length/3};
  const decoded=Math.max(0,Number(row.spec?.decodedBytes)||0);
  const triangles=Number.isSafeInteger(row.end)&&Number.isSafeInteger(row.first)&&row.end>=row.first?
    row.end-row.first:Math.floor(decoded/12);
  const vertices=Number.isSafeInteger(row.vertexCount)&&row.vertexCount>=0?row.vertexCount:
    Math.max(0,Math.ceil((decoded-16-triangles*12)/24));
  return {triangles,vertices};
}
function fits(group,cell,triangles,vertices,limits){
  return cell!==null&&group.cell===cell&&group.count<limits.maxChunks&&
    group.triangles+triangles<=limits.maxTriangles&&group.vertices+vertices<=limits.maxVertices;
}
// Assign fixed membership before viewport filtering. A loaded catalog page
// contains the complete original run, even when neighboring pages are absent.
// Do not combine across an ordinal gap, a historical family, a cell or a LOD.
const globeMeshCellKey=row=>row.cell==null?null:String(row.cell);
export function fixedGlobeMeshBatches(rows) {
  const result=[];let group=null;
  for(const row of rows){
    const ordinal=row.catalogOrder;
    if(row.kind!=='mesh'||!row.catalogPage||!Number.isSafeInteger(ordinal)||
      !Number.isSafeInteger(row.first)||!Number.isSafeInteger(row.end)||row.end<=row.first){
      group=null;result.push(row);continue;
    }
    const scope=JSON.stringify([row.catalogPage,row.role,row.lod??2,row.historySlot??null,
      row.role==='water'?row.id:null,row.role==='lake'?row.minZoom:null,row.sharedFaceGroup??null,row.sharedFaceBase??null]);
    const {triangles,vertices}=meshSize(row),cell=globeMeshCellKey(row);
    if(!group||group.scope!==scope||ordinal!==group.last+1||!fits(group,cell,triangles,vertices,GLOBE_GPU_MESH_BATCH_LIMITS)){
      group={scope,key:row.key,first:ordinal,last:ordinal,count:0,triangles:0,vertices:0,cell};
    }
    group.count++;group.triangles+=triangles;group.vertices+=vertices;group.last=ordinal;
    result.push({...row,gpuBatchKey:group.key});
  }
  return result;
}

/** Merge consecutive compatible packets within a known spatial cell.
  * Preserve painter order and each source packet's spatial sub-index. */
export function globeMeshGroups(rows,compatibility=globeMeshStyle,limits=GLOBE_GPU_MESH_BATCH_LIMITS){
  const result=[];
  for(const row of rows){
    const style=row.kind==='stroke'?null:compatibility(row),prior=result.at(-1);
    const cell=globeMeshCellKey(row),{triangles,vertices}=meshSize(row);
    if(prior&&style!==null&&prior.style===style&&prior.role===row.role&&prior.batchKey===row.gpuBatchKey&&
      prior.historySlot===row.historySlot&&prior.sharedFaceGroup===row.sharedFaceGroup&&prior.sharedFaceBase===row.sharedFaceBase&&fits(prior,cell,triangles,vertices,limits)){
      prior.rows.push(row);prior.count++;prior.triangles+=triangles;prior.vertices+=vertices;
    }else result.push({rows:[row],count:1,style,role:row.role,historySlot:row.historySlot,sharedFaceGroup:row.sharedFaceGroup,sharedFaceBase:row.sharedFaceBase,batchKey:row.gpuBatchKey,cell,triangles,vertices});
  }
  return result;
}
export function groupGlobeGpuMeshes(rows,compatibility,limits){
  const result=globeMeshGroups(rows,compatibility,limits);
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
