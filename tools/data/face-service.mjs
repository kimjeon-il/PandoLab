import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {openFaceIndex} from './face-index.mjs';
import {canonicalSourcePair,sourcePairKey} from './face-source-interpolation.mjs';
import {MissingPage,storeFaceIndex} from '../../scripts/lib/globe-analytic-topology.mjs';
import {analyticBandGrid} from '../../scripts/lib/globe-analytic-build.mjs';
import {librarySharedCheckout} from './library-context.mjs';
import {worldFaceRoot,readGlobeFaces} from '../../scripts/lib/globe-territorial-faces.mjs';

import {indexedOutlineData,readGlobeOutlines} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {encodeBoundaryTopology,planVertexNormalization} from './face-topology.mjs';

import {carryUniformEdits,faceWorkspace,indexedWorkspaceData} from './face-workspace.mjs';

const sessions=new Map();
const sha=b=>createHash('sha256').update(b).digest('hex');
const manifestPath=worldFaceRoot+'manifest.json';
function changeHistory(base,previous,manifest,edits){
 const history={format:'territory-delta-v1',base,previous,
  edits:edits.map(({request,stamp,operationId,approval,reason,ranges,allocation,lineage})=>({request,stamp,operationId,approval,reason,ranges,allocation,lineage}))};
 history.lineage=[...(manifest.history?.lineage??[]),...edits.flatMap(e=>e.lineage??[])];
 history.numbers={...manifest.history?.numbers};
 for(const {allocation}of edits)if(allocation)for(const [kind,{start,count}]of Object.entries(allocation))
  history.numbers[kind]=Math.max(history.numbers[kind]??0,start+count-1);
 return history;
}

