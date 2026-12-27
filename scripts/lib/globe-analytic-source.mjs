import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {decodeFaceTopology} from './globe-face-topology.mjs';
import {validDay as dateOK,nextDay as nextAnalyticDay} from './globe-analytic-date.mjs';
export {nextAnalyticDay};

export const analyticWorldRoot = 'assets/data/territories/faces/world/';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hashJSON = value => sha(JSON.stringify(value));
const integer = Number.isSafeInteger;
const view = new DataView(new ArrayBuffer(8));
const verifiedClosures = new WeakSet();

// Capture exactly the fields consumed by the archive and SQLite while
// serializing the candidate. Never retain a mutable reference to its model.
// Imported editions still go through the ordinary complete JSON reader.
const manifestHeaders=new WeakMap();
const repairSections=new WeakMap();
function freezeSource(value){
 if(!value||typeof value!=='object')return;
 for(const child of Array.isArray(value)?value:Object.values(value))freezeSource(child);
 Object.freeze(value);
}
function encodeRepairs(value,prior,revision){
 // The archive reader is immutable. Only admit its original section once,
 // never a candidate. Replacements or deletions require a fresh encoding.
 let saved=repairSections.get(prior);
 if(saved?.revision!==revision){
  freezeSource(prior);
  const keys=Object.keys(prior);
  saved={revision,keys,bytes:Buffer.from(JSON.stringify(prior))};
  repairSections.set(prior,saved);
 }
 const keys=Object.keys(value);
 if(saved.keys.some((key,i)=>keys[i]!==key||value[key]!==prior[key]))return [Buffer.from(JSON.stringify(value))];
 if(keys.length===saved.keys.length)return [saved.bytes];
 const extra=keys.slice(saved.keys.length).map(k=>JSON.stringify(k)+':'+JSON.stringify(value[k]));
 return [saved.bytes.subarray(0,-1),Buffer.from((saved.keys.length?',':'')+extra.join(',')+'}')];
}
export function encodeFaceManifest(manifest,prior){
 const fields=[Buffer.from('{')],header=[];
 for(const [name,value] of Object.entries(manifest)){
  const prefix=(fields.length===1?'':',')+JSON.stringify(name)+':';
  if(name==='outlineRepairs'&&prior?.outlineRepairs&&manifest.history?.previous){
   fields.push(Buffer.from(prefix),...encodeRepairs(value,prior.outlineRepairs,manifest.history.previous));
   continue;
  }
  const json=JSON.stringify(value);
  if(json===undefined)continue;
  fields.push(Buffer.from(prefix),Buffer.from(json));
  if(name==='chunks'){
   const receipts=Object.fromEntries(Object.entries(value).map(([kind,specs])=>
    [kind,specs.map(({file,sha256})=>({file,sha256}))]));
   header.push('"chunks":'+JSON.stringify(receipts));
  }else if(['schemaVersion','parent','decisions','periods','variants','history','renderIndex'].includes(name))
   header.push(JSON.stringify(name)+':'+json);
 }
 fields.push(Buffer.from('}'));
 const bytes=Buffer.concat(fields);
 manifestHeaders.set(bytes,{hash:sha(bytes),json:'{'+header.join(',')+'}'});
 return bytes;
}
export function faceManifestHeader(bytes){
 const saved=manifestHeaders.get(bytes);
 if(!saved)return JSON.parse(bytes);
 if(sha(bytes)!==saved.hash)throw Error('Modified face manifest after serialization');
 return JSON.parse(saved.json);
}

