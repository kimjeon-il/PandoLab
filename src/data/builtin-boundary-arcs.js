import {decodeArcBlock} from './polygon-coordinate-block.js';
const text = new TextDecoder('utf-8', {fatal:true});
const byBytes = new TextEncoder();
export const boundaryArcPackPath = hash => `boundary-arcs/sha256-${hash}.bin.gz`;
export const boundaryRecipePath = hash => `geometry-recipes/sha256-${hash}.json.gz`;
export const BOUNDARY_ARC_POINTS = 256;
export const BOUNDARY_ARC_PACK_BYTES = 256*1024;
const samePoint = (a,b) => a.length===b.length&&a.every((v,i)=>v===b[i]);

export function decodeBoundaryArcPack(bytes) {
  if(new Uint8Array(bytes.buffer??bytes,bytes.byteOffset??0,1)[0]!==91)return decodeArcBlock(bytes);
  const arcs = JSON.parse(text.decode(bytes));
  if (!Array.isArray(arcs)||!arcs.length||arcs.some(arc=>!Array.isArray(arc)||arc.length<2
      ||arc.length>BOUNDARY_ARC_POINTS||arc.some(point=>!Array.isArray(point)||point.length!==2||!point.every(Number.isFinite))))
    throw Error('Invalid builtin boundary arc pack');
  return arcs;
}

// Arc references include both endpoints, in traversal order. The first point
// of the next arc repeats the join and is checked before appending the rest.
export function restoreBoundaryGeometry(bytes, asset, packs) {
  const recipe = JSON.parse(text.decode(bytes));
  if (recipe?.schemaVersion!==1||typeof recipe.trailingNewline!=='boolean'
      ||(Object.hasOwn(recipe,'coordinatesFirst')&&typeof recipe.coordinatesFirst!=='boolean')
      ||!Array.isArray(recipe.packs)||recipe.packs.length!==asset.arcPacks.length
      ||recipe.packs.some((hash,i)=>hash!==asset.arcPacks[i].sha256)
      ||packs.length!==recipe.packs.length||!Array.isArray(recipe.polygons)||!recipe.polygons.length)
    throw Error('Invalid builtin boundary recipe');
  let vertices = 0;
  const polygons = recipe.polygons.map(rings => {
    if (!Array.isArray(rings)||!rings.length)throw Error('Invalid builtin boundary polygon');
    return rings.map(spans => {
      if (!Array.isArray(spans)||!spans.length)throw Error('Invalid builtin boundary ring');
      const ring = [];
      for (const span of spans) {
        if (!Array.isArray(span)||span.length!==4||!span.every(Number.isSafeInteger))
          throw Error('Invalid builtin boundary arc reference');
        const [pack,arc,from,to] = span, points = packs[pack]?.[arc];
        if (!points||from<0||to<0||from>=points.length||to>=points.length||from===to)
          throw Error('Invalid builtin boundary arc span');
        if (ring.length&&!samePoint(ring.at(-1),points[from]))throw Error('Discontinuous builtin boundary ring');
        const step = Math.sign(to-from), end = to+step;
        for (let i=ring.length?from+step:from; i!==end; i+=step) {
          if (++vertices>asset.decodedBytes/6)throw Error('Builtin boundary recipe exceeds geometry size');
          ring.push(points[i]);
        }
      }
      if (ring.length<4||!samePoint(ring[0],ring.at(-1)))throw Error('Unclosed builtin boundary ring');
      return ring;
    });
  });
  if (asset.type==='Polygon'&&polygons.length!==1)throw Error('Invalid builtin boundary polygon count');
  const coordinates = asset.type==='Polygon'?polygons[0]:polygons;
  const geometry = recipe.coordinatesFirst?{coordinates,type:asset.type}:{type:asset.type,coordinates};
  const restored = byBytes.encode(JSON.stringify(geometry)+(recipe.trailingNewline?'\n':''));
  if (restored.length!==asset.decodedBytes)throw Error('Invalid builtin boundary geometry size');
  return restored;
}
