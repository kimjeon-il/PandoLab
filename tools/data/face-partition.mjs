import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {junctionKey} from '../../scripts/lib/globe-face-triangulation.mjs';
import {isDeepStrictEqual} from 'node:util';
import {canonicalSourcePair,exactSourceStep} from './face-source-interpolation.mjs';
import {createHash} from 'node:crypto';
import {sharedArcRuns} from '../../scripts/lib/globe-shared-arcs.mjs';
import {makePoint} from '../../scripts/lib/globe-analytic-outlines.mjs';

// Ring starts and independent island order are traversal choices. Never
// reverse a walk, flatten holes into shells or compare projected doubles.
function walks(shape, source) {
  function ring(points) {
    const keys = points.map(xy => canonicalSourcePair(source(xy)).join(','));
    if (keys.length < 4 || keys.pop() !== keys[0]) throw Error('Open reviewed ring');
    let first = 0;
    for (let i = 1; i < keys.length; i++) {
      if (keys[i] > keys[first]) continue;
      let j = 0;
      while (j < keys.length && keys[(i+j)%keys.length] === keys[(first+j)%keys.length]) j++;
      if (keys[(i+j)%keys.length] < keys[(first+j)%keys.length]) first = i;
    }
    return keys.slice(first).concat(keys.slice(0,first)).join(';');
  }
  return shape.coordinates.map(([shell,...holes]) =>
    JSON.stringify([ring(shell),...holes.map(ring).sort()])).sort();
}

export function sameReviewedShape(before, after, source) {
  function unique(ring) {
    let previous;
    return ring.filter(p=>{
      const key=canonicalSourcePair(source(p)).join(',');
      if (key===previous) return false;
      previous=key;
      return true;
    });
  }
  before={...before,coordinates:before.coordinates.flatMap(([shell,...holes])=>{
    const inner=holes.filter(r=>!isRetrace(r,source));
    if (!isRetrace(shell,source)) return [[shell,...inner].map(unique)];
    if (inner.length) throw Error('Orphan reviewed hole');
    return [];
  })};
  if (isDeepStrictEqual(walks(before,source),walks(after,source))) return true;
  // A new junction can be the first point of the new walk. Align on a
  // surviving source vertex and prove every additional point in order.
  function subdivides(a,b) {
    if (b.length<a.length) return false;
    const raw = a.map(p=>canonicalSourcePair(source(p)));
    const next = b.map(p=>canonicalSourcePair(source(p)));
    const size = next.length-1;
    for (let offset=0;offset<size;offset++) {
      if (next[offset].join()!==raw[0].join()) continue;
      let i=1;
      for (let j=0;j<size && i<raw.length;j++) {
        const prev=next[(offset+j)%size], p=next[(offset+j+1)%size];
        if (p.join()===raw[i].join()) {
          i++;
          if (i===raw.length && j===size-1) return true;
        } else if (exactSourceStep(raw[i-1],raw[i],prev,p)!=='ordered') break;
      }
    }
    return false;
  }
  function match(left,right,same) {
    if (left.length!==right.length) return false;
    const remaining = right.slice();
    for (const item of left) {
      const i = remaining.findIndex(other=>same(item,other));
      if (i<0) return false;
      remaining.splice(i,1);
    }
    return true;
  }
  return match(before.coordinates,after.coordinates,([a,...holes],[b,...others])=>
    subdivides(a,b) && match(holes,others,subdivides));
}

function isRetrace(ring,source) {
  if (ring.length<3) return false;
  const a=source(ring[0]), key=junctionKey({raw:a});
  if (junctionKey({raw:source(ring.at(-1))})!==key) return false;
  const other=ring.find(p=>junctionKey({raw:source(p)})!==key);
  if (!other) return true;
  const b=source(other);
  return ring.every(p=>exactSourceStep(a,b,a,source(p))!=='off-line');
}

const shiftDay = (d,n) => new Date(Date.parse(d)+n*86400000).toISOString().slice(0,10);
function splitPeriod(row, start, end, change) {
  if (row.to < start || row.from > end) return [row];
  const next = [];
  if (row.from < start) next.push({...row,to:shiftDay(start,-1)});
  if (change) next.push(change({...row,from:row.from < start ? start : row.from,
    to:row.to > end ? end : row.to}));
  if (row.to > end) next.push({...row,from:shiftDay(end,1)});
  return next;
}

