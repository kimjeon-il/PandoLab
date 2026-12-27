import {createHash} from 'node:crypto';
import {parseTemporal,temporalFollowingDay,temporalMonthEnd,shiftTemporalMonth} from '../../src/document/temporal.js';

export const worldPrefix='territorial-face:world:';
export const lastDay='9999-12-31';

// Replay reviewed joins in their recorded order. Each leaf keeps its own
// effective dates and source hash, even when an earlier join is nested.
export function resolveDisplayPeriod(data,active,owner,from,to,ref,outline){
  if(!active.length||active[0].from>from||active.at(-1).to<to||ref.version!==1)return null;
  const same=(a,b)=>a.id===b?.id&&a.version===b.version;
  const parts=active.map(p=>({period:p,from:p.from<from?from:p.from,to:p.to>to?to:p.to,day:p.from<from?from:p.from}));
  if(parts.length>1){
    const matches=(p,s)=>p&&p.from===s.from&&p.to===s.to&&same(p.period.ref,s.ref)&&
      createHash('sha256').update(JSON.stringify(outline({faces:p.period.faces,day:p.day}).geometry)).digest('hex')===s.contentSha256;
    for(const a of data.displayCoalescences??[]){
      if(a.owner!==owner||a.left?.from<from||a.right?.to>to)continue;
      if(!a.reason||!a.left||!a.right||!['left','right'].includes(a.preferred))return null;
      const i=parts.findIndex(p=>p.from===a.left.from);
      if(i<0||!matches(parts[i],a.left)||!matches(parts[i+1],a.right)||after(a.left.to)!==a.right.from)return null;
      const pick=parts[a.preferred==='left'?i:i+1];
      parts.splice(i,2,{...pick,from:a.left.from,to:a.right.to});
    }
  }
  return parts.length===1&&same(parts[0].period.ref,ref)?parts[0]:null;
}
export const startDay=value=>value?text(parseTemporal(value).startKey):'';
const text=key=>key.map((v,i)=>String(v).padStart(i?2:4,'0')).join('-');
const after=day=>text(temporalFollowingDay(parseTemporal(day).startKey));
function before(day){
  const [year,month,d]=parseTemporal(day).startKey;
  if(d>1)return text([year,month,d-1]);
  return temporalMonthEnd(shiftTemporalMonth(day.slice(0,7),-1)).canonical;
}

// An overlap suspends only the disputed days. Preserve the original
// binding in each gap so a reviewer can still inspect both preimages.
export function uncontestedFaceIntervals(record,conflicts){
  const cuts=conflicts.filter(c=>c.owners.includes(record.owner)&&
    c.from<=record.to&&record.from<=c.to).sort((a,b)=>a.from.localeCompare(b.from));
  let from=record.from;
  const result=[];
  for(const cut of cuts){
    if(cut.to<from)continue;
    if(from<cut.from)result.push({...record,from,to:before(cut.from)});
    if(record.to<=cut.to)return result;
    from=after(cut.to);
  }
  result.push({...record,from});
  return result;
}

// A face binding is identified only by its members and the active arc
// versions. Calendar boundaries and the former polygon IDs are not inputs.
export function faceReference(data,faces,day){
  const digest=createHash('sha256');
  for(const face of faces)digest.update(face+':'+data.feature(face,day).asset.contentSha256+';');
  const prefix=worldPrefix;
  return {id:prefix+digest.digest('hex'),version:1};
}

export function facePeriods(data){
  const owners=new Map(),events=new Map(),following=new Map();
  function next(day){
    if(!following.has(day))following.set(day,after(day));
    return following.get(day);
  }
  function event(day){
    if(!events.has(day))events.set(day,{start:[],end:[],changed:new Set()});
    return events.get(day);
  }
  for(const [face,rows] of data.owners)for(const {from,to,ids} of rows){
    event(from).start.push([face,ids]);
    if(to&&to!==lastDay)event(next(to)).end.push([face,ids]);
  }
  for(const [id,versions] of data.alternates){
    const {left,right}=data.arcs.get(id);
    for(const {from,to} of versions)for(const day of to===lastDay?[from]:[from,next(to)]){
      event(day).changed.add(left).add(right);
    }
  }
  const active=new Map(),days=[...events.keys()].sort();
  for(const [i,day] of days.entries()){
    const {start,end,changed}=events.get(day);
    const dirty=new Set();
    for(const [face,ids] of end)for(const id of ids){
      active.get(id).delete(face);dirty.add(id);
    }
    for(const [face,ids] of start)for(const id of ids){
      if(!active.has(id))active.set(id,new Set());
      active.get(id).add(face);dirty.add(id);
    }
    const until=days[i+1]?before(days[i+1]):lastDay;
    for(const [owner,set] of active){
      if(!set.size)continue;
      if(!owners.has(owner))owners.set(owner,[]);
      const rows=owners.get(owner),prior=rows.at(-1);
      if(!dirty.has(owner)&&![...changed].some(face=>set.has(face))){
        prior.to=until;continue;
      }
      const faces=[...set].sort((a,b)=>a-b),ref=faceReference(data,faces,day);
      if(prior?.ref.id===ref.id&&next(prior.to)===day)prior.to=until;
      else rows.push({from:day,to:until,faces,ref});
    }
  }
  return owners;
}

export function splitFaceBinding(row,periods){
  const result=[];
  let cursor=row.validFrom;
  const append=(to,ref)=>{
    const part={...row,validFrom:cursor,validTo:to,geometryRef:ref};
    if(row.id&&result.length)part.id=row.id+'@'+cursor;
    result.push(part);
  };
  for(const {from,to,ref} of periods){
    if(cursor&&to<startDay(cursor))continue;
    if(row.validTo&&from>row.validTo)break;
    if(!cursor||startDay(cursor)<from){append(before(from),row.geometryRef);cursor=from;}
    if((row.validTo??lastDay)<=to){append(row.validTo,ref);return result;}
    append(to,ref);
    cursor=after(to);
  }
  append(row.validTo,row.geometryRef);
  return result;
}
