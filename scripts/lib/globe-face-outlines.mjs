import {junctionKey,ringOrientation} from './globe-face-triangulation.mjs';
import {facePeriods} from './globe-face-periods.mjs';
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

// The review uses indices in the selected polygons, omitting the duplicate
// closing vertex of each ring. Keep one validation and decoding path for
// both the original binding and the candidate built during normalization.
function selectedVertices(polygons,remove){
  if(!remove.length||remove.some((n,i)=>!Number.isInteger(n)||n<0||n>=polygons.length||
    i&&n<=remove[i-1]))throw Error('Invalid outline repair selection');
  const points=[];
  for(const i of remove)for(const ring of polygons[i])
    for(let j=0;j<ring.length-1;j++)points.push(ring[j]);
  return points;
}
function reviewedPolygons(points,append){
  return append.map(polygon=>polygon.map(spans=>{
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
    return ring;
  }));
}
function approvedDigest(polygons,patch,points){
  const removed=new Set(patch.remove);
  const retained=polygons.filter((_,i)=>!removed.has(i));
  const result=retained.concat(reviewedPolygons(points,patch.append));
  if(!result.length)throw Error('Empty repaired outline');
  return digest({type:'MultiPolygon',coordinates:result});
}
// A literal can be represented by a source vertex only if its exact
// rational value agrees. A matching display coordinate is insufficient.
function compactReview(patch,points,pointSource){
  const required=new Map();
  for(const polygon of patch.append)for(const ring of polygon)for(const span of ring)
    if(span.length===3)required.set(span[0]+','+span[1],null);
  if(!required.size)return patch;
  for(const [i,p] of points.entries()){
    const key=p.join(',');
    if(!required.has(key))continue;
    const raw=pointSource.get(p);
    if(!raw||junctionKey({raw})!==junctionKey({raw:p}))continue;
    const prior=required.get(key);
    if(prior===null)required.set(key,i);
    else required.set(key,-1);
  }
  const append=patch.append.map(polygon=>polygon.map(ring=>{
    const next=[];
    for(const span of ring){
      const [x,y]=span;
      const slot=span.length===3?required.get(x+','+y):null;
      if(span.length===3&&(slot===null||slot<0)){next.push(span);continue;}
      const [a,b]=span.length===3?[slot,slot]:span;
      const last=next.at(-1);
      if(last?.length===2&&last[1]+1===a)last[1]=b;
      else next.push([a,b]);
    }
    return next;
  }));
  return {...patch,append};
}

// An accepted ring can contain only literal vertices. Replaying that ring
// would hide an unrelated edit, even if its output digest still matched.
// Require the same directed source segments before rebinding such a review.
function sameSourceWalk(a,b,sources){
  const keys=new WeakMap(),counts=new Map();
  function key(point){
    if(!keys.has(point)){
      const raw=sources.get(point);
      if(!raw)throw Error('Missing exact outline source');
      keys.set(point,junctionKey({raw}));
    }
    return keys.get(point);
  }
  for(const [shape,sign] of [[a,1],[b,-1]])for(const polygon of shape.coordinates)for(const ring of polygon){
    let from=key(ring[0]);
    for(let i=1;i<ring.length;i++){
      const to=key(ring[i]),step=from+';'+to;
      const n=(counts.get(step)??0)+sign;
      if(n)counts.set(step,n);else counts.delete(step);
      from=to;
    }
  }
  return !counts.size;
}

