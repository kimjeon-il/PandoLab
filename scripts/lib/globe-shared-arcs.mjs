import {junctionKey} from './globe-face-triangulation.mjs';

// All cohorts use one signed run table. A point terminates a run if it
// terminates any input arc, or has different neighbours in another arc.
// Distinct rational points which round to the same double must stay apart.
export function sharedArcRuns(data){
  const vertices=new Map(),paths=new Map(),nodes=[],cuts=new Set();
  function pointId(point){
    const raw=point.raw;
    const key=raw.every(v=>typeof v==='number')?raw.join(','):
      junctionKey(point)===junctionKey({raw:point.xy})?point.xy.join(','):junctionKey(point);
    let id=vertices.get(key);
    if(id===undefined){
      id=vertices.size;
      vertices.set(key,id);
    }
    return id;
  }
  function add(id,path){
    if(path.length<2)throw Error('Short territorial arc');
    const ids=Uint32Array.from(path,pointId);
    paths.set(id,ids);
    cuts.add(ids[0]);cuts.add(ids.at(-1));
    for(let i=1;i<ids.length-1;i++){
      const id=ids[i],a=ids[i-1],b=ids[i+1];
      if(cuts.has(id))continue;
      if(Math.max(a,b)>=2**26)throw Error('Territorial vertex index overflow');
      const pair=Math.min(a,b)*2**26+Math.max(a,b);
      if(nodes[id]===undefined)nodes[id]=pair;
      else if(nodes[id]!==pair)cuts.add(id);
    }
  }
  for(const [id] of data.arcs)add(id,data.arcPath(id));
  const runs=new Map(),links=[];
  let reused=0;
  for(const [id,ids] of paths){
    const refs=[];
    for(let start=0,i=1;i<ids.length;i++){
      if(!cuts.has(ids[i]))continue;
      const part=ids.slice(start,i+1),key=part.join(',');
      const known=runs.get(key);
      if(known){
        refs.push(known);reused++;
      }else{
        const run=[id,start,i];
        refs.push(run);
        runs.set(part.reverse().join(','),[id,i,start]);
        runs.set(key,run);
      }
      start=i;
    }
    if(refs.length!==1||refs[0][0]!==id)links.push([id,refs]);
  }
  return {links,reused};
}
