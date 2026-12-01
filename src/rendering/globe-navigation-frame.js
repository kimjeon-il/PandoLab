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

export function createGlobeNavigationFrame(){
  let target=null,blocked=null,interactive=false,recovering=false;
  let waits=0,skippedWaypoints=0,reusedPending=0,requests=0,duplicateRequests=0;
  function reset(next=null){target=next;blocked=null;interactive=false;recovering=false;}
  function request(next,{gesture=false}={}){
    if(!gesture){reset(next);return;}
    if(samePose(target,next)){
      duplicateRequests++;
      return;
    }
    requests++;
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
  function abandonWait(){blocked=null;recovering=false;interactive=false;}
  function accept(pose){
    const recoveringBefore=recovering;
    const pending=interactive&&!!target&&!samePose(pose,target);
    if(!pending){blocked=null;interactive=false;recovering=false;}
    else recovering=true;
    return {pending,settled:recoveringBefore&&!pending};
  }
  return Object.freeze({request,choose,defer,abandonWait,accept,reset,
    get target(){return target;},
    isPending:last=>interactive&&!!target&&!samePose(last,target),
    stats:last=>({waits,requests,duplicateRequests,steps:0,reversals:0,reusedPending,skippedWaypoints,
      pending:interactive&&!!target&&!samePose(last,target),
      blocked:blocked?.view??null,requested:target?.view??null,presented:last?.view??null})});
}
