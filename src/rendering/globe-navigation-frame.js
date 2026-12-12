import {selectGlobeLod} from './globe-lod.js';
import {interpolateGlobeOrientation} from './globe-camera.js';

// Latest requested camera and accepted pixels are separate. Preparation
// is keyed by immutable catalog/geometry coverage, never by a synthetic
// sequence of camera waypoints.
function samePose(a,b){
  if(a===b)return true;
  if(!a||!b)return false;
  const x=a.view,y=b.view;
  return x.zoom===y.zoom&&x.center[0]===y.center[0]&&x.center[1]===y.center[1]&&
    x.bearing===y.bearing&&x.pitch===y.pitch&&x.roll===y.roll;
}

// A bridge uses the zoom interval of the COMPLETE published tier. It
// cannot draw a lower tier at the new requested zoom. Zoom back from the
// latest target around the real wheel anchor, keeping the original gesture
// focus. The exact target is still prepared independently, never replaced
// with this bridge as a resource-admission waypoint.
export function residentLodTransitionPose({presented,target,lod,enabled=true,anchor=null}){
  if(!enabled||!presented||!target||selectGlobeLod({zoom:presented.view.zoom})!==lod||
    selectGlobeLod({zoom:target.view.zoom})===lod)return null;
  const before=presented.view.zoom,end=target.view.zoom,sign=Math.sign(end-before);
  if(!sign)return null;
  let same=before,other=end;
  for(let i=0;i<26;i++){
    const mid=(same+other)/2;
    if(selectGlobeLod({zoom:mid})===lod)same=mid;else other=mid;
  }
  // Stay safely inside the current tier despite floating point addition
  // in zoomAt. Do not animate backwards merely to add a safety epsilon.
  const zoom=sign>0?Math.max(before,same-.001):Math.min(before,same+.001);
  const next=target.zoomAt(anchor??target.frame.center,zoom-end);
  if(selectGlobeLod({zoom:next.view.zoom})!==lod)return null;
  if(Math.abs(next.view.zoom-before)<1e-6&&
    Math.abs(((next.view.center[0]-presented.view.center[0]+540)%360)-180)<1e-5&&
    Math.abs(next.view.center[1]-presented.view.center[1])<1e-5&&
    next.view.bearing===presented.view.bearing&&next.view.pitch===presented.view.pitch&&next.view.roll===presented.view.roll)return null;
  return next;
}

const shortestAngle=(from,to)=>((to-from+540)%360)-180;
const mix=(a,b,t)=>a+(b-a)*t;

// These poses are presentation-only. They must never become input targets
// or drive catalog/geometry admission. Interpolate wrapped angles along the
// shortest path, including a crossing of the international date line.
export function interpolateGlobeNavigationPose(from,to,t,makeCamera){
  if(t<=0)return from;
  if(t>=1)return to;
  const a=from.view,b=to.view,orientation=interpolateGlobeOrientation(a,b,t);
  const angle=(x,y)=>x+shortestAngle(x,y)*t;
  return makeCamera({...b,center:orientation.center,bearing:orientation.bearing,
    zoom:mix(a.zoom,b.zoom,t),pitch:mix(a.pitch,b.pitch,t),roll:angle(a.roll,b.roll)});
}

// Try a bounded set of forward poses against the already complete active
// pair. A failed proof must not load a page, change a lease or spin a frame.
export function residentNavigationPose({presented,target,lod,enabled=true,anchor=null,makeCamera,covers,boundaryGoal=undefined}){
  if(!presented||!target||samePose(presented,target)||
      selectGlobeLod({zoom:presented.view.zoom,enabled})!==lod)return null;
  const goal=selectGlobeLod({zoom:target.view.zoom,enabled})===lod?target:
    boundaryGoal===undefined?residentLodTransitionPose({presented,target,lod,enabled,anchor}):boundaryGoal;
  if(!goal)return null;
  for(const fraction of [1,.75,.5,.25,.125,.0625,.03125]){
    const camera=interpolateGlobeNavigationPose(presented,goal,fraction,makeCamera);
    if(samePose(camera,presented)||selectGlobeLod({zoom:camera.view.zoom,enabled})!==lod)continue;
    const admission=covers(camera);
    if(admission)return {camera,admission};
  }
  return null;
}

export const GLOBE_NAVIGATION_RECOVERY_MS=100;
const recoveryFrameMs=1000/60;
const smooth=t=>t*t*(3-2*t);
const clamp01=t=>Math.max(0,Math.min(1,t));

