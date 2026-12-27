import {createHash} from 'node:crypto';

export function decodeFaceTopology(rows,makePoint){
  const points=Array.from(rows('vertex'),makePoint);
  const runs=Array.from(rows('run'),ids=>{
    if(ids.length<2)throw Error('Short boundary run');
    return ids.map(i=>{
      if(!Number.isSafeInteger(i)||!points[i])throw Error('Invalid boundary vertex');
      return points[i];
    });
  });
  const links=[],sources=new Map(),references=new Map();
  function path(refs,id){
    const result=[],parts=[];
    if(!refs.length)throw Error('Empty territorial arc');
    for(const ref of refs){
      const key=Math.abs(ref),run=runs[key-1];
      if(!Number.isSafeInteger(ref)||!run)throw Error('Invalid boundary run');
      const start=Math.max(0,result.length-1);
      for(let i=0;i<run.length;i++){
        const p=run[ref>0?i:run.length-1-i];
        if(!i&&result.length){
          if(result.at(-1)!==p)throw Error('Disconnected territorial arc '+id);
        }else result.push(p);
      }
      if(id!==undefined){
        const end=result.length-1;
        if(!sources.has(key))sources.set(key,ref>0?[id,start,end]:[id,end,start]);
        const [source,a,b]=sources.get(key);
        parts.push(ref>0?[source,a,b]:[source,b,a]);
      }
    }
    if(parts.length&&(parts.length>1||parts[0][0]!==id))links.push([id,parts]);
    const hash=createHash('sha256').update(JSON.stringify(result.map(p=>p.raw))).digest('hex');
    references.set(hash,refs);
    return {hash,result};
  }
  return {links,path,runs,references,points};
}

// These display-only approvals bind the exact reviewed Ukrainian ownership
// interval and Dniester source paths. They never authorize a different tip,
// vertex, ownership chain or variant. The writer persists the resolved rows.
export function bindDisplayReviews(reviews,{owners,arcs,sides,alternates,arcBytes,arcPath}){
  const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const detached=new Set(),dated=new Map();
  const batch=reviews.filter(r=>r.face>=1100402758&&r.face<=1100402787);
  if(digest(batch)==='8284c053f31131b2e8f1b229f922ff967c5ef2993b17b644c03077b00197f913'){
    const proof=[];
    for(const review of batch){
      const {face}=review,history=owners.get(face);
      if(face<1100402778){
        if(history||review.arcs.some(({id})=>{
          const a=arcs.get(id);
          return !a||![a.left,a.right].includes(face)||a.left&&a.right;
        }))throw Error('Detached display review has an active side '+face);
        detached.add(face);
        continue;
      }
      if(!history||digest(history)!==review.ownerHistorySha256)throw Error('Changed display review ownership '+face);
      const rows=sides.get(face).flatMap(id=>(alternates.get(id)??[]).filter(v=>
        history.some(h=>h.from<=v.to&&v.from<=h.to)).map(v=>({id,...v})));
      const [v]=rows;
      if(rows.length!==1||v.from!=='1921-04-30'||v.to!=='1940-06-27')throw Error('Changed Dniester display interval '+face);
      const {id}=v,from=history[0].from,to=history.at(-1).to;
      const variant={id,sourceSha256:v.data};
      const edits=review.arcs.filter(e=>e.id===id);
      if(edits.length){
        const points=arcPath(id),selected=arcPath(id,from);
        const triplets=edits.map(({tip})=>points.findIndex(p=>p.xy[0]===tip[0]&&p.xy[1]===tip[1])).sort((a,b)=>a-b)
          .map(i=>points.slice(i-1,i+2).map(p=>p.raw));
        for(const triple of triplets)if(!selected.some((p,i)=>JSON.stringify(selected.slice(i-1,i+2).map(p=>p.raw))===JSON.stringify(triple)))
          throw Error('Changed Dniester display triplet '+face);
        variant.reviewedTripletsSha256=digest(triplets);
      }
      const sourceSha256=digest(sides.get(face).map(n=>[arcs.get(n).left===face,arcBytes(n,from)]));
      const row={from,to,sourceSha256,arcVariants:[variant]};
      proof.push({face,...row});
      dated.set(face,row);
    }
    if(digest(proof)!=='cecfca7868c20ce2bc19861a73caca49e9a0efb0588a6edc3a6be3755e405add')
      throw Error('Unreviewed Dniester dated display source');
  }
  return reviews.filter(r=>!detached.has(r.face)).map(review=>{
    const {face}=review;
    if(dated.has(face))return {...review,datedSources:[dated.get(face)]};
    if(face!==1000079535||digest(review)!=='8e593f444a8e7ff47051c71f8db94c9b13f1fbe8ceaa47fa78e79b27c03e8921')return review;
    const expected=[{from:'1917-11-20',to:'1918-01-21',ids:['state:ukrainian-peoples-republic']}];
    const source=sides.get(face)?.map(id=>[arcs.get(id).left===face,arcs.get(id).data]);
    if(!source||digest(source)!==review.sourceSha256||digest(owners.get(face)??[])!==digest(expected))
      throw Error('Stale reviewed display mesh face '+face);
    return {...review,ownerHistorySha256:digest(expected)};
  });
}
