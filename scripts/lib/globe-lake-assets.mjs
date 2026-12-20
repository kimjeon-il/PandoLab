import {GLOBE_LODS} from '../../src/rendering/globe-lod.js';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {decodeHydroIndex,decodeHydroMetadata,decodeHydroPack} from '../../src/data/hydro-pack.js';
import {hydroDisplayStages} from '../../src/map/map-display-zoom.js';
import {encodeGlobeMesh} from '../../src/rendering/globe-mesh.js';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
function readGlobeLakes({ hydro, hydroPath, readPinnedData }) {
  const resource = hydroPath.slice(0, hydroPath.lastIndexOf('/') + 1) + hydro.container.url;
  const bytes = readPinnedData(resource);
  if (bytes.length !== hydro.container.bytes || sha256(bytes) !== hydro.container.sha256) throw new Error('Globe hydro source integrity mismatch');
  const section = ({ offset, bytes: length, sha256: digest }) => {
    const result = bytes.subarray(offset, offset + length);
    if (result.length !== length || sha256(result) !== digest) throw new Error('Globe hydro section integrity mismatch');
    return result;
  };
  const { packSpecs } = decodeHydroIndex(gunzipSync(section(hydro.index)));
  const featureMetadata = decodeHydroMetadata(gunzipSync(section(hydro.metadata.core)));
  const stages = hydroDisplayStages(hydro.stages);
  const shards = new Map(hydro.shards.map(spec => [spec.id, section(spec)]));
  const lakes = [];
  const includeFeature = row => row.category==='lake';
  for (const pack of packSpecs.values()) {
    const compressed=shards.get(pack.shard).subarray(pack.offset,pack.offset+pack.length);
    for (const feature of decodeHydroPack(gunzipSync(compressed),pack.id,{featureMetadata,stages,includeFeature})) {
      lakes.push(feature);
    }
  }
  return lakes;
}

// Each independently prepared mesh uses local indices. Reapply the current
// logical slot and vertex offset when putting the pieces in their usual pack.
function combineLakeMeshes(rows) {
  const positions = new Int32Array(rows.reduce((count, row) => count + row.mesh.positions.length, 0));
  const indices = new Uint32Array(rows.reduce((count, row) => count + row.mesh.triangleIndices.length, 0));
  const lines = new Uint32Array(rows.reduce((count, row) => count + row.mesh.lineIndices.length, 0));
  const slots = new Uint16Array(positions.length / 2);
  let start = 0, triangleOffset = 0, lineOffset = 0;
  for (const { mesh, slot } of rows) {
    positions.set(mesh.positions, start * 2);
    const end = start + mesh.positions.length / 2;
    slots.fill(slot, start, end);
    for (const index of mesh.triangleIndices) indices[triangleOffset++] = index + start;
    for (const index of mesh.lineIndices) lines[lineOffset++] = index + start;
    start = end;
  }
  return { positions, indices, lines, slots };
}

export function prepareGlobeLakes({hydro,hydroPath,readPinnedData,development,physicalContexts,progress,reuse,lakeMesh,attachAssets,emitMeshChunks,rememberChunks,lodChunks,emit}) {
    const hydroSlots=new Map(),hydroObjects=[];
    function hydroSlot(feature){
      const id=String(feature.id),bounds=feature.__awBounds;
      if(!hydroSlots.has(id)){
        if(hydroObjects.length>65535)throw Error('Too many Three.js hydro identities');
        hydroSlots.set(id,hydroObjects.length);
        const {category,layer_id,name,source,source_id}=feature.properties;
        hydroObjects.push({id,properties:{pandolab_id:id,category,layer_id,name,source,source_id},__awBounds:[...bounds]});
      }
      const slot=hydroSlots.get(id),saved=hydroObjects[slot].__awBounds;
      saved[0]=Math.min(saved[0],bounds[0]);saved[1]=Math.min(saved[1],bounds[1]);
      saved[2]=Math.max(saved[2],bounds[2]);saved[3]=Math.max(saved[3],bounds[3]);
      return slot;
    }

    const byMask = new Map(), geometryKeys = new WeakMap(), workingMeshes = new WeakMap(), retainedMeshes = new WeakSet();
    const lakes = readGlobeLakes({ hydro, hydroPath, readPinnedData });
    if(development)for(const lake of lakes)hydroSlot(lake);
    for (const { hiddenLakeIds } of physicalContexts.values()) {
      const mask = JSON.stringify(hiddenLakeIds);
      if (byMask.has(mask)) continue;
      progress('lake meshes');
      const hidden = new Set(hiddenLakeIds), byZoom = new Map();
      for (const feature of lakes) {
        if (hidden.has(feature.id)) continue;
        const zoom = feature.properties.min_zoom;
        if (!byZoom.has(zoom)) byZoom.set(zoom, []);
        byZoom.get(zoom).push(feature);
      }
      const levels = [];
      for (const [minZoom, features] of byZoom) {
        const objectSlots = features.map(hydroSlot);
        const inputs=reuse&&features.map((feature,i)=>{
          if(!geometryKeys.has(feature))geometryKeys.set(feature,sha256(JSON.stringify(feature.geometry)));
          return [objectSlots[i],geometryKeys.get(feature)];
        });
        const cached=reuse?.get('lake-chunks',inputs);
        if(cached){
          for(const feature of features){
            if(retainedMeshes.has(feature))continue;
            retainedMeshes.add(feature);
            for(const lod of GLOBE_LODS)reuse.retain('lake-mesh',[geometryKeys.get(feature),lod.maxEdgeDegrees]);
          }
          attachAssets(cached);
          levels.push({chunks:cached.chunks,minZoom});
          continue;
        }
        const chunks = lodChunks(lod => {
          const rows = features.map((feature, index) => {
            if (!workingMeshes.has(feature)) workingMeshes.set(feature, []);
            const tiers = workingMeshes.get(feature);
            const key = [geometryKeys.get(feature), lod.maxEdgeDegrees];
            let mesh = tiers[lod.id] ?? reuse?.get('lake-mesh', key);
            if (!mesh) mesh=lakeMesh(feature,lod,key);
            tiers[lod.id] = mesh;
            return { mesh, slot: objectSlots[index] };
          });
          const { positions, indices, slots, lines } = combineLakeMeshes(rows);
          return emitMeshChunks(encodeGlobeMesh({ coordinates: positions, indices, slots, units: 1e-6 }), 'lakes/', lod, lines);
        });
        if(reuse)rememberChunks('lake-chunks',inputs,chunks);
        levels.push({ chunks, minZoom });
      }
      byMask.set(mask, levels);
    }
    return { byMask, hydroCount: hydroObjects.length,
      hydroMetadata: emit(Buffer.from(JSON.stringify(hydroObjects)), 'hydro-pick/') };
  }
