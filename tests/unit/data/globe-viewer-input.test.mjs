import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobeViewerInput,globeInertiaStep,GLOBE_INERTIA_MAX_MS,globeInertiaDistanceLimit} from '../../../src/map/globe-viewer-input.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';

const size={width:1000,height:800},point=[650,350];
function harness({reduced=false}={}){
  let time=0,serial=0,starts=0,ends=0,invalidations=0,calculations=0;
  let camera=createGlobeCamera({center:[15,12],zoom:4},size),presented=camera;
  const handlers=new Map(),timers=new Map(),moves=[];
  const input=createGlobeViewerInput({getCamera:()=>camera,getPresentedCamera:()=>presented,getViewport:()=>size,
    setCamera:next=>{camera=next;calculations++;moves.push(next.view);},invalidate:()=>{invalidations++;},
    beforeMovement(){},onMovementStart(){starts++;},onMovementEnd(){ends++;},
    now:()=>time,reducedMotion:()=>reduced,setTimer:(fn,ms)=>{timers.set(++serial,{fn,at:time+ms});return serial;},clearTimer:id=>timers.delete(id)});
  input.attach({addEventListener:(type,fn)=>handlers.set(type,fn),getBoundingClientRect:()=>({left:0,top:0}),setPointerCapture(){}});
  const wheel=(deltaY,x=point[0],y=point[1])=>handlers.get('wheel')({deltaY,deltaMode:0,clientX:x,clientY:y,preventDefault(){}});
  const pointer=(type,x,y,id=1)=>handlers.get(type)({type,button:0,pointerId:id,clientX:x,clientY:y});
  function tick(ms){time+=ms;for(const [id,timer] of [...timers])if(timer.at<=time){timers.delete(id);timer.fn();}}
  function present(caughtUp=true){if(caughtUp)presented=camera;input.onFramePresented({caughtUp});}
  function frame(ms=1000/60){tick(ms);input.flushInput();present();}
  return {input,wheel,pointer,tick,present,frame,moves, get camera(){return camera;},get presented(){return presented;},
    stats:()=>({starts,ends,invalidations,calculations}),dispose:()=>input.dispose()};
}
const near=(a,b,eps=1e-8)=>assert.ok(Math.abs(a-b)<=eps,`${a} != ${b}`);

test('wheel burst is coalesced and eases to the exact target around the cursor',()=>{
  const h=harness(),anchor=h.camera.screenToGeo(point);
  try{
    for(let i=0;i<4;i++)h.wheel(-100);
    assert.equal(h.stats().invalidations,1);
    h.frame();assert.ok(h.camera.view.zoom>4&&h.camera.view.zoom<5);
    for(let i=0;i<80&&h.input.isMoving();i++){
      h.frame();const p=h.camera.projectVisibleCoordinate(anchor);
      assert.ok(p&&Math.hypot(p[0]-point[0],p[1]-point[1])<.4);
    }
    near(h.camera.view.zoom,5);assert.equal(h.stats().starts,1);assert.equal(h.stats().ends,1);
    assert.ok(h.input.frameStats().wheelSteps>1);
  }finally{h.dispose();}
});

test('deferred wheel frame skips its unseen intermediate and requests the endpoint once',()=>{
  const h=harness();
  try{
    h.wheel(-400);h.tick(16);h.input.flushInput();
    const zoom=h.camera.view.zoom,count=h.stats().calculations;
    assert.ok(zoom>4&&zoom<5);
    const wakes=h.stats().invalidations;
    h.input.onFrameDeferred();h.input.onFrameDeferred();
    assert.equal(h.stats().invalidations,wakes+1);
    h.tick(150);assert.equal(h.input.flushInput(),true);
    near(h.camera.view.zoom,5);assert.equal(h.stats().calculations,count+1);
    const finalWakes=h.stats().invalidations;
    for(let i=0;i<10;i++){h.input.onFrameDeferred();h.tick(100);assert.equal(h.input.flushInput(),false);}
    assert.equal(h.stats().invalidations,finalWakes);
    assert.equal(h.input.isMoving(),true);
    h.present();assert.equal(h.input.isMoving(),false);
    assert.equal(h.stats().ends,1);
  }finally{h.dispose();}
});

