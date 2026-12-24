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
  maxRowBytes=1024*1024,maxSegmentsPerRow=1024}={}) {
  validateBands(bounds);
  if(![chunkBytes,maxStagedBytes,maxRowBytes,maxSegmentsPerRow].every(x=>Number.isSafeInteger(x)&&x>0)||
    chunkBytes>maxStagedBytes||maxRowBytes>maxStagedBytes)throw Error('Invalid archive staging limits');
  const bands=bounds.map(b=>({bounds:b,chunks:[],lines:[],bytes:0})),members=new Map();
  let staged=0,peakStagedBytes=0;
  function flush(i) {
    const band=bands[i];if(!band.lines.length)return;
    const raw=Buffer.from('['+band.lines.join(',')+']'),bytes=gzipSync(raw,{level:6,mtime:0});
    const spec={sha256:sha(bytes),contentSha256:sha(raw),compressedBytes:bytes.length,decodedBytes:raw.length,rowCount:band.lines.length};
    put(spec.sha256,bytes,spec);band.chunks.push(spec);
    staged-=band.bytes;band.lines=[];band.bytes=0;
  }
  function emit(i,row) {
    const line=JSON.stringify(row),size=Buffer.byteLength(line)+1;
    if(size>maxRowBytes)throw Error('Archive row exceeds configured bound');
    const band=bands[i];
    if(band.bytes&&band.bytes+size>chunkBytes)flush(i);
    while(staged+size>maxStagedBytes) {
      let largest=-1;
      for(let j=0;j<bands.length;j++)if(bands[j].bytes&&(largest<0||bands[j].bytes>bands[largest].bytes))largest=j;
      if(largest<0)throw Error('Archive staging invariant');
      flush(largest);
    }
    band.lines.push(line);band.bytes+=size;staged+=size;peakStagedBytes=Math.max(staged,peakStagedBytes);
    if(band.bytes>=chunkBytes)flush(i);
  }
  function mark(face,i){if(!face)return;let s=members.get(face);if(!s)members.set(face,s=new Set());s.add(i);}
  function emitArc(arc) {
    const editions=[arc,...arc.variants];
    const meta={base:arc.sourceSha256,variants:arc.variants.map(v=>({from:v.from,to:v.to,sourceSha256:v.sourceSha256}))};
    const touched=new Set();
    for(const edition of editions) {
      const points=edition.points;
      let latMin=points[0][1],latMax=points[0][1];
      for(const p of points){if(cmp(p[1],latMin)<0)latMin=p[1];if(cmp(p[1],latMax)>0)latMax=p[1];}
      for(let i=0;i<bands.length;i++) {
        const [min,max]=bounds[i];if(!rangeHit(latMin,latMax,min,max))continue;
        let start=-1;
        function range(lo,hi) {
          for(let pos=lo;pos<hi;) {
            const end=Math.min(hi,pos+maxSegmentsPerRow);
            emit(i,['S',{arcId:arc.id,left:arc.left,right:arc.right,sourceSha256:edition.sourceSha256,
              from:edition.from??null,to:edition.to??null,offset:pos,points:points.slice(pos,end+1)}]);
            pos=end;
          }
          touched.add(i);
        }
        for(let j=0;j<points.length-1;j++){
          if(hit(points[j],points[j+1],min,max)){if(start<0)start=j;}
          else if(start>=0){range(start,j);start=-1;}
        }
        if(start>=0)range(start,points.length-1);
      }
    }
    for(const i of touched){emit(i,['E',arc.id,meta]);mark(arc.left,i);mark(arc.right,i);}
  }
  const tee={sourceDigest:source.sourceDigest,
    *iterateArcs(){for(const arc of source.iterateArcs()){emitArc(arc);yield arc;}},
    ownerHistories(){const owners=source.ownerHistories();for(const [face,rows] of owners)
      for(const i of members.get(face)??[])for(const row of rows)emit(i,['O',face,row]);return owners;}
  };
  const closure=certifyAnalyticSource(tee);
  for(let i=0;i<bands.length;i++)flush(i);
  if(staged!==0)throw Error('Archive flush invariant');
  const manifest={schemaVersion:2,sourceDigest:source.sourceDigest,closure,
    bands:bands.map(({bounds,chunks})=>({bounds,chunks})),format:'exact-source-range-chunk-v2'};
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
function uniquePut(map,key,value) {
  if(map.has(key)&&!equal(map.get(key),value))throw Error('Conflicting exact archive row '+key);
  map.set(key,value);
}
const editionKey=r=>JSON.stringify([r.arcId,r.sourceSha256,r.from??null,r.to??null]);

export function createStreamingAnalyticBandReader(manifest,expectedManifestSha256,get,{expectedSourceDigest}={}) {
  if(manifest.schemaVersion!==2||manifest.format!=='exact-source-range-chunk-v2'||hash(manifest)!==expectedManifestSha256||
    !expectedSourceDigest||manifest.sourceDigest!==expectedSourceDigest||manifest.closure?.sourceDigest!==manifest.sourceDigest)
      throw Error('Untrusted source archive manifest');
  validateBands(manifest.bands.map(b=>b.bounds));
  const closure=manifest.closure,verified=closure.verified===true&&Array.isArray(closure.issues)&&closure.issues.length===0&&
    closure.scope==='whole native source, signed incidence only; not overlap-free';
  return function readScope(min,max) {
    if(!validBounds([min,max]))throw Error('Invalid scope bounds');
    const arcEditions=new Map(),ownerMap=new Map(),groups=new Map();
    for(const band of manifest.bands) {
      if(band.bounds[1]<min||band.bounds[0]>max)continue;
      for(const spec of band.chunks)for(const entry of readChunk(get,spec)) {
        switch(entry[0]) {
          case 'E':uniquePut(arcEditions,entry[1],entry[2]);break;
          case 'O':{
            const [,face,row]=entry;
            let r=ownerMap.get(face);if(!r)ownerMap.set(face,r=new Map());
            uniquePut(r,row.from,row);break;
          }
          case 'S':{
            const r=entry[1],key=editionKey(r);
            if(!Number.isSafeInteger(r.offset)||r.offset<0||!Array.isArray(r.points)||r.points.length<2)throw Error('Invalid exact source range');
            let g=groups.get(key);if(!g)groups.set(key,g={row:r,edges:new Map()});
            if(g.row.left!==r.left||g.row.right!==r.right)throw Error('Conflicting source incidence');
            for(let i=1;i<r.points.length;i++) {
              const a=r.points[i-1],b=r.points[i];
              if(hit(a,b,min,max))uniquePut(g.edges,r.offset+i-1,[a,b]);
            }
            break;
          }
          default:throw Error('Unknown exact archive row');
        }
      }
    }
    const segments=[],faces=new Set(),usedArcs=new Set();
    for(const {row:r,edges} of groups.values()) {
      if(!edges.size)continue;
      const e=arcEditions.get(r.arcId);
      if(!e||(!r.from&&e.base!==r.sourceSha256)||r.from&&!e.variants.some(v=>v.from===r.from&&v.to===r.to&&v.sourceSha256===r.sourceSha256))throw Error('Missing or conflicting source edition');
      usedArcs.add(r.arcId);if(r.left)faces.add(r.left);if(r.right)faces.add(r.right);
      let run=null,last=-1;
      for(const [offset,[a,b]] of [...edges].sort((a,b)=>a[0]-b[0])) {
        if(run&&offset===last+1){if(!equal(run.points.at(-1),a))throw Error('Disconnected exact overlapping ranges');run.points.push(b);}
        else {run={...r,offset,points:[a,b]};segments.push(run);}
        last=offset;
      }
    }
    segments.sort((a,b)=>a.arcId-b.arcId||String(a.from??'').localeCompare(String(b.from??''))||a.offset-b.offset);
    const ownerHistories=new Map();
    for(const face of [...faces].sort((a,b)=>a-b)) {
      const rows=[...(ownerMap.get(face)?.values()??[])].sort((a,b)=>a.from.localeCompare(b.from));
      if(rows.some((r,i)=>i&&rows[i-1].to>=r.from))throw Error('Conflicting owner intervals');
      if(rows.length)ownerHistories.set(face,rows);
    }
    return {sourceDigest:manifest.sourceDigest,segments,arcEditions:new Map([...arcEditions].filter(([id])=>usedArcs.has(id))),
      ownerHistories,latitudeEnvelope:[min,max],bandBounds:[min,max],closedPlanarVerified:verified};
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