function dependsOnEdit(dependencies,id,start,end,changes) {
  const touches = (refs,kind,n) => refs[kind].some(([a,b])=>a<=n && n<=b);
  // A name alone does not connect two disjoint eras. Persistent source
  // references remain dependencies across dates, including undo records.
  return dependencies.some(s=>s.unknown ||
    (s.names.includes(id) && (!s.dates.length || s.dates.some(([a,b])=>a<=end && b>=start))) ||
    changes.some(c=>touches(s.refs,'edge',c.edge) || touches(s.refs,'face',c.face) ||
      c.peer && touches(s.refs,'face',c.peer)));
}

// Replace a closed component only for its proven window. Old faces and
// arcs still serve other dates. Only the store can grant permanent IDs.
export function allocateJointPartition(data,graph,{reserve,base,dependencies}) {
  const {start,end,edges}=graph;
  let {parts,arcs:lines,predecessors}=graph;
  if (graph.conflict || graph.peers.length || !parts.length || !lines.length ||
      predecessors.length!==lines.length || !base || start>end)
    throw Error('Incomplete joint partition');
  const source=new Set(graph.faces), cells=new Set(), refs=[], affected=new Set();
  const expected=new Map(edges);
  for (const face of source) {
    const rows=data.owners.get(face).filter(r=>r.from<=end && r.to>=start);
    if (rows.length!==1 || rows[0].from>start || rows[0].to<end)
      throw Error('Changed joint period '+face);
    for (const id of rows[0].ids) affected.add(id);
    for (const edge of data.sides.get(face)) {
      const {left,right}=data.arcs.get(edge), peer=left===face?right:left;
      if (!expected.has(edge) || data.arcBytes(edge,start)!==expected.get(edge) ||
          data.arcBytes(edge,end)!==expected.get(edge) ||
          data.alternates.get(edge)?.some(r=>r.from<=end&&r.to>=start&&r.data!==expected.get(edge)) ||
          !source.has(peer) && data.owners.get(peer)?.some(r=>r.from<=end&&r.to>=start&&r.ids.length))
        throw Error('Unresolved source edge '+edge);
      refs.push({face,edge,peer});
    }
  }
  if (new Set(refs.map(r=>r.edge)).size!==edges.length) throw Error('Invalid source edge set');
  for (const [cell,ids,parents] of parts) {
    if (!cell || cells.has(cell) || !ids.length || parents.some(n=>!source.has(n)) ||
        ids.some(id=>!affected.has(id))) throw Error('Invalid joint ancestry');
    cells.add(cell);
  }
  for (const id of affected) if (dependsOnEdit(dependencies,id,start,end,refs))
    throw Error('Pending editor dependency '+id);
  const balance=new Map([...cells].map(n=>[n,new Map()]));
  const paths=lines.map(([l,r,points],i)=>{
    if (l===r || points.length<2 || predecessors[i].some(n=>!edges[n]))
      throw Error('Invalid joint incidence');
    const path=points.map(makePoint);
    for (const [cell,sign] of [[l,1],[r,-1]]) if (cell) {
      const row=balance.get(cell);
      if (!row) throw Error('Missing joint cell');
      for (const [p,d] of [[path[0],sign],[path.at(-1),-sign]]) {
        const k=junctionKey(p);
        row.set(k,(row.get(k)??0)+d);
      }
    }
    return path;
  });
  for (const row of balance.values()) if (!row.size || [...row.values()].some(Boolean))
    throw Error('Open joint boundary');
  // A disconnected island with identical dated incidence is outside the
  // split. Keep both its numbers even if the sweep rotated its ring.
  const uses=new Map(), incident=new Map(), retained=new Set();
  for (const [,,parents] of parts) for (const n of parents) uses.set(n,(uses.get(n)??0)+1);
  for (const [i,[l,r]] of lines.entries()) for (const cell of [l,r]) if (cell)
    incident.set(cell,incident.has(cell)?-1:i);
  const labels=new Map([[0,0]]);
  for (const [cell,ids,parents] of parts) {
    const [face]=parents,i=incident.get(cell);
    if (parents.length!==1 || uses.get(face)!==1 || i<0 || data.sides.get(face).length!==1 ||
        !isDeepStrictEqual(data.owners.get(face).find(r=>r.from<=start&&r.to>=end).ids,ids)) continue;
    const [edge]=data.sides.get(face),{left,right}=data.arcs.get(edge);
    if (left&&right || lines[i][0]&&lines[i][1]) continue;
    const before=data.arcPath(edge,start).map(p=>p.raw), after=lines[i][2];
    if (before.length!==after.length) continue;
    const ring=path=>walks({coordinates:[[path]]},p=>p)[0];
    if (ring(before)!==ring((left===face)===(lines[i][0]===cell)?after:after.slice().reverse())) continue;
    retained.add(i);
    labels.set(cell,face);
    source.delete(face);
  }
  parts=parts.filter(([cell])=>!labels.has(cell));
  lines=lines.filter((_,i)=>!retained.has(i));
  predecessors=predecessors.filter((_,i)=>!retained.has(i));
  const selectedPaths=paths.filter((_,i)=>!retained.has(i));
  if (!parts.length || !lines.length) throw Error('No partition allocation required');
  const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const request='partition:'+digest([base,start,end,edges,parts,lines,predecessors]);
  const allocation=reserve({face:{min:1,count:parts.length},edge:{min:1,count:lines.length}},request);
  const owners=new Map(data.owners),sides=new Map(data.sides),arcs=new Map(data.arcs);
  const stored=new Map(), lineage=[];
  for (const face of source) owners.set(face,data.owners.get(face).flatMap(r=>splitPeriod(r,start,end,null)));
  function number(kind,i,count) {
    const range=allocation[kind], n=range.start+i;
    if (range.count!==count || !Number.isSafeInteger(n) || n<=0 ||
        (kind==='face'?owners.has(n)||sides.has(n):arcs.has(n))) throw Error('Invalid joint reservation');
    return n;
  }
  for (const [i,[cell,ids,parents]] of parts.entries()) {
    const child=number('face',i,parts.length);
    labels.set(cell,child);
    owners.set(child,[{from:start,to:end,ids}]);
    sides.set(child,[]);
    for (const parent of parents) lineage.push({kind:'face',parent,child,day:start});
  }
  for (const [i,[l,r,points]] of lines.entries()) {
    const child=number('edge',i,lines.length), left=labels.get(l),right=labels.get(r);
    arcs.set(child,{left,right,data:digest(points)});
    stored.set(child,selectedPaths[i]);
    for (const face of [left,right]) if (face) sides.get(face).push(child);
    for (const index of predecessors[i]) lineage.push({kind:'edge',parent:edges[index][0],child,day:start});
  }
  return {allocation,request,lineage,owners,sides,arcs,labels,
    arcPath:(edge,day)=>stored.get(edge)??data.arcPath(edge,day),
    arcBytes:(edge,day)=>stored.has(edge)?arcs.get(edge).data:data.arcBytes(edge,day)};
}

