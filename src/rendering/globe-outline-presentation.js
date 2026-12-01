import { admitGlobeOutlines } from './globe-memory-plan.js';
import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';

// Plan a padded, exact-LOD outline window. Stable selected chunks are
// retained independently of motion; obsolete owner/LOD data is never drawn.
export function createGlobeOutlinePresentation({paint,territorialAssets,planner,readScene,residency,invalidate,reportError}){
  const {strokePadding}=planner;
  const pendingOutlines=new Map(),outlineFailures=new Map();
  function clearFailure(id){outlineFailures.get(id)?.clear();outlineFailures.delete(id);}
  function clearFailures(){for(const id of outlineFailures.keys())clearFailure(id);}
  const outlineStats={outlinePlans:0,outlineDownloads:0,outlineWindowHits:0,outlinePaintUpdates:0};
  let outlineTargets=new Map(),outlinePlanDirty=true,lastOutlineLod=null,outlinePaintDirty=true,windowCull=null,lastSource=null;
  let outlineBudgetKey=null,outlineBudgetOmitted=0,queueDirty=true;
  function cancel(){
    for(const controller of pendingOutlines.values())controller.abort();
    pendingOutlines.clear();outlineTargets=new Map();clearFailures();outlinePlanDirty=outlinePaintDirty=true;
    windowCull=lastSource=null;lastOutlineLod=null;queueDirty=true;
  }
  function distance(row,camera){
    const b=row.bounds,eye=camera.frame.eye;
    return b?(eye[0]-(b[0]+b[3])/2)**2+(eye[1]-(b[1]+b[4])/2)**2+(eye[2]-(b[2]+b[5])/2)**2:Infinity;
  }
  function request(admission,requiredCost,allowOptional,{camera:overrideCamera=null,residentOnly=false}={}){
    const {ready,camera:currentCamera,viewport,surface}=readScene(),camera=overrideCamera??currentCamera;
    if(!ready||!camera||!viewport||!surface||!admission)return false;
    const lod=admission.lod,source=admission.selection.territorialSource,padding=strokePadding()+96;
    const key=JSON.stringify([requiredCost.bytes,admission.limits.bytes,allowOptional,padding,residentOnly]);
    const stable=windowCull?.stableFor(camera.frame,viewport.width,viewport.height);
    if(!stable||lastOutlineLod!==lod||lastSource!==source||outlinePlanDirty||outlineBudgetKey!==key){
      windowCull=createGlobeRangeCuller(camera.frame,viewport.width,viewport.height,padding,{track:true});
      const targets=new Map(),roleStyles=paint.roleStyles();
      if(allowOptional)for(const [slot,code] of paint.countryRoles()){
        if(!(roleStyles[code]?.width>0&&roleStyles[code]?.alpha>0))continue;
        for(const descriptor of territorialAssets.outlineDescriptors(slot,lod,source)){
          if(descriptor.bounds&&!windowCull(descriptor.bounds)||residentOnly&&!surface.hasOutlines(descriptor.key))continue;
          let target=targets.get(descriptor.key);
          if(!target){target={descriptor,roles:new Map(),priority:0};targets.set(descriptor.key,target);}
          target.roles.set(slot,code);target.priority=Math.max(target.priority,code);
        }
      }
      const ranked=[...targets.values()].sort((a,b)=>b.priority-a.priority||
        Number(surface.hasOutlines(b.descriptor.key))-Number(surface.hasOutlines(a.descriptor.key))||
        distance(a.descriptor,camera)-distance(b.descriptor,camera));
      const admitted=admitGlobeOutlines(ranked.map(row=>row.descriptor),{required:requiredCost,limits:admission.limits,resident:row=>surface.hasOutlines(row.key)});
      const kept=new Set(admitted.map(row=>row.key));
      outlineBudgetOmitted=targets.size-kept.size;outlineBudgetKey=key;
      const next=new Map(ranked.filter(row=>kept.has(row.descriptor.key)).map(row=>[row.descriptor.key,row]));
      const changed=next.size!==outlineTargets.size||[...next].some(([id,row])=>{
        const previous=outlineTargets.get(id);
        return !previous||previous.roles.size!==row.roles.size||[...row.roles].some(([slot,code])=>previous.roles.get(slot)!==code);
      });
      if(changed){for(const id of outlineFailures.keys())if(!next.has(id))clearFailure(id);outlineTargets=next;outlinePaintDirty=true;}
      lastOutlineLod=lod;lastSource=source;outlinePlanDirty=false;queueDirty=true;outlineStats.outlinePlans++;
      for(const [id,controller] of pendingOutlines)if(!outlineTargets.has(id)){pendingOutlines.delete(id);controller.abort();}
    }else outlineStats.outlineWindowHits++;
    // Limit background fanout; completion wakes the next batch. Existing
    // chunks are painted immediately, without waiting for the full window.
    if(allowOptional&&!residentOnly&&queueDirty){
      queueDirty=false;
      for(const [id,{descriptor}] of outlineTargets){
      if(pendingOutlines.size>=4)break;
      if(pendingOutlines.has(id)||surface.hasOutlines(id))continue;
      const failed=outlineFailures.get(id);if(failed&&!failed.allow(id,false))continue;
      const controller=new AbortController();pendingOutlines.set(id,controller);outlineStats.outlineDownloads++;
      territorialAssets.loadOutlines(descriptor,controller.signal).then(data=>{
        if(readScene().disposed||controller.signal.aborted||pendingOutlines.get(id)!==controller||!outlineTargets.has(id))return;
        surface.installOutlines(id,data,descriptor);clearFailure(id);outlinePaintDirty=true;
      }).catch(cause=>{
        if(readScene().disposed||controller.signal.aborted)return;
        let failures=outlineFailures.get(id);
        if(!failures){failures=createGlobePlanFailures({residency,onRetry:()=>{queueDirty=true;invalidate('three-outline-memory-recovered');}});outlineFailures.set(id,failures);}
        const result=failures.fail(id,false,cause);
        if(result==='permanent')reportError(cause,'선택 윤곽선을 불러오지 못했습니다.','PL-THREE-OUTLINE-001');
      }).finally(()=>{
        if(pendingOutlines.get(id)===controller){pendingOutlines.delete(id);queueDirty=true;invalidate('three-outlines-ready');}
      });
      }
    }
    if(outlinePaintDirty){
      surface.setOutlinePaint(new Map([...outlineTargets].map(([id,row])=>[id,row.roles])),paint.roleStyles(),paint.outlineColor());
      outlinePaintDirty=false;outlineStats.outlinePaintUpdates++;
    }
    return allowOptional;
  }
  function onEvicted(id){if(outlineTargets.has(id)){queueDirty=outlinePaintDirty=true;invalidate('three-outline-evicted');}}
  function invalidatePlan(){outlinePlanDirty=true;}
  function invalidatePaint(){outlinePlanDirty=outlinePaintDirty=true;}
  function reset(){cancel();outlineBudgetKey=null;outlineBudgetOmitted=0;}
  return {request,cancel,reset,invalidatePlan,invalidatePaint,onEvicted,retry:()=>{clearFailures();invalidatePlan();},
    canRetain:lod=>lastOutlineLod===lod&&!outlinePlanDirty&&!outlinePaintDirty,
    needsCancel:lod=>lastOutlineLod!==lod,hasWork:()=>Boolean(outlineTargets.size||pendingOutlines.size),
    stats:()=>({...outlineStats,memoryOmitted:outlineBudgetOmitted})};
}