test('slow responsive frames reach the target without accumulated animation debt',()=>{
  for(const cadence of [1000/60,1000/144,50,200,1000]){
    const h=harness(),anchor=h.camera.screenToGeo(point);
    try{
      h.wheel(-400);
      let elapsed=0;
      while(h.input.isMoving()&&elapsed<180+cadence+1){h.frame(cadence);elapsed+=cadence;}
      near(h.camera.view.zoom,5);
      assert.equal(h.input.isMoving(),false);
      assert.ok(elapsed<=180+cadence+1);
      const p=h.camera.projectVisibleCoordinate(anchor);
      assert.ok(p&&Math.hypot(p[0]-point[0],p[1]-point[1])<.4);
      if(cadence>=200)assert.equal(h.input.frameStats().wheelSteps,1);
    }finally{h.dispose();}
  }
});

test('new wheel input supersedes a blocked endpoint instead of queuing more intermediate poses',()=>{
  const h=harness();
  try{
    h.wheel(-400);h.tick(16);h.input.flushInput();h.input.onFrameDeferred();
    h.tick(16);h.input.flushInput();near(h.camera.view.zoom,5);
    h.wheel(-400);h.tick(16);h.input.flushInput();near(h.camera.view.zoom,6);
    h.wheel(400);h.wheel(400);h.tick(16);h.input.flushInput();
    assert.equal(h.camera,h.presented);near(h.camera.view.zoom,4);
    h.present();h.tick(140);assert.equal(h.input.isMoving(),false);
  }finally{h.dispose();}
});

test('pointer grabs interrupt unpresented zoom without snapping to its target',()=>{
  const h=harness();
  try{
    h.wheel(-400);h.tick(16);h.input.flushInput();
    assert.ok(h.camera.view.zoom>4);h.input.onFrameDeferred();
    h.pointer('pointerdown',500,400);
    near(h.camera.view.zoom,4);assert.equal(h.input.frameStats().wheelTarget,null);
    h.tick(16);h.pointer('pointermove',515,400);h.input.flushInput();h.present();
    near(h.camera.view.zoom,4);assert.notEqual(h.camera.view.center[0],15);
  }finally{h.dispose();}
});

test('analytic inertia is refresh-rate independent and discards stall displacement',()=>{
  const initial=[.8,0];
  function travel(dt){
    let v=initial,x=0;
    for(let elapsed=0;elapsed<480;elapsed+=dt){
      const step=globeInertiaStep(v,dt);x+=step.delta[0];v=step.velocity;
    }
    return {x,v};
  }
  const fast=travel(8),slow=travel(16);
  near(fast.x,slow.x);near(fast.v[0],slow.v[0]);
  const stall=globeInertiaStep(initial,500);
  assert.ok(stall.delta[0]<3);assert.ok(stall.velocity[0]<.05);
  assert.ok(Math.hypot(...globeInertiaStep([1.2,0],32).delta)<=12+1e-9);
});

test('short geometry wait preserves inertia and long wait naturally ends it',()=>{
  const h=harness();
  try{
    h.pointer('pointerdown',500,400);h.tick(16);h.pointer('pointermove',530,400);
    h.input.flushInput();h.present();h.pointer('pointerup',530,400);
    const before=h.stats().calculations;
    h.input.onFrameDeferred();h.tick(50);
    assert.equal(h.input.frameStats().inertiaActive,true);assert.equal(h.stats().ends,0);
    h.present(false);assert.equal(h.stats().calculations,before);
    h.present();assert.ok(h.stats().calculations>before);
    h.input.onFrameDeferred();h.tick(1000);h.present();
    assert.equal(h.input.isMoving(),false);assert.equal(h.stats().ends,1);
  }finally{h.dispose();}
});

test('reduced motion uses direct wheel zoom and no release inertia',()=>{
  const h=harness({reduced:true});
  try{
    h.wheel(-100);h.frame();near(h.camera.view.zoom,4.25);h.tick(140);
    assert.equal(h.input.isMoving(),false);
    h.pointer('pointerdown',500,400);h.tick(16);h.pointer('pointermove',530,400);
    h.input.flushInput();h.present();h.pointer('pointerup',530,400);
    assert.equal(h.input.frameStats().inertiaActive,false);assert.equal(h.input.isMoving(),false);
  }finally{h.dispose();}
});

