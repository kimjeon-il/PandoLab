import {buildVectorArrangement} from './analytic-vector-arrangement.js';
import {sha256String} from './globe-analytic-sha256.js';
import {rat, rational, rawOf, point, pointFmt, fmt, num, cmp, min, max, add, sub, mul, mid, same, on, clip, crossing, intersection, tileBounds} from './globe-analytic-rational.js';

const END='9999-12-31',START='0001-01-01';
const dateLike=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v);
const active=(row,day)=>(row.from??row.validFrom??START)<=day&&day<=(row.to??row.validTo??END);
const hash=value=>sha256String(JSON.stringify(value));
const sortedFaces=v=>[...new Set(v)].sort((a,b)=>a-b);
const entryArray=value=>value instanceof Map?[...value]:Array.isArray(value)?value:Object.entries(value??{});
const cmpAddress=(a,b)=>a.depth===b.depth&&a.x===b.x&&a.y===b.y;
function ownerMap(rows){
  const out=new Map();
  for(const [id0,history]of entryArray(rows)){
    const id=+id0;if(!Number.isSafeInteger(id)||id<=0||out.has(id)||!Array.isArray(history))throw Error('invalid face owner history');
    const records=history.map(row=>({from:row.from,to:row.to??END,ids:[...row.ids]})).sort((a,b)=>a.from.localeCompare(b.from));
    for(let i=0;i<records.length;i++){
      const row=records[i];
      if(!dateLike(row.from)||!dateLike(row.to)||row.from>row.to||row.ids.some(v=>typeof v!=='string'||!v)||new Set(row.ids).size!==row.ids.length||i&&records[i-1].to>=row.from)throw Error('invalid or overlapping owner history');
    }
    out.set(id,records);
  }
  return out;
}
function edition(points,sourceSha256){
  if(!Array.isArray(points)||points.length<2)throw Error('short source arc');
  const raw=points.map(rawOf),digest=hash(raw);
  if(sourceSha256&&digest!==sourceSha256)throw Error('stale source arc digest');
  return{raw,sourceSha256:digest};
}
function variantRows(rows=[]){
  const ordered=rows.map(row=>({...row,to:row.to??END})).sort((a,b)=>a.from.localeCompare(b.from));
  for(let i=0;i<ordered.length;i++){
    const row=ordered[i];if(!dateLike(row.from)||!dateLike(row.to)||row.from>row.to||i&&ordered[i-1].to>=row.from)throw Error('overlapping or invalid arc variant');
  }
  return ordered;
}
function assertSides(id,left,right){
  if(!Number.isSafeInteger(id)||id<=0||![left,right].every(n=>Number.isSafeInteger(n)&&n>=0)||left===right)throw Error('invalid source arc incidence');
}
function checkedPoint(raw){
  const p=point(raw);
  if(cmp(p[0],rational(-180n))<0||cmp(p[0],rational(180n))>0||cmp(p[1],rational(-90n))<0||cmp(p[1],rational(90n))>0)throw Error('source coordinate outside globe');
  return p;
}
function validateSegment(e){
  if(cmp(max(e.a[0],e.b[0]),min(e.a[0],e.b[0]))!==0&&cmp(sub(max(e.a[0],e.b[0]),min(e.a[0],e.b[0])),rational(180n))>0)throw Error('unwrapped antimeridian requires seam source edition');
}
function preparationPointCache(){const cache=new WeakMap();return raw=>{const key=rawOf(raw);if(cache.has(key))return cache.get(key);const p=checkedPoint(raw);cache.set(key,p);return p;};}
function pushEdge(out,id,left,right,sourceSha256,offset,a,b,getPoint){
  const e={arcId:id,left,right,sourceSha256,offset,a:getPoint(a),b:getPoint(b)};
  validateSegment(e);
  if(!same(e.a,e.b))out.push(e);
}
function prepareArcs(arcs){
  const result=[],ids=new Set(),getPoint=preparationPointCache();
  for(const a of arcs){
    const id=a.id??a.arcId;assertSides(id,a.left,a.right);
    if(ids.has(id))throw Error('duplicate source arc');ids.add(id);
    const base=edition(a.points,a.sourceSha256),variants=variantRows(a.variants).map(row=>({...row,...edition(row.points,row.sourceSha256)}));
    const make=row=>{
      const edges=[];
      for(let i=1;i<row.raw.length;i++)pushEdge(edges,id,a.left,a.right,row.sourceSha256,i-1,row.raw[i-1],row.raw[i],getPoint);
      return{...row,edges};
    };
    result.push({id,base:make(base),variants:variants.map(make)});
  }
  return (day,owner,rawMode=false)=>result.flatMap(a=>{const row=a.variants.find(v=>active(v,day))??a.base;return rawMode?row.edges.map(e=>({...e,a:row.raw[e.offset],b:row.raw[e.offset+1]})):row.edges;});
}
// Archive ranges are immutable during preparation. Validate ALL raw points and
// every incident segment before any date is selected. Finite binary64 values
// order exactly against the integral globe limits. A subtraction rounded to
// exactly 180 is ambiguous, so that case uses the original rational check.
function archivedPointValidator(getPoint){
  const snapshots=new WeakMap();
  return raw=>{
    if(!Array.isArray(raw)||raw.length!==2)throw Error('invalid source point');
    if(snapshots.has(raw))return snapshots.get(raw);
    if(!raw.every(v=>typeof v==='number'||typeof v==='string'))throw Error('invalid archived raw coordinate');
    const copy=[...raw];
    if(raw.every(v=>typeof v==='number')){
      if(!raw.every(Number.isFinite))throw Error('nonfinite source coordinate');
      if(raw[0]<-180||raw[0]>180||raw[1]<-90||raw[1]>90)throw Error('source coordinate outside globe');
    }else getPoint(copy);
    snapshots.set(raw,copy);return copy;
  };
}
function archivedEdgeIsNonzero(a,b,getPoint){
  if(a.every(v=>typeof v==='number')&&b.every(v=>typeof v==='number')){
    const dx=Math.abs(a[0]-b[0]);
    if(dx>180)throw Error('unwrapped antimeridian requires seam source edition');
    if(dx!==180)return a[0]!==b[0]||a[1]!==b[1];
  }
  const e={a:getPoint(a),b:getPoint(b)};validateSegment(e);return !same(e.a,e.b);
}
function prepareSegments(rows,editions){
  const byArc=new Map();
  for(const [id0,row]of entryArray(editions)){
    const id=+id0;if(byArc.has(id)||!Number.isSafeInteger(id)||id<=0||typeof row.base!=='string')throw Error('invalid arc edition');
    byArc.set(id,{base:row.base,variants:variantRows(row.variants)});
  }
  const editionsEdges=new Map(),sides=new Map(),getPoint=preparationPointCache(),validatePoint=archivedPointValidator(getPoint);
  for(const row of rows){
    const id=row.arcId??row.id,left=row.left,right=row.right,h=row.sourceSha256,offset=row.offset??0;
    assertSides(id,left,right);
    if(typeof h!=='string'||!/^[a-f0-9]{64}$/.test(h)||!Number.isSafeInteger(offset)||offset<0||!Array.isArray(row.points)||row.points.length<2)throw Error('invalid archived source segment');
    const prior=sides.get(id);if(prior&&(prior[0]!==left||prior[1]!==right))throw Error('conflicting archived arc incidence');
    sides.set(id,[left,right]);
    const spec=byArc.get(id);
    if(!spec)throw Error('archived segment missing edition certificate');
    const variant=spec.variants.find(v=>v.sourceSha256===h&&v.from===row.from&&v.to===(row.to??END));
    if(!(h===spec.base&&!row.from)&&!variant)throw Error('unlisted archived arc edition');
    const signature=JSON.stringify([id,h,row.from??null,row.to??null]),group=editionsEdges.get(signature)??{id,h,left,right,from:row.from??null,to:row.to??null,rawEdges:[],seen:new Map(),edges:null};
    for(let i=1;i<row.points.length;i++){
      const a=validatePoint(rawOf(row.points[i-1])),b=validatePoint(rawOf(row.points[i])),key=offset+i-1;
      const old=group.seen.get(key);
      if(old){if(JSON.stringify(old)!==JSON.stringify([a,b]))throw Error('conflicting duplicate archived source segment');continue;}
      group.seen.set(key,[a,b]);
      if(archivedEdgeIsNonzero(a,b,getPoint))group.rawEdges.push({offset:key,a,b});
    }
    editionsEdges.set(signature,group);
  }
  for(const g of editionsEdges.values())g.seen=null;
  return (day,owner,rawMode=false)=>{
    const selected=new Map([...byArc].map(([id,e])=>[id,e.variants.find(v=>active(v,day))??{sourceSha256:e.base,from:null,to:null}]));
    const result=[];
    for(const g of editionsEdges.values()){
      const r=selected.get(g.id);
      if(r.sourceSha256!==g.h||(r.from??null)!==g.from||(r.to??null)!==g.to||!owner.has(g.left)&&!owner.has(g.right))continue;
      if(rawMode){for(const e of g.rawEdges)result.push({...e,arcId:g.id,left:g.left,right:g.right});continue;}
      if(!g.edges)g.edges=g.rawEdges.map(e=>({arcId:g.id,left:g.left,right:g.right,sourceSha256:g.h,offset:e.offset,a:getPoint(e.a),b:getPoint(e.b)}));
      for(const e of g.edges)result.push(e);
    }
    return result;
  };
}
const touch=(m,id,n)=>{if(id){const v=(m.get(id)??0)+n;if(v)m.set(id,v);else m.delete(id);}};
const entries=m=>[...m].sort((a,b)=>a[0]-b[0]);
const stack=m=>[...m.values()].every(n=>n===1)?sortedFaces(m.keys()):null;
function sourceClosure(edges){
  const balance=new Map();
  for(const e of edges){
    for(const [f,sign]of [[e.left,1],[e.right,-1]])if(f){
      for(const [p,d]of [[e.a,sign],[e.b,-sign]]){
        const key=f+':'+pointFmt(p).join(',');const n=(balance.get(key)??0)+d;
        if(n)balance.set(key,n);else balance.delete(key);
      }
    }
  }
  return !balance.size;
}
// Complete-band signed closure is still checked on every scanline. Only rays
// whose exact longitude can fall inside the tile need interpolation/sorting.
// All rays strictly west contribute their signed incidence to the left anchor;
// east rays contribute to closure but not the tile arrangement.
function scanSweep(edges,x0,x1){
  const intervals=[];
  for(const e of edges){
    const lo=min(e.a[1],e.b[1]),hi=max(e.a[1],e.b[1]);
    if(cmp(lo,hi)<0){
      const ascending=cmp(e.a[1],e.b[1])<0,west=ascending?e.left:e.right,east=ascending?e.right:e.left;
      const where=cmp(max(e.a[0],e.b[0]),x0)<=0?-1:cmp(min(e.a[0],e.b[0]),x1)>=0?1:0;
      intervals.push({e,lo,hi,west,east,where});
    }
  }
  const starts=[...intervals].sort((a,b)=>cmp(a.lo,b.lo)),ends=[...intervals].sort((a,b)=>cmp(a.hi,b.hi)),current=new Set();
  const start=new Map(),closure=new Map();let i=0,j=0,previous=null;
  function change(v,n){touch(closure,v.west,-n);touch(closure,v.east,n);if(v.where<0){touch(start,v.west,-n);touch(start,v.east,n);}else if(!v.where){if(n>0)current.add(v);else current.delete(v);}}
  return (y,events=true)=>{
    if(previous&&cmp(previous,y)>0)throw Error('scanline sweep moved backwards');
    previous=y;
    while(i<starts.length&&cmp(starts[i].lo,y)<=0){const v=starts[i++];if(cmp(v.hi,y)>0)change(v,1);else v.skipped=true;}
    while(j<ends.length&&cmp(ends[j].hi,y)<=0){const v=ends[j++];if(!v.skipped)change(v,-1);}
    const anchor=new Map(start),rows=[];
    for(const v of current){
      const r=crossing(v.e,y);if(!r)throw Error('invalid signed sweep crossing');
      if(cmp(r.x,x0)<=0){touch(anchor,r.west,-1);touch(anchor,r.east,1);}
      else if(events&&cmp(r.x,x1)<0)rows.push(r);
    }
    rows.sort((a,b)=>cmp(a.x,b.x));const groups=[];
    for(const r of rows){let g=groups.at(-1);if(!g||cmp(g.x,r.x)){g={x:r.x,changes:new Map()};groups.push(g);}touch(g.changes,r.west,-1);touch(g.changes,r.east,1);}
    return{groups,closed:closure.size===0,start:anchor};
  };
}
function applyGroup(w,g){for(const [f,n]of g.changes)touch(w,f,n);}
const PHYSICAL_ROLES=Object.freeze({land:'land',datedWater:'water',builtinLake:'lake'});
function physicalContract(physicalUnion,histories,arcs,segments,hierarchy){
  if(physicalUnion==null)return null;
  const {role,faceIds}=physicalUnion,sourceRole=typeof role==='string'&&Object.hasOwn(PHYSICAL_ROLES,role)?PHYSICAL_ROLES[role]:null;
  if(!sourceRole||!Array.isArray(faceIds)||hierarchy!=null)throw Error('Invalid isolated physical union contract');
  const declared=new Set(faceIds);
  if(declared.size!==faceIds.length||declared.size!==histories.size||[...declared].some(f=>!Number.isSafeInteger(f)||f<=0||!histories.has(f)))throw Error('Physical union face IDs mismatch');
  for(const rows of histories.values())for(const row of rows){
    if(!row.ids.length)continue;
    let key;try{key=JSON.parse(row.ids[0]);}catch{throw Error('Physical owner must have exact role identity');}
    if(row.ids.length!==1||!Array.isArray(key)||key.length!==2||key[0]!==sourceRole||typeof key[1]!=='string'||!key[1])throw Error('Mixed or territorial physical owner identity');
  }
  const seen=new Set();for(const row of arcs??segments??[])for(const face of [row.left,row.right])if(face){if(!declared.has(face))throw Error('Undeclared physical source face');seen.add(face);}
  if(seen.size!==declared.size)throw Error('Missing physical source geometry');
  return role;
}
function winner(faces,pairs,physicalRole=null){
  if(!faces?.length)return faces?0:null;
  if(physicalRole)return faces[0];
  if(faces.length===1)return faces[0];
  const ranks=new Map(faces.map(f=>[f,0]));
  for(let i=0;i<faces.length;i++)for(let j=i+1;j<faces.length;j++){
    const a=faces[i],b=faces[j],ab=pairs.some(([p,c])=>p===a&&c===b),ba=pairs.some(([p,c])=>p===b&&c===a);
    if(ab===ba)return null;
    const child=ab?b:a;ranks.set(child,ranks.get(child)+1);
  }
  const ordered=[...ranks].sort((a,b)=>a[1]-b[1]);
  return ordered.every((x,i)=>x[1]===i)?ordered.at(-1)[0]:null;
}
function dateHierarchy(hierarchy,day){
  const scopesByFace=new Map(),relationsByChild=new Map();
  for(const scope of hierarchy?.scopes??[])if(active(scope,day)){
    if(!scope.bbox||scope.bbox.length!==4)continue;
    const child=+scope.face,rows=scopesByFace.get(child)??[];
    rows.push({...scope,exactBounds:scope.bbox.map(rat)});scopesByFace.set(child,rows);
  }
  for(const relation of hierarchy?.relations??[])if(active(relation,day)&&relation.coverageMode==='explicit'){
    const child=relation.objectRef?.id??relation.objectId;if(!child||!relation.parentId)continue;
    const rows=relationsByChild.get(child)??[];rows.push(relation);relationsByChild.set(child,rows);
  }
  return{scopesByFace,relationsByChild};
}
function hierarchyPairs(data,owners,p,faces){
  const result=[];
  for(const child of faces){
    const cids=owners.get(child),object=cids?.at(-1);
    if(!object)continue;
    for(const s of data.scopesByFace.get(child)??[]){
      if(s.childId&&s.childId!==object)continue;
      const b=s.exactBounds;
      if(cmp(p[0],b[0])<0||cmp(p[0],b[2])>0||cmp(p[1],b[1])<0||cmp(p[1],b[3])>0)continue;
      for(const relation of data.relationsByChild.get(object)??[]){
        if(s.relationId&&s.relationId!==relation.id||s.parentId&&s.parentId!==relation.parentId)continue;
        for(const parent of faces)if(parent!==child&&owners.get(parent)?.at(-1)===relation.parentId)result.push([parent,child]);
      }
    }
  }
  return result;
}
function cellHash(cell){return hash({schemaVersion:cell.schemaVersion,address:cell.address,bounds:cell.bounds,payload:cell.payload});}
function finalize(address,bounds,payload,children=[]){
  const cell={schemaVersion:1,address:{...address},bounds:bounds.map(num),payload,children};
  return{...cell,sha256:cellHash(cell)};
}
function hold(reason,witness){return{kind:'hold',reason,...(witness?{witness}: {})};}
function childAddresses({depth,x,y}){return [0,1].flatMap(dy=>[0,1].map(dx=>({depth:depth+1,x:x*2+dx,y:y*2+dy})));}
function rawEdge(e){return{a:pointFmt(e.a),b:pointFmt(e.b),left:e.left,right:e.right,arcId:e.arcId,sourceSha256:e.sourceSha256,offset:e.offset};}
function witness(y,x,w,approvedPairs){return{type:'arrangement',point:pointFmt([x,y]),winding:entries(w),approvedPairs};}
function sourceIndex(edges,maxBandRefs,includeSpatial=false){
  const bands=new Map(),spatial=new Map();let refs=0;
  for(const e of edges){
    const a=Math.max(0,Math.floor((num(min(e.a[1],e.b[1]))+90)*4)-1),b=Math.min(719,Math.floor((num(max(e.a[1],e.b[1]))+90)*4)+1);
    for(let i=a;i<=b;i++){if(++refs>maxBandRefs)throw Error('source band reference budget exceeded');let list=bands.get(i);if(!list)bands.set(i,list=[]);list.push(e);}
    if(includeSpatial){
      // Coarse boxes select candidates only. Exact clipping below decides
      // admission; outward padding cannot move source geometry.
      const loX=Math.max(0,Math.floor((num(min(e.a[0],e.b[0]))+180-1e-9)/4)),hiX=Math.min(89,Math.floor((num(max(e.a[0],e.b[0]))+180+1e-9)/4));
      const loY=Math.max(0,Math.floor((num(min(e.a[1],e.b[1]))+90-1e-9)/4)),hiY=Math.min(44,Math.floor((num(max(e.a[1],e.b[1]))+90+1e-9)/4));
      for(let y=loY;y<=hiY;y++)for(let x=loX;x<=hiX;x++){
        if(++refs>maxBandRefs)throw Error('source spatial reference budget exceeded');
        const key=y*90+x;let list=spatial.get(key);if(!list)spatial.set(key,list=[]);list.push(e);
      }
    }
  }
  const query=bounds=>{
    const result=new Set(),a=Math.max(0,Math.floor((num(bounds[1])+90)*4)-1),b=Math.min(719,Math.floor((num(bounds[3])+90)*4)+1);
    for(let i=a;i<=b;i++)for(const e of bands.get(i)??[])if(cmp(max(e.a[1],e.b[1]),bounds[1])>=0&&cmp(min(e.a[1],e.b[1]),bounds[3])<=0)result.add(e);
    return [...result];
  };
  if(includeSpatial)query.local=bounds=>{
    const x=Math.max(0,Math.min(89,Math.floor((num(mid(bounds[0],bounds[2]))+180)/4)));
    const y=Math.max(0,Math.min(44,Math.floor((num(mid(bounds[1],bounds[3]))+90)/4)));
    return spatial.get(y*90+x)??[];
  };
  return query;
}
// Raster display queries classify actual pixel centers, not entire cells. The
// exact cell compiler remains authoritative for source arrangement auditing and
// picking. A signed ray counts each active face once, including shared borders;
// arbitrary overlaps fail rather than acquiring a paint order. Float predicates
// only accelerate certified signs; uncertain signs use exact source rationals.
function directDisplaySampler(edges,owner,hierarchy,physicalRole,band,envelope,maxBandRefs) {
  const EPS=Number.EPSILON, bins=new Map(), ids=[0,...owner.keys()].sort((a,b)=>a-b);
  const slots=new Map(ids.map((id,i)=>[id,i])), counts=new Int32Array(ids.length),balance=new Int32Array(ids.length),seen=new Uint8Array(ids.length),touched=[];
  let refs=0;const bucket=y=>Math.floor(y*20);
  function approx(q){const v=num(q),e=1e-12;if(!Number.isFinite(v)||cmp(q,sub(rat(v),rat(e)))<0||cmp(q,add(rat(v),rat(e)))>0)throw Error('unbounded rational source coordinate');return v;}
  for(const row of edges){
    const left=slots.get(row.left)??0,right=slots.get(row.right)??0;if(left===right)continue;
    const a=row.a,b=row.b,numeric=[...a,...b].every(v=>typeof v==='number');
    const pa=numeric?null:point(a),pb=numeric?null:point(b),[ax,ay]=numeric?a:pa.map(approx),[bx,by]=numeric?b:pb.map(approx),error=numeric?0:1e-12;
    const e={a,b,pa,pb,ax,ay,bx,by,error,left,right};
    for(let i=bucket(Math.min(ay,by)-error)-1;i<=bucket(Math.max(ay,by)+error)+1;i++){
      if(++refs>maxBandRefs)throw Error('display source reference budget exceeded');
      let list=bins.get(i);if(!list)bins.set(i,list=[]);list.push(e);
    }
  }
  function touch(arr,id,d){if(!id)return;if(!seen[id]){seen[id]=1;touched.push(id);}arr[id]+=d;}
  const sample=raw=>{
    let p=null;const numeric=Array.isArray(raw)&&raw.length===2&&raw.every(v=>typeof v==='number'&&Number.isFinite(v));
    let x,y;try{if(numeric){[x,y]=raw;}else{p=point(raw);[x,y]=p.map(approx);}}catch{return hold('invalid display source sample');}
    if(x< -180||x>=180||y< -90||y>=90)return hold('display source sample outside globe');
    const exactPoint=()=>p??=point(raw);
    if(numeric?y<num(band[0])||y>=num(band[1]):cmp(exactPoint()[1],band[0])<0||cmp(exactPoint()[1],band[1])>=0)return hold('source band coverage incomplete');
    if(numeric?y<num(envelope[0])||y>num(envelope[1]):cmp(exactPoint()[1],envelope[0])<0||cmp(exactPoint()[1],envelope[1])>0)return {kind:'face',face:0,faces:[]};
    const boundary=new Set();
    function event(left,right,sign,west){touch(balance,left,-sign);touch(balance,right,sign);if(west){touch(counts,left,-sign);touch(counts,right,sign);}}
    function exact(e){const a=e.pa??point(e.a),b=e.pb??point(e.b),q=exactPoint();if(on(a,b,q)){if(e.left)boundary.add(e.left);if(e.right)boundary.add(e.right);}const g=crossing({a,b,left:e.left,right:e.right},q[1]);if(g)event(g.west,g.east,1,cmp(g.x,q[0])<0);}
    try{
      for(const e of bins.get(bucket(y))??[]){
        const {ax,ay,bx,by,error,left,right}=e;
        if(!numeric){
          // The rational coordinate approximation is certified within 1e-12
          // per component. A 4e-12 margin covers both endpoint and query
          // approximation bounds plus ordinary subtraction roundoff on
          // WGS84 coordinates. Only disjoint or strictly bounding predicates
          // take this fast path; every uncertain case stays exact.
          const pad=4e-12,loY=Math.min(ay,by),hiY=Math.max(ay,by);
          if(y<loY-pad||y>hiY+pad)continue;
          if(y>loY+pad&&y<hiY-pad){
            if(x>Math.max(ax,bx)+pad){event(left,right,by>ay?1:-1,true);continue;}
            if(x<Math.min(ax,bx)-pad){event(left,right,by>ay?1:-1,false);continue;}
          }
          exact(e);continue;
        }
        if(y<Math.min(ay,by)-error||y>Math.max(ay,by)+error)continue;
        if(error&&(Math.abs(y-ay)<=error||Math.abs(y-by)<=error)){exact(e);continue;}
        const dx=bx-ax,dy=by-ay,px=x-ax,py=y-ay,a=dx*py,b=dy*px,det=a-b;
        const bound=32*EPS*(Math.abs(a)+Math.abs(b))+Number.MIN_VALUE*32+2*error*(2*(Math.abs(px)+Math.abs(py))+Math.abs(dx)+Math.abs(dy)+4*error);
        if(Math.abs(det)<=bound){
          if(!error&&dy===0&&(x<Math.min(ax,bx)||x>Math.max(ax,bx)))continue;
          exact(e);continue;
        }
        if(dy===0||y===Math.max(ay,by))continue;
        event(left,right,dy>0?1:-1,dy>0?det<0:det>0);
      }
      const f=[];for(const i of touched){if(balance[i]||counts[i]!==0&&counts[i]!==1)return hold('invalid display source winding');if(counts[i])f.push(ids[i]);}
      const faces=sortedFaces(f),tag=r=>physicalRole?{...r,physicalRole}:r;
      if(boundary.size)return tag({kind:'boundary',faces:sortedFaces([...faces,...[...boundary].map(i=>ids[i])])});
      const pairs=faces.length>1&&!physicalRole?hierarchyPairs(hierarchy,owner,exactPoint(),faces):[];
      const face=winner(faces,pairs,physicalRole);return face===null?hold('unadmitted display source winding'):tag({kind:'face',face,faces});
    }finally{for(const i of touched){counts[i]=0;balance[i]=0;seen[i]=0;}touched.length=0;}
  };
  // An exact geographic row is constant between source-edge crossings.
  // Guard crossing-adjacent samples individually using the original predicate.
  // No geographic coordinate or source owner is synthesized by this raster cache.
  sample.scanline=(y,x0,step,width)=>{
    if(!Number.isFinite(y)||!Number.isFinite(x0)||!(step>0)||!Number.isSafeInteger(width)||width<1||x0< -180||x0+step*width>180+1e-9)throw Error('invalid source scanline');
    const cuts=new Set([0,width]);let fallback=false;
    const add=i=>{if(i>0&&i<width)cuts.add(i);};
    const mark=(x,uncertainty=0)=>{const k=(x-x0)/step-.5,margin=Math.ceil(uncertainty/step)+2;if(!Number.isFinite(k)||margin>32){fallback=true;return;}for(let j=Math.floor(k)-margin;j<=Math.floor(k)+margin+1;j++)add(j);};
    for(const e of bins.get(bucket(y))??[]){const {ax,ay,bx,by,error}=e,lo=Math.min(ay,by),hi=Math.max(ay,by),dy=by-ay,dx=bx-ax;if(y<lo-error||y>hi+error)continue;
      if(error&&(Math.abs(y-lo)<=error||Math.abs(y-hi)<=error)){fallback=true;break;}
      if(!dy){if(y===ay){mark(ax,error);mark(bx,error);}continue;}
      if(y<lo||y>hi)continue;
      const x=ax+dx*((y-ay)/dy),uncertainty=1e-10+error*(8+8*Math.abs(dx)/Math.max(Math.abs(dy)-2*error,1e-30));mark(x,uncertainty);if(fallback)break;
    }
    const sorted=fallback?Array.from({length:width+1},(_,i)=>i):[...cuts].sort((a,b)=>a-b),runs=[];
    const at=i=>sample([x0+(i+.5)*step,y]);const append=(start,end,v)=>{const key=JSON.stringify(v),prev=runs.at(-1);if(prev&&prev.key===key)prev.end=end;else runs.push({start,end,sample:v,key});};
    for(let i=1;i<sorted.length;i++){const start=sorted[i-1],end=sorted[i],v=at(start);if(v.kind==='hold')throw Error(v.reason);if(!physicalRole&&v.faces.length>1&&end-start>1){for(let j=start;j<end;j++)append(j,j+1,at(j));}else append(start,end,v);}
    return runs.map(({key,...r})=>r);
  };
  return sample;
}
/** Recoverable, self-contained directed source tile. All classification is
 * exact in source coordinates. No tolerance, triangle or country mesh. */
