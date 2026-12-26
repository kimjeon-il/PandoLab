import {workerAssetUrl} from '../runtime/worker-asset-url.js';
export function requestVectorStrokeCells(world,options,{createWorker=()=>new Worker(workerAssetUrl(new URL('./workers/analytic-vector-stroke-worker.js',import.meta.url)),{type:'module'})}={}){
 let worker,closed=false,settled=false,rejectPending;
 const promise=new Promise((resolve,reject)=>{rejectPending=reject;
  try{
   worker=createWorker();
   const stop=()=>{if(closed)return;closed=true;worker?.terminate();};
   worker.onmessage=({data})=>{if(settled||closed)return;settled=true;stop();if(data?.status==='ready')resolve(data.result);else reject(Error(data?.message??'Vector stroke preparation failed'));};
   worker.onerror=e=>{if(settled||closed)return;settled=true;stop();reject(Error(e?.message??'Vector stroke worker failed'));};
   // Transfer a private copy; the authoritative world table remains resident
   // for exact fill and hit-testing throughout the preparation.
   if(world.pagedRows){const p=world.pagedRows,pages=[],transfer=[],roots=p.roots.slice();transfer.push(roots.buffer);for(const i of p.activePages){const page=p.pages[i].slice();pages[i]=page;transfer.push(page.buffer);}worker.postMessage({world:{pagedRows:{pages,pageRows:p.pageRows,usedRows:p.usedRows,roots},rootCols:world.rootCols,rootRows:world.rootRows,rootCount:world.rootCount},options},transfer);}
   else{const rows=world.rows.slice();worker.postMessage({world:{rows,rootCols:world.rootCols,rootRows:world.rootRows,rootCount:world.rootCount},options},[rows.buffer]);}
  }catch(error){closed=true;worker?.terminate();settled=true;reject(error);}
 });
 return {promise,cancel(){if(closed)return;closed=true;settled=true;worker?.terminate();rejectPending(new DOMException('Vector stroke preparation cancelled','AbortError'));}};
}
