import {decodeAnalyticRows} from '../geometry/analytic-transfer.js';
import {decodePool} from '../geometry/territory-pool.js';
import {rat,cmp as cmpRat} from './globe-analytic-rational.js';
const cmp=(a,b)=>typeof a==='number'&&typeof b==='number'?Math.sign(a-b):cmpRat(rat(a),rat(b));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hit=(a,b,min,max)=>!(cmp(a[1],min)<0&&cmp(b[1],min)<0||cmp(a[1],max)>0&&cmp(b[1],max)>0);
const validBounds=b=>Array.isArray(b)&&b.length===2&&b.every(Number.isFinite)&&b[0]>=-90&&b[1]<=90&&b[0]<b[1];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const utf8=new TextEncoder(),decode=new TextDecoder('utf-8',{fatal:true});
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
export function validateBands(bounds) {
 if(!Array.isArray(bounds)||!bounds.length||bounds.some(b=>!validBounds(b))||bounds[0][0]!==-90||bounds.at(-1)[1]!==90||bounds.some((b,i)=>i&&bounds[i-1][1]!==b[0]))throw Error('Incomplete archive coverage');
}
export function validatedArchiveClosure(manifest,sourceDigest){
 if(manifest.schemaVersion!==2||!['signed-face-index','exact-source-range-chunk-v2'].includes(manifest.format)||!hex(sourceDigest)||manifest.sourceDigest!==sourceDigest||manifest.closure?.sourceDigest!==sourceDigest||!Array.isArray(manifest.bands))throw Error('Untrusted source archive manifest');
 if(manifest.format==='signed-face-index'){
  if(!manifest.pools?.owner||manifest.preferredRange!==undefined)throw Error('Invalid signed face pools');
  for(const kind of ['vertex','run']){
   let at=kind==='run'?1:0;
   if(!Array.isArray(manifest.pools[kind]))throw Error('Missing '+kind+' pool');
   for(const spec of manifest.pools[kind]){
    if(spec.start!==at||!Number.isSafeInteger(spec.rowCount)||spec.rowCount<=0)throw Error('Discontinuous '+kind+' pool');
    at+=spec.rowCount;
   }
  }
 }else if(manifest.pools)throw Error('Unexpected territory pools');
 validateBands(manifest.bands.map(b=>b.bounds));
 const range=manifest.preferredRange;
 if(range!==undefined&&(!validDay(range?.from)||!validDay(range?.to)||range.from>range.to||manifest.bands.some(b=>!Array.isArray(b.chunks)||b.chunks.some(s=>!['preferred','history'].includes(s.scope)))))throw Error('Invalid preferred archive partition');
 if(range===undefined&&manifest.bands.some(b=>!Array.isArray(b.chunks)||b.chunks.some(s=>s.scope!==undefined)))throw Error('Unbound archive partition');
 const c=manifest.closure;return c.verified===true&&Array.isArray(c.issues)&&c.issues.length===0&&c.scope==='whole native source, signed incidence only; not overlap-free';
}
function uniquePut(map,key,value) {
  if(map.has(key)&&!equal(map.get(key),value))throw Error('Conflicting exact archive row '+key);
  map.set(key,value);
}
const editionKey=r=>JSON.stringify([r.arcId,r.sourceSha256,r.from??null,r.to??null]);

