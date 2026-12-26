import {decodeFaceTopology} from './globe-face-topology.mjs';
import {createFaceOutlines} from './globe-face-outlines.mjs';
import {facePeriods,startDay,exactDisplayChain} from './globe-face-periods.mjs';
import {createHash} from 'node:crypto';
import {globeTerritoryKey} from '../../src/rendering/globe-mesh.js';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const worldFaceRoot='assets/data/builtin-world/generated/v1/faces/world/';

function coordinate(value){
  if(typeof value==='number')return value;
  const [n,d='1']=value.split('/');
  // Round a rational intersection once. Dividing two already rounded
  // Numbers can put a shared junction on the opposite side of a line.
  const x=BigInt(n),y=BigInt(d);
  if(!x)return 0;
  const a=x<0n?-x:x;
  const shift=BigInt(53+y.toString(2).length-a.toString(2).length);
  const scale=(a<<shift)>=y*(1n<<53n)?shift-1n:shift;
  const scaled=a<<scale;
  let q=scaled/y;
  const rest=(scaled%y)*2n;
  if(rest>y||(rest===y&&q%2n))q++;
  return Number(x<0n?-q:q)*2**-Number(scale);
}

function makePoint(pair){
  if(!Array.isArray(pair)||pair.length!==2)throw Error('Invalid face point');
  const point=pair.map(coordinate);
  if(!(Math.abs(point[0])<=180&&Math.abs(point[1])<=90))throw Error('Invalid face coordinate');
  return {raw:pair,xy:point};
}
export function readGlobeOutlines(read,root=worldFaceRoot,{mapOwner=null}={}){
  const manifest=JSON.parse(read(root+'manifest.json'));
  const unified=manifest.schemaVersion===2&&manifest.parent==='world';
  if(!unified)throw Error('Unsupported territorial face edition');
  function file(name,hash){
    const bytes=read(root+name);
    if(sha(bytes)!==hash)throw Error('Face content mismatch: '+name);
    return JSON.parse(bytes);
  }
  function* rows(type){
    for(const [i,spec] of manifest.chunks[type].entries()){
      if(spec.file!==type+'/'+String(i).padStart(5,'0')+'.json')throw Error('Unexpected face chunk');
      const records=file(spec.file,spec.sha256);
      if(records.length!==spec.count)throw Error('Incomplete face chunk');
      yield*records;
    }
  }
  const owners=new Map(),arcs=new Map(),sides=new Map(),alternates=new Map();
  const topology=decodeFaceTopology(rows,makePoint);
  const decoded=new Map(),features=new Map();
  function content(raw,id){
    const {hash,result}=topology.path(raw,id);
    decoded.set(hash,result);
    return hash;
  }
  const periods=manifest.periods?file('periods.json',manifest.periods):manifest.chunks.period?[...rows('period')]:[];
  for(const [face,from,to,ids] of rows('owner')){
    if(!owners.has(face))owners.set(face,[]);
    owners.get(face).push({from,to,ids});
  }
  for(const [id,left,right,data] of rows('arc')){
    if(arcs.has(id))throw Error('Duplicate territorial arc '+id);
    arcs.set(id,{left,right,data:content(data,id)});
    for(const face of [left,right]){
      if(!owners.has(face))continue;
      if(!sides.has(face))sides.set(face,[]);
      sides.get(face).push(id);
    }
  }
  if(manifest.variants)for(const [id,from,to,data] of file('variants.json',manifest.variants)){
    if(!arcs.has(id)||from>to||alternates.get(id)?.some(v=>v.from<=to&&from<=v.to))
      throw Error('Invalid territorial arc variant '+id);
    if(!alternates.has(id))alternates.set(id,[]);
    alternates.get(id).push({from,to,data:content(data)});
  }
  for(const [face,history] of owners){
    if(!sides.has(face))throw Error('Missing territorial face '+face);
    history.sort((a,b)=>a.from.localeCompare(b.from));
    if(history.some((row,i)=>row.from>row.to||i&&history[i-1].to>=row.from))
      throw Error('Ambiguous ownership for territorial face '+face);
  }
  function resolveFaceOwners(day){
    const result=new Map();
    for(const [face,history] of owners){
      const row=history.find(r=>r.from<=day&&day<=r.to);
      if(row?.ids.length)result.set(face,row.ids);
    }
    return result;
  }
  function resolveEntityFaces(id,day,mode='inclusive'){
    const result=[];
    for(const [face,ids] of resolveFaceOwners(day)){
      if(mode==='direct'?ids.at(-1)===id:ids.includes(id))result.push(face);
    }
    return result;
  }
  const arcBytes=(id,day)=>alternates.get(id)?.find(v=>v.from<=day&&day<=v.to)?.data??arcs.get(id).data;
  function arcPath(id,day){
    const bytes=arcBytes(id,day);
    return decoded.get(bytes);
  }
  // Metadata-only consumers need immutable source arc hashes and signed
  // outlines, never the obsolete triangle-review machinery or triangulation.
  {
    const feature=(face,day)=>{
      const ids=sides.get(face);if(!ids)throw Error('Missing territorial face '+face);
      const contentSha256=sha(JSON.stringify(ids.map(id=>[arcs.get(id).left===face,arcBytes(id,day)])));
      return {asset:{contentSha256}};
    };
    const decisions=manifest.decisions?file('decisions.json',manifest.decisions):null;
    if(decisions){
      const reviewed=new Set();
      for(const batch of decisions.batches)for(const d of batch.decisions){
        const key=d.face+':'+d.from,row=owners.get(d.face)?.find(r=>r.from===d.from&&r.to===d.to);
        if(!row||reviewed.has(key)||d.claims.length<2||!d.ids.every(id=>d.claims.includes(id))||
           JSON.stringify(row.ids)!==JSON.stringify(d.ids)||(!d.ids.length)!==['precision-tie','unresolved'].includes(d.reason))throw Error('Invalid dated ownership decision '+key);
        reviewed.add(key);
      }
      for(const [face,history]of owners)for(const row of history)if(!row.ids.length&&!reviewed.has(face+':'+row.from))throw Error('Unreviewed neutral face '+face);
    }
    if(mapOwner)for(const history of owners.values())for(const row of history)row.ids=row.ids.map(mapOwner);
    return {parent:manifest.parent,owners,arcs,sides,alternates,periods,arcBytes,arcPath,feature,decisions,
      shared:{links:topology.links},outlineRepairs:manifest.outlineRepairs,
      displayCoalescences:(manifest.displayCoalescences??[]).map(row=>mapOwner?{...row,owner:mapOwner(row.owner)}:row)};
  }
}
export function createOutlineLookup(data,bindings,{onMismatch}={}){
  const periods=facePeriods(data),lookup=new Map();
  const links=new Map(data.shared.links);
  const {arcs,outline}=createFaceOutlines(data,links);
  for(const {objectRef,validFrom,validTo,geometryRef} of bindings){
    if(objectRef.domain!=='territorial')continue;
    const key=globeTerritoryKey(objectRef.id,geometryRef);
    const from=startDay(validFrom),to=validTo??'9999-12-31';
    const active=periods.get(objectRef.id)?.filter(p=>p.from<=to&&p.to>=from)??[];
    let selected=active[0],day=from;
    if(exactDisplayChain(data,active,objectRef.id,from,to,geometryRef,outline)){
      selected=active.at(-1);day=selected.from;
    }else if(active.length!==1||selected.ref.id!==geometryRef.id||geometryRef.version!==1||
       from<selected.from||to>selected.to){
      const approvals=(data.displayCoalescences??[]).filter(a=>a.owner===objectRef.id&&a.left?.from===from&&a.right?.to===to);
      const approval=approvals[0],stale=()=>{const mismatch={key,from,to,active:active.map(({from,to,ref})=>({from,to,ref})),expected:geometryRef};if(onMismatch){onMismatch(mismatch);return true;}throw Error('Stale face catalog binding '+key+' '+from);};
      if(approvals.length!==1||active.length!==2||!['left','right'].includes(approval.preferred)||!approval.reason){if(stale())continue;}
      const {left,right}=approval;
      const matches=(period,side)=>period.from<=side.from&&period.to>=side.to&&period.ref.id===side.ref.id&&period.ref.version===side.ref.version;
      if(!matches(active[0],left)||!matches(active[1],right)||left.to!==active[0].to||right.from!==active[1].from||
         geometryRef.id!==approval[approval.preferred].ref.id||geometryRef.version!==approval[approval.preferred].ref.version){if(stale())continue;}
      if([left,right].some((side,i)=>sha(JSON.stringify(outline({faces:active[i].faces,day:side.from}).geometry))!==side.contentSha256)){if(stale())continue;}
      selected=active[approval.preferred==='left'?0:1];day=approval[approval.preferred].from;
    }
    const previous=lookup.get(key);
    if(previous&&JSON.stringify(previous.faces)!==JSON.stringify(selected.faces))throw Error('Conflicting outline binding '+key);
    lookup.set(key,{faces:selected.faces,day});
  }
  function boundary(id,asset){
    const selected=lookup.get(globeTerritoryKey(id,asset));if(!selected)return null;
    return outline(selected);
  }
  return {boundary,arcs};
}
