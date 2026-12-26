import {decodeFaceTopology} from './globe-face-topology.mjs';
import {createFaceOutlines} from './globe-face-outlines.mjs';
import {facePeriods,startDay,resolveDisplayPeriod} from './globe-face-periods.mjs';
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
    const arcRevision=sha(JSON.stringify(manifest.chunks));
    const displayMetadata=Object.fromEntries(Object.entries(manifest).filter(([key])=>key.startsWith('display')&&key!=='displayCoalescences'));
    return {parent:manifest.parent,owners,arcs,sides,alternates,periods,arcBytes,arcPath,feature,decisions,
      topology,arcRevision,caspian:manifest.caspian,displayMetadata,
      shared:{links:topology.links,revision:arcRevision},outlineRepairs:manifest.outlineRepairs,
      displayCoalescences:(manifest.displayCoalescences??[]).map(row=>mapOwner?{...row,owner:mapOwner(row.owner)}:row)};
  }
}
// Rehydrate only the owners whose dated dependencies changed. Preserve
// source order when choosing the first directed use of a shared run.
export function indexedOutlineData(index,wanted,mapOwner){
 const {db:{get},base,path,item,manifest}=index;
 const owners=new Map(),arcs=new Map(),sides=new Map(),alternates=new Map(),decoded=new Map(),links=[];
 const owner=id=>mapOwner?mapOwner(id):id;
 const selected=new Set();
 for(const [raw,n]of Object.entries(base.ownerKeys))if(wanted.has(owner(raw)))
  for(const f of get('of',n)??[])selected.add(f);
 const ordered=ids=>[...ids].sort((a,b)=>get('a',a).order-get('a',b).order);
 const runSource=new Map(),spans=new Map();
 function runs(id){
  const a=get('a',id),parts=[];
  for(const ref of a.refs){
   const n=Math.abs(ref);
   if(!runSource.has(n)){
    const first=ordered(get('ra',n)).find(i=>get('a',i).refs.some(r=>Math.abs(r)===n));
    if(!spans.has(first)){
     const offsets=new Map();
     let start=0;
     for(const r of get('a',first).refs){
      const end=start+item('run',Math.abs(r)).length-1;
      if(!offsets.has(Math.abs(r)))offsets.set(Math.abs(r),r>0?[first,start,end]:[first,end,start]);
      start=end;
     }
     spans.set(first,offsets);
    }
    runSource.set(n,spans.get(first).get(n));
   }
   const [source,l,h]=runSource.get(n);
   parts.push(ref>0?[source,l,h]:[source,h,l]);
  }
  return parts;
 }
 for(const f of selected){
  const rows=get('o',f).map(r=>({...r,ids:r.ids.map(owner).filter(id=>wanted.has(id))})).filter(r=>r.ids.length);
  owners.set(f,rows);
  const ids=ordered(get('s',f));sides.set(f,ids);
  for(const id of ids)if(!arcs.has(id)){
   const a=get('a',id);arcs.set(id,a);
   if(a.variants.length)alternates.set(id,a.variants);
   const parts=runs(id);
   if(parts.length>1||parts[0][0]!==id)links.push([id,parts]);
  }
 }
 function edition(id,day){
  const a=get('a',id);
  return day?a.variants.find(v=>v.from<=day&&day<=v.to)??a:a;
 }
 const arcBytes=(id,day)=>edition(id,day).sourceSha256;
 function arcPath(id,day){
  const v=edition(id,day);
  if(!decoded.has(v.sourceSha256))decoded.set(v.sourceSha256,path(v.refs).map(makePoint));
  return decoded.get(v.sourceSha256);
 }
 const features=new Map();
 function feature(face,day){
  const ids=sides.get(face);
  const key=JSON.stringify(ids.map(id=>[arcs.get(id).left===face,arcBytes(id,day)]));
  if(!features.has(key))features.set(key,{asset:{contentSha256:sha(key)}});
  return features.get(key);
 }
 return {owners,arcs,sides,alternates,arcBytes,arcPath,feature,shared:{links},outlineRepairs:manifest.outlineRepairs,
  displayCoalescences:(manifest.displayCoalescences??[]).map(r=>({...r,owner:owner(r.owner)}))};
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
    const resolved=resolveDisplayPeriod(data,active,objectRef.id,from,to,geometryRef,outline);
    if(!resolved){
      if(onMismatch){onMismatch({key,from,to,active:active.map(({from,to,ref})=>({from,to,ref})),expected:geometryRef});continue;}
      throw Error('Stale face catalog binding '+key+' '+from);
    }
    const {period:selected,day}=resolved;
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