// A cut between existing junctions changes incidence, never the adjacent
// faces' geometry. Both descendants inherit every other ownership window.
export function splitReviewedFace(data,graph,face,{reserve,base,dependencies}) {
  const {start,end,parts,edges,predecessors}=graph;
  const children=parts.filter(([, ,parents])=>parents.includes(face));
  if (graph.conflict || !base || start>end || children.length<2 ||
      children.some(([,ids,p])=>p.length!==1 || !ids.length)) throw Error('Invalid face split');
  const history=data.owners.get(face), current=history.find(r=>r.from<=start&&r.to>=end);
  if (data.decisions?.batches.some(b=>b.decisions.some(r=>r.face===face)))
    throw Error('Existing adjudication requires rebinding '+face);
  if (!current || children.some(([,ids])=>ids[0]!==current.ids[0])) throw Error('Changed parent chain');
  const cells=new Map(children.map(([cell],i)=>[cell,i]));
  const outer=new Map(),inner=[],refs=[];
  const balances=children.map(()=>new Map());
  for (const [i,[l,r,raw]] of graph.arcs.entries()) {
    if (!cells.has(l)&&!cells.has(r)) continue;
    const path=raw.map(makePoint);
    if (l===r || path.length<2) throw Error('Invalid split path');
    for (const [n,sign] of [[l,1],[r,-1]]) if (cells.has(n)) {
      const row=balances[cells.get(n)];
      for (const [p,d] of [[path[0],sign],[path.at(-1),-sign]]) {
        const k=junctionKey(p);
        row.set(k,(row.get(k)??0)+d);
      }
    }
    if (cells.has(l)&&cells.has(r)) {
      if (predecessors[i].length) throw Error('Cut overlaps source edge');
      inner.push({l,r,path});
      continue;
    }
    if (predecessors[i].length!==1) throw Error('Changed external junction');
    const [edge,hash]=edges[predecessors[i][0]], {left,right}=data.arcs.get(edge);
    const peer=left===face?right:left;
    if (outer.has(edge) || !data.sides.get(face).includes(edge) ||
        data.arcBytes(edge,start)!==hash || data.arcBytes(edge,end)!==hash ||
        data.alternates.get(edge)?.some(v=>v.from<=end&&v.to>=start&&v.data!==hash))
      throw Error('Stale external edge '+edge);
    const route=(left===face)===cells.has(l)?path:path.slice().reverse();
    const old=data.arcPath(edge,start);
    if (left!==face && right!==face) throw Error('Missing incidence');
    let pos=0;
    for (const p of route) {
      if (pos<old.length && junctionKey(old[pos])===junctionKey(p)) pos++;
      else if (!pos || pos===old.length ||
        exactSourceStep(old[pos-1].raw,old[pos].raw,old[pos-1].raw,p.raw)!=='ordered')
        throw Error('Moved external edge '+edge);
    }
    if (pos!==old.length) throw Error('Shortened external edge '+edge);
    refs.push({edge,face,peer});
    outer.set(edge,cells.has(l)?l:r);
  }
  if (outer.size!==data.sides.get(face).length || !inner.length ||
      balances.some(row=>!row.size||[...row.values()].some(Boolean))) throw Error('Incomplete split');
  for (const id of new Set([...history,...children.map(([,ids])=>({ids}))].flatMap(r=>r.ids)))
    if (dependsOnEdit(dependencies,id,start,end,refs)) throw Error('Pending split dependency '+id);
  const request='split:'+createHash('sha256').update(JSON.stringify([base,face,start,end,children,
    [...outer],inner.map(({l,r,path})=>[l,r,path.map(p=>p.raw)])])).digest('hex');
  const allocation=reserve({face:{min:1,count:children.length},edge:{min:1,count:inner.length}},request);
  for (const [kind,count] of [['face',children.length],['edge',inner.length]]) {
    const range=allocation[kind];
    if (range.count!==count || range.start<=0 || !Number.isSafeInteger(range.start+count-1))
      throw Error('Invalid split reservation');
  }
  const owners=new Map(data.owners),arcs=new Map(data.arcs),sides=new Map(data.sides);
  const labels=new Map(),lineage=[],paths=new Map();
  owners.delete(face);
  sides.delete(face);
  for (const [i,[cell,ids]] of children.entries()) {
    const child=allocation.face.start+i;
    if (data.sides.has(child)||data.owners.has(child)) throw Error('Occupied split face');
    labels.set(cell,child);
    sides.set(child,[]);
    owners.set(child,history.flatMap(r=>splitPeriod(r,start,end,v=>({...v,ids}))));
    lineage.push({kind:'face',parent:face,child,day:start});
  }
  for (const [edge,cell] of outer) {
    const arc=arcs.get(edge),child=labels.get(cell);
    arcs.set(edge,{...arc,[arc.left===face?'left':'right']:child});
    sides.get(child).push(edge);
  }
  for (const [i,{l,r,path}] of inner.entries()) {
    const edge=allocation.edge.start+i,left=labels.get(l),right=labels.get(r);
    if (arcs.has(edge)) throw Error('Occupied split edge');
    const hash=createHash('sha256').update(JSON.stringify(path.map(p=>p.raw))).digest('hex');
    arcs.set(edge,{left,right,data:hash});
    paths.set(edge,path);
    sides.get(left).push(edge);
    sides.get(right).push(edge);
  }
  return {owners,arcs,sides,allocation,labels,lineage,request,
    arcPath:(n,day)=>paths.get(n)??data.arcPath(n,day),
    arcBytes:(n,day)=>paths.has(n)?arcs.get(n).data:data.arcBytes(n,day)};
}

