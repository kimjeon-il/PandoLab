import {createHash} from 'node:crypto';
import {sharedArcRuns} from '../../scripts/lib/globe-shared-arcs.mjs';
import {worldFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

// Intern the exact source values, including rational intersections. A run
// is stored once even when visited backwards by a different dated arc.
export function encodeFaceTopology(data,history){
  const files=new Map(),chunks={},points=new Map(),runs=new Map();
  const put=(file,value)=>{
    const bytes=Buffer.from(JSON.stringify(value));
    files.set(worldFaceRoot+file,bytes);
    return digest(bytes);
  };
  function writer(name){
    const specs=chunks[name]=[];
    let rows=[];
    function flush(){
      if(!rows.length)return;
      const file=name+'/'+String(specs.length).padStart(5,'0')+'.json';
      specs.push({file,count:rows.length,sha256:put(file,rows)});
      rows=[];
    }
    return {add(row){rows.push(row);if(rows.length===4096)flush();},flush};
  }
  const vertex=writer('vertex'),run=writer('run'),arc=writer('arc'),owner=writer('owner');
  const links=new Map((data.shared&&data.shared.revision===data.arcRevision?data.shared:sharedArcRuns(data)).links);
  let visits=0,uses=0;
  function point(pair){
    visits++;
    const key=JSON.stringify(pair);
    if(!points.has(key)){
      points.set(key,points.size);
      vertex.add(pair);
    }
    return points.get(key);
  }
  function intern(ids){
    uses++;
    const forward=ids.join(',');
    if(runs.has(forward))return runs.get(forward);
    const id=++count;
    run.add(ids);
    runs.set(ids.slice().reverse().join(','),-id);
    runs.set(forward,id);
    return id;
  }
  let count=0;
  for(const [id,{left,right}] of data.arcs){
    const path=data.arcPath(id).map(p=>point(p.raw));
    let start=0;
    const refs=(links.get(id)??[[id,0,path.length-1]]).map(([,a,b])=>{
      const end=start+Math.abs(b-a);
      if(end<=start||end>=path.length)throw Error('Invalid run partition '+id);
      const ref=intern(path.slice(start,end+1));
      start=end;
      return ref;
    });
    if(start!==path.length-1)throw Error('Incomplete arc '+id);
    arc.add([id,left,right,refs]);
  }
  const variants=[];
  for(const [id,versions] of data.alternates)for(const {from,to} of versions)
    variants.push([id,from,to,(data.runPaths?.(id,from)??[data.arcPath(id,from)])
      .map(path=>intern(path.map(p=>point(p.raw))))]);
  for(const [id,rows] of data.owners)for(const {from,to,ids} of rows)owner.add([id,from,to,ids]);
  for(const w of [vertex,run,arc,owner])w.flush();
  const manifest={schemaVersion:2,parent:'world',chunks,history,caspian:data.caspian,
    decisions:data.decisions?put('decisions.json',data.decisions):null,
    variants:variants.length?put('variants.json',variants):null,
    periods:data.periods.length?put('periods.json',data.periods):null};
  if(data.outlineRepairs)manifest.outlineRepairs=data.outlineRepairs;
  if(data.displayCoalescences?.length)manifest.displayCoalescences=data.displayCoalescences;
  Object.assign(manifest,data.displayMetadata);
  put('manifest.json',manifest);
  return {files,stats:{vertices:points.size,visits,runs:count,uses}};
}
