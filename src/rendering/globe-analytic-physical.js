import {sha256String} from './globe-analytic-sha256.js';
import {rat, rational, point, cmp, add, sub, mul, fmt, same, zero, tileBounds} from './globe-analytic-rational.js';

const ROLES=Object.freeze(['land','water','lake']);
const MIN_DAY='0001-01-01',MAX_DAY='9999-12-31';
const FORMAT='pando-analytic-physical-source-v3';
const fail=message=>{throw Error('Analytic physical source: '+message);};
const sha=value=>sha256String(JSON.stringify(value));
const rootLatitudeDependencies=new WeakMap();

function date(value,otherwise) {
  value??=otherwise;
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<MIN_DAY||value>MAX_DAY)fail('invalid day');
  const d=new Date(value+'T00:00:00.000Z');
  if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==value)fail('invalid calendar day');
  return value;
}
function stableId(key,seen) {
  const id=Number.parseInt(sha(key).slice(0,13),16);
  if(!Number.isSafeInteger(id)||id===0)fail('invalid stable identifier');
  if(seen.has(id)&&seen.get(id)!==key)fail('stable identifier collision');
  seen.set(id,key);return id;
}
function analyzeRing(input,index,where) {
  if(!Array.isArray(input)||input.length<4)fail('incomplete ring '+where);
  const raw=[],points=[];
  let minY=null,maxY=null;
  for(const p of input) {
    const q=point(p);
    if(!q.every((r,i)=>cmp(r,rational(BigInt(i?90:180)))<=0&&cmp(r,rational(-BigInt(i?90:180)))>=0))fail('source point outside world '+where);
    if(points.length) {
      const dx=sub(q[0],points.at(-1)[0]);
      if(cmp(dx,rational(180n))>0||cmp(dx,rational(-180n))<0)fail('uncut antimeridian source edge '+where);
    }
    points.push(q);raw.push(Object.freeze([...p]));
    minY=minY===null||cmp(q[1],minY)<0?q[1]:minY;
    maxY=maxY===null||cmp(q[1],maxY)>0?q[1]:maxY;
  }
  if(!same(points[0],points.at(-1)))fail('source ring must be exactly closed '+where);
  let twice=zero;
  const origin=points[0],p=points.map(q=>[sub(q[0],origin[0]),sub(q[1],origin[1])]);
  for(let i=1;i<p.length;i++)twice=add(twice,sub(mul(p[i-1][0],p[i][1]),mul(p[i-1][1],p[i][0])));
  const sign=cmp(twice,zero);if(!sign)fail('zero-area source ring '+where);
  const pointsRaw=Object.freeze(raw);
  return {points:pointsRaw,sourceSha256:sha(pointsRaw),interiorLeft:(sign>0)===(index===0),
    latitude:Object.freeze([fmt(minY),fmt(maxY)])};
}
// Long/spanning source rings partition only at existing raw vertices.
const latitudeCmp=(a,b)=>typeof a==='number'&&typeof b==='number'?Math.sign(a-b):cmp(rat(a),rat(b));
function latitudeBin(value,lower){
 let lo=0,hi=36;
 while(lo<hi){const mid=(lo+hi)>>>1,c=latitudeCmp(value,-90+5*mid);if(c>0||!lower&&c===0)lo=mid+1;else hi=mid;}
 return Math.max(0,Math.min(35,lo-1));
}
function sourceRingRuns(ring){
 const p=ring.points;
 if(p.length<=1025&&cmp(sub(rat(ring.latitude[1]),rat(ring.latitude[0])),rational(5n))<=0)return[{...ring,sourceOffset:0,sourceRingSha256:ring.sourceSha256}];
 const out=[];let start=0,prior=null,prevBins=[latitudeBin(p[0][1],true),latitudeBin(p[0][1],false)];
 function flush(end){
  if(end<=start)return;
  const points=Object.freeze(p.slice(start,end+1));let min=points[0][1],max=min;
  for(const q of points){if(latitudeCmp(q[1],min)<0)min=q[1];if(latitudeCmp(q[1],max)>0)max=q[1];}
  out.push({points,sourceSha256:sha(points),latitude:Object.freeze([fmt(rat(min)),fmt(rat(max))]),sourceOffset:start,sourceRingSha256:ring.sourceSha256,interiorLeft:ring.interiorLeft});start=end;
 }
 for(let i=1;i<p.length;i++){
  const bins=[latitudeBin(p[i][1],true),latitudeBin(p[i][1],false)],span=Math.min(prevBins[0],bins[0])+':'+Math.max(prevBins[1],bins[1]);
  if(prior!==null&&(span!==prior||i-1-start>=1024))flush(i-1);
  prior=span;prevBins=bins;
 }
 flush(p.length-1);
 if(out.reduce((n,r)=>n+r.points.length-1,0)!==p.length-1)fail('incomplete raw edge run partition');
 return out;
}

