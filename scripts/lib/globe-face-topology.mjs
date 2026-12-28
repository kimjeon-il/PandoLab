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
