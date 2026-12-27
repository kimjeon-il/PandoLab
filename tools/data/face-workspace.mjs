import {createHash} from 'node:crypto';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {lastDay,facePeriods} from '../../scripts/lib/globe-face-periods.mjs';
import {encodeFaceTopology} from './face-topology.mjs';
import {exactSourceCut,exactSourceSubdivision} from './face-source-interpolation.mjs';
import {topologyCells} from '../../scripts/lib/globe-analytic-topology.mjs';
import {makePoint,readGlobeOutlines,worldFaceRoot} from '../../scripts/lib/globe-analytic-outlines.mjs';

const day=(date,delta)=>new Date(Date.parse(date)+delta*86400000).toISOString().slice(0,10);
const valid=d=>/^\d{4}-\d\d-\d\d$/.test(d)&&day(d,0)===d;
const at=(list,d)=>list?.find(r=>r.from<=d&&d<=r.to);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function split(rows,from,to,change){
  if(!valid(from)||!valid(to)||from>to)throw Error('Invalid edit dates');
  return rows.flatMap(row=>{
    if(row.to<from||row.from>to)return [row];
    const result=[];
    if(row.from<from)result.push({...row,to:day(from,-1)});
    result.push(change({...row,from:row.from<from?from:row.from,to:row.to>to?to:row.to}));
    if(row.to>to)result.push({...row,from:day(to,1)});
    return result;
  });
}

// Compare the actual encoded result, including every island and both sides of a transfer.
// Preserve reviewed joins for identical directed edge edits or when every
// resulting leaf is byte-identical. Authenticate both original outlines.
export function carryUniformEdits(data,encoded,receipt){
  const affected=receipt?.edits?.flatMap(e=>e.ranges??[])??[];
  const joins=data.displayCoalescences?.filter(r=>affected.some(t=>
    t.owners.includes(r.owner)&&t.start<=r.right.to&&t.end>=r.left.from));
  const transfers=data.outlineRepairs&&receipt?.edits?receipt.edits.flatMap(({request,ranges})=>
    request?.face!=null||request?.territories?.some(t=>t.faceChanges)?ranges:[]):[];
  const retired=receipt?.edits?.filter(e=>e.request?.retire?.length)??[];
  if(!joins?.length&&!transfers.length&&!retired.length)return encoded;
  const path=worldFaceRoot+'manifest.json';
  const manifest=JSON.parse(encoded.files.get(path));
  const after=readGlobeOutlines(p=>encoded.files.get(p));
  const subjects=new Set([...(joins??[]).map(r=>r.owner),...transfers.flatMap(t=>t.owners)]);
  for(const e of retired)for(const {id} of e.request.bindings)subjects.add(id);
  function edition(source){
    const owners=new Map();
    for(const [f,rows] of source.owners){
      const parts=rows.filter(r=>r.ids.some(id=>subjects.has(id)));
      if(parts.length)owners.set(f,parts);
    }
    const periods=facePeriods({...source,owners});
    const {outline}=createFaceOutlines(source,new Map(source.shared.links));
    return {periods,outline};
  }
  const old=edition(data),next=edition(after);
  // A source cleanup may retire dated claims only when every reviewed
  // outline, including its ancestors and all prior repairs, survives exactly.
  for(const {request,stamp,approval} of retired){
    if(!stamp||approval?.stamp!==stamp||approval.confirmed!==true||!approval.sources?.length)
      throw Error('Unsigned face retirement');
    for(const {id,start,end,expected} of request.bindings)for(const edition of [old,next]){
      const period=edition.periods.get(id)?.find(p=>p.from<=start&&p.to>=end);
      if(!period||hash(edition.outline({faces:period.faces,day:start}).geometry)!==expected)
        throw Error('Changed reviewed outline '+id+' '+start);
    }
  }
  // Repairs address polygons by position in the entire uncorrected outline.
  // A detached island changes that key and shifts indices, even thousands of
  // kilometres away. Rebind only byte-identical inputs in their original order.
  if(transfers.length){
    const raw=source=>createFaceOutlines({...source,outlineRepairs:null},new Map(source.shared.links)).outline;
    const before=raw(data),updated=raw(after);
    for(const owner of subjects){
      const ranges=transfers.filter(t=>t.owners.includes(owner));
      if(!ranges.length)continue;
      for(const p of old.periods.get(owner)??[]){
        const spans=ranges.filter(t=>t.start<=p.to&&t.end>=p.from);
        if(!spans.length)continue;
        for(const q of next.periods.get(owner)??[]){
          const day=p.from>q.from?p.from:q.from,end=p.to<q.to?p.to:q.to;
          if(day>end||!spans.some(t=>t.start<=end&&t.end>=day))continue;
          const a=before({faces:p.faces,day});
          const repair=data.outlineRepairs[a.before];
          if(!repair)continue;
          const b=updated({faces:q.faces,day});
          if(a.before===b.before)continue;
          // A transfer can restore a reviewed shared frontier. Accept the
          // exact approved resulting outline instead of transplanting an
          // obsolete repair. New repairs also require a signed raw binding.
          const explicit=after.outlineRepairs[b.before];
          {
            const signed=receipt.edits.filter(({stamp,approval})=>stamp&&approval?.confirmed===true&&
              approval.stamp===stamp&&approval.sources?.length);
            const covers=t=>t.id===owner&&t.start<=day&&end<=t.end;
            if(!explicit||hash(data.outlineRepairs[b.before]??null)===hash(explicit)||
              signed.some(({request:r})=>r.bindings?.some(t=>covers(t)&&t.source===b.before)&&
              r.outlineRepairs?.[b.before]&&hash(r.outlineRepairs[b.before])===hash(explicit))){
              // Do not populate the final outline cache before rebinding repairs.
              // A transfer and a selected mainland replacement can be reviewed
              // together. Compare the complete result, never selection.replacement.
              const targets=signed.flatMap(({request:r})=>r.territories??[])
                .filter(t=>(t.faceChanges||t.selection)&&covers(t));
              if(targets.length){
                const exact=explicit?createFaceOutlines(after,new Map(after.shared.links)).outline({faces:q.faces,day}):b;
                if(targets.some(t=>hash(t.geometry)===hash(exact.geometry)))continue;
              }
            }
          }
          const ids=b.geometry.coordinates.map(hash),remove=[],lost=new Set(),offsets=[];
          let nextOffset=0;
          for(const i of repair.remove){
            const poly=a.geometry.coordinates[i],id=hash(poly),index=ids.indexOf(id);
            if(index<0)lost.add(id);
            else{
              if(ids.lastIndexOf(id)!==index||index<=remove.at(-1))throw Error('Ambiguous repair input '+owner);
              remove.push(index);
            }
            for(const ring of poly)for(let k=1;k<ring.length;k++)offsets.push(index<0?-1:nextOffset++);
          }
          // Older repairs sometimes include every island, unchanged, in
          // their output. Drop only entire identical polygons. Never allow
          // a retained span to read points belonging to the departing land.
          const corrected=old.outline({faces:p.faces,day}).geometry.coordinates;
          const output=corrected.slice(-repair.append.length);
          const append=repair.append.filter((_,i)=>!lost.delete(hash(output[i]))).map(poly=>
            poly.map(ring=>ring.map(span=>{
              if(span.length===3)return span;
              const [l,r]=span;
              if(!(offsets[l]>=0&&offsets[r]-offsets[l]===r-l))throw Error('Shared repair span '+owner+' '+day);
              return [offsets[l],offsets[r]];
            })));
          if(lost.size||!remove.length)throw Error('Changed repair polygon '+owner+' '+day);
          const patch={...repair,remove,append},prior=after.outlineRepairs[b.before];
          if(prior&&hash(prior)!==hash(patch))throw Error('Conflicting outline repairs '+owner);
          manifest.outlineRepairs[b.before]=after.outlineRepairs[b.before]=patch;
        }
      }
    }
  }

  // A dated replacement may intentionally end a prior display join. Require
  // the exact approved outline on each changed leaf, including nested joins.
  // A run edit or a partial preview alone cannot authorize that split.
  const dated=receipt.edits.flatMap(({request,stamp,approval})=>
    stamp&&approval?.confirmed===true&&approval.stamp===stamp&&approval.sources?.length?
      (request?.territories??[]).filter(t=>t.selection||t.faceChanges):[]);
  const separated=new Set();
  function edits(a,b){
    const counts=new Map();
    for(const [g,sign] of [[a,-1],[b,1]])for(const poly of g.coordinates)for(const ring of poly)
      for(let i=1;i<ring.length;i++){
        const key=JSON.stringify([ring[i-1],ring[i]]);
        counts.set(key,(counts.get(key)??0)+sign);
      }
    return hash([...counts].filter(([,n])=>n).sort());
  }
  for(const approval of joins??[]){
    const {owner,left,right}=approval;
    const row=manifest.displayCoalescences[data.displayCoalescences.indexOf(approval)];
    const replacements=new Map(),changes=new Set(),outlines=new Set();
    const unreviewed=[];
    let split=false;
    for(const p of old.periods.get(owner)){
      if(p.to<left.from||p.from>right.to)continue;
      let from=p.from<left.from?left.from:p.from;
      const end=p.to>right.to?right.to:p.to;
      const a=old.outline({faces:p.faces,day:from}).geometry,prior=hash(a);
      for(;;){
        const q=next.periods.get(owner)?.find(v=>v.from<=from&&v.to>=from);
        if(!q)throw Error('Missing reviewed comparison '+owner+' '+from);
        const to=q.to<end?q.to:end;
        const b=next.outline({faces:q.faces,day:from}).geometry;
        const value={prior,ref:q.ref,contentSha256:hash(b)};
        outlines.add(value.contentSha256);
        if((prior!==value.contentSha256||q.from>p.from||q.to<p.to)&&!dated.some(t=>
            t.id===owner&&t.start<=from&&t.end>=to&&hash(t.geometry)===value.contentSha256))
          unreviewed.push(from+' '+value.contentSha256);
        const previous=replacements.get(p.ref.id);
        if(previous&&previous.prior!==prior)throw Error('Inconsistent reviewed comparison '+owner);
        if(previous&&hash(previous)!==hash(value))split=true;
        replacements.set(p.ref.id,value);
        changes.add(edits(a,b));
        if(to===end)break;
        split=true;
        from=day(to,1);
      }
    }
    // Even byte-identical child intervals can give a parent several new
    // references. An old two-reference join cannot address those leaves.
    const uniform=outlines.size===1;
    const separate=split||(!uniform&&changes.size!==1);
    if(separate&&!uniform&&unreviewed.length)
      throw Error('Nonuniform reviewed boundary '+owner+' '+left.from+' / '+unreviewed.join(', '));
    for(const side of [row.left,row.right]){
      const value=replacements.get(side.ref.id);
      if(!value||value.prior!==side.contentSha256)throw Error('Stale original comparison '+owner);
      side.ref=value.ref;
      side.contentSha256=value.contentSha256;
    }
    if(separate)separated.add(row);
  }
  if(separated.size)manifest.displayCoalescences=manifest.displayCoalescences.filter(row=>!separated.has(row));
  encoded.files.set(path,Buffer.from(JSON.stringify(manifest)));
  return encoded;
}

