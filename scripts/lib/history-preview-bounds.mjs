import { builtinGeometryKey } from '../../src/data/builtin-world-catalog.js';
export function buildHistoryPreviewBounds(index,faces,development=false) {
  const assets = new Map(index.geometryAssets.map(asset => [builtinGeometryKey(asset),asset]));
  const outlines={},bindings={},bounds={};
  for(const {objectRef,geometryRef} of index.readIndex.records.geometryBindings){
    const asset = assets.get(builtinGeometryKey(geometryRef));
    if (!asset) throw Error('Historical bounds require an admitted geometry reference.');
    const outline=faces.boundary(objectRef.id,asset);
    if(outline){
      const {revision,polygons}=outline;
      bindings[JSON.stringify([objectRef.id,asset.id,asset.version])]=revision;
      outlines[revision]=polygons;
      bounds[revision]=outline.bounds;
    }else if(!development)throw Error('Missing signed outline '+asset.id);
  }
  return {schemaVersion:2,bounds,bindings,outlines,arcs:faces.arcs,partial:Boolean(development)};
}