// IEEE-754 numeric points are exact dyadics; accumulate the shoelace
// determinant as integer mantissas at a common exponent, without a GCD per
// edge. Non-dyadic rational sources retain the general exact path.
const immutableRingRuns=new WeakMap(),numBits=new DataView(new ArrayBuffer(8));
function dyadic(v){if(!v)return [0n,0];numBits.setFloat64(0,v);const w=numBits.getBigUint64(0),e=Number((w>>52n)&2047n),m=(w&((1n<<52n)-1n))+(e?1n<<52n:0n);return [(w>>63n)?-m:m,Math.max(1,e)-1075];}
function analyzeNumericRing(input,index,where){
 const raw=[];let minY=Infinity,maxY=-Infinity,previous=null,n=0n,k=0;
 function term(m,e){if(!m)return;if(!n){n=m;k=e;}else if(e<k){n=(n<<BigInt(k-e))+m;k=e;}else n+=m<<BigInt(e-k);}
 for(const p of input){
  if(!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite)||Math.abs(p[0])>180||Math.abs(p[1])>90)fail('invalid numeric source point '+where);
  if(previous){const delta=Math.abs(p[0]-previous[0]);if(delta>180||delta===180&&(cmp(sub(rat(p[0]),rat(previous[0])),rational(180n))>0||cmp(sub(rat(p[0]),rat(previous[0])),rational(-180n))<0))fail('uncut antimeridian source edge '+where);}
  const x=dyadic(p[0]),y=dyadic(p[1]);if(previous){term(previous[2][0]*y[0],previous[2][1]+y[1]);term(-previous[3][0]*x[0],previous[3][1]+x[1]);}
  previous=[p[0],p[1],x,y];minY=Math.min(minY,p[1]);maxY=Math.max(maxY,p[1]);raw.push(Object.isFrozen(p)?p:Object.freeze([...p]));
 }
 if(input[0][0]!==input.at(-1)[0]||input[0][1]!==input.at(-1)[1])fail('source ring must be exactly closed '+where);if(!n)fail('zero-area source ring '+where);
 const points=Object.freeze(raw);return {points,sourceSha256:sha(points),interiorLeft:(n>0n)===(index===0),latitude:Object.freeze([fmt(rat(minY)),fmt(rat(maxY))])};
}
function exactRingRuns(input,index,where){
 if(!Array.isArray(input)||input.length<4)fail('incomplete ring '+where);
 const cached=immutableRingRuns.get(input),role=index===0?0:1;if(cached?.has(role))return cached.get(role);
 const numeric=input.every(p=>Array.isArray(p)&&p.length===2&&p.every(x=>typeof x==='number'));
 const runs=sourceRingRuns(numeric?analyzeNumericRing(input,index,where):analyzeRing(input,index,where));
 if(Object.isFrozen(input)&&input.every(p=>Object.isFrozen(p))){const m=cached??new Map();m.set(role,runs);immutableRingRuns.set(input,m);}return runs;
}