export function indexedWorkspaceData(index){
  const {manifest}=index,size=manifest.chunks.run.reduce((n,r)=>n+r.count,0);
  const paths=new Map(),points=new Map();
  const runs={
   length:size,
   push(path){paths.set(++this.length,path);return this.length;},
   get(id){
    if(!Number.isSafeInteger(id)||id<1||id>this.length)return;
    if(!paths.has(id))paths.set(id,index.item('run',id).map(i=>{
     if(!points.has(i))points.set(i,makePoint(index.item('vertex',i)));
     return points.get(i);
    }));
    return paths.get(id);
   }
  };
  return {index,cells:topologyCells,topology:{runs},outlineRepairs:manifest.outlineRepairs,
   decisions:manifest.decisions?JSON.parse(index.read(worldFaceRoot+'decisions.json')):null};
 }

// The mutable layer owns only appended runs and changed rows. Lookups read
// certified pages and never mutate another edition's vertex or history data.
function overlay(read,maximum){
  const changes=new Map(),dirty=new Set();
  return {
    changes,maximum,
    take(){
      const rows=Array.from(dirty,id=>[id,changes.get(id)]);
      dirty.clear();
      return rows;
    },
    get(id){return changes.has(id)?changes.get(id):read(id);},
    has(id){return this.get(id)!=null;},
    delete(id){dirty.add(id);changes.set(id,undefined);},
    set(id,value){dirty.add(id);this.maximum=Math.max(this.maximum,id);changes.set(id,value);},
    *keys(){for(let id=1;id<=this.maximum;id++)if(this.has(id))yield id;},
    *[Symbol.iterator](){for(const id of this.keys())yield [id,this.get(id)];}
  };
}
function nextId(table){
  return (table.maximum??Array.from(table.keys()).reduce((m,k)=>Math.max(m,k),0))+1;
}