// The manifest is always read at the selected pin. Only missing content is
// requested from the archive, in a single batch shared by both consumers.
export function createAnalyticInputReader(read,readBatch,reuse,progress=()=>{}){
 const manifestPath=analyticWorldRoot+'manifest.json',files=new Map();
 let manifest,index;
 function getIndex(){
  if(!index){
   const m=reader.manifest??JSON.parse(manifest??=read(manifestPath));
   index=new Map(Object.values(m.chunks).flat().map(s=>[s.file,s]));
   for(const name of ['variants','periods','decisions'])if(m[name])index.set(name+'.json',{file:name+'.json',sha256:m[name]});
  }
  return index;
 }
 function prepare(specs){
  const missing=new Map();
  for(const spec of specs){
   if(files.has(spec.sha256))continue;
   const bytes=reuse?.get('analytic-input',spec.sha256);
   if(bytes&&sha(bytes)===spec.sha256)files.set(spec.sha256,bytes);
   else if(getIndex().get(spec.file)?.sha256===spec.sha256)missing.set(analyticWorldRoot+spec.file,spec.sha256);
  }
  if(!missing.size)return;
  progress('analytic inputs read '+missing.size);
  const batch=readBatch?.([...missing.keys()]);
  for(const [key,digest] of missing){
   const bytes=batch?batch.get(key):read(key);
   if(!bytes||sha(bytes)!==digest)throw Error('Invalid pinned analytic input '+key);
   reuse?.put('analytic-input',digest,bytes);
   files.set(digest,bytes);
  }
 }
 function part(spec){
  if(!files.has(spec.sha256))prepare([spec]);
  return files.get(spec.sha256);
 }
 function reader(path){
  if(path===manifestPath)return manifest??=read(path);
  if(!path.startsWith(analyticWorldRoot))return read(path);
  const spec=getIndex().get(path.slice(analyticWorldRoot.length));
  if(!spec)throw Error('Undeclared analytic input '+path);
  return part(spec);
 }
 return Object.assign(reader,{prepare,part});
}

function interval(from,to) {
  if (!dateOK(from) || !dateOK(to) || from>to) throw Error('Invalid source interval '+from+' '+to);
}

export function exactAnalyticFraction(x) {
  if (typeof x === 'string') {
    if (!/^-?\d+(?:\/[1-9]\d*)?$/.test(x)) throw Error('Invalid rational coordinate');
    const [n,d='1']=x.split('/');
    return [BigInt(n),BigInt(d)];
  }
  if (!Number.isFinite(x)) throw Error('Invalid coordinate');
  view.setFloat64(0,x);
  const bits=view.getBigUint64(0);
  const neg=bits>>63n, exp=Number((bits>>52n)&2047n), mant=bits&((1n<<52n)-1n);
  const n=(exp?mant+(1n<<52n):mant)*(neg?-1n:1n), e=(exp||1)-1023-52;
  return e>=0?[n<<BigInt(e),1n]:[n,1n<<BigInt(-e)];
}

function compare(a,b) {
  if (typeof a==='number' && typeof b==='number') return Math.sign(a-b);
  const [n,d]=exactAnalyticFraction(a),[m,e]=exactAnalyticFraction(b),s=n*e-m*d;
  return s<0n?-1:s>0n?1:0;
}

export function validatePoint(point) {
  if (!Array.isArray(point) || point.length!==2 ||
      point.some(x=>typeof x!=='string'&&!Number.isFinite(x)) ||
      compare(point[0],-180)<0 || compare(point[0],180)>0 ||
      compare(point[1],-90)<0 || compare(point[1],90)>0) throw Error('Invalid raw face point');
  return point;
}

function count(manifest,kind) {
  return manifest.chunks[kind].reduce((n,s)=>n+s.count,0);
}

function bandHit(a,b,min,max) {
  return !(compare(a[1],min)<0&&compare(b[1],min)<0 || compare(a[1],max)>0&&compare(b[1],max)>0);
}

