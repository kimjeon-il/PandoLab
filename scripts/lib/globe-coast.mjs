import {createHash} from 'node:crypto';
import {sharedCalculationCore} from '../../src/document/temporal.js';
import {coordinateBounds} from '../../src/geometry/coordinate-bounds.js';
import {createBoundarySpatialIndex} from '../../src/geometry/boundary-spatial-index.js';
import {multiCoordinates,wrapPolygonGeometry} from '../../src/geometry/polygon-geometry-utils.js';
import {forEachRenderableBoundarySegment} from '../../src/geometry/geographic-boundary.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clip=(operation,...inputs)=>sharedCalculationCore.polygonOperation(operation,inputs,false);
const pointCount=polygon=>polygon.reduce((sum,ring)=>sum+ring.length,0);

function wrappedParts(polygon) {
  const [ring]=polygon;
  return ring.some(([x],i)=>i&&Math.abs(x-ring[i-1][0])>180)
    ?multiCoordinates(wrapPolygonGeometry({type:'Polygon',coordinates:polygon})):[polygon];
}

// Separate islands inside mainland bounding boxes. If no edge boxes can
// meet, the only possible intersection is containment in either direction.
function exteriorProbe(ring,bounds) {
  const index=createBoundarySpatialIndex(),starts=[],boxes=[];
  // Index blocks to keep memory proportional to the number of coast
  // fragments. Check individual edge bounds only in overlapping blocks.
  const stride=16;
  for(let i=0;i<ring.length-1;i+=stride){
    starts.push(i);
    boxes.push(coordinateBounds(ring.slice(i,i+stride+1)));
  }
  index.loadPacked(starts,boxes);
  function contains([x,y]){
    let inside=false;
    if(x<bounds[0]||x>bounds[2]||y<bounds[1]||y>bounds[3])return false;
    for(const first of index.query([x,y,bounds[2],y])){
      for(let j=first;j<Math.min(first+stride,ring.length-1);j++){
        const [u,v]=ring[j],[w,z]=ring[j+1];
        if((v>y)!==(z>y)&&x<u+(w-u)*(y-v)/(z-v))inside=!inside;
      }
    }
    return inside;
  }
  function touches(other,box){
    if(!index.query(box).length)return false;
    for(let i=0;i<other.length-1;i+=stride){
      const block=coordinateBounds(other.slice(i,i+stride+1));
      for(const first of index.query(block)){
        for(let j=first;j<Math.min(first+stride,ring.length-1);j++){
          const [u,v]=ring[j],[w,z]=ring[j+1];
          const l=Math.min(u,w),r=Math.max(u,w),b=Math.min(v,z),t=Math.max(v,z);
          if(l>block[2]||r<block[0]||b>block[3]||t<block[1])continue;
          for(let k=i;k<Math.min(i+stride,other.length-1);k++){
            const [x,y]=other[k],[a,c]=other[k+1];
            if(l<=Math.max(x,a)&&r>=Math.min(x,a)&&b<=Math.max(y,c)&&t>=Math.min(y,c))return true;
          }
        }
      }
    }
    return false;
  }
  return {contains,touches};
}

// Dissolve before cutting into stroke cells. Independent island groups need
// no common sweep. The native sweep queue holds at most 1M endpoints.
function dissolve(polygons) {
  const bounds=polygons.map(([ring])=>coordinateBounds(ring));
  const index=createBoundarySpatialIndex(),pending=new Set(polygons.keys()),out=[];
  index.loadPacked([...pending],bounds);
  const probes=new Map();
  function probe(i){
    if(!probes.has(i))probes.set(i,exteriorProbe(polygons[i][0],bounds[i]));
    return probes.get(i);
  }
  function mayMeet(i,j){
    if(polygons[i][0].length<polygons[j][0].length)[i,j]=[j,i];
    // For small pairs a common sweep costs less than building two indexes.
    if(polygons[i][0].length<1000)return true;
    const a=polygons[i][0],b=polygons[j][0];
    return probe(i).touches(b,bounds[j])||probe(i).contains(b[0])||probe(j).contains(a[0]);
  }
  for(const seed of pending){
    const group=new Set([seed]);
    pending.delete(seed);
    for(const i of group)for(const j of index.query(bounds[i])){
      if(pending.has(j)&&mayMeet(i,j)){pending.delete(j);group.add(j);}
    }
    if(group.size===1){out.push(polygons[seed]);continue;}
    const rows=Array.from(group,i=>polygons[i]).sort((a,b)=>b[0].length-a[0].length);
    let batch=[],points=0,limit=300000;
    for(const polygon of rows){
      const count=pointCount(polygon);
      if(points+count>limit){
        if(batch.length>1)batch=dissolveCell(batch);
        points=batch.reduce((sum,p)=>sum+pointCount(p),0);
        limit=480000;
        if(points+count>limit)throw Error('Connected land exceeds polygon sweep capacity: '+points+' + '+count+' in '+rows.length+' parts');
      }
      batch.push(polygon);points+=count;
    }
    out.push(...restoreBoundaryVertices(dissolveCell(batch),rows));
  }
  return out;
}