// The target tier can begin between the old fixed fractional probes.
// Find its entrance using zoom only (no camera solve, catalog, or I/O).
export function globeRecoveryTierEntry(from,to,lod,enabled=true){
  if(lod==null||selectGlobeLod({zoom:from.view.zoom,enabled})===lod)return 0;
  if(selectGlobeLod({zoom:to.view.zoom,enabled})!==lod)return 1;
  let lo=0,hi=1;
  for(let i=0;i<24;i++){
    const mid=(lo+hi)/2;
    if(selectGlobeLod({zoom:mix(from.view.zoom,to.view.zoom,mid),enabled})===lod)hi=mid;else lo=mid;
  }
  // Stay just inside the target tier despite floating point rounding.
  return Math.min(1,hi+1e-6);
}

// Preserve the wheel anchor when the two endpoints describe the same
// geographic grab. An unstable anchor solver must never introduce a
// large extra rotation or move an unrelated drag/pinch trajectory.
export function globeRecoveryInterpolator(from,to,makeCamera,anchor=null){
  const linear=t=>interpolateGlobeNavigationPose(from,to,t,makeCamera);
  if(!anchor||from.view.zoom===to.view.zoom||
    ['bearing','pitch','roll'].some(key=>from.view[key]!==to.view[key]))return linear;
  const coordinate=to.screenToGeo?.(anchor);
  const nearAnchor=camera=>{
    const point=coordinate&&camera.projectVisibleCoordinate?.(coordinate,{allowOutsideViewport:true});
    return point&&Math.hypot(point[0]-anchor[0],point[1]-anchor[1])<=1;
  };
  if(!coordinate||!nearAnchor(from))return linear;
  return t=>{
    const normal=linear(t);
    if(t<=0||t>=1)return normal;
    const anchored=to.zoomAt(anchor,normal.view.zoom-to.view.zoom);
    if(!nearAnchor(anchored))return normal;
    // Check real camera axes before accepting a cursor-aligned preview.
    // The constrained wheel path preserves the endpoint bearing.
    if(['right','up','forward'].some(key=>normal.frame[key].reduce((sum,x,j)=>sum+x*anchored.frame[key][j],0)<.985))return normal;
    const offset=normal.projectVisibleCoordinate(anchored.view.center,{allowOutsideViewport:true});
    if(!offset||Math.hypot(offset[0]-normal.frame.center[0],offset[1]-normal.frame.center[1])>Math.min(96,normal.frame.focal*.08))return normal;
    return anchored;
  };
}