function normalizeRow(row,faceIds,arcIds) {
  if(!row||!ROLES.includes(row.role)||typeof row.id!=='string'||!row.id)fail('invalid role or identity');
  const key=JSON.stringify([row.role,row.id]),from=date(row.from,MIN_DAY),to=date(row.to,MAX_DAY);
  if(from>to)fail('reversed source lifetime '+key);
  const polygons=row.geometry?.type==='Polygon'?[row.geometry.coordinates]:
    row.geometry?.type==='MultiPolygon'?row.geometry.coordinates:null;
  if(!Array.isArray(polygons)||!polygons.length)fail('missing polygon geometry '+key);
  const face=stableId(JSON.stringify(['face',key]),faceIds),arcs=[],ordinals=new Map();
  for(let pi=0;pi<polygons.length;pi++) {
    const polygon=polygons[pi];if(!Array.isArray(polygon)||!polygon.length)fail('missing exterior ring '+key);
    for(let ri=0;ri<polygon.length;ri++) {
      for(const run of exactRingRuns(polygon[ri],ri,key+'/'+pi+'/'+ri)){
        const runKey=JSON.stringify([run.sourceSha256,run.interiorLeft]),ordinal=ordinals.get(runKey)??0;ordinals.set(runKey,ordinal+1);
        const id=stableId(JSON.stringify(['arc',key,runKey,ordinal]),arcIds);
        arcs.push(Object.freeze({id,left:run.interiorLeft?face:0,right:run.interiorLeft?0:face,points:run.points,sourceSha256:run.sourceSha256,latitude:run.latitude,sourceRingSha256:run.sourceRingSha256,sourceOffset:run.sourceOffset,sourcePath:Object.freeze([pi,ri])}));
      }
    }
  }
  const minZoom=row.minZoom??0;
  if(typeof minZoom!=='number'||!Number.isFinite(minZoom)||minZoom<0)fail('invalid minimum zoom '+key);
  const palette=Object.freeze({...(row.properties??{}),id:row.id,role:row.role,face,minZoom,
    ...(row.name!==undefined?{name:row.name}:{}),...(row.color!==undefined?{color:row.color}:{})});
  return Object.freeze({key,role:row.role,id:row.id,face,from,to,minZoom,palette,arcs:Object.freeze(arcs)});
}
function geometryKey(row) {return sha(row.arcs.map(a=>[a.id,a.left,a.right,a.sourceSha256]));}

// Exact closed source rings, not globally overlap-free. The compiler still
// proves every arrangement. Builtin lake visibility affects only its palette.
export function createAnalyticPhysicalCatalog(rows) {
  if(!Array.isArray(rows))fail('records required');
  const faceIds=new Map(),arcIds=new Map();
  const records=rows.map(r=>normalizeRow(r,faceIds,arcIds)).sort((a,b)=>a.key.localeCompare(b.key)||a.from.localeCompare(b.from));
  for(let i=1;i<records.length;i++)
    if(records[i-1].key===records[i].key&&records[i-1].to>=records[i].from)fail('overlapping source lifetimes '+records[i].key);
  const lakeGeometry=new Map();
  for(const q of records)if(q.role==='lake') {
    const previous=lakeGeometry.get(q.key);
    if(previous&&geometryKey(previous)!==geometryKey(q))fail('immutable lake geometry differs '+q.key);
    if(!previous)lakeGeometry.set(q.key,q);
  }
  let lakeLayer=null;
  function frame(day,{hiddenLakeIds=[],lakesVisible=true,zoom=Infinity}={}) {
    const at=date(day,null);
    if(typeof zoom!=='number'||Number.isNaN(zoom)||zoom<0)fail('invalid zoom');
    if(!Array.isArray(hiddenLakeIds)||hiddenLakeIds.some(x=>typeof x!=='string')||typeof lakesVisible!=='boolean')fail('invalid lake visibility');
    const hidden=new Set(hiddenLakeIds),layers={},palette={};
    for(const role of ROLES) {
      const selected=records.filter(q=>q.role===role&&q.from<=at&&at<=q.to),selectedByKey=new Map(selected.map(q=>[q.key,q]));
      const active=role==='lake'?[...lakeGeometry.values()]:selected,colors={};
      for(const q of active) {
        const current=selectedByKey.get(q.key);
        colors[q.face]=role==='lake'?Object.freeze({...((current??q).palette),
          active:Boolean(current&&lakesVisible&&current.minZoom<=zoom&&!hidden.has(q.id))}):q.palette;
      }
      if(role==='lake'&&lakeLayer){layers[role]=lakeLayer;palette[role]=Object.freeze(colors);continue;}
      const arcs=active.flatMap(q=>q.arcs),history={};
      let minY=null,maxY=null;
      for(const q of active) {
        history[q.face]=Object.freeze([Object.freeze({from:role==='lake'?MIN_DAY:q.from,to:role==='lake'?MAX_DAY:q.to,ids:Object.freeze([q.key])})]);
        for(const arc of q.arcs) {
          const lo=rat(arc.latitude[0]),hi=rat(arc.latitude[1]);
          if(minY===null||cmp(lo,minY)<0)minY=lo;
          if(maxY===null||cmp(hi,maxY)>0)maxY=hi;
        }
      }
      layers[role]=Object.freeze({arcs:Object.freeze(arcs),ownerHistories:Object.freeze(history),closedPlanarVerified:true,
        physicalUnion:Object.freeze({role:({land:'land',water:'datedWater',lake:'builtinLake'})[role],faceIds:Object.freeze(active.map(q=>q.face))}),
        latitudeEnvelope:Object.freeze(minY?[fmt(minY),fmt(maxY)]:[-90,90]),bandBounds:Object.freeze([-90,90])});
      if(role==='lake')lakeLayer=layers[role];
      palette[role]=Object.freeze(colors);
    }
    return Object.freeze({format:FORMAT,day:at,layers:Object.freeze(layers),palette:Object.freeze(palette)});
  }
  return Object.freeze({format:FORMAT,frame});
}

