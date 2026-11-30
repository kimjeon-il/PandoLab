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
