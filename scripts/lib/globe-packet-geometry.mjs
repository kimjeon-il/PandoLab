import {globeSpatialPrimitiveOrder,globePrimitiveBounds} from '../../src/rendering/globe-spatial-partition.js';
import {encodeGlobeMesh,writeGlobePosition,decodeGlobeMesh,decodeGlobeStrokes,GLOBE_MESH_HEADER_BYTES,GLOBE_MESH_MAGIC,GLOBE_MESH_SHORES,createGlobeStrokePointTable,encodeIndexedGlobeStrokes} from '../../src/rendering/globe-mesh.js';
export function combineGlobeCountryMeshes(rows,{slotOffset=0}={}) {
  const groups=rows.map(row=>row.parts??[row]);
  const length=field=>groups.reduce((n,parts)=>parts.reduce((sum,p)=>sum+p[field].length,n),0);
  const vertices = new Float64Array(length('vertices'));
  const indices = new Uint32Array(length('indices'));
  const slots = new Uint16Array(vertices.length / 2);
  let vertexOffset = 0, first = 0;
  const countrySlots = rows.map(({ id, geometry }, index) => {
    const slot=index+slotOffset;
    const start=first;
    for(const {vertices:points,indices:triangles,units=1} of groups[index]){
      if (slot > 65535 || points.length % 2 || triangles.length % 3) throw Error('Invalid resolved territorial mesh layout');
      if(units===1)vertices.set(points,vertexOffset*2);
      else for (let i = 0; i < points.length; i++) vertices[vertexOffset * 2 + i] = points[i] * units;
      for (const triangle of triangles) {
        if (triangle >= points.length / 2) throw Error('Invalid resolved territorial mesh index');
        indices[first++] = vertexOffset + triangle;
      }
      const nextVertex = vertexOffset + points.length / 2;
      slots.fill(slot, vertexOffset, nextVertex);
      vertexOffset = nextVertex;
    }
    return {id,geometry,first:start,count:first-start};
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
