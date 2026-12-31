import {createHash} from 'node:crypto';
import {exactSourceStep,canonicalSourcePair} from './face-source-interpolation.mjs';
import {planVertexNormalization,shareBoundaryRuns} from './face-topology.mjs';
import {worldFaceRoot as root,readGlobeOutlines} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {storeFaceIndex} from '../../scripts/lib/globe-analytic-topology.mjs';
import {analyticBandGrid} from '../../scripts/lib/globe-analytic-build.mjs';
import {facePeriods} from '../../scripts/lib/globe-face-periods.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestPath = root + 'manifest.json';
const tablePageSize = 4096;
const day=(date,delta)=>new Date(Date.parse(date)+delta*86400000).toISOString().slice(0,10);

// Reassemble only components joined by opposite uses of the very same
// signed source run. Lifetime changes and every ancestor delimit a group.
// Edges of a real subdivision therefore never disappear into its parent.
export function planInteriorJoins(arcs,variants,owners,runs,reviewFaces) {
  const sides=new Map(),versions=new Map(),groups=new Map(),plans=[];
  let maxFace=0,maxEdge=0;
  function add(map,k,v){
    if(!map.has(k))map.set(k,[]);
    map.get(k).push(v);
  }
  for(const a of arcs){
    const [id,l,r]=a;
    maxEdge=Math.max(maxEdge,id);
    maxFace=Math.max(maxFace,l,r);
    if(l)add(sides,l,a);
    if(r)add(sides,r,a);
  }
  for(const row of variants)add(versions,row[0],row);
  for(const [f,a,b,ids] of owners)if(ids.length)add(groups,JSON.stringify(ids),[f,a,b]);
  const next=d=>d==='9999-12-31'?'~':day(d,1);
  const totals={periods:0,cancelled:0,edges:0};
  for(const [key,claims] of groups){
    const events=new Map(),active=new Set(),chain=JSON.parse(key);
    const event=d=>{
      if(!events.has(d))events.set(d,[]);
      return events.get(d);
    };
    for(const [f,a,b] of claims){
      event(a).push(f);event(next(b)).push(-f);
      for(const [id] of sides.get(f))for(const [,start,end] of versions.get(id)??[]){
        if(start>a&&start<=b)event(start);
        if(end>=a&&end<b)event(next(end));
      }
    }
    const days=[...events.keys()].sort();
    let previous=new Map();
    for(let i=0;i+1<days.length;i++){
      const start=days[i],end=days[i+1]==='~'?'9999-12-31':day(days[i+1],-1);
      for(const f of events.get(start))if(f<0)active.delete(-f);
      for(const f of events.get(start))if(f>0)active.add(f);
      if(!active.size){previous.clear();continue;}
      const roots=new Map(),walks=[],uses=new Map(),seams=new Set();
      function find(f){
        let k=f;
        while(roots.has(k))k=roots.get(k);
        if(f!==k)roots.set(f,k);
        return k;
      }
      function join(a,b){
        a=find(a);b=find(b);
        if(a!==b)roots.set(Math.max(a,b),Math.min(a,b));
      }
      for(const face of active)for(const [id,l,r,base] of sides.get(face)){
        if(active.has(l)&&active.has(r)){join(l,r);continue;}
        const raw=versions.get(id)?.find(([,a,b])=>a<=start&&start<=b)?.[3]??base;
        const refs=l===face?raw:raw.slice().reverse().map(n=>-n);
        const row={face,id,refs,drop:new Set()};
        walks.push(row);
        for(let j=0;j<refs.length;j++){
          const n=refs[j],peer=uses.get(-n);
          if(peer?.length){
            const [other,k]=peer.pop();
            other.drop.add(k);row.drop.add(j);
            join(face,other.face);seams.add(face);
            totals.cancelled++;
          }else add(uses,n,[row,j]);
        }
      }
      if(!seams.size){previous.clear();continue;}
      totals.periods++;
      const components=new Map(),current=new Map();
      for(const f of seams)components.set(find(f),{start,end,chain,faces:[],paths:[]});
      for(const f of active)components.get(find(f))?.faces.push(f);
      for(const {face,id,refs,drop} of walks){
        const c=components.get(find(face));
        if(!c)continue;
        let lo=0;
        for(let j=0;j<=refs.length;j++)if(j===refs.length||drop.has(j)){
          if(j>lo)c.paths.push([id,refs.slice(lo,j)]);
          lo=j+1;
        }
      }
      for(const c of components.values()){
        if(!c.paths.length&&!c.faces.some(f=>reviewFaces?.has(f)))throw Error('Empty joined boundary '+key+' '+start);
        const signature=hash(JSON.stringify([c.faces,c.paths]));
        const prior=previous.get(signature);
        if(prior)prior.end=end;
        else{
          c.paths=chainRuns(c.paths,runs);
          plans.push(c);totals.edges+=c.paths.length;
        }
        current.set(signature,prior??c);
      }
      previous=current;
    }
  }
  return {plans,totals,counts:{face:{min:maxFace+1,count:plans.filter(p=>p.paths.length).length},edge:{min:maxEdge+1,count:totals.edges}}};
}