export function createAnalyticScopeAssembler(sourceDigest,min,max,verified,{projectedDay=null}={}){
 if(!validBounds([min,max]))throw Error('Invalid scope bounds');
 if(projectedDay!==null&&(!verified||!validDay(projectedDay)))throw Error('Invalid projected source date');
 const arcEditions=new Map(),ownerMap=new Map(),groups=new Map(),pending=[];
 function segment(r){
   const key=editionKey(r);if(!Number.isSafeInteger(r.offset)||r.offset<0||!Array.isArray(r.points)||r.points.length<2)throw Error('Invalid exact source range');
   let g=groups.get(key);if(!g)groups.set(key,g={row:r,edges:new Map()});
   if(g.row.left!==r.left||g.row.right!==r.right)throw Error('Conflicting source incidence');
   for(let i=1;i<r.points.length;i++){
     const a=r.points[i-1],b=r.points[i];if(hit(a,b,min,max))uniquePut(g.edges,r.offset+i-1,[a,b]);
   }
 }
 return {push(entries){for(const entry of entries){
   switch(entry[0]){
     case 'E':uniquePut(arcEditions,entry[1],entry[2]);break;
     case 'O':{const [,face,row]=entry;let r=ownerMap.get(face);if(!r)ownerMap.set(face,r=new Map());uniquePut(r,row.from,row);break;}
     case 'S':if(projectedDay===null)segment(entry[1]);else pending.push(entry[1]);break;
     default:throw Error('Unknown exact archive row');
   }
 }},finish(){
   function verifyEdition(r){const e=arcEditions.get(r.arcId);if(!e||(r.from==null&&(r.to!=null||e.base!==r.sourceSha256))||r.from&&!e.variants.some(v=>v.from===r.from&&v.to===r.to&&v.sourceSha256===r.sourceSha256))throw Error('Missing or conflicting source edition');return e;}
   const activeOwners=new Map();
   if(projectedDay!==null){
     // Authenticate all chunks before selection. Skip inactive point expansion;
     // the original signed archive and its full calendar remain unchanged.
     for(const [f,rows]of ownerMap){const ordered=[...rows.values()].sort((a,b)=>a.from.localeCompare(b.from));if(ordered.some((r,i)=>i&&ordered[i-1].to>=r.from))throw Error('Conflicting owner intervals');const a=ordered.find(r=>r.from<=projectedDay&&projectedDay<=r.to);if(a?.ids.length)activeOwners.set(f,a);}
     for(const r of pending){const e=verifyEdition(r),active=e.variants.find(v=>v.from<=projectedDay&&projectedDay<=v.to)??{sourceSha256:e.base,from:null,to:null};if(active.sourceSha256===r.sourceSha256&&(r.from??null)===(active.from??null)&&(r.to??null)===(active.to??null)&&(activeOwners.has(r.left)||activeOwners.has(r.right)))segment(r);}
     pending.length=0;
   }
   const segments=[],faces=new Set(),usedArcs=new Set();
   for(const {row:r,edges} of groups.values()){
     if(!edges.size)continue;verifyEdition(r);
     usedArcs.add(r.arcId);if(r.left)faces.add(r.left);if(r.right)faces.add(r.right);
     let run=null,last=-1;
     for(const [offset,[a,b]] of [...edges].sort((a,b)=>a[0]-b[0])){
       if(run&&offset===last+1){if(!equal(run.points.at(-1),a))throw Error('Disconnected exact overlapping ranges');run.points.push(b);}
       else {run={...r,offset,points:[a,b]};segments.push(run);}last=offset;
     }
   }
   segments.sort((a,b)=>a.arcId-b.arcId||String(a.from??'').localeCompare(String(b.from??''))||a.offset-b.offset);
   const ownerHistories=new Map();
   for(const face of [...faces].sort((a,b)=>a-b)){
     const rows=projectedDay===null?[...(ownerMap.get(face)?.values()??[])].sort((a,b)=>a.from.localeCompare(b.from)):activeOwners.has(face)?[activeOwners.get(face)]:[];
     if(rows.some((r,i)=>i&&rows[i-1].to>=r.from))throw Error('Conflicting owner intervals');if(rows.length)ownerHistories.set(face,rows);
   }
   return {sourceDigest,segments,arcEditions:new Map([...arcEditions].filter(([id])=>usedArcs.has(id))),ownerHistories,latitudeEnvelope:[min,max],bandBounds:[min,max],closedPlanarVerified:verified,...(projectedDay===null?{}:{projectedDay})};
 }};
}

