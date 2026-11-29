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
  const queued=[];
  let hoverEvent=null,hoverFrame=null,screenRect=null,rectViewport=null;
  const clearGestures=()=>{pending=null;queued.length=0;};
  const inputStats={hoverEvents:0,hoverDispatches:0,coalescedGestures:0};
  const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));
  function subscribeInput(type, callback) {
    if (!events.has(type))events.set(type, new Set());
    events.get(type).add(callback); return () => events.get(type)?.delete(callback);
  }
  function emit(type, event = {}) {for (const callback of events.get(type)??[])callback(event);}
  // Coalesce event bursts before the next map frame. Camera math and
  // invalidation must not scale with the input device's sampling rate.
  function flushInput(){
    screenRect=null;
    const camera=getCamera();
    if(!pending||!camera)return false;
    let next=camera;
    // Apply the accumulated endpoint once per animation frame. Never
    // split an input into artificial map frames while data is loading.
    while(pending){
      const gesture=pending;pending=queued.shift()??null;
      next=gesture.kind==='wheel'?next.zoomAt(gesture.to,gesture.zoom):
        gesture.kind==='pinch'?next.drag(gesture.from,gesture.to).zoomAt(gesture.to,gesture.zoom):
        next.drag(gesture.from,gesture.to);
    }
    setCamera(next,{invalidateFrame:false});return true;
  }
  function queueGesture(kind,from,to,zoom=0){
    const first=!pending,tail=queued.at(-1)??pending;
    const anchorChanged=kind==='wheel'&&tail?.kind===kind&&Math.hypot(to[0]-tail.to[0],to[1]-tail.to[1])>12;
    let target=tail;
    if(!target||target.kind!==kind||anchorChanged){
      // A gesture boundary changes the anchor. Apply preceding motion
      // instead of dropping it or scheduling an extra rendered frame.
      if(queued.length>=4)flushInput();
      target={kind,from,to,zoom:0};
      if(!pending)pending=target;
      else queued.push(target);
    }else inputStats.coalescedGestures++;
    if(kind!=='wheel')target.to=to;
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
    clearTimeout(moveTimer);if(!moving)return;
    if(!force)flushInput();
    moving=false;velocity=null;emit('moveend');onMovementEnd();
  }
  function beginMovement(){
    clearTimeout(moveTimer);cancelHover();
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
      // Finish any queued wheel math before a pointer changes the gesture.
      clearTimeout(moveTimer);cancelHover();flushInput();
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
      if(event.type!=='pointerup'){clearGestures();velocity=null;if(!pointers.size)finishMovement({force:true});return;}
      if(pointers.size){velocity=null;return;}
      if(pointerTravel<3&&!moving)emit('click',{point:screenPoint(event,true),originalEvent:event});
      if(reducedMotion()||now()-lastPointerMove>75||!velocity)finishMovement();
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
    // The accepted bitmap remains on screen while the latest camera's
    // required data is prepared. Only idle inertia is stopped.
    if(moving&&!pointers.size&&velocity){velocity=null;finishMovement();}
  }
  function onFramePresented(){advanceInertia();}
  function onFrameUnavailable(){velocity=null;if(moving&&!pointers.size)finishMovement({force:true});}
  function resetFrameWait({finish=true}={}){clearGestures();cancelHover();screenRect=null;velocity=null;if(finish&&moving&&!pointers.size)finishMovement({force:true});}
  function advanceInertia() {
    if (!pending&&moving&&!pointers.size&&velocity) {
      const time = now(), elapsed = Math.max(0, time-lastPointerMove); lastPointerMove = time;
      // Bound a single camera step, but decay velocity by actual wall time.
      // Slow asset preparation or software rendering must not prolong inertia.
      const dt = Math.min(32, elapsed), point = getCamera().frame.center;
      velocity = velocity.map(value => value*Math.exp(-elapsed/135));
      if (Math.hypot(...velocity)<0.02)finishMovement();
      else {
        const distance=Math.hypot(...velocity)*dt,step=Math.min(dt,96/Math.max(.0001,Math.hypot(...velocity)));
        if(distance>0)setCamera(getCamera().drag(point,[point[0]+velocity[0]*step,point[1]+velocity[1]*step]));
        else invalidate('three-inertia-tick');
      }
    }
  }
  function panBy(dx, dy) {if (!getCamera())return false; beginMovement(); const point = getCamera().frame.center; queueGesture('pan',point,[point[0]+dx,point[1]+dy]); flushInput();if(!pointers.size)finishMovement();return true;}
  function dispose() {
    clearTimeout(moveTimer);resetFrameWait({finish:false});
    events.clear();
    pointers.clear();
  }
  return Object.freeze({attach, subscribeInput, emit, isMoving:() => moving, flushInput, advanceInertia,onFrameDeferred,onFramePresented,onFrameUnavailable,resetFrameWait,frameStats:()=>({...inputStats,pending:!!pending,queued:queued.length}), panBy, dispose});
}
