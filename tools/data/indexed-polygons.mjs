import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import '../../src/document/temporal.js';
import '../../src/rendering/workers/polygon-mesh-core.js';
import {BLOCK_POINTS,encodePointBlock,decodePointBlock,restorePointPrecision} from '../../src/data/polygon-coordinate-block.js';
import {encodeIndexedChunk,packIndexedChunk,readRingRecipe,restoreIndexedRings} from '../../src/rendering/indexed-polygon.js';
import {writeMeshIndices} from '../../src/rendering/mesh-index-planes.js';
import {encodeGlobeMesh,decodeGlobeMesh} from '../../src/rendering/globe-mesh.js';
import {globeMeshChunks} from '../../scripts/lib/globe-packet-geometry.mjs';
import {GLOBE_LODS} from '../../src/rendering/globe-lod.js';
import {builtinGeometryKey,resolveBuiltinWorldGeometry} from '../../src/data/builtin-world-catalog.js';
import {historyGeometryBounds} from '../../src/geometry/history-preview-geometry.js';
import {createBuiltinGeometryReader,readBuiltinGeometryTransport} from './builtin-geometry-bytes.mjs';

const engine = globalThis.PandoLabPolygonMeshCore;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function store(bytes, directory, files) {
  const packed = gzipSync(bytes,{level:7}), sha256 = digest(packed);
  const file = directory+'/sha256-'+sha256+(directory==='geometries'?'.json.gz':'.bin.gz');
  files.set(file,packed);
  return {file,sha256,encoding:'gzip',compressedBytes:packed.length,decodedBytes:bytes.byteLength};
}

// The recipe refers to exact point identities. Two coordinates rounding
// to the same render position still get distinct editable references.
function createPointStore() {
  const blocks=[], cells=new Map(), ids=new Map();
  function point(x,y,editable,group) {
    const key=editable?x+','+y:'r'+x+','+y;
    const hit=ids.get(key);
    if(hit!==undefined)return hit;
    // Don't make the first LOD pay for the dense high-zoom interior.
    // Repeated points still use the first block, across owners and dates.
    let block=cells.get(group);
    if(!block||block.points.length===BLOCK_POINTS){
      block={id:blocks.length,points:[],editable};
      cells.set(group,block);blocks.push(block);
    }
    const id=block.id*BLOCK_POINTS+block.points.length;
    if(id>0xffffffff)throw Error('Indexed polygon point table overflow');
    block.points.push([x,y]);ids.set(key,id);
    return id;
  }
  return {point,finish(files){
    return blocks.map(({points,editable})=>{
      const {base,exact}=encodePointBlock(points,editable);
      return {base:store(base,'grid',files),...(exact?{exact:store(exact,'precision',files)}:{})};
    });
  }};
}

