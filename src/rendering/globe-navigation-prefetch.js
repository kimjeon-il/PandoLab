import { selectGlobeLod } from './globe-lod.js';
import { estimateGlobeWorkingBytes } from './globe-work-scheduler.js';

// Prediction is speculative only: no activation, no replacement of the
// requested zoom or accepted scene, no eviction of active resources.
export function createGlobeNavigationPrefetch({planner,catalog,territorialAssets,physicalAssets,cacheBudget,residency,lodEnabled,readScene,now=()=>performance.now()}){
  let job=null,lastKey=null,lastProbe=-Infinity;
  const counters={runs:0,completed:0,cancelled:0,skipped:0,directional:0,adjacent:0,claimedBytes:0};
  const context=(camera,viewport)=>({camera,viewport,view:camera.view});
  function cancel(){if(job){job.controller.abort();job=null;counters.cancelled++;}lastKey=null;}
  function schedule(predict,viewport){
    if(job||!viewport||now()-lastProbe<90)return;
    lastProbe=now();
    const prediction=predict();if(!prediction)return;
    const scene=readScene();
    if(!scene.valid||!scene.identity||residency.isUnderPressure()||residency.pressure().protectedBytes>cacheBudget.totalRenderBytes*.72)return;
    const current=scene.camera,requested=selectGlobeLod({zoom:current.view.zoom,enabled:lodEnabled});
    const targets=[];
    const append=(camera,kind)=>{
      if(!camera)return;
      const lod=selectGlobeLod({zoom:camera.view.zoom,enabled:lodEnabled}),ctx=context(camera,viewport);
      const request=planner.catalogRequest(scene.territories,scene.identity,null,kind==='directional'?64:0,ctx);
      targets.push({ctx,request,kind,lod});
    };
    if(prediction.pan!==current)append(prediction.pan,'directional');
    if(prediction.zoom){
      const projected=selectGlobeLod({zoom:prediction.zoom.view.zoom,enabled:lodEnabled});
      if(projected!==requested)append(prediction.zoom,'adjacent');
      else {
        const probe=prediction.pan.zoomAt(prediction.anchor,prediction.zoomDirection*.75);
        if(selectGlobeLod({zoom:probe.view.zoom,enabled:lodEnabled})!==requested)append(probe,'adjacent');
      }
    }
    if(!targets.length)return;
    // When the next wheel step crosses a tier, prioritize that tier.
    targets.sort((a,b)=>Number(b.kind==='adjacent')-Number(a.kind==='adjacent'));
    // Coarse screen-space quantization avoids cancel/restart on each event;
    // include the catalog page identities, LOD and historical source.
    const key=JSON.stringify([scene.generation,scene.territories.key,scene.identity,targets.map(({ctx,request,kind,lod})=>{
      const scale=512*2**ctx.view.zoom/360/128;
      return [kind,lod,request.key,Math.round(ctx.view.zoom*4),...ctx.view.center.map(value=>Math.round(value*scale))];
    })]);
    if(key===lastKey)return;
    lastKey=key;counters.runs++;
    const controller=new AbortController(),signal=controller.signal,own={controller};job=own;
    let remaining=Math.min(32*1024*1024,Math.floor(cacheBudget.pendingBytes/2));
    const valid=()=>{const live=readScene();return job===own&&!signal.aborted&&live.valid&&live.generation===scene.generation&&live.territories===scene.territories&&live.identity===scene.identity&&!residency.isUnderPressure();};
    let targetRemaining=remaining;
    const claim=(row,kind='mesh')=>{
      if(!valid())return false;
      const bytes=estimateGlobeWorkingBytes(row,kind);
      if(bytes>remaining||bytes>targetRemaining)return false;
      remaining-=bytes;targetRemaining-=bytes;counters.claimedBytes+=bytes;return true;
    };
    (async()=>{
      for(const [index,target] of targets.entries()){
        if(!valid()||remaining<=0)break;
        targetRemaining=Math.floor(remaining/(targets.length-index));
        const selection=await catalog.prefetch(target.request,signal,-10,claim);
        if(!selection||!valid())continue;
        const plan=planner.speculativePlan(scene.territories,scene.identity,selection,target.ctx);
        if(plan.cost.bytes>cacheBudget.totalRenderBytes*.55){counters.skipped++;continue;}
        const hold=Math.floor(cacheBudget.neighborBytes/2);
        // Both families participate; a current-view request can join and
        // promote the same content-addressed in-flight decode.
        const share=Math.floor(targetRemaining/2);
        let territoryRemaining=share;
        const territoryClaim=(row,kind)=>{const bytes=estimateGlobeWorkingBytes(row,kind);if(bytes>territoryRemaining||!claim(row,kind))return false;territoryRemaining-=bytes;return true;};
        await Promise.all([
          territorialAssets.warm(plan.base,{signal,priority:-10,claim:territoryClaim,holdBytes:hold}),
          physicalAssets.warm(plan.physical,{signal,priority:-10,claim,holdBytes:hold}),
        ]);
        if(valid())counters[target.kind]++;
      }
      if(valid())counters.completed++;
    })().catch(()=>{if(!signal.aborted){counters.skipped++;lastKey=null;}}).finally(()=>{if(job===own)job=null;});
  }
  return {schedule,cancel,stats:()=>({...counters,pending:!!job})};
}