// Cut between representable microdegrees so no real north/south or east/west
// edge can coincide with a partition cut. Keep the source geometry immutable.
const size=10,offset=0.3141595;
const cell=value=>Math.floor((value-offset)/size);
const cut=index=>index*size+offset;
const isCut=(a,b)=>a===b&&Math.abs(a-cut(Math.round((a-offset)/size)))<1e-9;
function partition(polygon,add) {
  const [west,south,east,north]=coordinateBounds(polygon[0]);
  const x=cell(west+1e-10),y=cell(south+1e-10);
  const dx=Math.max(0,cell(east-1e-10)-x),dy=Math.max(0,cell(north-1e-10)-y);
  if(!dx&&!dy){add(x+','+y,polygon);return;}
  const vertical=dx>=dy;
  const at=cut(vertical?x+Math.ceil(dx/2):y+Math.ceil(dy/2));
  const box=(w,s,e,n)=>[[[[w,s],[e,s],[e,n],[w,n],[w,s]]]];
  const halves=vertical?[box(-181,-91,at,91),box(at,-91,181,91)]:
    [box(-181,-91,181,at),box(-181,at,181,91)];
  let split;
  const splitBoth=source=>halves.map(half=>clip('intersection',[source],half));
  try{split=splitBoth(polygon);}
  catch(error){
    if(error.code!=='PL-GEOMETRY-CALCULATION'||error.message!=='Unable to complete output ring')throw error;
    // Some canonical rational vertices coincide to floating-point precision.
    // Omit only zero-length display edges for both halves of this cut.
    // Keep all other vertices, the source ring, and the seam itself unchanged.
    const same=(a,b)=>Math.abs(a[0]-b[0])<=1e-12&&Math.abs(a[1]-b[1])<=1e-12;
    let removed=false;
    const stable=polygon.map(ring=>{
      const vertices=[];
      for(let i=0;i<ring.length-1;i++){
        if(vertices.length&&same(vertices.at(-1),ring[i]))removed=true;
        else vertices.push(ring[i]);
      }
      if(vertices.length>1&&same(vertices[0],vertices.at(-1))){vertices.pop();removed=true;}
      if(vertices.length<3)throw error;
      return [...vertices,vertices[0]];
    });
    if(!removed)throw error;
    split=splitBoth(stable);
  }
  for(const parts of split)for(const part of parts)partition(part,add);
}

// A planar union drops collinear vertices. They still control the shape
// after globe projection. Restore only source points on the final edge,
// never a nearby point from an interior border or another island.
function restoreBoundaryVertices(result,inputs) {
  const missing=new Map();
  for(const polygon of inputs)for(const ring of polygon)for(const p of ring)missing.set(p.join(','),p);
  for(const polygon of result)for(const ring of polygon)for(const p of ring)missing.delete(p.join(','));
  if(!missing.size)return result;
  const index=createBoundarySpatialIndex(),points=[...missing.values()];
  index.loadPacked(points,points.map(([x,y])=>[x,y,x,y]));
  return result.map(polygon=>polygon.map(ring=>{
    const vertices=[ring[0]];
    for(let i=1;i<ring.length;i++){
      const [x,y]=ring[i-1],[u,v]=ring[i],dx=u-x,dy=v-y;
      const onEdge=index.query([Math.min(x,u),Math.min(y,v),Math.max(x,u),Math.max(y,v)])
        .filter(([a,b])=>(a-x)*dy===(b-y)*dx);
      if(onEdge.length){
        onEdge.sort(([a,b],[c,d])=>(a-c)*dx+(b-d)*dy);
        for(const point of onEdge)vertices.push(point);
      }
      vertices.push(ring[i]);
    }
    return vertices;
  }));
}

