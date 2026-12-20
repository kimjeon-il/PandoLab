import {createHash} from 'node:crypto';
import {encodeGlobeMesh} from '../../src/rendering/globe-mesh.js';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function createPhysicalChunks({preparedMeshSpec,meshInputIdentity,physicalMesh,retainPhysicalMeshes,reuse,attachAssets,lodChunks,emitMeshChunks,rememberChunks}) {
  function physicalChunks(geometry,id){
    const land=id==='neutral-land';
    const spec=preparedMeshSpec(geometry);
    const key=reuse&&[sha256(JSON.stringify(geometry)),land,meshInputIdentity(spec)];
    const cached=reuse?.get('physical-chunks',key);
    if(cached){retainPhysicalMeshes(key[0],id,spec);attachAssets(cached);return cached.chunks;}
    const chunks=lodChunks(lod=>{
      const {positions,indices,boundaryIndices}=physicalMesh(geometry,id,lod,spec,key?.[0]);
      return emitMeshChunks(encodeGlobeMesh({coordinates:positions,indices}),land?'land/':'waters/',lod,land?undefined:boundaryIndices);
    });
    if(reuse)rememberChunks('physical-chunks',key,chunks);
    return chunks;
  }
  return physicalChunks;
}
