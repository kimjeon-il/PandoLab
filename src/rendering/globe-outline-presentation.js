import { admitGlobeOptional } from './globe-active-budget.js';

export function createGlobeOutlinePresentation({paint,territorialAssets,planner,readScene,invalidate,reportError}){
  const {viewCull,strokePadding}=planner;
  const pendingOutlines=new Map(),outlineFailed=new Set();
  const outlineStats={outlinePlans:0,outlineDownloads:0};
  let outlineTargets=new Map(),outlinePlanDirty=true,lastOutlineCamera=null,lastOutlineLod=null,outlinePaintDirty=true;
  let outlineBudgetKey=null,outlineBudgetOmitted=0;
  function cancel() {
    for (const controller of pendingOutlines.values())controller.abort();
    pendingOutlines.clear(); outlineTargets = new Map(); outlineFailed.clear(); outlinePlanDirty = outlinePaintDirty = true; lastOutlineCamera = null;
  }
  function optionalDistance(row,camera) {
    const bounds=row.bounds,eye=camera.frame.eye;
    return bounds?eye.reduce((sum,value,axis)=>sum+(value-(bounds[axis]+bounds[axis+3])/2)**2,0):Infinity;
  }
  function request(admission,requiredCost,allowOptional) {
    const {ready,camera,surface}=readScene();
    if(!ready||!camera||!surface)return;
    const lod=admission.lod,key=JSON.stringify([requiredCost.bytes,admission.limits.bytes,allowOptional]);
    if (lastOutlineCamera!==camera||lastOutlineLod!==lod||outlinePlanDirty||outlineBudgetKey!==key) {
      const cull = viewCull(strokePadding()+32), targets = new Map();
      const roleStyles = paint.roleStyles();
      for (const [slot, code] of paint.countryRoles()) {
        if (!(roleStyles[code]?.width>0&&roleStyles[code]?.alpha>0))continue;
        for (const descriptor of territorialAssets.outlineDescriptors(slot,lod,admission.selection.territorialSource)) {
          if (descriptor.bounds&&!cull(descriptor.bounds))continue;
          let target = targets.get(descriptor.key);
          if (!target) {target = {descriptor, roles:new Map()}; targets.set(descriptor.key, target);}
          target.roles.set(slot, code);
        }
      }
      const ranked=[...targets.values()].sort((a,b)=>Math.max(...b.roles.values())-Math.max(...a.roles.values())||
        optionalDistance(a.descriptor,camera)-optionalDistance(b.descriptor,camera));
      const admitted=admitGlobeOptional(allowOptional?ranked.map(row=>row.descriptor):[],{required:requiredCost,limits:admission.limits});
      const kept=new Set(admitted.rows.map(row=>row.key));
      outlineBudgetOmitted=targets.size-kept.size;outlineBudgetKey=key;
      for (const id of targets.keys())if (!kept.has(id))targets.delete(id);
      const changed = targets.size!==outlineTargets.size||[...targets].some(([key, row]) => {
        const previous = outlineTargets.get(key);
        return !previous||previous.roles.size!==row.roles.size||[...row.roles].some(([slot, code]) => previous.roles.get(slot)!==code);
      });
      if (changed) {
        for (const key of outlineFailed)if (!targets.has(key))outlineFailed.delete(key);
        outlineTargets = targets; outlinePaintDirty = true;
      }
      lastOutlineCamera = camera; lastOutlineLod=lod; outlinePlanDirty = false; outlineStats.outlinePlans++;
      for (const [key, controller] of pendingOutlines)if (!outlineTargets.has(key)) {pendingOutlines.delete(key); controller.abort();}
      for (const [key, {descriptor}] of outlineTargets) {
        if (pendingOutlines.has(key)||surface.hasOutlines(key)||outlineFailed.has(key))continue;
        const controller = new AbortController(); pendingOutlines.set(key, controller); outlineStats.outlineDownloads++;
        territorialAssets.loadOutlines(descriptor, controller.signal).then(data => {
          if (readScene().disposed||controller.signal.aborted||pendingOutlines.get(key)!==controller||!outlineTargets.has(key))return;
          surface.installOutlines(key, data, descriptor); outlinePaintDirty = true; invalidate('three-outlines-ready');
        }).catch (cause => {
          if (readScene().disposed||controller.signal.aborted)return;
          outlineFailed.add(key);
          if (!cause?.memoryPressure)reportError(cause,'선택 윤곽선을 불러오지 못했습니다.','PL-THREE-OUTLINE-001');
        }).finally(() => {if (pendingOutlines.get(key)===controller)pendingOutlines.delete(key);});
      }
    }
    if (outlinePaintDirty) {
      surface.setOutlinePaint(new Map([...outlineTargets].map(([key, row]) => [key, row.roles])), paint.roleStyles(), paint.outlineColor());
      outlinePaintDirty = false;
    }
  }
  function invalidatePlan(){outlinePlanDirty=true;}
  function invalidatePaint(){outlinePlanDirty=outlinePaintDirty=true;}
  function reset(){cancel();outlineBudgetKey=null;outlineBudgetOmitted=0;}
  return {request,cancel,reset,invalidatePlan,invalidatePaint,retry:()=>{outlineFailed.clear();invalidatePlan();},
    canRetain:lod=>lastOutlineLod===lod&&!outlinePlanDirty&&!outlinePaintDirty,
    needsCancel:lod=>lastOutlineLod!==lod,
    hasWork:()=>Boolean(outlineTargets.size||pendingOutlines.size),
    omitted:()=>outlineBudgetOmitted,stats:()=>({...outlineStats})};
}
