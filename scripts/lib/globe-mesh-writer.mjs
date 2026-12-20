import {createHash} from 'node:crypto';
import {gzipMapRecord} from './map-record-gzip.mjs';
import {decodeGlobeMesh,packGlobeMesh} from '../../src/rendering/globe-mesh.js';
import {globeMeshChunks} from './globe-packet-geometry.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function createGlobeMeshWriter({reuse,output}) {
  function emit(decoded, directory = '', level = 3) {
    const input=new Uint8Array(decoded);
    const bytes=gzipMapRecord(input,level,directory==='paths/'?reuse:null,'stroke-gzip');
    const digest = sha256(bytes);
    const url = 'assets/data/globe-preview/' + directory + 'sha256-' + digest + '.bin.gz';
    output().set(url, bytes);
    return { url, sha256: digest, encoding: 'gzip', compressedBytes: bytes.length, decodedBytes: decoded.byteLength };
  }
  function emitPackedMesh(buffer,dir){
    // Current countries share spatial cells, so only repack changed cells.
    if(!reuse||dir!=='countries/')return emit(packGlobeMesh(buffer),dir,7);
    const key=sha256(new Uint8Array(buffer));
    const hit=reuse.get('country-cell',key);
    if(hit){
      output().set(hit.spec.url,hit.bytes);
      return hit.spec;
    }
    const spec=emit(packGlobeMesh(buffer),dir,7);
    reuse.put('country-cell',key,{spec,bytes:output().get(spec.url)});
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
  return {emit,emitMeshChunks};
}