export function physicalRootKey(frame,role,address,{compilerVersion='pando-exact-source-v1',uniformProofKey='closed-world-zero-exterior-v1'}={}) {
  if(frame?.format!==FORMAT||!ROLES.includes(role)||!compilerVersion||!uniformProofKey)fail('invalid root dependency contract');
  const {depth,x,y}=address,bounds=tileBounds(address),bottom=bounds[1],top=bounds[3];
  const layer=frame.layers[role],rowKey=depth+':'+y;
  let rows=rootLatitudeDependencies.get(layer);
  if(!rows){rows=new Map();rootLatitudeDependencies.set(layer,rows);}
  let deps=rows.get(rowKey);
  if(deps){rows.delete(rowKey);rows.set(rowKey,deps);}
  else {
    deps=layer.arcs.filter(a=>cmp(rat(a.latitude[0]),top)<=0&&cmp(rat(a.latitude[1]),bottom)>=0)
      .map(a=>[a.id,a.left,a.right,a.sourceSha256]).sort((a,b)=>a[0]-b[0]);
    rows.set(rowKey,deps);
    while(rows.size>128)rows.delete(rows.keys().next().value);
  }
  return sha([FORMAT,compilerVersion,uniformProofKey,role,depth,x,y,deps]);
}

export function composePhysicalSample(samples,{lakesVisible=true,palette}={}) {
  const roles=['land','country','water',...(lakesVisible?['lake']:[])];
  let result={kind:'paint',role:'ocean',face:0};
  for(const role of roles) {
    const q=samples?.[role];
    if(!q||q.kind==='hold')return {kind:'hold',role,reason:q?.reason??'missing source sample'};
    const lakeActive=face=>role!=='lake'||(typeof palette?.lake?.[face]?.active==='boolean'?palette.lake[face].active:null);
    if(q.kind==='face'&&Number.isSafeInteger(q.face)&&q.face>=0) {
      if(q.face) {
        const exactFaces=role==='country'?[q.face]:q.faces??[q.face];
        if(!Array.isArray(exactFaces)||!exactFaces.includes(q.face)||exactFaces.some(f=>!Number.isSafeInteger(f)||f<=0))return {kind:'hold',role,reason:'invalid physical face stack'};
        const ids=[...new Set(exactFaces)].sort((a,b)=>a-b);
        if(ids.some(f=>lakeActive(f)===null))return {kind:'hold',role,reason:'missing lake activation palette'};
        const active=ids.filter(f=>lakeActive(f));
        if(active.length)result={kind:'paint',role,face:active[0],...(active.length>1?{faces:active}:{})};
      }
      continue;
    }
    if(q.kind==='boundary'&&Array.isArray(q.faces)&&q.faces.every(f=>Number.isSafeInteger(f)&&f>=0)) {
      const ids=[...new Set(q.faces.filter(Boolean))].sort((a,b)=>a-b);
      if(ids.some(f=>lakeActive(f)===null))return {kind:'hold',role,reason:'missing lake activation palette'};
      const faces=ids.filter(f=>lakeActive(f));
      if(faces.length)result={kind:'boundary',role,faces};
      continue;
    }
    return {kind:'hold',role,reason:'invalid source sample'};
  }
  return result;
}
