import {junctionKey,ringOrientation} from './globe-face-triangulation.mjs';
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

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const patchDigest=patch=>patch?digest(patch):undefined;
function remap(polygons,slot){
  return polygons.map(p=>p.map(r=>r.map(ref=>{
    const index=slot(Math.abs(ref));
    if(!index)throw Error('Missing signed outline edge');
    return Math.sign(ref)*index;
  })));
}
export function createFaceOutlines(data,links){
  const memo=data.outlineMemo;
  const slices=new Map();
  const arcs=[],paths=[],positions=new Map(),cache=new Map(),endpoints=new Map(),components=new Map();
  // Only reviewed display outlines are reassembled. The rational source
  // junctions, face meshes and ownership chains remain untouched.
  function repair(shells,record){
    if(!data.outlineRepairs&&!record)return;
    const input={type:'MultiPolygon',coordinates:shells.map(s=>s.rings)};
    const key=digest(input);
    if(record)record.before=key;
    const patch=data.outlineRepairs?.[key];
    if(!patch)return;
    if(!patch.remove.length||patch.remove.some((n,i)=>!Number.isInteger(n)||n<0||n>=shells.length||
      i&&n<=patch.remove[i-1]))throw Error('Invalid outline repair selection');
    const points=[];
    for(const i of patch.remove)for(const ring of shells[i].rings)
      for(let j=0;j<ring.length-1;j++)points.push(ring[j]);
    for(const i of [...patch.remove].reverse())shells.splice(i,1);
    for(const polygon of patch.append){
      const refs=[],rings=[];
      for(const spans of polygon){
        const ring=[];
        for(const span of spans){
          const [a,b]=span;
          if(span.length===3&&span[2]===null&&Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a)<=180&&Math.abs(b)<=90)
            ring.push([a,b]);
          else if(span.length===2&&Number.isInteger(a)&&Number.isInteger(b)&&a>=0&&a<=b&&b<points.length)
            for(let j=a;j<=b;j++)ring.push(points[j]);
          else throw Error('Invalid outline repair span');
        }
        if(ring.length<3)throw Error('Incomplete outline repair');
        ring.push(ring[0]);
        refs.push([arcs.push(ring)]);
        // Derived rings are output only. Reserve their indices in both
        // parallel tables so later source runs still share one signed ID.
        paths.push(null);
        rings.push(ring);
      }
      shells.push({refs,rings,box:globeFeatureBounds({type:'LineString',coordinates:rings[0]}).flat()});
    }
    if(!shells.length)throw Error('Empty repaired outline');
    return patchDigest(patch);
  }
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
    const parts=memo?[]:null;
    const included=new Set(faces),edges=[],hash=createHash('sha256');
    for(const face of faces)for(const id of data.sides.get(face)){
      const {left,right}=data.arcs.get(id);
      if(included.has(left)&&included.has(right))continue;
      const sign=left===face?1:-1;
      const runs=links?.get(id);
      if(!runs||data.arcBytes(id,day)!==data.arcBytes(id)){
        edges.push(sign*index(data.arcPath(id,day)));
      }else{
        for(let i=0;i<runs.length;i++){
          const [source,a,b]=runs[sign>0?i:runs.length-1-i];
          if(memo)parts.push([edges.length,data.arcBytes(source),a,b]);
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
    // The global signed indices depend on binding order. Store indices into
    // this outline's own ordered edges, with separate slots for repair rings.
    let inputKey,local,slots;
    if(memo){
      local=new Map();slots=[0];
      const refs=edges.map(ref=>{
        const n=Math.abs(ref);
        if(!local.has(n)){local.set(n,slots.length);slots.push(n);}
        return Math.sign(ref)*local.get(n);
      });
      inputKey=digest([revision,parts,refs]);
      const saved=memo.reuse.get('analytic-signed-outline',inputKey);
      if(saved&&saved.correction===patchDigest(data.outlineRepairs?.[saved.before])){
        for(const ring of saved.extra){slots.push(arcs.push(ring));paths.push(null);}
        const polygons=remap(saved.polygons,index=>slots[index]);
        const result={world:true,revision:saved.revision,polygons,bounds:saved.bounds,
          get geometry(){return {type:'MultiPolygon',coordinates:outlineCoordinates(polygons,arcs)};}};
        memo.verified.set(result.revision,saved);
        cache.set(revision,result);
        return result;
      }
    }
    const outgoing=new Map(),rings=[];
    const endpoint=(ref,end)=>endpoints.get(Math.abs(ref))[ref>0?end:1-end];
    for(const ref of edges){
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
      const shell=shells.find(s=>inside(s.points,points[0]))??
        shells.find(s=>points.some(p=>inside(s.points,p)));
      if(!shell)throw Error('Uncontained territorial hole on '+day+' ('+points.length+' vertices, starting '+JSON.stringify(points.slice(0,3))+')');
      shell.refs.push(ring);
      shell.rings.push(points);
    }
    if(!shells.length)throw Error('Empty territorial outline on '+day);
    const beforeRepair=arcs.length,record=memo?{}:null;
    const correction=repair(shells,record);
    const polygons=shells.map(s=>s.refs);
    const offsets=new Map();
    let offset=0;
    for(const polygon of polygons)for(const ring of polygon)for(const ref of ring){
      const count=arcs[Math.abs(ref)-1].length-1;
      offsets.set(ref,{offset,count});
      offset+=count;
    }
    const result={world:true,revision:correction?revision+'-'+correction:revision,polygons,offsets,bounds:shells.map(s=>s.box),
      geometry:{type:'MultiPolygon',coordinates:shells.map(s=>s.rings)}};
    if(memo){
      const extra=arcs.slice(beforeRepair);
      const relative=remap(polygons,n=>n>beforeRepair?slots.length+n-beforeRepair-1:local.get(n));
      memo.pending.set(result.revision,{inputKey,before:record.before,correction,revision:result.revision,polygons:relative,extra,bounds:result.bounds});
    }
    cache.set(revision,result);
    return result;
  }
  return {arcs,outline};
}
