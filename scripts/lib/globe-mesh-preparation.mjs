import {availableParallelism,freemem} from 'node:os';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {GLOBE_LODS,GLOBE_FINE_LOD} from '../../src/rendering/globe-lod.js';
import {decodePolygonMesh} from '../../src/rendering/polygon-mesh-codec.js';
import {applyPreparedMeshDelta,preparedMeshDeltaLayout} from '../../src/data/prepared-mesh-delta.js';
import '../../src/document/temporal.js';
import '../../src/rendering/workers/polygon-mesh-core.js';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const archivePath=url=>url.startsWith('assets/data/')?url:'assets/data/'+url;
const toBuffer=value=>value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength);
export function createGlobeMeshPreparation({prepared,source,pinnedDependency,readPinnedDataBatch,reuse,progress}) {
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
  function countryMeshInputs(asset, lod, spec) {
    return [asset.contentSha256, lod.maxEdgeDegrees, meshInputIdentity(spec)];
  }
  function retainCountryMeshes(asset,fineSpec){
    if(reuse)for(const lod of GLOBE_LODS)reuse.retain('country-mesh',countryMeshInputs(asset,lod,lod.id===GLOBE_FINE_LOD?fineSpec:null));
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
  function lakeMesh(feature,lod,key) {
    const started=performance.now();
    const {positions,triangleIndices,lineIndices}=engine.buildPolygonMeshFeatures([feature],{validate:true,maxEdgeDegrees:lod.maxEdgeDegrees});
    const mesh={positions,triangleIndices,lineIndices};
    reuse?.put('lake-mesh',key,mesh,performance.now()-started);
    return mesh;
  }
  return {preparedMeshSpec,meshInputIdentity,readCountryMeshInputs,physicalMesh,meshTiers,lakeMesh,retainCountryMeshes,retainPhysicalMeshes};
}
