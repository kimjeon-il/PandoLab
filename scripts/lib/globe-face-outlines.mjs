import {containsSourcePoint,junctionKey,ringOrientation,turn} from './globe-face-triangulation.mjs';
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

// Only rebuild rings with a witnessed defect in the binary64 projection.
// A normal point contact between separate rings is legal.
function hasDisplayConflict(input){
  const segments=[];
  const repeated=new Map();
  for(const ring of input){
    const seen=new Set(),common=new Map();
    let last;
    for(let i=0;i<ring.length;i++){
      const p=ring[i],xy=p.xy;
      if(last&&last.xy[0]===xy[0]&&last.xy[1]===xy[1])continue;
      if(i&&last){
        const a=last,b={xy,raw:xy};
        segments.push({a,b,ring,x:Math.min(a.xy[0],xy[0]),u:Math.max(a.xy[0],xy[0]),
          y:Math.min(a.xy[1],xy[1]),v:Math.max(a.xy[1],xy[1])});
      }
      last={xy,raw:xy};
      if(i<ring.length-1){
        const key=xy.join(',');
        if(seen.has(key)){
          if(key===ring[0].xy.join(',')&&ring.slice(i).every(p=>p.xy.join(',')===key))continue;
          return true;
        }
        const prior=repeated.get(key);
        if(prior){
          for(const [other,q] of prior){
            const mismatch=junctionKey(p)!==junctionKey(q);
            if(common.has(other)&&(mismatch||common.get(other)))return true;
            common.set(other,mismatch);
          }
          prior.push([ring,p]);
        }else repeated.set(key,[[ring,p]]);
        seen.add(key);
      }
    }
    if(seen.size<3)return true;
  }
  const eq=(a,b)=>a.xy[0]===b.xy[0]&&a.xy[1]===b.xy[1];
  segments.sort((a,b)=>a.x-b.x);
  for(let i=0;i<segments.length;i++){
    const p=segments[i],{a,b}=p;
    for(let j=i+1;j<segments.length;j++){
      const q=segments[j];
      if(q.x>p.u)break;
      if(q.y>p.v||q.v<p.y)continue;
      const {a:c,b:d}=q;
      const contact=eq(a,c)||eq(a,d)||eq(b,c)||eq(b,d);
      if(contact&&(Math.min(p.u,q.u)===q.x&&Math.min(p.v,q.v)===Math.max(p.y,q.y)))continue;
      const left=turn(a,b,c),right=turn(a,b,d);
      if(contact&&(left||right))continue;
      if(left*right>0||turn(c,d,a)*turn(c,d,b)>0)continue;
      return true;
    }
  }
  return false;
}

// A cycle with no resolvable turn cannot bound a display face. Retain
// small islands if their local directions are distinguishable.
function resolvedTurn(path){
  for(let i=1;i<path.length;i++){
    const [x,y]=path[i-1].xy,[s,t]=path[i].xy,[u,v]=path[i+1]===undefined?path[1].xy:path[i+1].xy;
    const dx=u-x,dy=v-y;
    const ex=Number.EPSILON*2*Math.max(Math.abs(x),Math.abs(u),Math.abs(s));
    const ey=Number.EPSILON*2*Math.max(Math.abs(y),Math.abs(v),Math.abs(t));
    if(Math.abs((s-x)*dy-(t-y)*dx)>ex*(Math.abs(dy)+Math.abs(t-y))+ey*(Math.abs(dx)+Math.abs(s-x)))return true;
  }
  return false;
}

