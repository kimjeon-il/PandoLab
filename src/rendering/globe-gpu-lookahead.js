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

// The moving path has no timer fallback, no independent rAF loop, and no
// entitlement to the next frame. A recently accepted fast frame grants at
// most one idle slice. A slow or deferred frame revokes that opportunity.
export const GLOBE_GPU_MOTION_LOOKAHEAD=Object.freeze({
  minIdleMs:5,maxFrameMs:6,maxFrameIntervalMs:40,maxFrameAgeMs:40,
  intervalMs:80,slowWorkMs:3,cooldownMs:400,
});
const itemKey=item=>JSON.stringify([item.role,item.rows.map(row=>[row.key,row.spec?.sha256])]);
export function createGlobeGpuLookahead({readScene,prepare,peek,now=()=>performance.now(),
  setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),
  requestIdle=globalThis.requestIdleCallback?.bind(globalThis),cancelIdle=globalThis.cancelIdleCallback?.bind(globalThis)}){
  const policy=GLOBE_GPU_MOTION_LOOKAHEAD;
  let job=null,ticket=null,closed=false,lastCompleted=null,permit=null,lastMotionAt=-Infinity,motionCooldownUntil=-Infinity;
  const counters={plans:0,completed:0,cancelled:0,duplicatePlans:0,ready:0,cached:0,missing:0,skipped:0,retries:0,failures:0,workMs:0,maxWorkMs:0,
    motionRuns:0,motionReady:0,motionCached:0,motionWorkMs:0,motionMaxWorkMs:0,motionSlowStops:0,motionIdleOnly:0,motionIdleMisses:0,motionFrameSkips:0,stalePlans:0,incrementalItems:0};
  function clearScheduled(){
    const old=ticket;ticket=null;
    if(old?.kind==='idle')cancelIdle?.(old.id);
    else if(old)clearTimer(old.id);
  }
  function pause(){clearScheduled();permit=null;}
  function cancel(){pause();if(job)counters.cancelled++;job=null;}
  function valid(scene){
    return !!job&&scene?.eligible&&scene.key===job.contextKey&&scene.lod!==job.lod;
  }
  function relevant(){
    try{return !job?.relevant||job.relevant();}catch{return false;}
  }
  function validate(scene){
    if(!valid(scene)){cancel();return false;}
    if(!relevant()){counters.stalePlans++;cancel();return false;}
    return true;
  }
  function motionAllowed(scene){
    const time=now();
    return !!requestIdle&&scene.moving===true&&scene.canWork&&!!permit&&permit.frameId===scene.frameId&&
      time-permit.at<=policy.maxFrameAgeMs&&time>=motionCooldownUntil&&time-lastMotionAt>=policy.intervalMs&&
      Math.abs(scene.lod-job.lod)===1&&job.items.some(item=>!item.idleOnly);
  }
  function noteFrame({frameId,accepted,moving,durationMs,intervalMs,suspended=false}){
    if(!moving){permit=null;wake();return;}
    if(!accepted||suspended||!Number.isFinite(durationMs)||!Number.isFinite(intervalMs)||
        durationMs>policy.maxFrameMs||intervalMs>policy.maxFrameIntervalMs){
      permit=null;if(ticket?.moving)clearScheduled();if(job)counters.motionFrameSkips++;return;
    }
    permit={frameId,at:now()};wake();
  }
  function scheduleIdle(moving){
    const next={kind:'idle',moving,id:null};
    ticket=next;
    next.id=requestIdle(deadline=>{
      if(ticket!==next)return;
      ticket=null;
      if(deadline.timeRemaining()<policy.minIdleMs){
        if(moving){permit=null;counters.motionIdleMisses++;}
        else wake();
        return;
      }
      run(moving);
    });
  }
  function wake(){
    if(closed||!job||ticket!==null)return;
    const scene=readScene();
    if(!validate(scene)||!scene.canWork)return;
    if(scene.moving){
      if(motionAllowed(scene))scheduleIdle(true);
      return;
    }
    const next={kind:'timer',moving:false,id:null};
    ticket=next;next.id=setTimer(()=>{
      if(ticket!==next)return;
      ticket=null;
      if(!job||closed)return;
      const current=readScene();
      if(!validate(current)||!current.canWork)return;
      if(current.moving){wake();return;}
      if(requestIdle)scheduleIdle(false);else run(false);
    },40);
  }
  // Offer complete groups as soon as they are ready. Later CPU batches
  // augment the same bounded queue without repeating already attempted work.
  function submit({plan,lod,contextKey,relevant:prediction=null,items:offered=null}){
    if(closed)return false;
    const scene=readScene();
    if(!scene?.eligible||scene.key!==contextKey||scene.lod===lod||prediction&&!prediction())return false;
    const same=row=>row?.key===plan.key&&row.contextKey===contextKey&&row.lod===lod;
    const current=same(job)?job:null;
    const completed=!current&&same(lastCompleted)&&now()-lastCompleted.at<4000?lastCompleted:null;
    const seen=current?.seen??completed?.seen??new Set();
    const items=offered??collectGlobeGpuLookaheadItems(plan,peek);
    const additions=[];
    for(const item of items){
      if(seen.size>=64)break;
      if(!item.rows.length||item.rows.length>64||!item.rows.every(row=>peek(item.role,row)))continue;
      const key=itemKey(item);
      if(seen.has(key))continue;
      seen.add(key);additions.push({role:item.role,rows:item.rows,retry:0,idleOnly:false});
    }
    if(current)current.relevant=prediction;
    if(!additions.length){if(current||completed)counters.duplicatePlans++;wake();return false;}
    if(current){
      current.items.push(...additions);counters.incrementalItems+=additions.length;
    }else{
      clearScheduled();
      if(job)counters.cancelled++;
      job={key:plan.key,contextKey,lod,items:additions,seen,relevant:prediction};counters.plans++;
      if(completed)counters.incrementalItems+=additions.length;
    }
    wake();return true;
  }
  function run(scheduledMoving){
    if(closed||!job)return;
    const scene=readScene();
    if(!validate(scene)||!scene.canWork)return;
    const moving=scene.moving===true;
    if(moving!==scheduledMoving){wake();return;}
    if(moving&&!motionAllowed(scene))return;
    const task=job,index=moving?task.items.findIndex(item=>!item.idleOnly):0,item=task.items[index];
    if(!item)return;
    const started=now();
    if(moving){permit=null;lastMotionAt=started;counters.motionRuns++;}
    let result;
    try{result=prepare(item,task.key,{moving,frameId:scene.frameId});}catch{result='failed';}
    const elapsed=Math.max(0,now()-started);counters.workMs+=elapsed;counters.maxWorkMs=Math.max(counters.maxWorkMs,elapsed);
    if(moving){
      counters.motionWorkMs+=elapsed;counters.motionMaxWorkMs=Math.max(counters.motionMaxWorkMs,elapsed);
      if(result==='ready')counters.motionReady++;
      if(result==='cached')counters.motionCached++;
      if(elapsed>policy.slowWorkMs){motionCooldownUntil=now()+policy.cooldownMs;counters.motionSlowStops++;}
    }
    if(job!==task)return;
    if(moving&&(result==='idle-only'||result==='retry'&&item.retry>=2)){
      item.idleOnly=true;item.retry=0;counters.motionIdleOnly++;
    }else if(result==='retry'&&item.retry<2){item.retry++;counters.retries++;}
    else{
      if(result==='ready')counters.ready++;
      else if(result==='cached')counters.cached++;
      else if(result==='missing')counters.missing++;
      else if(result==='failed')counters.failures++;
      else counters.skipped++;
      task.items.splice(index,1);
    }
    if(!task.items.length){lastCompleted={key:task.key,contextKey:task.contextKey,lod:task.lod,seen:task.seen,at:now()};job=null;counters.completed++;return;}
    wake();
  }
  return Object.freeze({submit,wake,noteFrame,pause,cancel,dispose(){closed=true;cancel();},
    stats:()=>({...counters,pending:!!job,remaining:job?.items.length??0,targetLod:job?.lod??null,scheduled:ticket!==null})});
}