test('reversal to the visible zoom drops an obsolete waiting pose immediately',()=>{
  const h=harness();
  try{
    h.wheel(-100);h.tick(16);h.input.flushInput();
    assert.ok(h.camera.view.zoom>4);h.input.onFrameDeferred();
    h.wheel(100);h.tick(16);assert.equal(h.input.flushInput(),true);
    assert.equal(h.camera,h.presented);
    near(h.camera.view.zoom,4);h.present();h.tick(140);
    assert.equal(h.input.isMoving(),false);
  }finally{h.dispose();}
});

test('a new drag grabs the visible globe even if the previous released drag never appeared',()=>{
  const h=harness({reduced:true});
  try{
    const initial=h.camera;
    h.pointer('pointerdown',500,400);h.tick(16);h.pointer('pointermove',620,400);
    h.input.flushInput();h.input.onFrameDeferred();
    assert.notEqual(h.camera,initial);
    h.pointer('pointerup',620,400);
    assert.equal(h.input.isMoving(),false);
    h.pointer('pointerdown',500,400);
    assert.equal(h.camera,initial);
    h.tick(16);h.pointer('pointermove',510,400);h.input.flushInput();
    const expected=initial.drag([500,400],[510,400]);
    near(h.camera.view.center[0],expected.view.center[0]);
    near(h.camera.view.center[1],expected.view.center[1]);
  }finally{h.dispose();}
});

test('sequential keyboard pan requests retain their entire displacement before publication',()=>{
  const h=harness({reduced:true});
  try{
    const initial=h.camera,point=initial.frame.center;
    h.input.panBy(20,0);h.input.panBy(20,0);
    const expected=initial.drag(point,[point[0]+20,point[1]]).drag(point,[point[0]+20,point[1]]);
    near(h.camera.view.center[0],expected.view.center[0]);
    near(h.camera.view.center[1],expected.view.center[1]);
  }finally{h.dispose();}
});

test('different wheel anchors compose in input order with one requested frame',()=>{
  const h=harness({reduced:true});
  try{
    const a=[350,350],b=[700,460],initial=h.camera;
    const expected=initial.zoomAt(a,.25).zoomAt(b,.25);
    h.wheel(-100,...a);h.wheel(-100,...b);
    h.frame();
    near(h.camera.view.zoom,expected.view.zoom);
    near(h.camera.view.center[0],expected.view.center[0]);
    near(h.camera.view.center[1],expected.view.center[1]);
    assert.equal(h.stats().calculations,1);
  }finally{h.dispose();}
});

test('opposite wheel deltas at different anchors preserve the composed translation',()=>{
  const h=harness({reduced:true});
  try{
    const a=[350,350],b=[700,460],initial=h.camera;
    const expected=initial.zoomAt(a,.5).zoomAt(b,-.5);
    h.wheel(-200,...a);h.wheel(200,...b);
    h.frame();
    near(h.camera.view.zoom,initial.view.zoom);
    near(h.camera.view.center[0],expected.view.center[0]);
    near(h.camera.view.center[1],expected.view.center[1]);
    assert.notEqual(h.camera.view.center[0],initial.view.center[0]);
    assert.equal(h.stats().calculations,1);
  }finally{h.dispose();}
});

test('inertia is bounded by elapsed wall time and cumulative CSS pixel distance',()=>{
  const h=harness();
  try{
    h.pointer('pointerdown',400,400);h.tick(16);h.pointer('pointermove',650,400);
    h.input.flushInput();h.present();h.pointer('pointerup',650,400);
    const released=h.input.frameStats().inertiaDistance;
    for(let elapsed=0;elapsed<=GLOBE_INERTIA_MAX_MS+16;elapsed+=16){
      h.tick(16);h.input.flushInput();h.present();
    }
    assert.equal(h.input.isMoving(),false);
    assert.ok(h.input.frameStats().inertiaDistance-released<=globeInertiaDistanceLimit(size)+1e-6);
    assert.ok(h.input.frameStats().inertiaSteps>0);
  }finally{h.dispose();}
});
test('a blocked inertia-only step returns to the accepted camera, not to an unseen endpoint',()=>{
  const h=harness();
  try{
    h.pointer('pointerdown',400,400);h.tick(16);h.pointer('pointermove',450,400);
    h.input.flushInput();h.present();const accepted=h.presented;
    h.pointer('pointerup',450,400);h.tick(16);h.present();
    assert.notEqual(h.camera,accepted);
    h.input.onFrameDeferred();
    assert.equal(h.camera,accepted);
    assert.equal(h.input.isMoving(),false);
    assert.equal(h.input.frameStats().inertiaBlockedStops,1);
  }finally{h.dispose();}
});
test('expiration during a cold final drag keeps the actual drag request',()=>{
  const h=harness();
  try{
    h.pointer('pointerdown',400,400);h.tick(16);h.pointer('pointermove',450,400);
    h.input.flushInput();const target=h.camera;
    h.pointer('pointerup',450,400);h.input.onFrameDeferred();
    h.tick(GLOBE_INERTIA_MAX_MS+1);
    assert.equal(h.camera,target);
    assert.equal(h.input.isMoving(),false);
    assert.equal(h.input.frameStats().inertiaDeadlineStops,1);
  }finally{h.dispose();}
});