function dissolveCell(polygons) {
  try{return clip('union',polygons);}
  catch(error){
    // Nearly coincident subdivisions can leave an open chain or a
    // missing segment in the sweep tree. Retry the entire display cell
    // on the same shared fine grid. Never omit a polygon or a failed cell.
    if(error.code!=='PL-GEOMETRY-CALCULATION'||!(
      error.message==='Unable to complete output ring'||error.message==='Unable to find segment in SweepLine tree'))throw error;
    return clip('union',polygons.map(p=>p.map(ring=>ring.map(point=>
      point.map(value=>Math.round(value*1e9)/1e9)))));
  }
}

// The native sweep may exceed its work budget even after coarse indexing:
// very dense overlaps produce far more events than source vertices. Split
// only the failed display cell, keeping the source polygons and stroke cell.
// Cutting between all source vertex coordinates ensures that a stroke on
// a split coordinate is artificial; discard that stroke, not its land.
const capacityErrors=new Set(['Polygon sweep segment limit exceeded','Polygon endpoint queue size too big','Output ring exceeds segment limit']);
export function coastCellSegments(polygons,union=dissolveCell) {
  const segments=[];
  function emit(pieces,seams) {
    if(!pieces.length)return;
    let merged;
    try{merged=restoreBoundaryVertices(union(pieces),pieces);}
    catch(error){
      if(error.code!=='PL-GEOMETRY-CALCULATION'||!capacityErrors.has(error.message)||seams.length>=16)throw error;
      const box=pieces.reduce((bounds,[ring])=>{
        const [w,s,e,n]=coordinateBounds(ring);
        return [Math.min(w,bounds[0]),Math.min(s,bounds[1]),Math.max(e,bounds[2]),Math.max(n,bounds[3])];
      },[Infinity,Infinity,-Infinity,-Infinity]);
      const axis=box[2]-box[0]>=box[3]-box[1]?0:1;
      const span=box[axis+2]-box[axis];
      if(!(span>1e-8))throw error;
      // Use a half-microdegree cut, avoiding vertices including off-grid
      // intersections made by earlier splits. Reject near-equal coordinates
      // as well so rounding in the existing union retry cannot create a seam.
      const mid=Math.floor((box[axis]+span/2)*1e6)/1e6+0.5e-6;
      const vertices=new Set();
      for(const p of pieces)for(const r of p)for(const v of r)vertices.add(Math.floor(v[axis]*1e6));
      let edge;
      for(let i=0;i<64;i++){
        const step=i===0?0:(i%2?1:-1)*Math.ceil(i/2);
        const candidate=mid+step*1e-6;
        if(candidate>box[axis]+span/4&&candidate<box[axis+2]-span/4&&!vertices.has(Math.floor(candidate*1e6))){
          edge=candidate;
          break;
        }
      }
      if(edge===undefined)throw error;
      function half(min,max) {
        const w=axis===0?min:-181, e=axis===0?max:181;
        const s=axis===1?min:-91, n=axis===1?max:91;
        return [[[[w,s],[e,s],[e,n],[w,n],[w,s]]]];
      }
      const below=[],above=[];
      const lower=half(-181,edge),upper=half(edge,181);
      for(const p of pieces){
        const b=coordinateBounds(p[0]);
        if(b[axis+2]<edge)below.push(p);
        else if(b[axis]>edge)above.push(p);
        else{
          below.push(...restoreBoundaryVertices(clip('intersection',[p],lower),[p]));
          above.push(...restoreBoundaryVertices(clip('intersection',[p],upper),[p]));
        }
      }
      const next=[...seams,[axis,edge]];
      emit(below,next);emit(above,next);
      return;
    }
    for(const [ring] of merged)forEachRenderableBoundarySegment({type:'LineString',coordinates:ring},([a,b])=>{
      if(!isCut(a[0],b[0])&&!isCut(a[1],b[1])&&!seams.some(([axis,edge])=>Math.abs(a[axis]-edge)<1e-9&&Math.abs(b[axis]-edge)<1e-9))
        segments.push([a,b]);
    });
  }
  emit(polygons,[]);
  return segments;
}


