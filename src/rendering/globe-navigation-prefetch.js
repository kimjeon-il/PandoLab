import {referenceZoomPixelsPerDegree} from '../map/map-display-zoom.js';
import {selectGlobeLod} from './globe-lod.js';
import {estimateGlobeWorkingBytes} from './globe-work-scheduler.js';
import {groupGlobeLookaheadBatches} from './globe-gpu-lookahead.js';

const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const angle=(a,b)=>((b-a+540)%360)-180;
const poseKey=(camera,viewport)=>JSON.stringify([camera.view.center,camera.view.zoom,camera.view.bearing,camera.view.pitch,camera.view.roll,viewport.width,viewport.height,viewport.dpr]);

// Predict only data requests. A predicted pose never becomes a displayed
// camera, and every predicted LOD is selected by its actual zoom.
export function predictGlobeNavigationTargets({current,previous,viewport,now,lodEnabled=true,rangeScale=1}){
  if(!current||!viewport)return [];
  const view=current.camera.view,zoom=view.zoom,lod=selectGlobeLod({zoom,enabled:lodEnabled});
  const elapsed=current.time-(previous?.time??current.time);
  const recent=previous&&elapsed>0&&elapsed<=350&&now-current.time<=250;
  const prior=previous?.camera.view;
  let dx=0,dy=0,dz=0;
  if(recent){
    const factor=160*rangeScale/Math.max(16,elapsed);
    dx=angle(prior.center[0],view.center[0])*factor;
    dy=(view.center[1]-prior.center[1])*factor;
    dz=clamp((zoom-prior.zoom)*factor,-.65,.65);
  }
  const scale=referenceZoomPixelsPerDegree(zoom);
  const cos=Math.max(.02,Math.cos(view.center[1]*Math.PI/180));
  const pixels=Math.hypot(dx*cos,dy)*scale;
  const maxPan=Math.max(24,Math.min(280,Math.min(viewport.width,viewport.height)*.35)*rangeScale);
  if(pixels>maxPan){dx*=maxPan/pixels;dy*=maxPan/pixels;}
  const center=[view.center[0]+dx,clamp(view.center[1]+dy,-90,90)];
  const direction=Math.abs(dz)>.025?Math.sign(dz):0;
  const targets=[];
  if(lodEnabled&&(direction||pixels<24)&&(!current.gesture||recent)){
    const directions=direction?[direction]:[1,-1];
    let nearest=null;
    for(const sign of directions){
      const end=clamp(zoom+sign*(direction ? .75 : .25),-2,22);
      if(selectGlobeLod({zoom:end,enabled:lodEnabled})===lod)continue;
      let same=zoom,other=end;
      for(let i=0;i<24;i++){
        const mid=(same+other)/2;
        if(selectGlobeLod({zoom:mid,enabled:lodEnabled})===lod)same=mid;else other=mid;
      }
      // Stay slightly on the other side of the threshold. The adjacent
      // tier is never substituted for the tier of the actual camera.
      const nextZoom=clamp(other+sign*.025,-2,22);
      const distance=Math.abs(nextZoom-zoom);
      if(!nearest||distance<nearest.distance)nearest={kind:'lod',view:{...view,center,zoom:nextZoom},lod:selectGlobeLod({zoom:nextZoom,enabled:lodEnabled}),distance};
    }
    if(nearest)targets.push(nearest);
  }
  const projectedZoom=clamp(zoom+dz,-2,22);
  const spatialZoom=selectGlobeLod({zoom:projectedZoom,enabled:lodEnabled})===lod?projectedZoom:zoom;
  if(recent&&(pixels>=24||Math.abs(spatialZoom-zoom)>=.06))
    targets.push({kind:'spatial',view:{...view,center,zoom:spatialZoom},lod});
  // A single job warms one useful target; do not also load a second
  // hypothetical viewport on the same prediction budget.
  if(!direction)targets.sort((a,b)=>Number(a.kind==='lod')-Number(b.kind==='lod'));
  return targets.slice(0,1);
}

// Rank complete groups before any loading. Read only missing packet keys,
// interleaving roles so territorial polygons cannot consume all the budget
// before nearby water/border/lake data. Preserve canonical descriptor order.
export function rankGlobeNavigationBatches(plan,pose,packetState,{limit=48}={}){
  const [lon,lat]=pose.center.map(n=>n*Math.PI/180),center=[Math.cos(lat)*Math.cos(lon),Math.cos(lat)*Math.sin(lon),Math.sin(lat)];
  const distance=row=>{
    const box=row.bounds;
    if(!box)return Infinity;
    return center.reduce((sum,value,i)=>sum+Math.max(0,box[i]-value,value-box[i+3])**2,0);
  };
  const queues=groupGlobeLookaheadBatches(plan).map(groups=>groups.flatMap(group=>{
    const states=group.rows.map(row=>packetState(group.role,row));
    if(states.includes('pending')||group.rows.length>64)return [];
    const missing=group.rows.filter((row,i)=>states[i]==='missing');
    if(!missing.length)return [];
    return [{role:group.role,rows:missing,groupRows:group.rows,distance:Math.min(...group.rows.map(distance)),
      bytes:missing.reduce((n,row)=>n+estimateGlobeWorkingBytes(row.spec,row.kind??'mesh'),0)}];
  }).sort((a,b)=>a.distance-b.distance||a.bytes-b.bytes));
  const ordered=[];
  while(ordered.length<limit&&queues.some(q=>q.length)){
    for(const queue of queues)if(queue.length&&ordered.length<limit)ordered.push(queue.shift());
  }
  return ordered;
}

