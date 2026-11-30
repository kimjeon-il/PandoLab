// Requested input and the next complete map pose are separate. No geometry or LOD policy lives here.
const shortAngle = (a,b)=>((b-a+540)%360)-180;

function samePose(a,b){
  if(a===b)return true;
  if(!a||!b)return false;
  const x=a.view,y=b.view;
  return x.zoom===y.zoom&&x.center[0]===y.center[0]&&x.center[1]===y.center[1]&&
    x.bearing===y.bearing&&x.pitch===y.pitch&&x.roll===y.roll;
}

function movementVector(from,to,pixelsPerDegree,viewport){
  const a=from.view,b=to.view,scale=pixelsPerDegree(a.zoom);
  const latitude=(a.center[1]+b.center[1])/2*Math.PI/180;
  return [shortAngle(a.center[0],b.center[0])*Math.max(.02,Math.cos(latitude))*scale,
    (b.center[1]-a.center[1])*scale,(b.zoom-a.zoom)*Math.min(viewport.width,viewport.height)];
}

function stepToward(from,to,viewport,createCamera,pixelsPerDegree){
  if(samePose(from,to))return to;
  const a=from.view,b=to.view,delta=movementVector(from,to,pixelsPerDegree,viewport);
  const limit=Math.max(48,Math.min(128,Math.min(viewport.width,viewport.height)*.2));
  const fraction=Math.min(1,limit/Math.max(1e-9,Math.hypot(delta[0],delta[1])),.5/Math.max(1e-9,Math.abs(b.zoom-a.zoom)));
  if(fraction>=1)return to;
  const mix=(x,y)=>x+(y-x)*fraction;
  return createCamera({...a,center:[a.center[0]+shortAngle(a.center[0],b.center[0])*fraction,mix(a.center[1],b.center[1])],
    zoom:mix(a.zoom,b.zoom),bearing:a.bearing+shortAngle(a.bearing,b.bearing)*fraction,
    pitch:mix(a.pitch,b.pitch),roll:a.roll+shortAngle(a.roll,b.roll)*fraction},viewport);
}

function stillForward(from,pending,target,pixelsPerDegree,viewport){
  const a=movementVector(from,pending,pixelsPerDegree,viewport),b=movementVector(from,target,pixelsPerDegree,viewport);
  const projection=a.reduce((sum,value,i)=>sum+value*b[i],0),length=Math.hypot(...a),distance=Math.hypot(...b);
  return length>0&&distance>0&&projection>=.8*length*length&&projection>=.7*length*distance;
}

export function createGlobeNavigationFrame({createCamera,pixelsPerDegree}){
  let target=null,blocked=null,interactive=false,recovering=false,latestPose=false;
  let waits=0,steps=0,reversals=0,reusedPending=0,skippedWaypoints=0;
  function reset(next=null){target=next;blocked=null;interactive=false;recovering=false;latestPose=false;}
  function request(next,{gesture=false,latestPose:latest=false}={}){
    if(!gesture){reset(next);return;}
    if(latest&&blocked&&!samePose(blocked,next)){blocked=null;skippedWaypoints++;}
    target=next;interactive=true;latestPose=latest;
  }
  function choose(last,viewport,{canReuse=false,covers=()=>false}={}){
    if(!target)return last;
    if(!interactive||!last||!canReuse){blocked=null;recovering=false;return target;}
    if(samePose(last,target)){blocked=null;return target;}
    // Wheel input has already evaluated the current wall-clock trajectory.
    // Never interpolate it a second time or force an older blocked pose.
    // The renderer still admits only complete coverage at the actual LOD.
    if(latestPose)return target;
    const step=stepToward(last,target,viewport,createCamera,pixelsPerDegree);
    if(blocked&&!samePose(blocked,step)){
      // A return to resident coverage must not wait for an obsolete request.
      // Otherwise keep one forward waypoint instead of chasing every input.
      if(covers(step)||!stillForward(last,blocked,target,pixelsPerDegree,viewport)){
        blocked=null;reversals++;
      }else{reusedPending++;return blocked;}
    }
    // Large moves over fully resident data still take the direct path.
    if(!recovering&&!blocked&&!samePose(step,target)&&covers(target))return target;
    if(!samePose(step,target)){recovering=true;steps++;}
    return blocked??step;
  }
  function defer(pose){if(interactive&&pose){blocked=pose;recovering=true;waits++;}}
  function abandonWait(){blocked=null;recovering=false;interactive=false;latestPose=false;}
  function accept(pose){
    const recoveringBefore=recovering;
    blocked=null;
    const pending=interactive&&!!target&&!samePose(pose,target);
    recovering=pending;
    if(!pending){interactive=false;latestPose=false;}
    return {pending,settled:recoveringBefore&&!pending};
  }
  return Object.freeze({request,choose,defer,abandonWait,accept,reset,
    get target(){return target;},
    isPending:last=>interactive&&!!target&&!samePose(last,target),
    stats:last=>({waits,steps,reversals,reusedPending,skippedWaypoints,latestPose,pending:interactive&&!!target&&!samePose(last,target),
      blocked:blocked?.view??null,requested:target?.view??null,presented:last?.view??null})});
}
