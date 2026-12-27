import { builtinGeometryKey } from '../../src/data/builtin-world-catalog.js';
import {createHash} from 'node:crypto';
export function buildHistoryPreviewBounds(index,faces,development=false) {
  const assets = new Map(index.geometryAssets.map(asset => [builtinGeometryKey(asset),asset]));
  const outlines={},bindings={},bounds={};
  // The builder's arena also contains temporary paths and repeated runs
  // across dates. Emit only signed paths reachable from the final outlines.
  const arcs=[],bySource=new Map(),byContent=new Map();
  function compact(ref){
    const id=Math.abs(ref);
    if(!bySource.has(id)){
      const points=faces.arcs[id-1];
      const key=createHash('sha256').update(JSON.stringify(points)).digest('hex');
      if(!byContent.has(key))byContent.set(key,arcs.push(points));
      bySource.set(id,byContent.get(key));
    }
    return Math.sign(ref)*bySource.get(id);
  }
  for(const {objectRef,geometryRef} of index.readIndex.records.geometryBindings){
    const asset = assets.get(builtinGeometryKey(geometryRef));
    if (!asset) throw Error('Historical bounds require an admitted geometry reference.');
    const outline=faces.boundary(objectRef.id,asset);
    if(outline){
      const {revision,polygons}=outline;
      bindings[JSON.stringify([objectRef.id,asset.id,asset.version])]=revision;
      outlines[revision]??=polygons.map(p=>p.map(r=>r.map(compact)));
      bounds[revision]=outline.bounds;
    }else if(!development)throw Error('Missing signed outline '+asset.id);
  }
  return {schemaVersion:2,bounds,bindings,outlines,arcs,partial:Boolean(development)};
}