// Only the immutable parent is shared. Bound retention to the last group
// of affected owners in each pinned reader, never an edited workspace.
const parentScopes=new WeakMap();
// Build the catalog from the same checked pages as the interactive reader.
// A review tied to an older outline must not disappear on a changed raw key.
export function boundaryChange(base,source,edits){
 const {manifest,index:receipts}=source;
 if(!manifest.renderIndex||!edits.length||
    !edits.every(e=>e.request?.boundary)&&!edits.every(e=>e.request?.frontier?.exact===true))return;
 const index=source.open(),input=indexedWorkspaceData(index),w=faceWorkspace(input);
 const records=edits.map(e=>{
  if('run' in e.request)throw Error('Reselect the archived boundary by edge number');
  const result=w.edit(e.request,true,e.allocation);
  return {...e,ranges:result.ranges};
 });
 const history=changeHistory(base,receipts[manifestPath].sha256,manifest,records);
 const delta=encodeBoundaryTopology(index,w,history,{deferManifest:true,receipts});
 if(!delta)return;
 const {files,owners:scope}=delta,prior=new Map([[manifestPath,index.read(manifestPath)]]);
 delta.read=index.read;
 delta.source=index;
 delta.prior=manifest;
 const render=storeFaceIndex(files,prior,analyticBandGrid,undefined,{read:index.read,receipts,delta});
 const retained=new Set(render.map(s=>s.file)),removalReceipts=new Map();
 for(const spec of manifest.chunks.render)if(!retained.has(spec.file)){
  const path=worldFaceRoot+spec.file;
  removalReceipts.set(path,{path,sha256:spec.sha256});
 }
 if(manifest.variants&&!delta.manifest.variants){
  const path=worldFaceRoot+'variants.json';
  removalReceipts.set(path,{path,sha256:manifest.variants});
 }
 delta.vertexNumbers=new WeakMap();
 delta.data=indexedOutlineData(delta.index,scope,undefined,delta.vertexNumbers);
 if(manifest.outlineRepairs||manifest.displayCoalescences){
  const key=JSON.stringify([history.previous,[...scope].sort()]);
  let parent=parentScopes.get(index);
  if(parent?.key!==key){
   const numbers=new WeakMap();
   parent={key,numbers,data:indexedOutlineData(index,scope,undefined,numbers)};
   parentScopes.set(index,parent);
  }
  delta.originalVertex=xy=>index.item('vertex',parent.numbers.get(xy));
  delta.revisedVertex=xy=>delta.index.item('vertex',delta.vertexNumbers.get(xy));
  carryUniformEdits(parent.data,delta,history,parent);
  delta.data.displayCoalescences=delta.manifest.displayCoalescences??[];
 }
 delta.data.decisions=input.decisions;
 delta.data.displayMetadata=Object.fromEntries(Object.entries(manifest).filter(([key])=>key.startsWith('display')&&key!=='displayCoalescences'));
 return {base,changed:new Map(files),edition:files,prior,receipts,removalReceipts,scope,delta};
}
function edition(base,publish,source=openFaceIndex(librarySharedCheckout(),base,undefined,{interactive:!publish})){
 const {index,manifest}=source;
 let data,workspace,applied=[],appliedRanges=[],prior,checkpoint=source.drafts?.root;
 const identity=e=>e.journalBody??e.stamp;
 if(publish){
  // The archive already owns unchanged inspection bodies. Resolve their
  // receipts here, without expanding every historical outline on each edit.
  for(const spec of manifest.chunks.render??[]){
   const path=worldFaceRoot+spec.file;
   if(spec.file!=='render/'+spec.content+'.json.gz'||index[path]?.sha256!==spec.sha256)
    throw Error('Unbound stored topology '+spec.content);
  }
  for(const spec of manifest.chunks.presentation??[]){
   const path=worldFaceRoot+spec.file;
   if(spec.file!=='presentation/'+spec.content+'.json.gz'||index[path]?.sha256!==spec.sha256)
    throw Error('Unbound stored inspection '+spec.content);
  }
  prior=new Map([[manifestPath,source.editionReader()(manifestPath)]]);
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
  if(q.action==='reviewVertexNormalization'){
    if(publish||q.edits?.length||q.offset)throw Error('Coordinate review requires the unedited base edition');
    const {review}=planVertexNormalization(source.editionReader());
    return {base,manifest:source.index[manifestPath].sha256,...review};
  }
  if(q.action==='publishedStamps')return (manifest.history?.edits??[]).map(e=>e.stamp);
  if(q.action==='geometry')return source.original(q.ref);
  if(q.action==='stats')return source.stats();
  if(q.action==='reserve')return source.reserve(q.counts,q.operationId);
  if(q.action==='prepare'&&!publish)throw Error('Separate snapshot required');
  const edits=q.edits??[];
  if(publish){
   if(!edits.length&&manifest.renderIndex)return {revision:base};
   const scoped=boundaryChange(base,source,edits);
   if(scoped){
    const {prepareFaceCatalog}=await import('./library-store.mjs');
    const result=await prepareFaceCatalog(scoped);
    return {revision:result.revision,count:result.files.length,incremental:scoped.delta.stats};
   }
   if(edits.some(e=>e.request?.frontier?.exact))
     throw Error('Exact frontier requires separate review of its dependent geometry');
   for(const [p,b] of source.batch(Object.keys(index).filter(p=>p!==manifestPath&&
      !p.startsWith(worldFaceRoot+'render/')&&!p.startsWith(worldFaceRoot+'presentation/'))))prior.set(p,b);
   data=readGlobeOutlines(p=>prior.get(p),worldFaceRoot);
  }
  if(applied.some((stamp,i)=>!edits[i]||identity(edits[i])!==stamp)){
    workspace=null;applied=[];appliedRanges=[];
    data=null;
  }
  const w=workspace??=faceWorkspace(data??=indexedWorkspaceData(source.open()));
  if(!applied.length&&!publish)checkpoint=source.drafts.root;
  for(const record of edits.slice(applied.length)){
    if(!publish&&record.journalBody){
      checkpoint=source.drafts.apply(w,record,checkpoint);
      applied.push(identity(record));
      continue;
    }
    checkpoint=null;
    if('run' in record.request)throw Error('Reselect the archived boundary by edge number');
    const result=w.edit(record.request,true,record.allocation);
    if(publish&&result.lineage)record.lineage=result.lineage;
    // Ownership transfers change both chains, including their ancestors.
    appliedRanges.push(record.request.face!=null?
      [{owners:[...new Set([...result.previous,...result.ids])]}]:result.ranges);
    applied.push(record.stamp);
  }
  const {date,id,box}=q;
  switch(q.action){
    case 'deltaFaces':{
      // A whole face can change hands without redrawing any of its sides.
      const found=new Set(),result=[];
      for(const [arc,rows] of w.nearby(box)){
        const span=rows.find(r=>r.from<=date&&date<=r.to);
        if(!span||!span.refs.some(ref=>hits(w.path(ref),box)))continue;
        const {left,right}=w.arcs.get(arc);
        for(const face of [left,right]){
          if(!face||found.has(face))continue;
          found.add(face);
          const owners=w.owners.get(face),owner=owners?.find(r=>r.from<=date&&date<=r.to);
          if(owner?.ids.length!==1)continue;
          const sides=w.sides.get(face);
          if(!sides.every(n=>w.arcPath(n,date).every(({xy:[x,y]})=>
            box[0]<=x&&x<=box[2]&&box[1]<=y&&y<=box[3])))continue;
          const versions=sides.map(n=>w.history.get(n).find(r=>r.from<=date&&date<=r.to));
          const from=versions.map(v=>v.from).sort().at(-1),to=versions.map(v=>v.to).sort()[0];
          result.push({face,owner:owner.ids[0],from,to,owners,geometry:w.faceGeometry(date,[face])});
        }
      }
      return result;
    }
    case 'boundaryContext':{
      // Find both dated owners of every directed edge, even when an outline
      // crosses several runs. Never infer a neighbour from proximity.
      const key=(a,b)=>sourcePairKey(a)+';'+sourcePairKey(b);
      const edges=new Map();
      for(let i=1;i<q.line.length;i++){
        const a=q.line[i-1],b=q.line[i];
        edges.set(key(a,b),new Set());
        edges.set(key(b,a),new Set());
      }
      for(const [arc,rows] of w.nearby(box)){
        const span=rows.find(row=>row.from<=date&&date<=row.to);
        if(!span||!span.refs.some(ref=>hits(w.path(ref),box)))continue;
        const {left,right}=w.arcs.get(arc);
        const path=w.arcPath(arc,date);
        for(let i=1;i<path.length;i++){
          const a=path[i-1].raw,b=path[i].raw;
          edges.get(key(a,b))?.add(left);
          edges.get(key(b,a))?.add(right);
        }
      }
      const owners=new Map();
      let opposite;
      for(const sides of edges.values()){
        const ids=new Set();
        for(const face of sides){
          if(!face)continue;
          const row=w.owners.get(face)?.find(r=>r.from<=date&&date<=r.to);
          if(!row?.ids.length)continue;
          if(row.ids.length!==1)return null;
          ids.add(row.ids[0]);
        }
        if(ids.size!==1)return null;
        const [owner]=ids;
        if(opposite===owner)return null;
        opposite=opposite?undefined:owner;
        owners.set(owner,(owners.get(owner)??0)+1);
      }
      if(!owners.has(id)||owners.size!==2||[...owners.values()].some(n=>n!==q.line.length-1))return null;
      return [...owners.keys()].map(owner=>[owner,...w.effective(date,owner)]);
    }
    case 'comparisonPaths':
      // Keep the walk and its rational vertices together. Several distinct
      // cuts of a shared side can round to the same display coordinate.
      return Array.from(w.segments(date,id).values(),line=>line.map(p=>p.raw));
    case 'drafts':return q.ids.map(id=>{
      // Prior journal edits can be compact pointers. Only inspect the
      // underlying requests when the active topology has no outline.
      const gap=edits.length&&!w.active(date,id).size&&edits.some(e=>
        source.drafts.hydrate(e).request.territories?.some(t=>t.geometry===null&&t.id===id&&t.start<=date&&t.end>=date));
      return [id,gap?null:w.geometry(date,id,q),w.effective(date,id)];
    });
    case 'draft':return w.geometry(date,id);
    case 'draftFrontier':{
      const {reviews}=edits.at(-1).request.frontier;
      return reviews.map(({id,start,end,source,expected})=>{
        const raw=w.geometry(start,id,{sharedRuns:true,unpatched:true});
        const result=w.geometry(start,id,{sharedRuns:true});
        if(w.effective(start,id)[1]<end||sha(JSON.stringify(raw))!==source||sha(JSON.stringify(result))!==expected)
          throw Error('Frontier projection mismatch '+id+' '+start);
        return result;
      });
    }
    case 'draftTerritories':{
      return edits.at(-1).request.territories.map(({start,id,sourceFace,geometry})=>{
        if(geometry===null&&!w.active(start,id).size)return null;
        if(sourceFace!==undefined)return w.faceGeometry(start,[sourceFace]);
        return w.geometry(start,id,q);
      });
    }
    case 'near':return w.boundaries(date,id).filter(({points})=>hits(points,box))
      .map(({boundary,points})=>[boundary,points.map(p=>q.exact?canonicalSourcePair(p.raw):p.xy)]);
    case 'boundaryPath':{
      const {points}=w.locate(q);
      return points.map(p=>q.exact?canonicalSourcePair(p.raw):p.xy);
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
    case 'bindOutlineRepairs':return w.bindOutlineRepairs(q.plans);
    case 'boundaryRanges':return w.edit(q.request).ranges;
    case 'preview':{
      if('run' in q.request)throw Error('A permanent boundary is required');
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
      const {start,end}=w.locate(q.request);
      const section=w.path(result.run).slice(start,end+1).map(p=>p.raw);
      result.source=sha(JSON.stringify(section));
      result.reversedSource=sha(JSON.stringify(section.reverse()));
      const run=result.run;delete result.run;
      if(result.sourceSubdivisionProof?.exactDirectedLineConserved===true)return {...result,neighbours:[]};
      const neighbours=[];
      for(const [arc,rows] of w.nearby(box)){
        const {left,right}=w.arcs.get(arc);
        for(const row of rows){
          if(!result.ranges.some(r=>r.start<=row.to&&row.from<=r.end&&[left,right].some(f=>
            w.owners.get(f)?.some(h=>h.from<=r.end&&r.start<=h.to&&h.from<=row.to&&row.from<=h.to))))continue;
          for(const ref of row.refs)if(Math.abs(ref)!==run&&hits(w.path(ref),box))
            neighbours.push(w.path(ref).map(p=>p.xy));
        }
      }
      return {...result,neighbours};
    }
    case 'prepare':{
      if(!edits.length&&manifest.renderIndex)return {revision:base};
      const {prepareFaceCatalog}=await import('./library-store.mjs');
      const history=changeHistory(base,sha(prior.get(manifestPath)),manifest,edits);
      let files;
      // The first save can adopt an existing edition without inventing a
      // geographic edit or changing its history, owners or stable IDs.
      if(!edits.length)files=new Map(prior);
      else if(edits.every(e=>e.request.outlineRepairs&&!e.request.retire?.length)){
        const outlineRepairs=Object.assign({},manifest.outlineRepairs,...edits.map(e=>e.request.outlineRepairs));
        files=new Map(prior);
        files.set(worldFaceRoot+'manifest.json',Buffer.from(JSON.stringify({...manifest,history,outlineRepairs})));
        carryUniformEdits(data,{files},history);
      }else files=w.encode(history).files;
      // Exterior edits retain the core face. Only bilateral restorations
      // create standalone restored faces for this additional check.
      const restoredFaces=edits.some(e=>e.request.restore&&!e.request.restore.exterior);
      const affected=new Set(edits.flatMap((e,i)=>[e.request.face,...appliedRanges[i].map(r=>r.face)]).filter(Boolean));
      const touchesReview=row=>row&&typeof row==='object'&&(
        affected.has(row.face)||affected.has(row.sourceFace)||affected.has(row.peer)||
        Object.values(row).some(touchesReview));
      const reviewed=Object.values(data.displayMetadata??{}).some(touchesReview);
      if(restoredFaces||reviewed){
        const restored=readGlobeFaces(p=>files.get(p));
        if(restoredFaces)for(const [face,rows] of restored.owners)if(!data.owners.has(face)){
          for(const {from} of rows)restored.feature(face,from).geometry;
        }
      }
      const render=storeFaceIndex(files,prior,analyticBandGrid,undefined,{read:source.editionReader(),receipts:index});
      const changed=new Map([...files].filter(([p,b])=>index[p]?.sha256!==sha(b)));
      const removalReceipts=new Map([...prior.keys()].filter(p=>!files.has(p)).map(path=>[path,{path,sha256:index[path].sha256}]));
      const current=new Set(render.map(s=>s.file));
      for(const {file,sha256} of manifest.chunks.render??[])if(!current.has(file)){
        const path=worldFaceRoot+file;
        removalReceipts.set(path,{path,sha256});
      }
      if(!edits.length){
        const result=await prepareFaceCatalog({base,changed,edition:files,prior,receipts:index,removalReceipts,indexOnly:true});
        return {revision:result.revision,count:result.files.length};
      }
      const batches=edits.map(e=>e.request).filter(r=>r.territories);
      // A selection retires only faces whose full owner chain was checked and
      // reported by the workspace. Arc patches can also affect other owners.
      const extending=request=>request.territories?.length&&
        request.territories.every(t=>t.reuseNext===true||t.reuseFrom)&&!request.seams?.length&&
        request.definitions?.every(d=>d.members||request.territories.some(t=>
          (d.prepend||t.reuseFrom&&d.code)&&d.id===t.id&&d.start===t.start&&d.end===t.end))&&
        request.territories.every(t=>t.retainComponents||request.definitions.some(d=>t.joinExisting?
          d.members?.includes(t.id):!d.members&&d.id===t.id));
      const scoped=edits.every(({request},i)=>appliedRanges[i]?.length&&appliedRanges[i].every(r=>r.owners?.length)&&(
        // A dated transfer may free an adjacent face and then prepend it
        // to its historical owner in the same transaction.
        extending(request)||
        (request.territories?.length&&request.territories.every(t=>t.historyOnly===true)&&
          request.definitions?.every(d=>d.history&&request.territories.some(t=>t.id===d.id)))||
        (request.territories?.some(t=>t.partitionParent)&&!request.seams?.length&&
          request.territories.every(t=>Object.keys(t).every(k=>['id','start','end','geometry','partitionParent'].includes(k))&&
            appliedRanges[i].some(r=>r.owners.includes(t.id))))||
        // A patch-only batch cannot satisfy the workspace's active-peer
        // replacement rule. Check for ancestor owners and slivers as well.
        (request.territories?.length&&!request.seams?.length&&!request.definitions?.length&&
          request.territories.every(t=>t.sourceFace&&!t.slivers?.length&&
            Object.keys(t).every(k=>['id','start','end','geometry','sourceFace','before','after','peerArcs'].includes(k))&&
            data.owners.get(t.sourceFace)?.every(r=>r.ids.length===1&&r.ids[0]===t.id)&&
            appliedRanges[i].some(r=>r.face===t.sourceFace&&r.start===t.start&&r.end===t.end)))||
        // Plain replacements reject shared ownership in replaceTerritories.
        // New identities and parent-only edits also affect just these descriptors.
        (request.territories?.length&&!request.seams?.length&&
          request.territories.every(t=>(t.geometry||t.geometry===null)&&Object.keys(t).every(k=>['id','start','end','geometry','faceChanges'].includes(k))&&
            (!t.faceChanges||(!t.faceChanges.add?.length&&t.faceChanges.remove?.every(face=>
              appliedRanges[i].some(r=>r.face===face&&r.owners.length===1&&r.owners[0]===t.id))))&&
            appliedRanges[i].some(r=>r.owners.length===1&&r.owners[0]===t.id&&r.start===t.start&&r.end===t.end))&&
          (request.definitions??[]).every(d=>!d.members&&(d.code||d.parentPeriod||d.firstCoverage||d.prepend||
            // A bounded gap or lifetime extension only rewrites its own descriptor.
            (d.fillGap||d.extendFrom)&&request.territories.some(t=>t.id===d.id&&t.geometry&&
              (d.fillGap?t.start===d.start:t.start>d.extendFrom)&&t.end===d.end))&&
            request.territories.some(t=>t.id===d.id)))||
        (request.definitions?.length===1&&request.definitions[0].fillGap&&
          request.territories?.length===1&&request.territories[0].reuseFrom?.id===request.territories[0].id&&
          request.definitions[0].id===request.territories[0].id&&!request.seams?.length)||
        (request.face!=null||request.frontier||request.boundary||request.relink||request.outlineRepairs||request.restore?.exterior||request.territories?.every(t=>
          t.faceChanges||t.retainComponents||(t.selection&&!t.selection.patches?.length)))&&
        !request.seams?.length&&!request.definitions?.length));
      const joining=edits.every(({request})=>request.territories?.length&&
        request.territories.every(t=>t.predecessor)&&!request.seams?.length&&
        (request.definitions??[]).every(d=>d.names&&d.id===request.territories[0].id));
      const scope=scoped||joining?new Set(appliedRanges.flatMap(rows=>rows.flatMap(r=>r.owners))):null;
      if(joining){
        const old=new Set(batches.map(b=>b.territories[0].predecessor));
        for(const id of old)scope.add(id);
        for(const batch of data.decisions?.batches??[])for(const {claims} of batch.decisions)
          if(claims.some(id=>old.has(id)))for(const id of claims)scope.add(id);
      }
      const result=await prepareFaceCatalog({base,changed,edition:files,prior,receipts:index,removalReceipts,batches,scope});
      return {revision:result.revision,count:result.files.length};
    }
    default:throw Error('Unknown topology request');
  }
}
 let sequence=[];
 const run=async q=>{
  const count=q.offset??0;
  if(count>sequence.length||count&&identity(sequence[count-1])!==q.previous)throw Error('Missing edit prefix');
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
let preparedReader;
async function request(q){
 const base=q.revision??process.argv[2];
 if(q.action==='prepare'){
  if(preparedReader?.base!==base){
   preparedReader?.source.close();
   preparedReader=undefined;
   preparedReader={base,source:openFaceIndex(librarySharedCheckout(),base)};
  }
  try{return await edition(base,true,preparedReader.source)(q);}
  catch(error){
   preparedReader.source.close();preparedReader=undefined;
   throw error;
  }
 }
 const handle=sessions.get(base)??edition(base,false);
 sessions.delete(base);
 sessions.set(base,handle);
 if(sessions.size>3)drop(sessions.keys().next().value);
 try{return await handle(q);}
 catch(error){drop(base);throw error;}
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{
  for await(const line of createInterface({input:process.stdin})){
   let q;
   try{
    q=JSON.parse(line);
    const result=await request(q);
    const response=JSON.stringify({result})+'\n';
    if(q.action==='prepare')await new Promise((resolve,reject)=>
     process.stdout.write(response,error=>error?reject(error):resolve()));
    else process.stdout.write(response);
   }catch(error){process.stdout.write(JSON.stringify({error:error.message})+'\n');continue;}
   if(q.action==='prepare'){
    // Keep the durable result independent from a busy passive checkpoint.
    // A checkpoint error cannot revoke an already committed candidate.
    try{preparedReader.source.checkpoint();}
    catch(error){console.error('Territory WAL checkpoint pending:',error);}
   }
  }
 }finally{
  preparedReader?.source.close();
  for(const base of sessions.keys())drop(base);
 }
}
