import {gzipSync,gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {analyticWorldRoot,validatePoint,certifyAnalyticSource} from './globe-analytic-source.mjs';
import {validDay,nextDay} from './globe-analytic-date.mjs';
import {makePoint} from './globe-analytic-outlines.mjs';
import {classifyEdition} from './globe-analytic-band-archive.mjs';
import {crossingIndex} from './face-crossings.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const digest=v=>hash(JSON.stringify(v));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const check=(ok,message)=>{if(!ok)throw Error('Territory index: '+message);};
const positive=id=>Number.isSafeInteger(id)&&id>0;
const dateRange=(from,to)=>validDay(from)&&validDay(to)&&from<=to;
const pageSize=4096;
const pageFor=id=>Math.floor(id/pageSize);
const bucket=id=>Math.floor(id/32768);
const blockKind='analytic-topology-page';
const headKind='analytic-topology';
export class MissingPage extends Error {}
const sourceKind='analytic-source-index';
const sourceKey=(bounds,digest)=>['world',bounds,digest];
function extent(points){
 let l=180,b=90,r=-180,t=-90;
 for(const raw of points){
  const [x,y]=typeof raw[0]==='number'&&typeof raw[1]==='number'?raw:makePoint(raw).xy;
  l=Math.min(x,l);r=Math.max(x,r);b=Math.min(y,b);t=Math.max(y,t);
 }
 return [l,b,r,t];
}
export function* topologyCells([l,b,r,t]){
 for(let y=Math.max(-18,Math.floor(b/5));y<=Math.min(18,Math.floor(t/5));y++)
  for(let x=Math.max(-36,Math.floor(l/5));x<=Math.min(36,Math.floor(r/5));x++)yield (y+18)*73+x+36;
}

// Writes are immutable. Only the small root is replaced after all users have
// successfully staged the snapshot. The packed Pages cache retains child keys.
function topologyPages(reuse,root){
 const loaded=new Map(),changed=new Set();
 function page(kind,id,write=false){
  const key=kind+':'+pageFor(id);
  if(!loaded.has(key)){
   const hash=root.pages[key];
   const rows=hash?reuse.get(blockKind,hash,key):[];
   if(!rows)throw new MissingPage(key);
   loaded.set(key,hash?rows.slice():rows);
  }
  if(write)changed.add(key);
  return loaded.get(key);
 }
 function get(kind,id){return page(kind,id)[id%pageSize];}
 function set(kind,id,value){page(kind,id,true)[id%pageSize]=value;}
 function edge(kind,id,value,add){
  const old=get(kind,id);
  if(!old){if(add)set(kind,id,[value]);return;}
  const i=old.indexOf(value);
  if(add&&i<0){set(kind,id,[...old,value]);}
  if(!add&&i>=0){set(kind,id,old.filter(v=>v!==value));}
 }
 function finish(){
  if(!reuse)return;
  for(const key of changed){
   const rows=loaded.get(key),json=JSON.stringify(rows),h=hash(json);
   if(root.pages[key]!==h||!reuse.has?.(blockKind,h))reuse.put(blockKind,h,rows,key,json);
   root.pages[key]=h;
  }
  changed.clear();
  for(const h of Object.values(root.pages))reuse.retain?.(blockKind,h);
 }
 return {get,set,edge,finish,retained(key,hash){
  // page() slices the array. Edits replace rows through set() and edge().
  if(root.pages[key]===hash&&!changed.has(key))return loaded.get(key);
 }};
}

// The signed references, spatial ranges and reverse edges travel with the
// vertex pool. Neither the review server nor a Viewer preparation needs the
// machine that wrote the edition or its private cache.
function indexInputs(m,bounds){
 const {vertex,run,arc,owner}=m.chunks;
 return digest([bounds,vertex,run,arc,owner,m.variants,m.decisions,m.periods]);
}

// The signed-face Viewer and its picker use the same directed paths and
// dated owners. None of their inputs is a triangle, LOD or mesh slot. Only
// retire the named mesh records against an intact, already stored index.
// Unknown display data, outline repairs and temporal joins are independent.
const triangleReviews=[
 'displayMeshRepairs','displayOwnerMeshExclusions','displayOwnerMeshInclusions',
 'displayZeroWidthLoopFills','displayEquivalentMicrofaceInclusions',
 'displayBorrowedNativeTriangleFills','displayRefinedDiagonalRepairs',
 'displayBoundaryTriangleRepairs','displayBracketedBoundaryTriangleFills'
];
export function retireTriangleReviews(read,bounds){
 const bytes=read(indexPath),source=read.manifest??JSON.parse(bytes);
 check(source.renderIndex&&source.chunks?.render,'stored signed faces required');
 if(read.manifest)check(same(JSON.parse(bytes),source),'changed triangle review base');
 const index=prepareTopology(read,null,bounds,null,undefined,{sourceOnly:true});
 const {db:{get},path,sourceDigest}=index;
 check(index.stored&&index.closure.verified,'unverified triangle review base');
 const manifest={...source},retired=[],held=[],checkedFaces=new Map(),checkedArcs=new Map();
 function verifyArc(id){
  if(checkedArcs.has(id))return checkedArcs.get(id);
  const arc=get('a',id);
  if(!arc)return;
  check(arc.id===id,'wrong signed edge '+id);
  const endpoints=v=>{
   const points=path(v.refs);
   check(points.length>=2&&digest(points)===v.sourceSha256,'changed signed path '+id);
   return [points[0],points.at(-1)];
  };
  const verified={left:arc.left,right:arc.right,points:endpoints(arc),
   variants:arc.variants.map(v=>({from:v.from,to:v.to,points:endpoints(v)}))};
  checkedArcs.set(id,verified);
  return verified;
 }
 function verifyFace(face){
  if(checkedFaces.has(face))return checkedFaces.get(face);
  const sides=get('s',face),history=get('o',face);
  if(!sides?.length||!history?.length)return;
  const receipt=certifyAnalyticSource({sourceDigest,ownerHistories:()=>new Map([[face,history]]),
   *iterateArcs(){
    for(const id of sides){
     const arc=verifyArc(id);
     check(arc&&(arc.left===face||arc.right===face),'wrong signed side '+id);
     yield {...arc,left:arc.left===face?face:0,right:arc.right===face?face:0};
    }
   }
  });
  check(receipt.verified&&receipt.faceEpochChecks===get('epochs',face),'invalid dated face '+face);
  checkedFaces.set(face,receipt);
  return receipt;
 }
 for(const kind of triangleReviews){
  if(!Object.hasOwn(source,kind))continue;
  check(Array.isArray(source[kind]),'bad triangle reviews '+kind);
  const retained=[];
  for(const row of source[kind]){
   const faces=new Set(),arcs=new Set();
   let reason;
   function visit(value){
    if(!value||typeof value!=='object')return;
    for(const [key,child] of Object.entries(value)){
     if(key==='face'||key==='sourceFace'||key==='peer'){
      if(positive(child))faces.add(child);else reason='invalid face';
     }else if(key==='id'&&typeof child==='number'){
      if(positive(child))arcs.add(child);else reason='invalid edge';
     }else visit(child);
    }
   }
   visit(row);
   const receipt={kind,reviewSha256:digest(row),faces:[...faces],arcs:[...arcs]};
   if(!faces.size)reason='missing face';
   for(const face of faces)if(!verifyFace(face))reason='unbound face '+face;
   for(const id of arcs)if(!verifyArc(id))reason='unbound edge '+id;
   if(reason){held.push({...receipt,reason});retained.push(row);}
   else retired.push({...receipt,reason:'signed-face-index'});
  }
  if(retained.length)manifest[kind]=retained;
  else delete manifest[kind];
 }
 check(indexInputs(manifest,bounds)===source.renderIndex.inputs,'changed signed inputs');
 return {manifest,retired,held,sourceDigest,faces:checkedFaces.size,arcs:checkedArcs.size,
  epochs:[...checkedFaces.values()].reduce((n,r)=>n+r.faceEpochChecks,0)};
}
const indexPath=analyticWorldRoot+'manifest.json';
// Only a checked, in-process rebuild from the pinned reader can provide
// this shortcut. A fresh database derives versions from the stored pages.
const changedArcSets=new WeakMap();
export function storedArcChanges(index,previous,root){
 const known=changedArcSets.get(index);
 check(known&&known.previous===previous&&known.root===root,'wrong arc change baseline');
 return known.arcs;
}
function storedPages(manifest,read,bounds){
 const {renderIndex:index,chunks:{render}}=manifest;
 check(index?.version===1&&index.inputs===indexInputs(manifest,bounds)&&Array.isArray(render),'stale render index');
 const records=new Map();
 for(const spec of render){
  check(/^[a-f0-9]{64}$/.test(spec.content)&&spec.file==='render/'+spec.content+'.json.gz'&&
   Number.isSafeInteger(spec.size)&&spec.size>0&&spec.size<=128*1024**2&&!records.has(spec.content),'bad render record');
  records.set(spec.content,spec);
 }
 function load(key){
  const spec=records.get(key);
  check(spec,'missing render page '+key);
  const bytes=read(analyticWorldRoot+spec.file);
  check(bytes&&hash(bytes)===spec.sha256,'render page mismatch '+key);
  const raw=gunzipSync(bytes,{maxOutputLength:spec.size});
  check(raw.length===spec.size&&hash(raw)===key,'render content mismatch '+key);
  return JSON.parse(raw);
 }
 const base=load(index.root);
 for(const key of Object.values(base.pages))check(records.has(key),'incomplete render index');
 return {base,records,load};
}

export function storeFaceIndex(files,previous,bounds,progress=()=>{},archive){
 const manifest=archive?.delta?.manifest??JSON.parse(files.get(indexPath));
 const prior=archive?.delta?.prior??(previous?.has(indexPath)?JSON.parse(previous.get(indexPath)):null);
 const saved=prior?.renderIndex||prior?.chunks.render?storedPages(prior,archive?.read??(p=>previous.get(p)),bounds):null;
 const state=saved?.base??{pages:{},events:{},ownerKeys:{},neutral:{},arcCount:0,variants:0,faces:0,epochs:0};
 const records=new Map(),pending=new Map();
 function store(key,value,page='',json){
  if(saved?.records.has(key)||records.has(key))return;
  const raw=Buffer.from(json??JSON.stringify(value));
  check(raw.length<=128*1024**2,'oversized render record');
  const bytes=gzipSync(raw,{level:6}),file='render/'+key+'.json.gz';
  const record={file,sha256:hash(bytes),content:key,size:raw.length,count:Array.isArray(value)?value.length:1};
  if(page.startsWith('a:'))record.bands=[...new Set(value.flatMap(a=>a?.bands??[]))].sort((a,b)=>a-b);
  records.set(key,record);
  pending.set(analyticWorldRoot+file,bytes);
 }
 const immutable=archive?.delta?.source;
 const db=topologyPages({get:(_,k,key)=>immutable?.db.retained(key,k)??saved?.load(k),put:(_,k,v,page,json)=>store(k,v,page,json)},state);
 const inputs=indexInputs(manifest,bounds);
 // A replaced partition can have the same name as its predecessor.
 const current=new Map(['vertex','run','arc','owner'].flatMap(kind=>manifest.chunks[kind].map(s=>[s.file,s.sha256])));
 for(const name of ['decisions','variants','periods'])if(manifest[name])current.set(name+'.json',manifest[name]);
 const read=Object.assign(p=>files.get(p)??archive?.delta?.read(p),{part:spec=>{
  const path=analyticWorldRoot+spec.file;
  return (current.get(spec.file)===spec.sha256?files:previous)?.get(path)??archive?.delta?.read(path);
 }});
 if(saved)state.manifest=prior;
 const updateResult=update(db,state,manifest,read,bounds,null,inputs,progress,immutable?.sourceRows);
 db.finish();
 delete state.manifest;
 const root=digest(state);
 store(root,state);
 const render=[];
 for(const key of new Set([root,...Object.values(state.pages).sort()])){
  const spec=records.get(key)??saved.records.get(key);
  const path=analyticWorldRoot+spec.file;
  if(!pending.has(path)&&archive){
   check(archive.receipts[path]?.sha256===spec.sha256,'unbound retained page '+path);
  }else if(!pending.has(path)){
   const bytes=previous.get(path);
   check(bytes&&hash(bytes)===spec.sha256,'invalid retained page '+path);
   pending.set(path,bytes);
  }
  render.push(spec);
 }
 manifest.renderIndex={version:1,inputs,root};
 manifest.chunks.render=render;
 for(const spec of prior?.chunks.render??[])files.delete(analyticWorldRoot+spec.file);
 for(const [path,block]of pending)files.set(path,block);
 if(archive?.delta){
  // Use the checked topology until presentation has attached its final refs.
  archive.delta.index={...updateResult,db,base:state,manifest,read};
  // With day=null update() keeps only changes to left/right, signed
  // geometry or variant dates. Repacking and layout alone are excluded.
  if(immutable?.sourceDigest)changedArcSets.set(archive.delta.index,{
   previous:immutable.sourceDigest,root,arcs:Object.freeze([...updateResult.arcs])
  });
 }else files.set(indexPath,Buffer.from(JSON.stringify(manifest)));
 return render;
}

export function prepareTopology(read,reuse,bounds,day,progress=()=>{},{sourceOnly=false,rebuild=false,claimed=false}={}){
 const bytes=read(analyticWorldRoot+'manifest.json'),manifest=read.manifest??JSON.parse(bytes),sourceDigest=hash(bytes);
 check(manifest.schemaVersion===2&&manifest.parent==='world','invalid source');
 if(manifest.renderIndex||manifest.chunks.render){
  const {base,load}=storedPages(manifest,read,bounds);
  const db=topologyPages({get:(_,key)=>load(key)},base);
  base.manifest=manifest;
  base.sourceDigest=sourceDigest;
  const delta=update(db,base,manifest,read,bounds,day,sourceDigest,progress);
  return {...delta,db,base,prior:null,manifest,sourceDigest,stored:true,commit(){}};
 }
 const key=['world',bounds,day===null];
 const shared=sourceOnly||reuse?.local;
 const cached=shared&&!rebuild&&reuse?.get(sourceKind,sourceKey(bounds,sourceDigest),v=>v.sourceDigest===sourceDigest);
 // A source checkpoint can outlive an evicted reverse index. Viewer labels
 // read these pages after the calendar has been compiled, outside open().
 const complete=root=>!reuse?.has||Object.values(root.pages).every(h=>reuse.has(blockKind,h));
 const exact=cached&&(sourceOnly||complete(cached))?cached:null;
 if(reuse?.exclusive&&!claimed&&!exact){
  return reuse.exclusive(()=>prepareTopology(read,reuse,bounds,day,progress,{sourceOnly,rebuild,claimed:true}));
 }
 const previous=!rebuild&&(sourceOnly?(exact||reuse?.get(sourceKind,sourceKey(bounds,'latest'))):reuse?.get(headKind,key));
 const usable=previous&&(sourceOnly||previous.blocks&&(!day||previous.range.from<=day&&day<=previous.range.to));
 const open=prior=>{
  // A first Viewer build can start from the workbench's certified pages.
  // Only its band packets need initial population.
  const seed=!prior&&!sourceOnly&&exact?.sourceDigest===sourceDigest?exact:null;
  if(seed)prior={...seed,manifest};
  const base=prior?(sourceOnly&&exact?{...prior}:structuredClone(prior)):{pages:{},events:{},ownerKeys:{},neutral:{},arcCount:0,variants:0,faces:0,epochs:0};
  const db=topologyPages(reuse,base);
  const delta=update(db,base,manifest,read,bounds,day,sourceDigest,progress);
  if(seed){
   for(let id=1;id<=base.maxArc;id++){
    const arc=db.get('a',id);
    if(!arc)continue;
    delta.arcs.add(id);
    for(const i of arc.bands)delta.dirtyRows.add(i+':a:'+bucket(id));
    for(const f of [arc.left,arc.right])if(f&&!delta.changedOwners.has(f)){
     delta.changedOwners.add(f);
     for(const i of db.get('fb',f)??[])delta.dirtyRows.add(i+':o:'+bucket(f));
    }
   }
  }
  if(reuse?.retain)for(const specs of Object.values(manifest.chunks))for(const s of specs)reuse.retain('analytic-input',s.sha256);
  base.manifest=manifest;
  base.sourceDigest=sourceDigest;
  // Commit only the certified source here. A failed GPU build must not
  // advance the Viewer packet/label checkpoint.
  if(reuse&&shared&&!exact){
    db.finish();
    const {blocks,range,inspection,containment,...source}=base;
    // The verified manifest itself lives once in analytic-input. A delta
    // only needs its partitions and auxiliary file digests.
    const {chunks,variants,periods,decisions}=manifest;
    source.manifest={chunks,variants,periods,decisions};
    if(!reuse.has||Object.values(source.pages).every(h=>reuse.has(blockKind,h))){
     reuse.put(sourceKind,sourceKey(bounds,sourceDigest),source);
     reuse.put(sourceKind,sourceKey(bounds,'latest'),source);
    }
  }
  if(reuse?.pin){
   const keys=Object.values(base.pages).map(h=>reuse.keyFor(blockKind,h));
   for(const list of Object.values(manifest.chunks))for(const spec of list)keys.push(reuse.keyFor('analytic-input',spec.sha256));
   keys.push(reuse.keyFor(sourceKind,sourceKey(bounds,sourceDigest)));
   reuse.pin(sourceDigest,keys);
  }
  return {...delta,db,base,prior,sourceDigest,manifest,commit(){
   db.finish();
   if(reuse&&base.blocks)reuse.put(headKind,key,base);
  }};
 };
 try{return open(usable&&(sourceOnly&&exact||complete(previous))?previous:null);}
 catch(error){
  if(!(error instanceof MissingPage))throw error;
  progress('rebuild evicted topology '+error.message);
  if(exact)return prepareTopology(read,reuse,bounds,day,progress,{sourceOnly,rebuild:true,claimed});
  return open(null);
 }
}

function update(db,state,m,read,bounds,day,sourceDigest,progress,priorRows){
 const {get,set,edge}=db,old=state.manifest;
 const touched=new Set(),arcs=new Set(),faces=new Set(),dirtyRows=new Set(),changedOwners=new Set();
 const sources={},loaded=new Map(),changed=[],raw=new Map();
 for(const kind of ['vertex','run','arc','owner']){
  let offset=kind==='run'?1:0;
  const entries=m.chunks[kind].map((spec,i)=>{
   check(spec.file===kind+'/'+String(i).padStart(5,'0')+'.json'&&Number.isSafeInteger(spec.count)&&spec.count>=0,'bad '+kind+' partition');
   const entry={...spec,offset};offset+=spec.count;
   if(old?.chunks[kind][i]?.sha256!==entry.sha256)changed.push(entry);
   return entry;
  });
  sources[kind]={entries,limit:offset};
 }
 for(const name of ['variants','decisions','periods'])if(m[name]&&old?.[name]!==m[name])changed.push({file:name+'.json',sha256:m[name]});
 read.prepare?.(changed);
 function rows(spec){
  if(!spec)return [];
  const retained=priorRows?.(spec.sha256);
  if(retained){
   check(spec.count===undefined||retained.length===spec.count,'bad length '+spec.file);
   return retained;
  }
  if(!loaded.has(spec.sha256)){
   const bytes=read.part?read.part(spec):read(analyticWorldRoot+spec.file);
   if(!bytes)throw new MissingPage(spec.file);
   check(hash(bytes)===spec.sha256,'source mismatch '+spec.file);
   loaded.set(spec.sha256,JSON.parse(bytes));
  }
  const v=loaded.get(spec.sha256);
  check(spec.count===undefined||Array.isArray(v)&&v.length===spec.count,'bad length '+spec.file);
  return v;
 }
 function item(kind,id){
  const {entries,limit}=sources[kind];
  check(Number.isSafeInteger(id)&&id>=(kind==='run'?1:0)&&id<limit,'missing '+kind+' '+id);
  let a=0,b=entries.length;
  while(a+1<b){const mid=(a+b)>>1;if(entries[mid].offset<=id)a=mid;else b=mid;}
  return rows(entries[a])[id-entries[a].offset];
 }
 function file(name){return m[name]?rows({file:name+'.json',sha256:m[name]}):[];}
 // Positional tables can be split differently without changing their IDs.
 function diff(kind,visit){
  const a=old?.chunks[kind]??[],b=sources[kind].entries;
  let offset=kind==='run'?1:0;
  for(let i=0;i<Math.max(a.length,b.length);i++){
   const prev=a[i],next=b[i];
   if(!prev||!next||prev.sha256!==next.sha256||prev.count!==next.count||offset!==next.offset){
    const before=rows(prev),after=rows(next);
    for(let j=0;j<Math.max(before.length,after.length);j++){
     const id=offset+j,newId=next?.offset+j;
     if(before[j]&&after[j]&&id===newId&&same(before[j],after[j]))continue;
     if(before[j])visit(id,before[j],false);
     if(after[j])visit(newId,after[j],true);
    }
   }
   offset+=prev?.count??0;
  }
 }
 const changedRuns=new Set();
 diff('vertex',(id,v,add)=>{
  if(add)validatePoint(v);
  for(const run of get('vr',id)??[])changedRuns.add(run);
 });
 // Apply removals before insertions, including when rows move between files.
 function changes(kind,fn){
  const added=[];
  diff(kind,(id,row,add)=>add?added.push([id,row]):fn(id,row,false));
  for(const [id,row]of added)fn(id,row,true);
 }
 changes('run',(id,run,add)=>{
  check(Array.isArray(run)&&run.length>=2,'short run');
  for(const v of run){
   check(Number.isSafeInteger(v)&&v>=0&&(!add||v<sources.vertex.limit),'invalid vertex');
   edge('vr',v,id,add);
  }
  changedRuns.add(id);
 });
 for(const run of changedRuns){
  if(run<sources.run.limit)for(const v of item('run',run))check(v<sources.vertex.limit,'deleted vertex');
  for(const id of get('ra',run)??[])arcs.add(id);
 }
 const variantMap=new Map();
 if(old&&old.variants===m.variants){
  for(const [id,rows]of Object.entries(state.variantRefs))variantMap.set(+id,rows);
 }else for(const [id,from,to,refs]of file('variants')){
  check(positive(id)&&dateRange(from,to),'bad variant');
  if(!variantMap.has(id))variantMap.set(id,[]);
  variantMap.get(id).push({from,to,refs});
 }
 for(const [id,list]of variantMap){
  list.sort((a,b)=>a.from.localeCompare(b.from));
  check(!list.some((v,i)=>i&&list[i-1].to>=v.from),'overlapping variants');
  if(!same(state.variantRefs?.[id],list))arcs.add(id);
 }
 for(const id of Object.keys(state.variantRefs??{}))if(!variantMap.has(+id))arcs.add(+id);
 state.variantRefs=Object.fromEntries(variantMap);
 changes('arc',(order,[id,left,right,refs],add)=>{
  check(positive(id)&&[left,right].every(x=>x===0||positive(x))&&left!==right,'bad arc');
  if(add)check(raw.get(id)===null||!get('a',id),'duplicate arc '+id);
  raw.set(id,add?{id,left,right,refs,order}:null);
  arcs.add(id);
 });
 function markFace(f){
  if(!f||faces.has(f))return;
  faces.add(f);
 }
 function event(row,n){
  for(const d of [row.from,nextDay(row.to)])if(d){
   const v=(state.events[d]??0)+n;
   if(v)state.events[d]=v;else delete state.events[d];
  }
 }
 function path(refs,visit){
  check(Array.isArray(refs)&&refs.length,'empty arc');
  const points=[];let last;
  for(const ref of refs){
   const run=item('run',Math.abs(ref));
   for(let i=0;i<run.length;i++){
    const id=run[ref>0?i:run.length-1-i];
    if(i===0&&points.length)check(last===id,'disconnected run');
    else{
     const pair=item('vertex',id);
     points.push(visit?visit(pair,id):pair);
    }
    last=id;
   }
  }
  return points;
 }
 // A shared slice keeps its exact signed path when a different source
 // arc first supplies the same run in the same direction. Only a change
 // of direction requires re-indexing the other consumers of that slice.
 function direction(run){
  let first,sign;
  for(const id of get('ra',run)??[]){
   const a=get('a',id);
   if(first&&first.order<a.order)continue;
   const ref=a.refs.find(r=>Math.abs(r)===run);
   if(ref){first=a;sign=Math.sign(ref);}
  }
  return sign;
 }
 // Run and vertex numbers can all change during source compaction.
 // Compare actual signed spans, not those positional IDs. Reconnect the
 // reverse edges even when the geometric and calendar dependencies match.
 const shared=new Set(),previousOrder=new Map(),reordered=new Set();
 function connect(arc,add){
  for(const v of [arc,...arc.variants])for(const ref of v.refs){
   const run=Math.abs(ref);
   edge('ra',run,arc.id,add);
   shared.add(run);
  }
 }
 const tiles=new Map();
 function spatial(arc,add){
  for(const v of [arc,...arc.variants])for(const cell of topologyCells(v.box)){
   if(!tiles.has(cell))tiles.set(cell,new Set(get('tile',cell)));
   if(add)tiles.get(cell).add(arc.id);else tiles.get(cell).delete(arc.id);
  }
 }
 function attach(arc,add){
  if(!arc)return;
  const n=add?1:-1;
  spatial(arc,add);
  state.maxArc=Math.max(state.maxArc??0,arc.id);
  state.maxFace=Math.max(state.maxFace??0,arc.left,arc.right);
  state.arcCount+=n;state.variants+=n*arc.variants.length;
  for(const v of arc.variants)event(v,n);
  for(const f of [arc.left,arc.right])if(f){
   markFace(f);edge('s',f,arc.id,add);
  }
  for(const i of arc.bands)dirtyRows.add(i+':a:'+bucket(arc.id));
 }
 let classified=0,onlyVariants=!!old;
 const changedDates=[];
 for(const id of arcs){
  const prior=get('a',id),next=raw.has(id)?raw.get(id):prior;
  if(prior)connect(prior,false);
  if(!next){attach(prior,false);onlyVariants=false;check(!variantMap.has(id),'orphan variant');set('a',id,null);continue;}
  const {left,right,refs,order}=next;
  const bands=new Set();
  function edition({refs,from=null,to=null}){
   const points=path(refs),sourceSha256=digest(points);
   const cached=prior&&[prior,...prior.variants].find(v=>v.sourceSha256===sourceSha256);
   const ranges=cached?.ranges??classifyEdition(points,bounds,1024);
   if(!cached)classified++;
   for(const [i]of ranges)bands.add(i);
   return {refs,from,to,sourceSha256,ranges,box:cached?.box??extent(points),crossings:cached?.crossings??crossingIndex(points)};
  }
  const arc={id,left,right,order,...edition({refs}),variants:(variantMap.get(id)??[]).map(edition),bands:[...bands]};
  connect(arc,true);
  const sameBase=prior&&prior.sourceSha256===arc.sourceSha256&&left===prior.left&&right===prior.right;
  if(prior&&order!==prior.order){
   previousOrder.set(id,prior.order);
   if(left)reordered.add(left);
   if(right)reordered.add(right);
  }
  if(prior)arc.layout=prior.layout;
  if(sameBase&&arc.variants.length===prior.variants.length&&arc.variants.every((v,i)=>{
   const p=prior.variants[i];
   return v.from===p.from&&v.to===p.to&&v.sourceSha256===p.sourceSha256;
  })){
   set('a',id,arc);
   arcs.delete(id);
   continue;
  }
  attach(prior,false);
  if(!sameBase)onlyVariants=false;
  if(onlyVariants){
   for(const [before,after]of [[prior,arc],[arc,prior]])for(const v of before.variants)
    if(!after.variants.some(w=>w.from===v.from&&w.to===v.to&&w.sourceSha256===v.sourceSha256))changedDates.push([v.from,v.to]);
  }
  set('a',id,arc);attach(arc,true);
 }
 for(const [cell,ids]of tiles)set('tile',cell,[...ids]);
 for(const f of reordered)if(!faces.has(f)){
  const ids=get('s',f),order=id=>get('a',id).order,before=id=>previousOrder.get(id)??order(id);
  if(!same([...ids].sort((a,b)=>before(a)-before(b)),[...ids].sort((a,b)=>order(a)-order(b))))touched.add(f);
 }
 const related=new Set();
 for(const run of shared)for(const id of get('ra',run)??[])related.add(id);
 for(const id of related){
  const a=get('a',id);
  const layout=a.refs.map(ref=>{
   const n=Math.abs(ref);
   return Math.sign(ref)*direction(n)*(item('run',n).length-1);
  });
  if(!same(layout,a.layout)){
   if(old&&a.layout){
    if(a.left)touched.add(a.left);
    if(a.right)touched.add(a.right);
   }
   set('a',id,{...a,layout});
  }
 }
 if(touched.size)onlyVariants=false;

 const byOwner=state.ownerKeys,ownerSets=new Map();
 function ownerFaces(id){
  if(!Object.hasOwn(byOwner,id))Object.defineProperty(byOwner,id,{value:Object.keys(byOwner).length,enumerable:true});
  return byOwner[id];
 }
 const beforeOwners=new Map(),afterOwners=new Map();
 changes('owner',(_,[f,from,to,ids],add)=>{
  check(positive(f)&&dateRange(from,to)&&Array.isArray(ids)&&ids.every(x=>typeof x==='string'&&x),'bad owner');
  if(!beforeOwners.has(f)){
   const rows=get('o',f)??[];
   beforeOwners.set(f,rows);
   afterOwners.set(f,rows.slice());
  }
  const history=afterOwners.get(f);
  if(add)history.push({from,to,ids});
  else{
   const i=history.findIndex(v=>v.from===from);
   check(i>=0,'missing prior ownership');history.splice(i,1);
  }
 });
 for(const [f,prior]of beforeOwners){
  const rows=afterOwners.get(f);
  rows.sort((a,b)=>a.from.localeCompare(b.from));
  if(same(rows,prior)){beforeOwners.delete(f);continue;}
  markFace(f);
  set('o',f,rows);
  check(!rows.some((v,i)=>i&&rows[i-1].to>=v.from),'overlapping ownership');
  for(const [history,add]of [[prior,false],[rows,true]]){
   for(const row of history){
    event(row,add?1:-1);
    if(!row.ids.length){
     const key=f+':'+row.from;
     if(add)state.neutral[key]=true;else delete state.neutral[key];
    }
   }
   for(const id of new Set(history.flatMap(v=>v.ids))){
    const n=ownerFaces(id);
    if(!ownerSets.has(n))ownerSets.set(n,new Set(get('of',n)));
    if(add)ownerSets.get(n).add(f);else ownerSets.get(n).delete(f);
   }
  }
  state.faces+=Number(!!rows.length)-Number(!!prior.length);
  changedOwners.add(f);
  if(day&&active(prior)!==active(rows))for(const id of get('s',f)??[]){
   arcs.add(id);for(const i of get('a',id).bands)dirtyRows.add(i+':a:'+bucket(id));
  }
 }
 function active(rows){return !!rows?.find(r=>r.from<=day&&day<=r.to)?.ids.length;}
 for(const [id,setOfFaces]of ownerSets)set('of',id,[...setOfFaces]);
 // Compact union of active intervals for the global ownership menu.
 // Update only chains touched by a changed ownership row.
 for(const [owner,id]of Object.entries(byOwner))if(ownerSets.has(id)){
  const spans=[];
  for(const f of ownerSets.get(id))for(const r of get('o',f))if(r.ids.includes(owner))spans.push([r.from,r.to]);
  spans.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  const union=[];
  for(const span of spans){
   const prior=union.at(-1);
   if(!prior||prior[1]<span[0]&&nextDay(prior[1])!==span[0])union.push(span);
   else if(prior[1]<span[1])prior[1]=span[1];
  }
  set('life',id,union);
 }
 if(!m.decisions)check(!Object.keys(state.neutral).length,'unreviewed ownership');
 if(m.decisions&&(beforeOwners.size||old?.decisions!==m.decisions)){
  const reviewed=new Set();
  for(const batch of file('decisions').batches)for(const d of batch.decisions){
   const key=d.face+':'+d.from,row=get('o',d.face)?.find(r=>r.from===d.from&&r.to===d.to);
   check(row&&!reviewed.has(key)&&d.claims.length>=2&&d.ids.every(id=>d.claims.includes(id))&&
    same(row.ids,d.ids)&&(!d.ids.length)===['precision-tie','unresolved'].includes(d.reason),'invalid ownership decision '+key);
   reviewed.add(key);
  }
  for(const key in state.neutral)check(reviewed.has(key),'unreviewed ownership '+key);
 }
 if(m.periods&&old?.periods!==m.periods)file('periods');
 const affectedArcs=new Set(),histories=new Map();
 for(const f of faces){
  const rows=get('o',f)??[],previous=get('fb',f)??[],bands=new Set();
  if(rows.length)histories.set(f,rows);
  for(const id of get('s',f)??[]){
   affectedArcs.add(id);
   for(const i of get('a',id).bands)bands.add(i);
  }
  const current=[...bands].sort((a,b)=>a-b);
  if(changedOwners.has(f)||!same(current,previous)){
   for(const i of [...previous,...current])dirtyRows.add(i+':o:'+bucket(f));
   set('fb',f,current);
   changedOwners.add(f);
  }
  state.epochs-=get('epochs',f)??0;
  if(!rows.length)set('epochs',f,0);
 }
 const windows=new Map();
 if(old)for(const f of new Set([...faces,...touched]))if(f){
  for(const rows of [beforeOwners.get(f),get('o',f)])for(const row of rows??[])for(const id of row.ids){
   if(!windows.has(id))windows.set(id,new Map());
   windows.get(id).set(row.from+'/'+row.to,[row.from,row.to]);
  }
 }
 if(faces.size){
  function endpoints({refs}){
   const first=refs[0],last=refs.at(-1);
   return [item('vertex',item('run',Math.abs(first)).at(first>0?0:-1)),
    item('vertex',item('run',Math.abs(last)).at(last>0?-1:0))];
  }
  const closure=certifyAnalyticSource({sourceDigest,ownerHistories:()=>histories,
   *iterateArcs(){
    for(const id of affectedArcs){
     const a=get('a',id);
     yield {left:faces.has(a.left)?a.left:0,right:faces.has(a.right)?a.right:0,points:endpoints(a),
      variants:a.variants.map(v=>({from:v.from,to:v.to,points:endpoints(v)}))};
    }
   }
  },(f,n)=>set('epochs',f,n));
  check(closure.verified,'unclosed face '+JSON.stringify(closure.issues[0]));
  state.epochs+=closure.faceEpochChecks;
 }
 if(day){
  let from='0001-01-01',to='9999-12-31';
  for(const d of Object.keys(state.events).sort()){
   if(d<=day)from=d;
   else{const end=new Date(d+'T00:00:00Z');end.setUTCDate(end.getUTCDate()-1);to=end.toISOString().slice(0,10);break;}
  }
  state.range={from,to};
 }
 const closure={schemaVersion:1,sourceDigest,arcCount:state.arcCount,variantCount:state.variants,
  ownerFaceCount:state.faces,faceEpochChecks:state.epochs,verified:true,issues:[],scope:'whole native source, signed incidence only; not overlap-free'};
 progress('analytic topology inputs '+changed.length+' decoded '+loaded.size+' classified '+classified+' verified faces '+faces.size);
 return {dirtyRows,windows,arcs,changedOwners,path,item,closure,active,sourceRows:hash=>loaded.get(hash),
  dates:onlyVariants&&!beforeOwners.size?changedDates:null};
}
// The band format already allows several independently verified members.
// Keep stable ID partitions so an insertion cannot shift subsequent chunks.
export function indexedBands(index,bounds,day,readChunk,writeChunk,progress=()=>{}){
 const {db:{get},path,base,sourceDigest,closure,dirtyRows,arcs,changedOwners,active}=index;
 const blocks=base.blocks??={},edits=new Map();
 function append(i,kind,id,history,row){
  const k=i+':'+kind+':'+bucket(id);
  if(!edits.has(k))edits.set(k,[[],[]]);
  edits.get(k)[history?1:0].push(row);
 }
 function addArc(id,only){
  const a=get('a',id);if(!a)return;
  const {left,right,variants}=a;
  const preferred=day&&(active(get('o',left))||active(get('o',right)));
  const selected=variants.find(v=>v.from<=day&&day<=v.to)??a;
  const preferredBands=new Set();
  for(const v of [a,...variants]){
   const history=day&&(!preferred||v!==selected);
   let points;
   for(const [i,offset,end]of v.ranges){
    if(only!==undefined&&i!==only)continue;
    points??=path(v.refs);
    append(i,'a',id,history,['S',{arcId:id,left,right,sourceSha256:v.sourceSha256,from:v.from,to:v.to,offset,points:points.slice(offset,end+1)}]);
    if(!history)preferredBands.add(i);
   }
  }
  const meta={base:a.sourceSha256,variants:variants.map(({from,to,sourceSha256})=>({from,to,sourceSha256}))};
  for(const i of a.bands)if(only===undefined||only===i)append(i,'a',id,day&&!preferredBands.has(i),['E',id,meta]);
 }
 function addOwner(id,only){
  for(const i of get('fb',id)??[])if(only===undefined||only===i)for(const row of get('o',id)??[])
   append(i,'o',id,day&&!(row.from<=day&&day<=row.to&&row.ids.length),['O',id,row]);
 }
 for(const id of arcs)addArc(id);
 for(const id of changedOwners)addOwner(id);
 const bands=bounds.map(bounds=>({bounds,chunks:[]}));
 const rowId=r=>r[0]==='S'?r[1].arcId:r[1];
 const keys=[...new Set([...Object.keys(blocks),...dirtyRows])].sort();
 let rebuilt=0;
 for(const k of keys){
  const [band,kind,group]=k.split(':'),i=+band,specs=blocks[k]??[];
  const cached=specs.map(spec=>readChunk(spec));
  if(!dirtyRows.has(k)&&cached.every(Boolean)){
   for(let j=0;j<specs.length;j++)writeChunk(specs[j],cached[j],true);
   bands[i].chunks.push(...specs);continue;
  }
  if(cached.some(b=>!b)){
   edits.delete(k);
   for(let id=+group*32768;id<(+group+1)*32768;id++)(kind==='a'?addArc:addOwner)(id,i);
  }else{
   const dirty=kind==='a'?arcs:changedOwners;
   for(const [j,s]of specs.entries()){
    const rows=JSON.parse(gunzipSync(cached[j],{maxOutputLength:s.decodedBytes}));
    check(rows.length===s.rowCount,'bad prior row count');
    for(const row of rows)if(!dirty.has(rowId(row)))append(i,kind,rowId(row),s.scope==='history',row);
   }
  }
  const next=[];
  for(const [lane,rows]of (edits.get(k)??[]).entries()){
   // Stable sort preserves the order of ranges within one edition and
   // calendar order within one face.
   rows.sort((a,b)=>rowId(a)-rowId(b));
   let lines=[],size=1;
   function flush(){
    if(!lines.length)return;
    const raw=Buffer.from('['+lines.join(',')+']'),contentSha256=hash(raw);
    const prior=specs.find(s=>s.contentSha256===contentSha256);
    const saved=prior&&cached[specs.indexOf(prior)];
    const bytes=saved||gzipSync(raw,{level:6,mtime:0});
    const spec={sha256:hash(bytes),contentSha256,compressedBytes:bytes.length,decodedBytes:raw.length,rowCount:lines.length,
     ...(day?{scope:lane?'history':'preferred'}:{})};
    next.push(spec);writeChunk(spec,bytes,!!saved);lines=[];size=1;
   }
   for(const r of rows){
    const line=JSON.stringify(r),n=Buffer.byteLength(line)+1;
    check(n<=1024**2,'oversized row');
    if(size+n>8*1024**2)flush();
    lines.push(line);size+=n;
   }
   flush();
  }
  edits.delete(k);
  if(next.length)blocks[k]=next;else delete blocks[k];
  bands[i].chunks.push(...next);rebuilt++;
 }
 progress('analytic band blocks updated '+rebuilt+' retained '+(keys.length-rebuilt));
 return {schemaVersion:2,sourceDigest,closure,bands,format:'exact-source-range-chunk-v2',...(day?{preferredRange:base.range}:{})};
}
