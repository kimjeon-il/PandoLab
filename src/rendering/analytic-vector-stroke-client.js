import {workerAssetUrl} from '../runtime/worker-asset-url.js';
import {STROKE_BATCH_EDGES,vectorStrokeChunks} from './analytic-vector-stroke-rows.js';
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
 const roots=p.roots.slice();
 for(let j=0;j<roots.length;j++)if(!needed.has(j>>2))roots[j]=-1;
 return {dirty,roots};
}
// Keep at most two bounded batches in flight. The Worker can project
// one batch while the next is extracted. Fill/pick rows stay attached.
function* strokeMessages(world){
 const source=vectorStrokeChunks(world);
 let chunks=[],length=0;
 for(;;){
  const step=source.next();
  if(step.done){yield {chunks,receipt:step.value};return;}
  const [root,rows]=step.value;
  for(let at=0;at<rows.length;){
   const end=Math.min(at+STROKE_BATCH_EDGES*8-length,rows.length);
   chunks.push([root,at===0&&end===rows.length?rows:rows.slice(at,end)]);
   length+=end-at;at=end;
   if(length===STROKE_BATCH_EDGES*8||chunks.length>=256){yield {chunks};chunks=[];length=0;}
  }
 }
}
const createStrokeWorker=()=>new Worker(workerAssetUrl(new URL('./workers/analytic-vector-stroke-worker.js',import.meta.url)),{type:'module'});
export function requestVectorStrokeCells(world,{previous, ...options}={}, {createWorker=createStrokeWorker}={}){
 const delta=changedCells(world,previous?.pages,options.cellRoots??8);
 let worker,closed=false,settled=false,rejectPending;
 const promise=new Promise((resolve,reject)=>{rejectPending=reject;
  try{
   worker=createWorker();
   const stop=()=>{if(closed)return;closed=true;worker?.terminate();};
   const messages=strokeMessages(delta?{...world,pagedRows:{...world.pagedRows,roots:delta.roots}}:world);
   let primed=false,sentLast=false;
   worker.onmessage=({data})=>{
    if(settled||closed)return;
    if(data?.status==='next'){
     try{
      for(let available=primed?1:2;available>0&&!sentLast;available--){
       const {value}=messages.next();
       sentLast=!!value.receipt;
       worker.postMessage(value,value.chunks.map(([,rows])=>rows.buffer));
      }
      primed=true;
     }catch(error){settled=true;stop();reject(error);}
     return;
    }
    settled=true;stop();if(data?.status==='ready'){
    const {result}=data;
    if(delta){
     const old=previous.source.cells.filter(cell=>!delta.dirty.has(cell.key.slice(0,cell.key.lastIndexOf(':'))));
     result.cells.push(...old);result.bytes+=old.reduce((sum,c)=>sum+c.rows.byteLength,0);
     result.segments=result.bytes/36;
    }
    resolve(result);
   }else reject(Error(data?.message??'Vector stroke preparation failed'));};
   worker.onerror=e=>{if(settled||closed){stop();return;}settled=true;stop();reject(Error(e?.message??'Vector stroke worker failed'));};
   if(delta)options.dirty=delta.dirty;
   const {rootCols,rootRows}=world;
   worker.postMessage({world:{rootCols,rootRows},options});
  }catch(error){closed=true;worker?.terminate();settled=true;reject(error);}
 });
 return {promise,transferBytes:2*STROKE_BATCH_EDGES*8*8,cancel(){if(closed||settled)return;closed=true;settled=true;worker?.terminate();rejectPending(new DOMException('Vector stroke preparation cancelled','AbortError'));}};
}
