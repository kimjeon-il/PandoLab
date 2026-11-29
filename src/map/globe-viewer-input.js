// Transient gestures own their input state; the renderer owns the camera.
const centerOf = ([a, b]) => [(a[0]+b[0])/2,(a[1]+b[1])/2];
const span = ([a, b]) => Math.max(1, Math.hypot(a[0]-b[0], a[1]-b[1]));
export function createGlobeViewerInput({
  getCamera, getViewport, setCamera, invalidate, beforeMovement, onMovementStart, onMovementEnd, signal,
  now=()=>performance.now(),reducedMotion=()=>matchMedia('(prefers-reduced-motion: reduce)').matches,
  requestFrame=fn=>globalThis.requestAnimationFrame(fn),cancelFrame=id=>globalThis.cancelAnimationFrame(id),
}) {
  const events = new Map(), pointers = new Map();
  let moving = false, moveTimer, velocity, pointerTravel = 0, lastPointerMove = 0, pending = null;
  let motion=null,waitingForFrame=false,waitingSince=0,catchingUp=false,endRequested=false;
  const queued=[];
  let hoverEvent=null,hoverFrame=null,screenRect=null,rectViewport=null;
  const clearGestures=()=>{pending=null;queued.length=0;};
  const backlogStats={heldFrames:0,catchupSteps:0,coalescedGestures:0,retargets:0,hoverEvents:0,hoverDispatches:0,gestureSwitches:0};
  const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));
  function recordMotion(kind,from,to,zoom){
    const time=now(),prior=motion?.kind===kind&&time-motion.time<140?motion:null;
    const dt=prior?clamp(time-prior.time,8,80):16,blend=.55;
    const vx=kind==='wheel'?0:(to[0]-from[0])/dt,vy=kind==='wheel'?0:(to[1]-from[1])/dt,vz=kind==='pan'?0:zoom/dt;
    motion={kind,time,point:to,vx:prior?prior.vx*(1-blend)+vx*blend:vx,vy:prior?prior.vy*(1-blend)+vy*blend:vy,vz:prior?prior.vz*(1-blend)+vz*blend:vz};
  }
  function predict(){
    const camera=getCamera(),viewport=getViewport();
    if(!moving||!camera||!viewport||!motion)return null;
    const age=Math.max(0,now()-motion.time);
    if(age>180)return null;
    const lead=180*Math.exp(-age/150),max=Math.min(320,Math.min(viewport.width,viewport.height)*.45),point=camera.frame.center;
    const dx=clamp(motion.vx*lead,-max,max),dy=clamp(motion.vy*lead,-max,max);
    const pan=Math.hypot(dx,dy)>4?camera.drag(point,[point[0]+dx,point[1]+dy]):camera;
    const delta=clamp(motion.vz*lead,-1.25,1.25);
    const zoom=Math.abs(delta)>.05?pan.zoomAt(motion.point,delta):null;
    return {pan,zoom,zoomDirection:Math.sign(delta),anchor:motion.point};
  }
  function subscribeInput(type, callback) {
    if (!events.has(type))events.set(type, new Set());
    events.get(type).add(callback); return () => events.get(type)?.delete(callback);
  }
  function emit(type, event = {}) {for (const callback of events.get(type)??[])callback(event);}
  // Coalesce event bursts before the next map frame. Camera math and
  // invalidation must not scale with the input device's sampling rate.
  function flushInput(){
    screenRect=null;
    const gesture=pending,camera=getCamera();
    if(waitingForFrame||!gesture||!camera)return false;
    const viewport=getViewport(),panLimit=Math.max(24,Math.min(catchingUp?64:128,Math.min(viewport.width,viewport.height)*.2));
    const zoomLimit=catchingUp?.28:.5;
    const dx=gesture.kind==='wheel'?0:gesture.to[0]-gesture.from[0],dy=gesture.kind==='wheel'?0:gesture.to[1]-gesture.from[1];
    const ratio=Math.min(1,panLimit/Math.max(1,Math.hypot(dx,dy)),zoomLimit/Math.max(.0001,Math.abs(gesture.zoom)));
    const to=gesture.kind==='wheel'?gesture.to:[gesture.from[0]+dx*ratio,gesture.from[1]+dy*ratio],delta=gesture.zoom*ratio;
    const next=gesture.kind==='wheel'?camera.zoomAt(to,delta):
      gesture.kind==='pinch'?camera.drag(gesture.from,to).zoomAt(to,delta):
      camera.drag(gesture.from,to);
    if(ratio>=1)pending=queued.shift()??null;
    else {pending={...gesture,from:to,zoom:gesture.zoom-delta};backlogStats.catchupSteps++;}
    setCamera(next,{invalidateFrame:false});return true;
  }
  function queueGesture(kind,from,to,zoom=0){
    recordMotion(kind,from,to,zoom);
    const first=!pending,tail=queued.at(-1)??pending;
    const anchorChanged=kind==='wheel'&&tail?.kind===kind&&Math.hypot(to[0]-tail.to[0],to[1]-tail.to[1])>12;
    let target=tail;
    if(!target||target.kind!==kind||anchorChanged){
      target={kind,from,to,zoom:0};
      if(!pending)pending=target;
      else if(waitingForFrame){
        clearGestures();pending=target;backlogStats.coalescedGestures++;
      }else{
        // Keep a short ordered queue rather than replay a different
        // gesture's remaining zoom at a new pointer anchor.
        if(queued.length>=4){queued.shift();backlogStats.coalescedGestures++;}
        queued.push(target);backlogStats.gestureSwitches++;
      }
    }
    if(kind!=='wheel')target.to=to;
    if(kind!=='pan'){
      const current=getCamera().view?.zoom,other=(pending!==target?pending?.zoom??0:0)+queued.reduce((sum,row)=>sum+(row!==target?row.zoom:0),0);
      const accumulated=target.zoom+zoom;
      target.zoom=Number.isFinite(current)?clamp(accumulated,-2-current-other,22-current-other):accumulated;
    }
    if(waitingForFrame||catchingUp){
      const viewport=getViewport(),limit=Math.min(256,Math.min(viewport.width,viewport.height)*.45);
      const dx=target.to[0]-target.from[0],dy=target.to[1]-target.from[1],distance=Math.hypot(dx,dy);
      if(kind!=='wheel'&&distance>limit){
        target.from=[target.to[0]-dx*limit/distance,target.to[1]-dy*limit/distance];backlogStats.coalescedGestures++;
      }
      if(Math.abs(target.zoom)>.85){target.zoom=clamp(target.zoom,-.85,.85);backlogStats.coalescedGestures++;}
    }
    if(waitingForFrame&&now()-waitingSince>=200){waitingForFrame=false;backlogStats.retargets++;invalidate('three-camera-retarget');}
    else if(first&&!waitingForFrame)invalidate('three-camera-input');
  }
  function cancelHover(){
    hoverEvent=null;
    if(hoverFrame!==null){cancelFrame(hoverFrame);hoverFrame=null;}
  }
  function finishMovement({force=false}={}){
    clearTimeout(moveTimer);if(!moving)return;
    if(pending&&!force){
      endRequested=true;velocity=null;
      if(!waitingForFrame)invalidate('three-camera-tail');
      return;
    }
    moving=false;endRequested=false;velocity=null;motion=null;emit('moveend');onMovementEnd();
  }
  function beginMovement(){
    clearTimeout(moveTimer);endRequested=false;cancelHover();
    if(moving)return;
    beforeMovement();moving=true;emit('movestart');onMovementStart();
  }
  function attach(canvas) {
    function screenPoint(event,fresh=false){
      const viewport=getViewport();
      if(fresh||!screenRect||rectViewport!==viewport){screenRect=canvas.getBoundingClientRect();rectViewport=viewport;}
      return [event.clientX-screenRect.left,event.clientY-screenRect.top];
    }
    function queueHover(event){
      hoverEvent=event;backlogStats.hoverEvents++;
      if(hoverFrame!==null)return;
      hoverFrame=requestFrame(()=>{
        hoverFrame=null;const latest=hoverEvent;hoverEvent=null;
        if(!latest||pointers.size||moving)return;
        backlogStats.hoverDispatches++;emit('mousemove',{point:screenPoint(latest,true),originalEvent:latest});
      });
    }
    const listen = (type, fn, options) => canvas.addEventListener(type, fn, {signal, ...options});
    listen('pointerdown', event => {
      if (!getCamera()||event.button!==0)return;
      // Finish any queued wheel math before a pointer changes the gesture.
      clearTimeout(moveTimer);cancelHover();endRequested=false;
      if(!pointers.size&&waitingForFrame){clearGestures();motion=null;}
      else if(!waitingForFrame)flushInput();
      if (!pointers.size)pointerTravel = 0;
      velocity = null;lastPointerMove=now();pointers.set(event.pointerId, screenPoint(event,true)); canvas.setPointerCapture(event.pointerId);
    });
    listen('pointermove', event => {
      const previous=pointers.get(event.pointerId);
      if(!previous){if(!pointers.size&&!moving)queueHover(event);return;}
      const point=screenPoint(event);
      if(pointers.size>2){pointers.set(event.pointerId,point);velocity=null;return;}
      const time=now(),elapsed=time-lastPointerMove,dt=clamp(elapsed,8,80);lastPointerMove=time;
      pointerTravel+=Math.hypot(point[0]-previous[0], point[1]-previous[1]);
      pointers.set(event.pointerId, point);
      if (pointerTravel<3&&pointers.size===1)return;
      beginMovement();
      if (pointers.size===1) {
        const vx=(point[0]-previous[0])/dt,vy=(point[1]-previous[1])/dt;
        const blend=1-Math.exp(-dt/32),prior=elapsed<=80?velocity:null;
        velocity=prior?[prior[0]+(vx-prior[0])*blend,prior[1]+(vy-prior[1])*blend]:[vx,vy];
        const speed=Math.hypot(...velocity);if(speed>4.5)velocity=velocity.map(value=>value*4.5/speed);
        queueGesture('pan',previous,point);
      }else {
        const other = [...pointers].find(([id]) => id!==event.pointerId)[1], from = centerOf([previous, other]), to = centerOf([point, other]);
        velocity = null; queueGesture('pinch',from,to,Math.log2(span([point,other])/span([previous,other])));
      }
    });
    const end = event => {
      if (!pointers.has(event.pointerId))return;
      pointers.delete(event.pointerId);
      if(event.type!=='pointerup'){clearGestures();velocity=null;motion=null;if(!pointers.size)finishMovement({force:true});return;}
      if(pointers.size){velocity=null;return;}
      if(pointerTravel<3&&!moving)emit('click',{point:screenPoint(event,true),originalEvent:event});
      if(reducedMotion()||now()-lastPointerMove>75||!velocity)finishMovement();
      else if(waitingForFrame){velocity=null;finishMovement();}
      else invalidate('three-inertia');
    };
    for (const type of ['pointerup','pointercancel','lostpointercapture'])listen(type, end);
    listen('pointerleave',()=>{cancelHover();emit('mouseout');});
    listen('wheel', event => {
      if (!getCamera())return; event.preventDefault(); beginMovement(); velocity = null;
      const units = event.deltaMode===1?16:event.deltaMode===2?getViewport().height:1;
      const point=screenPoint(event);
      queueGesture('wheel',point,point,Math.max(-1,Math.min(1,-event.deltaY*units/400)));
      moveTimer=setTimeout(()=>{if(!pointers.size)finishMovement();},140);
    }, {passive:false});
  }

  function onFrameDeferred(){
    backlogStats.heldFrames++;
    if(!waitingForFrame)waitingSince=now();
    waitingForFrame=true;catchingUp=true;
    // Do not integrate motion against a framebuffer which has not advanced.
    if(moving&&!pointers.size&&velocity){velocity=null;finishMovement();}
  }
  function onFramePresented(){
    waitingForFrame=false;
    if(pending){invalidate('three-camera-backlog');return;}
    catchingUp=false;if(endRequested){finishMovement();return;}advanceInertia();
  }
  function onFrameUnavailable(){
    const wasWaiting=waitingForFrame;waitingForFrame=false;catchingUp=false;velocity=null;
    if(moving&&!pointers.size)finishMovement({force:true});
    if(wasWaiting&&pending)invalidate('three-camera-retry-input');
  }
  function resetFrameWait({finish=true}={}){waitingForFrame=catchingUp=endRequested=false;clearGestures();cancelHover();screenRect=null;velocity=null;motion=null;if(finish&&moving&&!pointers.size)finishMovement({force:true});}
  function advanceInertia() {
    if (!waitingForFrame&&!pending&&moving&&!pointers.size&&velocity) {
      const time = now(), elapsed = Math.max(0, time-lastPointerMove); lastPointerMove = time;
      // Bound a single camera step, but decay velocity by actual wall time.
      // Slow asset preparation or software rendering must not prolong inertia.
      const dt = Math.min(32, elapsed), point = getCamera().frame.center;
      velocity = velocity.map(value => value*Math.exp(-elapsed/135));
      if (Math.hypot(...velocity)<0.02)finishMovement();
      else {
        const distance=Math.hypot(...velocity)*dt,step=Math.min(dt,96/Math.max(.0001,Math.hypot(...velocity)));
        motion={kind:'pan',time,point,vx:velocity[0],vy:velocity[1],vz:0};
        if(distance>0)setCamera(getCamera().drag(point,[point[0]+velocity[0]*step,point[1]+velocity[1]*step]));
        else invalidate('three-inertia-tick');
      }
    }
  }
  function panBy(dx, dy) {if (!getCamera())return false; beginMovement(); const point = getCamera().frame.center; queueGesture('pan',point,[point[0]+dx,point[1]+dy]); if(!waitingForFrame)flushInput();if(!pointers.size)finishMovement();return true;}
  function dispose() {
    clearTimeout(moveTimer);resetFrameWait({finish:false});
    events.clear();
    pointers.clear();
  }
  return Object.freeze({attach, subscribeInput, emit,predict, isMoving:() => moving, flushInput, advanceInertia,onFrameDeferred,onFramePresented,onFrameUnavailable,resetFrameWait,frameStats:()=>({...backlogStats,waitingForFrame,catchingUp,pending:!!pending,queued:queued.length,endRequested}), panBy, dispose});
}
