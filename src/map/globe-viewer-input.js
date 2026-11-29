// Transient gestures own their input state; the renderer owns the camera.
const centerOf = ([a, b]) => [(a[0]+b[0])/2,(a[1]+b[1])/2];
const span = ([a, b]) => Math.max(1, Math.hypot(a[0]-b[0], a[1]-b[1]));
export function createGlobeViewerInput({
  getCamera, getViewport, setCamera, invalidate, beforeMovement, onMovementStart, onMovementEnd, signal,
}) {
  const events = new Map(), pointers = new Map();
  let moving = false, moveTimer, velocity, pointerTravel = 0, lastPointerMove = 0, pending = null;
  let motion=null;
  const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));
  function recordMotion(kind,from,to,zoom){
    const now=performance.now(),prior=motion?.kind===kind&&now-motion.time<140?motion:null;
    const dt=prior?clamp(now-prior.time,8,80):16,blend=.55;
    const vx=kind==='wheel'?0:(to[0]-from[0])/dt,vy=kind==='wheel'?0:(to[1]-from[1])/dt,vz=kind==='pan'?0:zoom/dt;
    motion={kind,time:now,point:to,vx:prior?prior.vx*(1-blend)+vx*blend:vx,vy:prior?prior.vy*(1-blend)+vy*blend:vy,vz:prior?prior.vz*(1-blend)+vz*blend:vz};
  }
  function predict(){
    const camera=getCamera(),viewport=getViewport();
    if(!moving||!camera||!viewport||!motion)return null;
    const age=Math.max(0,performance.now()-motion.time);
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
    const gesture=pending;pending=null;
    const camera=getCamera();
    if(!gesture||!camera)return false;
    const next=gesture.kind==='wheel'?camera.zoomAt(gesture.to,gesture.zoom):
      gesture.kind==='pinch'?camera.drag(gesture.from,gesture.to).zoomAt(gesture.to,gesture.zoom):
      camera.drag(gesture.from,gesture.to);
    setCamera(next,{invalidateFrame:false});return true;
  }
  function queueGesture(kind,from,to,zoom=0){
    recordMotion(kind,from,to,zoom);
    if(pending&&pending.kind!==kind)flushInput();
    const first=!pending;
    if(first)pending={kind,from,to,zoom:0};
    pending.to=to;
    if(kind!=='pan'){
      const current=getCamera().view?.zoom;
      const accumulated=pending.zoom+zoom;
      pending.zoom=Number.isFinite(current)?Math.max(-2-current,Math.min(22-current,accumulated)):accumulated;
    }
    if(first)invalidate('three-camera-input');
  }
  function finishMovement() {
    clearTimeout(moveTimer); if (!moving)return;
    flushInput();
    moving = false; velocity = null; motion=null; emit('moveend'); onMovementEnd();
  }
  function beginMovement() {
    clearTimeout(moveTimer); if (moving)return;
    beforeMovement(); moving = true; emit('movestart'); onMovementStart();
  }
  function attach(canvas) {
  function screenPoint(event) {const rect = canvas.getBoundingClientRect(); return [event.clientX-rect.left, event.clientY-rect.top];}
    const listen = (type, fn, options) => canvas.addEventListener(type, fn, {signal, ...options});
    listen('pointerdown', event => {
      if (!getCamera()||event.button!==0)return;
      // Finish any queued wheel math before a pointer changes the gesture.
      clearTimeout(moveTimer);flushInput();
      if (!pointers.size)pointerTravel = 0;
      velocity = null;lastPointerMove=performance.now();pointers.set(event.pointerId, screenPoint(event)); canvas.setPointerCapture(event.pointerId);
    });
    listen('pointermove', event => {
      const point = screenPoint(event), previous = pointers.get(event.pointerId);
      if (!previous) {emit('mousemove', {point, originalEvent:event}); return;}
      if (pointers.size>2)return;
      const now = performance.now(), dt = Math.max(8, now-lastPointerMove); lastPointerMove = now;
      pointerTravel+=Math.hypot(point[0]-previous[0], point[1]-previous[1]);
      pointers.set(event.pointerId, point);
      if (pointerTravel<3&&pointers.size===1)return;
      beginMovement();
      if (pointers.size===1) {
        velocity = [(point[0]-previous[0])/dt,(point[1]-previous[1])/dt];
        queueGesture('pan',previous,point);
      }else {
        const other = [...pointers].find(([id]) => id!==event.pointerId)[1], from = centerOf([previous, other]), to = centerOf([point, other]);
        velocity = null; queueGesture('pinch',from,to,Math.log2(span([point,other])/span([previous,other])));
      }
    });
    const end = event => {
      if (!pointers.has(event.pointerId))return;
      flushInput();pointers.delete(event.pointerId);if(pointers.size)return;
      if (event.type==='pointerup'&&pointerTravel<3&&!moving)emit('click', {point:screenPoint(event), originalEvent:event});
      if (event.type!=='pointerup'||matchMedia('(prefers-reduced-motion: reduce)').matches||performance.now()-lastPointerMove>75||!velocity)finishMovement();
      else invalidate('three-inertia');
    };
    for (const type of ['pointerup','pointercancel','lostpointercapture'])listen(type, end);
    listen('pointerleave', () => emit('mouseout'));
    listen('wheel', event => {
      if (!getCamera())return; event.preventDefault(); beginMovement(); velocity = null;
      const units = event.deltaMode===1?16:event.deltaMode===2?getViewport().height:1;
      const point=screenPoint(event);
      queueGesture('wheel',point,point,Math.max(-1,Math.min(1,-event.deltaY*units/400)));
      moveTimer = setTimeout(finishMovement, 140);
    }, {passive:false});
  }

  function advanceInertia() {
    if (moving&&!pointers.size&&velocity) {
      const now = performance.now(), elapsed = Math.max(0, now-lastPointerMove); lastPointerMove = now;
      // Bound a single camera step, but decay velocity by actual wall time.
      // Slow asset preparation or software rendering must not prolong inertia.
      const dt = Math.min(32, elapsed), point = getCamera().frame.center;
      velocity = velocity.map(value => value*Math.exp(-elapsed/135));
      if (Math.hypot(...velocity)<0.02)finishMovement();
      else setCamera(getCamera().drag(point, [point[0]+velocity[0]*dt, point[1]+velocity[1]*dt]));
    }
  }
  function panBy(dx, dy) {if (!getCamera())return false; beginMovement();flushInput(); const point = getCamera().frame.center; setCamera(getCamera().drag(point, [point[0]+dx, point[1]+dy])); finishMovement(); return true;}
  function dispose() {
    clearTimeout(moveTimer);pending=null;
    events.clear();
    pointers.clear();
  }
  return Object.freeze({attach, subscribeInput, emit,predict, isMoving:() => moving, flushInput, advanceInertia, panBy, dispose});
}
