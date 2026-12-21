import {createHash} from 'node:crypto';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {lastDay} from '../../scripts/lib/globe-face-periods.mjs';
import {encodeFaceTopology} from './face-topology.mjs';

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

export function faceWorkspace(data){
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
      owners.set(face,split(prior,start,end,r=>({...r,ids})));
      for(const batch of decisions?.batches??[])batch.decisions=batch.decisions.flatMap(d=>d.face!==face?[d]:
        split([d],start,end,r=>({...r,ids,claims:[...new Set([...r.claims,...ids])],
          reason:'editor-transfer',source:{previous:r.source,reason:r.reason,ids:r.ids}})));
    }
    return {face,start,end,ids,previous:chain};
  }
  function reshape(q,apply){
    const {run,start,end,inside,date,periodRange}=q,points=path(run);
    if(!Number.isSafeInteger(run)||run<=0||!points||!Number.isInteger(start)||!Number.isInteger(end)||
       start<0||end>=points.length||start>=end||!segments(date,q.id).has(run))throw Error('Inactive boundary');
    const [from,to]=periodRange??['0001-01-01',lastDay];
    if(!valid(date)||!valid(from)||!valid(to)||date<from||date>to)throw Error('Invalid boundary interval');
    const line=[points[start],...inside.map(v=>{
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
    return {ranges,run,line:line.map(p=>p.xy),before:points.slice(start,end+1).map(p=>p.xy),candidate:next.map(p=>p.xy)};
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
  function geometry(date,id){
    const faces=[...active(date)].filter(([,ids])=>ids.includes(id)).map(([f])=>f).sort((a,b)=>a-b);
    if(!faces.length)throw Error('Inactive territory');
    return createFaceOutlines({...data,arcPath,arcBytes:(n,d)=>version(n,d).refs.join(',')}).outline({faces,day:date}).geometry;
  }
  return {active,segments,geometry,arcPath,path,owners,history,
    edit:(q,apply=false)=>q.face?transfer(q,apply):reshape(q,apply),
    encode:receipt=>encodeFaceTopology(view(),receipt)};
}
