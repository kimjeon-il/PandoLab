// Build only descriptors for complete, ready immutable batches. Never
// retain decoded packet objects in the deferred queue. At execution time
// the CPU cache is checked again; eviction simply skips optional work.
export function groupGlobeLookaheadBatches(plan){
  const families=[
    ['territory',plan.base.filter(row=>row.role==='country'),()=> 'country',false],
    ['water',plan.physical.waters??[],row=>row.id,false],
    ['border',plan.base.filter(row=>row.role==='border'),()=>null,true],
    ['lake',plan.physical.lakes??[],row=>String(row.minZoom),false],
    ['river',plan.physical.riverChunks??[],()=>null,true],
  ];
  return families.map(([role,rows,style,stroke])=>{
    const groups=[];
    for(const row of rows){
      const prior=groups.at(-1),cell=row.cell==null?null:String(row.cell),compat=style(row);
      if(!stroke&&prior&&cell!==null&&prior.cell===cell&&prior.batch===row.gpuBatchKey&&prior.style===compat)
        prior.rows.push(row);
      else groups.push({role,rows:[row],cell,batch:row.gpuBatchKey,style:compat});
    }
    return groups;
  });
}
export function collectGlobeGpuLookaheadItems(plan,peek,{limit=64}={}){
  const queues=groupGlobeLookaheadBatches(plan);
  const items=[];
  // Give each visible geometry family a chance before filling the small
  // speculative budget with one family alone.
  const positions=queues.map(()=>0);
  let progress=true;
  while(progress&&items.length<limit){
    progress=false;
    for(let i=0;i<queues.length&&items.length<limit;i++){
      const queue=queues[i];
      while(positions[i]<queue.length){
        progress=true;
        const item=queue[positions[i]++];
        if(item.rows.length<=64&&item.rows.every(row=>peek(item.role,row))){
          items.push({role:item.role,rows:item.rows});break;
        }
      }
    }
  }
  return items;
}

export function createGlobeGpuLookahead({readScene,prepare,peek,now=()=>performance.now(),
  setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),
  requestIdle=globalThis.requestIdleCallback?.bind(globalThis),cancelIdle=globalThis.cancelIdleCallback?.bind(globalThis)}){
  let job=null,timer=null,idle=null,closed=false,lastCompleted=null;
  const counters={plans:0,completed:0,cancelled:0,duplicatePlans:0,ready:0,cached:0,missing:0,skipped:0,retries:0,failures:0,workMs:0,maxWorkMs:0};
  function pause(){
    if(timer!==null){clearTimer(timer);timer=null;}
    if(idle!==null){cancelIdle?.(idle);idle=null;}
  }
  function cancel(){pause();if(job)counters.cancelled++;job=null;}
  function valid(scene){return !!job&&scene?.eligible&&scene.key===job.contextKey&&scene.lod!==job.lod;}
  function wake(){
    if(closed||!job||timer!==null||idle!==null)return;
    const scene=readScene();
    if(!valid(scene)){cancel();return;}
    if(!scene.canWork)return;
    timer=setTimer(()=>{
      timer=null;
      if(!job||closed)return;
      if(requestIdle){
        idle=requestIdle(deadline=>{
          idle=null;
          if(deadline.timeRemaining()<5){wake();return;}
          run();
        });
      }else run();
    },40);
  }
  function submit({plan,lod,contextKey}){
    if(closed)return false;
    const scene=readScene();
    if(!scene?.eligible||scene.key!==contextKey||scene.lod===lod)return false;
    if(job?.key===plan.key||lastCompleted?.key===plan.key&&lastCompleted.contextKey===contextKey&&now()-lastCompleted.at<4000){counters.duplicatePlans++;return false;}
    const items=collectGlobeGpuLookaheadItems(plan,peek);
    if(!items.length)return false;
    cancel();job={key:plan.key,contextKey,lod,items,cursor:0,retry:0};counters.plans++;
    wake();return true;
  }
  function run(){
    if(closed||!job)return;
    const scene=readScene();
    if(!valid(scene)){cancel();return;}
    if(!scene.canWork)return;
    const task=job,started=now(),item=task.items[task.cursor];
    let result;
    try{result=prepare(item,task.key);}catch{result='failed';}
    const elapsed=Math.max(0,now()-started);counters.workMs+=elapsed;counters.maxWorkMs=Math.max(counters.maxWorkMs,elapsed);
    if(job!==task)return;
    if(result==='retry'&&task.retry<2){task.retry++;counters.retries++;}
    else{
      if(result==='ready')counters.ready++;
      else if(result==='cached')counters.cached++;
      else if(result==='missing')counters.missing++;
      else if(result==='failed')counters.failures++;
      else counters.skipped++;
      task.retry=0;task.cursor++;
    }
    if(task.cursor>=task.items.length){lastCompleted={key:task.key,contextKey:task.contextKey,at:now()};job=null;counters.completed++;return;}
    wake();
  }
  return Object.freeze({submit,wake,pause,cancel,dispose(){closed=true;cancel();},
    stats:()=>({...counters,pending:!!job,remaining:job?job.items.length-job.cursor:0,targetLod:job?.lod??null,scheduled:timer!==null||idle!==null})});
}