// A cell can change owners independently of its neighbours. Keep the
// half-open review intervals separate from inclusive storage dates.
export function partitionProfiles({profiles,held}) {
  const windows=[], lookup=new Map(), parts={};
  for (const [cell,rows] of Object.entries(profiles)) {
    const stops=held[cell]??[];
    parts[cell]=rows.map(([start,stop,ids,parents])=>{
      if (start>=stop || stops.some(([a,b])=>a<stop&&start<b))
        throw Error('Invalid or disputed ownership interval '+cell);
      const key=start+'/'+stop;
      if (!lookup.has(key)) {
        lookup.set(key,windows.length);
        windows.push([start,stop==='end'?'9999-12-31':shiftDay(stop,-1)]);
      }
      return [lookup.get(key),[ids,parents]];
    });
  }
  return {windows,parts};
}

// Bind the common arrangement once. The result is the replacement block
// only, not an instruction to delete peers omitted from a local window.
export function bindDatedPartition({parts,arcs,origins,windows},{reserve,base,dependencies}) {
  const rows=Object.entries(parts), labels=new Map([[0,0]]), lineage=[];
  if (!base || !rows.length || !arcs.length || origins.length!==arcs.length ||
      windows.some(([a,b])=>a>b)) throw Error('Invalid dated partition');
  const active=new Map(), balances=new Map(), uses=new Map(), inherited=new Map();
  for (const [key,profile] of rows) {
    const cell=Number(key), history=[], parents=new Map();
    if (!Number.isSafeInteger(cell)||cell<=0||!profile.length||active.has(cell)) throw Error('Invalid dated cell');
    for (const [t,[ids,source]] of profile) {
      const [from,to]=windows[t],prev=history.at(-1);
      if (!ids.length || prev&&prev.to>=from) throw Error('Overlapping dated owners');
      if (!source.every(n=>Number.isSafeInteger(n)&&n>0)) throw Error('Invalid dated predecessor');
      if (prev && shiftDay(prev.to,1)===from && isDeepStrictEqual(prev.ids,ids)) prev.to=to;
      else history.push({from,to,ids});
      for (const n of source) if (!parents.has(n)) parents.set(n,from);
    }
    inherited.set(cell,parents);
    active.set(cell,history);
    balances.set(cell,new Map());
    uses.set(cell,[]);
  }
  for (const [i,[l,r,path]] of arcs.entries()) {
    if (l===r||path.length<2) throw Error('Invalid dated edge');
    for (const [cell,sign] of [[l,1],[r,-1]]) if (cell) {
      const row=balances.get(cell);
      for (const [p,n] of [[path[0],sign],[path.at(-1),-sign]]) {
        const k=canonicalSourcePair(p).join(',');
        row.set(k,(row.get(k)??0)+n);
      }
      uses.get(cell).push(i);
    }
  }
  for (const [cell,row] of balances) {
    if (!row.size || [...row.values()].some(Boolean)) throw Error('Open dated face '+cell);
    const refs=[...inherited.get(cell).keys()].map(face=>({face}));
    for (const i of uses.get(cell)) for (const [edge] of origins[i]) refs.push({edge});
    for (const {from,to,ids} of active.get(cell)) for (const id of ids)
      if (dependsOnEdit(dependencies,id,from,to,refs)) throw Error('Pending source dependency '+cell+' '+id);
  }
  const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const request='dated:'+sha([base,windows,parts,arcs,origins]);
  const allocation=reserve({face:{min:1,count:rows.length},edge:{min:1,count:arcs.length}},request);
  const owners=new Map(),sides=new Map(),edges=new Map(),paths=new Map();
  for (const [kind,count] of [['face',rows.length],['edge',arcs.length]]) {
    const range=allocation[kind];
    if (range.count!==count || range.start<=0 || !Number.isSafeInteger(range.start+count-1))
      throw Error('Invalid dated reservation');
  }
  for (const [cell,history] of active) {
    const child=allocation.face.start+owners.size;
    labels.set(cell,child);
    owners.set(child,history);
    sides.set(child,[]);
    for (const [parent,day] of inherited.get(cell)) lineage.push({kind:'face',parent,child,day});
  }
  for (const [i,[l,r,path]] of arcs.entries()) {
    const child=allocation.edge.start+i,left=labels.get(l),right=labels.get(r);
    const day=[left,right].filter(Boolean).map(f=>owners.get(f)[0].from).sort()[0];
    for (const parent of new Set(origins[i].map(([n])=>n))) lineage.push({kind:'edge',parent,child,day});
    for (const face of [left,right]) if (face) sides.get(face).push(child);
    edges.set(child,{left,right,data:sha(path)});
    paths.set(child,path.map(makePoint));
  }
  return {arcs:edges,owners,sides,periods:[],alternates:new Map(),arcPath:n=>paths.get(n),
    arcBytes:n=>edges.get(n).data,allocation,request,lineage,labels};
}