// A rational junction can round onto the opposite side of another edge.
// Use the same binary64 points that are stored in inspection pages. Do not
// modify the source vertex pool or derive new source coordinates here.
function planarCycles(input){
  const points=[],lookup=new Map(),walks=[];
  for(const path of input){
    const row=[];
    for(const p of path){
      const key=p.xy.join(',');
      if(!lookup.has(key))lookup.set(key,points.push(p)-1);
      const id=lookup.get(key);
      if(row.at(-1)!==id)row.push(id);
    }
    if(row.length>1)walks.push(row);
  }
  // At a collapsed contact several exact endpoints can share a displayed
  // point, with the other end of a spurious return one double away. Prefer
  // the existing junction only on a connected, unresolvable return.
  const occurrences=new Uint32Array(points.length);
  for(const row of walks)for(let i=1;i<row.length;i++)occurrences[row[i]]++;
  const binary=new DataView(new ArrayBuffer(8));
  function consecutive(a,b){
    if(a===b)return true;
    binary.setFloat64(0,a);const n=binary.getBigUint64(0);
    binary.setFloat64(0,b);const d=binary.getBigUint64(0)-n;
    return d===1n||d===-1n;
  }
  const contacts=new Map();
  for(const row of walks)for(let i=1;i<row.length;i++){
    const a=row[i-1],b=row[i];
    if(occurrences[a]===occurrences[b])continue;
    const [from,to]=occurrences[a]<occurrences[b]?[a,b]:[b,a];
    if(occurrences[from]!==1||!points[from].raw.some(v=>typeof v==='string'))continue;
    const p=points[from].xy,q=points[to].xy;
    if(consecutive(p[0],q[0])&&consecutive(p[1],q[1]))contacts.set(from,to);
  }
  for(const row of walks)for(let i=0;i<row.length;i++)row[i]=contacts.get(row[i])??row[i];
  const xy=points.map(p=>p.xy),edges=new Map();
  function add(a,b){
    const back=edges.get(b);
    if(back?.has(a)){
      if(back.get(a)===1)back.delete(a);else back.set(a,back.get(a)-1);
    }else{
      if(!edges.has(a))edges.set(a,new Map());
      const row=edges.get(a);
      row.set(b,(row.get(b)??0)+1);
    }
  }
  const order=xy.map((_,i)=>i).filter(i=>!contacts.has(i)).sort((a,b)=>xy[a][0]-xy[b][0]);
  function split(a,b){
    if(a===b)return;
    const [x,y]=xy[a],[u,v]=xy[b],dx=u-x,dy=v-y;
    const e=Number.EPSILON*2,ex=e*Math.max(Math.abs(x),Math.abs(u)),ey=e*Math.max(Math.abs(y),Math.abs(v));
    const left=Math.min(x,u)-ex,right=Math.max(x,u)+ex;
    const axis=Math.abs(dx)>Math.abs(dy)?0:1;
    const cmp=(i,j)=>xy[i][axis]-xy[j][axis]||xy[i][1-axis]-xy[j][1-axis];
    const dir=Math.sign(cmp(b,a));
    let lo=0,hi=order.length;
    while(lo<hi){const k=(lo+hi)>>1;if(xy[order[k]][0]<left)lo=k+1;else hi=k;}
    const cuts=[];
    for(let j=lo;j<order.length;j++){
      const i=order[j],[s,t]=xy[i];
      if(s>right)break;
      if(i===a||i===b||t<Math.min(y,v)-ey||t>Math.max(y,v)+ey)continue;
      if(cmp(i,a)*dir<=0||cmp(b,i)*dir<=0)continue;
      if(Math.abs((s-x)*dy-(t-y)*dx)<=ex*Math.abs(dy)+ey*Math.abs(dx))cuts.push(i);
    }
    let last=a;
    if(cuts.length)for(const i of cuts.sort((i,j)=>cmp(i,j)*dir)){add(last,i);last=i;}
    add(last,b);
  }
  for(const row of walks)for(let i=1;i<row.length;i++)split(row[i-1],row[i]);
  const result=[];
  for(const start of [...edges.keys()].sort((a,b)=>edges.get(a).size-edges.get(b).size)){
    let at=start;
    const seen=new Map(),stack=[];
    while(edges.get(at)?.size){
      seen.set(at,stack.length);stack.push(at);
      const row=edges.get(at);
      let b=row.keys().next().value;
      if(row.size>1&&stack.length>1){
        const [x,y]=xy[at],[u,v]=xy[stack.at(-2)];
        let angle=-Infinity;
        for(const to of row.keys()){
          const [s,t]=xy[to];
          const delta=Math.atan2((x-u)*(t-y)-(y-v)*(s-x),(x-u)*(s-x)+(y-v)*(t-y));
          if(delta>angle){angle=delta;b=to;}
        }
      }
      if(row.get(b)===1)row.delete(b);else row.set(b,row.get(b)-1);
      at=b;
      if(seen.has(at)){
        const cycle=stack.splice(seen.get(at));
        for(const p of cycle)seen.delete(p);
        cycle.push(at);
        if(cycle.length>=4){
          const path=cycle.map(i=>points[i]);
          if(resolvedTurn(path))result.push(path);
        }
      }
    }
    if(stack.length)throw Error('Open display cycle');
  }
  return result;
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
    if(links&&rings.length){
      const input=outlineCoordinates([rings],paths)[0];
      if(input.some(row=>row.some(p=>typeof p.raw[0]==='string'||typeof p.raw[1]==='string'))){
        if(hasDisplayConflict(input)){
          const retained=[];
          for(const path of planarCycles(input)){
            retained.push([index(path.map(({xy})=>({xy,raw:xy})))]);
          }
          rings.length=0;
          for(const row of retained)rings.push(row);
        }
      }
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