// Only the pinned current view supplies replacement seashores. Countries
// disappearing in the past must not erase their land. Use the existing
// physical mask for unrepresented components and enclosed inland gaps.
export function alignGlobeLand(geometry,features) {
  const polygons=features.flatMap(({geometry})=>multiCoordinates(geometry).flatMap(wrappedParts));
  if(!polygons.length)return geometry;
  // A country can span a lake. Keep the substrate's own enclosed water,
  // after dissolving enclaves, independently of political boundaries.
  const original=multiCoordinates(geometry).flatMap(wrappedParts);
  const water=dissolve(original).flatMap(p=>p.slice(1).map(r=>[r]));
  const waterIndex=createBoundarySpatialIndex();
  waterIndex.loadPacked(water,water.map(([ring])=>coordinateBounds(ring)));
  const current=dissolve(polygons).flatMap(([ring])=>{
    const lakes=waterIndex.query(coordinateBounds(ring));
    return lakes.length?restoreBoundaryVertices(clip('difference',[[ring]],lakes),[[ring],...lakes]):[[ring]];
  });
  const pieces=[];
  for(const polygon of current){
    if(polygon[0].length>1000)partition(polygon,(_,part)=>pieces.push(part));
    else pieces.push(polygon);
  }
  const index=createBoundarySpatialIndex();
  // A small island often lies in the bounding box of a very long mainland
  // coast. Test the best matching local footprint before those coast pieces.
  const boxes=pieces.map(([ring])=>coordinateBounds(ring));
  index.loadPacked([...pieces.keys()],boxes);
  const unassigned=original.filter(polygon=>{
    const bounds=coordinateBounds(polygon[0]);
    const distance=i=>boxes[i].reduce((sum,value,k)=>sum+Math.abs(value-bounds[k]),0);
    const candidates=index.query(bounds).sort((a,b)=>distance(a)-distance(b));
    return !candidates.some(i=>clip('intersection',[polygon],[pieces[i]]).length);
  });
  return {type:'MultiPolygon',coordinates:[...current,...unassigned]};
}

