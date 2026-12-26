// Transient gestures own their input state; the renderer owns the camera.
const centerOf = ([a, b]) => [(a[0]+b[0])/2,(a[1]+b[1])/2];
const span = ([a, b]) => Math.max(1, Math.hypot(a[0]-b[0], a[1]-b[1]));
const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));
const WHEEL_TAU=52, WHEEL_EPSILON=.002, WHEEL_SETTLE_MS=180;
const INERTIA_TAU=45, INERTIA_MIN_SPEED=.025, INERTIA_MAX_STEP=12,INERTIA_MAX_SPEED=1.2;
const INERTIA_RELEASE_MAX_AGE_MS=50;
export const GLOBE_INERTIA_MAX_MS=100;
export const globeInertiaDistanceLimit=viewport=>Math.max(0,Math.min(24,Math.min(viewport?.width??0,viewport?.height??0)*.04));

// Integrate exponential decay over the portion that can actually be shown
// this frame. A long stall still consumes wall-clock velocity, not distance.
export function globeInertiaStep(velocity,elapsed){
  const dt=Math.max(0,elapsed),visible=Math.min(32,dt),decay=Math.exp(-dt/INERTIA_TAU);
  const integral=Math.exp(-(dt-visible)/INERTIA_TAU)*INERTIA_TAU*(-Math.expm1(-visible/INERTIA_TAU));
  const speed=Math.hypot(...velocity),factor=Math.min(integral,INERTIA_MAX_STEP/Math.max(.0001,speed));
  return {velocity:velocity.map(value=>value*decay),delta:velocity.map(value=>value*factor)};
}

