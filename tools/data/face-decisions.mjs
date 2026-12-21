import {inflateSync} from 'node:zlib';

const occupationSource='reports/borders/reconstruction/warsaw-lublin-1916-1918/manifest.json';
const numeric=x=>typeof x==='number'?x:x.split('/').reduce((a,b)=>Number(a)/Number(b));
function narrow(paths){
  const points=paths.flat();
  const distance=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1]);
  const far=p=>points.reduce((a,b)=>distance(a,p)>distance(b,p)?a:b);
  const a=far(points[0]),b=far(a),length=distance(a,b);
  if(length<=1e-11)return true;
  return points.every(([x,y])=>Math.abs((x-a[0])*(b[1]-a[1])-(y-a[1])*(b[0]-a[0]))<=1e-11*length);
}

// Keep the accepted line with more sampled vertices when two independent
// digitizations coincide to numerical precision. Never decide by area.
export function adjudicate(part,index,report){
  const histories=new Map(),sides=new Map(),decisions=[];
  for(const [face,from,to,ids] of part.owner){
    if(!histories.has(face))histories.set(face,[]);
    histories.get(face).push({from,to,ids:JSON.parse(ids)});
  }
  for(const [face,from,to,ids] of part.conflicts){
    if(!histories.has(face))histories.set(face,[]);
    histories.get(face).push({from,to,ids});
    sides.set(face,[]);
  }
  for(const [,l,r,bytes] of part.arc){
    if(!sides.has(l)&&!sides.has(r))continue;
    const path=JSON.parse(inflateSync(Buffer.from(bytes,'base64'))).map(p=>p.map(numeric));
    sides.get(l)?.push({other:r,path});
    sides.get(r)?.push({other:l,path});
  }
  const occupations=new Map(index.readIndex.identities.map(e=>[e.id,e.properties.metadata?.occupationHistory??[]]));
  for(const [face,from,to,claims] of part.conflicts){
    if(to==='9999-12-31')throw Error('A modern conflict needs an approved correction');
    const admin=claims.filter(id=>report.entities.some(e=>e.id===id)&&
      occupations.get(id)?.some(r=>r.phase==='wartime'&&r.territorialOwnerId==='POL'&&r.validFrom<=from&&r.validTo>=to));
    let ids=[],reason='unresolved',source=null;
    const edges=sides.get(face);
    if(admin.length===1&&claims.length===2&&claims.includes('POL')&&
       report.displayCoverage.validFrom<=from&&report.displayCoverage.validTo>=to){
      ids=admin;reason='occupation';source=occupationSource;
    }else if(narrow(edges.map(e=>e.path))){
      reason='precision-tie';
      const neighbours=edges.map(e=>histories.get(e.other)?.find(h=>h.from<=from&&h.to>=to)?.ids??[]);
      const matches=claims.map(id=>edges.reduce((n,e,i)=>n+(neighbours[i].includes(id)?0:e.path.length-1),0));
      const candidates=claims.filter((id,i)=>matches[i]===Math.max(...matches));
      if(candidates.length===1&&claims.length===2&&Math.min(...matches)>0&&
         neighbours.every(ns=>claims.filter(id=>ns.includes(id)).length===1)){
        ids=candidates;reason='shared-precision';
      }
    }
    decisions.push({face,from,to,claims,ids,reason,source});
    part.owner.push([face,from,to,JSON.stringify(ids)]);
  }
  return decisions;
}
export {occupationSource};
