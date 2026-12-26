import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {librarySharedCheckout,decodeArchiveEntries} from './library-context.mjs';
import {worldFaceRoot,readGlobeFaces} from '../../scripts/lib/globe-territorial-faces.mjs';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {readGlobeOutlines} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {facePeriods} from '../../scripts/lib/globe-face-periods.mjs';
import {faceWorkspace} from './face-workspace.mjs';

const cwd=librarySharedCheckout(),base=process.argv[2];
if(!/^[0-9a-f]{40}$/.test(base))throw Error('Invalid edition');
const index=JSON.parse(execFileSync('git',['show',base+':archive/index.json'],{cwd,maxBuffer:128<<20})).files;
const prior=decodeArchiveEntries(cwd,new Map(Object.entries(index).filter(([p])=>p.startsWith(worldFaceRoot))),base,{fetch:true});
let data;
const manifest=JSON.parse(prior.get(worldFaceRoot+'manifest.json'));
let workspace,immutable,applied=[];
const sha=b=>createHash('sha256').update(b).digest('hex');
function original(ref){
  if(!immutable){
    const data=readGlobeOutlines(p=>prior.get(p),worldFaceRoot);
    const catalog=new Map();
    for(const periods of facePeriods(data).values())for(const {ref,faces,from} of periods)
      catalog.set(ref.id,{faces,day:from});
    const {outline}=createFaceOutlines(data,new Map(data.shared.links));
    immutable=id=>outline(catalog.get(id)).geometry;
  }
  return immutable(ref);
}
function hits(points,box){
  if(!box)return true;
  for(let i=1;i<points.length;i++){
    const [a,b]=points[i-1].xy,[c,d]=points[i].xy;
    if(Math.min(a,c)<=box[2]&&Math.max(a,c)>=box[0]&&Math.min(b,d)<=box[3]&&Math.max(b,d)>=box[1])return true;
  }
  return false;
}
async function request(q){
  if(q.action==='geometry'){
    const raw=JSON.stringify(original(q.ref));
    if(sha(raw)!==q.hash)throw Error('Territorial projection mismatch '+q.ref);
    return raw;
  }
  data??=readGlobeOutlines(p=>prior.get(p),worldFaceRoot);
  const edits=q.edits??[];
  if(applied.some((stamp,i)=>edits[i]?.stamp!==stamp)){
    workspace=null;applied=[];
    data.topology.runs.length=manifest.chunks.run.reduce((s,c)=>s+c.count,0);
  }
  const w=workspace??=faceWorkspace(data);
  for(const record of edits.slice(applied.length)){
    w.edit(record.request,true);
    applied.push(record.stamp);
  }
  const {date,id,box}=q;
  switch(q.action){
    case 'draft':return w.geometry(date,id);
    case 'draftTerritories':{
      return edits.at(-1).request.territories.map(({start,id,sourceFace})=>{
        if(sourceFace!==undefined)return w.faceGeometry(start,[sourceFace]);
        return w.geometry(start,id);
      });
    }
    case 'near':return [...w.segments(date,id)].filter(([,points])=>hits(points,box))
      .map(([run,points])=>[run,points.map(p=>p.xy)]);
    case 'runSource':{
      const points=w.segments(date,id).get(q.run);
      if(!points)throw Error('Inactive boundary');
      return {sourceSha256:sha(JSON.stringify(points.map(p=>p.raw))),count:points.length};
    }
    case 'faces':{
      const active=w.active(date),faces=[];
      for(const [face,chain] of active)if(chain.includes(id)){
        const paths=data.sides.get(face).map(n=>w.arcPath(n,date).map(p=>p.xy));
        faces.push({face,owner:chain.at(-1),paths,...w.owners.get(face).find(r=>r.from<=date&&date<=r.to)});
      }
      return {faces,members:[...new Set([...active.values()].flat())]};
    }
    case 'preview':{
      const result=w.edit(q.request);
      if(!result.run)return result;
      if(result.sourceSubdivisionProof?.exactDirectedLineConserved===true)return {...result,neighbours:[]};
      const neighbours=[];
      for(const [arc,rows] of w.history){
        const {left,right}=data.arcs.get(arc);
        for(const row of rows){
          if(!result.ranges.some(r=>r.start<=row.to&&row.from<=r.end&&[left,right].some(f=>
            w.owners.get(f)?.some(h=>h.from<=r.end&&r.start<=h.to&&h.from<=row.to&&row.from<=h.to))))continue;
          for(const ref of row.refs)if(Math.abs(ref)!==result.run&&hits(w.path(ref),box))
            neighbours.push(w.path(ref).map(p=>p.xy));
        }
      }
      return {...result,neighbours};
    }
    case 'prepare':{
      if(!edits.length)return {revision:base};
      const {prepareFaceCatalog}=await import('./library-store.mjs');
      const history={base,previous:sha(prior.get(worldFaceRoot+'manifest.json')),edits};
      let files;
      if(edits.every(e=>e.request.outlineRepairs)){
        const outlineRepairs=Object.assign({},manifest.outlineRepairs,...edits.map(e=>e.request.outlineRepairs));
        files=new Map(prior);
        files.set(worldFaceRoot+'manifest.json',Buffer.from(JSON.stringify({...manifest,history,outlineRepairs})));
      }else files=w.encode(history).files;
      if(edits.some(e=>e.request.restore)){
        const restored=readGlobeFaces(p=>files.get(p));
        for(const [face,rows] of restored.owners)if(!data.owners.has(face)){
          for(const {from} of rows)restored.feature(face,from).geometry;
        }
      }
      const changed=new Map([...files].filter(([p,b])=>index[p]?.sha256!==sha(b)));
      const removalReceipts=new Map([...prior.keys()].filter(p=>!files.has(p)).map(path=>[path,{path,sha256:index[path].sha256}]));
      const batches=edits.map(e=>e.request).filter(r=>r.territories);
      const result=await prepareFaceCatalog({base,changed,edition:files,removalReceipts,batches});
      return {revision:result.revision,count:result.files.length};
    }
    default:throw Error('Unknown topology request');
  }
}
for await(const line of createInterface({input:process.stdin})){
  try{process.stdout.write(JSON.stringify({result:await request(JSON.parse(line))})+'\n');}
  catch(error){process.stdout.write(JSON.stringify({error:error.message})+'\n');}
}
