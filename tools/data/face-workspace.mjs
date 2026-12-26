import {createHash} from 'node:crypto';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {lastDay,facePeriods,faceReference} from '../../scripts/lib/globe-face-periods.mjs';
import {encodeFaceTopology} from './face-topology.mjs';
import {exactSourceSubdivision} from './face-source-interpolation.mjs';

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

// A previously approved comparison survives removal of the same detached
// polygon on both sides. Require the exact preimages, including nested joins.
function transferredReviews(data,transfers){
  const approvals=data.displayCoalescences;
  if(!transfers.length||!approvals?.length)return approvals;
  const reviewed=structuredClone(approvals);
  const {outline}=createFaceOutlines(data,new Map(data.shared.links));
  const periods=facePeriods(data);
  for(const row of reviewed){
    const removed=transfers.filter(t=>t.from===row.owner&&t.start<=row.right.to&&t.end>=row.left.from);
    if(!removed.length)continue;
    const changes=new Map();
    for(const p of periods.get(row.owner)){
      if(p.to<row.left.from||p.from>row.right.to)continue;
      const cut=removed.filter(t=>t.start<=p.from&&t.end>=p.to&&p.faces.includes(t.face));
      if(cut.length!==1)throw Error('Review partial transfer '+row.owner);
      const faces=p.faces.filter(f=>f!==cut[0].face),day=p.from;
      const before=outline({faces:p.faces,day}).geometry,after=outline({faces,day}).geometry;
      const island=outline({faces:[cut[0].face],day}).geometry;
      const polygons=g=>(g.type==='Polygon'?[g.coordinates]:g.coordinates).map(hash).sort();
      if(hash(polygons(before))!==hash([...polygons(after),...polygons(island)].sort()))
        throw Error('Transfer changed the retained outline '+row.owner);
      changes.set(p.ref.id,{prior:hash(before),island:hash(polygons(island)),ref:faceReference(data,faces,day),contentSha256:hash(after)});
    }
    if(new Set([...changes.values()].map(c=>c.island)).size!==1)throw Error('Nonuniform island transfer');
    for(const side of [row.left,row.right]){
      const change=changes.get(side.ref.id);
      if(!change||change.prior!==side.contentSha256)throw Error('Stale transfer comparison '+row.owner);
      side.ref=change.ref;
      side.contentSha256=change.contentSha256;
    }
  }
  return reviewed;
}