// Use only the stored vertex numbers for stitching. A fork must remain
// a junction so that a later editor can still select the proper branch.
function chainRuns(paths,runs){
  const head=n=>n>0?runs[n-1][0]:runs[-n-1].at(-1);
  const out=new Map(),ends=new Map();
  const mark=(map,n,i)=>map.set(n,map.has(n)?-1:i);
  const refs=paths.flatMap(p=>p[1]);
  for(const [i,n] of refs.entries()){
    mark(out,head(n),i);
    mark(ends,head(-n),i);
  }
  const used=new Uint8Array(refs.length),result=[];
  function trace(i){
    let part=[];
    while(i>=0&&!used[i]){
      used[i]=1;
      const n=refs[i],end=head(-n);
      part.push(n);
      if(part.length===128){result.push(part);part=[];}
      if(ends.get(end)===-1)break;
      i=out.get(end);
    }
    if(part.length)result.push(part);
  }
  for(const [i,n] of refs.entries())if(!(ends.get(head(n))>=0)||out.get(head(n))<0)trace(i);
  for(let i=0;i<refs.length;i++)if(!used[i])trace(i);
  return result;
}


// The old signed faces remain in the immutable parent. Keep every
// unaffected date on its existing face, including neutral decisions.
export function applyInteriorJoins(plan,allocation,arcs,owners,decisions){
  const cuts=new Map(),added=[],ranges=[];
  let face=allocation.face.start,edge=allocation.edge.start;
  for(const {faces,paths,chain,start,end} of plan.plans){
    for(const f of faces){
      if(!cuts.has(f))cuts.set(f,[]);
      cuts.get(f).push([start,end,chain]);
    }
    for(const refs of paths)arcs.push([edge++,face,0,refs]);
    if(paths.length)added.push([face++,start,end,chain]);
    ranges.push({owners:chain,start,end});
  }
  if(edge-allocation.edge.start!==plan.counts.edge.count||face-allocation.face.start!==plan.counts.face.count)
    throw Error('Incomplete allocation');
  for(const rows of cuts.values())rows.sort(([a],[b])=>a.localeCompare(b));
  function remainder(f,a,b,ids){
    const rows=[];
    for(const [start,end,chain] of cuts.get(f)??[]){
      if(start>b)break;
      if(end<a)continue;
      if(JSON.stringify(ids)!==JSON.stringify(chain))throw Error('Conflicting ownership during join');
      if(start>a)rows.push([a,day(start,-1)]);
      if(end>=b)return rows;
      a=day(end,1);
    }
    rows.push([a,b]);
    return rows;
  }
  for(const batch of decisions?.batches??[]){
    batch.decisions=batch.decisions.flatMap(d=>remainder(d.face,d.from,d.to,d.ids)
      .map(([from,to])=>({...d,from,to})));
  }
  // Ownership is keyed by face and date, not row number. Keep untouched
  // pages byte-identical instead of shifting the suffix on every join.
  const retained=[],holes=[],overflow=[];
  for(let i=0;i<owners.length;i+=tablePageSize){
    const end=i+tablePageSize;
    for(const row of owners.slice(i,end)){
      const [f,a,b,ids]=row;
      if(!cuts.has(f)){
        (retained.length<end?retained:overflow).push(row);
        continue;
      }
      for(const [x,y] of remainder(f,a,b,ids))
        (retained.length<end?retained:overflow).push([f,x,y,ids]);
    }
    if(end<owners.length)while(retained.length<end){
      holes.push(retained.length);
      retained.push(null);
    }
  }
  const rows=retained.concat(overflow,added);
  for(const slot of holes){
    while(rows.at(-1)===null)rows.pop();
    if(slot>=rows.length)break;
    rows[slot]=rows.pop();
  }
  return {owners:rows,ranges};
}


