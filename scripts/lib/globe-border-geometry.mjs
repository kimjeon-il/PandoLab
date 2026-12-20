import {createHash} from 'node:crypto';
import {boundarySegmentKey} from '../../src/geometry/boundary-topology-core.js';
import {globeVector} from '../../src/rendering/globe-camera.js';
import {GLOBE_LODS,GLOBE_FINE_LOD} from '../../src/rendering/globe-lod.js';
import {buildRenderableBoundarySegments,densifyBoundarySegmentsForProjection} from '../../src/geometry/geographic-boundary.js';
import {encodeGlobeStrokes} from './globe-packet-geometry.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
// An administrative project has no neighboring countries along its exterior.
// A province may also be entirely inside its parent. Keep those outlines and
// use the existing owner partitions to draw each shared segment exactly once.
export function regionalBoundaryEdges(features,roots){
  const edges=new Map();
  for(const {id,geometry} of features){
    for(const [start,end] of buildRenderableBoundarySegments(geometry)){
      const key=boundarySegmentKey(start,end);
      const edge=edges.get(key);
      if(!edge)edges.set(key,{start,end,ownerIds:[id]});
      else if(!edge.ownerIds.includes(id))edge.ownerIds.push(id);
    }
  }
  for(const edge of edges.values()){
    const root=roots.get(edge.ownerIds[0]);
    // Where a province follows the national perimeter keep the outer
    // boundary solid. A frontier with a different root stays bilateral.
    if(edge.ownerIds.length>1&&edge.ownerIds.includes(root)&&edge.ownerIds.every(id=>roots.get(id)===root))
      edge.ownerIds=[root];
  }
  return edges;
}

export function globeBorderGroups(boundaries){
  const groups=new Map();
  for(const {start,end,ownerIds} of boundaries){
    const key=JSON.stringify(ownerIds);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push([start,end]);
  }
  return [...groups].map(([key,segments])=>borderGroup(key,segments));
}

function borderCoordinates(segments,maxEdgeDegrees){
  const rounded=point=>point.map(value=>Math.round(value*1e6)*1e-6);
  const compare=(a,b)=>a[0]-b[0]||a[1]-b[1]||(a.length===4&&(a[2]-b[2]||a[3]-b[3]))||0;
  return densifyBoundarySegmentsForProjection(segments,maxEdgeDegrees).map(([start,end])=>{
    const a=rounded(start),b=rounded(end);
    return compare(a,b)<=0?[...a,...b]:[...b,...a];
  }).sort(compare).flat();
}

export function prepareCoast(cell,segments){return borderGroup('coast:'+cell,segments);}
// Match the fixed display coordinates exactly, including opposite spellings of the dateline.
function globeEdgeKey([x,y],[u,v]){
  const a=(x===180?-180:x)+','+y,b=(u===180?-180:u)+','+v;
  return a<b?a+'|'+b:b+'|'+a;
}
export function borderGroup(key,segments){
  const keys=segments.map(([a,b])=>globeEdgeKey(a,b)).sort();
  return {key,segments,hash:sha256(keys.join(';'))};
}

export function globeStrokeBinding({ownerGroups,dashDistances}) {
  const binding={};
  if(ownerGroups.length){
    const runs=[];
    for(let i=1;i<=ownerGroups.length;i++)
      if(ownerGroups[i]!==ownerGroups[i-1])runs.push(i,ownerGroups[i-1]);
    binding.ownerRuns=runs;
  }
  if(dashDistances)binding.dashWords=Buffer.from(dashDistances.buffer,dashDistances.byteOffset,dashDistances.byteLength).toString('base64');
  return binding;
}

export function internalBorder(ids,roots) {
  const root=roots.get(ids[0]);
  if(ids.length===1)return Boolean(root)&&root!==ids[0];
  return ids.length>1&&Boolean(root)&&ids.every(id=>roots.get(id)===root);
}

