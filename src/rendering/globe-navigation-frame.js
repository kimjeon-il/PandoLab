import {selectGlobeLod} from './globe-lod.js';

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
  const a=from.view,b=to.view;
  const angle=(x,y)=>x+shortestAngle(x,y)*t;
  return makeCamera({...b,center:[angle(a.center[0],b.center[0]),mix(a.center[1],b.center[1],t)],
    zoom:mix(a.zoom,b.zoom,t),bearing:angle(a.bearing,b.bearing),
    pitch:mix(a.pitch,b.pitch,t),roll:angle(a.roll,b.roll)});
}

// Try at most four forward poses against the already complete active
// pair. A failed proof must not load a page, change a lease or spin a frame.
export function residentNavigationPose({presented,target,lod,enabled=true,anchor=null,makeCamera,covers,boundaryGoal=undefined}){
  if(!presented||!target||samePose(presented,target)||
      selectGlobeLod({zoom:presented.view.zoom,enabled})!==lod)return null;
  const goal=selectGlobeLod({zoom:target.view.zoom,enabled})===lod?target:
    boundaryGoal===undefined?residentLodTransitionPose({presented,target,lod,enabled,anchor}):boundaryGoal;
  if(!goal)return null;
  for(const fraction of [1,.75,.5,.25]){
    const camera=interpolateGlobeNavigationPose(presented,goal,fraction,makeCamera);
    if(samePose(camera,presented)||selectGlobeLod({zoom:camera.view.zoom,enabled})!==lod)continue;
    const admission=covers(camera);
    if(admission)return {camera,admission};
  }
  return null;
}

export const GLOBE_NAVIGATION_RECOVERY_MS=100;

export function createGlobeNavigationFrame(){
  let target=null,blocked=null,interactive=false,recovering=false,recovery=null;
  let waits=0,skippedWaypoints=0,reusedPending=0,requests=0,duplicateRequests=0;
  let recoveryStarts=0,recoverySteps=0,recoverySkips=0,recoveryInterruptions=0;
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
  // Called only after the exact target pair is GPU-ready. The target stays
  // unchanged for planning throughout the animation. A gap in coverage
  // skips directly to the ready endpoint instead of requesting a waypoint.
  function recoveryPose({presented,makeCamera,covers,now=performance.now(),enabled=true,pair=null,base=null}){
    if(!interactive||!recovering||!target||!presented||samePose(presented,target)||!enabled)return null;
    if(recovery?.done)return null;
    const skip=()=>{recovery={done:true};recoverySkips++;return null;};
    if(recovery&&(recovery.pair!==pair||recovery.base!==base))return skip();
    const prove=camera=>{const admission=covers(camera);return admission?{camera,admission}:null;};
    if(!recovery){
      // The new tier/window may not cover the old pose. Begin at the first
      // available interior sample, never at a different LOD or missing tile.
      for(const fraction of [.125,.25,.5,.75]){
        const camera=interpolateGlobeNavigationPose(presented,target,fraction,makeCamera);
        const result=prove(camera);
        if(result){
          recovery={from:presented,fraction,at:now,pair,base,done:false};
          recoveryStarts++;recoverySteps++;return result;
        }
      }
      return skip();
    }
    const progress=Math.max(0,Math.min(1,(now-recovery.at)/GLOBE_NAVIGATION_RECOVERY_MS));
    if(progress>=1){recovery.done=true;return null;}
    const eased=progress*progress*(3-2*progress);
    const fraction=recovery.fraction+(1-recovery.fraction)*eased;
    const result=prove(interpolateGlobeNavigationPose(recovery.from,target,fraction,makeCamera));
    if(!result)return skip();
    recoverySteps++;return result;
  }
  function accept(pose){
    const recoveringBefore=recovering;
    const pending=interactive&&!!target&&!samePose(pose,target);
    if(!pending){blocked=null;interactive=false;recovering=false;recovery=null;}
    else recovering=true;
    return {pending,settled:recoveringBefore&&!pending};
  }
  return Object.freeze({request,choose,defer,abandonWait,accept,reset,recoveryPose,
    get target(){return target;},get recoveryNeeded(){return interactive&&recovering&&!recovery?.done;},
    isPending:last=>interactive&&!!target&&!samePose(last,target),
    stats:last=>({waits,requests,duplicateRequests,steps:0,reversals:0,reusedPending,skippedWaypoints,
      recoveryStarts,recoverySteps,recoverySkips,recoveryInterruptions,
      pending:interactive&&!!target&&!samePose(last,target),
      blocked:blocked?.view??null,requested:target?.view??null,presented:last?.view??null})});
}