test('eager geometry preparation can distinguish queued input from an already requested wheel endpoint',()=>{
  const h=harness();
  try{
    assert.equal(h.input.hasPendingCameraInput(),false);
    h.wheel(-400);assert.equal(h.input.hasPendingCameraInput(),true);
    h.tick(16);h.input.flushInput();assert.equal(h.input.hasPendingCameraInput(),true);
    h.input.onFrameDeferred();h.tick(16);h.input.flushInput();
    near(h.camera.view.zoom,5);assert.equal(h.input.hasPendingCameraInput(),false);
    h.wheel(100);assert.equal(h.input.hasPendingCameraInput(),true);
    h.input.resetFrameWait();
    h.pointer('pointerdown',450,350);h.tick(16);h.pointer('pointermove',480,350);
    assert.equal(h.input.hasPendingCameraInput(),true);
    h.input.flushInput();assert.equal(h.input.hasPendingCameraInput(),false);
  }finally{h.dispose();}
});

test('shorter release inertia caps both displacement and duration',()=>{
  assert.equal(GLOBE_INERTIA_MAX_MS,100);
  assert.equal(globeInertiaDistanceLimit(size),24);
  assert.equal(globeInertiaDistanceLimit({width:300,height:200}),8);
  const h=harness();
  try{
    h.pointer('pointerdown',500,400);h.tick(8);h.pointer('pointermove',800,400);
    h.input.flushInput();h.present();h.pointer('pointerup',800,400);
    const before=h.input.frameStats().inertiaDistance;
    for(let i=0;i<8;i++)h.frame(16);
    assert.equal(h.input.isMoving(),false);
    assert.ok(h.input.frameStats().inertiaDistance-before<=24+1e-9);
  }finally{h.dispose();}
});
test('pointer threshold and captured release preserve the full actual drag endpoint',()=>{
  const h=harness({reduced:true});
  try{
    const initial=h.camera;
    h.pointer('pointerdown',500,400);h.tick(8);h.pointer('pointermove',501,400);
    h.tick(8);h.pointer('pointermove',502,400);
    assert.equal(h.input.flushInput(),false);
    h.tick(8);h.pointer('pointermove',504,400);
    h.input.flushInput();
    const expected=initial.drag([500,400],[504,400]);
    near(h.camera.view.center[0],expected.view.center[0]);near(h.camera.view.center[1],expected.view.center[1]);
    h.pointer('pointerup',507,400);
    const final=expected.drag([504,400],[507,400]);
    near(h.camera.view.center[0],final.view.center[0]);near(h.camera.view.center[1],final.view.center[1]);
    assert.equal(h.input.isMoving(),false);
  }finally{h.dispose();}
});

test('queued pinch exposes the exact pending camera without consuming input or publishing a pose',()=>{
 const h=harness();try{h.pointer('pointerdown',450,350,1);h.pointer('pointerdown',550,350,2);h.pointer('pointermove',400,350,1);h.pointer('pointermove',600,350,2);
 const start=h.camera,stats=h.stats();const intent=h.input.peekPinchIntent();assert(intent.zoom>start.view.zoom);const predicted=intent.project();
 assert.strictEqual(h.camera,start);assert.deepEqual(h.stats(),stats);assert(h.input.frameStats().pending);assert.deepEqual(h.input.peekPinchIntent().project().view,predicted.view);
 assert(h.input.flushInput());assert.deepEqual(h.camera.view,predicted.view);assert.equal(h.stats().calculations,stats.calculations+1);assert.equal(h.input.peekPinchIntent(),null);
 }finally{h.dispose();}
});