// Compare temporal differences rather than sampling an interior point.
// Every run has to enter and leave each full ownership chain with exactly
// the same signed multiplicity on both sides of the transaction.
export function verifyInteriorJoins(arcs,variants,before,after){
  const edges=new Map(),changes=new Map(),byChain=new Map();
  const append=(map,k,v)=>{if(!map.has(k))map.set(k,[]);map.get(k).push(v);};
  for(const [n,l,r,refs] of arcs){
    if(l)append(edges,l,[n,1,refs]);
    if(r)append(edges,r,[n,-1,refs]);
  }
  for(const [n,a,b,refs] of variants)append(changes,n,[a,b,refs]);
  for(const [rows,sign] of [[before,-1],[after,1]])for(const [face,start,end,chain] of rows){
    append(byChain,JSON.stringify(chain),[face,start,end,sign]);
  }
  for(const [chain,spans] of byChain){
    const events=new Map();
    for(const [face,start,end,sign] of spans){
      append(events,start,[face,sign]);
      if(end!=='9999-12-31')append(events,day(end,1),[face,-sign]);
    }
    // Contributions are functions of the entire signed path history,
    // including variants which start or finish inside a claim.
    const active=new Map(),pathEvents=new Map();
    for(const [d,rows] of events)for(const [face,sign] of rows){
      for(const [n,dir,refs] of edges.get(face)){
        const factor=sign*dir;
        append(pathEvents,d,[refs,factor]);
        for(const [a,b,v] of changes.get(n)??[]){
          if(b<d)continue;
          const start=a<d?d:a;
          append(pathEvents,start,[refs,-factor]);append(pathEvents,start,[v,factor]);
          if(b!=='9999-12-31'){
            const end=day(b,1);
            append(pathEvents,end,[refs,factor]);append(pathEvents,end,[v,-factor]);
          }
        }
      }
    }
    for(const [d,steps] of pathEvents){
      for(const [refs,factor] of steps)for(const n of refs){
        const k=Math.abs(n),v=(active.get(k)??0)+Math.sign(n)*factor;
        if(v)active.set(k,v);else active.delete(k);
      }
      if(active.size)throw Error('Changed signed boundary '+chain+' '+d+' '+active.keys().next().value);
    }
  }
}


// A new edit can use a longer run for the same segment. Compare at every
// stored endpoint, while leaving all referenced source numbers intact.
export function planSharedInteriors(vertices,runs,arcs,variants,owners,reviewFaces){
  const shared=shareBoundaryRuns(vertices,runs,arcs,variants);
  const plan=planInteriorJoins(shared.arc,shared.variants,owners,shared.run,reviewFaces);
  const ids=new Map();
  for(const [i,path] of runs.entries()){
    ids.set(path.slice().reverse().join(','),-i-1);
    ids.set(path.join(','),i+1);
  }
  const mapped=new Map();
  function original(n){
    const index=Math.abs(n);
    if(!mapped.has(index)){
      const path=shared.run[index-1];
      mapped.set(index,ids.get(path.join(','))??runs.push(path));
    }
    return Math.sign(n)*mapped.get(index);
  }
  // Reuse each section on the other side too. A new split on just one
  // side would leave an uncancelled walk when a parent is assembled.
  const rebound=new Set();
  for(const [i,row] of shared.arc.entries()){
    const refs=row[3].map(original),old=arcs[i][3];
    if(refs.length===old.length&&refs.every((v,k)=>v===old[k]))continue;
    arcs[i][3]=refs;
    rebound.add(row[1]);rebound.add(row[2]);
  }
  plan.rebound=rebound;
  for(const c of plan.plans)c.paths=c.paths.map(row=>row.map(original));
  return plan;
}