// Select dated pieces from the approved and disputed subdivisions. The
// latter keep separate histories even when two original claims coincide.
export function selectDatedPieces(layers) {
  const owners=new Map(), arcs=new Map(), sides=new Map(), sources=new Map();
  for (const {data,labels,keep} of layers) {
    const included=new Set();
    for (const [key,periods] of Object.entries(keep)) {
      const face=labels.get(Number(key)), original=data.owners.get(face);
      if (!original || owners.has(face) || !periods.length) throw Error('Invalid replacement face '+face);
      let last;
      const history=[];
      for (const [from,to,ids] of periods) {
        if (from>to || from<=last || !original.some(v=>v.from<=from&&to<=v.to&&isDeepStrictEqual(v.ids,ids)))
          throw Error('Unproved replacement history '+face+' '+from);
        const prior=history.at(-1);
        if (prior && shiftDay(last,1)===from && isDeepStrictEqual(prior.ids,ids)) prior.to=to;
        else history.push({from,to,ids});
        last=to;
      }
      included.add(face);
      owners.set(face,history);
      sides.set(face,[]);
    }
    for (const [n,arc] of data.arcs) {
      const left=included.has(arc.left)?arc.left:0,right=included.has(arc.right)?arc.right:0;
      if (!left&&!right) continue;
      if (arcs.has(n)||data.alternates.has(n)) throw Error('Invalid replacement arc '+n);
      arcs.set(n,{...arc,left,right});
      sources.set(n,data);
      for (const f of [left,right]) if (f) sides.get(f).push(n);
    }
  }
  for (const [face,edges] of sides) if (!edges.length) throw Error('Missing replacement boundary '+face);
  return {owners,arcs,sides,alternates:new Map(),periods:[],
    arcPath:n=>sources.get(n).arcPath(n),arcBytes:n=>arcs.get(n).data};
}

