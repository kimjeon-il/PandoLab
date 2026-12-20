import { builtinGeometryKey } from '../../src/data/builtin-world-catalog.js';
import { historyGeometryBounds } from '../../src/geometry/history-preview-geometry.js';
import { readBuiltinGeometryRows } from './builtin-geometry-packs.mjs';

// Most shapes are already decoded for the month-end globe packets. Only the
// short-lived versions that never make a month end need an additional read.
export function buildHistoryPreviewBounds(index, decoded, readGeometryAssets, geometryCache, faces, development=false) {
  const geometries = new Map(decoded.filter(f=>!f.outline).map(({asset,geometry}) => [asset.contentSha256,geometry]));
  const assets = new Map(index.geometryAssets.map(asset => [builtinGeometryKey(asset),asset]));
  const used=new Map(),outlines={},bindings={},bounds={};
  for(const {objectRef,geometryRef} of index.readIndex.records.geometryBindings){
    const asset = assets.get(builtinGeometryKey(geometryRef));
    if (!asset) throw Error('Historical bounds require an admitted geometry reference.');
    const outline=faces?.boundary(objectRef.id,asset);
    if(outline){
      const {revision,polygons}=outline;
      bindings[JSON.stringify([objectRef.id,asset.id,asset.version])]=revision;
      outlines[revision]=polygons;
      bounds[revision]=outline.bounds;
    }else if(!development)used.set(asset.contentSha256,asset);
  }
  const missing = [];
  for (const [hash,asset] of used) {
    const geometry = geometries.get(hash);
    if (geometry) bounds[hash] = historyGeometryBounds(geometry);
    else missing.push({asset});
  }
  for (let from=0; from<missing.length; from+=24) {
    for (const {asset,geometry} of readBuiltinGeometryRows(missing.slice(from,from+24),readGeometryAssets,[],geometryCache)) {
      bounds[asset.contentSha256] = historyGeometryBounds(geometry);
    }
  }
  return faces?{schemaVersion:2,bounds,bindings,outlines,arcs:faces.arcs,partial:Boolean(development)}:{schemaVersion:1,bounds};
}