// Fill cumulative arc distances before the spatial partition reorders edges.
// Each independent chain restarts at a junction; intermediate vertices do not.
function borderDashDistances(coordinates) {
  const nodes=new Map(), edges=[], distances=new Float32Array(coordinates.length/2);
  function endpoint(lon,lat) {
    const key=(lon===180?-180:lon)+':'+lat;
    let node=nodes.get(key);
    if(!node){node={vector:globeVector([lon,lat]),edges:[]};nodes.set(key,node);}
    return node;
  }
  for(let i=0;i<coordinates.length;i+=4) {
    const a=endpoint(coordinates[i],coordinates[i+1]),b=endpoint(coordinates[i+2],coordinates[i+3]);
    const chord=Math.hypot(a.vector[0]-b.vector[0],a.vector[1]-b.vector[1],a.vector[2]-b.vector[2]);
    const edge={a,b,length:2*Math.asin(Math.min(1,chord/2)),index:edges.length,visited:false};
    edges.push(edge);a.edges.push(edge);b.edges.push(edge);
  }
  function trace(node,edge) {
    let distance=0;
    while(!edge.visited) {
      edge.visited=true;
      const forward=node===edge.a, first=edge.index*2+(forward?0:1);
      distances[first]=distance;
      distance+=edge.length;
      distances[edge.index*2+(forward?1:0)]=distance;
      node=forward?edge.b:edge.a;
      if(node.edges.length!==2)break;
      edge=node.edges[0]===edge?node.edges[1]:node.edges[0];
    }
  }
  for(const node of nodes.values())if(node.edges.length!==2)for(const edge of node.edges)trace(node,edge);
  for(const edge of edges)trace(edge.a,edge);
  return distances;
}

// Spatial keys are derived from the same unordered endpoints as globeEdgeKey.
// A new contact and a removed contact therefore invalidate the same cell on
// both sides, even when a border changes ownership or crosses the dateline.
function borderCells(segments) {
  const cells=new Map();
  for(const [[x,y],[u,v]] of segments){
    const lon=Math.min(x===180?-180:x,u===180?-180:u);
    const cell=Math.floor((lon+180)/15)+24*Math.floor((Math.min(y,v)+90)/15);
    if(!cells.has(cell))cells.set(cell,[]);
    cells.get(cell).push(x,y,u,v);
  }
  return [...cells].map(([cell,array])=>{
    const points=Float64Array.from(array);
    return {cell,points,hash:sha256(new Uint8Array(points.buffer))};
  });
}

function joinBorderCell(parts) {
  const edges=new Map();
  for(const [local,{points}] of parts.entries()){
    for(let i=0;i<points.length;i+=4){
      const a=[points[i],points[i+1]],b=[points[i+2],points[i+3]];
      const key=globeEdgeKey(a,b);
      let edge=edges.get(key);
      if(!edge){edge={a,b,owners:[]};edges.set(key,edge);}
      if(edge.owners.at(-1)!==local)edge.owners.push(local);
    }
  }
  const groups=new Map();
  for(const {a,b,owners} of edges.values()){
    const id=owners.join(',');
    if(!groups.has(id))groups.set(id,{owners,values:[]});
    groups.get(id).values.push(...a,...b);
  }
  return [...groups.values()].map(({owners,values})=>{
    const points=Float64Array.from(values);
    return {owners,points,hash:sha256(new Uint8Array(points.buffer))};
  });
}

function borderMembership(features,normal,reuse) {
  const cells=new Map(),partsBySource=new Map();
  function add(key,read,token){
    let slices=key&&partsBySource.get(key);
    if(!slices){
      slices=key&&reuse?.get('border-slices',key);
      if(!slices){
        const start=performance.now();
        slices=borderCells(read());
        if(key&&reuse)reuse.put('border-slices',key,slices,performance.now()-start);
      }
      if(key)partsBySource.set(key,slices);
    }
    for(const {cell,hash,points} of slices){
      if(!cells.has(cell))cells.set(cell,[]);
      cells.get(cell).push({token,hash,points});
    }
  }
  normal.forEach(({group},i)=>add(group.hash&&'line:'+group.hash,()=>group.segments,~i));
  features.forEach(({geometry,asset,outline},i)=>add(asset?.contentSha256&&'shape:'+(outline?.revision??asset.contentSha256),
    ()=>buildRenderableBoundarySegments(geometry),i));
  const membership=new Map();
  for(const cell of [...cells.keys()].sort((a,b)=>a-b)){
    const parts=cells.get(cell);
    const key=parts.map(part=>part.hash);
    let rows=reuse?.get('border-membership',key);
    if(!rows){
      const start=performance.now();
      rows=joinBorderCell(parts);
      if(reuse)reuse.put('border-membership',key,rows,performance.now()-start);
    }
    for(const {owners,points,hash} of rows){
      const tokens=owners.map(local=>parts[local].token).reverse();
      const id=tokens.join(',');
      if(!membership.has(id))membership.set(id,{tokens,pieces:[]});
      membership.get(id).pieces.push({cell,points,hash});
    }
  }
  return membership.values();
}

function unpackSegments(pieces){
  const segments=[];
  for(const {points} of pieces)for(let i=0;i<points.length;i+=4)
    segments.push([[points[i],points[i+1]],[points[i+2],points[i+3]]]);
  return segments;
}