// Build an isolated reader for the signed replacement and its actual
// source neighbors. Never invalidate a review on the live input reader.
export function readDatedPartition(data,block,windows,cuts) {
  const arcs=new Map([...data.arcs,...block.arcs]), sides=new Map([...data.sides,...block.sides]);
  const owners=new Map([...data.owners,...block.owners]), touched=new Set(block.arcs.keys());
  for (const key of block.owners.keys()) if (data.owners.has(key)) throw Error('Occupied face '+key);
  for (const key of touched) if (data.arcs.has(key)) throw Error('Occupied edge '+key);
  for (const {start,end,faces,edges} of windows) {
    for (const [n,hash] of edges) {
      if (data.arcBytes(n,start)!==hash || data.arcBytes(n,end)!==hash ||
          data.alternates.get(n)?.some(r=>r.from<=end && r.to>=start && r.data!==hash))
        throw Error('Stale partition source '+n+' '+start);
      touched.add(n);
    }
    for (const face of faces) {
      const history=owners.get(face);
      if (!history?.some(r=>r.from<=start&&r.to>=start)) throw Error('Missing source face '+face);
      owners.set(face,history.flatMap(r=>splitPeriod(r,start,end,null)));
    }
  }
  const updated=new Map(), inputs=new Map(), alternates=new Map(data.alternates);
  for (const n of touched) {
    const input=block.arcs.has(n)?block:data;
    inputs.set(input.arcBytes(n),input.arcPath(n));
    for (const variant of input.alternates.get(n)??[])
      inputs.set(variant.data,input.arcPath(n,variant.from));
  }
  for (const [key,raw] of cuts) {
    if (!inputs.has(key)) throw Error('Unrelated cut '+key);
    const path=raw.map(makePoint), original=inputs.get(key);
    let pos=0;
    for (const [i,p] of path.entries()) {
      if (pos<original.length && canonicalSourcePair(p.raw).join(',')===
        canonicalSourcePair(original[pos].raw).join(',')) pos++;
      else if (!pos || pos===original.length ||
        exactSourceStep(original[pos-1].raw,original[pos].raw,path[i-1].raw,p.raw)!=='ordered')
        throw Error('Moved source vertex '+key);
    }
    if (pos!==original.length) throw Error('Truncated partition boundary '+key);
    updated.set(key,{path,data:createHash('sha256').update(JSON.stringify(raw)).digest('hex')});
  }
  const variants=new Map();
  for (const n of touched) {
    const arc=arcs.get(n), cut=updated.get(arc.data);
    if (cut) arcs.set(n,{...arc,data:cut.data});
    if (alternates.has(n)) alternates.set(n,alternates.get(n).map(v=>{
      const replacement=updated.get(v.data);
      const key=replacement?.data??v.data;
      variants.set(key,replacement?.path??inputs.get(v.data));
      return {...v,data:key};
    }));
  }
  const arcBytes=(n,day)=>alternates.get(n)?.find(v=>v.from<=day&&day<=v.to)?.data??arcs.get(n).data;
  function arcPath(n,day) {
    if (typeof n==='string') return variants.get(n);
    const input=block.arcs.has(n)?block:data;
    if (!touched.has(n)) return input.arcPath(n,day);
    return updated.get(input.arcBytes(n,day))?.path??input.arcPath(n,day);
  }
  const scoped=new Map([...arcs].filter(([n])=>touched.has(n)));
  for (const key of variants.keys()) scoped.set(key,null);
  const links=new Map(sharedArcRuns({arcs:scoped,arcPath}).links);
  const combined={owners,sides,arcs,arcBytes,arcPath,periods:[],alternates};
  return {combined,links,reader:createFaceOutlines(combined,links)};
}

