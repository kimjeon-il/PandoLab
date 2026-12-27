import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';
import {openFaceIndex} from './face-index.mjs';
import {MissingPage} from '../../scripts/lib/globe-analytic-topology.mjs';
import {librarySharedCheckout,decodeArchiveEntries} from './library-context.mjs';
import {worldFaceRoot,readGlobeFaces} from '../../scripts/lib/globe-territorial-faces.mjs';

import {readGlobeOutlines} from '../../scripts/lib/globe-analytic-outlines.mjs';

import {carryUniformEdits,faceWorkspace,indexedWorkspaceData} from './face-workspace.mjs';

const cwd=librarySharedCheckout(),sessions=new Map();
const sha=b=>createHash('sha256').update(b).digest('hex');
function edition(base,publish){
 const source=openFaceIndex(cwd,base);
 const {index,manifest}=source;
 let data,workspace,applied=[],appliedRanges=[],prior;
 if(publish){
  prior=decodeArchiveEntries(cwd,new Map(Object.entries(index)),base,{fetch:true});
  data=readGlobeOutlines(p=>prior.get(p),worldFaceRoot);
 }
function hits(points,box){
  if(!box)return true;
  for(let i=1;i<points.length;i++){
    const [a,b]=points[i-1].xy,[c,d]=points[i].xy;
    if(Math.min(a,c)<=box[2]&&Math.max(a,c)>=box[0]&&Math.min(b,d)<=box[3]&&Math.max(b,d)>=box[1])return true;
  }
  return false;
}
async function handle(q){
  if(q.action==='publishedStamps')return (manifest.history?.edits??[]).map(e=>e.stamp);
  if(q.action==='geometry')return source.original(q.ref,q.hash);
  if(q.action==='stats')return source.stats();
  if(q.action==='prepare'&&!publish)throw Error('Separate snapshot required');
  const edits=q.edits??[];
  if(applied.some((stamp,i)=>edits[i]?.stamp!==stamp)){
    workspace=null;applied=[];appliedRanges=[];
    data=null;
  }
  const w=workspace??=faceWorkspace(data??=indexedWorkspaceData(source.open()));
  for(const record of edits.slice(applied.length)){
    appliedRanges.push(w.edit(record.request,true).ranges);
    applied.push(record.stamp);
  }
  const {date,id,box}=q;
  switch(q.action){
    case 'comparisonVertices':{
      // Keep distinct rational preimages even when they display at one XY.
      // Only the selected outline and its dated neighbours need inspection.
      return q.ids.map(owner=>{
        const points=new Set();
        for(const path of w.segments(date,owner).values())for(const p of path)
          if(!box||p.xy[0]>=box[0]&&p.xy[0]<=box[2]&&p.xy[1]>=box[1]&&p.xy[1]<=box[3])points.add(p);
        return [owner,Array.from(points,p=>[p.xy,p.raw])];
      });
    }
    case 'drafts':return q.ids.map(id=>[id,w.geometry(date,id,q),w.effective(date,id)]);
    case 'draft':return w.geometry(date,id);
    case 'draftTerritories':{
      return edits.at(-1).request.territories.map(({start,id,sourceFace})=>{
        if(sourceFace!==undefined)return w.faceGeometry(start,[sourceFace]);
        return w.geometry(start,id,q);
      });
    }
    case 'near':return [...w.segments(date,id)].filter(([,points])=>hits(points,box))
      .map(([run,points])=>[run,points.map(p=>p.xy)]);
    case 'runPath':
    case 'runSource':{
      const points=w.segments(date,id,q.run).get(q.run);
      if(!points)throw Error('Inactive boundary');
      if(q.action==='runPath')return points.map(p=>p.xy);
      return {sourceSha256:sha(JSON.stringify(points.map(p=>p.raw))),count:points.length};
    }
    case 'faces':{
      const active=w.active(date,id),faces=[];
      for(const [face,chain] of active)if(chain.includes(id)){
        if(q.point){
          const [x,y]=q.point;
          let l=Infinity,b=Infinity,r=-Infinity,t=-Infinity;
          for(const n of w.sides.get(face)){
            if(w.history.changes.has(n)){l=b=-Infinity;r=t=Infinity;break;}
            const arc=w.arcs.get(n);
            const v=arc.variants.find(row=>row.from<=date&&date<=row.to)??arc;
            l=Math.min(l,v.box[0]);b=Math.min(b,v.box[1]);r=Math.max(r,v.box[2]);t=Math.max(t,v.box[3]);
          }
          if(x<l||x>r||y<b||y>t)continue;
        }
        const paths=w.sides.get(face).map(n=>w.arcPath(n,date).map(p=>p.xy));
        faces.push({face,owner:chain.at(-1),paths,...w.owners.get(face).find(r=>r.from<=date&&date<=r.to)});
      }
      return {faces,members:w.members(date)};
    }
    case 'preview':{
      const result=w.edit(q.request);
      if(!result.run){
        const request=q.request;
        if(request.face!=null){
          result.boundary=w.dependencyHash({...request,sourceFace:request.face});
        }else if(request.territories||request.bindings){
          result.inputs=(request.territories??request.bindings).map(w.dependencyHash);
        }
        return result;
      }
      const section=w.path(result.run).slice(q.request.start,q.request.end+1).map(p=>p.raw);
      result.source=sha(JSON.stringify(section));
      result.reversedSource=sha(JSON.stringify(section.reverse()));
      if(result.sourceSubdivisionProof?.exactDirectedLineConserved===true)return {...result,neighbours:[]};
      const neighbours=[];
      for(const [arc,rows] of w.nearby(box)){
        const {left,right}=w.arcs.get(arc);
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
      const history={base,previous:sha(prior.get(worldFaceRoot+'manifest.json')),
        edits:edits.map(({request,stamp,approval,reason,ranges})=>({request,stamp,approval,reason,ranges}))};
      let files;
      if(edits.every(e=>e.request.outlineRepairs)){
        const outlineRepairs=Object.assign({},manifest.outlineRepairs,...edits.map(e=>e.request.outlineRepairs));
        files=new Map(prior);
        files.set(worldFaceRoot+'manifest.json',Buffer.from(JSON.stringify({...manifest,history,outlineRepairs})));
        carryUniformEdits(data,{files},history);
      }else files=w.encode(history).files;
      // Exterior edits retain the core face. Only bilateral restorations
      // create standalone restored faces for this additional check.
      if(edits.some(e=>e.request.restore&&!e.request.restore.exterior)){
        const restored=readGlobeFaces(p=>files.get(p));
        for(const [face,rows] of restored.owners)if(!data.owners.has(face)){
          for(const {from} of rows)restored.feature(face,from).geometry;
        }
      }
      const changed=new Map([...files].filter(([p,b])=>index[p]?.sha256!==sha(b)));
      const removalReceipts=new Map([...prior.keys()].filter(p=>!files.has(p)).map(path=>[path,{path,sha256:index[path].sha256}]));
      const batches=edits.map(e=>e.request).filter(r=>r.territories);
      // A selection retires only faces whose full owner chain was checked and
      // reported by the workspace. Arc patches can also affect other owners.
      const scoped=edits.every(({request},i)=>appliedRanges[i]?.length&&appliedRanges[i].every(r=>r.owners?.length)&&
        (request.run||request.relink||request.outlineRepairs||request.restore?.exterior||
          (request.territories?.length&&request.territories.every(t=>t.sourceFace&&
            Object.keys(t).every(k=>['id','start','end','geometry','sourceFace','before','after','peerArcs'].includes(k))&&
            data.owners.get(t.sourceFace)?.every(r=>r.ids.length===1&&r.ids[0]===t.id)&&
            appliedRanges[i].some(r=>r.face===t.sourceFace&&r.start===t.start&&r.end===t.end)))||
          request.territories?.every(t=>
          t.retainComponents||(t.selection&&!t.selection.patches?.length)))&&
        !request.seams?.length&&!request.definitions?.length);
      const joining=edits.every(({request})=>request.territories?.length&&
        request.territories.every(t=>t.predecessor)&&!request.seams?.length&&
        (request.definitions??[]).every(d=>d.names&&d.id===request.territories[0].id));
      const extending=edits.every(({request})=>request.territories?.length&&
        request.territories.every(t=>t.reuseNext===true)&&!request.seams?.length&&
        request.definitions?.length===request.territories.length&&request.territories.every(t=>
          request.definitions.some(d=>d.prepend&&d.id===t.id&&d.start===t.start&&d.end===t.end)));
      const scope=scoped||joining||extending?new Set(appliedRanges.flatMap(rows=>rows.flatMap(r=>r.owners))):null;
      if(joining){
        const old=new Set(batches.map(b=>b.territories[0].predecessor));
        for(const id of old)scope.add(id);
        for(const batch of data.decisions?.batches??[])for(const {claims} of batch.decisions)
          if(claims.some(id=>old.has(id)))for(const id of claims)scope.add(id);
      }
      const result=await prepareFaceCatalog({base,changed,edition:files,removalReceipts,batches,scope});
      return {revision:result.revision,count:result.files.length};
    }
    default:throw Error('Unknown topology request');
  }
}
 let sequence=[];
 const run=async q=>{
  const count=q.offset??0;
  if(count>sequence.length||count&&sequence[count-1].stamp!==q.previous)throw Error('Missing edit prefix');
  if(q.edits)sequence=sequence.slice(0,count).concat(q.edits);
  const full=q.edits?{...q,edits:sequence}:q;
  try{return await handle(full);}
  catch(error){
   if(!(error instanceof MissingPage)||publish)throw error;
   workspace=data=null;applied=[];appliedRanges=[];
   source.open(true);
   return handle(full);
  }
 };
 return Object.assign(run,{close:source.close});
}
function drop(base){
 sessions.get(base)?.close();
 sessions.delete(base);
}
async function request(q){
 const base=q.revision??process.argv[2];
 if(q.action==='prepare')return edition(base,true)(q);
 const handle=sessions.get(base)??edition(base,false);
 sessions.delete(base);
 sessions.set(base,handle);
 if(sessions.size>3)drop(sessions.keys().next().value);
 try{return await handle(q);}
 catch(error){drop(base);throw error;}
}
for await(const line of createInterface({input:process.stdin})){
  try{process.stdout.write(JSON.stringify({result:await request(JSON.parse(line))})+'\n');}
  catch(error){process.stdout.write(JSON.stringify({error:error.message})+'\n');}
}