export function globeNavigationPredictionRelevant(snapshot,target,current,previous,now){
  if(!snapshot||!current)return false;
  const from=snapshot.camera.view,view=current.camera.view;
  const scale=referenceZoomPixelsPerDegree(from.zoom),cos=Math.max(.02,Math.cos(from.center[1]*Math.PI/180));
  const delta=[angle(from.center[0],view.center[0])*cos*scale,(view.center[1]-from.center[1])*scale];
  const predicted=[angle(from.center[0],target.view.center[0])*cos*scale,(target.view.center[1]-from.center[1])*scale];
  const distance=Math.hypot(...delta);
  if(distance>Math.max(80,Math.min(snapshot.viewport.width,snapshot.viewport.height)*.4)||Math.abs(view.zoom-from.zoom)>.5)return false;
  if(target.kind==='spatial'){
    if(!current.gesture||now-current.time>650)return false;
    if(distance>24&&delta[0]*predicted[0]+delta[1]*predicted[1]<0)return false;
  }
  if(target.kind==='lod'&&Math.abs(view.zoom-from.zoom)>.04&&
    (view.zoom-from.zoom)*(target.view.zoom-from.zoom)<0)return false;
  if(current!==snapshot&&previous&&current.time-previous.time<=350){
    const prior=previous.camera.view,dx=angle(prior.center[0],view.center[0])*cos*scale,dy=(view.center[1]-prior.center[1])*scale;
    if(target.kind==='spatial'&&Math.hypot(dx,dy)>8&&dx*predicted[0]+dy*predicted[1]<0)return false;
    if(Math.abs(target.view.zoom-from.zoom)>.04&&Math.abs(view.zoom-prior.zoom)>.04&&
      (view.zoom-prior.zoom)*(target.view.zoom-from.zoom)<0)return false;
  }
  return true;
}

