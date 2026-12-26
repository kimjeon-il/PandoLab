import {createAnalyticScopeAssembler,validatedArchiveClosure} from '../../src/rendering/globe-analytic-band-reader.js';
import {createHash} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {certifyAnalyticSource,exactAnalyticFraction,analyticCalendar,nextAnalyticDay} from './globe-analytic-source.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hash=value=>sha(JSON.stringify(value));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function cmp(a,b) {
  if(typeof a==='number'&&typeof b==='number')return Math.sign(a-b);
  const [n,d]=exactAnalyticFraction(a),[m,e]=exactAnalyticFraction(b),v=n*e-m*d;
  return v<0n?-1:v>0n?1:0;
}
const hit=(a,b,min,max)=>!(cmp(a[1],min)<0&&cmp(b[1],min)<0||cmp(a[1],max)>0&&cmp(b[1],max)>0);
const rangeHit=(a,b,min,max)=>!(cmp(a,min)<0&&cmp(b,min)<0||cmp(a,max)>0&&cmp(b,max)>0);
const dayOK=d=>{try{nextAnalyticDay(d);return true;}catch{return false;}};
const validBounds=b=>Array.isArray(b)&&b.length===2&&b.every(Number.isFinite)&&b[0]>=-90&&b[1]<=90&&b[0]<b[1];
function validateBands(bounds) {
  if(!Array.isArray(bounds)||!bounds.length||bounds.some(b=>!validBounds(b))||bounds[0][0]!==-90||bounds.at(-1)[1]!==90||
    bounds.some((b,i)=>i&&bounds[i-1][1]!==b[0]))throw Error('Band grid must partition the complete globe latitude');
}