async function unzip(bytes,limit){
 const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader(),out=new Uint8Array(limit);
 let p=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;if(p+value.byteLength>limit)throw Error('Archive decoded size exceeds pin');out.set(value,p);p+=value.byteLength;}}
 finally{await reader.cancel();}
 if(p!==limit)throw Error('Archive decoded size mismatch');return out;
}
// Resolve signed spans through the shared vertex pool. A block spanning
// multiple bands is read once per scope and ownership is evaluated first.
async function readFaceScope(manifest,selected,day,out,load,signal){
 const {owner,run,vertex}=manifest.pools,rows=new Map();
 function partition(pool,id){
  let low=0,high=pool.length;
  while(low+1<high){const mid=(low+high)>>1;if(pool[mid].start<=id)low=mid;else high=mid;}
  const spec=pool[low];
  if(!spec||!Number.isSafeInteger(id)||id<spec.start||id>=spec.start+spec.rowCount)throw Error('Missing signed face reference '+id);
  return spec;
 }
 function get(pool,id){
  const spec=partition(pool,id);
  return rows.get(spec.sha256)[id-spec.start];
 }
 async function fetchAll(specs){
  const todo=[...specs].filter(spec=>!rows.has(spec.sha256));
  for(let i=0;i<todo.length;i+=3){
   signal?.throwIfAborted();
   await Promise.all(todo.slice(i,i+3).map(async s=>rows.set(s.sha256,await load(s))));
  }
 }
 const pages=new Set();
 for(const i of selected)for(const spec of manifest.bands[i].chunks)pages.add(spec);
 const unique=[...new Map([...pages].map(s=>[s.sha256,s])).values()];
 await fetchAll(unique);
 const arcs=[],faces=new Set(),owners=new Set();
 for(const spec of unique)for(const a of rows.get(spec.sha256)){
  if(!a||!a.bands.some(i=>selected.has(i)))continue;
  arcs.push(a);
  for(const f of [a.left,a.right])if(f){
   faces.add(f);
   const s=owner[Math.floor(f/4096)];
   if(s)owners.add(s);
  }
 }
 await fetchAll(owners);
 const active=new Set();
 for(const face of faces){
  const s=owner[Math.floor(face/4096)];
  if(!s)continue;
  for(const row of rows.get(s.sha256)[face%4096]??[]){
   out.push([['O',face,row]]);
   if(day&&row.from<=day&&day<=row.to&&row.ids.length)active.add(face);
  }
 }
 const spans=[],runs=new Set(),ids=new Set(),vertices=new Set();
 for(const a of arcs){
  if(day&&!active.has(a.left)&&!active.has(a.right))continue;
  const editions=day?[a.variants.find(v=>v.from<=day&&day<=v.to)??a]:[a,...a.variants];
  out.push([['E',a.id,{base:a.sourceSha256,variants:a.variants.map(({from,to,sourceSha256})=>({from,to,sourceSha256}))}]]);
  for(const v of editions){
   const ranges=v.ranges.filter(([i])=>selected.has(i));
   if(!ranges.length)continue;
   spans.push({a,v,ranges});
   for(const ref of v.refs)ids.add(Math.abs(ref));
  }
 }
 for(const id of ids)runs.add(partition(run,id));
 await fetchAll(runs);
 for(const id of ids)for(const n of get(run,id))vertices.add(partition(vertex,n));
 await fetchAll(vertices);
 for(const {a,v,ranges} of spans){
  signal?.throwIfAborted();
  const points=[];let last;
  for(const ref of v.refs){
   const list=get(run,Math.abs(ref));
   for(let i=0;i<list.length;i++){
    const id=list[ref<0?list.length-1-i:i];
    if(i===0&&points.length){if(last!==id)throw Error('Disconnected signed face');}
    else points.push(get(vertex,id));
    last=id;
   }
  }
  for(const [,offset,end] of ranges){
   if(end>=points.length||end<=offset)throw Error('Invalid signed face range');
   out.push([['S',{arcId:a.id,left:a.left,right:a.right,sourceSha256:v.sourceSha256,
    from:v.from,to:v.to,offset,points:points.slice(offset,end+1)}]]);
  }
 }
 return out.finish();
}

