import {referenceZoomPixelsPerDegree} from '../map/map-display-zoom.js';
import {selectGlobeLod} from './globe-lod.js';
import {estimateGlobeWorkingBytes} from './globe-work-scheduler.js';

const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const angle=(a,b)=>((b-a+540)%360)-180;
const poseKey=(camera,viewport)=>JSON.stringify([camera.view.center,camera.view.zoom,camera.view.bearing,camera.view.pitch,camera.view.roll,viewport.width,viewport.height,viewport.dpr]);

// Predict only data requests. A predicted pose never becomes a displayed
// camera, and every predicted LOD is selected by its actual zoom.
export function predictGlobeNavigationTargets({current,previous,viewport,now,lodEnabled=true}){
  if(!current||!viewport)return [];
  const view=current.camera.view,zoom=view.zoom,lod=selectGlobeLod({zoom,enabled:lodEnabled});
  const elapsed=current.time-(previous?.time??current.time);
  const recent=previous&&elapsed>0&&elapsed<=500&&now-current.time<=300;
  const prior=previous?.camera.view;
  let dx=0,dy=0,dz=0;
  if(recent){
    const factor=220/Math.max(16,elapsed);
    dx=angle(prior.center[0],view.center[0])*factor;
    dy=(view.center[1]-prior.center[1])*factor;
    dz=clamp((zoom-prior.zoom)*factor,-.65,.65);
  }
  const scale=referenceZoomPixelsPerDegree(zoom);
  const cos=Math.max(.02,Math.cos(view.center[1]*Math.PI/180));
  const pixels=Math.hypot(dx*cos,dy)*scale;
  const maxPan=Math.max(32,Math.min(420,Math.min(viewport.width,viewport.height)*.55));
  if(pixels>maxPan){dx*=maxPan/pixels;dy*=maxPan/pixels;}
  const center=[view.center[0]+dx,clamp(view.center[1]+dy,-90,90)];
  const direction=Math.abs(dz)>.025?Math.sign(dz):0;
  const targets=[];
  if(lodEnabled){
    const directions=direction?[direction]:[1,-1];
    let nearest=null;
    for(const sign of directions){
      const end=clamp(zoom+sign*(direction ? .9 : .4),-2,22);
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
  if(pixels>=32||Math.abs(spatialZoom-zoom)>=.06)
    targets.push({kind:'spatial',view:{...view,center,zoom:spatialZoom},lod});
  // A zoom gesture warms its upcoming tier first. Pan prioritizes the
  // region ahead rather than a hypothetical change in magnification.
  if(!direction)targets.sort((a,b)=>Number(a.kind==='lod')-Number(b.kind==='lod'));
  return targets;
}

// One low-priority job. Context changes cancel it, ordinary motion doesn't.
// The cache's shared consumers promote an in-flight speculative packet when
// the foreground needs it. No speculative result activates the visible scene.
export function createGlobeNavigationPrefetch({cacheBudget,residency,readScene,makeRequest,makePlan,warmSelection,warmTerritory,warmPhysical,
  lodEnabled=true,onLodPlan=()=>{},onCancel=()=>{},now=()=>performance.now(),setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id)}){
  let current=null,previous=null,context=null,signature=null,version=0,processed=-1,timer=null,job=null,closed=false;
  const recentPlans=new Map(),stats={runs:0,completed:0,cancelled:0,pressureSkips:0,duplicatePlans:0,catalogSkips:0,claimedBytes:0,spatialTargets:0,lodTargets:0,failures:0};
  const ceiling=Math.min(16*1024*1024,Math.floor(cacheBudget.pendingBytes/4),cacheBudget.neighborBytes);
  function headroom(bytes=0){
    const p=residency.pressure();
    return !residency.isUnderPressure()&&p.protectedBytes+p.workingBytes+bytes<=p.byteBudget*.8&&p.totalBytes+bytes<=p.byteBudget;
  }
  function cancel(){
    if(timer!==null){clearTimer(timer);timer=null;}
    if(job){job.controller.abort();job=null;stats.cancelled++;}
    context=signature=null;current=previous=null;processed=-1;recentPlans.clear();version++;onCancel();
  }
  function valid(scene,key){return !closed&&scene?.eligible&&scene.key===key&&headroom();}
  function queue(){
    if(closed||timer!==null||job||!current||processed===version)return;
    timer=setTimer(()=>{timer=null;void run();},80);
  }
  function observe(camera,viewport,{gesture=false}={}){
    if(closed||!camera||!viewport)return;
    const scene=readScene();
    if(!scene?.eligible){if(context!==null)cancel();return;}
    if(context!==scene.key){cancel();context=scene.key;}
    const key=poseKey(camera,viewport);
    if(key!==signature){
      const time=now();
      previous=gesture?current:null;
      current={camera,viewport,time};
      signature=key;version++;
    }
    queue();
  }
  async function run(){
    const scene=readScene(),snapshot=current,prior=previous,key=context;
    processed=version;
    if(!snapshot||!valid(scene,key)||ceiling<=0){if(snapshot)stats.pressureSkips++;return;}
    const targets=predictGlobeNavigationTargets({current:snapshot,previous:prior,viewport:snapshot.viewport,now:now(),lodEnabled});
    if(!targets.length)return;
    const controller=new AbortController(),task={controller};job=task;stats.runs++;
    let remaining=ceiling,declined=false;
    const live=()=>job===task&&!controller.signal.aborted&&valid(readScene(),key);
    const claim=(row,kind='mesh')=>{
      const bytes=estimateGlobeWorkingBytes(row,kind);
      if(!live()||bytes>remaining||!headroom(bytes)){declined=true;return false;}
      remaining-=bytes;stats.claimedBytes+=bytes;return true;
    };
    const priority=-8,hold=Math.min(ceiling,cacheBudget.neighborBytes),landHold=Math.floor(hold*.65);
    try{
      for(const target of targets){
        if(!live()||remaining<=0)break;
        if(target.kind==='lod')stats.lodTargets++;else stats.spatialTargets++;
        const request=makeRequest(target.view,snapshot.viewport,scene);
        const selection=await warmSelection(request,controller.signal,priority,claim);
        if(!selection){stats.catalogSkips++;continue;}
        if(!live())break;
        const plan=makePlan(target.view,snapshot.viewport,scene,selection);
        if(!plan)continue;
        const last=recentPlans.get(plan.key);
        if(last!==undefined&&now()-last<4000){stats.duplicatePlans++;continue;}
        declined=false;
        await warmTerritory(plan.base,{signal:controller.signal,priority,claim,holdBytes:landHold});
        if(live())await warmPhysical(plan.physical,{signal:controller.signal,priority,claim,holdBytes:hold-landHold});
        // A bounded CPU job may warm only part of a large adjacent tier.
        // Even then, complete cached GPU batches can be reused later.
        if(live()&&target.kind==='lod')onLodPlan({plan,lod:target.lod,contextKey:key});
        if(live()&&!declined){
          recentPlans.set(plan.key,now());
          while(recentPlans.size>8)recentPlans.delete(recentPlans.keys().next().value);
          stats.completed++;
        }
      }
    }catch(error){
      if(error?.memoryPressure)stats.pressureSkips++;
      else if(error?.name!=='AbortError'&&!controller.signal.aborted)stats.failures++;
    }finally{
      if(job===task){job=null;queue();}
    }
  }
  return Object.freeze({observe,cancel,dispose(){cancel();closed=true;},stats:()=>({...stats,pending:!!job,scheduled:timer!==null,byteLimit:ceiling})});
}
