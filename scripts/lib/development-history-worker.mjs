import {workerData,parentPort} from 'node:worker_threads';
import {resolve} from 'node:path';
import {createMapBuildReuse} from './map-build-reuse.mjs';
import {developmentMapDisk} from './development-map-cache.mjs';
import {buildFrontendSnapshot} from './frontend-build.mjs';

const {root,projectId,historyRequest,basePaths,dataCommit}=workerData;
const reuse=createMapBuildReuse({local:true,output:resolve(root,'.library-data/development-map/records')});
try{
  const {project,month,startups}=historyRequest;
  const cache=reuse.scope(startups[project].identity);
  const {catalog,assets}=await cache.checkpoint('development-period',[month],async()=>{
    const progress=phase=>console.info('[history]',phase);
    const view=await buildFrontendSnapshot({root,projectId,mapBuildReuse:reuse,pinnedArchive:{config:{revision:dataCommit}},
      developmentMapCache:{onDemand:true,historyRequest,progress,disk:developmentMapDisk(root,progress)}});
    // Keep only the delta against startup, never against a previous date.
    for(const path of basePaths)view.assets.delete(path);
    return {catalog:view.catalog,assets:view.assets};
  });
  parentPort.postMessage({catalog,assets,stats:reuse.stats()});
}finally{reuse.close();}