// Compact large native archives without changing exact raw coordinates.
// Fraction strings are stored separately; numeric originals stay Float64.
function packedTopology(rows,manifest) {
  const n=count(manifest,'vertex'), xy=new Float64Array(n*2), raw=new Map();
  let index=0;
  for (const point of rows('vertex')) {
    validatePoint(point);
    for (let j=0;j<2;j++) {
      const pos=2*index+j;
      if (typeof point[j]==='string') raw.set(pos,point[j]);
      else xy[pos]=point[j];
    }
    index++;
  }
  if(index!==n) throw Error('Vertex count mismatch');
  function point(id) {
    if(!integer(id)||id<0||id>=n)throw Error('Invalid run vertex '+id);
    return [raw.get(2*id)??xy[2*id],raw.get(2*id+1)??xy[2*id+1]];
  }
  const shards=[];
  let start=1;
  for(const spec of manifest.chunks.run) {
    const values=rows.chunk(spec),size=values.reduce((sum,r)=>sum+r.length,0);
    const ids=new Uint32Array(size),offsets=new Uint32Array(values.length+1);
    let pos=0;
    for(const [i,r] of values.entries()) {
      if(!Array.isArray(r)||r.length<2)throw Error('Short boundary run');
      offsets[i]=pos;
      for(const id of r) {
        if(!integer(id)||id<0||id>=n)throw Error('Invalid run vertex');
        ids[pos++]=id;
      }
    }
    offsets[values.length]=pos;
    shards.push({start,end:start+values.length,ids,offsets});
    start+=values.length;
  }
  function run(ref) {
    const id=Math.abs(ref);
    if(!integer(ref)||!id)throw Error('Invalid boundary run');
    let lo=0,hi=shards.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(shards[mid].end<=id)lo=mid+1;else hi=mid;}
    const shard=shards[lo];
    if(!shard||id<shard.start)throw Error('Missing run '+id);
    const i=id-shard.start;
    return shard.ids.subarray(shard.offsets[i],shard.offsets[i+1]);
  }
  return {
    path(refs,id) {
      if(!Array.isArray(refs)||!refs.length)throw Error('Empty territorial arc');
      const points=[];
      let tail=null;
      for(const ref of refs) {
        const rr=run(ref);
        for(let j=0;j<rr.length;j++) {
          const v=rr[ref>0?j:rr.length-1-j];
          if(j===0&&tail!==null) {
            if(v!==tail)throw Error('Disconnected territorial arc '+id);
          } else points.push(point(v));
          tail=v;
        }
      }
      return {points,sourceSha256:hashJSON(points)};
    }
  };
}