// One low-priority job. The foreground may join/promote its packet reads.
// A stale prediction stops admitting additional packets, but does not abort
// the packet already being shared by another viewport.
export function createGlobeNavigationPrefetch({cacheBudget,residency,readScene,makeRequest,makePlan,warmSelection,warmTerritory,warmPhysical,
  packetState=()=> 'missing',lodEnabled=true,onLodPlan=()=>{},onCancel=()=>{},cachedSelection=()=>null,useCachedOnly=()=>false,now=()=>performance.now(),setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id)}){
  let current=null,previous=null,context=null,signature=null,version=0,processed=-1,timer=null,job=null,closed=false;
  let windowAt=-Infinity,windowClaimed=0;
  const recentPlans=new Map(),stats={runs:0,completed:0,cancelled:0,pressureSkips:0,duplicatePlans:0,catalogSkips:0,claimedBytes:0,spatialTargets:0,lodTargets:0,failures:0,
    staleStops:0,partialPlans:0,rateSkips:0,batches:0,batchSkips:0,revisitSpatialSkips:0,revisitCacheOnlyRuns:0,revisitClaimsDeclined:0};
  const ceiling=Math.min(12*1024*1024,Math.floor(cacheBudget.pendingBytes/4),cacheBudget.neighborBytes);
  function headroom(bytes=0){
    const p=residency.pressure();
    return !residency.isUnderPressure()&&p.protectedBytes+p.workingBytes+bytes<=p.byteBudget*.8&&p.totalBytes+bytes<=p.byteBudget*.88;
  }
  function cancel(){
    if(timer!==null){clearTimer(timer);timer=null;}
    if(job){job.controller.abort();job=null;stats.cancelled++;}
    context=signature=null;current=previous=null;processed=-1;recentPlans.clear();version++;onCancel();
  }
  function valid(scene,key){return !closed&&scene?.eligible&&scene.key===key&&headroom();}
  function queue(){
    if(closed||timer!==null||job||!current||processed===version)return;
    timer=setTimer(()=>{timer=null;void run();},100);
  }
  function observe(camera,viewport,{gesture=false}={}){
    if(closed||!camera||!viewport)return;
    const scene=readScene();
    if(!scene?.eligible){if(context!==null)cancel();return;}
    if(context!==scene.key){cancel();context=scene.key;}
    const key=poseKey(camera,viewport)+'|'+Number(gesture);
    if(key!==signature){
      const time=now();
      previous=gesture?current:null;
      current={camera,viewport,time,gesture};
      signature=key;version++;
    }
    queue();
  }
  async function run(){
    const scene=readScene(),snapshot=current,prior=previous,key=context;
    processed=version;
    if(!snapshot||!valid(scene,key)||ceiling<=0){if(snapshot)stats.pressureSkips++;return;}
    const pressure=residency.pressure(),fraction=pressure.totalBytes/pressure.byteBudget;
    const rangeScale=fraction>.75?.5:fraction>.6?.75:1;
    const target=predictGlobeNavigationTargets({current:snapshot,previous:prior,viewport:snapshot.viewport,now:now(),lodEnabled,rangeScale})[0];
    if(!target)return;
    let policyVersion=-1,cacheOnly=false;
    function cachedOnlyNow(){
      if(policyVersion!==version){
        policyVersion=version;cacheOnly=useCachedOnly(current,previous,target,readScene())===true;
      }
      return cacheOnly;
    }
    const cacheOnlyAtStart=cachedOnlyNow();
    if(cacheOnlyAtStart&&target.kind==='spatial'){stats.revisitSpatialSkips++;return;}
    if(cacheOnlyAtStart)stats.revisitCacheOnlyRuns++;
    if(now()-windowAt>=1500){windowAt=now();windowClaimed=0;}
    let remaining=Math.min(ceiling-windowClaimed,target.kind==='spatial'?Math.floor(ceiling/2):ceiling);
    if(remaining<=0&&!cacheOnlyAtStart){stats.rateSkips++;return;}
    const controller=new AbortController(),task={controller};job=task;stats.runs++;
    let declined=false,stale=false;
    const live=()=>job===task&&!controller.signal.aborted&&valid(readScene(),key);
    function relevant(){
      if(!live())return false;
      if(globeNavigationPredictionRelevant(snapshot,target,current,previous,now()))return true;
      if(!stale){stale=true;stats.staleStops++;}
      return false;
    }
    const claim=(row,kind='mesh')=>{
      const bytes=estimateGlobeWorkingBytes(row,kind);
      if(!relevant()||bytes>remaining||!headroom(bytes)){declined=true;return false;}
      if(cacheOnlyAtStart||cachedOnlyNow()){declined=true;stats.revisitClaimsDeclined++;return false;}
      remaining-=bytes;windowClaimed+=bytes;stats.claimedBytes+=bytes;return true;
    };
    const priority=-8;
    try{
      if(target.kind==='lod')stats.lodTargets++;else stats.spatialTargets++;
      const request=makeRequest(target.view,snapshot.viewport,scene);
      const selection=cacheOnlyAtStart?await cachedSelection(request):await warmSelection(request,controller.signal,priority,claim);
      if(!selection){stats.catalogSkips++;return;}
      if(!relevant())return;
      const plan=makePlan(target.view,snapshot.viewport,scene,selection);
      if(!plan)return;
      const last=recentPlans.get(plan.key);
      if(last!==undefined&&now()-last<4000){stats.duplicatePlans++;return;}
      // Cool down partial plans too; a capacity-limited plan must not retry
      // the same absent packets on each slightly different input pose.
      recentPlans.set(plan.key,now());
      while(recentPlans.size>16)recentPlans.delete(recentPlans.keys().next().value);
      // GPU candidates do not have to wait for all speculative CPU reads.
      // The queue owns descriptors only; the prediction stays relevant
      // independently of this CPU job's completion, and is rechecked at
      // each GPU slice. No additional packet read is initiated by an offer.
      const predictionRelevant=()=>!closed&&context===key&&globeNavigationPredictionRelevant(snapshot,target,current,previous,now());
      const offer=items=>{
        if(target.kind==='lod'&&relevant())onLodPlan({plan,lod:target.lod,contextKey:key,relevant:predictionRelevant,items});
      };
      offer(null);
      const batches=rankGlobeNavigationBatches(plan,target.view,packetState);
      for(const batch of batches){
        if(!relevant()||remaining<=0||cacheOnlyAtStart||cachedOnlyNow()){declined=true;break;}
        if(batch.bytes>remaining){stats.batchSkips++;declined=true;continue;}
        const land=batch.role==='territory'||batch.role==='border';
        const options={signal:controller.signal,priority,claim,holdBytes:0};
        const complete=land?await warmTerritory(batch.rows,options):await warmPhysical({rows:batch.rows},options);
        stats.batches++;
        if(complete===false)declined=true;
        if(target.kind==='lod'&&batch.groupRows.every(row=>packetState(batch.role,row)==='ready'))
          offer([{role:batch.role,rows:batch.groupRows}]);
      }
      // Include complete groups whose shared reads finished elsewhere.
      // Already offered groups are deduplicated by the GPU owner.
      offer(null);
      const complete=groupGlobeLookaheadBatches(plan).every(groups=>groups.every(group=>
        group.rows.every(row=>packetState(group.role,row)==='ready')));
      if(relevant()&&!declined&&complete)stats.completed++;else stats.partialPlans++;
    }catch(error){
      if(error?.memoryPressure)stats.pressureSkips++;
      else if(error?.name!=='AbortError'&&!controller.signal.aborted)stats.failures++;
    }finally{
      if(job===task){job=null;queue();}
    }
  }
  return Object.freeze({observe,cancel,dispose(){cancel();closed=true;},stats:()=>({...stats,pending:!!job,scheduled:timer!==null,byteLimit:ceiling,windowClaimedBytes:windowClaimed})});
}