// Split at existing exact junctions only. Each undirected segment can occur
// in multiple source runs (including dated variants and the opposite side).
export function nodeSourceSegments(vertices,runs,cuts){
  const steps=new Map(),changed=new Set(),seen=new Set();
  const key=(a,b)=>a*vertices.length+b;
  if(!Number.isSafeInteger(vertices.length**2))throw Error('Vertex table too large');
  for(const [a,b,inside] of cuts){
    if(!inside.length||steps.has(key(a,b)))throw Error('Empty or repeated source cut');
    let last=a;
    for(const next of [...inside,b]){
      if(exactSourceStep(vertices[a],vertices[b],vertices[last],vertices[next])!=='ordered')
        throw Error('Unordered or off-line source cut');
      last=next;
    }
    steps.set(key(a,b),{inside,a,b});
    steps.set(key(b,a),{inside:inside.slice().reverse(),a,b});
  }
  for(const [index,row] of runs.entries()){
    let out;
    for(let i=1;i<row.length;i++){
      const cut=steps.get(key(row[i-1],row[i]));
      if(cut){
        out??=row.slice(0,i);
        out.push(...cut.inside);
        seen.add(key(cut.a,cut.b));
      }
      if(out)out.push(row[i]);
    }
    if(out){runs[index]=out;changed.add(index+1);}
  }
  if(seen.size!==cuts.length)throw Error('Missing source segment');
  return changed;
}

// Use the reviewed changes as signed walks during planning only. Their
// reversed source sides must cancel against the dated owner. Neither these
// planning faces nor a second display layer are stored in the catalog.
export function absorbWalks(input,base,vertices,runs,arcs,owners){
  const extra=[];
  if(!input)return extra;
  if(input.base!==base||input.first!==vertices.length||!input.groups.length||!input.sources.length)
    throw Error('Stale absorption input');
  let face=0,edge=0;
  for(const [n,l,r] of arcs){face=Math.max(face,l,r);edge=Math.max(edge,n);}
  for(const point of input.vertices)vertices.push(canonicalSourcePair(point));
  const inserted=new Map();
  function intern(path){
    const key=path.join(',');
    if(inserted.has(key))return inserted.get(key);
    const ref=runs.push(path);
    inserted.set(path.slice().reverse().join(','),-ref);
    inserted.set(key,ref);
    return ref;
  }
  for(const {chain,start,end,walks} of input.groups){
    if(!chain.length||start>end||!walks.length)throw Error('Missing reviewed interval');
    owners.push([++face,start,end,chain]);
    const balance=new Map();
    for(const path of walks){
      if(path.length<2||path.some((v,i)=>!Number.isSafeInteger(v)||v<0||v>=vertices.length||v===path[i-1]))
        throw Error('Invalid reviewed path');
      for(const [n,delta] of [[path[0],1],[path.at(-1),-1]])balance.set(n,(balance.get(n)??0)+delta);
      extra.push([++edge,face,0,[intern(path)]]);
    }
    if([...balance.values()].some(Boolean))throw Error('Open reviewed interval '+chain+' '+start);
  }
  return extra;
}

