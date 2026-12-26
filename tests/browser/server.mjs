import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {buildFrontendSnapshot,pagesMapKey} from '../../scripts/lib/frontend-build.mjs';
import {createMapBuildReuse} from '../../scripts/lib/map-build-reuse.mjs';
import {createBranchPreviewServer} from '../../scripts/branch-preview-server.mjs';
import {libraryConfig,git,libraryRuntimeLeasePath} from '../../tools/data/library-context.mjs';

const root=resolve(process.cwd()),port=Number(process.env.PANDOLAB_TEST_PORT||4187);
const started=performance.now();
const progress=phase=>console.log('+'+Math.round(performance.now()-started)+'ms '+phase);
const config=libraryConfig(root);
const sourceCommit=git(root,['rev-parse','HEAD']).trim(),projectId='default-world';
const recipe=()=>pagesMapKey(root,sourceCommit,projectId,undefined,true,true);
const key=recipe();
if(libraryConfig(root).revision!==config.revision)throw Error('Map pin changed before browser preparation');
const cache=createMapBuildReuse({local:true,output:resolve(root,'.library-data/development-map/browser'),
  // The completed snapshot is mostly immutable gzip members. Keep their
  // bytes intact and avoid recompressing the whole world on every pin.
  localCompressionLevel:0,localBudget:{bytes:1024**3,files:1}});
const completed=cache.scope(key);
let snapshot,records;
try{
  snapshot=await buildFrontendSnapshot({root,sourceCommit,projectId,analyticOnly:true,buildProgress:progress,
    // Leave the individual records unopened on a completed snapshot hit.
    mapBuildReuse:{scope(producers){
      records=createMapBuildReuse({local:true,output:resolve(root,'.library-data/development-map/analytic-records'),
        localBudget:{bytes:1024**3,files:16384}});
      return records.scope(producers);
    }},
    pagesMapReuse:{get:completed.get,put(...args){
      if(recipe()!==key)throw Error('Map inputs changed during browser preparation');
      return completed.put(...args);
    }}});
  if(snapshot.dataCommit!==config.revision||libraryConfig(root).revision!==config.revision)
    throw Error('Map pin changed during browser preparation');
  if(records)for(const [kind,{generated,reused,rejected}] of Object.entries(records.stats().operations))
    progress(`${kind}: generated=${generated} reused=${reused} rejected=${rejected}`);
}finally{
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
      try{assets.set(path,{bytes:snapshot.readPinnedRuntimeAsset(path)});}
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
