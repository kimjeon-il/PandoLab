import {createHash} from 'node:crypto';
import {sharedArcRuns} from '../../scripts/lib/globe-shared-arcs.mjs';
import {worldFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';
import {canonicalSourcePair} from './face-source-interpolation.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
// A run ends at every source endpoint and at a fork. Two chains may use
// the same storage only if their complete exact vertex sequences agree.
// Pending selections keep their old partitions until the review resolves.
export function shareBoundaryRuns(vertices, input, arcs, variants, holds = new Set(), pinned = new Set()) {
  const ends = new Uint8Array(vertices.length);
  const first = new Int32Array(vertices.length).fill(-1), second = first.slice();
  const locked = new Set(pinned);
  for (const [id,,,refs] of [...arcs, ...variants]) {
    if (holds.has(id)) for (const n of refs) locked.add(Math.abs(n));
  }
  function connect(a, b) {
    if (first[a] === -1) first[a] = b;
    else if (first[a] !== b && second[a] === -1) second[a] = b;
    else if (first[a] !== b && second[a] !== b) ends[a] = 1;
  }
  for (const [index, line] of input.entries()) {
    if (line.length < 2) throw Error('Short source path');
    for (let i = 0; i < line.length; i++) {
      const v = line[i];
      if (!Number.isSafeInteger(v) || v < 0 || v >= ends.length) throw Error('Missing source vertex');
      if (!i || i === line.length - 1) ends[v] = 1;
      if (!i) continue;
      const u = line[i - 1];
      if (u === v || i > 1 && line[i - 2] === v) locked.add(index + 1);
      connect(u, v);
      connect(v, u);
    }
  }

  const run = [], lookup = new Map(), replacement = [null];
  let shared = 0, sections = 0;
  function intern(path) {
    const key = path.join(',');
    const prior = lookup.get(key);
    if (prior) {
      shared += path.length - 1;
      return prior;
    }
    const n = run.push(path);
    lookup.set(path.slice().reverse().join(','), -n);
    lookup.set(key, n);
    return n;
  }
  for (const [i, path] of input.entries()) {
    if (locked.has(i + 1)) {
      replacement.push([run.push(path)]);
      continue;
    }
    const refs = [];
    let start = 0;
    for (let j = 1; j < path.length; j++) {
      if (!ends[path[j]]) continue;
      refs.push(intern(path.slice(start, j + 1)));
      start = j;
    }
    replacement.push(refs);
    sections += refs.length - 1;
  }
  function* walk(table, refs) {
    let last;
    for (const ref of refs) {
      const path = table[Math.abs(ref) - 1];
      if (!ref || !path) throw Error('Unknown boundary chain');
      for (let j = 0; j < path.length; j++) {
        const vertex = path[ref > 0 ? j : path.length - j - 1];
        if (!j && last !== undefined) {
          if (last !== vertex) throw Error('Disconnected shared path');
        } else yield vertex;
        last = vertex;
      }
    }
  }
  function repack([id, a, b, old]) {
    if (!old.length) throw Error('Missing original edge ' + id);
    const refs = old.flatMap(n => n > 0 ? replacement[n] : replacement[-n].slice().reverse().map(v => -v));
    const prior = walk(input, old);
    for (const v of walk(run, refs)) {
      if (prior.next().value !== v) throw Error('Changed signed boundary ' + id);
    }
    if (!prior.next().done) throw Error('Truncated signed boundary ' + id);
    return [id, a, b, refs];
  }
  return {
    run, arc:arcs.map(repack), variants:variants.map(repack),
    stats:{shared, sections, before:input.length, after:run.length, heldRuns:locked.size}
  };
}

// An explicit edition review only. A normal boundary save must never walk
// the world table. This candidate is not an edition: the affected signed
// bindings and derived pages still need review before any activation.
export function planVertexNormalization(read){
  const {manifest}=read;
  function* rows(kind){
    for(const {file,count,sha256} of manifest.chunks[kind]){
      const bytes=read(worldFaceRoot+file);
      if(digest(bytes)!==sha256)throw Error('Unverified coordinate input '+file);
      const data=JSON.parse(bytes);
      if(data.length!==count)throw Error('Wrong coordinate page length '+file);
      yield* data;
    }
  }
  const original=[...rows('vertex')],pairs=[],first=new Map(),representative=[],holes=[];
  let spellings=0;
  for(const [slot,raw] of original.entries()){
    const p=canonicalSourcePair(raw),key=p.join(',');
    if(p[0]!==raw[0]||p[1]!==raw[1])spellings++;
    if(first.has(key))holes.push(slot);
    else first.set(key,slot);
    pairs.push(p);
    representative.push(first.get(key));
  }
  // Keep the first occurrence in place. Fill vacated slots from the tail
  // without ever following a new slot back into the old alias table.
  const relocated=new Map();
  let tail=pairs.length-1;
  for(const slot of holes){
    if(slot>=first.size)break;
    while(representative[tail]!==tail)tail--;
    if(tail<first.size)throw Error('Incomplete coordinate compaction');
    pairs[slot]=pairs[tail];
    relocated.set(tail,slot);
    tail--;
  }
  pairs.length=first.size;
  const target=representative.map(n=>relocated.get(n)??n);
  for(const [key,n] of first){
    if(pairs[target[n]].join(',')!==key)throw Error('Changed exact coordinate');
  }
  first.clear();
  const dirtyRuns=new Set(),edges=new Set(),faces=new Set(),owners=new Set();
  let run=0,checked=0;
  const moved=[];
  for(const points of rows('run')){
    run++;
    moved.push(points.map(i=>{
      if(!Number.isSafeInteger(i)||target[i]===undefined)throw Error('Unknown source vertex');
      const j=target[i],p=pairs[j];
      if(i!==j||original[i][0]!==p[0]||original[i][1]!==p[1])dirtyRuns.add(run);
      return j;
    }));
  }
  function affected(refs){
    checked++;
    let used=false;
    for(const ref of refs){
      if(!ref||!Number.isSafeInteger(ref)||Math.abs(ref)>run)throw Error('Unknown source run');
      if(dirtyRuns.has(Math.abs(ref)))used=true;
    }
    return used;
  }
  const dated=new Set();
  if(manifest.variants){
    const bytes=read(worldFaceRoot+'variants.json');
    if(digest(bytes)!==manifest.variants)throw Error('Unverified dated coordinates');
    for(const [id,,,refs] of JSON.parse(bytes))if(affected(refs))dated.add(id);
  }
  for(const [id,l,r,refs] of rows('arc')){
    if(!affected(refs)&&!dated.has(id))continue;
    edges.add(id);
    if(l)faces.add(l);
    if(r)faces.add(r);
  }
  for(const id of dated)if(!edges.has(id))throw Error('Unknown dated edge '+id);
  for(const [face,,,chain] of rows('owner'))if(faces.has(face))for(const owner of chain)owners.add(owner);
  const files=new Map(),pages=[];
  for(const [kind,values] of [['vertex',pairs],['run',moved]]){
    let start=0;
    for(const {file,count,sha256} of manifest.chunks[kind]){
      const next=values.slice(start,start+count);
      start+=count;
      const bytes=Buffer.from(JSON.stringify(next)),after=digest(bytes);
      if(after===sha256)continue;
      const path=worldFaceRoot+file;
      files.set(path,next.length?bytes:null);
      pages.push({path,before:sha256,after:next.length?after:null,count:next.length});
    }
  }
  return {files,review:{spellings,duplicates:holes.length,original:original.length,vertices:pairs.length,
    checked,runs:dirtyRuns.size,edges:[...edges],faces:[...faces],owners:[...owners],pages}};
}

// Intern the exact source values, including rational intersections. A run
// is stored once even when visited backwards by a different dated arc.
export function encodeFaceTopology(data,history){
  const prior=data.topology?.sourcePages;
  // Keep existing slots when the editor walks a new row first. Only holes
  // from removed rows may be filled by another row, then append the rest.
  function stableRows(order,rows,identify){
    if(!order)return rows;
    const fresh=new Map(rows.map(row=>[identify(row),row]));
    if(fresh.size!==rows.length)throw Error('Duplicate source row identity');
    const result=new Array(rows.length);
    for(let i=0;i<Math.min(order.length,result.length);i++){
      const key=order[i];
      if(!fresh.has(key))continue;
      result[i]=fresh.get(key);
      fresh.delete(key);
    }
    const extra=fresh.values();
    for(let i=0;i<result.length;i++)if(!result[i])result[i]=extra.next().value;
    return result;
  }
  const files=new Map(),chunks={},points=new Map(),runs=new Map();
  const put=(file,value)=>{
    const bytes=Buffer.from(JSON.stringify(value));
    files.set(worldFaceRoot+file,bytes);
    return digest(bytes);
  };
  function writer(name){
    const specs=chunks[name]=[];
    let rows=[];
    function flush(){
      if(!rows.length)return;
      const file=name+'/'+String(specs.length).padStart(5,'0')+'.json';
      specs.push({file,count:rows.length,sha256:put(file,rows)});
      rows=[];
    }
    return {add(row){
      rows.push(row);
      if(rows.length===(prior?.[name]?.[specs.length]?.count??4096))flush();
    },flush};
  }
  const vertex=writer('vertex'),run=writer('run'),arc=writer('arc'),owner=writer('owner');
  const links=new Map((data.shared&&data.shared.revision===data.arcRevision?data.shared:sharedArcRuns(data)).links);
  // Arc bindings hash the stored coordinates, including the representation
  // of a dyadic fraction. Intern by exact value, but reuse the input edition's
  // spelling even when a new use of that junction is visited first.
  const sourcePairs=new Map(),originals=data.topology?.points??[];
  for(const {raw} of originals){
    if(typeof raw[0]!=='string'&&typeof raw[1]!=='string')continue;
    const pair=canonicalSourcePair(raw);
    if(pair[0]===raw[0]&&pair[1]===raw[1])continue;
    const key=pair.join(',');
    if(!sourcePairs.has(key))sourcePairs.set(key,new Map());
    sourcePairs.get(key).set(JSON.stringify(raw),raw);
  }
  // Two separately signed runs may already use different spellings for
  // the same point. Rewriting either one invalidates an unrelated binding.
  if(sourcePairs.size)for(const {raw} of originals){
    const forms=sourcePairs.get(raw.join(','));
    if(forms)forms.set(JSON.stringify(raw),raw);
  }
  let visits=0,uses=0,vertexCount=0;
  function point(raw,stored=false){
    if(!stored)visits++;
    let pair=canonicalSourcePair(raw),key=pair.join(',');
    const forms=sourcePairs.get(key);
    if(forms){
      pair=forms.get(JSON.stringify(raw))??forms.get(JSON.stringify(pair))??forms.values().next().value;
      if(forms.size>1)key=JSON.stringify(pair);
    }
    if(stored||!points.has(key)){
      if(!points.has(key))points.set(key,vertexCount);
      vertex.add(stored?raw:pair);
      vertexCount++;
    }
    return points.get(key);
  }
  // Saved inspections address vertices by slot and signed page. An earlier
  // arc in traversal order must not renumber an unrelated country's rings.
  // Seal even a partially filled page before appending new coordinates.
  if(prior){
    for(const page of prior.vertex){
      for(let i=0;i<page.count;i++)point(originals[vertexCount].raw,true);
      vertex.flush();
      const saved=chunks.vertex.at(-1);
      if(saved.file!==page.file||saved.count!==page.count||saved.sha256!==page.sha256)
        throw Error('Changed source vertex page '+page.file);
    }
    if(vertexCount!==originals.length)throw Error('Incomplete source vertex pages');
  }
  // Signed references are one-based. Retain the original orientation even
  // if the first consumer of the run is now its opposite neighbour.
  const paths=[],retained=new Set(),newPaths=[];
  function register(ids,id){
    runs.set(ids.slice().reverse().join(','),-id);
    runs.set(ids.join(','),id);
  }
  if(prior){
    const slots=new Map(originals.map((p,i)=>[p,i]));
    // The workbench appends trial paths to this same array. Only rows
    // covered by the source receipts belong to the prior signed pool.
    const limit=prior.run.reduce((n,page)=>n+page.count,0);
    for(let i=0;i<limit;i++){
      const ids=data.topology.runs[i].map(p=>slots.get(p));
      if(ids.includes(undefined))throw Error('Unknown stored boundary vertex');
      paths.push(ids);
      if(!runs.has(ids.join(',')))register(ids,paths.length);
    }
  }
  function intern(ids){
    uses++;
    const saved=runs.get(ids.join(','));
    if(saved){
      if(Math.abs(saved)<=paths.length)retained.add(Math.abs(saved));
      return saved;
    }
    const id=paths.length+newPaths.push(ids);
    register(ids,id);
    return id;
  }
  const arcRows=[];
  for(const [id,{left,right}] of data.arcs){
    const path=data.arcPath(id).map(p=>point(p.raw));
    let start=0;
    const refs=(links.get(id)??[[id,0,path.length-1]]).map(([,a,b])=>{
      const end=start+Math.abs(b-a);
      if(end<=start||end>=path.length)throw Error('Invalid run partition '+id);
      const ref=intern(path.slice(start,end+1));
      start=end;
      return ref;
    });
    if(start!==path.length-1)throw Error('Incomplete arc '+id);
    arcRows.push([id,left,right,refs]);
  }
  const variants=[];
  for(const [id,versions] of data.alternates)for(const {from,to} of versions)
    variants.push([id,from,to,(data.runPaths?.(id,from)??[data.arcPath(id,from)])
      .map(path=>intern(path.map(p=>point(p.raw))))]);
  const originalCount=paths.length,assigned=[];
  let slot=1;
  for(const ids of newPaths){
    while(retained.has(slot))slot++;
    paths[slot-1]=ids;
    assigned.push(slot++);
  }
  const count=paths.length;
  for(const ids of paths)run.add(ids);
  for(const rows of [arcRows,variants])for(const row of rows)
    row[3]=row[3].map(ref=>Math.abs(ref)<=originalCount?ref:Math.sign(ref)*assigned[Math.abs(ref)-originalCount-1]);
  for(const row of stableRows(data.topology?.arcOrder,arcRows,row=>row[0]))arc.add(row);
  const ownerRows=[];
  for(const [id,rows] of data.owners)for(const {from,to,ids} of rows)ownerRows.push([id,from,to,ids]);
  for(const row of stableRows(data.topology?.ownerOrder,ownerRows,([id,from])=>id+'@'+from))owner.add(row);
  for(const w of [vertex,run,arc,owner])w.flush();
  const manifest={schemaVersion:2,parent:'world',chunks,history,caspian:data.caspian,
    decisions:data.decisions?put('decisions.json',data.decisions):null,
    variants:variants.length?put('variants.json',variants):null,
    periods:data.periods.length?put('periods.json',data.periods):null};
  if(data.displayCoalescences?.length)manifest.displayCoalescences=data.displayCoalescences;
  put('manifest.json',manifest);
  return {files,stats:{vertices:vertexCount,visits,runs:count,uses}};
}

// Reshapes preserve incidence. A certified frontier can also repartition
// existing paths, using only vertices already present in the selected arcs.
// Return null when the edit needs the more general review path. Output is
// a sparse overlay; its render and presentation checks still have to run.
export function encodeBoundaryTopology(index,w,history,{deferManifest=false,receipts}={}){
  const changes=w.history.changes;
  const alignment=history.edits?.length&&history.edits.every(({request:q})=>
      q.frontier?.exact===true&&!q.frontier.transfer&&!q.frontier.retire?.length&&
      !q.boundary&&!q.face&&!q.relink&&!q.restore&&!q.territories);
  if(!changes?.size||!history.edits?.length||!alignment&&!history.edits.every(({request:q})=>
      q.boundary&&!q.face&&!q.relink&&!q.restore&&!q.territories&&!q.frontier)||
      w.owners.changes.size||w.arcs.changes.size||w.sides.changes.size)return null;
  const {manifest:prior,db:{get}}=index;
  const count=kind=>prior.chunks[kind].reduce((n,s)=>n+s.count,0);
  const runCount=count('run'),affected=new Set(),owners=new Set();
  const replacements=new Map(),retained=new Set(),originals=new Map(),sourceRuns=new Set();
  for(const [id,rows] of changes){
    const arc=get('a',id);
    if(!arc||!rows?.length||arc.variants[0]?.from==='0001-01-01')return null;
    originals.set(id,arc);
    for(const row of rows){
      const before=arc.variants.find(v=>v.from<=row.from&&v.to>=row.from)??arc;
      if(!alignment&&before.refs.length!==row.refs.length)return null;
      let touched=false;
      if(alignment){
        touched=before.refs.length!==row.refs.length||before.refs.some((r,i)=>r!==row.refs[i]);
        for(const ref of before.refs)sourceRuns.add(Math.abs(ref));
        for(const ref of row.refs)if(Math.abs(ref)>runCount)replacements.set(Math.abs(ref),{});
      }else for(const [i,ref] of row.refs.entries()){
        const old=Math.abs(before.refs[i]),next=Math.abs(ref);
        if(before.refs[i]===ref){retained.add(old);continue;}
        if(next<=runCount||Math.sign(ref)!==Math.sign(before.refs[i]))return null;
        touched=true;
        if(replacements.has(next)&&replacements.get(next).old!==old)return null;
        replacements.set(next,{old});
      }
      if(!touched)continue;
      for(const face of [arc.left,arc.right]){
        if(!face)continue;
        affected.add(face);
        for(const h of get('o',face)??[]){
          if(row.from>h.to||row.to<h.from)continue;
          for(const owner of h.ids){
            owners.add(owner);
          }
        }
      }
    }
  }
  if(!alignment&&!replacements.size||!owners.size)return null;
  if(alignment)for(const {ranges} of history.edits)for(const r of ranges){
    affected.add(r.face);
    for(const owner of r.owners)owners.add(owner);
  }
  const files=new Map(),chunks={...prior.chunks};
  const manifest={...prior,history,chunks};
  if(prior.displayCoalescences)manifest.displayCoalescences=structuredClone(prior.displayCoalescences);
  delete manifest.renderIndex;delete manifest.presentationRecipe;
  delete chunks.render;delete chunks.presentation;
  function put(file,value){
    const bytes=Buffer.from(JSON.stringify(value));
    files.set(worldFaceRoot+file,bytes);
    return digest(bytes);
  }
  const updates=new Map();
  function patch(kind,slot,row){
    if(!updates.has(kind))updates.set(kind,new Map());
    updates.get(kind).set(slot,row);
  }

  // Recycle a run slot only when every signed consumer, including dated
  // alternatives, has moved off its old value. Keep unrelated slots stable.
  let nextRun=runCount,nextVertex=count('vertex');
  const used=new Set(),available=new Map(),points=new Map();
  for(const run of sourceRuns)for(const id of index.item('run',run)){
    const key=canonicalSourcePair(index.item('vertex',id)).join(',');
    if(points.has(key)&&points.get(key)!==id)throw Error('Ambiguous source vertex slots');
    points.set(key,id);
  }
  for(const [n,entry] of replacements){
    if(alignment){
      const path=w.path(n);
      if(!path||path.length<2)throw Error('Missing shared frontier '+n);
      entry.slot=++nextRun;
      entry.pairs=path.map(p=>canonicalSourcePair(p.raw));
      entry.ids=entry.pairs.map(p=>{
        const id=points.get(p.join(','));
        if(id===undefined)throw Error('New vertex in exact alignment');
        return id;
      });
      continue;
    }
    const {old}=entry,users=get('ra',old);
    if(!users?.length)throw Error('Unindexed boundary run '+old);
    entry.slot=!retained.has(old)&&!used.has(old)&&users.every(id=>changes.has(id))?old:++nextRun;
    used.add(entry.slot);
    const ids=index.item('run',old),path=w.path(n);
    if(!path||path.length<2)throw Error('Missing edited boundary '+n);
    const pairs=path.map(p=>canonicalSourcePair(p.raw));
    const keys=ids.map(id=>canonicalSourcePair(index.item('vertex',id)).join(','));
    if(keys[0]!==pairs[0].join(',')||keys.at(-1)!==pairs.at(-1).join(','))return null;
    for(const [i,key] of keys.entries()){
      const id=ids[i];
      points.set(key,id);
      // A signed presentation may share its vertex with another date even
      // if only one source run owns the slot. Never overwrite those pages.
      if(!prior.chunks.presentation?.length&&entry.slot===old&&i>0&&i<ids.length-1&&id!==ids[0]&&id!==ids.at(-1))
        available.set(id,old);
    }
    Object.assign(entry,{pairs,ids});
  }
  for(const {pairs} of replacements.values())for(const p of pairs)available.delete(points.get(p.join(',')));
  const spare=[];
  for(const [id,run] of available){
    const links=get('vr',id);
    if(links?.length===1&&links[0]===run)spare.push(id);
  }
  for(const {slot,pairs,ids} of replacements.values()){
    const row=pairs.map((p,i)=>{
      if(!i)return ids[0];
      if(i===pairs.length-1)return ids.at(-1);
      const key=p.join(',');
      if(!points.has(key)){
        const id=spare.pop()??nextVertex++;
        points.set(key,id);
        patch('vertex',id,p);
      }
      return points.get(key);
    });
    if(slot>runCount||row.length!==ids.length||row.some((v,i)=>v!==ids[i]))patch('run',slot,row);
  }

  const same=(a,b)=>a.length===b.length&&a.every((r,i)=>r===b[i]);
  const remap=refs=>refs.map(ref=>Math.sign(ref)*(replacements.get(Math.abs(ref))?.slot??Math.abs(ref)));
  const changedVariants=new Map();
  for(const [id,rows] of changes){
    const arc=originals.get(id),refs=remap(rows[0].refs);
    if(!same(refs,arc.refs))patch('arc',arc.order,[id,arc.left,arc.right,refs]);
    const variants=[];
    for(const {from,to,refs:raw} of rows.slice(1)){
      const path=remap(raw);
      if(!same(path,refs)||arc.variants.some(v=>v.from===from&&v.to===to))
        variants.push([id,from,to,path]);
    }
    if(variants.length!==arc.variants.length||variants.some(([,from,to,path],i)=>{
      const v=arc.variants[i];return v.from!==from||v.to!==to||!same(path,v.refs);
    }))changedVariants.set(id,variants);
  }
  if(changedVariants.size){
    const rows=prior.variants?JSON.parse(index.read(worldFaceRoot+'variants.json')):[];
    const next=rows.filter(([id])=>!changedVariants.has(id));
    for(const list of changedVariants.values())for(const row of list)next.push(row);
    manifest.variants=next.length?put('variants.json',next):null;
  }

  // Only the tail can grow. Preserve every existing page's start offset.
  for(const [kind,edits] of updates){
    const specs=chunks[kind]=prior.chunks[kind].slice();
    let offset=kind==='run'?1:0;
    const slots=[...edits.keys()].sort((a,b)=>a-b);
    for(let i=0,j=0;j<slots.length;i++){
      const spec=specs[i],end=offset+(spec?.count??0);
      // A run can contain tens of thousands of vertices. Appending to a
      // heavy tail would reinsert every unchanged reverse dependency.
      const sealed=i+1<specs.length||spec&&(kind==='vertex'&&prior.chunks.presentation?.length||receipts?.[worldFaceRoot+spec.file]?.bytes>=65536);
      const limit=sealed?end:Math.max(end,offset+4096);
      if(slots[j]>=limit&&spec){offset=end;continue;}
      const file=spec?.file??kind+'/'+String(i).padStart(5,'0')+'.json';
      const rows=spec?JSON.parse(index.read(worldFaceRoot+file)):[];
      if(spec&&rows.length!==spec.count)throw Error('Changed partition '+file);
      while(j<slots.length&&slots[j]<limit){
        const id=slots[j++];
        if(id<offset||id>offset+rows.length)throw Error('Noncontiguous '+kind+' update');
        rows[id-offset]=edits.get(id);
      }
      if(!rows.length)throw Error('Empty boundary partition '+file);
      specs[i]={file,count:rows.length,sha256:put(file,rows)};
      offset+=rows.length;
    }
  }
  if(!deferManifest)put('manifest.json',manifest);
  return {files,affected,manifest,owners,stats:{vertices:nextVertex,runs:nextRun,changedRuns:replacements.size,changedArcs:changes.size}};
}