export function joinInteriorBoundaries(base,source,{preview=false,progress=()=>{},cuts=[],reviewedOwners=[],absorption}={}){
  const read=source.editionReader(),receipts=source.index;
  const original=read(manifestPath),previousHash=hash(original);
  if(previousHash!==receipts[manifestPath].sha256)throw Error('Stale base edition');
  const manifest=JSON.parse(original),previous=manifest.history;
  if(manifest.displayCoalescences?.length)throw Error('Review nested period bindings before joining');
  const files=new Map(),prior=new Map([[manifestPath,original]]);
  const get=path=>{
    const bytes=read(path);
    if(hash(bytes)!==receipts[path].sha256)throw Error('Unverified source '+path);
    prior.set(path,bytes);
    files.set(path,bytes);
    return JSON.parse(bytes);
  };
  const table=kind=>manifest.chunks[kind].flatMap(s=>get(root+s.file));
  const arcs=table('arc'),owners=table('owner'),runs=table('run');
  const variants=manifest.variants?get(root+'variants.json'):[];
  const decisions=manifest.decisions?get(root+'decisions.json'):null;
  if(manifest.periods)get(root+'periods.json');
  const vertices=table('vertex'),originalCount=runs.length;
  const planning=absorbWalks(absorption,base,vertices,runs,arcs,owners);
  const divided=nodeSourceSegments(vertices,runs,cuts);
  const temporary=new Set(planning.map(row=>row[1]));
  const plan=planSharedInteriors(vertices,runs,arcs.concat(planning),variants,owners,temporary);
  if(planning.length&&!plan.plans.length)throw Error('Unmatched reviewed paths');
  if(divided.size){
    const dated=new Set(variants.filter(row=>row[3].some(n=>divided.has(Math.abs(n)))).map(row=>row[0]));
    for(const [id,l,r,refs] of arcs)if(dated.has(id)||refs.some(n=>divided.has(Math.abs(n)))){
      plan.rebound.add(l);plan.rebound.add(r);
    }
  }
  const stats={...plan.totals,components:plan.plans.length};
  if(!plan.plans.length&&!cuts.length)return {base,stats};
  const stamp=hash(JSON.stringify([previousHash,plan.plans,cuts,reviewedOwners,absorption]));
  progress('planned',{stamp,stats});
  const allocation=preview||!plan.plans.length?Object.fromEntries(Object.entries(plan.counts).map(([k,v])=>[k,{count:v.count,start:v.min}])):
    source.reserve(plan.counts,'interior-'+stamp);
  const updated=applyInteriorJoins(plan,allocation,arcs,owners,decisions);
  const unmatched=updated.owners.find(row=>temporary.has(row[0]));
  if(unmatched)throw Error('Unabsorbed reviewed interval '+JSON.stringify(unmatched));
  const scope=new Set([...reviewedOwners,...updated.ranges.flatMap(r=>r.owners)]);
  for(const [f,,,ids] of owners)if(plan.rebound.has(f))for(const id of ids)scope.add(id);
  const contributors=plan.plans.map(p=>[p.start,p.end,p.chain,hash(JSON.stringify(p.faces))]);
  plan.plans.length=0;
  writeTable('owner',updated.owners,manifest,files);
  if(absorption?.vertices.length)writeTable('vertex',vertices,manifest,files);
  writeTable('arc',arcs,manifest,files);
  if(divided.size||runs.length!==originalCount)writeTable('run',runs,manifest,files);
  if(decisions){
    const bytes=Buffer.from(JSON.stringify(decisions));
    files.set(root+'decisions.json',bytes);
    manifest.decisions=hash(bytes);
  }
  const stored=kind=>manifest.chunks[kind].flatMap(s=>JSON.parse(files.get(root+s.file)));
  const written=stored('owner'),edges=stored('arc');
  const check=shareBoundaryRuns(vertices,stored('run'),edges.concat(planning),variants);
  verifyInteriorJoins(check.arc,check.variants,owners,written);
  if(planInteriorJoins(check.arc.slice(0,edges.length),check.variants,written,check.run).plans.length)throw Error('Unresolved same-chain interior');
  progress('verified',{...stats,scope:scope.size});
  const numbers={...previous?.numbers};
  for(const [kind,{start,count}] of Object.entries(allocation))numbers[kind]=Math.max(numbers[kind]??0,start+count-1);
  manifest.history={format:'territory-delta-v1',base,previous:previousHash,numbers,lineage:previous?.lineage??[],
    edits:[{operationId:'interior-'+stamp,stamp,allocation,ranges:updated.ranges,
      request:{interiorJoins:{stats,contributors,cuts,reviewedOwners,sources:absorption?.sources}}}]};
  files.set(manifestPath,Buffer.from(JSON.stringify(manifest)));
  if(preview)return {base,stats,stamp,files,scope};
  const render=storeFaceIndex(files,prior,analyticBandGrid,undefined,{read,receipts});
  const changed=new Map([...files].filter(([p,b])=>receipts[p]?.sha256!==hash(b)));
  const removalReceipts=new Map();
  const retained=new Set(render.map(s=>s.file));
  for(const {file,sha256} of source.manifest.chunks.render)if(!retained.has(file)){
    const path=root+file;
    removalReceipts.set(path,{path,sha256});
  }
  for(const path of prior.keys())if(!files.has(path))
    removalReceipts.set(path,{path,sha256:receipts[path].sha256});
  return {stamp,stats,base,changed,edition:files,prior,receipts,removalReceipts,scope};
}

// Rebind only unchanged dated face sets. A split or ownership change has
// to go through the ordinary reviewed edit path.
function rebindPeriods(before, after, joins) {
  const old = facePeriods(before), next = facePeriods(after);
  const refs = new Map();
  for (const [owner, periods] of old) {
    const revised = next.get(owner);
    if (revised?.length !== periods.length) throw Error('Changed period count ' + owner);
    for (const [i, a] of periods.entries()) {
      const b = revised[i];
      if (a.from !== b.from || a.to !== b.to || a.faces.length !== b.faces.length ||
          a.faces.some((face, j) => face !== b.faces[j])) throw Error('Changed ownership ' + owner + ' ' + a.from);
      const prior = refs.get(a.ref.id);
      if (prior && prior.id !== b.ref.id) throw Error('Conflicting shared period ' + owner);
      refs.set(a.ref.id, b.ref);
    }
  }
  function bind(row) {
    const ref = refs.get(row.ref.id);
    if (!ref) throw Error('Missing period ' + row.from);
    return {...row, ref};
  }
  return joins.map(row => ({...row, left:bind(row.left), right:bind(row.right)}));
}

