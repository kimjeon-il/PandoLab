import {createHash} from 'node:crypto';
import {boundaryArcPackPath,boundaryRecipePath,BOUNDARY_ARC_PACK_BYTES,BOUNDARY_ARC_POINTS,
  decodeBoundaryArcPack} from '../../src/data/builtin-boundary-arcs.js';
import {builtinGeometryAssets,builtinGeometryFiles} from '../../src/data/builtin-country-files.js';
import {createBuiltinGeometryReader,readBuiltinGeometryTransport} from './builtin-geometry-bytes.mjs';
import {packLibraryGzip} from './library-archive.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value)+'\n');
const key = ref => JSON.stringify([ref.id,ref.version]);
const polygon = asset => asset.type==='Polygon'||asset.type==='MultiPolygon';

/** Reuse exact ordered edges in either direction. Slices allow an existing arc
 * to survive edits that change a point in its middle or a ring's starting point. */
export function factorBuiltinBoundaryArcs({index,previousIndex=index,entityIds,files=new Map(),read}) {
  const selected = new Set(entityIds);
  if (!selected.size||selected.size!==entityIds.length||!entityIds.every(id=>index.entities.some(row=>row.entityId===id)))
    throw Error('Explicit builtin boundary owner scope required');
  const refs = new Set(index.entities.filter(row=>selected.has(row.entityId)).flatMap(row=>row.geometryRefs.map(key)));
  const current = builtinGeometryAssets(index), prior = builtinGeometryAssets(previousIndex);
  const targets = current.filter(asset=>refs.has(key(asset))&&polygon(asset)&&!asset.arcPacks);
  if (!targets.length)return {converted:0,newEdges:0,reusedEdges:0};
  const priorRefs = new Set(previousIndex.entities.filter(row=>selected.has(row.entityId)).flatMap(row=>row.geometryRefs.map(key)));
  const priorPacks = new Map(prior.filter(asset=>priorRefs.has(key(asset))).flatMap(asset=>asset.arcPacks??[]).map(spec=>[spec.file,spec]));
  // Include any already factored geometry retained in the candidate.
  for (const asset of current)if (refs.has(key(asset)))for (const spec of asset.arcPacks??[])priorPacks.set(spec.file,spec);
  const input = file=>files.get(file)??read(file);
  const readGeometry = createBuiltinGeometryReader(input);
  const edgeIndex = new Map(), newArcs = [], factored = new Map();
  let newEdges = 0, reusedEdges = 0;
  const edge = (a,b)=>a+' '+b;
  function indexArc(arc) {
    for (let i=1;i<arc.tokens.length;i++) {
      for (const [from,to] of [[i-1,i],[i,i-1]]) {
        const id = edge(arc.tokens[from],arc.tokens[to]);
        const hits = edgeIndex.get(id)??[];
        hits.push({arc,from,step:to-from});
        edgeIndex.set(id,hits);
      }
    }
  }
  for (const spec of priorPacks.values()) {
    const points = decodeBoundaryArcPack(readBuiltinGeometryTransport(input,spec));
    points.forEach((coordinates,ordinal)=>indexArc({tokens:coordinates.map(point=>JSON.stringify(point)),spec,ordinal}));
  }
  function factorRing(ring) {
    const tokens = ring.map(point=>JSON.stringify(point)), spans = [];
    let at = 0;
    while (at+1<tokens.length) {
      const hits = edgeIndex.get(edge(tokens[at],tokens[at+1]))??[];
      let best, length = 0;
      for (const hit of hits) {
        let n = 2, position = hit.from+n*hit.step;
        while (at+n<tokens.length&&hit.arc.tokens[position]===tokens[at+n]) {
          n++; position+=hit.step;
        }
        if (n>length) {best=hit;length=n;}
      }
      if (best) {
        spans.push([best.arc,best.from,best.from+(length-1)*best.step]);
        at+=length-1; reusedEdges+=length-1;
        continue;
      }
      let end = at+1;
      const unindexed = new Set([edge(tokens[at],tokens[end]),edge(tokens[end],tokens[at])]);
      while (end+1<tokens.length&&end-at<BOUNDARY_ARC_POINTS-1) {
        const next = edge(tokens[end],tokens[end+1]);
        if (edgeIndex.has(next)||unindexed.has(next))break;
        unindexed.add(next); unindexed.add(edge(tokens[end+1],tokens[end]));
        end++;
      }
      const arc = {tokens:tokens.slice(at,end+1)};
      newArcs.push(arc); indexArc(arc);
      spans.push([arc,0,end-at]); newEdges+=end-at; at=end;
    }
    return spans;
  }

  for (const asset of targets) {
    if (factored.has(asset.file))continue;
    const decoded = readGeometry(asset), geometry = JSON.parse(decoded);
    const trailingNewline = decoded.at(-1)===10;
    const canonical = bytes({type:geometry.type,coordinates:geometry.coordinates});
    if (!decoded.equals(trailingNewline?canonical:canonical.subarray(0,-1)))
      throw Error('Builtin boundary storage requires canonical geometry bytes: '+asset.file);
    const polygons = geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
    factored.set(asset.file,{polygons:polygons.map(rings=>rings.map(factorRing)),trailingNewline});
  }
  let batch = [], size = 3;
  function writePack() {
    if (!batch.length)return;
    const decoded = Buffer.from('['+batch.map(arc=>'['+arc.tokens.join(',')+']').join(',')+']\n');
    const stored = packLibraryGzip(decoded), sha256 = hash(stored), file = boundaryArcPackPath(sha256);
    const spec = {file,sha256,encoding:'gzip',compressedBytes:stored.length,decodedBytes:decoded.length};
    files.set(file,stored);
    batch.forEach((arc,ordinal)=>Object.assign(arc,{spec,ordinal}));
    batch = []; size = 3;
  }
  for (const arc of newArcs) {
    const length = Buffer.byteLength(arc.tokens.join(','))+3;
    if (size+length>BOUNDARY_ARC_PACK_BYTES)writePack();
    batch.push(arc); size+=length;
  }
  writePack();
  for (const [file,{polygons,trailingNewline}] of factored) {
    const packs = new Map();
    const rings = polygons.map(polygonRings=>polygonRings.map(spans=>spans.map(([arc,from,to])=>{
      if (!packs.has(arc.spec.sha256))packs.set(arc.spec.sha256,{spec:arc.spec,slot:packs.size});
      return [packs.get(arc.spec.sha256).slot,arc.ordinal,from,to];
    })));
    const recipe = bytes({schemaVersion:1,trailingNewline,packs:[...packs.keys()],polygons:rings});
    const stored = packLibraryGzip(recipe), sha256 = hash(stored), location = boundaryRecipePath(sha256);
    files.set(location,stored);
    factored.set(file,{file:location,sha256,compressedBytes:stored.length,recipeBytes:recipe.length,
      arcPacks:[...packs.values()].map(row=>row.spec)});
  }
  const changed = new Set(targets.map(key));
  index.geometryAssets = current.map(asset=>changed.has(key(asset))?{...asset,...factored.get(asset.file)}:asset);
  const verify = createBuiltinGeometryReader(input);
  for (const asset of index.geometryAssets)if (changed.has(key(asset)))verify(asset);
  const required = new Set(index.geometryAssets.flatMap(asset=>builtinGeometryFiles(asset).map(spec=>spec.file)));
  for (const old of factored.keys())if (!required.has(old))files.delete(old);
  return {converted:factored.size,newEdges,reusedEdges};
}