export function readAnalyticNativeSource(read,{root=analyticWorldRoot,packedThreshold=50000}={}) {
  const bytes=read(root+'manifest.json'), manifest=JSON.parse(bytes), sourceDigest=sha(bytes);
  if(manifest.schemaVersion!==2||manifest.parent!=='world') throw Error('Unsupported native source');
  function file(name,hash) {
    const b=read(root+name);
    if(sha(b)!==hash)throw Error('Native source content mismatch '+name);
    return JSON.parse(b);
  }
  function chunk(spec) {
    const a=file(spec.file,spec.sha256);
    if(!Array.isArray(a)||a.length!==spec.count)throw Error('Native source count mismatch '+spec.file);
    return a;
  }
  function* rows(type) {
    for(const [i,spec] of manifest.chunks[type].entries()) {
      if(spec.file!==type+'/'+String(i).padStart(5,'0')+'.json')throw Error('Unexpected native chunk '+spec.file);
      yield*chunk(spec);
    }
  }
  rows.chunk=chunk;
  let topology;
  if(count(manifest,'vertex')<=packedThreshold) {
    const t=decodeFaceTopology(rows,raw=>({raw:validatePoint(raw)}));
    topology={path(ref,id){const r=t.path(ref,id);return {points:r.result.map(p=>p.raw),sourceSha256:r.hash};}};
  } else topology=packedTopology(rows,manifest);
  const variants=new Map();
  if(manifest.variants)for(const [id,from,to,refs] of file('variants.json',manifest.variants)) {
    interval(from,to);
    if(!integer(id)||id<=0)throw Error('Invalid variant id');
    const r=variants.get(id)??[];
    r.push({from,to,refs});variants.set(id,r);
  }
  for(const r of variants.values()) {
    r.sort((a,b)=>a.from.localeCompare(b.from));
    if(r.some((v,i)=>i&&r[i-1].to>=v.from))throw Error('Overlapping source variants');
  }
  function* iterateArcs(ids=null) {
    const seen=new Set();
    for(const [id,left,right,refs] of rows('arc')) {
      if(!integer(id)||id<=0||!integer(left)||!integer(right)||left<0||right<0||left===right||seen.has(id))throw Error('Invalid native arc '+id);
      seen.add(id);
      if(ids&&!ids.has(id))continue;
      const base=topology.path(refs,id);
      const alternates=(variants.get(id)??[]).map(v=>({...topology.path(v.refs,id),from:v.from,to:v.to}));
      yield {id,left,right,...base,variants:alternates};
    }
    if([...variants.keys()].some(id=>!seen.has(id)))throw Error('Orphan arc variant');
  }
  function ownerHistories(faces=null) {
    const histories=new Map();
    for(const [face,from,to,ids] of rows('owner')) {
      interval(from,to);
      if(!integer(face)||face<=0||!Array.isArray(ids)||ids.some(x=>typeof x!=='string'||!x))throw Error('Invalid native owner');
      if(faces&&!faces.has(face))continue;
      const r=histories.get(face)??[];
      r.push({from,to,ids});histories.set(face,r);
    }
    for(const [f,r] of histories) {
      r.sort((a,b)=>a.from.localeCompare(b.from));
      if(r.some((v,i)=>i&&r[i-1].to>=v.from))throw Error('Overlapping ownership '+f);
    }
    return histories;
  }
  function readBands(min,max,{arcIds=null,closure=null}={}) {
    if(!Number.isFinite(min)||!Number.isFinite(max)||min < -90||max>90||min>=max)throw Error('Invalid latitude band');
    const segments=[],arcEditions=new Map(),faces=new Set();
    for(const arc of iterateArcs(arcIds)) {
      let hit=false;
      for(const edition of [arc,...arc.variants]) {
        let start=-1;
        function emit(lo,hi) {
          segments.push({arcId:arc.id,left:arc.left,right:arc.right,sourceSha256:edition.sourceSha256,
            from:edition.from??null,to:edition.to??null,offset:lo,points:edition.points.slice(lo,hi+1)});
          hit=true;
        }
        for(let i=0;i<edition.points.length-1;i++) {
          if(bandHit(edition.points[i],edition.points[i+1],min,max)) {if(start<0)start=i;}
          else if(start>=0){emit(start,i);start=-1;}
        }
        if(start>=0)emit(start,edition.points.length-1);
      }
      if(hit) {
        arcEditions.set(arc.id,{base:arc.sourceSha256,variants:arc.variants.map(v=>({from:v.from,to:v.to,sourceSha256:v.sourceSha256}))});
        if(arc.left)faces.add(arc.left);
        if(arc.right)faces.add(arc.right);
      }
    }
    return {sourceDigest,segments,arcEditions,ownerHistories:ownerHistories(faces),
      latitudeEnvelope:[min,max],bandBounds:[min,max],closedPlanarVerified:verifiedClosures.has(closure)&&closure.sourceDigest===sourceDigest};
  }
  function readArcs(ids) {
    const arcs=[...iterateArcs(new Set(ids))],faces=new Set(arcs.flatMap(a=>[a.left,a.right]).filter(Boolean));
    return {sourceDigest,arcs,ownerHistories:ownerHistories(faces),closedPlanarVerified:false};
  }
  function readFaces(faceIds) {
    const wanted=new Set(faceIds),ids=[];
    for(const [id,left,right] of rows('arc'))if(wanted.has(left)||wanted.has(right))ids.push(id);
    return readArcs(ids);
  }
  return {manifest,sourceDigest,iterateArcs,ownerHistories,readBands,readArcs,readFaces};
}
export function encodeAnalyticBand(input) {
  const payload={schemaVersion:1,sourceDigest:input.sourceDigest,bounds:input.bandBounds,segments:input.segments,
    arcEditions:[...input.arcEditions],ownerHistories:[...input.ownerHistories]};
  const raw=Buffer.from(JSON.stringify(payload)),bytes=gzipSync(raw,{level:6,mtime:0});
  return {bytes,spec:{sha256:sha(bytes),contentSha256:sha(raw),compressedBytes:bytes.length,
    decodedBytes:raw.length,bounds:payload.bounds,sourceDigest:payload.sourceDigest}};
}
export function decodeAnalyticBand(bytes,spec) {
  if(sha(bytes)!==spec.sha256)throw Error('Band transfer digest mismatch');
  const raw=gunzipSync(bytes);
  if(raw.length!==spec.decodedBytes||sha(raw)!==spec.contentSha256)throw Error('Band content digest mismatch');
  const p=JSON.parse(raw);
  if(p.schemaVersion!==1||p.sourceDigest!==spec.sourceDigest||JSON.stringify(p.bounds)!==JSON.stringify(spec.bounds))throw Error('Band identity mismatch');
  return {sourceDigest:p.sourceDigest,segments:p.segments,arcEditions:new Map(p.arcEditions),
    ownerHistories:new Map(p.ownerHistories),latitudeEnvelope:p.bounds,bandBounds:p.bounds,closedPlanarVerified:false};
}

