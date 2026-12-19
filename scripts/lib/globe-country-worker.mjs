import {parentPort} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import '../../src/document/temporal.js';
import '../../src/rendering/workers/polygon-mesh-core.js';

// A worker owns one tessellation tier for this build. Political changes often
// leave whole islands unchanged. Only reuse exact polygon inputs in this tier.
const cache=new Map();
let bytes=0;
function fill(id,polygon,maxEdgeDegrees){
  const key=createHash('sha256').update(JSON.stringify([maxEdgeDegrees,polygon])).digest('hex');
  const hit=cache.get(key);
  if(hit)return hit;
  const {positions,triangleIndices}=globalThis.PandoLabPolygonMeshCore.buildPolygonMeshFeatures(
    [{id,geometry:{type:'Polygon',coordinates:polygon}}],{maxEdgeDegrees,validate:true,fillOnly:true});
  const packet={positions,triangleIndices};
  const cost=positions.byteLength+triangleIndices.byteLength+256;
  if(bytes+cost<=96*1024*1024){cache.set(key,packet);bytes+=cost;}
  return packet;
}

function mesh(id,geometry,maxEdgeDegrees){
  const polygons=geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
  if(!['Polygon','MultiPolygon'].includes(geometry.type))throw Error('Unexpected country geometry '+id);
  const parts=polygons.map(p=>fill(id,p,maxEdgeDegrees));
  const vertices=new Int32Array(parts.reduce((n,p)=>n+p.positions.length,0));
  const indices=new Uint32Array(parts.reduce((n,p)=>n+p.triangleIndices.length,0));
  let offset=0,first=0;
  for(const part of parts){
    vertices.set(part.positions,offset);
    for(const index of part.triangleIndices)indices[first++]=offset/2+index;
    offset+=part.positions.length;
  }
  return {vertices,indices,units:1e-6};
}
parentPort.on('message',({id,geometry,edges})=>{
  const packets=edges.map(edge=>mesh(id,geometry,edge));
  parentPort.postMessage(packets,packets.flatMap(({vertices,indices})=>[vertices.buffer,indices.buffer]));
});
