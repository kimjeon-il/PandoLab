import {containsSourcePoint,junctionKey,ringOrientation} from './globe-face-triangulation.mjs';
import {createHash} from 'node:crypto';
import {outlineCoordinates} from '../../src/geometry/face-outline.js';
import {globeFeatureBounds} from '../../src/geometry/coordinate-bounds.js';

function area(ring){
  const [x,y]=ring[0];
  let sum=0;
  for(let i=1;i<ring.length;i++){
    const a=ring[i-1],b=ring[i];
    sum+=(a[0]-x)*(b[1]-y)-(a[1]-y)*(b[0]-x);
  }
  return sum;
}
function inside(ring,[x,y]){
  let hit=false;
  for(let i=1;i<ring.length;i++){
    const [a,b]=ring[i-1],[c,d]=ring[i];
    if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)hit=!hit;
  }
  return hit;
}

export function createFaceOutlines(data,links){
  const slices=new Map();
  const arcs=[],paths=[],positions=new Map(),cache=new Map(),endpoints=new Map(),components=new Map();
  function component(ring){
    const key=ring.join(',');
    if(!components.has(key)){
      const points=outlineCoordinates([[ring]],arcs)[0][0];
      const signed=area(points),magnitude=Math.abs(signed);
      // A thin island can reverse winding after projection to double precision.
      const size=magnitude>1e-8?signed:Math.max(magnitude,Number.MIN_VALUE)*
        ringOrientation(outlineCoordinates([[ring]],paths)[0][0]);
      const box=size>0?globeFeatureBounds({type:'LineString',coordinates:points}).flat():null;
      components.set(key,{points,size,box});
    }
    return components.get(key);
  }
  function index(path){
    if(!positions.has(path)){
      const n=arcs.push(path.map(p=>p.xy));
      paths.push(path);
      positions.set(path,n);
      endpoints.set(n,[junctionKey(path[0]),junctionKey(path.at(-1))]);
    }
    return positions.get(path);
  }
  function outline({faces,day}){
    const included=new Set(faces),edges=[],hash=createHash('sha256');
    for(const face of faces)for(const id of data.sides.get(face)){
      const {left,right}=data.arcs.get(id);
      if(included.has(left)&&included.has(right))continue;
      const sign=left===face?1:-1;
      const version=data.arcBytes(id,day);
      const runs=version===data.arcBytes(id)?links?.get(id):links?.get(version);
      if(!runs){
        edges.push(sign*index(data.arcPath(id,day)));
      }else{
        for(let i=0;i<runs.length;i++){
          const [source,a,b]=runs[sign>0?i:runs.length-1-i];
          const lo=Math.min(a,b),hi=Math.max(a,b),key=source+':'+lo+':'+hi;
          if(!slices.has(key)){
            const path=data.arcPath(source);
            slices.set(key,index(lo===0&&hi===path.length-1?path:path.slice(lo,hi+1)));
          }
          edges.push(sign*(a<b?1:-1)*slices.get(key));
        }
      }
      hash.update(String(sign)+':'+data.arcBytes(id,day)+';');
    }
    const revision=hash.digest('hex');
    if(cache.has(revision))return cache.get(revision);
    // Different dated faces can share a run without sharing an arc ID.
    // Cancel one opposite use at a time before tracing rings. The signed
    // index names the exact same source path, never a rounded coordinate.
    const pending=new Map();
    for(const [i,ref] of edges.entries()){
      const opposite=pending.get(-ref);
      if(opposite?.length){
        edges[opposite.pop()]=0;
        edges[i]=0;
      }else{
        if(!pending.has(ref))pending.set(ref,[]);
        pending.get(ref).push(i);
      }
    }
    const outgoing=new Map(),rings=[];
    const endpoint=(ref,end)=>endpoints.get(Math.abs(ref))[ref>0?end:1-end];
    for(const ref of edges){
      if(!ref)continue;
      const key=endpoint(ref,0);
      if(!outgoing.has(key))outgoing.set(key,[]);
      outgoing.get(key).push(ref);
    }
    // Split closed walks at repeated junctions so point contacts do not
    // fuse islands or turn a touching hole into a self-intersecting ring.
    for(const start of outgoing.keys()){
      let at=start;
      const seen=new Map(),walk=[];
      while(outgoing.get(at)?.length){
        seen.set(at,walk.length);
        const ref=outgoing.get(at).pop();
        walk.push(ref);
        at=endpoint(ref,1);
        if(seen.has(at)){
          const ring=walk.splice(seen.get(at));
          for(const edge of ring)seen.delete(endpoint(edge,0));
          rings.push(ring);
        }
      }
      if(walk.length)throw Error('Open territorial outline at '+at+' on '+day);
    }
    const shells=[],holes=[];
    for(const ring of rings){
      const part=component(ring);
      if(part.size>0)shells.push({...part,refs:[ring],rings:[part.points]});
      if(part.size<0)holes.push({points:part.points,ring});
    }
    shells.sort((a,b)=>a.size-b.size);
    for(const {points,ring} of holes){
      let shell=shells.find(s=>inside(s.points,points[0]))??
        shells.find(s=>points.some(p=>inside(s.points,p)));
      if(!shell){
        const hole=outlineCoordinates([[ring]],paths)[0][0];
        shell=shells.find(s=>{
          const outer=outlineCoordinates([[s.refs[0]]],paths)[0][0];
          return hole.some(p=>containsSourcePoint(outer,p));
        });
      }
      if(!shell)throw Error('Uncontained territorial hole on '+day+' ('+points.length+' vertices, starting '+JSON.stringify(points.slice(0,3))+')');
      shell.refs.push(ring);
      shell.rings.push(points);
    }
    if(!shells.length)throw Error('Empty territorial outline on '+day);
    const polygons=shells.map(s=>s.refs);
    const offsets=new Map();
    let offset=0;
    for(const polygon of polygons)for(const ring of polygon)for(const ref of ring){
      const count=arcs[Math.abs(ref)-1].length-1;
      offsets.set(ref,{offset,count});
      offset+=count;
    }
    const result={world:true,revision,polygons,offsets,bounds:shells.map(s=>s.box),
      geometry:{type:'MultiPolygon',coordinates:shells.map(s=>s.rings)}};
    cache.set(revision,result);
    return result;
  }
  return {arcs,outline};
}