// Run explicitly on the complete immutable editions. A partial owner
// selection cannot establish whether another date still needs a review.
export function planOutlineAbsorption(data,revised=data){
  const original=data.outlineRepairs??{},repairs={},bindings=new Map(),proven=new Set();
  const summary={total:Object.keys(original).length,periods:0,active:0,unused:0,absorbed:0,
    retained:0,compacted:0,reasons:{},held:[]};
  const raw=data=>createFaceOutlines({...data,outlineRepairs:null},new Map(data.shared.links)).outline;
  const pointSource=new WeakMap();
  for(const edition of new Set([data,revised]))
    for(const {xy,raw} of edition.topology?.points??[])pointSource.set(xy,raw);
  const periodIndex=facePeriods(data),next=revised===data?periodIndex:facePeriods(revised);
  const literalCount=patch=>patch.append.reduce((count,poly)=>count+poly.reduce((n,ring)=>
    n+ring.reduce((k,span)=>k+Number(span.length===3),0),0),0);
  const approved=new Map(),compact=new Map(),needed=new Set();
  function conflict(owner,from,to,prior,candidate,cause){
    const error=Error('Outline changed outside its approval '+owner+' '+from+' '+to,{cause});
    error.owner=owner;error.from=from;error.to=to;
    error.affectedFaces=[...new Set([...(prior?.faces??[]),...(candidate?.faces??[])])];
    throw error;
  }
  // Release the temporary ring and junction caches between owners. Retain
  // only the verified content keys for repeated and adjacent periods.
  for(const owner of new Set([...periodIndex.keys(),...next.keys()])){
    const input=periodIndex.get(owner)??[],output=next.get(owner)??[];
    const before=raw(data),after=revised===data?before:raw(revised);
    let i=0,j=0,leftDay,rightDay;
    while(i<input.length||j<output.length){
      const a=input[i],b=output[j],first=a?.from??b.from,last=a?.to??b.to;
      if(!a||!b||(leftDay??a.from)!==(rightDay??b.from))conflict(owner,first,last,a,b);
      const from=leftDay??a.from,to=a.to<b.to?a.to:b.to;
      const left=before({faces:a.faces,day:from});
      let right=left;
      if(after!==before)try{
        right=after({faces:b.faces,day:from});
      }catch(error){conflict(owner,from,to,a,b,error);}
      const key=left.before,patch=original[key],source=right.before;
      summary.periods++;
      if(patch&&!approved.has(key)){
        const polys=left.geometry.coordinates;
        approved.set(key,approvedDigest(polys,patch,selectedVertices(polys,patch.remove)));
      }
      const expected=approved.get(key)??key;
      if(bindings.has(source)&&bindings.get(source)!==expected)conflict(owner,from,to,a,b);
      bindings.set(source,expected);
      if(source===expected){
        if(patch)proven.add(key);
      }else{
        if(!patch)conflict(owner,from,to,a,b);
        if(key!==source){
          let equal;
          try{equal=sameSourceWalk(left.geometry,right.geometry,pointSource);}
          catch(error){conflict(owner,from,to,a,b,error);}
          if(!equal)conflict(owner,from,to,a,b);
        }
        needed.add(key);
        const polys=right.geometry.coordinates;
        let candidate=compact.get(source);
        if(!candidate){
          try{
            const points=selectedVertices(polys,patch.remove);
            candidate=compactReview(patch,points,pointSource);
            if(approvedDigest(polys,candidate,points)!==expected)throw Error('Reassembled outline differs');
          }catch(error){conflict(owner,from,to,a,b,error);}
          compact.set(source,candidate);
          repairs[source]=candidate;
          if(literalCount(candidate)<literalCount(patch))summary.compacted++;
          const reason=!candidate.append.length?'removed-polygon':
            literalCount(candidate)?'unresolved-source-vertex':'changed-ring';
          summary.reasons[reason]=(summary.reasons[reason]??0)+1;
        }
        summary.held.push({owner,from,to,source});
      }
      const following=a.to===b.to?null:new Date(Date.parse(to)+86400000).toISOString().slice(0,10);
      leftDay=a.to===to?null:following;
      rightDay=b.to===to?null:following;
      if(a.to===to)i++;
      if(b.to===to)j++;
    }
  }
  summary.active=approved.size;
  summary.unused=summary.total-summary.active;
  summary.absorbed=[...proven].filter(key=>!needed.has(key)).length;
  summary.retained=compact.size;
  return {repairs,summary};
}

export function createFaceOutlines(data,links){
  const slices=new Map();
  const arcs=[],paths=[],positions=new Map(),cache=new Map(),endpoints=new Map(),components=new Map();
  // Only reviewed display outlines are reassembled. The rational source
  // junctions, face meshes and ownership chains remain untouched.
  function repair(shells,record){
    const input={type:'MultiPolygon',coordinates:shells.map(s=>s.rings)};
    const key=digest(input);
    if(record)record.before=key;
    const patch=data.outlineRepairs?.[key];
    if(!patch)return;
    const points=selectedVertices(input.coordinates,patch.remove);
    for(const i of [...patch.remove].reverse())shells.splice(i,1);
    for(const rings of reviewedPolygons(points,patch.append)){
      const refs=[];
      for(const ring of rings){
        refs.push([arcs.push(ring)]);
        // Derived rings are output only. Reserve their indices in both
        // parallel tables so later source runs still share one signed ID.
        paths.push(null);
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
    const record={};
    const correction=repair(shells,record);
    const polygons=shells.map(s=>s.refs);
    const offsets=new Map();
    let offset=0;
    for(const polygon of polygons)for(const ring of polygon)for(const ref of ring){
      const count=arcs[Math.abs(ref)-1].length-1;
      offsets.set(ref,{offset,count});
      offset+=count;
    }
    const result={world:true,before:record.before,revision:correction?revision+'-'+correction:revision,polygons,offsets,bounds:shells.map(s=>s.box),
      geometry:{type:'MultiPolygon',coordinates:shells.map(s=>s.rings)}};
    cache.set(revision,result);
    return result;
  }
  return {arcs,outline};
}