// A pre-existing closed arc can acquire interior junctions without
// changing its permanent identity. Store each shared portion as a signed
// run. A face split, merger or open source endpoint needs new incidence.
export function jointLoopChanges(data, graph) {
  if (graph.conflict || graph.peers.length || graph.directions.some(([,signs])=>signs.length))
    throw Error('Unresolved joint review');
  const {start,end} = graph, expected = new Map(graph.edges);
  const faces = new Set(graph.faces), labels = new Map();
  const paths = graph.arcs.map(([l,r,raw])=>{
    const path = raw.map(makePoint);
    if (path.length<2 || l===r) throw Error('Invalid joint arc');
    return {l,r,path};
  });
  const changes = [];
  for (const [cell,chain,parents] of graph.parts) {
    if (!cell || labels.has(cell) || parents.length!==1 || !faces.delete(parents[0]))
      throw Error('Joint partition requires face allocation');
    const face = parents[0], sides = data.sides.get(face);
    const rows = data.owners.get(face).filter(row=>row.from<=end && row.to>=start);
    if (rows.length!==1 || rows[0].from>start || rows[0].to<end || !isDeepStrictEqual(chain,rows[0].ids))
      throw Error('Changed owner interval '+face);
    if (sides.length!==1) throw Error('Joint partition requires edge allocation');
    const edge = sides[0], {left,right} = data.arcs.get(edge);
    if ((left===face ? right : left)!==0 || data.arcBytes(edge,start)!==expected.get(edge) ||
        data.arcBytes(edge,end)!==expected.get(edge) ||
        data.alternates.get(edge)?.some(r=>r.from<=end && r.to>=start && r.data!==expected.get(edge)))
      throw Error('Changed source incidence '+edge);
    labels.set(cell,face);
    const outgoing = new Map();
    for (const {l,r,path} of paths) {
      if (cell!==l && cell!==r) continue;
      const run = (l===cell)===(left===face) ? path : path.slice().reverse();
      const a = junctionKey(run[0]);
      if (outgoing.has(a)) throw Error('Ambiguous joint loop');
      outgoing.set(a,run);
    }
    const first = outgoing.keys().next().value, runs = [];
    let cursor = first;
    while (outgoing.has(cursor)) {
      const run = outgoing.get(cursor);
      outgoing.delete(cursor);
      runs.push(run);
      cursor = junctionKey(run.at(-1));
    }
    if (!runs.length || cursor!==first || outgoing.size) throw Error('Incomplete joint loop');
    const points = runs.flatMap((run,i)=>run.slice(i?1:0).map(p=>p.raw));
    changes.push({face,edge,peer:0,previous:expected.get(edge),points,runs});
  }
  if (faces.size || paths.some(({l,r})=>l && !labels.has(l) || r && !labels.has(r)))
    throw Error('Incomplete input face coverage');
  return changes;
}