// Tee the native source stream into bounded serialized chunks. No global
// geometry copies per date and no whole-corpus repetition per latitude band.
export function streamAnalyticBandArchive(source,bounds,put,{chunkBytes=8*1024*1024,maxStagedBytes=64*1024*1024,
  maxRowBytes=1024*1024,maxSegmentsPerRow=1024,preferredDay=null,readCompressed,reuse,progress=()=>{}}={}) {
  validateBands(bounds);
  if(![chunkBytes,maxStagedBytes,maxRowBytes,maxSegmentsPerRow].every(x=>Number.isSafeInteger(x)&&x>0)||
    chunkBytes>maxStagedBytes||maxRowBytes>maxStagedBytes)throw Error('Invalid archive staging limits');
  if(preferredDay!==null&&!dayOK(preferredDay))throw Error('Invalid preferred archive date');
  const preferred=preferredDay!==null;
  const bandBuffers=()=>({lines:[],bytes:0});
  const bands=bounds.map(b=>({bounds:b,chunks:[],buffers:[bandBuffers(),bandBuffers()]})),members=new Map();
  // A single exact source row belongs to one partition. The preferred
  // interval ends at any ownership or arc-edition transition, so other
  // dates can always reconstruct the full history from both partitions.
  const preferredRange={from:'0001-01-01',to:'9999-12-31'};
  const ownerRows=preferred?source.ownerHistories():null;
  function markDate(day){
    if(!preferred||!day)return;
    if(day<=preferredDay){if(day>preferredRange.from)preferredRange.from=day;}
    else {const end=prior(day);if(end<preferredRange.to)preferredRange.to=end;}
  }
  function markInterval(row){markDate(row.from);markDate(nextAnalyticDay(row.to));}
  function activeOwner(face){return !!ownerRows?.get(face)?.find(r=>r.from<=preferredDay&&preferredDay<=r.to)?.ids.length;}
  if(preferred)for(const rows of ownerRows.values())for(const row of rows)markInterval(row);
  let staged=0,peakStagedBytes=0;
  function flush(i,scope=0) {
    const band=bands[i],buffer=band.buffers[scope];if(!buffer.lines.length)return;
    const raw=Buffer.from('['+buffer.lines.join(',')+']'),contentSha256=sha(raw);
    const prior=readCompressed?.(contentSha256,raw.length);
    const bytes=prior??gzipSync(raw,{level:6,mtime:0});
    const spec={sha256:sha(bytes),contentSha256,compressedBytes:bytes.length,decodedBytes:raw.length,rowCount:buffer.lines.length,...(preferred?{scope:scope===0?'preferred':'history'}:{})};
    put(spec.sha256,bytes,spec,prior!==undefined);band.chunks.push(spec);
    staged-=buffer.bytes;band.buffers[scope]=bandBuffers();
  }
  function emit(i,row,scope=0) {
    const line=typeof row==='string'?row:JSON.stringify(row),size=Buffer.byteLength(line)+1;
    if(size>maxRowBytes)throw Error('Archive row exceeds configured bound');
    const band=bands[i];
    if(band.buffers[scope].bytes&&band.buffers[scope].bytes+size>chunkBytes)flush(i,scope);
    while(staged+size>maxStagedBytes) {
      let largest=null;
      for(let j=0;j<bands.length;j++)for(let k=0;k<2;k++)if(bands[j].buffers[k].bytes&&(!largest||bands[j].buffers[k].bytes>largest.bytes))largest={j,k,bytes:bands[j].buffers[k].bytes};
      if(!largest)throw Error('Archive staging invariant');
      flush(largest.j,largest.k);
    }
    const buffer=band.buffers[scope];buffer.lines.push(line);buffer.bytes+=size;staged+=size;peakStagedBytes=Math.max(staged,peakStagedBytes);
    if(buffer.bytes>=chunkBytes)flush(i,scope);
  }
  function mark(face,i){if(!face)return;let s=members.get(face);if(!s)members.set(face,s=new Set());s.add(i);}
  // Keep a bounded page of prepared rows. Its bucket only locates candidates.
  // A hit requires the same directed sides, exact coordinates and edition.
  // Ownership and preferred/history routing are evaluated again below.
  let bucket,previous,current,classified=0,replayed=0;
  function finishPage(){
    if(current&&current.size&&(!previous||previous.size!==current.size||[...current].some(([k,v])=>previous.get(k)!==v)))
      reuse.put('analytic-arc-rows',bucket,current);
  }
  function rowsFor(arc,edition,append){
    let key,rows;
    if(reuse){
      const page=Math.floor(arc.id/512);
      if(bucket?.[0]!==page){
        finishPage();
        bucket=[page,bounds,maxSegmentsPerRow];
        previous=reuse.get('analytic-arc-rows',bucket);
        current=new Map();
      }
      key=JSON.stringify([arc.id,arc.left,arc.right,edition.from,edition.to,edition.sourceSha256]);
      rows=previous?.get(key);
      if(rows){
        current.set(key,rows);replayed++;
        for(const [index,line]of rows)append(index,line);
        return;
      }
      rows=[];current.set(key,rows);
    }
    classified++;
    const points=edition.points;
    let latMin=points[0][1],latMax=points[0][1];
    for(const p of points){if(cmp(p[1],latMin)<0)latMin=p[1];if(cmp(p[1],latMax)>0)latMax=p[1];}
    for(let i=0;i<bands.length;i++){
      const [min,max]=bounds[i];if(!rangeHit(latMin,latMax,min,max))continue;
      let start=-1;
      function range(lo,hi){
        for(let pos=lo;pos<hi;){
          const end=Math.min(hi,pos+maxSegmentsPerRow);
          const line=JSON.stringify(['S',{arcId:arc.id,left:arc.left,right:arc.right,sourceSha256:edition.sourceSha256,
            from:edition.from??null,to:edition.to??null,offset:pos,points:points.slice(pos,end+1)}]);
          rows?.push([i,line]);append(i,line);pos=end;
        }
      }
      for(let j=0;j<points.length-1;j++){
        if(hit(points[j],points[j+1],min,max)){if(start<0)start=j;}
        else if(start>=0){range(start,j);start=-1;}
      }
      if(start>=0)range(start,points.length-1);
    }
  }
  function emitArc(arc) {
    const editions=[arc,...arc.variants];
    const meta={base:arc.sourceSha256,variants:arc.variants.map(v=>({from:v.from,to:v.to,sourceSha256:v.sourceSha256}))};
    const touched=new Set(),preferredTouched=new Set();
    if(preferred)for(const variant of arc.variants)markInterval(variant);
    const selected=preferred?(arc.variants.find(v=>v.from<=preferredDay&&preferredDay<=v.to)??arc):null;
    const owned=preferred&&(activeOwner(arc.left)||activeOwner(arc.right));
    for(const edition of editions) {
      const scope=preferred&&(!owned||edition!==selected)?1:0;
      rowsFor(arc,edition,(i,line)=>{
        emit(i,line,scope);touched.add(i);
        if(scope===0)preferredTouched.add(i);
      });
    }
    for(const i of touched){emit(i,['E',arc.id,meta],preferred&&!preferredTouched.has(i)?1:0);mark(arc.left,i);mark(arc.right,i);}
  }
  const tee={sourceDigest:source.sourceDigest,
    *iterateArcs(){for(const arc of source.iterateArcs()){emitArc(arc);yield arc;}},
    ownerHistories(){const owners=ownerRows??source.ownerHistories();for(const [face,rows] of owners)
      for(const i of members.get(face)??[])for(const row of rows)emit(i,['O',face,row],preferred&&!(row.from<=preferredDay&&preferredDay<=row.to&&row.ids.length)?1:0);return owners;}
  };
  const closure=certifyAnalyticSource(tee);
  finishPage();
  progress('analytic arc editions classified '+classified+' reused '+replayed);
  for(let i=0;i<bands.length;i++){flush(i,0);flush(i,1);}
  if(staged!==0)throw Error('Archive flush invariant');
  const manifest={schemaVersion:2,sourceDigest:source.sourceDigest,closure,
    bands:bands.map(({bounds,chunks})=>({bounds,chunks})),format:'exact-source-range-chunk-v2',...(preferred?{preferredRange}:{})};
  return {manifest,manifestSha256:hash(manifest),peakStagedBytes};
}
function readChunk(get,spec) {
  const bytes=get(spec.sha256,spec);
  if(bytes.length!==spec.compressedBytes||sha(bytes)!==spec.sha256)throw Error('Archive transfer mismatch');
  const raw=gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});
  if(raw.length!==spec.decodedBytes||sha(raw)!==spec.contentSha256)throw Error('Archive content mismatch');
  const rows=JSON.parse(raw);
  if(!Array.isArray(rows)||rows.length!==spec.rowCount)throw Error('Archive row count mismatch');
  return rows;
}
export function createStreamingAnalyticBandReader(manifest,expectedManifestSha256,get,{expectedSourceDigest}={}) {
 if(hash(manifest)!==expectedManifestSha256)throw Error('Untrusted source archive manifest');
 const verified=validatedArchiveClosure(manifest,expectedSourceDigest);
 return function readScope(min,max){
  const out=createAnalyticScopeAssembler(manifest.sourceDigest,min,max,verified);
  for(const band of manifest.bands){
   if(band.bounds[1]<=min||band.bounds[0]>=max)continue;
   for(const spec of band.chunks)out.push(readChunk(get,spec));
  }
  return out.finish();
 };
}
const active=(rows,day)=>rows?.find(r=>r.from<=day&&day<=r.to)??null;
const asMap=x=>x instanceof Map?x:new Map(x??[]);
export function localAnalyticRootKey(scope,day,{address,rendererContract,hierarchyForDay=()=>null,includeSegment=()=>true}={}) {
  if(!dayOK(day)||address==null||rendererContract==null)throw Error('Root key lacks pinned contract');
  const editions=asMap(scope.arcEditions),owners=asMap(scope.ownerHistories),faces=new Set(),rows=[];
  for(const r of scope.segments) {
    if(!includeSegment(r))continue;
    const e=editions.get(r.arcId);if(!e)throw Error('Missing source edition');
    const selected=active(e.variants,day)??{sourceSha256:e.base,from:null,to:null};
    if(selected.sourceSha256!==r.sourceSha256||(selected.from??null)!==(r.from??null)||(selected.to??null)!==(r.to??null))continue;
    const a=active(owners.get(r.left),day)?.ids??[],b=active(owners.get(r.right),day)?.ids??[];
    if(!a.length&&!b.length)continue;
    for(let i=1;i<r.points.length;i++)rows.push([r.arcId,r.offset+i-1,r.left,r.right,r.points[i-1],r.points[i]]);
    if(r.left)faces.add(r.left);if(r.right)faces.add(r.right);
  }
  rows.sort((a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2]||a[3]-b[3]||JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const ownerRows=[...faces].sort((a,b)=>a-b).map(f=>[f,active(owners.get(f),day)?.ids??[]]);
  return hash({schemaVersion:2,address,rendererContract,bounds:scope.bandBounds,closedPlanarVerified:scope.closedPlanarVerified===true,
    rows,ownerRows,hierarchy:hierarchyForDay(day,faces)});
}
function prior(day){const d=new Date(day+'T00:00:00Z');d.setUTCDate(d.getUTCDate()-1);return d.toISOString().slice(0,10);}
export function packLocalAnalyticCalendar(scope,{from,to,extraDays=[],...options}) {
  if(!dayOK(from)||!dayOK(to)||from>to||extraDays.some(d=>!dayOK(d)))throw Error('Invalid calendar dates');
  const days=[...new Set([from,...analyticCalendar(scope,{from,to}),...extraDays.filter(d=>from<=d&&d<=to)])].sort(),rows=[];
  for(let i=0;i<days.length;i++) {
    const day=days[i],end=i+1<days.length?prior(days[i+1]):to,key=localAnalyticRootKey(scope,day,options),last=rows.at(-1);
    if(last?.key===key&&nextAnalyticDay(last.to)===day)last.to=end;
    else rows.push({from:day,to:end,key});
  }
  return rows;
}
export function diffLocalAnalyticCalendars(before,after) {
  const days=new Set();
  for(const a of [before,after])for(const row of a){days.add(row.from);const e=nextAnalyticDay(row.to);if(e)days.add(e);}
  const sorted=[...days].sort(),out=[];
  for(let i=0;i<sorted.length;i++) {
    const day=sorted[i],a=active(before,day),b=active(after,day);
    if(!a&&!b||a?.key===b?.key)continue;
    out.push({from:day,to:i+1<sorted.length?prior(sorted[i+1]):'9999-12-31',before:a?.key??null,after:b?.key??null});
  }
  return out;
}
