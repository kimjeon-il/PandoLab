import {createHash} from 'node:crypto';
import {GLOBE_LODS,GLOBE_FINE_LOD} from '../../src/rendering/globe-lod.js';
import {decodePolygonMesh} from '../../src/rendering/polygon-mesh-codec.js';
import {applyPreparedMeshDelta,preparedMeshDeltaLayout} from '../../src/data/prepared-mesh-delta.js';
import '../../src/document/temporal.js';
import '../../src/rendering/workers/polygon-mesh-core.js';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const archivePath=url=>url.startsWith('assets/data/')?url:'assets/data/'+url;
const toBuffer=value=>value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength);
export function createGlobeMeshPreparation({prepared,source,pinnedDependency,reuse}) {
  const engine=globalThis.PandoLabPolygonMeshCore;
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
  function physicalMeshInputs(geometryKey,id,lod,fineSpec){
    return [geometryKey,id==='neutral-land',lod.maxEdgeDegrees,meshInputIdentity(lod.id===GLOBE_FINE_LOD?fineSpec:null)];
  }
  function retainPhysicalMeshes(geometryKey,id,fineSpec){
    if(reuse)for(const lod of GLOBE_LODS)reuse.retain('physical-mesh',physicalMeshInputs(geometryKey,id,lod,fineSpec));
  }
  const physicalMesh=(geometry,id,lod,fineSpec,geometryKey)=>{
    const spec=lod.id===GLOBE_FINE_LOD?fineSpec:null;
    const inputs=physicalMeshInputs(geometryKey,id,lod,fineSpec);
    const prior=reuse?.get('physical-mesh',inputs);
    if(prior)return prior;
    const started=performance.now();
    const packet=preparedMesh(spec);
    if(packet)return reuse?reuse.put('physical-mesh',inputs,packet,performance.now()-started):packet;
    const mesh=engine.buildPolygonMeshFeatures([{id,geometry}],{validate:true,fillOnly:id==='neutral-land',maxEdgeDegrees:lod.maxEdgeDegrees});
    const result={positions:Float64Array.from(mesh.positions,value=>value*1e-6),indices:mesh.triangleIndices,boundaryIndices:mesh.lineIndices};
    return reuse?reuse.put('physical-mesh',inputs,result,performance.now()-started):result;
  };
  function lakeMesh(feature,lod,key) {
    const started=performance.now();
    const {positions,triangleIndices,lineIndices}=engine.buildPolygonMeshFeatures([feature],{validate:true,maxEdgeDegrees:lod.maxEdgeDegrees});
    const mesh={positions,triangleIndices,lineIndices};
    reuse?.put('lake-mesh',key,mesh,performance.now()-started);
    return mesh;
  }
  return {preparedMeshSpec,meshInputIdentity,physicalMesh,lakeMesh,retainPhysicalMeshes};
}