function writeTable(kind, values, manifest, files) {
  const previous=manifest.chunks[kind];
  const specs=manifest.chunks[kind]=[];
  // Appended vertices must not fill an already published partial page.
  for(let start=0;start<values.length;){
    const old=previous[specs.length];
    const size=old?.count??tablePageSize;
    if(!Number.isSafeInteger(size)||size<=0)throw Error('Invalid source page size');
    const file=kind+'/'+String(specs.length).padStart(5,'0')+'.json';
    const rows=values.slice(start,start+size),bytes=Buffer.from(JSON.stringify(rows));
    const sha256=hash(bytes);
    if(!files.has(root+file)||old?.sha256!==sha256)files.set(root+file,bytes);
    specs.push({file,sha256,count:rows.length});
    start+=rows.length;
  }
  for(const {file} of previous.slice(specs.length))files.delete(root+file);
}

// A new cut at a repeated junction can change which hole or island a
// directed walk visits next. Keep the original through-path in that case.
// Ordinary interior cuts have only one possible successor.
function protectContacts(data, vertices, runs, arcs, variants) {
  const junction = new Uint8Array(vertices.length);
  const first = new Int32Array(vertices.length).fill(-1), second = first.slice();
  function neighbor(v, u) {
    if (first[v] === -1) first[v] = u;
    else if (first[v] !== u && second[v] === -1) second[v] = u;
    else if (first[v] !== u && second[v] !== u) junction[v] = 1;
  }
  for (const row of runs) {
    junction[row[0]] = junction[row.at(-1)] = 1;
    for (let i = 1; i < row.length; i++) {
      neighbor(row[i], row[i - 1]);
      neighbor(row[i - 1], row[i]);
    }
  }
  const contacts = new Map(), pinned = new Set();
  for (const [id,,,refs] of arcs) {
    const items = [];
    for (const n of refs) {
      const run = runs[Math.abs(n) - 1];
      items.push([run[n > 0 ? 0 : run.length - 1],0,run[n > 0 ? run.length - 1 : 0]]);
      for (let i = 1; i + 1 < run.length; i++) if (junction[run[i]]) items.push([run[i], Math.abs(n)]);
    }
    contacts.set(id, items);
  }
  const dated = new Map();
  for (const [id,a,b,refs] of variants) {
    const first = refs[0], last = refs.at(-1);
    if (!dated.has(id)) dated.set(id, []);
    dated.get(id).push({a,b,items:[[runs[Math.abs(first)-1][first > 0 ? 0 : runs[Math.abs(first)-1].length-1],0,
      runs[Math.abs(last)-1][last > 0 ? runs[Math.abs(last)-1].length-1 : 0]]]});
  }
  const seen = new Int32Array(vertices.length), previous = new Int32Array(vertices.length);
  let generation = 0;
  for (const rows of facePeriods(data).values()) for (const {faces, from} of rows) {
    generation++;
    const active = new Set(faces);
    for (const f of faces) for (const id of data.sides.get(f)) {
      const {left, right} = data.arcs.get(id);
      if (active.has(left) && active.has(right)) continue;
      const items = data.arcBytes(id, from) === data.arcBytes(id) ? contacts.get(id) :
        dated.get(id).find(row => row.a <= from && from <= row.b).items;
      for (const [a, n, b] of items) {
        const v = n || f === left ? a : b;
        if (seen[v] === generation) {
          if (n) pinned.add(n);
          if (previous[v]) pinned.add(previous[v]);
        }
        previous[v] = n;
        seen[v] = generation;
      }
    }
  }
  return pinned;
}