function encodeShape(geometry,asset,bytes,pool,files) {
  const polygons=geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
  const rings=[polygons.length],refs=[],lookup=new Map();
  for(const polygon of polygons){
    rings.push(polygon.length);
    for(const ring of polygon){
      rings.push(ring.length);
      for(const [x,y] of ring){
        const id=pool.point(x,y,true,asset.contentSha256);
        lookup.set(Math.round(x*1e6)+','+Math.round(y*1e6),id);
        refs.push(id);
      }
    }
  }
  const recipe=new Uint8Array(4*(1+rings.length+refs.length));
  new Uint32Array(recipe.buffer,0,1+rings.length).set([rings.length,...rings]);
  writeMeshIndices(recipe.subarray(4*(1+rings.length)),refs);
  const edit={...store(recipe,'rings',files),newline:bytes.at(-1)===10,coordinatesFirst:Object.keys(geometry)[0]==='coordinates'};
  const tiers=GLOBE_LODS.map(lod=>{
    const {positions,triangleIndices}=engine.buildPolygonMeshFeatures([{id:asset.id,geometry}],
      {maxEdgeDegrees:lod.maxEdgeDegrees,validate:true,fillOnly:true});
    const pointIds=new Uint32Array(positions.length/2);
    for(let i=0;i<pointIds.length;i++){
      const x=positions[2*i],y=positions[2*i+1];
      pointIds[i]=lookup.get(x+','+y)??pool.point(x,y,false,asset.contentSha256+':'+lod.id);
    }
    const buffer=encodeGlobeMesh({coordinates:positions,indices:triangleIndices,units:1e-6});
    const chunks=[];
    for(const {vertices,buffer:part,bounds,cell,first,end} of globeMeshChunks(buffer,{
      maxTriangles:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions,includeVertexIds:true,stableCells:true
    })){
      const groups=new Map();
      const local=Uint32Array.from(vertices,v=>{
        const id=pointIds[v], key=Math.floor(id/BLOCK_POINTS);
        if(!groups.has(key))groups.set(key,groups.size);
        return groups.get(key)*BLOCK_POINTS+id%BLOCK_POINTS;
      });
      const indices=decodeGlobeMesh(part).indices;
      const payload=encodeIndexedChunk(asset.contentSha256,lod.id,local,indices);
      chunks.push({...store(payload,'fills',files),blocks:[...groups.keys()],bounds,cell,first,end});
    }
    return {maxEdgeDegrees:lod.maxEdgeDegrees,chunks};
  });
  return {bounds:historyGeometryBounds(geometry),edit,tiers};
}

export function buildIndexedPolygons(rows,read) {
  const files=new Map(),owners=new Map(),assets=new Map(),shapes={},pool=createPointStore();
  const source=createBuiltinGeometryReader(read);
  for(const {owner,asset} of rows){
    const {id,version,type,contentSha256}=asset;
    if (!owner || !['Polygon','MultiPolygon'].includes(type))throw Error('Expected scoped polygon owner');
    const key=builtinGeometryKey(asset);
    if(assets.has(key)&&assets.get(key).contentSha256!==contentSha256)throw Error('Conflicting polygon version');
    if(!owners.has(owner))owners.set(owner,{entityId:owner,geometryRefs:[]});
    const refs=owners.get(owner).geometryRefs;
    if(!refs.some(ref=>builtinGeometryKey(ref)===key))refs.push({id,version});
    assets.set(key,{id,version,type,contentSha256});
    if(!shapes[contentSha256]){
      const bytes=source(asset);
      shapes[contentSha256]=encodeShape(JSON.parse(bytes),asset,bytes,pool,files);
    }
  }
  const manifest={schemaVersion:2,algorithmVersion:engine.MESH_ALGORITHM_REVISION,blocks:pool.finish(files),
    entities:[...owners.values()],geometryAssets:[...assets.values()],shapes};
  const open=openIndexedPolygons({manifest,files});
  for(const asset of manifest.geometryAssets)open(asset).edit();
  return {manifest,files};
}

// Core evaluates every binding of the scoped owners, including inactive
// versions. Keep timeline metadata in its existing catalog; only active
// versions require files in the sample.
export function resolveIndexedPolygonView(manifest,catalog,readIndex,month) {
  const assets = new Map(manifest.geometryAssets.map(asset=>[builtinGeometryKey(asset),asset]));
  const owners = new Map(manifest.entities.map(row=>[row.entityId,new Set(row.geometryRefs.map(builtinGeometryKey))]));
  return resolveBuiltinWorldGeometry(catalog,readIndex,month).map(row=>{
    const key = builtinGeometryKey(row.asset), asset = assets.get(key);
    if (!owners.get(row.owner)?.has(key) || !asset || asset.contentSha256!==row.asset.contentSha256 ||
        asset.type!==row.asset.type) throw Error('Missing or stale indexed polygon for '+row.owner);
    return {...row,asset};
  });
}

