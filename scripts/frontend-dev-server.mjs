import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {createMapBuildReuse} from './lib/map-build-reuse.mjs';
import {developmentMapDisk} from './lib/development-map-cache.mjs';
import {watch,readFileSync,statSync,realpathSync,existsSync} from 'node:fs';
import {mkdir,writeFile,unlink} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {finishArtifactMaintenance,runningStorageConsumers,storageSettings} from "../tools/data/worktree-storage.mjs";
import {createBranchPreviewServer,previewFileIdentity} from './branch-preview-server.mjs';
import {buildFrontendSnapshot} from './lib/frontend-build.mjs';
import {frontendRoots,frontendTemplates,frontendFragmentRoot} from './lib/frontend-layout.mjs';
import {prepareLibraryData,retireLibraryRuntimeCaches} from "../tools/data/library-runtime.mjs";
import {libraryMaterializedRoot,libraryRuntimeLeasePath} from "../tools/data/library-context.mjs";
import {prepareLibraryWhenAvailable} from './lib/library-preparation-wait.mjs';
import {mapProjectManifestSourcePath} from '../src/data/map-project-manifest.js';

const root=fileURLToPath(new URL('../',import.meta.url));
async function developmentAssets({repository,product,prepared,snapshot,projectId='default-world',developmentMapCache}){
 if(product!=='viewer')throw Error('Only Viewer development assets are supported');
 snapshot??=await buildFrontendSnapshot({root:repository,projectId,developmentMapCache,mapBuildReuse:developmentMapCache?.reuse});
 if(snapshot.dataCommit&&snapshot.dataCommit!==prepared.revision)throw Error('Viewer data pin changed during refresh');
 const assets=new Map();
 for(const path of snapshot.viewerPaths){
  if(snapshot.assets.has(path)){assets.set(path,{bytes:snapshot.assets.get(path).bytes});continue;}
  if(!path.startsWith('assets/data/')||!prepared?.files[path])throw Error('Unowned viewer data resource: '+path);
  const file=realpathSync(resolve(prepared.materialized,path)),stats=statSync(file,{bigint:true});
  if(Number(stats.size)!==prepared.files[path].bytes)throw Error('Pinned viewer data size changed: '+path);
  assets.set(path,{file,identity:previewFileIdentity(stats)});
 }
 return{choices:snapshot.buildMeta?.projectChoices,assets,evidence:{sourceCommit:snapshot.sourceCommit,frontendInputSha256:snapshot.sourceSha256,dataCommit:prepared.revision,product}};
}
export async function startDevelopmentServer({repository=root,product='viewer',port=4173,profile='map-data',projectId='default-world',observe=true,prepareLibrary=prepareLibraryData,buildAssets=developmentAssets}={}){
 repository=resolve(repository);if(product!=='viewer')throw Error('Only the Viewer development server is supported');
 if(profile!=='map-data')throw Error('A development frontend cannot use verification fixtures');
 let preparedPin=null,prepared,current,revision=0,error=null,pending=null,dirty=false,timer;
 let start=performance.now(),cpu=process.cpuUsage();
 const progress=phase=>{
   const now=performance.now(),used=process.cpuUsage(cpu),memory=process.memoryUsage();
   console.info('[viewer]',phase,Math.round(now-start)+'ms since previous',Math.round((used.user+used.system)/1000)+'ms CPU',
     ...['heapUsed','external','rss'].map(key=>key+'='+Math.round(memory[key]/1048576)+'MiB'));
   start=now;cpu=process.cpuUsage();
 };
 const watchers=[],lease=libraryRuntimeLeasePath(repository,product);
 const developmentMapCache={progress,onDemand:true,startups:new Map(),reuse:createMapBuildReuse({local:true,output:resolve(repository,".library-data/development-map/records")}),requested:new Set(),disk:developmentMapDisk(repository,progress)};
 const build=()=>buildAssets({repository,product,prepared,profile,projectId,developmentMapCache});
 const prepare=async()=>{const projectPath=resolve(repository,mapProjectManifestSourcePath(projectId));const next=readFileSync(resolve(repository,'config/library-data.json'),'utf8')+'\n'+(existsSync(projectPath)?readFileSync(projectPath,'utf8'):'');if(next!==preparedPin){prepared=await prepareLibraryWhenAvailable(()=>prepareLibrary({root:repository,projectId,maintenance:false}));preparedPin=next;}};
 await prepare();progress('library ready');current=await build();
 const reloadSource=Buffer.from(`let revision;async function check(){try{const state=await fetch('/__shell/health',{cache:'no-store'}).then(r=>r.json());if(revision!==undefined&&revision!==state.revision){location.reload();return;}revision=state.revision;}catch{}setTimeout(check,1000);}check();`);
 let basePaths,activeStartups;
 const decorate=()=>{
   // A pending or failed refresh must not replace the served history inputs.
   activeStartups=new Map(developmentMapCache.startups);
   basePaths=Array.from(current.assets.keys());
   const html=current.assets.get('index.html').bytes;
   current.assets.set('index.html',{bytes:Buffer.concat([html,Buffer.from('<script type="module" src="/__frontend/reload.js"></script>')])});
   current.assets.set('__frontend/reload.js',{bytes:reloadSource});
 };
 decorate();
 const updateLease=async()=>{await mkdir(dirname(lease),{recursive:true});await writeFile(lease,JSON.stringify({pid:process.pid,root:repository,product,materialized:[libraryMaterializedRoot(repository)]}));};
 async function refresh(){dirty=true;if(pending)return pending;pending=(async()=>{do{dirty=false;try{await prepare();const next=await build();current=next;complete.clear();inFlight.clear();decorate();if(observe)await updateLease();error=null;revision++;}catch(failure){error=failure.message;console.error('Development assets rejected:',error);}}while(dirty);})().finally(()=>{pending=null;});return pending;}
 const inFlight=new Map(), complete=new Map();
 let historyWorker,closed=false,queue=Promise.resolve();
 async function history(project,month,identity,response){
   const startup=activeStartups.get(project);
   if(!startup||startup.identity!==identity||!startup.intervals.includes(month))throw Error('Unknown development map interval');
   const key=identity+'/'+month;
   if(complete.has(key))return complete.get(key);
   const subscribe=job=>{
     job.clients.add(response);
     response.once('close',()=>{
       job.clients.delete(response);
       if(!job.clients.size&&inFlight.get(key)===job){
         inFlight.delete(key);
         job.worker?.terminate().catch(error=>console.error('History cancellation failed',error));
       }
     });
     return job.request;
   };
   if(inFlight.has(key))return subscribe(inFlight.get(key));
   const job={clients:new Set()};
   const owner=current;
   // Serialize expensive builds across tabs. A late response still belongs
   // exclusively to its immutable period and original snapshot.
   const request=queue.then(async()=>{
     if(closed||owner!==current||!job.clients.size)throw Error('Stale development request');
     const worker=new Worker(new URL('./lib/development-history-worker.mjs',import.meta.url),{
       execArgv:[],workerData:{root:repository,projectId,basePaths,dataCommit:owner.evidence.dataCommit,
         historyRequest:{project,month,startups:Object.fromEntries(activeStartups)}}});
     job.worker=historyWorker=worker;
     try{
       const result=await Promise.race([once(worker,'message'),once(worker,'exit').then(()=>{throw Error('History generation superseded');})]);
       if(closed||owner!==current||worker!==historyWorker||!job.clients.size)throw Error('Stale history result');
       const [{catalog,assets,stats}]=result;
       for(const [path,bytes] of assets)if(!owner.assets.has(path))owner.assets.set(path,{bytes:Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)});
       complete.set(key,catalog);
       console.info('[history]',month,stats.operations);
       return catalog;
     }finally{if(worker===historyWorker)historyWorker=null;await worker.terminate();}
   }).finally(()=>{if(inFlight.get(key)===job)inFlight.delete(key);});
   queue=request.then(()=>{},()=>{});
   job.request=request;
   inFlight.set(key,job);
   return subscribe(job);
 }
 const server=createBranchPreviewServer(repository,{reports:false,assets:()=>current.assets,handleRequest(request,response,pathname){
  if(pathname==='/__frontend/history'){
    const q=new URL(request.url,'http://localhost').searchParams;
    history(q.get('project'),q.get('month'),q.get('identity'),response).then(catalog=>{
      if(response.destroyed)return;
      response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(catalog));
    }).catch(cause=>{if(response.destroyed)return;console.error(cause);response.writeHead(503).end(cause.message);});
    return true;
  }
  if(pathname==='/'||pathname==='/index.html'){
    const id=new URL(request.url,'http://localhost').searchParams.get('project');
    if(id&&id!==projectId&&current.choices?.some(row=>row.projectId===id&&!row.spec)){
      let preparation=pending;
      if(!developmentMapCache.requested.has(id)){
        developmentMapCache.requested.add(id);
        preparation=refresh();
      }
      Promise.resolve(preparation).then(()=>{
        if(!current.choices?.some(row=>row.projectId===id&&row.spec))throw Error(error||'Project unavailable');
        response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}).end(request.method==='HEAD'?undefined:current.assets.get('index.html').bytes);
      }).catch(cause=>{
        developmentMapCache.requested.delete(id);
        response.writeHead(503,{'Content-Type':'text/plain'}).end(cause.message);
      });
      return true;
    }
  }
  if(pathname==='/__shell/health'){response.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({root:repository,product,profile,revision,error,executionMode:'development'}));return true;}
  return false;
 }});
 await new Promise((yes,no)=>server.once('error',no).listen(port,'127.0.0.1',yes));if(observe)await updateLease();
 if(observe){const changed=(_event,name)=>{if(name&&/(?:^|[/\\])(?:node_modules|dist|target|gen|\.library-data)(?:[/\\]|$)/.test(name))return;clearTimeout(timer);timer=setTimeout(()=>{refresh().catch(failure=>console.error(failure));},250);};
  const paths=new Map(frontendRoots.map(e=>[e.sourcePath,!e.shallow]));for(const path of Object.values(frontendTemplates))paths.set(path.slice(0,path.lastIndexOf('/')),true);paths.set(frontendFragmentRoot,true);paths.set('config',false);paths.set('projects',true);
  for(const [path,recursive]of paths)if(existsSync(resolve(repository,path)))watchers.push(watch(resolve(repository,path),{recursive},changed));
 }
 return{server,refresh,get evidence(){return current.evidence;},async close(){
   closed=true;await historyWorker?.terminate();clearTimeout(timer);
   for(const watcher of watchers)watcher.close();
   if(pending)await pending;
   await new Promise(yes=>server.close(yes));
   developmentMapCache.reuse.close();
   if(observe){
     await unlink(lease);
     try { retireLibraryRuntimeCaches({root:repository,prunePacked:true}); }
     catch(error){ console.error('Runtime cache retirement deferred:',error.message); }
   }
   if(process.platform==='win32'&&storageSettings(repository))finishArtifactMaintenance({root:repository,processes:runningStorageConsumers().filter(p=>p.ProcessId!==process.pid)});
 }};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const product=process.argv.find(a=>a.startsWith('--product='))?.slice(10);if(!product)throw Error('Specify --product=viewer');
 const projectId=process.argv.find(a=>a.startsWith('--project='))?.slice('--project='.length)??'default-world';
 const app=await startDevelopmentServer({product,projectId});
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>app.close().then(()=>process.exit(0),error=>{console.error(error);process.exit(1);}));
 console.log('Frontend ready: '+product+' http://127.0.0.1:'+app.server.address().port);
}