export function createGlobeViewerInput({
  getCamera, readNorthUp=()=>true, getPresentedCamera=()=>null, getViewport, setCamera, invalidate, beforeMovement, onMovementStart, onMovementEnd, signal,
  now=()=>performance.now(),reducedMotion=()=>globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches===true,
  requestFrame=fn=>globalThis.requestAnimationFrame(fn),cancelFrame=id=>globalThis.cancelAnimationFrame(id),
  setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),
}) {
  const events = new Map(), pointers = new Map();
  let northFrame=null;
  let moving = false, moveTimer, velocity, pointerTravel = 0, lastPointerMove = 0, pending = null;
  let dragOrigin=null,dragStarted=false;
  let wheel=null,wheelWake=false,wheelIdle=true,inertiaAt=null,inertiaDeadline=null,inertiaRemaining=0,inertiaTimer=null,inertiaRequested=false;
  const queued=[];
  let hoverEvent=null,hoverFrame=null,screenRect=null,rectViewport=null;
  const clearGestures=()=>{pending=null;queued.length=0;};
  function clearInertia(){
    if(inertiaTimer!==null){clearTimer(inertiaTimer);inertiaTimer=null;}
    velocity=null;inertiaAt=null;inertiaDeadline=null;inertiaRemaining=0;inertiaRequested=false;
  }
  const clearAnimation=()=>{wheel=null;wheelWake=false;wheelIdle=true;clearInertia();};
  const inputStats={hoverEvents:0,hoverDispatches:0,coalescedGestures:0,wheelSteps:0,inertiaSteps:0,deferredMotionFrames:0,wheelCatchUps:0,wheelDeferredWakes:0,inertiaDistance:0,inertiaDeadlineStops:0,inertiaDistanceStops:0,inertiaBlockedStops:0};
  function subscribeInput(type, callback) {
    if (!events.has(type))events.set(type, new Set());
    events.get(type).add(callback); return () => events.get(type)?.delete(callback);
  }
  function emit(type, event = {}) {for (const callback of events.get(type)??[])callback(event);}
  // Coalesce event bursts before the next map frame. Camera math and
  // invalidation must not scale with the input device's sampling rate.
  function applyGesture(camera,gesture){
    const northUp=readNorthUp(),next=camera.drag(gesture.from,gesture.to,northUp);
    return gesture.kind==='pinch'?next.zoomAt(gesture.to,gesture.zoom,northUp):next;
  }
  // A source-only forecast uses the actual queued pinch, without consuming
  // input, updating the requested camera, or preparing a visual frame.
  function peekPinchIntent(){
    const camera=getCamera();if(!camera||!pending)return null;
    const gestures=[pending,...queued].map(g=>({...g}));if(!gestures.some(g=>g.kind==='pinch'))return null;
    const zoom=camera.view.zoom+gestures.reduce((n,g)=>n+(g.kind==='pinch'?g.zoom:0),0);
    return {zoom,project:()=>gestures.reduce(applyGesture,camera)};
  }
  function flushDirectInput(){
    const camera=getCamera();
    if(!pending||!camera)return false;
    let next=camera;
    // Drag and pinch directly track the fingers; only discrete wheel
    // input uses a separate, time-based target.
    while(pending){
      const gesture=pending;pending=queued.shift()??null;
      next=applyGesture(next,gesture);
    }
    setCamera(next,{invalidateFrame:false});return true;
  }
  function flushWheel(){
    wheelWake=false;
    let camera=getCamera();
    if(!wheel||!camera)return false;
    // Distinct cursor anchors are compositional camera operations, not
    // interchangeable zoom deltas. Fold them into one requested pose
    // without ever requiring a rendered intermediate frame.
    let folded=false;
    for(const prefix of wheel.prefix){
      const delta=prefix.target-camera.view.zoom;
      if(Math.abs(delta)>1e-10){camera=camera.zoomAt(prefix.point,delta,readNorthUp());folded=true;}
    }
    wheel.prefix.length=0;
    let remaining=wheel.target-camera.view.zoom;
    // Reverse from the actually visible pose if the new target crosses it.
    // No unseen pose is a prerequisite for accepting a newer wheel input.
    if(!folded&&wheel.awaiting&&remaining&&Math.sign(remaining)!==Math.sign(wheel.lastStep)){
      const presented=getPresentedCamera();
      if(presented&&presented!==camera&&(wheel.target-presented.view.zoom)*wheel.lastStep<=0){
        camera=presented;remaining=wheel.target-camera.view.zoom;
        if(Math.abs(remaining)<1e-10){
          wheel.lastStep=0;
          setCamera(camera,{invalidateFrame:false});
          return true;
        }
      }
    }
    if(Math.abs(remaining)<1e-10){
      if(!folded)return false;
      wheel.awaiting=true;wheel.lastStep=0;
      setCamera(camera,{invalidateFrame:false});inputStats.wheelSteps++;return true;
    }
    const time=now(),dt=Math.max(0,time-wheel.at);
    // Smooth a responsive display using actual wall time. A blocked step
    // or an expired interpolation goes directly to the latest endpoint,
    // not through a queue of obsolete poses. No 32 ms or zoom-step cap.
    const jump=wheel.blocked||time>=wheel.deadline;
    const step=reducedMotion()||jump||Math.abs(remaining)<=WHEEL_EPSILON?remaining:
      remaining*(-Math.expm1(-dt/WHEEL_TAU));
    if(!step&&!folded){invalidate('three-wheel-tick');return false;}
    wheel.at=time;wheel.awaiting=true;wheel.lastStep=step;
    if(jump)inputStats.wheelCatchUps++;
    setCamera(step?camera.zoomAt(wheel.point,step,readNorthUp()):camera,{invalidateFrame:false});
    inputStats.wheelSteps++;return true;
  }
  function flushInput(){
    screenRect=null;
    const direct=flushDirectInput(),zoom=flushWheel();
    return direct||zoom;
  }
  function queueWheel(point,delta){
    const camera=getCamera(),time=now();
    if(!wheel)wheel={target:camera.view.zoom,point,prefix:[],at:time-1000/60,awaiting:false,lastStep:0,blocked:false,deadline:time+WHEEL_SETTLE_MS};
    else {
      inputStats.coalescedGestures++;
      if(Math.hypot(point[0]-wheel.point[0],point[1]-wheel.point[1])>12){
        // Bound distinct anchor work even during a long frame stall.
        // Folding at the cap changes only the requested camera; it does
        // not submit a frame or introduce a resource-wait waypoint.
        if(wheel.prefix.length>=8)flushWheel();
        wheel.prefix.push({point:wheel.point,target:wheel.target});
      }
    }
    wheel.target=clamp(wheel.target+delta,-2,22);wheel.point=point;wheelIdle=false;
    wheel.deadline=time+WHEEL_SETTLE_MS;
    if(!wheelWake){wheelWake=true;invalidate('three-camera-input');}
  }
  function queueGesture(kind,from,to,zoom=0){
    const first=!pending,tail=queued.at(-1)??pending;
    let target=tail;
    if(!target||target.kind!==kind){
      // A direct gesture boundary retains the existing bounded queue.
      if(queued.length>=4)flushDirectInput();
      target={kind,from,to,zoom:0};
      if(!pending)pending=target;
      else queued.push(target);
    }else inputStats.coalescedGestures++;
    target.to=to;
    if(kind!=='pan'){
      const current=getCamera().view?.zoom,other=(pending!==target?pending?.zoom??0:0)+queued.reduce((sum,row)=>sum+(row!==target?row.zoom:0),0);
      const accumulated=target.zoom+zoom;
      target.zoom=Number.isFinite(current)?clamp(accumulated,-2-current-other,22-current-other):accumulated;
    }
    if(first)invalidate('three-camera-input');
  }
  function cancelHover(){
    hoverEvent=null;
    if(hoverFrame!==null){cancelFrame(hoverFrame);hoverFrame=null;}
  }
  function finishMovement({force=false}={}){
    clearTimer(moveTimer);moveTimer=null;if(!moving)return;
    if(!force)flushDirectInput();
    clearAnimation();moving=false;emit('moveend');onMovementEnd();
  }
  // Only an unaccepted inertia-only step may be withdrawn. Never drop
  // the user's final drag endpoint just because that endpoint is cold.
  function stopInertia(reason,{withdraw=false}={}){
    if(inertiaAt===null)return;
    if(reason==='deadline')inputStats.inertiaDeadlineStops++;
    if(reason==='distance')inputStats.inertiaDistanceStops++;
    if(reason==='blocked')inputStats.inertiaBlockedStops++;
    if(withdraw&&inertiaRequested){
      const presented=getPresentedCamera();
      if(presented&&presented!==getCamera())setCamera(presented);
    }
    finishMovement();
  }
  function interruptAnimation({rebase=false}={}){
    clearAnimation();clearTimer(moveTimer);moveTimer=null;
    // A fresh gesture grabs the actual globe. This also covers a direct
    // drag whose pointer was released while the final pose was still
    // awaiting resources; do not inherit that invisible displacement.
    if(northFrame!==null){
      cancelFrame(northFrame);northFrame=null;
      if(readNorthUp()&&getCamera())setCamera(getCamera().northAt(1));
    }else if(rebase){
      const presented=getPresentedCamera();
      if(presented&&presented!==getCamera())setCamera(presented);
    }
  }
  function beginMovement(){
    clearTimer(moveTimer);moveTimer=null;cancelHover();
    if(moving)return;
    beforeMovement();moving=true;emit('movestart');onMovementStart();
  }
  function syncNorthUp(){
    if(!readNorthUp()){
      if(northFrame!==null){interruptAnimation();finishMovement({force:true});}
      return;
    }
    flushDirectInput();
    const start=getCamera();
    if(!start)return;
    interruptAnimation();
    if(!start.view.bearing&&!start.view.roll){finishMovement({force:true});return;}
    beginMovement();
    const started=now();
    const tick=()=>{
      const t=clamp((now()-started)/280,0,1);
      northFrame=t<1?requestFrame(tick):null;
      setCamera(start.northAt(t*t*(3-2*t)));
      if(t===1)finishMovement({force:true});
    };
    if(reducedMotion()){setCamera(start.northAt(1));finishMovement({force:true});}
    else northFrame=requestFrame(tick);
  }
  function attach(canvas) {
    function screenPoint(event,fresh=false){
      const viewport=getViewport();
      if(fresh||!screenRect||rectViewport!==viewport){screenRect=canvas.getBoundingClientRect();rectViewport=viewport;}
      return [event.clientX-screenRect.left,event.clientY-screenRect.top];
    }
    function queueHover(event){
      hoverEvent=event;inputStats.hoverEvents++;
      if(hoverFrame!==null)return;
      hoverFrame=requestFrame(()=>{
        hoverFrame=null;const latest=hoverEvent;hoverEvent=null;
        if(!latest||pointers.size||moving)return;
        inputStats.hoverDispatches++;emit('mousemove',{point:screenPoint(latest,true),originalEvent:latest});
      });
    }
    const listen = (type, fn, options) => canvas.addEventListener(type, fn, {signal, ...options});
    listen('pointerdown', event => {
      if (!getCamera()||event.button!==0)return;
      // Only the start of a new gesture rebases to the visible globe.
      // Adding another finger must keep the existing gesture trajectory.
      cancelHover();flushDirectInput();interruptAnimation({rebase:!pointers.size});
      const point=screenPoint(event,true);
      if(!pointers.size){pointerTravel=0;dragOrigin=point;dragStarted=false;}
      else dragStarted=true;
      lastPointerMove=now();pointers.set(event.pointerId,point);canvas.setPointerCapture(event.pointerId);
    });
    function movePointer(event){
      const previous=pointers.get(event.pointerId);
      if(!previous){if(!pointers.size&&!moving)queueHover(event);return;}
      const point=screenPoint(event);
      if(point[0]===previous[0]&&point[1]===previous[1])return;
      if(pointers.size>2){pointers.set(event.pointerId,point);velocity=null;return;}
      const time=now(),elapsed=time-lastPointerMove,dt=clamp(elapsed,8,80);lastPointerMove=time;
      pointerTravel+=Math.hypot(point[0]-previous[0], point[1]-previous[1]);
      pointers.set(event.pointerId, point);
      if (pointerTravel<3&&pointers.size===1)return;
      if(wheel)interruptAnimation({rebase:false});
      beginMovement();
      if (pointers.size===1) {
        const vx=(point[0]-previous[0])/dt,vy=(point[1]-previous[1])/dt;
        const blend=1-Math.exp(-dt/32),prior=elapsed<=80?velocity:null;
        velocity=prior?[prior[0]+(vx-prior[0])*blend,prior[1]+(vy-prior[1])*blend]:[vx,vy];
        const speed=Math.hypot(...velocity);if(speed>INERTIA_MAX_SPEED)velocity=velocity.map(value=>value*INERTIA_MAX_SPEED/speed);
        // Crossing the click threshold consumes the whole initial drag,
        // not only the last event's displacement.
        queueGesture('pan',dragStarted?previous:dragOrigin??previous,point);dragStarted=true;
      }else {
        const other = [...pointers].find(([id]) => id!==event.pointerId)[1], from = centerOf([previous, other]), to = centerOf([point, other]);
        velocity = null;dragStarted=true;queueGesture('pinch',from,to,Math.log2(span([point,other])/span([previous,other])));
      }
    }
    listen('pointermove',movePointer);
    const end = event => {
      if (!pointers.has(event.pointerId))return;
      // Pointer capture can end before the last move event is delivered.
      // Preserve a genuine final displacement, never synthesize inertia
      // from an unchanged release point.
      if(event.type==='pointerup'&&Number.isFinite(event.clientX)&&Number.isFinite(event.clientY))movePointer(event);
      pointers.delete(event.pointerId);
      if(event.type!=='pointerup'){clearGestures();clearAnimation();if(!pointers.size)finishMovement({force:true});return;}
      if(pointers.size){velocity=null;dragOrigin=pointers.values().next().value;dragStarted=true;return;}
      dragOrigin=null;dragStarted=false;
      if(pointerTravel<3&&!moving)emit('click',{point:screenPoint(event,true),originalEvent:event});
      const releasedAt=now(),age=Math.max(0,releasedAt-lastPointerMove);
      if(reducedMotion()||age>INERTIA_RELEASE_MAX_AGE_MS||!velocity||Math.hypot(...velocity)<INERTIA_MIN_SPEED||globeInertiaDistanceLimit(getViewport())<=0)finishMovement();
      else {
        velocity=velocity.map(value=>value*Math.exp(-age/INERTIA_TAU));
        inertiaAt=releasedAt;inertiaDeadline=releasedAt+GLOBE_INERTIA_MAX_MS;
        inertiaRemaining=globeInertiaDistanceLimit(getViewport());inertiaRequested=false;
        inertiaTimer=setTimer(()=>{inertiaTimer=null;stopInertia('deadline',{withdraw:true});},GLOBE_INERTIA_MAX_MS);
        // The final direct gesture is flushed and presented before inertia
        // can request its first additional camera displacement.
        invalidate('three-inertia');
      }
    };
    for (const type of ['pointerup','pointercancel','lostpointercapture'])listen(type, end);
    listen('pointerleave',()=>{cancelHover();emit('mouseout');});
    listen('wheel', event => {
      if (!getCamera())return; event.preventDefault();
      if(inertiaAt!==null||northFrame!==null)interruptAnimation({rebase:true});
      beginMovement();velocity=null;inertiaAt=null;
      const units = event.deltaMode===1?16:event.deltaMode===2?getViewport().height:1;
      const point=screenPoint(event);
      queueWheel(point,clamp(-event.deltaY*units/400,-1,1));
      moveTimer=setTimer(()=>{
        moveTimer=null;wheelIdle=true;
        if(!pointers.size&&!wheel)finishMovement();
      },140);
    }, {passive:false});
  }

  function onFrameDeferred(){
    if(moving&&(wheel||inertiaAt!==null))inputStats.deferredMotionFrames++;
    if(!wheel){
      if(inertiaAt!==null&&inertiaRequested)stopInertia('blocked',{withdraw:true});
      else if(inertiaAt!==null&&now()>=inertiaDeadline)stopInertia('deadline');
      return;
    }
    wheel.blocked=true;
    // Request the endpoint once if an intermediate pose was blocked.
    // Once the endpoint is requested, wait for normal resource wakeups;
    // repeated deferrals cannot start a busy animation loop.
    const camera=getCamera();
    if(camera&&Math.abs(wheel.target-camera.view.zoom)>1e-10&&!wheelWake){
      wheelWake=true;inputStats.wheelDeferredWakes++;
      invalidate('three-wheel-skip-blocked-step');
    }
  }
  function onFramePresented({caughtUp=true}={}){
    if(!caughtUp)return;
    if(wheel){
      wheel.awaiting=false;wheel.blocked=false;
      if(Math.abs(wheel.target-getCamera().view.zoom)<1e-10){
        wheel=null;wheelWake=false;
        if(wheelIdle&&!pointers.size)finishMovement();
      }else invalidate('three-wheel-tick');
      return;
    }
    inertiaRequested=false;
    advanceInertia();
  }
  function onFrameUnavailable(){
    clearGestures();interruptAnimation();
    if(moving&&!pointers.size)finishMovement({force:true});
  }
  function resetFrameWait({finish=true}={}){
    clearGestures();cancelHover();screenRect=null;dragOrigin=null;dragStarted=false;interruptAnimation();
    if(finish&&moving&&!pointers.size)finishMovement({force:true});
  }
  function advanceInertia() {
    if (!moving||pointers.size||inertiaAt===null||wheel)return;
    const time=now();
    // Check expiration before the queued-gesture gate. A long blocked
    // final drag must still end inertia, retaining its direct endpoint.
    if(time>=inertiaDeadline){stopInertia('deadline',{withdraw:true});return;}
    if(pending||!velocity)return;
    if(reducedMotion()){finishMovement();return;}
    const camera=getCamera();if(!camera){finishMovement({force:true});return;}
    if(inertiaRemaining<=1e-6){stopInertia('distance');return;}
    const elapsed=Math.max(0,time-inertiaAt);inertiaAt=time;
    const step=globeInertiaStep(velocity,elapsed);velocity=step.velocity;
    if(Math.hypot(...velocity)<INERTIA_MIN_SPEED){finishMovement();return;}
    const point=camera.frame.center,travel=Math.hypot(...step.delta);
    if(travel>0){
      const distance=Math.min(travel,inertiaRemaining),scale=distance/travel;
      const delta=step.delta.map(value=>value*scale);
      inertiaRemaining-=distance;inertiaRequested=true;
      inputStats.inertiaSteps++;inputStats.inertiaDistance+=distance;
      setCamera(camera.drag(point,[point[0]+delta[0],point[1]+delta[1]],readNorthUp()));
    }else invalidate('three-inertia-tick');
  }
  function panBy(dx, dy) {if (!getCamera())return false;interruptAnimation({rebase:!!wheel||inertiaAt!==null});beginMovement(); const point = getCamera().frame.center; queueGesture('pan',point,[point[0]+dx,point[1]+dy]); flushDirectInput();if(!pointers.size)finishMovement();return true;}
  function dispose() {
    if(northFrame!==null){cancelFrame(northFrame);northFrame=null;}
    resetFrameWait({finish:false});moving=false;
    events.clear();
    pointers.clear();
  }
  return Object.freeze({attach, syncNorthUp, subscribeInput, emit, isMoving:() => moving, peekPinchIntent, flushInput, advanceInertia,onFrameDeferred,onFramePresented,onFrameUnavailable,resetFrameWait,frameStats:()=>({...inputStats,pending:!!pending||!!wheel,queued:queued.length,
    wheelTarget:wheel?.target??null,wheelAwaiting:!!wheel?.awaiting,inertiaActive:inertiaAt!==null,inertiaRemaining,inertiaDeadline}), transitionAnchor:()=>wheel?.point??null,
    hasPendingCameraInput:()=>Boolean(northFrame!==null||pending||queued.length||wheel&&(wheel.prefix.length||Math.abs(wheel.target-(getCamera()?.view?.zoom??wheel.target))>1e-10)),
    panBy, dispose});
}