function gcd(a,b) {
  a=a<0n?-a:a;
  while(b){const c=a%b;a=b;b=c;}
  return a||1n;
}
function exactKey(point) {
  return point.map(x=>{
    const [n,d]=exactAnalyticFraction(x),g=gcd(n,d);
    return `${n/g}/${d/g}`;
  }).join(',');
}
function bump(map,key,n) {
  const value=(map.get(key)??0)+n;
  if(value)map.set(key,value);else map.delete(key);
}
function signedEnds(map,points,sign) {
  bump(map,exactKey(points[0]),-sign);
  bump(map,exactKey(points.at(-1)),sign);
}

// Signed endpoint incidence for every active source epoch. This is a
// closure certificate only, not certification of non-overlap or simple rings.
export function certifyAnalyticSource(source,recordFace) {
  const base=new Map(),events=new Map(),faceIds=new Set();
  let arcCount=0,variantCount=0;
  function balance(face) {
    let map=base.get(face);
    if(!map)base.set(face,map=new Map());
    return map;
  }
  function event(face,day) {
    let e=events.get(face);
    if(!e)events.set(face,e=new Map());
    let map=e.get(day);
    if(!map)e.set(day,map=new Map());
    return map;
  }
  for(const arc of source.iterateArcs()) {
    arcCount++;variantCount+=arc.variants.length;
    for(const [face,sign] of [[arc.left,1],[arc.right,-1]]) {
      if(!face)continue;
      faceIds.add(face);
      signedEnds(balance(face),arc.points,sign);
      for(const variant of arc.variants) {
        const a0=exactKey(arc.points[0]),a1=exactKey(arc.points.at(-1));
        const v0=exactKey(variant.points[0]),v1=exactKey(variant.points.at(-1));
        if(a0===v0&&a1===v1)continue;
        const delta=event(face,variant.from);
        bump(delta,a0,sign);bump(delta,a1,-sign);
        bump(delta,v0,-sign);bump(delta,v1,sign);
        const end=nextAnalyticDay(variant.to);
        if(end) {
          const undo=event(face,end);
          bump(undo,a0,-sign);bump(undo,a1,sign);
          bump(undo,v0,sign);bump(undo,v1,-sign);
        }
      }
    }
  }
  const owners=source.ownerHistories(),issues=[];
  let faceEpochChecks=0;
  for(const [face,rows] of owners) {
    if(!faceIds.has(face)){issues.push({face,reason:'owner without source arcs'});continue;}
    const before=faceEpochChecks;
    const e=events.get(face)??new Map(),days=new Set(e.keys());
    for(const r of rows){days.add(r.from);const end=nextAnalyticDay(r.to);if(end)days.add(end);}
    const b=new Map(base.get(face)??[]);
    let i=0;
    for(const day of [...days].sort()) {
      for(const [key,n] of e.get(day)??[])bump(b,key,n);
      while(i<rows.length&&rows[i].to<day)i++;
      const row=rows[i];
      if(row&&row.from<=day&&day<=row.to&&row.ids.length) {
        faceEpochChecks++;
        if(b.size)issues.push({face,day,reason:'nonzero exact endpoint incidence',unbalanced:[...b].slice(0,8),count:b.size});
      }
    }
    recordFace?.(face,faceEpochChecks-before);
  }
  const receipt=Object.freeze({schemaVersion:1,sourceDigest:source.sourceDigest,arcCount,variantCount,
    ownerFaceCount:owners.size,faceEpochChecks,verified:issues.length===0,issues,
    scope:'whole native source, signed incidence only; not overlap-free'});
  if(receipt.verified)verifiedClosures.add(receipt);
  return receipt;
}
function activeRow(rows,day) {
  return rows?.find(r=>r.from<=day&&day<=r.to)??null;
}
function selectedEdition(edition,day) {
  return activeRow(edition?.variants??[],day)?.sourceSha256??edition?.base??null;
}
const asMap=x=>x instanceof Map?x:new Map(x??[]);

