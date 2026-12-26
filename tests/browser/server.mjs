import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {analyticWorldRoot} from '../../scripts/lib/globe-analytic-source.mjs';
import {buildFrontendSnapshot,pagesMapKey} from '../../scripts/lib/frontend-build.mjs';
import {createMapBuildReuse} from '../../scripts/lib/map-build-reuse.mjs';
import {createBranchPreviewServer} from '../../scripts/branch-preview-server.mjs';
import {libraryConfig,libraryCheckout,git,decodeArchiveEntries,decodeArchiveEntry,libraryRuntimeLeasePath} from '../../tools/data/library-context.mjs';

const root=resolve(process.cwd()),port=Number(process.env.PANDOLAB_TEST_PORT||4187);
const started=performance.now();
const progress=phase=>console.log('+'+Math.round(performance.now()-started)+'ms '+phase);
const config=libraryConfig(root),checkout=libraryCheckout(root);
const sourceCommit=git(root,['rev-parse','HEAD']).trim(),projectId='default-world';
const recipe=()=>pagesMapKey(root,sourceCommit,projectId,undefined,true,true);
const key=recipe();
if(libraryConfig(root).revision!==config.revision)throw Error('Map pin changed before browser preparation');
const fetch=process.env.CI==='true';
const index=JSON.parse(git(checkout,['show',config.revision+':archive/index.json'],{allowFetch:fetch}));
// A completed map needs no raw face batch. Decode it once on first use during a rebuild.
let faces;
const readPinnedData=path=>{
  const entry=index.files[path];
  if(!entry)throw Error('Missing pinned Viewer asset: '+path);
  if(path.startsWith(analyticWorldRoot)&&path!==analyticWorldRoot+'manifest.json'){
    if(!faces){
      progress('read pinned face batch');
      faces=decodeArchiveEntries(checkout,new Map(Object.entries(index.files)
        .filter(([name])=>name.startsWith(analyticWorldRoot)&&name!==analyticWorldRoot+'manifest.json')),config.revision,{fetch});
    }
    return faces.get(path);
  }
  return decodeArchiveEntry(checkout,entry,config.revision,{fetch});
};

const cache=createMapBuildReuse({local:true,output:resolve(root,'.library-data/development-map/browser'),
  localBudget:{bytes:1024**3,files:1}});
const completed=cache.scope(key);
let snapshot,records;
try{
  snapshot=await buildFrontendSnapshot({root,sourceCommit,projectId,readPinnedData,analyticOnly:true,buildProgress:progress,
    // Leave the individual records unopened on a completed snapshot hit.
    mapBuildReuse:{scope(producers){
      records=createMapBuildReuse({local:true,output:resolve(root,'.library-data/development-map/analytic-records'),
        localBudget:{bytes:768*1024**2,files:8192}});
      return records.scope(producers);
    }},
    pagesMapReuse:{get:completed.get,put(...args){
      if(recipe()!==key)throw Error('Map inputs changed during browser preparation');
      return completed.put(...args);
    }},
    dataPaths:Object.keys(index.files).filter(path=>path.startsWith('assets/data/'))});
  if(records)for(const [kind,{generated,reused,rejected}] of Object.entries(records.stats().operations))
    progress(`${kind}: generated=${generated} reused=${reused} rejected=${rejected}`);
}finally{
  faces=undefined;
  records?.close();
  cache.close();
}
// Decode requested immutable assets only. Never materialize a library checkout.
const assets=new Map([...snapshot.assets].filter(([path])=>snapshot.viewerPaths.has(path)));
const server=createBranchPreviewServer(root,{reports:false,pinnedAssetsOnly:true,assets:()=>assets,
  handleRequest(_request,response,pathname){
    response.setHeader('X-Pando-Test-Source-SHA256',snapshot.sourceSha256);
    response.setHeader('X-Pando-Test-Source-Commit',snapshot.sourceCommit);
    response.setHeader('X-Pando-Test-Data-Pin',config.revision);
    const path=pathname.slice(1);
    if(!assets.has(path)&&snapshot.viewerPaths.has(path)&&path.startsWith('assets/data/')){
      try{assets.set(path,{bytes:readPinnedData(path)});}
      catch(error){console.error(error);response.writeHead(503).end('Pinned asset unavailable');return true;}
    }
    return false;
  }});
const lease=libraryRuntimeLeasePath(root,'verification');
mkdirSync(dirname(lease),{recursive:true});
writeFileSync(lease,JSON.stringify({pid:process.pid,root,product:'verification',materialized:[]}));
const release=()=>{try{unlinkSync(lease);}catch(error){if(error.code!=='ENOENT')throw error;}};
process.once('exit',release);
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close(()=>process.exit(0)));
server.listen(port,'127.0.0.1',()=>progress(`Viewer tests: http://127.0.0.1:${port}`));