export function createGlobeNavigationFrame({onSettledCamera=()=>{}}={}){
  let target=null,blocked=null,interactive=false,recovering=false,recovery=null;
  let lastSettledCamera=null;
  let waits=0,skippedWaypoints=0,reusedPending=0,requests=0,duplicateRequests=0;
  let recoveryStarts=0,recoverySteps=0,recoverySkips=0,recoveryInterruptions=0,recoveryCoverageProbes=0,recoveryDrawFailures=0;
  function reset(next=null){target=next;blocked=null;interactive=false;recovering=false;recovery=null;}
  function request(next,{gesture=false}={}){
    if(!gesture){reset(next);return;}
    if(samePose(target,next)){
      duplicateRequests++;
      return;
    }
    requests++;
    // New real input always takes precedence over a presentation animation.
    // A later genuine resource wait may start a new recovery.
    if(recovery){recoveryInterruptions++;recovery=null;recovering=false;}
    if(blocked&&!samePose(blocked,next)){blocked=null;skippedWaypoints++;}
    target=next;interactive=true;
  }
  function choose(last){
    if(!target)return last;
    if(blocked&&samePose(blocked,target))reusedPending++;
    // A render retry always checks the newest input. Unchanged requests
    // reuse their exact plans and packet leases in the preparation owners.
    return target;
  }
  function defer(pose){
    if(interactive&&pose&&samePose(target,pose)){blocked=target;recovering=true;waits++;}
  }
  function abandonWait(){blocked=null;recovering=false;interactive=false;recovery=null;}
  function skipRecovery(){
    if(recovery?.done)return null;
    recovery={done:true};recoverySkips++;return null;
  }
  function recoveryDrawFailed(){recoveryDrawFailures++;skipRecovery();}
  // Called only after the exact target pair is GPU-ready. Start at the
  // visible pose, or as close to it as the complete target tier permits.
  // Probe only resident coverage; an unproven pose never becomes a demand.
  function recoveryPose({presented,makeCamera,covers,now=performance.now(),enabled=true,pair=null,base=null,
    lod=pair?.plan?.lod,lodEnabled=true,anchor=null}){
    if(!interactive||!recovering||!target||!presented||samePose(presented,target)||!enabled)return null;
    if(recovery?.done)return null;
    if(recovery&&(recovery.pair!==pair||recovery.base!==base))return skipRecovery();
    const prove=(interpolate,fraction)=>{
      if(fraction>=1)return null;
      const camera=interpolate(fraction);
      if(lod!=null&&selectGlobeLod({zoom:camera.view.zoom,enabled:lodEnabled})!==lod)return null;
      recoveryCoverageProbes++;
      const admission=covers(camera);return admission?{camera,admission}:null;
    };
    if(!recovery){
      const interpolate=globeRecoveryInterpolator(presented,target,makeCamera,anchor);
      const entry=globeRecoveryTierEntry(presented,target,lod,lodEnabled);
      // Give the first frame a single normal refresh interval of motion,
      // not the elapsed resource stall. Find the earliest proven interior
      // point with four forward probes and at most three refinements.
      const initial=Math.max(entry,smooth(recoveryFrameMs/GLOBE_NAVIGATION_RECOVERY_MS));
      if(initial>=1)return skipRecovery();
      let failed=initial,first=null,firstFraction=null;
      for(const fraction of [initial,...[.25,.5,.75].map(t=>mix(initial,1,t))]){
        const result=prove(interpolate,fraction);
        if(result){first=result;firstFraction=fraction;break;}
        failed=fraction;
      }
      if(!first)return skipRecovery();
      if(firstFraction>failed){
        for(let i=0;i<3;i++){
          const mid=(failed+firstFraction)/2,result=prove(interpolate,mid);
          if(result){first=result;firstFraction=mid;}else failed=mid;
        }
      }
      recovery={interpolate,fraction:firstFraction,at:now,pair,base,last:first.camera,lastTime:now,done:false};
      recoveryStarts++;recoverySteps++;return first;
    }
    const elapsed=Math.max(0,now-recovery.at);
    if(elapsed>=GLOBE_NAVIGATION_RECOVERY_MS){recovery.done=true;return null;}
    // An immediate retry must not repaint identical pixels or enqueue
    // more resource work. The ordinary endpoint path remains available.
    if(now<=recovery.lastTime){
      recoveryCoverageProbes++;
      const admission=covers(recovery.last);
      return admission?{camera:recovery.last,admission}:skipRecovery();
    }
    const fraction=mix(recovery.fraction,1,smooth(clamp01(elapsed/GLOBE_NAVIGATION_RECOVERY_MS)));
    const result=prove(recovery.interpolate,fraction);
    if(!result)return skipRecovery();
    recovery.last=result.camera;recovery.lastTime=now;
    recoverySteps++;return result;
  }
  function accept(pose){
    const recoveringBefore=recovering;
    const pending=interactive&&!!target&&!samePose(pose,target);
    if(!pending){blocked=null;interactive=false;recovering=false;recovery=null;}
    else recovering=true;
    return {pending,settled:recoveringBefore&&!pending};
  }
  function publishSettledCamera(presented,{moving=false,baselineOnly=false}={}){
    if(moving||!presented||!samePose(target,presented)||samePose(lastSettledCamera,presented))return;
    const baseline=lastSettledCamera===null;
    lastSettledCamera=presented;
    if(!baseline&&!baselineOnly)onSettledCamera(presented.view);
  }
  return Object.freeze({request,choose,defer,abandonWait,accept,reset,recoveryPose,recoveryDrawFailed,publishSettledCamera,
    resetCameraPublication:()=>{lastSettledCamera=null;},
    get target(){return target;},get recoveryNeeded(){return interactive&&recovering&&!recovery?.done;},
    isPending:last=>interactive&&!!target&&!samePose(last,target),
    stats:last=>({waits,requests,duplicateRequests,steps:0,reversals:0,reusedPending,skippedWaypoints,
      recoveryStarts,recoverySteps,recoverySkips,recoveryInterruptions,recoveryCoverageProbes,recoveryDrawFailures,
      pending:interactive&&!!target&&!samePose(last,target),
      blocked:blocked?.view??null,requested:target?.view??null,presented:last?.view??null})});
}