// Only the compact activation masks and the local-to-global slot directory
// depend on the order of views. Cached edges contain no global slot numbers.
export function bindGlobeBorders(features,baseCount,baseGroups,roots,history,views,administrations=new Set(),reuse=null){
  const normal=[...baseGroups.map(group=>({group,dashed:!group.key.startsWith('coast:')&&internalBorder(JSON.parse(group.key),roots)})),...history];
  const masks=normal.map((_,i)=>i<baseGroups.length?1n:0n);
  const lifetimes=features.map((_,i)=>i<baseCount?1n:0n);
  views.forEach((view,i)=>{
    const bit=1n<<BigInt(i+1),hidden=new Set(view.hiddenBorders);
    for(let j=0;j<baseGroups.length;j++)if(!hidden.has(j))masks[j]|=bit;
    for(const j of view.borders)masks[baseGroups.length+j]|=bit;
    for(const j of view.slots)lifetimes[j]|=bit;
    view.borders=[];view.borderChanges=[];delete view.hiddenBorders;
  });
  const borderOwners=[],base=[],buckets=new Map(),chains=new Map();
  for(const {tokens,pieces} of borderMembership(features,normal,reuse)){
      let solid=0n,dashed=0n,active=0n,dashChain;
      const slots=[];
      for(const id of tokens){
        if(id>=0){slots.push(id);active|=lifetimes[id];}
        else if(normal[~id].dashed){dashed|=masks[~id];dashChain=~id;}
        else solid|=masks[~id];
      }
      const admin=slots.find(slot=>administrations.has(features[slot].id));
      if(admin!==undefined)dashChain??='administration:'+admin;
      active|=solid|dashed;
      if(!active)continue;
      const index=borderOwners.length;
      if(index>65535)throw Error('Too many globe border bindings');
      const style=bit=>solid&bit?1:dashed&bit?2:0;
      const initial=style(1n);
      borderOwners.push([initial,...slots]);
      const row={index,dashChain,pieces,get segments(){return unpackSegments(pieces);}};
      if(dashChain!==undefined){
        if(!chains.has(dashChain))chains.set(dashChain,[]);
        chains.get(dashChain).push(row);
      }
      if(active&1n)base.push(row);
      else{
        if(!buckets.has(active))buckets.set(active,[]);
        buckets.get(active).push(row);
      }
      views.forEach((view,i)=>{
        const mode=style(1n<<BigInt(i+1));
        if(mode!==initial)view.borderChanges.push(index*3+mode);
      });
  }
  const historical=[...buckets.values()];
  let index=0;
  for(const mask of buckets.keys()){
    views.forEach((view,i)=>{if(mask&(1n<<BigInt(i+1)))view.borders.push(index);});
    index++;
  }
  // Compute cumulative phase before cutting chains into spatial packets.
  for(const rows of chains.values()){
    const key=[rows.map(row=>row.pieces.map(piece=>piece.hash)),GLOBE_LODS];
    const hit=reuse?.get('border-phase',key);
    if(hit){rows.forEach((row,i)=>{row.dashes=hit[i];});continue;}
    for(const lod of GLOBE_LODS){
      const coords=rows.map(row=>borderCoordinates(row.segments,lod.maxEdgeDegrees));
      const distances=borderDashDistances(coords.flat());
      let start=0;
      rows.forEach((row,i)=>{
        const points=coords[i],end=start+points.length/2;
        (row.dashes??=[]).push({points,distances:distances.subarray(start,end)});
        start=end;
      });
    }
    if(reuse)reuse.put('border-phase',key,rows.map(row=>row.dashes));
  }
  return {borderOwners,base,historical};
}

export function packGlobeBorders(groups,lod=GLOBE_LODS[GLOBE_FINE_LOD]){
  const solid={coordinates:[],slots:[]},dashed={coordinates:[],slots:[],distances:[]};
  for(const row of groups){
    const {index,dashes}=row;
    const dash=dashes?.[lod.id],target=dash?dashed:solid;
    const points=dash?.points??borderCoordinates(row.segments,lod.maxEdgeDegrees);
    if(dash)for(const distance of dash.distances)target.distances.push(distance);
    for(const value of points)target.coordinates.push(value);
    for(let i=0;i<points.length;i+=4)target.slots.push(index);
  }
  const encode=({coordinates,slots,distances})=>coordinates.length?
    encodeGlobeStrokes(coordinates,null,Uint16Array.from(slots),distances&&Float32Array.from(distances)):null;
  return {solid:encode(solid),dashed:encode(dashed)};
}