export function openIndexedPolygons({manifest,files}) {
  if (manifest.schemaVersion!==2 || manifest.algorithmVersion!==engine.MESH_ALGORITHM_REVISION)
    throw Error('Invalid indexed polygon revision');
  const read=spec=>readBuiltinGeometryTransport(file=>files.get(file),spec);
  const buffer=spec=>{
    const data=read(spec);
    return data.buffer.slice(data.byteOffset,data.byteOffset+data.length);
  };
  const exact=new Map(),grid=new Map();
  function block(id){
    if(!grid.has(id))grid.set(id,decodePointBlock(read(manifest.blocks[id].base)));
    return grid.get(id);
  }
  return asset=>{
    const hash=asset.contentSha256, {bounds,tiers,edit}=manifest.shapes[hash];
    return {bounds,edit(){
      const recipe=readRingRecipe(buffer(edit),manifest.blocks.length);
      for(const id of recipe.blocks){
        if(!exact.has(id))exact.set(id,restorePointPrecision(block(id),read(manifest.blocks[id].exact)));
      }
      const type=asset.type,coordinates=restoreIndexedRings(recipe,type,exact);
      const geometry=edit.coordinatesFirst?{coordinates,type}:{type,coordinates};
      const bytes=Buffer.from(JSON.stringify(geometry)+(edit.newline?'\n':''));
      if(digest(bytes)!==hash)throw Error('Indexed polygon restoration mismatch');
      return {geometry,bytes};
    },*packets(lod,visible=()=>true){
      const tier=tiers[lod];
      if(!tier||tier.maxEdgeDegrees!==GLOBE_LODS[lod]?.maxEdgeDegrees)throw Error('Invalid indexed polygon tier');
      for(const chunk of tier.chunks){
        if(!visible(chunk.bounds))continue;
        const {bounds,cell,first,end}=chunk;
        yield {bounds,cell,first,end,buffer:packIndexedChunk(buffer(chunk),{
          hash,lod,blocks:chunk.blocks.map(block)
        })};
      }
    }};
  };
}

// Create a new isolated edition for the affected bindings only. The caller
// owns the edit scope and must provide both sides of a shared boundary.
export function moveIndexedBorderPoint(rows,from,to) {
  if (rows.length!==2 || rows[0].owner===rows[1].owner ||
      ![from,to].every(p=>Array.isArray(p) && p.length===2 && p.every(Number.isFinite) &&
        Math.abs(p[0])<=180 && Math.abs(p[1])<=90)) throw Error('Expected two adjacent polygons and a WGS84 position');
  const files = new Map();
  let neighbors;
  const revised = rows.map(({owner,asset,bytes})=>{
    if (digest(bytes)!==asset.contentSha256) throw Error('Stale polygon edit');
    const geometry = JSON.parse(bytes);
    const rings = geometry.type==='Polygon'?geometry.coordinates:geometry.coordinates.flat();
    const same = ([x,y])=>x===from[0] && y===from[1];
    let found = false;
    for (const ring of rings) {
      const n = ring.length-1, at = ring.findIndex(same);
      if (at<0) continue;
      if (found || ring.some((p,i)=>i>at && i<n && same(p))) throw Error('Ambiguous boundary vertex');
      if (ring.some(([x,y])=>x===to[0] && y===to[1])) throw Error('Boundary vertex already exists');
      const adjacent = [ring[(at+n-1)%n],ring[(at+1)%n]].map(p=>JSON.stringify(p)).sort();
      if (neighbors && adjacent.some((p,i)=>neighbors[i]!==p)) throw Error('Expected a shared boundary interior');
      neighbors = adjacent;
      found = true;
      ring[at] = to;
      if (at===0) ring[n] = to;
    }
    if (!found) throw Error('Missing shared boundary vertex');
    const data = Buffer.from(JSON.stringify(geometry)+(bytes.at(-1)===10?'\n':''));
    return {owner,asset:{id:asset.id,version:asset.version+1,type:geometry.type,
      contentSha256:digest(data),...store(data,'geometries',files)}};
  });
  return buildIndexedPolygons(revised,file=>files.get(file));
}