export function analyticCalendar(scope,{from=null,to=null}={}) {
  const days=new Set();
  function add(a,b){days.add(a);const n=nextAnalyticDay(b);if(n)days.add(n);}
  for(const rows of asMap(scope.ownerHistories).values())for(const row of rows)add(row.from,row.to);
  for(const arc of asMap(scope.arcEditions).values())for(const row of arc.variants??[])add(row.from,row.to);
  if(from)days.add(from);
  return [...days].sort().filter(d=>(!from||d>=from)&&(!to||d<=to));
}

// Key only selected local exact geometry/owners. Include the relevant
// hierarchy/renderer contract in an outer root cache key.
export function analyticEpochKey(scope,day,{includeSegment=()=>true}={}) {
  if(!dateOK(day))throw Error('Invalid epoch day');
  const editions=asMap(scope.arcEditions),owners=asMap(scope.ownerHistories),faces=new Set(),rows=[];
  for(const row of scope.segments??[]) {
    if(!includeSegment(row)||selectedEdition(editions.get(row.arcId),day)!==row.sourceSha256)continue;
    const a=activeRow(owners.get(row.left),day)?.ids??[],b=activeRow(owners.get(row.right),day)?.ids??[];
    if(!a.length&&!b.length)continue;
    rows.push([row.arcId,row.offset,row.left,row.right,hashJSON(row.points)]);
    if(row.left)faces.add(row.left);
    if(row.right)faces.add(row.right);
  }
  rows.sort((a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2]||a[3]-b[3]||a[4].localeCompare(b[4]));
  const activeOwners=[...faces].sort((a,b)=>a-b).map(f=>[f,activeRow(owners.get(f),day)?.ids??[]]);
  return hashJSON({schemaVersion:1,rows,owners:activeOwners});
}

export function analyticSourceDelta(before,after,{from=null,to=null,includeSegment}={}) {
  const days=[...new Set([...analyticCalendar(before,{from,to}),...analyticCalendar(after,{from,to})])].sort();
  return days.map(day=>{
    const a=analyticEpochKey(before,day,{includeSegment}),b=analyticEpochKey(after,day,{includeSegment});
    return {day,before:a,after:b,changed:a!==b};
  });
}