export function faceWorkspace(data){
  const transfers=[];
  data={...data,arcs:new Map(data.arcs),sides:new Map(data.sides)};
  const {references,runs}=data.topology;
  const paths=new Map(),owners=new Map(data.owners),history=new Map();
  const decisions=structuredClone(data.decisions);
  for(const [id,arc] of data.arcs){
    const refs=references.get(arc.data);
    let rows=[{from:'0001-01-01',to:lastDay,refs}];
    for(const v of data.alternates.get(id)??[])
      rows=split(rows,v.from,v.to,r=>({...r,refs:references.get(v.data)}));
    history.set(id,rows);
  }
  const path=id=>runs[Math.abs(id)-1];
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
  function active(date){
    const result=new Map();
    for(const [face,rows] of owners){
      const row=at(rows,date);
      if(row?.ids.length)result.set(face,row.ids);
    }
    return result;
  }
  function segments(date,owner){
    const selected=active(date),result=new Map();
    for(const [id,{left,right}] of data.arcs){
      const a=selected.get(left)?.includes(owner)??false,b=selected.get(right)?.includes(owner)??false;
      if(a===b)continue;
      for(const ref of version(id,date).refs)result.set(Math.abs(ref),path(ref));
    }
    return result;
  }
  function transfer(q,apply){
    const {face,start,end,owner}=q,prior=owners.get(face);
    const chain=at(prior,start)?.ids;
    if(!chain||chain.at(-1)!==q.from||owner===q.from||!valid(start)||!valid(end)||start>end)
      throw Error('Stale ownership');
    // Only intervals containing an affected owner can change this transfer.
    const affected=new Set([...chain,owner]),breaks=new Set([start]),relevant=[];
    for(const [id,rows] of owners){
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
      transfers.push(q);
      owners.set(face,split(prior,start,end,r=>({...r,ids})));
      for(const batch of decisions?.batches??[])batch.decisions=batch.decisions.flatMap(d=>d.face!==face?[d]:
        split([d],start,end,r=>({...r,ids,claims:[...new Set([...r.claims,...ids])],
          reason:'editor-transfer',source:{previous:r.source,reason:r.reason,ids:r.ids}})));
    }
    return {face,start,end,ids,previous:chain};
  }
  // Recreate a dated boundary even when overlay intersections split the
  // original path across runs. Keep every untouched run in its source form.
  function restore({restore:{current,original,intervals}},apply){
    const key=p=>JSON.stringify(p.xy);
    const plans=[],ranges=[];
    if(current.length<2||original.length<2||[0,-1].some(i=>
       JSON.stringify(current.at(i))!==JSON.stringify(original.at(i))))throw Error('Invalid restoration anchors');
    for(const {id,start,end} of intervals){
      if(!valid(start)||!valid(end)||start>end)throw Error('Invalid restoration dates');
      const selected=active(start),members=new Set();
      const boundary=[];
      for(const [face,ids] of selected)if(ids.includes(id)){
        for(const n of data.sides.get(face)){
          const {left,right}=data.arcs.get(n),other=left===face?right:left;
          if(selected.get(other)?.includes(id))continue;
          const points=arcPath(n,start);
          if(points.some(p=>key(p)===JSON.stringify(current[0])))members.add(face);
        }
      }
      if(!members.size)throw Error('Missing restoration anchor');
      for(const face of members)for(const n of data.sides.get(face)){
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
            const part={ref,pts,cut:new Set()};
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
      for(const {ref,pts,cut} of boundary){
        if(!cut.size){parts.push(ref);continue;}
        for(let i=0;i<pts.length-1;){
          if(cut.has(i)){i++;continue;}
          const begin=i++;
          while(i<pts.length-1&&!cut.has(i))i++;
          parts.push(pts.slice(begin,i+1));
        }
      }
      plans.push({members,parts,forward,id,start,end});
      ranges.push({start,end,owners:[id]});
    }
    const dates=new Set(intervals.flatMap(({start,end})=>[start,day(end,1)]));
    for(const date of dates){
      const rows=plans.filter(p=>p.start<=date&&date<=p.end);
      if(rows.length&&(rows.length!==2||rows[0].forward===rows[1].forward||rows[0].id===rows[1].id))
        throw Error('Restoration requires both sides');
    }
    if(apply){
      const next=map=>Array.from(map.keys()).reduce((m,k)=>Math.max(m,k),0)+1;
      let face=next(owners),arc=next(data.arcs);
      const shared=runs.push(original.map(raw=>({xy:raw,raw})));
      for(const {members,parts,forward,id,start,end} of plans){
        for(const old of members){
          const rows=split(owners.get(old),start,end,r=>({...r,ids:[]})).filter(r=>r.ids.length);
          if(rows.length)owners.set(old,rows);
          else owners.delete(old);
        }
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
    return {ranges,before:current,line:original};
  }
  function reshape(q,apply){
    if(q.generatedSourceCut===true&&q.sourceSubdivision!==true)throw Error('Generated boundary cut requires exact source subdivision');
    const {run,start,end,inside,date,periodRange}=q,points=path(run);
    if(!Number.isSafeInteger(run)||run<=0||!points||!Number.isInteger(start)||!Number.isInteger(end)||
       start<0||end>=points.length||start>=end||!segments(date,q.id).has(run))throw Error('Inactive boundary');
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
    for(const [id,rows] of history){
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
  function view(){
    const alternates=new Map(),links=[];
    for(const [id,rows] of history){
      if(rows.length>1)alternates.set(id,rows.slice(1));
      let offset=0;
      const parts=rows[0].refs.map(ref=>{
        const start=offset;
        offset+=path(ref).length-1;
        return [id,start,offset];
      });
      if(parts.length>1)links.push([id,parts]);
    }
    return {...data,owners,arcPath,alternates,decisions,
      runPaths:(id,date)=>version(id,date).refs.map(ref=>ref<0?[...path(ref)].reverse():path(ref)),shared:{revision:data.arcRevision,links},
      arcBytes:(id,d)=>version(id,d).refs.join(',')};
  }
  function replaceTerritories(rows,apply,seams=[]){
    const ranges=[],removed=new Map(),plans=[],ends=new Map();
    const patches=[];
    for(const {id,start,end,geometry,sourceFace,before,after,slivers=[]} of rows){
      if(!id||!valid(start)||!valid(end)||start>end||ends.get(id)>=start)
        throw Error('Unordered or overlapping territorial intervals '+id);
      ends.set(id,end);
      if(sourceFace!==undefined){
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
          const replacement=after.slice(lo,hi+1).map(raw=>({raw,xy:raw}));
          if(first.a>last.b)replacement.reverse();
          if(first.a===0||first.a===before.length-1)replacement[0]=points[first.j-1];
          if(last.b===0||last.b===before.length-1)replacement[replacement.length-1]=points[last.j];
          patches.push({arc,start,end,points:[...points.slice(0,first.j-1),...replacement,...points.slice(last.j+1)]});
        }
        if(covered.size!==before.length-1||pending.size)throw Error('Incomplete source patch '+id);
        ranges.push({start,end,owners:[id],face:sourceFace});
        continue;
      }
      const polygons=geometry.type==='Polygon'?[geometry.coordinates]:
        geometry.type==='MultiPolygon'?geometry.coordinates:null;
      if(!polygons?.length)throw Error('Missing territory '+id);
      for(const rings of polygons){
        if(!rings.length)throw Error('Empty polygon');
        for(const ring of rings){
          if(ring.length<4||JSON.stringify(ring[0])!==JSON.stringify(ring.at(-1)))throw Error('Open polygon');
          for(const [i,p] of ring.entries()){
            if(p.length!==2||!p.every(Number.isFinite)||Math.abs(p[0])>180||Math.abs(p[1])>90||
              i&&((ring[i-1][0]===p[0]&&ring[i-1][1]===p[1])||Math.abs(ring[i-1][0]-p[0])>180))
              throw Error('Invalid territorial vertex '+id);
          }
        }
        plans.push({id,start,end,rings});
      }
      for(const [face,original] of owners){
        const current=removed.get(face)??original;
        if(!current.some(r=>r.from<=end&&start<=r.to&&r.ids.includes(id)))continue;
        if(current.some(r=>r.from<=end&&start<=r.to&&r.ids.includes(id)&&r.ids.length!==1)||
          decisions?.batches.some(b=>b.decisions.some(d=>d.face===face&&d.from<=end&&start<=d.to)))
          throw Error('Resolve shared ownership first '+id+' '+face);
        removed.set(face,split(current,start,end,r=>({...r,ids:[]})).filter(r=>r.ids.length));
      }
      ranges.push({start,end,owners:[id]});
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
    if(!plans.length&&!patches.length&&!seams.length)throw Error('Empty territory batch');
    const next=m=>Array.from(m.keys()).reduce((a,b)=>Math.max(a,b),0)+1;
    const firstFace=Math.max(next(owners),next(data.sides));
    if(apply){
      let face=firstFace,arc=next(data.arcs);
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
      for(const {id,start,end,rings} of plans){
        owners.set(face,[{from:start,to:end,ids:[id]}]);
        data.sides.set(face,[]);
        for(const ring of rings){
          const refs=[];
          let from=0;
          for(let i=1;i<ring.length;i++){
            if(!junctions.has(ring[i].join(',')))continue;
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
    return {ranges};
  }
  function repairOutlines({outlineRepairs,bindings},apply){
    const ranges=[],keys=new Set();
    for(const {id,start,end,source} of bindings){
      if(!id||!valid(start)||!valid(end)||start>end||!/^[a-f0-9]{64}$/.test(source)||
        !outlineRepairs[source]||data.outlineRepairs?.[source])throw Error('Invalid outline repair binding');
      keys.add(source);
      ranges.push({start,end,owners:[id]});
    }
    if(!keys.size||keys.size!==Object.keys(outlineRepairs).length)throw Error('Unbound outline repair');
    if(apply)data.outlineRepairs={...data.outlineRepairs,...outlineRepairs};
    return {ranges};
  }
  function geometry(date,id){
    const faces=[...active(date)].filter(([,ids])=>ids.includes(id)).map(([f])=>f).sort((a,b)=>a-b);
    if(!faces.length)throw Error('Inactive territory');
    return createFaceOutlines({...data,arcPath,arcBytes:(n,d)=>version(n,d).refs.join(',')}).outline({faces,day:date}).geometry;
  }
  return {active,segments,geometry,arcPath,path,owners,history,
    faceGeometry:(day,faces)=>createFaceOutlines({...data,arcPath,arcBytes:(n,d)=>version(n,d).refs.join(',')}).outline({faces,day}).geometry,
    edit:(q,apply=false)=>q.outlineRepairs?repairOutlines(q,apply):q.territories?replaceTerritories(q.territories,apply,q.seams):q.restore?restore(q,apply):q.face?transfer(q,apply):reshape(q,apply),
    encode:receipt=>encodeFaceTopology({...view(),displayCoalescences:transferredReviews(data,transfers)},receipt)};
}
