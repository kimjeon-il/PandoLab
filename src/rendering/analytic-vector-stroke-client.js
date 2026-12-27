import {workerAssetUrl} from '../runtime/worker-asset-url.js';
// A cell owns its west and south seams. The eastmost cell owns the
// date line. Recompute those dependants even across a cell boundary.
function changedCells({rootCols:cols,rootRows:rows,pagedRows:p},old,size){
 if(!p?.arenaId||p.arenaId!==old?.arenaId)return null;
 const dirty=new Set(),key=(x,y)=>Math.floor(x/size)+':'+Math.floor(y/size);
 for(let i=0;i<p.roots.length;i++)if(p.roots[i]!==old.roots[i]){
  const j=i>>2,x=j%cols,y=Math.floor(j/cols);
  dirty.add(key(x,y));if(x+1<cols)dirty.add(key(x+1,y));
  if(y+1<rows)dirty.add(key(x,y+1));if(!x)dirty.add(key(cols-1,y));
 }
 const needed=new Set();
 for(let y=0;y<rows;y++)for(let x=0;x<cols;x++)if(dirty.has(key(x,y))){
  const j=y*cols+x;needed.add(j);if(x)needed.add(j-1);
  if(y)needed.add(j-cols);if(x===cols-1)needed.add(j-x);
 }
 return {dirty,needed};
}
const createStrokeWorker=()=>new Worker(workerAssetUrl(new URL('./workers/analytic-vector-stroke-worker.js',import.meta.url)),{type:'module'});
export function requestVectorStrokeCells(world,{previous, ...options}={}, {createWorker=createStrokeWorker}={}){
 const delta=changedCells(world,previous?.pages,options.cellRoots??8);
 let worker,closed=false,settled=false,rejectPending;
 const promise=new Promise((resolve,reject)=>{rejectPending=reject;
  try{
   worker=createWorker();
   const stop=()=>{if(closed)return;closed=true;worker?.terminate();};
   worker.onmessage=({data})=>{
    if(settled||closed)return;settled=true;stop();if(data?.status==='ready'){
    const {result}=data;
    if(delta){
     const old=previous.source.cells.filter(cell=>!delta.dirty.has(cell.key.slice(0,cell.key.lastIndexOf(':'))));
     result.cells.push(...old);result.bytes+=old.reduce((sum,c)=>sum+c.rows.byteLength,0);
     result.segments=result.bytes/36;
    }
    resolve(result);
   }else reject(Error(data?.message??'Vector stroke preparation failed'));};
   worker.onerror=e=>{if(settled||closed){stop();return;}settled=true;stop();reject(Error(e?.message??'Vector stroke worker failed'));};
   // Transfer a private copy; the authoritative world table remains resident
   // for exact fill and hit-testing throughout the preparation.
   if(world.pagedRows){const p=world.pagedRows,pages=[],transfer=[],roots=p.roots.slice();transfer.push(roots.buffer);
    let selected=p.activePages;
    if(delta){
     const active=new Set();selected=active;
     for(let j=0;j<roots.length;j++){
      if(!delta.needed.has(j>>2)){roots[j]=-1;continue;}
      const pos=roots[j];if(pos<0)continue;
      for(const i of p.programByPtr.get(pos).dependencies)active.add(i);
      const end=pos+p.programRows.get(pos)-1;
      for(let k=Math.floor(pos/p.pageRows);k<=Math.floor(end/p.pageRows);k++)active.add(k);
     }
     options.dirty=delta.dirty;
    }
    for(const i of selected){const page=p.pages[i].slice();pages[i]=page;transfer.push(page.buffer);}
    worker.postMessage({world:{pagedRows:{pages,pageRows:p.pageRows,usedRows:p.usedRows,roots},rootCols:world.rootCols,rootRows:world.rootRows,rootCount:world.rootCount},options},transfer);}
   else{const rows=world.rows.slice();worker.postMessage({world:{rows,rootCols:world.rootCols,rootRows:world.rootRows,rootCount:world.rootCount},options},[rows.buffer]);}
  }catch(error){closed=true;worker?.terminate();settled=true;reject(error);}
 });
 return {promise,cancel(){if(closed||settled)return;closed=true;settled=true;worker?.terminate();rejectPending(new DOMException('Vector stroke preparation cancelled','AbortError'));}};
}
