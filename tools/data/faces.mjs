import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,readFileSync,mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {inflateSync} from 'node:zlib';
import {libraryConfig,librarySharedCheckout,decodeArchiveEntries} from './library-context.mjs';
import {createBuiltinGeometryReader} from './builtin-geometry-bytes.mjs';
import {builtinGeometryFiles} from '../../src/data/builtin-country-files.js';
import {readGlobeFaces,worldFaceRoot,sovietFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';
import {sharedArcRuns} from '../../scripts/lib/globe-shared-arcs.mjs';
import {facePeriods,lastDay,startDay,uncontestedFaceIntervals,splitFaceBinding} from '../../scripts/lib/globe-face-periods.mjs';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {lsibFile,verifyCaspianSource,correctCaspian,caspianCorrection} from './lsib-caspian.mjs';
import {adjudicate,occupationSource} from './face-decisions.mjs';

const [action,...args]=process.argv.slice(2);
const dates=args.includes('--hold-dates');
const hold=dates||args.includes('--hold-conflicts'),ids=args.filter(id=>!['--hold-conflicts','--hold-dates'].includes(id));
const shared=librarySharedCheckout(),base=libraryConfig().revision;
const dir='assets/data/builtin-world/generated/v1/';
const show=file=>JSON.parse(execFileSync('git',['show',base+':'+file],{cwd:shared,maxBuffer:128<<20}));
const index=show(dir+'index.json');
const rows=index.readIndex.records.geometryBindings;
const legacy=rows.filter(r=>!r.geometryRef.id.startsWith('territorial-face:'));
const inventory={base,remaining:legacy.length,owners:new Set(legacy.map(r=>r.objectRef.id)).size,converted:rows.length-legacy.length};
if(action==='align-borders'||action==='review-borders'){
  if(ids.length)throw Error('Alignment uses the pinned decision ledger');
  const {sharedBorderDecisions}=await import('./shared-border-decisions.mjs');
  const {prepareFaceEdition}=await import('./library-store.mjs');
  const archive=show('archive/index.json').files;
  const files=decodeArchiveEntries(shared,new Map(Object.entries(archive)
    .filter(([p])=>p.startsWith(worldFaceRoot))),base,{fetch:true});
  const data=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const manifest=JSON.parse(files.get(worldFaceRoot+'manifest.json'));
  const decisions=action==='review-borders'
    ?(await import('./workbench-decisions.mjs')).workbenchDecisions(data,base,JSON.parse(readFileSync(0,'utf8')))
    :sharedBorderDecisions(data,base);
  const key=(id,from)=>id+':'+from;
  const changes=new Map(decisions.map(d=>[key(d.face,d.from),d]));
  if(!changes.size){
    console.log({base,unchanged:true});
    process.exit(0);
  }
  if(data.unified)throw Error('Expected the pinned world ownership journal');
  const write=(name,value)=>{
    const bytes=Buffer.from(JSON.stringify(value));
    files.set(worldFaceRoot+name,bytes);
    return createHash('sha256').update(bytes).digest('hex');
  };
  for(const batch of data.decisions.batches)
    batch.decisions=batch.decisions.map(d=>changes.get(key(d.face,d.from))??d);
  manifest.decisions=write('decisions.json',data.decisions);
  for(const chunk of manifest.chunks.owner){
    const entries=JSON.parse(files.get(worldFaceRoot+chunk.file));
    let dirty=false;
    for(const row of entries){
      const decision=changes.get(key(row[0],row[1]));
      if(!decision)continue;
      if(row[2]!==decision.to||JSON.parse(row[3]).length)throw Error('Stale face decision');
      row[3]=JSON.stringify(decision.ids);
      dirty=true;
    }
    if(dirty)chunk.sha256=write(chunk.file,entries);
  }
  const receipt=[base,manifest.chunks,manifest.decisions,manifest.shared];
  manifest.approvals.push(createHash('sha256').update(JSON.stringify(receipt)).digest('hex'));
  manifest.generation=manifest.approvals.length;
  write('manifest.json',manifest);
  const result=await prepareFaceEdition({base,files});
  console.log({base,candidate:result.revision,changes:changes.size});
  process.exit(0);
}
if(action==='unify'){
  if(ids.length||legacy.length)throw Error('Unification requires a complete territorial face catalog');
  const {encodeFaceTopology}=await import('./face-topology.mjs');
  const {prepareFaceCatalog}=await import('./library-store.mjs');
  const {isDeepStrictEqual}=await import('node:util');
  const archive=show('archive/index.json').files;
  const sources=[sovietFaceRoot,worldFaceRoot];
  const prior=decodeArchiveEntries(shared,new Map(Object.entries(archive)
    .filter(([p])=>sources.some(root=>p.startsWith(root)))),base,{fetch:true});
  if(JSON.parse(prior.get(worldFaceRoot+'manifest.json')).schemaVersion===2){
    console.log({base,unchanged:true});
    process.exit(0);
  }
  const history={base,sources:sources.map(root=>{
    const {generation,fingerprint,approvals}=JSON.parse(prior.get(root+'manifest.json'));
    return {name:root.split('/').at(-2),generation,fingerprint,approvals};
  })};
  const data=readGlobeFaces(p=>prior.get(p),undefined,true);
  const {files,stats}=encodeFaceTopology(data,history);
  const next=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  if(!isDeepStrictEqual(next.owners,data.owners)||!isDeepStrictEqual(next.periods,data.periods)||
     !isDeepStrictEqual(next.decisions,data.decisions)||next.arcs.size!==data.arcs.size)
    throw Error('Territorial ownership changed during unification');
  for(const [id,{left,right}] of data.arcs){
    const a=next.arcs.get(id);
    if(a?.left!==left||a.right!==right)throw Error('Changed territorial adjacency '+id);
    for(const day of [undefined,...(data.alternates.get(id)??[]).map(v=>v.from)]){
      const points=source=>JSON.stringify(source.arcPath(id,day).map(p=>p.raw));
      if(points(next)!==points(data))throw Error('Changed territorial coordinates '+id);
    }
  }
  const removalReceipts=new Map();
  for(const [path,entry] of Object.entries(archive)){
    if(prior.has(path)&&!files.has(path)||path.startsWith(dir)&&
       /^(geometries|geometry-recipes|boundary-arcs)\//.test(path.slice(dir.length)))
      removalReceipts.set(path,{path,sha256:entry.sha256});
  }
  const result=await prepareFaceCatalog({base,changed:files,removalReceipts});
  console.log({base,candidate:result.revision,...stats});
  process.exit(0);
}
if(action==='decisions'){
  const files=show('archive/index.json').files;
  const read=file=>{
    const path=worldFaceRoot+file;
    return decodeArchiveEntries(shared,new Map([[path,files[path]]]),base,{fetch:true}).get(path);
  };
  const manifest=JSON.parse(read('manifest.json')),batches=[];
  if(manifest.decisions){
    const raw=read('decisions.json');
    if(createHash('sha256').update(raw).digest('hex')!==manifest.decisions)throw Error('Decision digest mismatch');
    for(const batch of JSON.parse(raw).batches){
      const groups=new Map();
      for(const {face,claims,ids:controllers,reason,from,to} of batch.decisions){
        if(!ids.every(id=>claims.includes(id)))continue;
        const key=JSON.stringify([claims,controllers,reason,from,to]);
        if(!groups.has(key))groups.set(key,{claims,controllers,reason,from,to,faces:[]});
        groups.get(key).faces.push(face);
      }
      if(groups.size)batches.push({sourceRevision:batch.base,groups:[...groups.values()]});
    }
  }
  const caspian=ids.every(id=>['KAZ','TKM'].includes(id))?manifest.caspian:undefined;
  console.log(JSON.stringify({base,caspian,batches}));
  process.exit(0);
}
if(action==='publish'){
  if(ids.length!==1||!/^([a-f0-9]{40})$/.test(ids[0]))throw Error('Expected one candidate revision');
  const {facePublicationPaths,publishLibraryRuntime}=await import('./library-store.mjs');
  const sourceRevision=ids[0],prefixes=facePublicationPaths(base,sourceRevision);
  const result=publishLibraryRuntime({prefixes,sourceRevision,expectedRemote:base,branch:'work/active',connectViewer:true});
  console.log({data:result.revision,app:result.viewerRevision,added:result.paths.length,removed:result.removed.length});
  process.exit(0);
}
if(action==='inventory'){
  const active=new Set(rows.map(r=>JSON.stringify([r.geometryRef.id,r.geometryRef.version])));
  const remaining=index.entities.filter(e=>!ids.length||ids.includes(e.entityId)).flatMap(e=>{
    const sourceOnly=e.geometryRefs.filter(r=>!r.id.startsWith('territorial-face:')&&!active.has(JSON.stringify([r.id,r.version])));
    const periods=legacy.filter(r=>r.objectRef.id===e.entityId).map(r=>[r.validFrom,r.validTo,r.id]);
    return periods.length||sourceOnly.length?[{id:e.entityId,periods,sourceOnly}]:[];
  });
  console.log(JSON.stringify({...inventory,entities:remaining}));
  process.exit(0);
}
if(action==='review'){
  const [digest,...owners]=ids;
  if(!/^[a-f0-9]{64}$/.test(digest)||!owners.length)throw Error('Expected review REPORT_HASH OWNER ...');
  const folder='.library-data/face-cache/';
  const report=JSON.parse(readFileSync(folder+digest+'.conflicts.json'));
  const {details,...header}=report;
  if(createHash('sha256').update(JSON.stringify(header)).digest('hex')!==digest||
     !/^[a-f0-9]{64}$/.test(report.subdivision))throw Error('Invalid conflict checkpoint');
  const selected=details.filter(([,from,to,parties])=>owners.every(id=>parties.includes(id))&&
    parties.every(id=>legacy.some(r=>r.objectRef.id===id&&startDay(r.validFrom)<=to&&from<=(r.validTo??lastDay))));
  const faces=new Set(selected.map(r=>r[0]));
  const arcs=[];
  if(faces.size){
    const source=JSON.parse(readFileSync(folder+report.subdivision+'.json'));
    if(JSON.stringify(source.conflicts)!==JSON.stringify(details))throw Error('Mismatched conflict geometry');
    for(const [id,left,right,path] of source.arc)if(faces.has(left)||faces.has(right))
      arcs.push([id,left,right,JSON.parse(inflateSync(Buffer.from(path,'base64')))]);
  }
  console.log(JSON.stringify({base,evidenceBase:report.base,owners,selected,arcs}));
  process.exit(0);
}
if(action==='status'){
  console.log(inventory);
  process.exit(0);
}
const linking=action==='link',resolving=['resolve','apply'].includes(action);
if(resolving&&!legacy.length&&!ids.length){
  console.log({...inventory,unchanged:true});
  process.exit(0);
}
if(linking?ids.length:!resolving&&(!['verify','conflicts','migrate','resume'].includes(action)||!ids.length))throw Error('Expected link or verify|conflicts|migrate|resume OWNER ...');
if(resolving&&!ids.length)ids.push(...new Set(legacy.map(r=>r.objectRef.id)));
const scope=process.env.FACES_SCOPE??'all';
if(!['all','modern','history'].includes(scope))throw Error('Expected FACES_SCOPE=all|modern|history');
const groups=[[]],seen=new Set();
for(const id of ids){
  if(id==='--next'){groups.push([]);continue;}
  if(seen.has(id))throw Error('Repeated owner '+id);
  seen.add(id);groups.at(-1).push(id);
}
const archive=show('archive/index.json').files;
if(action==='apply'&&(hold||groups.length!==1))throw Error('Apply a single joint subdivision without hold flags');
const assets=new Map(index.geometryAssets.map(a=>[JSON.stringify([a.id,a.version]),a]));
const asset=r=>assets.get(JSON.stringify([r.geometryRef.id,r.geometryRef.version]));
const corrections=new Map();
if(resolving&&ids.some(id=>['KAZ','TKM'].includes(id))){
  const targets=legacy.filter(r=>['KAZ','TKM'].includes(r.objectRef.id));
  if(scope!=='all'||targets.length!==4||!['KAZ','TKM'].every(id=>ids.includes(id)))throw Error('Expected both LSIB neighbours and both dates');
  verifyCaspianSource(decodeArchiveEntries(shared,new Map([[lsibFile,archive[lsibFile]]]),base,{fetch:true}).get(lsibFile));
  const sources=decodeArchiveEntries(shared,new Map(targets.flatMap(r=>builtinGeometryFiles(asset(r)).map(({file})=>[file,archive[dir+file]]))),base,{fetch:true});
  const decode=createBuiltinGeometryReader(file=>sources.get(file));
  for(const r of targets){
    const shape=correctCaspian(JSON.parse(decode(asset(r))),r.objectRef.id,asset(r).contentSha256,!r.validTo);
    corrections.set(r,Buffer.from(JSON.stringify(shape)));
  }
}
const describe=r=>({owner:r.objectRef.id,from:startDay(r.validFrom),to:r.validTo??lastDay,
  parents:index.readIndex.records.parentRelations.filter(p=>p.objectRef.id===r.objectRef.id&&p.parentId)
    .map(p=>[startDay(p.validFrom),p.validTo??lastDay,p.parentId]),bytes:corrections.get(r)?.length??asset(r).decodedBytes,
    digest:corrections.has(r)?createHash('sha256').update(corrections.get(r)).digest('hex'):asset(r).contentSha256});
const python=process.env.PYTHON||'python';
const kernel=fileURLToPath(new URL('./world-faces.py',import.meta.url));
const cacheKey=input=>createHash('sha256').update(readFileSync(kernel)).update(JSON.stringify(input)).digest('hex');
async function compile(selected,input){
  const key=cacheKey(input);
  const folder='.library-data/face-cache',checkpoint=folder+'/'+key+'.json';
  if(existsSync(checkpoint))return JSON.parse(readFileSync(checkpoint));
  const entries=new Map(selected.flatMap(r=>builtinGeometryFiles(asset(r)).map(({file})=>[file,archive[dir+file]])));
  const bytes=decodeArchiveEntries(shared,entries,base,{fetch:true});
  const decode=createBuiltinGeometryReader(file=>bytes.get(file));
  const child=spawn(python,[kernel],{stdio:['pipe','pipe','inherit'],windowsHide:true});
  const done=once(child,'close'),parts=[];
  child.stdout.on('data',part=>parts.push(part));
  child.stdin.on('error',()=>child.kill());
  try{
    child.stdin.write(JSON.stringify(input)+'\n');
    for(const row of selected)if(!child.stdin.write(corrections.get(row)??decode(asset(row))))await once(child.stdin,'drain');
    child.stdin.end();
    if((await done)[0]!==0)throw Error('Face subdivision failed');
  }finally{if(child.exitCode===null)child.kill();}
  const raw=Buffer.concat(parts),result=JSON.parse(raw);
  mkdirSync(folder,{recursive:true});
  writeFileSync(checkpoint+'.'+process.pid,raw);
  renameSync(checkpoint+'.'+process.pid,checkpoint);
  return result;
}
const output={arc:[],owner:[],conflicts:[]},input=[],decisions=[];
const held=new Set();
let high=1000000000;
for(const group of linking?[]:groups){
  const selected=legacy.filter(r=>group.includes(r.objectRef.id)&&(scope==='all'||(scope==='history')===!!r.validTo));
  if(!group.length||group.some(id=>!selected.some(r=>r.objectRef.id===id)))throw Error('Unknown or converted owner');
  let records=selected.map(describe),part=await compile(selected,records);
  if(resolving&&part.conflicts.length){
    if(groups.length!==1||hold)throw Error('Resolution requires one joint subdivision');
    const source=decodeArchiveEntries(shared,new Map([[occupationSource,archive[occupationSource]]]),base,{fetch:true});
    decisions.push(...adjudicate(part,index,JSON.parse(source.get(occupationSource))));
    part.conflicts=[];
    console.log('Decisions',Object.fromEntries(Object.entries(Object.groupBy(decisions,d=>d.reason)).map(([k,v])=>[k,v.length])));
  }
  if(part.conflicts.length){
    const summary=new Map(),blocked=new Set();
    for(const [,from,to,owners] of part.conflicts){
      const name=JSON.stringify([from,to,owners]);
      if(!summary.has(name))summary.set(name,{from,to,owners,faces:0});
      summary.get(name).faces++;
      records.forEach((r,i)=>{
        if(owners.includes(r.owner)&&r.from<=to&&from<=r.to)blocked.add(i);
      });
    }
    const report={base,scope,group,subdivision:cacheKey(records),conflicts:[...summary.values()],records:[...blocked].map(i=>selected[i].id)};
    const file='.library-data/face-cache/'+createHash('sha256').update(JSON.stringify(report)).digest('hex')+'.conflicts.json';
    writeFileSync(file,JSON.stringify({...report,details:part.conflicts}));
    if(!hold||action==='conflicts'){
      output.conflicts.push({file,...report});continue;
    }
    for(const id of report.records)held.add(id);
    console.log({file,held:blocked.size});
    const clean=[],retained=[];
    for(const [i,record] of records.entries()){
      const parts=!blocked.has(i)?[record]:dates?uncontestedFaceIntervals(record,report.conflicts):[];
      for(const part of parts){clean.push(selected[i]);retained.push(part);}
    }
    if(!clean.length)continue;
    records=retained;
    part=await compile(clean,records);
    if(part.conflicts.length)throw Error('Unresolved conflicts in retained periods');
  }
  const shift=high-1000000000;
  for(const row of part.owner){
    row[0]+=shift;high=Math.max(high,row[0]);output.owner.push(row);
  }
  for(const row of part.arc){
    for(let i=0;i<3;i++)if(row[i])row[i]+=shift;
    high=Math.max(high,row[0]);output.arc.push(row);
  }
  input.push(...records);
}
if(output.conflicts.length){
  console.log(JSON.stringify({base,conflicts:output.conflicts}));
  process.exitCode=2;
}else if(action==='conflicts')console.log({base,conflicts:[]});
else{
  if(!linking&&!input.length)throw Error('All selected periods require review');
  const hash=b=>createHash('sha256').update(b).digest('hex');
  const files=decodeArchiveEntries(shared,new Map(Object.entries(archive).filter(([path])=>path.startsWith(worldFaceRoot))),base);
  const previous=files.size?JSON.parse(files.get(worldFaceRoot+'manifest.json')):null;
  const chunks=previous?.chunks??{owner:[],arc:[]};
  if(previous&&!linking){
    const prior=readGlobeFaces(path=>files.get(path),worldFaceRoot);
    let offset=0;
    for(const id of prior.arcs.keys())offset=Math.max(offset,id-1000000000);
    for(const id of prior.owners.keys())offset=Math.max(offset,id-1000000000);
    for(const row of output.owner)row[0]+=offset;
    for(const d of decisions)d.face+=offset;
    for(const row of output.arc)for(let i=0;i<3;i++)if(row[i])row[i]+=offset;
  }
  files.delete(worldFaceRoot+'shared.json');
  for(const kind of ['owner','arc']){
    const first=chunks[kind].length;
    for(let i=0;i<output[kind].length;i+=4096){
      const part=output[kind].slice(i,i+4096);
      const file=kind+'/'+String(first+i/4096).padStart(5,'0')+'.json';
      const buffer=Buffer.from(JSON.stringify(part));
      chunks[kind].push({file,count:part.length,sha256:hash(buffer)});
      files.set(worldFaceRoot+file,buffer);
    }
  }
  const manifest={schemaVersion:1,parent:'world',generation:0,approvals:[],variants:null,chunks,fingerprint:hash(JSON.stringify(chunks))};
  if(previous?.decisions)manifest.decisions=previous.decisions;
  if(decisions.length){
    const path=worldFaceRoot+'decisions.json';
    const ledger=files.has(path)?JSON.parse(files.get(path)):{schemaVersion:1,batches:[]};
    ledger.batches.push({base,source:occupationSource,sha256:archive[occupationSource].sha256,records:input,decisions});
    const bytes=Buffer.from(JSON.stringify(ledger));
    files.set(path,bytes);manifest.decisions=hash(bytes);
  }
  if(corrections.size||previous?.caspian)manifest.caspian=corrections.size?caspianCorrection:previous.caspian;
  if(previous){
    manifest.fingerprint=previous.fingerprint;
    manifest.approvals=[...previous.approvals,hash(JSON.stringify(chunks))];
    manifest.generation=manifest.approvals.length;
    manifest.variants=previous.variants;
  }
  files.set(worldFaceRoot+'manifest.json',Buffer.from(JSON.stringify(manifest)));
  const data=readGlobeFaces(path=>files.get(path),worldFaceRoot);
  const periods=facePeriods(data),{outline}=createFaceOutlines(data);
  for(const {owner,from,to} of input){
    const selected=periods.get(owner)?.filter(p=>p.from<=to&&p.to>=from)??[];
    if(!selected.length||selected[0].from>from||selected.at(-1).to<to||
      splitFaceBinding({validFrom:from,validTo:to},selected).some(r=>!r.geometryRef))
      throw Error('Missing coverage '+owner+' '+from);
    for(const p of selected)outline({faces:p.faces,day:p.from});
  }
  for(const id of new Set(output.owner.map(row=>row[0])))data.feature(id,data.owners.get(id)[0].from).geometry;
  console.log({base,owners:new Set(input.map(r=>r.owner)).size,bindings:input.length,held:held.size,faces:data.owners.size,arcs:data.arcs.size});
  if(linking||action==='apply'||action==='migrate'||action==='resume'){
    const soviet=decodeArchiveEntries(shared,new Map(Object.entries(archive).filter(([path])=>path.startsWith(sovietFaceRoot))),base);
    const combined=readGlobeFaces(path=>files.get(path)??soviet.get(path),undefined,true);
    const sharedBytes=Buffer.from(JSON.stringify({revision:combined.arcRevision,...sharedArcRuns(combined)}));
    manifest.shared=hash(sharedBytes);
    if(linking&&previous?.shared===manifest.shared){
      console.log({base,unchanged:true});
      process.exit(0);
    }
    if(manifest.generation)manifest.approvals[manifest.generation-1]=hash(JSON.stringify([chunks,manifest.shared,manifest.decisions,manifest.caspian]));
    files.set(worldFaceRoot+'shared.json',sharedBytes);
    files.set(worldFaceRoot+'manifest.json',Buffer.from(JSON.stringify(manifest)));

    const {prepareFaceEdition}=await import('./library-store.mjs');
    const result=await prepareFaceEdition({base,files});
    console.log({candidate:result.revision});
  }
}