export function createCanonicalTileCompiler(input,options={}){
  const {arcs,segments,arcEditions,ownerHistories,latitudeEnvelope,bandBounds,closedPlanarVerified=false,hierarchy,physicalUnion,projectedDay}=input;
  const {maxEdges=64,maxFaces=16,maxDepth=8,maxCells=100000,maxIndexedSegments=2000000,maxBandRefs=12000000,exactOnlyFallback=false,vectorFastUniform=false,maxExactEdges=512,maxExactFaces=128,maxBudgetDepth=maxDepth,maxOverflowDepth=maxBudgetDepth}=options;
  if((!Array.isArray(arcs)&&!Array.isArray(segments))||![maxEdges,maxFaces,maxCells,maxIndexedSegments,maxBandRefs,maxExactEdges,maxExactFaces].every(n=>Number.isSafeInteger(n)&&n>0)||![maxDepth,maxBudgetDepth,maxOverflowDepth].every(n=>Number.isInteger(n)&&n>=0&&n<=20)||maxBudgetDepth<maxDepth||maxOverflowDepth<maxBudgetDepth||maxExactEdges<maxEdges||maxExactFaces<maxFaces)throw Error('invalid analytic compiler configuration');
  const getEdges=Array.isArray(arcs)?prepareArcs(arcs):prepareSegments(segments,arcEditions),histories=ownerMap(ownerHistories),physicalRole=physicalContract(physicalUnion,histories,arcs,segments,hierarchy);
  const makeCell=(address,bounds,payload,children)=>finalize(address,bounds,physicalRole?{...payload,physicalRole}:payload,children);
  const boundsOf=(v,name)=>{if(!Array.isArray(v)||v.length!==2)throw Error('missing '+name);const b=v.map(rat);if(cmp(b[0],b[1])>=0)throw Error('invalid '+name);return b;};
  const envelope=boundsOf(latitudeEnvelope,'latitude envelope'),band=boundsOf(bandBounds,'source band bounds');
  let cachedDay=null,state=null;
  function dateState(day){
    if(!dateLike(day))throw Error('invalid active date');if(projectedDay!==undefined&&projectedDay!==day)throw Error('projected source date mismatch');if(hierarchy?.projectedDay!==undefined&&hierarchy.projectedDay!==day)throw Error('projected hierarchy date mismatch');
    if(cachedDay===day)return state;
    const owner=new Map();for(const [id,rows]of histories){const r=rows.find(row=>active(row,day));if(r?.ids.length)owner.set(id,r.ids);}
    const edges=[];
    for(const e of getEdges(day,owner)){
      const left=owner.has(e.left)?e.left:0,right=owner.has(e.right)?e.right:0;
      if(left!==right)edges.push({...e,left,right});
    }
    if(edges.length>maxIndexedSegments)throw Error('source segment budget exceeded');
    const certified=closedPlanarVerified===true&&(!Array.isArray(arcs)||sourceClosure(edges));
    state={owner,certified,index:sourceIndex(edges,maxBandRefs,vectorFastUniform),day,hierarchy:dateHierarchy(hierarchy,day)};cachedDay=day;return state;
  }
  function* materializeSteps(day,address){
    const data=dateState(day);let cells=0;
    function* visit(at,parentRays=null,parentLocal=null){
      yield;
      const bounds=tileBounds(at),[x0,y0,x1,y1]=bounds;
      if(++cells>maxCells)return makeCell(at,bounds,hold('tile cell budget exceeded'));
      if(!data.certified)return makeCell(at,bounds,hold('uncertified planar source closure'));
      // Partial archive bounds are not a certificate of globally empty latitudes.
      if(!Array.isArray(arcs)&&(cmp(y0,band[0])<0||cmp(y1,band[1])>0))return makeCell(at,bounds,hold('source band coverage incomplete'));
      if(cmp(y1,envelope[0])<=0||cmp(y0,envelope[1])>0)return makeCell(at,bounds,{kind:'uniform',face:0,faces:[]});
      if(cmp(max(y0,envelope[0]),band[0])<0||cmp(min(y1,envelope[1]),band[1])>0)return makeCell(at,bounds,hold('source band coverage incomplete'));
      let rays=parentRays;const local=[];
      const candidates=parentLocal??(data.index.local?data.index.local(bounds):(rays??=data.index(bounds)));
      let clips=0;for(const e of candidates){if(++clips%128===0)yield;if(cmp(max(e.a[0],e.b[0]),x0)<0||cmp(min(e.a[0],e.b[0]),x1)>0)continue;const q=clip(e.a,e.b,bounds);if(q&&!same(...q))local.push({...e,a:q[0],b:q[1]});}
      function* refine(reason,detail,depthLimit=maxBudgetDepth){
        if(at.depth<depthLimit&&cells+4<=maxCells){
          const halfRays=new Map();
          const children=[];for(const child of childAddresses(at)){
            let childRays=halfRays.get(child.y);
            if(!childRays){const b=tileBounds(child);childRays=rays.filter(e=>cmp(max(e.a[1],e.b[1]),b[1])>=0&&cmp(min(e.a[1],e.b[1]),b[3])<=0);halfRays.set(child.y,childRays);}
            children.push(yield* visit(child,childRays,local));
          }
          return makeCell(at,bounds,{kind:'branch',children:children.map(c=>({address:c.address,sha256:c.sha256}))},children);
        }
        return makeCell(at,bounds,hold(reason,detail));
      }
      // With no source edge inside a connected open tile, each face's
      // winding is constant. The certified direct predicate may establish a
      // single-owner or empty tile without repeating a full-band exact sweep.
      // Multi-owner hierarchy and all boundaries still use the exact path.
      if(vectorFastUniform&&!local.length){
        const s=displaySampler(day)([num(mid(x0,x1)),num(mid(y0,y1))]);
        if(s.kind==='face'&&s.faces.length<=1)return makeCell(at,bounds,{kind:'uniform',face:s.face,faces:s.faces});
      }
      rays??=data.index(bounds);
      const localFaces=sortedFaces(local.flatMap(e=>[e.left,e.right]).filter(Boolean));
      const hard=exactOnlyFallback?maxExactEdges:maxEdges;
      if(local.length>hard||localFaces.length>(exactOnlyFallback?maxExactFaces:maxFaces))return yield* refine('tile source edge/face budget exceeded',undefined,maxOverflowDepth);
      if((local.length>maxEdges||localFaces.length>maxFaces)&&at.depth<maxDepth)return yield* refine('tile vector budget exceeded',undefined,maxDepth);
      const ys=new Map([[fmt(y0),y0],[fmt(y1),y1]]),addY=y=>{if(cmp(y,y0)>0&&cmp(y,y1)<0)ys.set(fmt(y),y);};
      for(const e of local){addY(e.a[1]);addY(e.b[1]);}
      for(let i=0;i<local.length;i++){if(i%8===0)yield;for(let j=i+1;j<local.length;j++){
        const a=local[i],b=local[j];
        if(cmp(max(a.a[0],a.b[0]),min(b.a[0],b.b[0]))<0||
           cmp(max(b.a[0],b.b[0]),min(a.a[0],a.b[0]))<0||
           cmp(max(a.a[1],a.b[1]),min(b.a[1],b.b[1]))<0||
           cmp(max(b.a[1],b.b[1]),min(a.a[1],a.b[1]))<0)continue;
        const p=intersection(a.a,a.b,b.a,b.b);if(p)addY(p[1]);
      }}
      // Explicit hierarchy scopes may begin/end within a tile; their bounds
      // participate in the same arrangement rather than authorizing a sample.
      const scopeX=[];
      const candidateFaces=new Set(rays.flatMap(e=>[e.left,e.right]));
      for(const f of candidateFaces)for(const s of data.hierarchy.scopesByFace.get(f)??[]){
        const b=s.exactBounds;if(cmp(b[0],x1)<0&&cmp(b[2],x0)>0&&cmp(b[1],y1)<0&&cmp(b[3],y0)>0){
          addY(b[1]);addY(b[3]);for(const x of [b[0],b[2]])if(cmp(x,x0)>0&&cmp(x,x1)<0)scopeX.push(x);
          // A moving edge crossing a vertical scope boundary changes the
          // legality of the interval even if neither edge has an endpoint.
          for(const e of local)for(const x of [b[0],b[2]]){const p=intersection(e.a,e.b,[x,y0],[x,y1]);if(p)addY(p[1]);}
        }
      }
      const levels=[...ys.values()].sort(cmp),anchors=[],faceIds=new Set(localFaces),pairMap=new Map();let baseline=null,uniform=true;
      const sweep=scanSweep(rays,x0,x1);
      for(let i=1;i<levels.length;i++){
        if(i%8===0)yield;
        const from=levels[i-1],to=levels[i],y=mid(from,to),atScan=sweep(from,false),scan=sweep(y);
        if(!scan.closed||!atScan.closed)return yield* refine('unclosed signed scanline',undefined);
        const start=scan.start,atStart=atScan.start,anchorFaces=stack(start),atFaces=stack(atStart);
        if(!anchorFaces||!atFaces)return yield* refine('invalid anchor winding',witness(y,x0,start,[]));
        anchors.push({from:fmt(from),to:fmt(to),faces:anchorFaces,atFaces});
        const events=scan.groups;
        const xMap=new Map([[fmt(x0),x0],[fmt(x1),x1]]);
        for(const e of events)xMap.set(fmt(e.x),e.x);for(const x of scopeX)xMap.set(fmt(x),x);
        const xs=[...xMap.values()].sort(cmp),w=new Map(start),eventMap=new Map(events.map(g=>[fmt(g.x),g]));
        for(let j=1;j<xs.length;j++){
          const xa=xs[j-1],xb=xs[j],g=eventMap.get(fmt(xa));if(g)applyGroup(w,g);
          const x=mid(xa,xb),faces=stack(w),pairs=faces?.length>1&&!physicalRole?hierarchyPairs(data.hierarchy,data.owner,[x,y],faces):[];
          const face=winner(faces,pairs,physicalRole);
          if(face===null)return yield* refine('hierarchy arrangement contains unadmitted winding',witness(y,x,w,pairs));
          for(const f of faces)faceIds.add(f);for(const pair of pairs)if(faces.includes(pair[0])&&faces.includes(pair[1]))pairMap.set(pair.join(':'),pair);
          const current=JSON.stringify([face,faces]);if(baseline===null)baseline=current;else if(baseline!==current)uniform=false;
        }
      }
      if(faceIds.size>(exactOnlyFallback?maxExactFaces:maxFaces))return yield* refine('tile active face budget exceeded',undefined,maxOverflowDepth);
      if(!local.length&&uniform&&baseline!==null){const [face,faces]=JSON.parse(baseline);return makeCell(at,bounds,{kind:'uniform',face,faces});}
      return makeCell(at,bounds,{kind:local.length>maxEdges||faceIds.size>maxFaces?'exact':'vector',segments:local.map(rawEdge),anchors,approvedPairs:[...pairMap.values()].sort((a,b)=>a[0]-b[0]||a[1]-b[1]),faceIds:sortedFaces(faceIds)});
    }
    return yield* visit(address);
  }
  function materialize(day,address){const steps=materializeSteps(day,address);let r;do{r=steps.next();}while(!r.done);return r.value;}
  async function materializeAsync(day,address,{signal,yieldTask=()=>new Promise(resolve=>setTimeout(resolve,0)),sliceMs=12}={}){
    if(typeof yieldTask!=='function'||!Number.isFinite(sliceMs)||sliceMs<=0)throw Error('invalid analytic cooperative scheduler');
    const steps=materializeSteps(day,address);let stamp=performance.now();
    try{for(;;){signal?.throwIfAborted();const r=steps.next();if(r.done)return r.value;if(performance.now()-stamp>=sliceMs){await yieldTask();signal?.throwIfAborted();stamp=performance.now();}}}finally{steps.return();}
  }
  let directDay=null,direct=null;
  function displaySampler(day){
    if(!dateLike(day)||projectedDay!==undefined&&projectedDay!==day||hierarchy?.projectedDay!==undefined&&hierarchy.projectedDay!==day)throw Error('invalid projected display source date');
    if(directDay===day)return direct;
    if(!closedPlanarVerified){direct=()=>hold('uncertified planar source closure');directDay=day;return direct;}
    const owner=new Map();for(const [id,rows]of histories){const r=rows.find(row=>active(row,day));if(r?.ids.length)owner.set(id,r.ids);}
    if(Array.isArray(arcs)&&!dateState(day).certified){direct=()=>hold('uncertified planar source closure');directDay=day;return direct;}
    const edges=getEdges(day,owner,true);if(edges.length>maxIndexedSegments)throw Error('source segment budget exceeded');
    direct=directDisplaySampler(edges,owner,dateHierarchy(hierarchy,day),physicalRole,band,envelope,maxBandRefs);directDay=day;return direct;
  }
  function materializeVectorDisplay(day,address){
    const data=dateState(day),bounds=tileBounds(address);
    if(!data.certified)throw Error('Uncertified vector source closure');
    if(cmp(bounds[1],band[0])<0||cmp(bounds[3],band[1])>0)throw Error('Incomplete vector source band');
    const sample=displaySampler(day);
    const scopeBounds=[...data.hierarchy.scopesByFace.values()].flatMap(rows=>rows.map(row=>row.exactBounds));
    return buildVectorArrangement(address,{getCandidates:b=>data.index.local?.(b)??data.index(b),sample,physicalRole,scopeBounds,
      resolve:(faces,p)=>winner(faces,faces.length>1&&!physicalRole?hierarchyPairs(data.hierarchy,data.owner,p,faces):[],physicalRole),maxEdges,maxDepth,maxOverflowDepth,maxCells,maxExactEdges});
  }
  // Fingerprint the inputs affecting an exact local display arrangement,
  // independently from date and owner labels. Use the same already-indexed
  // active edges, sampler and hierarchy as the actual compiler; do not
  // reparse the full source band for each root.
  function vectorEpochFingerprint(day,address){
    const data=dateState(day),b=tileBounds(address);
    if(!data.certified||cmp(b[1],band[0])<0||cmp(b[3],band[1])>0)throw Error('Uncertified vector epoch source');
    const local=[],faces=new Set();
    for(const e of data.index.local?.(b)??data.index(b)){
      if(cmp(max(e.a[0],e.b[0]),b[0])<0||cmp(min(e.a[0],e.b[0]),b[2])>0||cmp(max(e.a[1],e.b[1]),b[1])<0||cmp(min(e.a[1],e.b[1]),b[3])>0)continue;
      const q=clip(e.a,e.b,b);if(!q||same(...q))continue;
      // Preserve multiplicity and ordering: coincident signed incidence is
      // not a geometric set. No rounding or owner-chain alias is allowed.
      local.push([e.arcId,e.offset,pointFmt(e.a),pointFmt(e.b),pointFmt(q[0]),pointFmt(q[1]),e.left,e.right]);
      if(e.left)faces.add(e.left);if(e.right)faces.add(e.right);
    }
    const sample=displaySampler(day);let anchor=null,seed=null;
    for(const ix of [7,3,10,1,12]){if(anchor)break;for(const iy of [8,4,12,1,16]){
      const p=[add(b[0],mul(sub(b[2],b[0]),rational(BigInt(ix),13n))),add(b[1],mul(sub(b[3],b[1]),rational(BigInt(iy),17n)))];
      const result=sample(pointFmt(p));if(result.kind==='boundary')continue;
      if(result.kind!=='face')throw Error('Unadmitted vector epoch anchor '+result.reason);
      anchor=pointFmt(p);seed=result.faces;for(const f of seed)faces.add(f);break;
    }}
    if(!anchor)throw Error('No certified vector epoch interior anchor');
    const boxes=new Set(),pairs=new Set();
    for(const [child,scopes]of data.hierarchy.scopesByFace)for(const scope of scopes){
      const q=scope.exactBounds;
      if(cmp(q[0],b[2])>=0||cmp(q[2],b[0])<=0||cmp(q[1],b[3])>=0||cmp(q[3],b[1])<=0)continue;
      const box=q.map(fmt);boxes.add(JSON.stringify(box)); // even unrelated scopes split arrangement slabs
      const object=data.owner.get(child)?.at(-1);
      if(!faces.has(child)||!object||scope.childId&&scope.childId!==object)continue;
      for(const r of data.hierarchy.relationsByChild.get(object)??[]){
        if(scope.relationId&&scope.relationId!==r.id||scope.parentId&&scope.parentId!==r.parentId)continue;
        for(const parent of faces)if(parent!==child&&data.owner.get(parent)?.at(-1)===r.parentId)pairs.add(JSON.stringify([parent,child,box]));
      }
    }
    const semantic=[...faces].sort((a,b)=>a-b).map(f=>[f,data.owner.get(f)??[]]);
    const geometryKey=hash([address,band.map(fmt),envelope.map(fmt),local,anchor,seed]),admissionKey=hash([[...boxes].sort(),[...pairs].sort()]),semanticKey=hash(semantic);
    const structuralKey=hash(['vector-local-epoch-v1',geometryKey,admissionKey,physicalRole,maxEdges,maxFaces,maxCells,maxDepth,maxBudgetDepth,maxOverflowDepth,maxExactEdges,maxExactFaces,vectorFastUniform,exactOnlyFallback]);
    return {structuralKey,geometryKey,admissionKey,semanticKey};
  }
  return {materialize,materializeAsync,materializeVectorDisplay,vectorEpochFingerprint,displaySampler,query:queryCanonicalCell,releaseDate(){cachedDay=null;state=null;directDay=null;direct=null;}};

}
function inside(bounds,p){return cmp(p[0],bounds[0])>=0&&cmp(p[0],bounds[2])<0&&cmp(p[1],bounds[1])>=0&&cmp(p[1],bounds[3])<0;}
export function verifyCanonicalCell(cell){
  try{return cell?.schemaVersion===1&&typeof cell.sha256==='string'&&cellHash(cell)===cell.sha256&&Array.isArray(cell.children)&&JSON.stringify(cell.bounds)===JSON.stringify(tileBounds(cell.address).map(num));}catch{return false;}
}
const decodedCells=new WeakMap();
export function queryCanonicalCell(cell,rawPoint){
  let p,bounds;
  try{p=point(rawPoint);bounds=tileBounds(cell.address);}catch{return{kind:'hold',reason:'invalid tile query'};}
  if(!inside(bounds,p))return{kind:'hold',reason:'point outside tile'};
  // Persisted tile verification is once per loaded object; consumers must treat
  // verified content as immutable. Its source identity includes child refs.
  let decoded=decodedCells.get(cell);
  if(!decoded){
    if(!verifyCanonicalCell(cell))return{kind:'hold',reason:'invalid tile digest'};
    const q=JSON.parse(JSON.stringify(cell.payload));decoded={q,edges:[],anchors:[],address:{...cell.address},sha256:cell.sha256};
    try{
      if(q.kind==='vector'||q.kind==='exact'){
        decoded.edges=q.segments.map(e=>({...e,a:point(e.a),b:point(e.b)}));
        decoded.anchors=q.anchors.map(a=>({...a,from:rat(a.from),to:rat(a.to)}));
      }
    }catch{return{kind:'hold',reason:'invalid exact tile payload'};}
    decodedCells.set(cell,decoded);
  }
  if(!cmpAddress(cell.address,decoded.address)||cell.sha256!==decoded.sha256)return{kind:'hold',reason:'modified tile identity'};
  const {q}=decoded;
  const physicalRole=q.physicalRole??null;
  if(physicalRole&&(typeof physicalRole!=='string'||!Object.hasOwn(PHYSICAL_ROLES,physicalRole)))return{kind:'hold',reason:'invalid physical tile role'};
  const tagged=result=>physicalRole?{...result,physicalRole}:result;
  if(q.kind==='hold')return{kind:'hold',reason:q.reason,...(q.witness?{witness:q.witness}:{})};
  if(q.kind==='uniform')return tagged({kind:'face',face:q.face,faces:q.faces});
  if(q.kind==='branch'){
    const ref=q.children.find(c=>inside(tileBounds(c.address),p));
    const child=ref&&cell.children.find(c=>cmpAddress(c.address,ref.address)&&c.sha256===ref.sha256&&(c.payload.physicalRole??null)===physicalRole);
    return child?queryCanonicalCell(child,p):{kind:'hold',reason:'missing tile child'};
  }
  if(q.kind!=='vector'&&q.kind!=='exact')return{kind:'hold',reason:'unsupported tile payload'};
  const anchor=decoded.anchors.find(a=>cmp(p[1],a.from)>=0&&cmp(p[1],a.to)<0);
  if(!anchor)return{kind:'hold',reason:'missing exact winding anchor'};
  const activeFaces=cmp(p[1],anchor.from)===0?anchor.atFaces:anchor.faces;
  const w=new Map(activeFaces.map(f=>[f,1])),boundary=new Set();
  for(const e of decoded.edges){
    if(on(e.a,e.b,p)){if(e.left)boundary.add(e.left);if(e.right)boundary.add(e.right);}
    const g=crossing(e,p[1]);
    if(g&&cmp(g.x,bounds[0])>0&&cmp(g.x,p[0])<0){touch(w,g.west,-1);touch(w,g.east,1);}
  }
  const faces=stack(w);if(boundary.size)return tagged({kind:'boundary',faces:sortedFaces([...boundary,...(faces??[])])});
  const face=winner(faces,q.approvedPairs??[],physicalRole);
  return face===null?{kind:'hold',reason:'unadmitted exact query winding'}:tagged({kind:'face',face,faces});
}
