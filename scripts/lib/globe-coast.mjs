import {createHash} from 'node:crypto';
import {sharedCalculationCore} from '../../src/document/temporal.js';
import {coordinateBounds} from '../../src/geometry/coordinate-bounds.js';
import {multiCoordinates,wrapPolygonGeometry} from '../../src/geometry/polygon-geometry-utils.js';
import {forEachRenderableBoundarySegment} from '../../src/geometry/geographic-boundary.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clip=(operation,...inputs)=>sharedCalculationCore.polygonOperation(operation,inputs,false);

// A coast is the outside of the visible land union. Dissolve the neutral
// substrate before partitioning it so enclosed seas spanning partitions
// cannot become coastline. The kernel limits each sweep to 1M endpoints.
function substrate(polygons) {
  const batches=[];
  let batch=[],points=0;
  for(const [ring] of polygons){
    if(batch.length&&points+ring.length>300000){
      batches.push(clip('union',batch));batch=[];points=0;
    }
    batch.push([ring]);points+=ring.length;
  }
  if(!batches.length)return batch.length>1?clip('union',batch):batch;
  return clip('union',...batches,clip('union',batch));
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
  for(const half of halves)for(const part of clip('intersection',[polygon],half))partition(part,add);
}

function dissolveCell(polygons) {
  try{return clip('union',polygons);}
  catch(error){
    // Nearly coincident subdivisions can leave an open chain in the
    // sweep. Retry the entire cell on a common grid 1000 times finer
    // than the stroke encoding. Never omit a polygon or a failed cell.
    if(error.code!=='PL-GEOMETRY-CALCULATION'||error.message!=='Unable to complete output ring')throw error;
    return clip('union',polygons.map(p=>p.map(ring=>ring.map(point=>
      point.map(value=>Math.round(value*1e9)/1e9)))));
  }
}

export function createGlobeCoasts() {
  const parts=new Map(),rings=new Map(),results=new Map();
  function index(key,geometry,neutral=false) {
    if(parts.has(key))return parts.get(key);
    const cells=new Map();
    const polygons=multiCoordinates(geometry);
    for(const [ring] of neutral?substrate(polygons):polygons){
      const hash=digest(ring);
      if(!rings.has(hash)){
        const pieces=[];
        const wrapped=ring.some(([x],i)=>i&&Math.abs(x-ring[i-1][0])>180)?
          multiCoordinates(wrapPolygonGeometry({type:'Polygon',coordinates:[ring]})):[[ring]];
        for(const poly of wrapped)partition(poly,(id,part)=>pieces.push({id,part,hash:digest(part)}));
        rings.set(hash,pieces);
      }
      for(const {id,part,hash:piece} of rings.get(hash)){
        if(!cells.has(id))cells.set(id,new Map());
        cells.get(id).set(piece,part);
      }
    }
    parts.set(key,cells);
    return cells;
  }
  // Memoize only the build-time result identity. The caller emits the
  // regular solid stroke packets and owns all retained display buffers.
  return function select(land,features,emit) {
    const cells=new Map();
    const include=source=>{
      for(const [id,pieces] of source){
        if(!cells.has(id))cells.set(id,new Map());
        const target=cells.get(id);
        for(const [hash,part] of pieces)target.set(hash,part);
      }
    };
    if(land)include(index('land:'+land.sha256,land.geometry,true));
    for(const feature of features)include(index(feature.asset.contentSha256,feature.geometry));
    const active=new Map();
    for(const [id,pieces] of cells){
      const input=digest([...pieces.keys()].sort());
      if(!results.has(input)){
        const segments=[];
        const union=dissolveCell([...pieces.values()]);
        for(const [ring] of union)forEachRenderableBoundarySegment({type:'LineString',coordinates:ring},([a,b])=>{
          if(!isCut(a[0],b[0])&&!isCut(a[1],b[1]))segments.push([a,b]);
        });
        results.set(input,segments.length?emit(id,segments):null);
      }
      const result=results.get(input);
      if(result)active.set(id,result);
    }
    return active;
  };
}