export async function createAnalyticBandReader(manifest,{manifestSha256,sourceDigest,getChunk,maxDecodedChunkBytes=9*1024*1024,maxCompressedChunkBytes=9*1024*1024,maxScopeDecodedBytes=134217728}={}){
 if(!hex(manifestSha256)||await sha(utf8.encode(JSON.stringify(manifest)))!==manifestSha256)throw Error('Archive manifest hash mismatch');
 const verified=validatedArchiveClosure(manifest,sourceDigest);
 if(typeof getChunk!=='function')throw Error('Missing archive fetch');
 return async function readScope(min,max,{signal,projectedDay=null}={}){
  const out=createAnalyticScopeAssembler(sourceDigest,min,max,verified,{projectedDay});let total=0;
  function reserve(spec){
    if(!hex(spec.sha256)||!hex(spec.contentSha256)||!Number.isSafeInteger(spec.decodedBytes)||spec.decodedBytes<=0||spec.decodedBytes>maxDecodedChunkBytes||!Number.isSafeInteger(spec.compressedBytes)||spec.compressedBytes<=0||spec.compressedBytes>maxCompressedChunkBytes||!Number.isSafeInteger(spec.rowCount)||spec.rowCount<=0)throw Error('Invalid archive chunk limits');
    total+=spec.decodedBytes;if(total>maxScopeDecodedBytes)throw Error('Archive scope exceeds configured cap');
  }
  async function verifiedRows(bytes,spec){
    if(!(bytes instanceof Uint8Array)||bytes.byteLength!==spec.compressedBytes||await sha(bytes)!==spec.sha256)throw Error('Archive transfer digest mismatch');
    const raw=await unzip(bytes,spec.decodedBytes);
    if(await sha(raw)!==spec.contentSha256)throw Error('Archive content digest mismatch');
    const entries=spec.pool?decodePool(raw,spec):spec.codec?decodeAnalyticRows(raw,spec):JSON.parse(decode.decode(raw));if(!Array.isArray(entries)||entries.length!==spec.rowCount)throw Error('Archive row count mismatch');
    return entries;
  }
  if(manifest.format==='signed-face-index'){
   const selected=new Set();
   manifest.bands.forEach(({bounds:[a,b]},i)=>{if(b>min&&a<max)selected.add(i);});
   const controller=new AbortController(),requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
   const packs=new Map();
   async function member(spec){
    if(!spec.pack)return getChunk(spec.sha256,spec,{signal:requestSignal});
    const {sha256:key,bytes,offset}=spec.pack;
    if(!hex(key)||!Number.isSafeInteger(bytes)||bytes<1||bytes>32*1024**2||
       !Number.isSafeInteger(offset)||offset<0||offset+spec.compressedBytes>bytes)throw Error('Invalid packed range');
    if(!packs.has(key)){
     const job=Promise.resolve(getChunk(key,{compressedBytes:bytes,packed:true},{signal:requestSignal})).then(async b=>{
      if(b.length!==bytes||await sha(b)!==key)throw Error('Invalid packed transfer');
      return b;
     });
     packs.set(key,job);
    }
    return (await packs.get(key)).subarray(offset,offset+spec.compressedBytes);
   }
   try{return await readFaceScope(manifest,selected,projectedDay,out,async spec=>{
    reserve(spec);
    return verifiedRows(await member(spec),spec);
   },requestSignal);}finally{controller.abort();}
  }
  const range=manifest.preferredRange,preferred=!!range&&projectedDay!==null&&range.from<=projectedDay&&projectedDay<=range.to,specs=[];
  for(const band of manifest.bands){
   if(band.bounds[1]<=min||band.bounds[0]>=max)continue;
   for(const spec of band.chunks){
    if(preferred&&spec.scope==='history')continue;
    signal?.throwIfAborted();
    reserve(spec);
    specs.push(spec);
   }
  }
  // Overlap independent transfers, while authenticating, decoding and
  // assembling strictly in source order. Keep a small compressed-byte
  // window; inactive historical point ranges are still never expanded.
  const controller=new AbortController(),requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
  const pending=new Map();let next=0,pendingBytes=0;
  function fill(){
   while(next<specs.length&&pending.size<3){
    const spec=specs[next];if(pendingBytes+spec.compressedBytes>maxCompressedChunkBytes*2&&pending.size)break;
    requestSignal.throwIfAborted();const i=next++;pendingBytes+=spec.compressedBytes;
    pending.set(i,Promise.resolve().then(()=>getChunk(spec.sha256,spec,{signal:requestSignal})).then(bytes=>({bytes}),error=>({error})));
   }
  }
  try{
   fill();
   for(let i=0;i<specs.length;i++){
    const spec=specs[i],result=await pending.get(i);
    requestSignal.throwIfAborted();if(Object.hasOwn(result,'error'))throw result.error;
    const bytes=result.bytes;pending.delete(i);pendingBytes-=spec.compressedBytes;fill();
    out.push(await verifiedRows(bytes,spec));
   }
   requestSignal.throwIfAborted();return out.finish();
  }finally{controller.abort();}

 };
}