export function createGlobeCoasts(shared, reuse, {maxGroupSegments=250000,maxRingPoints=500000}={}) {
  const parts=new Map(),rings=new Map(),results=new Map();
  // Parts from obsolete editions are reproducible; only keep the current view.
  // Ring and shared-coast caches have a point/segment budget, not a count of
  // cells, since one detailed mainland can be far larger than many islands.
  const groupWeight=group=>Array.isArray(group)?group.length:group.segments.length;
  let groupSegments=shared?[...shared.groups.values()].reduce((n,g)=>n+groupWeight(g),0):0,ringPoints=0;
  function trimGroups(){
    if(!shared)return;
    while(groupSegments>maxGroupSegments&&shared.groups.size){
      const [key,group]=shared.groups.entries().next().value;
      shared.groups.delete(key);groupSegments-=groupWeight(group);
    }
  }
  function rememberGroup(key,group){
    if(!shared||!group)return;
    const prior=shared.groups.get(key);
    if(prior){groupSegments-=groupWeight(prior);shared.groups.delete(key);}
    if(groupWeight(group)>maxGroupSegments){trimGroups();return;}
    shared.groups.set(key,group);groupSegments+=groupWeight(group);trimGroups();
  }
  const weight=pieces=>pieces.reduce((n,{part})=>n+pointCount(part),0);
  function rememberRing(hash,pieces){
    const n=weight(pieces);if(n>maxRingPoints)return;
    rings.set(hash,pieces);ringPoints+=n;
    while(ringPoints>maxRingPoints){
      const [key,old]=rings.entries().next().value;
      rings.delete(key);ringPoints-=weight(old);
    }
  }
  function pruneParts(land,extra){
    const active=new Set(extra.map(f=>f.outline?.revision??f.asset.contentSha256));
    if(land)active.add('land:'+land.sha256);
    for(const key of parts.keys())if(!active.has(key))parts.delete(key);
  }
  trimGroups();
  function index(key,geometry,neutral=false) {
    if(parts.has(key))return parts.get(key);
    const inputs=[key,neutral];
    const cached=reuse?.get('coast-parts',inputs);
    if(cached){parts.set(key,cached);return cached;}
    const cells=new Map();
    const polygons=multiCoordinates(geometry);
    for(const [ring] of neutral?dissolve(polygons):polygons){
      const hash=digest(ring);
      let pieces=rings.get(hash);
      if(pieces){rings.delete(hash);rings.set(hash,pieces);}
      else{
        pieces=[];
        for(const poly of wrappedParts([ring])){
          const ids=[],parts=[];
          partition(poly,(id,part)=>{ids.push(id);parts.push(part);});
          const aligned=parts[0]===poly?parts:restoreBoundaryVertices(parts,[poly]);
          aligned.forEach((part,i)=>pieces.push({id:ids[i],part,hash:digest(part)}));
        }
        rememberRing(hash,pieces);
      }
      for(const {id,part,hash:piece} of pieces){
        if(!cells.has(id))cells.set(id,new Map());
        cells.get(id).set(piece,part);
      }
    }
    reuse?.put('coast-parts',inputs,cells);
    parts.set(key,cells);
    return cells;
  }
  // Memoize only the build-time result identity. The caller emits the
  // regular solid stroke packets and owns all retained display buffers.
  return function select(land,features,emit) {
    // Reuse the ordered cell membership of unchanged historical views.
    // Owner numbers are assigned by this build, never persisted across views.
    const extra=features.filter(feature=>!land?.included?.has(feature.outline?.revision??feature.asset.contentSha256));
    const viewKey=shared&&reuse&&digest([land?.sha256,!land?.included,extra.map(f=>f.outline?.revision??f.asset.contentSha256)]);
    const prior=viewKey&&reuse.get('coast-view',viewKey);
    if(prior){
      const ready=new Map();
      for(const [id,input] of prior){
        if(!results.has(input)){
          const group=shared.groups.get(input)??reuse.get('coast-group',input);
          if(group===undefined)break;
          rememberGroup(input,group);
          results.set(input,group?emit(id,group.segments,group):null);
        }
        ready.set(id,results.get(input));
      }
      if(ready.size===prior.length){pruneParts(land,extra);return new Map([...ready].filter(([,row])=>row));}
    }
    const cells=new Map();
    const include=source=>{
      for(const [id,pieces] of source){
        if(!cells.has(id))cells.set(id,new Map());
        const target=cells.get(id);
        for(const [hash,part] of pieces)target.set(hash,part);
      }
    };
    if(land)include(index('land:'+land.sha256,land.geometry,!land.included));
    for(const feature of extra)
      include(index(feature.outline?.revision??feature.asset.contentSha256,feature.geometry));
    const active=new Map(),membership=[];
    for(const [id,pieces] of cells){
      const input=digest([id,...[...pieces.keys()].sort()]);
      if(viewKey)membership.push([id,input]);
      if(!results.has(input)){
        let group=shared?.groups.get(input);
        if(group===undefined&&reuse)group=reuse.get('coast-group',input);
        const segments=[];
        if(group===undefined){
          const inputPolygons=[...pieces.values()];
          for(const segment of coastCellSegments(inputPolygons))segments.push(segment);
          if(segments.length&&shared){
            group=shared.prepare(id,segments);
          }
          reuse?.put('coast-group',input,group??null);
        }
        rememberGroup(input,group);
        results.set(input,group||segments.length?emit(id,segments,group):null);
      }
      const result=results.get(input);
      if(result)active.set(id,result);
    }
    if(viewKey)reuse.put('coast-view',viewKey,membership);
    pruneParts(land,extra);
    return active;
  };
}