// This explicit operation is never entered by an ordinary edit. Use the
// same immutable inputs, writer, remote ledger and publication checks as a
// workbench save. The pending selections are read, never replayed here.
export function consolidateBoundaries(base, source, selections, progress = () => {}) {
  const read = source.editionReader(), previous = source.manifest, receipts = source.index;
  const manifest = {...previous, chunks:{...previous.chunks}};
  const prior = new Map([[manifestPath, read(manifestPath)]]);
  if (hash(prior.get(manifestPath)) !== receipts[manifestPath].sha256) throw Error('Stale base edition');
  const held = new Set(), faces = new Set();
  for (const {refs} of selections) {
    for (const [key, set] of [['edge',held],['face',faces]]) for (const [a,b] of refs[key] ?? []) {
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a || b - a > 1000000)
        throw Error('Invalid review range');
      for (let n = a; n <= b; n++) set.add(n);
    }
  }
  const original = readGlobeOutlines(read);
  const {files:normalized, review} = planVertexNormalization(read);
  function table(kind) {
    return previous.chunks[kind].flatMap(({file}) => {
      const path = root + file, bytes = read(path);
      prior.set(path, bytes);
      return normalized.has(path) ? normalized.get(path) ? JSON.parse(normalized.get(path)) : [] : JSON.parse(bytes);
    });
  }
  const vertices = table('vertex'), runs = table('run'), arcs = table('arc');
  const variants = previous.variants ? JSON.parse(read(root+'variants.json')) : [];
  const blocked = new Set();
  for (const [id,l,r] of arcs) if (held.has(id) || faces.has(l) || faces.has(r)) blocked.add(id);
  const contacts = protectContacts(original, vertices, runs, arcs, variants);
  const result = shareBoundaryRuns(vertices, runs, arcs, variants, blocked, contacts);
  const stats = {normalization:{spellings:review.spellings,duplicates:review.duplicates,checked:review.checked},
    contacts:contacts.size, heldEdges:[...blocked].sort((a,b)=>a-b), ...result.stats};
  progress('shared', {...stats, heldEdges:blocked.size});
  const files = new Map();
  writeTable('vertex',vertices,manifest,files);
  writeTable('arc',result.arc,manifest,files);
  writeTable('run',result.run,manifest,files);
  if (previous.variants) {
    const path = root+'variants.json', bytes = Buffer.from(JSON.stringify(result.variants));
    prior.set(path, read(path));
    files.set(path, bytes);
    manifest.variants = hash(bytes);
  }
  for (const name of ['decisions','periods']) if (previous[name]) {
    const path = root + name + '.json';
    prior.set(path,read(path));
    files.set(path,prior.get(path));
  }
  for (const {file} of previous.chunks.owner) {
    const path = root + file;
    prior.set(path, read(path));
    files.set(path, prior.get(path));
  }
  delete manifest.renderIndex;
  delete manifest.presentationRecipe;
  delete manifest.chunks.presentation;
  delete manifest.chunks.render;
  files.set(manifestPath, Buffer.from(JSON.stringify(manifest)));
  if (previous.displayCoalescences?.length) {
    const revised = readGlobeOutlines(path => files.get(path));
    manifest.displayCoalescences = rebindPeriods(original, revised, previous.displayCoalescences);
  }

  const previousHash = receipts[manifestPath].sha256;
  const request = {sharedBoundaries:stats};
  const stamp = hash(JSON.stringify([previousHash, request, manifest.chunks, manifest.variants]));
  manifest.history = {format:'territory-delta-v1',base,previous:previousHash,
    lineage:previous.history?.lineage ?? [],numbers:previous.history?.numbers ?? {},
    edits:[{operationId:'share-boundaries-'+stamp,stamp,request}]};
  files.set(manifestPath, Buffer.from(JSON.stringify(manifest)));
  const render = storeFaceIndex(files, prior, analyticBandGrid, undefined, {read, receipts});
  const changed = new Map([...files].filter(([p,b])=>receipts[p]?.sha256!==hash(b)));
  const removalReceipts = new Map();
  const retained = new Set(render.map(s=>s.file));
  for (const {file,sha256} of previous.chunks.render) if (!retained.has(file)) {
    const path = root + file;
    removalReceipts.set(path,{path,sha256});
  }
  for (const path of prior.keys()) if (!files.has(path))
    removalReceipts.set(path,{path,sha256:receipts[path].sha256});
  progress('prepared topology',{stamp,changed:changed.size});
  return {stamp,stats,base,changed,edition:files,prior,receipts,removalReceipts,scope:new Set(review.owners)};
}