export function faceWorkspace(data){
  const original=data;
  const index=data.index,get=index?.db.get;
  data=index?{...data,arcs:overlay(id=>get('a',id),index.base.maxArc),
    sides:overlay(id=>get('s',id)?.slice().sort((a,b)=>get('a',a).order-get('a',b).order),index.base.maxFace)}:
    {...data,arcs:new Map(data.arcs),sides:new Map(data.sides)};
  const {references,runs}=data.topology;
  const paths=new Map(),owners=index?overlay(id=>get('o',id),index.base.maxFace):new Map(data.owners);
  const decisions=structuredClone(data.decisions);
  const histories=new Map();
  function loadHistory(id){
    const arc=data.arcs.get(id);
    if(!arc)return;
    if(histories.has(id))return histories.get(id);
    const refs=index?arc.refs:references.get(arc.data);
    let rows=[{from:'0001-01-01',to:lastDay,refs}];
    for(const v of index?arc.variants:data.alternates.get(id)??[])
      rows=split(rows,v.from,v.to,r=>({...r,refs:index?v.refs:references.get(v.data)}));
    histories.set(id,rows);
    return rows;
  }
  const history=index?overlay(loadHistory,index.base.maxArc):histories;
  if(!index)for(const id of data.arcs.keys())loadHistory(id);
  const path=id=>index?runs.get(Math.abs(id)):runs[Math.abs(id)-1];
  function* candidates(ids,face){
    if(face!=null){if(owners.has(face))yield [face,owners.get(face)];return;}
    if(!index||!ids){yield* owners;return;}
    const selected=new Set(owners.changes.keys());
    for(const id of ids){
      const n=index.base.ownerKeys[id];
      if(n!==undefined)for(const f of get('of',n)??[])selected.add(f);
    }
    for(const f of [...selected].sort((a,b)=>a-b))if(owners.has(f))yield [f,owners.get(f)];
  }
  // Intersect the complete dated dependencies, including currently absent
  // islands which can enter this owner's selection on an adjacent day.
  function effective(date,id){
    let from='0001-01-01',to=lastDay;
    function limit(r){
      if(r.to<date){if(r.to>=from)from=day(r.to,1);}
      else if(r.from>date){if(r.from<=to)to=day(r.from,-1);}
      else {if(r.from>from)from=r.from;if(r.to<to)to=r.to;}
    }
    for(const [face,rows]of candidates([id])){
      for(const r of rows)if(r.ids.includes(id))limit(r);
      if(!at(rows,date)?.ids.includes(id))continue;
      for(const arc of data.sides.get(face))limit(version(arc,date));
    }
    return [from,to];
  }
  function members(date){
    if(!index)return [...new Set([...active(date).values()].flat())];
    const result=new Set(),affected=new Set();
    for(const [id,n]of Object.entries(index.base.ownerKeys))
      if(get('life',n)?.some(([a,b])=>a<=date&&date<=b))result.add(id);
    for(const [face,rows]of owners.changes){
      for(const id of at(get('o',face)??[],date)?.ids??[])affected.add(id);
      for(const id of at(rows??[],date)?.ids??[])affected.add(id);
    }
    for(const id of affected){
      if(active(date,id).size)result.add(id);else result.delete(id);
    }
    return [...result];
  }
  function* nearby(box){
    if(!index||!box){yield* history;return;}
    const ids=new Set(history.changes.keys());
    for(const cell of data.cells(box))for(const id of get('tile',cell)??[])ids.add(id);
    for(const id of ids)yield [id,history.get(id)];
  }
  function* consumers(run){
    if(!index){yield* history;return;}
    for(const id of new Set([...(get('ra',run)??[]),...history.changes.keys()]))yield [id,history.get(id)];
  }
  function version(id,date){
    const rows=history.get(id);
    return date?at(rows,date):rows[0];
  }
  function arcPath(id,date){
    const r=version(id,date);
    if(!paths.has(r)){
      const points=[];
      for(const ref of r.refs){
        const p=path(ref);
        for(let i=points.length?1:0;i<p.length;i++)points.push(p[ref>0?i:p.length-1-i]);
      }
      paths.set(r,points);
    }
    return paths.get(r);
  }
  function active(date,owner){
    const result=new Map();
    for(const [face,rows] of candidates(owner?[owner]:null)){
      const row=at(rows,date);
      if(row?.ids.length&&(!owner||row.ids.includes(owner)))result.set(face,row.ids);
    }
    return result;
  }
  function segments(date,owner,onlyRun){
    const selected=active(date,owner),result=new Map();
    const ids=new Set();
    for(const face of selected.keys())for(const id of data.sides.get(face))ids.add(id);
    for(const id of ids){
      const {left,right}=data.arcs.get(id);
      const a=selected.get(left)?.includes(owner)??false,b=selected.get(right)?.includes(owner)??false;
      if(a===b)continue;
      for(const ref of version(id,date).refs)if(!onlyRun||Math.abs(ref)===onlyRun)result.set(Math.abs(ref),path(ref));
    }
    return result;
  }
  // A run slot belongs to this reader only. The signed edge and its end
  // vertices identify a directed path even after repacking the vertex pages.
  function boundaries(date,id){
    const selected=active(date,id),seen=new Set(),rows=[];
    for(const face of selected.keys())for(const n of data.sides.get(face)){
      const {left,right}=data.arcs.get(n);
      if(!!selected.get(left)?.includes(id)===!!selected.get(right)?.includes(id))continue;
      for(const ref of version(n,date).refs){
        const run=Math.abs(ref);
        if(seen.has(run))continue;
        seen.add(run);
        const points=path(run),ends=[points[0].xy,points.at(-1).xy];
        rows.push({boundary:{edge:String(n),ends,direction:Math.sign(ref)},run,points});
      }
    }
    return rows;
  }
  function locate({id,date,boundary,section,inside}){
    if(!boundary||typeof boundary.edge!=='string'||!/^\d+$/.test(boundary.edge))throw Error('Missing permanent edge');
    const same=(a,b)=>a[0]===b[0]&&a[1]===b[1];
    const matches=[];
    for(const {run,points,boundary:b} of boundaries(date,id)){
      if(b.edge!==boundary.edge)continue;
      const reversed=b.direction!==boundary.direction;
      if(!section){
        if(!reversed&&b.ends.every((p,i)=>same(p,boundary.ends[i])))matches.push({run,points});
        continue;
      }
      if(section.length<2)throw Error('Missing selected vertices');
      const selected=reversed?section.slice().reverse():section;
      for(let start=0;start+selected.length<=points.length;start++){
        if(!selected.every((p,i)=>same(p,points[start+i].xy)))continue;
        matches.push({run,points,start,end:start+section.length-1,reversed});
      }
    }
    if(matches.length!==1)throw Error('Boundary selection changed or ambiguous');
    const match=matches[0];
    if(!section)return match;
    const {points,start,end,reversed}=match;
    const resolve=v=>{
      if(Array.isArray(v))return v;
      const hits=[];
      for(let i=start;i<=end;i++){
        if(v.vertex&&same(points[i].xy,v.vertex))hits.push(i);
        if(v.cut&&i<end&&same(points[i].xy,v.cut[+reversed])&&same(points[i+1].xy,v.cut[1-Number(reversed)]))hits.push(i);
      }
      if(hits.length!==1)throw Error('Ambiguous source vertex');
      if(v.vertex)return hits[0];
      let parameter=v.parameter;
      if(reversed&&parameter){
        const [n,d]=parameter.split('/').map(BigInt);
        parameter=String(d-n)+'/'+d;
      }
      return {sourceCut:{...(parameter?{parameter}:{axis:v.axis,value:v.value}),segmentIndex:hits[0],sourceSha256:hash(points.map(p=>p.raw))}};
    };
    return {...match,inside:(reversed?inside.slice().reverse():inside).map(resolve)};
  }
  // Replayed replacements can receive different face numbers on another
  // edition. A whole-territory review depends on their dated owners and
  // signed paths. Keep exact IDs for persisted faces and explicit selections.
  const replacementFaces=new Set();
  function dependencyHash({id,start,end,sourceFace}){
    const spans=[];
    for(const [face,rows] of candidates([id],sourceFace)){
      for(const row of rows){
        if(row.from>end||row.to<start||(sourceFace==null&&!row.ids.includes(id)))continue;
        const lo=row.from<start?start:row.from,hi=row.to>end?end:row.to;
        const edges=data.sides.get(face).map(n=>history.get(n)
          .filter(h=>h.from<=hi&&h.to>=lo)
          .map(h=>[h.from<lo?lo:h.from,h.to>hi?hi:h.to,h.refs.map(ref=>[
            Math.sign(ref),hash(path(ref).map(p=>p.raw))])]));
        spans.push([sourceFace==null&&replacementFaces.has(face)?null:face,lo,hi,row.ids,edges]);
      }
    }
    return hash(spans);
  }
  function transfer(q,apply){
    const {face,start,end,owner}=q,prior=owners.get(face);
    const chain=at(prior,start)?.ids;
    if(!chain||chain.at(-1)!==q.from||owner===q.from||!valid(start)||!valid(end)||start>end)
      throw Error('Stale ownership');
    // Only intervals containing an affected owner can change this transfer.
    const affected=new Set([...chain,owner]),breaks=new Set([start]),relevant=[];
    for(const [id,rows] of candidates(affected)){
      if(id===face)continue;
      const spans=rows.filter(r=>r.from<=end&&r.to>=start&&r.ids.some(x=>affected.has(x)));
      if(!spans.length)continue;
      relevant.push(spans);
      for(const r of spans){
        if(r.from>start)breaks.add(r.from);
        if(r.to<end)breaks.add(day(r.to,1));
      }
    }
    for(const r of prior){
      if(r.from>start&&r.from<=end)breaks.add(r.from);
      if(r.to>=start&&r.to<end)breaks.add(day(r.to,1));
    }
    let ids;
    for(const d of [...breaks].sort()){
      if(JSON.stringify(at(prior,d)?.ids)!==JSON.stringify(chain))throw Error('Ownership changes within interval');
      const targets=new Map(),remaining=new Set();
      for(const rows of relevant){
        const list=at(rows,d)?.ids;
        if(!list)continue;
        for(const id of list)remaining.add(id);
        if(!list.includes(owner))continue;
        const next=list.slice(0,list.indexOf(owner)+1);
        targets.set(JSON.stringify(next),next);
      }
      if(targets.size!==1||ids&&!targets.has(JSON.stringify(ids)))throw Error('Ambiguous or inactive owner');
      ids=targets.values().next().value;
      if(chain.some(id=>!remaining.has(id)&&!ids.includes(id)))throw Error('Transfer would remove the last face of an active territory');
    }
    if(apply){
      owners.set(face,split(prior,start,end,r=>({...r,ids})));
      for(const batch of decisions?.batches??[])batch.decisions=batch.decisions.flatMap(d=>d.face!==face?[d]:
        split([d],start,end,r=>({...r,ids,claims:[...new Set([...r.claims,...ids])],
          reason:'editor-transfer',source:{previous:r.source,reason:r.reason,ids:r.ids}})));
    }
    return {face,start,end,ids,previous:chain};
  }
  // Recreate a dated boundary even when overlay intersections split the
  // original path across runs. Keep every untouched run in its source form.
  function allocate(plans,allocation,edgeCount){
    if(!plans.length)return {};
    const counts={face:{min:Math.max(nextId(owners),nextId(data.sides)),count:plans.length},
      edge:{min:nextId(data.arcs),count:plans.reduce((n,p)=>n+edgeCount(p),0)}};
    for(const kind of ['face','edge']){
      const row=allocation?.[kind];
      if(allocation&&(!row||!Number.isSafeInteger(row.start)||row.start<=0||row.count!==counts[kind].count))
        throw Error('Invalid reserved '+kind+' range');
      if(row)for(let i=0;i<row.count;i++){
        const n=row.start+i;
        if(kind==='face'?owners.has(n)||data.sides.has(n):data.arcs.has(n))throw Error('Occupied '+kind+' '+n);
      }
    }
    const face=allocation?.face.start??counts.face.min,arc=allocation?.edge.start??counts.edge.min;
    const lineage=[];
    let edge=arc;
    if(allocation)for(const [i,p]of plans.entries()){
      const parents=p.parents??p.members;
      // Match inherited directed or reversed segments, including holes.
      // A new interior cut has no predecessor.
      const key=(a,b)=>a<b?a+';'+b:b+';'+a;
      const previous=new Map(),sources=new Map();
      for(const parent of parents)for(const n of data.sides.get(parent)){
        sources.set(n,parent);
        const points=arcPath(n,p.start).map(x=>x.xy.join(','));
        for(let j=1;j<points.length;j++){
          const k=key(points[j-1],points[j]);
          if(!previous.has(k))previous.set(k,new Set());
          previous.get(k).add(n);
        }
      }
      const inherited=new Set();
      for(const ring of p.rings??[...p.parts.map(ref=>(typeof ref==='number'?path(ref):ref).map(x=>x.xy)),p.original]){
        const matches=new Set(),points=ring.map(x=>x.join(','));
        for(let j=1;j<points.length;j++)for(const n of previous.get(key(points[j-1],points[j]))??[])matches.add(n);
        for(const parent of matches){
          inherited.add(sources.get(parent));
          lineage.push({kind:'edge',parent,child:edge,day:p.start});
        }
        edge++;
      }
      for(const parent of parents)if(parents.length===1||plans.length===1||inherited.has(parent))
        lineage.push({kind:'face',parent,child:face+i,day:p.start});
    }
    return {face,arc,metadata:allocation?{lineage}:{counts}};
  }
  function restore({restore:{current,original,intervals,exterior=false}},apply,allocation){
    const key=p=>JSON.stringify(p.xy);
    const plans=[],ranges=[];
    if(current.length<2||original.length<2||[0,-1].some(i=>
       JSON.stringify(current.at(i))!==JSON.stringify(original.at(i))))throw Error('Invalid restoration anchors');
    for(const {id,start,end,faces,anchor} of intervals){
      if(!valid(start)||!valid(end)||start>end)throw Error('Invalid restoration dates');
      const selected=active(start,id),members=new Set();
      const boundary=[];
      if(exterior){
        if(!Array.isArray(faces)||!faces.length||new Set(faces).size!==faces.length)
          throw Error('Missing exterior face selection');
        for(const face of faces){
          if(!selected.get(face)?.includes(id)||decisions?.batches.some(b=>
            b.decisions.some(d=>d.face===face&&d.from<=end&&start<=d.to)))
            throw Error('Invalid exterior face '+face);
          members.add(face);
        }
      }else for(const [face,ids] of selected)if(ids.includes(id)){
        for(const n of data.sides.get(face)){
          const {left,right}=data.arcs.get(n),other=left===face?right:left;
          if(selected.get(other)?.includes(id))continue;
          const points=arcPath(n,start);
          if(points.some(p=>key(p)===JSON.stringify(current[0])))members.add(face);
        }
      }
      if(!members.size)throw Error('Missing restoration anchor');
      if(!exterior)for(const face of members)for(const n of data.sides.get(face)){
        const {left,right}=data.arcs.get(n),other=left===face?right:left;
        if(selected.get(other)?.includes(id))members.add(other);
      }
      const edges=new Map();
      for(const face of members){
        const row=at(owners.get(face),start);
        if(row.ids.length!==1||row.to<end)throw Error('Split restoration at ownership change '+face+' '+row.to);
        for(const n of data.sides.get(face)){
          const {left,right}=data.arcs.get(n);
          if(members.has(left)&&members.has(right))continue;
          const v=version(n,start);
          if(v.to<end)throw Error('Split restoration at path change');
          const refs=left===face?v.refs:v.refs.slice().reverse().map(x=>-x);
          for(const ref of refs){
            const pts=ref>0?path(ref):path(ref).slice().reverse();
            const part={n,face,ref,pts,other:left===face?right:left,cut:new Set()};
            boundary.push(part);
            for(let j=0;j<pts.length-1;j++){
              const k=key(pts[j]);
              if(!edges.has(k))edges.set(k,[]);
              edges.get(k).push({part,j});
            }
          }
        }
      }
      function trace(line){
        const steps=[];
        let pos=0,k=JSON.stringify(line[0]);
        while(pos<line.length-1){
          const [x,y]=line[pos],[u,v]=line[pos+1];
          const hits=(edges.get(k)??[]).filter(({part,j})=>{
            const [a,b]=part.pts[j+1].xy,[m,n]=part.pts[j].xy;
            return Math.abs((a-x)*(v-y)-(b-y)*(u-x))<1e-12&&
              (a-u)*(a-x)+(b-v)*(b-y)<=1e-14&&(a-m)*(u-x)+(b-n)*(v-y)>0;
          });
          if(hits.length!==1||steps.length>=edges.size)return;
          const {part,j}=hits[0];
          steps.push(hits[0]);k=key(part.pts[j+1]);
          if(k===JSON.stringify(line[pos+1]))pos++;
        }
        return steps;
      }
      let steps=trace(current),forward=!!steps;
      if(!steps)steps=trace(current.slice().reverse());
      if(!steps)throw Error('Restoration source no longer matches '+id+' '+start);
      for(const {part,j} of steps)part.cut.add(j);
      const parts=[];
      for(const {ref,pts,cut,other} of boundary){
        if(!cut.size){parts.push(ref);continue;}
        if(exterior&&owners.get(other)?.some(r=>r.ids.length&&r.from<=end&&start<=r.to))
          throw Error('Occupied exterior needs both sides');
        for(let i=0;i<pts.length-1;){
          if(cut.has(i)){i++;continue;}
          const begin=i++;
          while(i<pts.length-1&&!cut.has(i))i++;
          parts.push(pts.slice(begin,i+1));
        }
      }
      const change=[];
      if(exterior){
        // Keep the core's other sides (including shared rational junctions).
        // Only absorb sole-owned fragments wholly inside this boundary cut.
        if(!members.has(anchor))throw Error('Missing exterior anchor');
        const cut=new Set(steps.map(s=>s.part.n));
        for(const part of boundary)if((part.face!==anchor||cut.has(part.n))&&part.cut.size!==part.pts.length-1)
          throw Error('Partial exterior arc');
        const pending=new Map();
        for(const n of data.sides.get(anchor)){
          const {left,right}=data.arcs.get(n);
          if(!cut.has(n)&&!members.has(left===anchor?right:left))continue;
          if(version(n,start).to<end)throw Error('Split at exterior edge change');
          const chain=arcPath(n,start),reverse=left!==anchor;
          const a=chain.at(reverse?-1:0),b=chain.at(reverse?0:-1);
          if(pending.has(key(a)))throw Error('Ambiguous exterior arc');
          pending.set(key(a),{n,a,b,reverse});
        }
        let point=steps[0].part.pts[steps[0].j];
        const line=forward?original:original.slice().reverse();
        const size=pending.size;
        if(!size||size>=line.length)throw Error('Insufficient exterior points');
        let first=0;
        while(pending.size){
          const side=pending.get(key(point));
          if(!side)throw Error('Disconnected exterior');
          pending.delete(key(point));
          const last=Math.round((line.length-1)*(size-pending.size)/size);
          const endPoint=pending.size?{xy:line[last],raw:line[last]}:side.b;
          const points=[change.at(-1)?.endPoint??side.a,...line.slice(first+1,last).map(raw=>({raw,xy:raw})),endPoint];
          change.push({n:side.n,endPoint,points:side.reverse?points.reverse():points});
          point=side.b;first=last;
        }
        if(key(point)!==JSON.stringify(line.at(-1)))throw Error('Exterior endpoint mismatch');
        members.delete(anchor);
      }
      const head=steps[0],tail=steps.at(-1);
      const anchors=[head.part.pts[head.j],tail.part.pts[tail.j+1]];
      if(!forward)anchors.reverse();
      plans.push({members,parts,forward,id,start,end,change,anchors,original});
      ranges.push({start,end,owners:[id]});
    }
    const dates=new Set(intervals.flatMap(({start,end})=>[start,day(end,1)]));
    for(const date of dates){
      const rows=plans.filter(p=>p.start<=date&&date<=p.end);
      if(exterior&&rows.length===1)continue;
      if(rows.length&&(exterior||rows.length!==2||rows[0].forward===rows[1].forward||rows[0].id===rows[1].id))
        throw Error('Restoration requires both sides');
      if(rows.length&&hash(rows[0].anchors.map(p=>p.raw))!==hash(rows[1].anchors.map(p=>p.raw)))
        throw Error('Restoration requires identical source junctions');
    }
    const ids=allocate(exterior?[]:plans,allocation,p=>p.parts.length+1);
    if(apply){
      let {face,arc}=ids;
      const sharedRuns=new Map();
      for(const {members,parts,forward,id,start,end,change,anchors} of plans){
        for(const old of members){
          const rows=split(owners.get(old),start,end,r=>({...r,ids:[]})).filter(r=>r.ids.length);
          if(rows.length)owners.set(old,rows);
          else owners.delete(old);
        }
        if(exterior){
          for(const {n,points} of change){
            const refs=[runs.push(points)];
            history.set(n,split(history.get(n),start,end,r=>({...r,refs})));
          }
          continue;
        }
        // Preserve the exact rational junctions used by untouched adjoining arcs.
        const pair=hash(anchors.map(p=>p.raw));
        if(!sharedRuns.has(pair))sharedRuns.set(pair,runs.push([
          anchors[0],...original.slice(1,-1).map(raw=>({xy:raw,raw})),anchors[1]
        ]));
        const shared=sharedRuns.get(pair);
        owners.set(face,[{from:start,to:end,ids:[id]}]);
        data.sides.set(face,[]);
        for(const ref of [...parts,forward?shared:-shared]){
          const refs=[typeof ref==='number'?ref:runs.push(ref)];
          data.arcs.set(arc,{left:face,right:0});
          data.sides.get(face).push(arc);
          history.set(arc++,[{from:'0001-01-01',to:lastDay,refs}]);
        }
        face++;
      }
    }
    return {ranges,before:current,line:original,...ids.metadata};
  }
  // A separately imported exterior can have the right display vertices but
  // rounded copies of the neighbour's rational junctions. Reuse signed runs
  // from the registered peer, including joins *between* runs, in one edit.
  function relink({id,peer,date,arcs,chains},apply){
    if(!valid(date)||!id||!peer||id===peer||!arcs.length||new Set(arcs).size!==arcs.length||!chains.length)
      throw Error('Invalid boundary relink');
    const source=segments(date,peer),changes=new Map(),ranges=[],used=new Set();
    function walk(refs){
      const line=[];
      for(const ref of refs){
        if(!Number.isSafeInteger(ref)||!ref||!path(ref))throw Error('Missing boundary run');
        const pts=ref<0?[...path(ref)].reverse():path(ref);
        if(line.length&&hash(line.at(-1).raw)!==hash(pts[0].raw))throw Error('Disconnected boundary runs');
        line.push(...pts.slice(line.length?1:0));
      }
      if(line.length<2)throw Error('Empty boundary chain');
      return line;
    }
    const proof=chains.map(({before,after,omit=[]})=>{
      if(after.some(n=>!source.has(Math.abs(n))))throw Error('Inactive boundary reference');
      const a=walk(before),b=walk(after);
      if(omit.some(i=>!Number.isInteger(i)||i<=0||i>=a.length-1)||new Set(omit).size!==omit.length||
         hash(a.filter((_,i)=>!omit.includes(i)).map(p=>p.xy))!==hash(b.map(p=>p.xy))||
         hash([a[0].raw,a.at(-1).raw])!==hash([b[0].raw,b.at(-1).raw]))
        throw Error('Mismatched shared boundary');
      // Only a redundant subdivision may disappear. Check the old point
      // against the exact segment, without a distance or area tolerance.
      const skipped=new Set(omit);
      for(let l=0,r=1;r<a.length;r++){
        if(skipped.has(r))continue;
        const k=a[l].xy[0]===a[r].xy[0]?1:0;
        const direction=Math.sign(a[r].xy[k]-a[l].xy[k]);
        for(let i=l+1;i<r;i++){
          if(!(direction*(a[i].xy[k]-a[i-1].xy[k])>0&&direction*(a[r].xy[k]-a[i].xy[k])>0))
            throw Error('Unordered boundary subdivision');
          const {point}=exactSourceCut(a[l],a[r],{axis:k?'latitude':'longitude',value:a[i].raw[k]});
          if(hash(point.xy)!==hash(a[i].xy))throw Error('Off-line boundary vertex');
        }
        l=r;
      }
      return {before:hash(a.map(p=>p.raw)),after:hash(b.map(p=>p.raw))};
    });
    for(const arc of arcs){
      const edge=data.arcs.get(arc),rows=history.get(arc);
      if(!edge||!!edge.left===!!edge.right||rows.length!==1)throw Error('Expected a fixed exterior arc');
      const face=edge.left||edge.right,spans=owners.get(face);
      if(!spans?.length||spans.some(r=>r.ids.length!==1||r.ids[0]!==id))throw Error('Unexpected boundary owner');
      const old=rows[0].refs,refs=[];
      for(let i=0;i<old.length;){
        const matches=chains.filter(c=>c.before.every((v,j)=>old[i+j]===v));
        if(matches.length>1)throw Error('Ambiguous boundary chain');
        if(!matches.length){refs.push(old[i++]);continue;}
        const c=matches[0];used.add(c);refs.push(...c.after);i+=c.before.length;
      }
      if(hash(refs)===hash(old))throw Error('Unchanged exterior arc');
      changes.set(arc,[{...rows[0],refs}]);
      for(const {from:start,to:end,ids} of spans)ranges.push({start,end,owners:ids,face});
    }
    if(used.size!==chains.length)throw Error('Unused boundary chain');
    if(apply)for(const [arc,rows] of changes)history.set(arc,rows);
    return {ranges,proof};
  }
  function reshape(q,apply){
    if(q.generatedSourceCut===true&&q.sourceSubdivision!==true)throw Error('Generated boundary cut requires exact source subdivision');
    const {run,start,end,inside,date,periodRange}=q,points=path(run);
    if(!Number.isSafeInteger(run)||run<=0||!points||!Number.isInteger(start)||!Number.isInteger(end)||
       start<0||end>=points.length||start>=end||!segments(date,q.id,run).has(run))throw Error('Inactive boundary');
    const [from,to]=periodRange??['0001-01-01',lastDay];
    if(!valid(date)||!valid(from)||!valid(to)||date<from||date>to)throw Error('Invalid boundary interval');
    const subdivision=q.sourceSubdivision===true?exactSourceSubdivision(points,start,end,inside,hash(points.map(p=>p.raw))):null;
    const line=subdivision?.line??[points[start],...inside.map(v=>{
      if(Number.isInteger(v)&&start<v&&v<end)return points[v];
      if(!Array.isArray(v)||v.length!==2||!v.every(Number.isFinite)||Math.abs(v[0])>180||Math.abs(v[1])>90)
        throw Error('Invalid boundary vertex');
      return {raw:v,xy:v};
    }),points[end]];
    const next=points.slice(0,start).concat(line,points.slice(end+1));
    if(hash(next.map(p=>p.raw))===hash(points.map(p=>p.raw)))throw Error('Unchanged boundary');
    const ranges=[],replacement=runs.length+1;
    for(const [id,rows] of consumers(run)){
      if(!rows.some(r=>r.refs.some(ref=>Math.abs(ref)===run)))continue;
      const {left,right}=data.arcs.get(id);
      const updated=split(rows,from,to,r=>{
        if(!r.refs.some(ref=>Math.abs(ref)===run))return r;
        for(const face of [left,right])for(const h of owners.get(face)??[]){
          if(h.from<=r.to&&h.to>=r.from)ranges.push({start:r.from>h.from?r.from:h.from,end:r.to<h.to?r.to:h.to,owners:h.ids,face});
        }
        return {...r,refs:r.refs.map(ref=>Math.abs(ref)===run?Math.sign(ref)*replacement:ref)};
      });
      if(apply)history.set(id,updated);
    }
    if(!ranges.length)throw Error('No adjacent territory');
    if(apply)runs.push(next);
    return {ranges,run,...(subdivision?{sourceSubdivisionProof:subdivision.proof}:{}),line:line.map(p=>p.xy),before:points.slice(start,end+1).map(p=>p.xy),candidate:next.map(p=>p.xy)};
  }
  function runSpans(id,refs){
    let offset=0;
    return refs.map(ref=>{
      const start=offset;
      offset+=path(ref).length-1;
      return [id,start,offset];
    });
  }
  function view(){
    const alternates=new Map(),links=[];
    for(const [id,rows] of history){
      if(rows.length>1){
        // A split creates a trailing return to the base path. It is not a
        // new geometry edition. Preserve explicitly reviewed dated rows.
        const base=rows[0].refs;
        const changed=rows.slice(1).filter(({refs,from,to})=>
          refs.length!==base.length||refs.some((ref,i)=>ref!==base[i])||
          data.alternates?.get(id)?.some(v=>v.from===from&&v.to===to));
        if(changed.length)alternates.set(id,changed);
      }
      const parts=runSpans(id,rows[0].refs);
      if(parts.length>1)links.push([id,parts]);
    }
    // An outline replacement can retire the last dated use of a face.
    // Its mesh review is bound to the old face, never to its replacement.
    let displayMetadata=data.displayMetadata;
    if(displayMetadata?.displayMeshRepairs){
      const displayMeshRepairs=displayMetadata.displayMeshRepairs.filter(review=>{
        const {face,ownerHistorySha256}=review;
        if(owners.has(face)||!original.owners.has(face))return true;
        if(hash(original.owners.get(face))!==ownerHistorySha256)
          throw Error('Stale reviewed display mesh face '+face);
        for(const {id} of review.arcs){
          const arc=data.arcs.get(id);
          if(!arc||![arc.left,arc.right].includes(face)||
            [arc.left,arc.right].some(peer=>peer&&owners.has(peer)))
            throw Error('Review shared display mesh arc before retiring face '+face+' '+id);
        }
        return false;
      });
      displayMetadata={...displayMetadata,displayMeshRepairs};
    }
    return {...data,owners,arcPath,alternates,decisions,displayMetadata,
      runPaths:(id,date)=>version(id,date).refs.map(ref=>ref<0?[...path(ref)].reverse():path(ref)),shared:{revision:data.arcRevision,links},
      arcBytes:(id,d)=>version(id,d).refs.join(',')};
  }
  function replaceTerritories(rows,apply,seams=[],definitions=[],allocation){
    const ranges=[],removed=new Map(),plans=[],ends=new Map();
    // A parent correction reviews the visible outline but never replaces its signed faces.
    if(definitions.some(d=>d.parentPeriod)){
      const periods=new Map(definitions.map(d=>[d.id,d]));
      if(seams.length||periods.size!==definitions.length||rows.length!==periods.size)
        throw Error('Expected one reviewed outline per parent period');
      for(const row of rows){
        const {id,start,end}=row,definition=periods.get(id);
        if(!definition?.parentPeriod||definition.start!==start||definition.end!==end||
          !valid(start)||!valid(end)||start>end||Object.keys(row).some(k=>!['id','start','end','geometry'].includes(k))||
          !active(end,id).size)
          throw Error('Invalid parent period review '+id);
        const outline=geometry(start,id);
        if(outline.type!==row.geometry.type||hash(outline.coordinates)!==hash(row.geometry.coordinates))
          throw Error('Changed parent period outline '+id);
        periods.delete(id);
        ranges.push({start,end,owners:[id]});
      }
      return {ranges};
    }
    // Keep the partition of an already reviewed neighbour. Only exact
    // existing vertices can split a replacement, never interpolated points.
    const referencesUsed=new Map();
    // An earlier administration can use the same signed runs without creating
    // another outline. Bind the preview to the exact donor and its ownership.
    if(rows.some(r=>r.reuseNext||r.reuseFrom)){
      if(seams.length||new Set(rows.map(r=>r.id)).size!==rows.length)
        throw Error('Expected one earlier interval per territory');
      const federations=definitions.filter(d=>d.members);
      const membership=new Map();
      for(const group of federations){
        if(!group.id||!Array.isArray(group.members)||group.members.length<2||
           !valid(group.start)||!valid(group.end)||group.start>group.end||
           rows.some(t=>t.id===group.id)||active(group.start,group.id).size)
          throw Error('Invalid federation');
        for(const member of group.members){
          const row=rows.find(t=>t.id===member);
          if(!row||membership.has(member)||row.start!==group.start||row.end<group.end||
             (row.joinExisting&&row.end!==group.end))throw Error('Invalid federation member '+member);
          membership.set(member,group);
        }
      }
      for(const row of rows){
        const {id,start,end}=row;
        const group=membership.get(id);
        if(!id||!valid(start)||!valid(end)||start>end)throw Error('Invalid earlier territory');
        const sourceId=row.reuseFrom?.id??id;
        const next=row.reuseFrom?.date??day(end,1);
        const bridge=sourceId===id&&next===day(start,-1)&&definitions.some(d=>
          d.id===id&&d.start===start&&d.end===end&&d.fillGap?.resume===day(end,1));
        if((row.reuseFrom!==undefined?row.reuseNext!==undefined||!row.reuseFrom?.id||!row.reuseFrom.date||
            !valid(next)||(next<=end&&!bridge)||group:row.reuseNext!==true)||
          (row.joinExisting!==undefined&&(!group||row.joinExisting!==true))||
          Object.keys(row).some(k=>!['id','start','end','geometry','reuseNext','reuseFrom','joinExisting','retainComponents'].includes(k)))
          throw Error('Invalid earlier territory');
        const donor=active(next,sourceId);
        if(!donor.size)throw Error('Missing adjacent territory '+sourceId);
        if(row.retainComponents!==undefined&&(row.retainComponents!==true||!row.reuseFrom||
           id===sourceId||!active(start,id).size))throw Error('Invalid retained territory '+id);
        const reviewed=row.retainComponents?row.reuseFrom.geometry:row.geometry;
        if(!row.geometry||!reviewed||hash(reviewed)!==hash(geometry(next,sourceId)))
          throw Error('Changed donor outline '+id);
        for(const [face,prior] of candidates([id,sourceId])){
          if(row.retainComponents&&!donor.has(face))continue;
          if(!donor.has(face)&&!prior.some(r=>r.ids.includes(id)&&r.from<=end&&r.to>=start))continue;
          const occupied=prior.filter(r=>r.from<=end&&start<=r.to);
          if(removed.has(face)||!donor.has(face)||(row.joinExisting?
             occupied.length!==1||occupied[0].from>start||occupied[0].to<end||
             occupied[0].ids.length!==1||occupied[0].ids[0]!==id:occupied.length>0))
            throw Error('Occupied earlier territory '+id+' '+face);
          if(donor.get(face).length!==1||decisions?.batches.some(b=>b.decisions.some(d=>
             d.face===face&&d.from<=(bridge?end:next)&&d.to>=(bridge?next:start))))
            throw Error('Shared or disputed territory '+face);
          const sides=data.sides.get(face);
          if(!sides?.length||sides.some(n=>version(n,start)!==version(n,next)||
            (bridge&&version(n,end)!==version(n,next))))
            throw Error('Changing earlier boundary '+face);
          const source=dependencyHash({id:sourceId,start:next,end:next,sourceFace:face});
          const history=row.joinExisting?prior:[...prior,{from:start,to:end,ids:[id]}].sort((a,b)=>a.from.localeCompare(b.from));
          const updated=group?split(history,start,group.end,r=>({...r,ids:[group.id,id]})):history;
          for(const r of updated)if(r.from>=start&&r.to<=end)
            ranges.push({face,start:r.from,end:r.to,owners:r.ids,source});
          removed.set(face,updated);
        }
      }
      if(apply)for(const [face,history] of removed)owners.set(face,history);
      return {ranges};
    }
    if(rows.some(r=>r.predecessor)){
      const {id,predecessor}=rows[0];
      if(!predecessor||!id||id===predecessor||seams.length||rows.some(({id:target,predecessor:prior,start,end},i)=>
        id!==target||prior!==predecessor||!valid(start)||!valid(end)||start>end||
        i&&day(rows[i-1].end,1)!==start))throw Error('Invalid predecessor interval');
      const start=rows[0].start,end=rows.at(-1).end;
      const replace=ids=>ids.map(owner=>owner===predecessor?id:owner);
      for(const [face,history] of candidates([id,predecessor])){
        for(const r of history){
          if(r.ids.includes(id)&&r.from<=end)throw Error('Overlapping successor lifetime');
          if(!r.ids.includes(predecessor))continue;
          if(r.from<start||r.to>end)throw Error('Partial predecessor reassignment');
          ranges.push({face,start:r.from,end:r.to,owners:replace(r.ids)});
          removed.set(face,history.map(v=>({...v,ids:replace(v.ids)})));
        }
      }
      if(!ranges.length)throw Error('Inactive predecessor');
      if(apply){
        for(const [face,history] of removed)owners.set(face,history);
        for(const batch of decisions?.batches??[])for(const d of batch.decisions){
          if(d.claims.includes(predecessor)&&d.claims.includes(id))throw Error('Conflicting predecessor claims');
          d.claims=replace(d.claims);
          d.ids=replace(d.ids);
        }
      }
      return {ranges};
    }
    const patches=[];
    for(const entry of rows){
      const {id,start,end,geometry:expected,sourceFace,retainComponents,selection}=entry;
      // The review compares the entire expected outline, but a local repair
      // must not retire the owner's other (possibly contested) faces.
      const selected=selection && new Set(selection.faces);
      // A child frontier can move together with its parent only when every
      // selected face has the reviewed chain throughout the entire interval.
      const chain=selection?.ownerChain===undefined?[id]:selection.ownerChain;
      const matches=ids=>ids.length===chain.length&&ids.every((owner,i)=>chain[i]===owner);
      let referenceCuts;
      if(selection){
        if(selection.sharedBoundary){
          const {id:peer,date}=selection.sharedBoundary;
          if(!peer||!valid(date))throw Error('Invalid shared boundary source');
          const key=JSON.stringify([peer,date]);
          if(!referencesUsed.has(key)){
            const lines=segments(date,peer);
            if(!lines.size)throw Error('Inactive shared boundary source');
            const cuts=new Set();
            for(const points of lines.values())for(const p of [points[0],points.at(-1)])
              cuts.add(p.xy.join(','));
            referencesUsed.set(key,cuts);
          }
          referenceCuts=new Set(referencesUsed.get(key));
          for(const points of segments(start,id).values())for(const p of [points[0],points.at(-1)])
            referenceCuts.add(p.xy.join(','));
        }
        if(!Array.isArray(selection.faces)||!selected.size||selected.size!==selection.faces.length||
           sourceFace!==undefined||retainComponents!==undefined)throw Error('Invalid face selection');
        if(!Array.isArray(chain)||chain.at(-1)!==id||new Set(chain).size!==chain.length||
           (chain.length>1&&selection.patches?.length))throw Error('Invalid selected owner chain');
        for(const f of selected){
          const spans=owners.get(f)?.filter(r=>r.from<=end&&start<=r.to);
          if(!spans?.length||spans[0].from>start||spans.at(-1).to<end||
             spans.some((r,i)=>!r.ids.includes(id)||i&&day(spans[i-1].to,1)!==r.from))
            throw Error('Inactive selected face '+f);
          if(spans.some(r=>!matches(r.ids)))throw Error('Resolve shared ownership first '+id+' '+f);
        }
      }
      const target=selection?selection.replacement:expected;
      if(!id||!valid(start)||!valid(end)||start>end||ends.get(id)>=start)
        throw Error('Unordered or overlapping territorial intervals '+id);
      ends.set(id,end);
      // Reuse a dated face without redrawing it or changing the parent outline.
      // The workbench independently checks the complete resulting geometry.
      if(entry.faceChanges){
        const {anchor,add=[],remove=[]}=entry.faceChanges;
        const changes=[...add,...remove];
        const support=owners.get(anchor)?.filter(r=>r.from<=end&&r.to>=start);
        const ids=support?.[0]?.ids;
        if(sourceFace!==undefined||selection||retainComponents!==undefined||!changes.length||
          new Set(changes).size!==changes.length||changes.includes(anchor)||removed.has(anchor)||
          ids?.at(-1)!==id||support[0].from>start||support.at(-1).to<end||
          support.some((r,i)=>hash(r.ids)!==hash(ids)||i&&day(support[i-1].to,1)!==r.from))
          throw Error('Missing continuous ownership anchor '+id);
        for(const face of changes){
          const prior=removed.get(face)??owners.get(face);
          const spans=prior?.filter(r=>r.from<=end&&r.to>=start);
          const adding=add.includes(face);
          // Only a sole claim can disappear. An occupied parent can gain
          // a subdivision, but its own claim must remain intact.
          const before=adding?ids.slice(0,-1):[id];
          const after=adding?ids:[];
          const empty=spans?.length===0;
          if(!prior||!data.sides.get(face)?.length||
            decisions?.batches.some(b=>b.decisions.some(d=>d.face===face&&d.from<=end&&start<=d.to))||
            (empty?!adding:!before.length||spans[0].from>start||spans.at(-1).to<end||
              spans.some((r,i)=>hash(r.ids)!==hash(before)||i&&day(spans[i-1].to,1)!==r.from)))
            throw Error('Unexpected existing face ownership '+face);
          const edges=data.sides.get(face).map(n=>{
            if(version(n,start).to<end)throw Error('Split at the face boundary change '+face);
            return hash(arcPath(n,start).map(p=>p.raw));
          });
          const next=empty?[...prior,{from:start,to:end,ids:after}].sort((a,b)=>a.from.localeCompare(b.from)):
            split(prior,start,end,r=>({...r,ids:after})).filter(r=>r.ids.length);
          removed.set(face,next);
          ranges.push({start,end,owners:adding?ids:[id],face,source:hash([edges,spans])});
        }
        continue;
      }
      for(const patch of sourceFace!==undefined?[entry]:(selection?.patches??[])){
        const {sourceFace,before,after,slivers=[]}=patch;
        if(selected?.has(sourceFace))throw Error('Cannot replace and patch the same face');
        const spans=owners.get(sourceFace)?.filter(r=>r.from<=end&&r.to>=start);
        if(!spans?.length||spans[0].from>start||spans.at(-1).to<end||
          spans.some((r,i)=>!r.ids.includes(id)||i&&day(spans[i-1].to,1)!==r.from))
          throw Error('Inactive source face '+sourceFace);
        if(!before?.length||!after?.length||!after.every(p=>p.length===2&&p.every(Number.isFinite)&&
          Math.abs(p[0])<=180&&Math.abs(p[1])<=90)||hash([before[0],before.at(-1)])!==hash([after[0],after.at(-1)]))
          throw Error('Expected a fixed-endpoint face patch');
        const key=p=>JSON.stringify(p);
        const index=new Map(before.map((p,i)=>[key(p),i]));
        if(index.size!==before.length)throw Error('Ambiguous source patch');
        const covered=new Set();
        const pending=new Set(slivers);
        for(const arc of data.sides.get(sourceFace)){
          const points=arcPath(arc,start),hits=[];
          for(let j=1;j<points.length;j++){
            const a=index.get(key(points[j-1].xy)),b=index.get(key(points[j].xy));
            if(Math.abs(a-b)!==1)continue;
            if(covered.has(Math.min(a,b)))throw Error('Ambiguous source edge');
            covered.add(Math.min(a,b));
            hits.push({j,a,b});
          }
          if(!hits.length)continue;
          const {left,right}=data.arcs.get(arc),other=left===sourceFace?right:left;
          for(const r of owners.get(other)??[]){
            if(r.from>end||r.to<start||!r.ids.length)continue;
            if(slivers.includes(other)&&r.ids.length===1&&r.ids[0]===id){
              const parts=data.sides.get(other).map(n=>arcPath(n,start));
              const [x,y]=parts[0][0].xy;
              let area=0;
              for(const chain of parts)for(let i=1;i<chain.length;i++){
                const [a,b]=chain[i-1].xy,[c,d]=chain[i].xy;
                area+=Math.abs((a-x)*(d-y)-(c-x)*(b-y));
              }
              if(area>2e-12||decisions?.batches.some(b=>b.decisions.some(d=>d.face===other)))
                throw Error('Not an empty seam '+other);
              pending.delete(other);
              removed.set(other,split(removed.get(other)??owners.get(other),start,end,r=>({...r,ids:[]})).filter(r=>r.ids.length));
              continue;
            }
            let cursor=r.from>start?r.from:start;
            const until=r.to<end?r.to:end;
            for(const row of rows.filter(x=>x.sourceFace===undefined&&x.id===r.ids[0])){
              if(row.start<=cursor&&cursor<=row.end){
                if(row.end>=until){cursor=null;break;}
                cursor=day(row.end,1);
              }
            }
            if(cursor)throw Error('Active counterpart requires shared replacement '+other+' '+r.ids+' '+cursor);
          }
          const first=hits[0],last=hits.at(-1);
          if(last.j-first.j+1!==hits.length||history.get(arc).some(r=>r.from<=end&&r.to>=start&&r!==version(arc,start)))
            throw Error('Split the patch at the arc change');
          const pos=i=>Math.round(i*(after.length-1)/(before.length-1));
          const lo=pos(Math.min(first.a,last.b)),hi=pos(Math.max(first.a,last.b));
          if(lo>=hi)throw Error('Collapsed source section');
          let replacement=after.slice(lo,hi+1).map(raw=>({raw,xy:raw}));
          // Preserve exact rational junctions when copying an approved peer chain.
          if(patch.peerArcs!==undefined){
            if(lo!==0||hi!==after.length-1||!Array.isArray(patch.peerArcs)||!patch.peerArcs.length)
              throw Error('Expected one complete peer chain');
            const chain=[];
            for(const ref of patch.peerArcs){
              const n=Math.abs(ref);
              if(!Number.isSafeInteger(ref)||!n||n===arc||history.get(n)?.length!==1)
                throw Error('Expected a fixed peer arc');
              const part=arcPath(n);
              const ordered=ref<0?[...part].reverse():part;
              if(chain.length&&hash(chain.at(-1).raw)!==hash(ordered[0].raw))
                throw Error('Disconnected peer chain');
              chain.push(...ordered.slice(chain.length?1:0));
            }
            if(hash(chain.map(p=>p.xy))!==hash(after)||hash([chain[0].raw,chain.at(-1).raw])!==hash([after[0],after.at(-1)]))
              throw Error('Peer chain differs from approved patch');
            replacement=chain;
          }
          if(first.a>last.b)replacement.reverse();
          if(first.a===0||first.a===before.length-1)replacement[0]=points[first.j-1];
          if(last.b===0||last.b===before.length-1)replacement[replacement.length-1]=points[last.j];
          patches.push({arc,start,end,points:[...points.slice(0,first.j-1),...replacement,...points.slice(last.j+1)]});
        }
        if(covered.size!==before.length-1||pending.size)throw Error('Incomplete source patch '+id);
        ranges.push({start,end,owners:[id],face:sourceFace});
      }
      if(sourceFace!==undefined)continue;
      const polygons=target.type==='Polygon'?[target.coordinates]:
        target.type==='MultiPolygon'?target.coordinates:null;
      if(!polygons?.length)throw Error('Missing territory '+id);
      // A detached addition must leave every pre-existing component, including
      // jointly owned faces, untouched. The preview still compares the full result.
      if(retainComponents!==undefined){
        if(!Number.isSafeInteger(retainComponents)||retainComponents<1||retainComponents>=polygons.length)
          throw Error('Invalid retained component count');
        const existing=geometry(start,id);
        const original=existing.type==='Polygon'?[existing.coordinates]:existing.coordinates;
        if(hash(original)!==hash(polygons.slice(0,retainComponents)))throw Error('Changed retained territory '+id);
        for(const [face,spans] of candidates([id])){
          if(!spans.some(r=>r.from<=end&&start<=r.to&&r.ids.includes(id)))continue;
          if(!spans.some(r=>r.from<=start&&end<=r.to&&r.ids.includes(id))||
             data.sides.get(face).some(n=>version(n,start).to<end))
            throw Error('Split the addition at the territory change '+id);
        }
      }
      const parents=[];
      for(const rings of polygons.slice(retainComponents??0)){
        if(!rings.length)throw Error('Empty polygon');
        for(const ring of rings){
          if(ring.length<4||JSON.stringify(ring[0])!==JSON.stringify(ring.at(-1)))throw Error('Open polygon');
          for(const [i,p] of ring.entries()){
            if(p.length!==2||!p.every(Number.isFinite)||Math.abs(p[0])>180||Math.abs(p[1])>90||
              i&&((ring[i-1][0]===p[0]&&ring[i-1][1]===p[1])||Math.abs(ring[i-1][0]-p[0])>180))
              throw Error('Invalid territorial vertex '+id);
          }
        }
        plans.push({chain,start,end,rings,referenceCuts,parents});
      }
      if(retainComponents!==undefined){
        ranges.push({start,end,owners:[id]});
        continue;
      }
      for(const [face,original] of candidates([id])){
        if(selected&&!selected.has(face))continue;
        const current=removed.get(face)??original;
        if(!current.some(r=>r.from<=end&&start<=r.to&&r.ids.includes(id)))continue;
        if(current.some(r=>r.from<=end&&start<=r.to&&r.ids.includes(id)&&!matches(r.ids))||
          decisions?.batches.some(b=>b.decisions.some(d=>d.face===face&&d.from<=end&&start<=d.to)))
          throw Error('Resolve shared ownership first '+id+' '+face);
        parents.push(face);
        // The edit window may straddle a transfer on just one island.
        removed.set(face,current.flatMap(row=>row.ids.includes(id)
          ?split([row],start,end,()=>null).filter(Boolean):[row]));
      }
      ranges.push({start,end,owners:chain,...(referenceCuts?{partition:hash([...referenceCuts].sort())}:{})});
    }
    // Reuse the adjacent edition's seam without rewriting the enclosing face.
    for(const {id,start,end,face,peer,reference,anchor} of seams){
      const old=removed.get(face)??owners.get(face),other=removed.get(peer)??owners.get(peer);
      const spans=old?.filter(r=>r.from<=end&&r.to>=start);
      // A rounded overlay can leave one zero-width side of an existing
      // border unpaired. Replay its incidence only next to a continuous owner.
      if(anchor!==undefined){
        const sides=data.sides.get(face),target=at(owners.get(face),reference);
        const support=owners.get(anchor)?.filter(r=>r.from<=end&&r.to>=start);
        const contiguous=(list,from,until)=>list?.length&&list[0].from<=from&&list.at(-1).to>=until&&
          list.every((r,i)=>r.ids.length===1&&r.ids[0]===id&&(!i||day(list[i-1].to,1)===r.from));
        if(!id||!valid(start)||!valid(end)||start>end||!valid(reference)||peer!==undefined||anchor===face||
          !sides?.length||!sides.some(n=>[data.arcs.get(n).left,data.arcs.get(n).right].includes(anchor))||
          !contiguous(support,start,end)||!old||removed.has(anchor)||rows.some(r=>r.id===id)||
          decisions?.batches.some(b=>b.decisions.some(d=>d.face===face))||
          (target?target.ids.length!==1||target.ids[0]!==id||spans.length:
            !contiguous(spans,start,end)||spans[0].from!==start||spans.at(-1).to!==end))
          throw Error('Unverified seam incidence');
        const points=sides.flatMap(n=>{
          if(history.get(n).some(r=>r.from<=end&&r.to>=start&&r!==version(n,reference)))
            throw Error('Changing seam');
          return arcPath(n,start).map(p=>p.xy);
        });
        const [x,y]=points[0];
        if(points.length>24||points.some(([a,b])=>Math.hypot(a-x,b-y)>.05||
          points.some(([c,d])=>Math.abs((a-x)*(d-y)-(b-y)*(c-x))>1e-15)))
          throw Error('Nondegenerate seam');
        removed.set(face,target?[...old,{from:start,to:end,ids:[id]}].sort((a,b)=>a.from.localeCompare(b.from)):
          old.filter(r=>!spans.includes(r)));
        ranges.push({start,end,owners:[id],face});
        continue;
      }
      if(!id||!valid(start)||!valid(end)||start>end||!valid(reference)||face===peer||
        !spans?.length||spans[0].from!==start||spans.at(-1).to!==end||
        spans.some((r,i)=>r.ids.length!==1||r.ids[0]!==id||i&&day(spans[i-1].to,1)!==r.from)||
        !other||at(other,reference)?.ids[0]!==id||other.some(r=>r.from<=end&&r.to>=start)||
        rows.some(r=>r.id===id)||decisions?.batches.some(b=>b.decisions.some(d=>[face,peer].includes(d.face))))
        throw Error('Unverified seam history');
      const paths=[face,peer].map(f=>data.sides.get(f).flatMap(n=>{
        if(history.get(n).some(r=>r.from<=end&&r.to>=start&&r!==version(n,reference)))
          throw Error('Changing seam');
        return arcPath(n,start).map(p=>p.xy);
      }));
      for(const [i,points] of paths.entries()){
        const [x,y]=points[0];
        if(points.some(([a,b])=>!paths[1-i].some(([c,d])=>Math.hypot(a-c,b-d)<1e-8)||
          points.some(([c,d])=>Math.abs((a-x)*(d-y)-(b-y)*(c-x))>2e-12)))
          throw Error('Not a matching seam');
      }
      removed.set(face,old.filter(r=>!spans.includes(r)));
      removed.set(peer,[...other,...spans].sort((a,b)=>a.from.localeCompare(b.from)));
      ranges.push({start,end,owners:[id],face});
    }
    if(!plans.length&&!patches.length&&!seams.length&&!removed.size)throw Error('Empty territory batch');
    const ids=allocate(plans,allocation,p=>p.rings.length);
    if(apply){
      let {face,arc}=ids;
      // Cut both uses of a border at the same junctions. The encoder interns
      // equal runs (including their reverse) without rounding the vertices.
      const junctions=new Set(),neighbours=new Map();
      for(const {rings} of plans)for(const ring of rings){
        const keys=ring.map(p=>p.join(','));
        junctions.add(keys[0]);
        for(let i=0;i<keys.length-1;i++){
          const here=keys[i],a=keys[i?i-1:keys.length-2],b=keys[i+1];
          const pair=a<b?a+';'+b:b+';'+a;
          if(neighbours.has(here)&&neighbours.get(here)!==pair)junctions.add(here);
          neighbours.set(here,pair);
        }
      }
      for(const patch of patches){
        const refs=[runs.push(patch.points)];
        history.set(patch.arc,split(history.get(patch.arc),patch.start,patch.end,r=>({...r,refs})));
      }
      for(const [id,rows] of removed)if(rows.length)owners.set(id,rows);else owners.delete(id);
      for(const {chain,start,end,rings,referenceCuts} of plans){
        replacementFaces.add(face);
        owners.set(face,[{from:start,to:end,ids:[...chain]}]);
        data.sides.set(face,[]);
        for(const ring of rings){
          const refs=[];
          let from=0;
          for(let i=1;i<ring.length;i++){
            if(!junctions.has(ring[i].join(','))&&!referenceCuts?.has(ring[i].join(',')))continue;
            refs.push(runs.push(ring.slice(from,i+1).map(raw=>({raw,xy:raw}))));
            from=i;
          }
          data.arcs.set(arc,{left:face,right:0});
          data.sides.get(face).push(arc);
          history.set(arc++,[{from:'0001-01-01',to:lastDay,refs}]);
        }
        face++;
      }
    }
    const repairs={};
    if(apply)for(const {id,start,end,selection} of rows){
      if(!selection?.precisionFaces)continue;
      // A replacement must retain adjudicated precision faces. Only remove
      // their exact detached shells from the display, never from ownership.
      const retained=new Set(selection.precisionFaces);
      if(!retained.size||retained.size!==selection.precisionFaces.length)
        throw Error('Invalid precision selection');
      const current=active(start,id);
      const verified=new Set();
      for(const batch of decisions?.batches??[])for(const d of batch.decisions){
        if(retained.has(d.face)&&d.reason==='shared-precision'&&d.from<=start&&d.to>=end&&
           d.ids.length===1&&d.ids[0]===id)verified.add(d.face);
      }
      if(verified.size!==retained.size||[...retained].some(f=>current.get(f)?.length!==1||
        !owners.get(f).some(r=>r.from<=start&&end<=r.to&&r.ids.length===1&&r.ids[0]===id)||
        data.sides.get(f).some(n=>version(n,start).to<end)))
        throw Error('Unverified retained precision face');
      const raw=createFaceOutlines({...data,outlineRepairs:null,arcPath,
        arcBytes:(n,d)=>version(n,d).refs.join(',')}).outline;
      const shells=raw({faces:[...retained].sort((a,b)=>a-b),day:start}).geometry.coordinates;
      const keys=new Set(shells.map(hash));
      if(!keys.size||keys.size!==shells.length||shells.some(poly=>{
        const [[x,y],...ring]=poly[0];
        return poly.length!==1||ring.some(([a,b])=>ring.some(([u,v])=>
          Math.abs((a-x)*(v-y)-(b-y)*(u-x))>2e-12));
      }))throw Error('Retained face has visible area');
      for(const sharedRuns of [false,true]){
        const full=geometry(start,id,{sharedRuns,unpatched:true});
        const remove=full.coordinates.flatMap((p,i)=>keys.has(hash(p))?[i]:[]);
        const patch={remove,append:[]},key=hash(full),prior=data.outlineRepairs?.[key];
        if(remove.length!==keys.size||new Set(remove.map(i=>hash(full.coordinates[i]))).size!==keys.size||
           remove.length===full.coordinates.length||prior&&hash(prior)!==hash(patch))
          throw Error('Precision shell changed or still attached');
        repairs[key]=patch;
      }
    }
    if(Object.keys(repairs).length)data.outlineRepairs={...data.outlineRepairs,...repairs};
    return {ranges,...ids.metadata,...(Object.keys(repairs).length?{repairs}:{})};
  }
  function repairOutlines({outlineRepairs,bindings,retire=[]},apply){
    const ranges=[],keys=new Set();
    for(const {id,start,end,source,previous,faces,remove} of bindings){
      if(faces){
        const selected=new Set(faces),current=active(start,id);
        if(current.size!==selected.size||![...current.keys()].every(n=>selected.has(String(n))))
          throw Error('Outline membership changed');
        const raw=geometry(start,id,{sharedRuns:true,unpatched:true});
        if(hash(raw)!==source||remove.length!==outlineRepairs[source].remove.length||
          !remove.every(p=>outlineRepairs[source].remove.some(i=>JSON.stringify(raw.coordinates[i])===JSON.stringify(p))))
          throw Error('Original outline changed');
      }
      const prior=data.outlineRepairs?.[source];
      if(!id||!valid(start)||!valid(end)||start>end||!/^[a-f0-9]{64}$/.test(source)||
        !outlineRepairs[source]||previous!==(prior?hash(prior):undefined))throw Error('Invalid outline repair binding');
      keys.add(source);
      ranges.push({start,end,owners:[id]});
    }
    if(!keys.size||keys.size!==Object.keys(outlineRepairs).length)throw Error('Unbound outline repair');
    const removals=new Map();
    for(const {face,rows} of retire){
      const prior=owners.get(face);
      if(!prior||!rows.length||removals.has(face))throw Error('Invalid retired face '+face);
      const remaining=prior.slice();
      for(const row of rows){
        const index=remaining.findIndex(r=>hash(r)===hash(row));
        if(index<0||decisions?.batches.some(b=>b.decisions.some(d=>d.face===face&&d.from<=row.to&&d.to>=row.from)))
          throw Error('Stale or disputed face '+face);
        for(const id of row.ids){
          let cursor=row.from;
          for(const b of bindings.filter(b=>b.id===id&&b.end>=row.from&&b.start<=row.to)){
            if(b.start>cursor||!b.expected)throw Error('Missing retirement coverage '+id);
            if(b.end>=row.to){cursor=null;break;}
            cursor=day(b.end,1);
          }
          if(cursor)throw Error('Incomplete retirement coverage '+id);
        }
        remaining.splice(index,1);
      }
      removals.set(face,remaining);
    }
    if(apply)for(const [face,rows] of removals)if(rows.length)owners.set(face,rows);else owners.delete(face);
    if(apply)data.outlineRepairs={...data.outlineRepairs,...outlineRepairs};
    return {ranges};
  }
  function bindOutlineRepairs(plans){
    if(!Array.isArray(plans)||!plans.length)throw Error('Select the affected faces');
    const bindings=[],outlineRepairs={};
    for(const {id,start,end,faces,remove,append} of plans){
      if(!valid(start)||!valid(end)||end<start||effective(start,id)[1]<end)throw Error('Select a single effective interval');
      const selected=[...active(start,id).keys()].sort((a,b)=>a-b);
      const members=new Set(faces);
      if(!Array.isArray(faces)||faces.length!==selected.length||
        !selected.every(n=>members.has(String(n))))throw Error('Outline membership changed');
      const raw=geometry(start,id,{sharedRuns:true,unpatched:true});
      const source=hash(raw),prior=data.outlineRepairs?.[source];
      const matches=remove.map(polygon=>{
        const choices=raw.coordinates.flatMap((p,i)=>JSON.stringify(p)===JSON.stringify(polygon)?[i]:[]);
        if(choices.length!==1)throw Error('Original polygon changed or ambiguous');
        return choices[0];
      }).sort((a,b)=>a-b);
      if(!matches.length||new Set(matches).size!==matches.length)throw Error('Select each polygon once');
      const patch={remove:matches,append:append.map(poly=>poly.map(ring=>{
        if(ring.length<4||JSON.stringify(ring[0])!==JSON.stringify(ring.at(-1)))throw Error('Closed repair ring required');
        return ring.slice(0,-1).map(pair=>{
          if(pair.length!==2||!pair.every(Number.isFinite)||Math.abs(pair[0])>180||Math.abs(pair[1])>90)throw Error('Invalid repair point');
          return [...pair,null];
        });
      }))};
      if(outlineRepairs[source]&&hash(outlineRepairs[source])!==hash(patch))throw Error('Conflicting outline repairs');
      outlineRepairs[source]=patch;
      bindings.push({id,start,end,faces,remove,source,previous:prior?hash(prior):undefined});
    }
    return {bindings,outlineRepairs};
  }
  function geometry(date,id,{sharedRuns=false,unpatched=false}={}){
    const faces=[...active(date,id).keys()].sort((a,b)=>a-b);
    if(!faces.length)throw Error('Inactive territory');
    // The stored outline walks the individual runs, including repeated
    // junctions inside an arc. Expose that walk for pre-publication review.
    const links=new Map();
    if(sharedRuns)for(const face of faces)for(const n of data.sides.get(face)){
      const {refs}=version(n);
      if(refs.length>1)links.set(n,runSpans(n,refs));
    }
    return createFaceOutlines({...data,outlineRepairs:unpatched?null:data.outlineRepairs,arcPath,arcBytes:(n,d)=>version(n,d).refs.join(',')},links).outline({faces,day:date}).geometry;
  }
  const edit=(q,apply=false,allocation)=>q.relink?relink(q.relink,apply):q.outlineRepairs?repairOutlines(q,apply):q.territories?replaceTerritories(q.territories,apply,q.seams,q.definitions,allocation):q.restore?restore(q,apply,allocation):q.face?transfer(q,apply):reshape({...q,...locate(q)},apply);
  const layers=[owners,data.arcs,data.sides,history];
  function applyDelta({request,allocation}){
    const start=runs.length;
    const result=edit(request,true,allocation);
    // Capture writes only. Source runs and untouched index pages remain shared.
    return {start,paths:Array.from({length:runs.length-start},(_,i)=>path(start+i+1)),
      layers:layers.map(layer=>layer.take()),repairs:request.outlineRepairs??result.repairs,
      decisions:request.face?decisions?.batches:undefined};
  }
  function restoreDelta(delta){
    if(delta.start!==runs.length||delta.layers.length!==layers.length)throw Error('Mismatched workspace delta prefix');
    for(const points of delta.paths)runs.push(points);
    layers.forEach((layer,i)=>{
      for(const [id,value] of delta.layers[i]){
        if(value===undefined)layer.delete(id);else layer.set(id,value);
      }
      layer.take();
    });
    if(delta.repairs)data.outlineRepairs={...data.outlineRepairs,...delta.repairs};
    if(delta.decisions)decisions.batches=delta.decisions;
  }
  return {active,members,nearby,effective,segments,boundaries,locate,geometry,bindOutlineRepairs,arcPath,path,owners,history,dependencyHash,arcs:data.arcs,sides:data.sides,
    faceGeometry:(day,faces)=>createFaceOutlines({...data,arcPath,arcBytes:(n,d)=>version(n,d).refs.join(',')}).outline({faces,day}).geometry,
    edit,applyDelta,restoreDelta,
    encode:receipt=>carryUniformEdits(original,encodeFaceTopology(view(),receipt),receipt)};
}
