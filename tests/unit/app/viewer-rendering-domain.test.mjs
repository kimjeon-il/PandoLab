import test from 'node:test';
import assert from 'node:assert/strict';
import {createViewerRenderingDomain} from '../../../src/rendering/viewer-rendering-domain.js';

function harness() {
  const frames = [], events = [], place = Promise.withResolvers();
  const renderer = {
    loaded:true,
    getRuntimeState:() => ({webglContextLost:false,mapReady:true}),
    labelZoomVisibility:() => ({places:true}),
    isFramePreserved:() => true,
    setSelection:() => {},
    invalidateLabelContent:options => events.push(['labels-invalidated',options]),
    renderFrame:frame => {events.push(['render',frame.frameId]); return {succeeded:true};},
    canPresentVisualFrame:() => true,
    commitVisualFrame:() => {events.push(['commit']); return true;},
    reportAncillaryError:(error,message,code) => events.push(['ancillary-error',error,message,code]),
    failMapPreparation:error => events.push(['fatal-error',error]),
  };
  const domain=createViewerRenderingDomain({mapRenderer:renderer,selectionDomain:{snapshot:()=>({})},
    prepareView:({frameId})=>({frameId}),labelResources:{preparePlaces:()=>place.promise,
      beginPlaceInteraction(){},disposePlaces(){}},getDistributionRenderRows:()=>[]});
  return {domain,frames,events,place};
}
test('a temporal map frame commits while place data is pending, then redraws when labels arrive',async()=>{
  const previous=globalThis.requestAnimationFrame, queued=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  const {domain,events,place}=harness();
  try {
    domain.invalidateLabels('document-month-labels');
    assert.equal(events.some(row=>row[0]==='labels-invalidated'),true);
    assert.equal(queued.length,1);
    queued.shift()(16);
    assert.deepEqual(events.filter(row=>row[0]==='commit').length,1);
    place.resolve(true); await Promise.resolve(); await Promise.resolve();
    assert.equal(queued.length,1);
    queued.shift()(32);
    assert.equal(events.filter(row=>row[0]==='commit').length,2);
    assert.equal(events.some(row=>row[0]==='fatal-error'),false);
  } finally {domain.dispose();globalThis.requestAnimationFrame=previous;}
});
test('a failed optional place refresh is reported without failing an already-ready map',async()=>{
  const previous=globalThis.requestAnimationFrame, queued=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  const {domain,events,place}=harness(), failure=Error('place worker failed');
  try {
    domain.invalidateLabels('document-month-labels');
    queued.shift()(16);
    assert.equal(events.filter(row=>row[0]==='commit').length,1);
    place.reject(failure); await Promise.resolve(); await Promise.resolve();
    assert.equal(events.some(row=>row[0]==='ancillary-error'&&row[1]===failure),true);
    assert.equal(events.some(row=>row[0]==='fatal-error'),false);
  } finally {domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('ten covered movement endings keep unchanged place candidates and paint once per move',async()=>{
  const previous=globalThis.requestAnimationFrame,queued=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  const {domain,events,place}=harness();
  try {
    place.resolve(false);
    for(let i=0;i<10;i++){
      domain.endInteraction('covered-motion');
      assert.equal(queued.length,1);
      queued.shift()();
      await Promise.resolve();
      assert.equal(queued.length,0);
    }
    assert.equal(events.filter(([event])=>event==='commit').length,10);
    assert.equal(events.filter(([event])=>event==='labels-invalidated').length,0);
  }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('quality sampling excludes non-interactive waits and independent idle paints',async()=>{
  const previous=globalThis.requestAnimationFrame,queued=[],samples=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  let deferred=true;
  const domain=createViewerRenderingDomain({
    mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,webglContextLost:false,moving:false,memoryPressure:true}),
      setSelection(){},renderFrame:()=>({deferred}),canPresentVisualFrame:()=>true,commitVisualFrame:()=>true,
      failMapPreparation:error=>assert.fail(error),reportAncillaryError:error=>assert.fail(error)},
    selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
    labelResources:{preparePlaces:()=>new Promise(()=>{}),beginPlaceInteraction(){},disposePlaces(){}},
    onFrameSample:(duration,details)=>samples.push({duration,...details}),
  });
  try {
    domain.invalidateView('waiting');queued.shift()(16);
    assert.equal(samples.length,1);
    assert.equal(samples[0].waiting,true);assert.equal(samples[0].moving,false);
    assert.equal(samples[0].frameIntervalMs,0);
    deferred=false;
    domain.invalidateView('ready');queued.shift()(32);
    domain.invalidateView('idle-repaint');queued.shift()(5000);
    assert.equal(samples.length,3);
    for(const sample of samples.slice(1)){
      assert.ok(sample.duration>=0);assert.equal(sample.frameIntervalMs,0);
      assert.equal(sample.memoryPressure,true);assert.equal(sample.waiting,undefined);
    }
  } finally {domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('startup globe draws do not commit readiness or launch place preparation until the canonical map frame',()=>{
  const previous=globalThis.requestAnimationFrame,queued=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  let initial=true,deferred=true,places=0,commits=0,draws=0;
  const domain=createViewerRenderingDomain({
    mapRenderer:{loaded:true,getRuntimeState:()=>({initialViewInteractive:initial,mapReady:!initial,webglContextLost:false}),
      setSelection(){},renderFrame:()=>{draws++;return {deferred};},
      canPresentVisualFrame:()=>!deferred,commitVisualFrame:()=>{commits++;initial=false;return true;},
      failMapPreparation:error=>assert.fail(error),reportAncillaryError:error=>assert.fail(error)},
    selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
    labelResources:{preparePlaces:()=>{places++;return new Promise(()=>{});},beginPlaceInteraction(){},disposePlaces(){}}
  });
  try {
    domain.invalidateProject('startup');queued.shift()();
    assert.deepEqual([draws,commits,places],[1,0,0]);
    domain.endInteraction('loading-camera');queued.shift()();
    assert.deepEqual([draws,commits,places],[2,0,0]);
    deferred=false;domain.invalidateProject('canonical-ready');queued.shift()();
    assert.deepEqual([draws,commits,places],[3,1,1]);
  } finally {domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('a synchronous optional place preparation exception cannot block startup publication or camera draws',()=>{
  const previous=globalThis.requestAnimationFrame,queue=[],events=[];
  globalThis.requestAnimationFrame=callback=>{queue.push(callback);return queue.length;};
  let initial=true;
  const failure=Error('optional raster preparation');
  const domain=createViewerRenderingDomain({
    mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:!initial,initialViewInteractive:initial,webglContextLost:false}),
      setSelection(){},renderFrame:()=>({succeeded:true}),canPresentVisualFrame:()=>true,
      commitVisualFrame(){initial=false;events.push('commit');return true;},
      reportAncillaryError:error=>events.push(error),failMapPreparation:error=>assert.fail(error)},
    selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
    labelResources:{preparePlaces(){throw failure;},beginPlaceInteraction(){},disposePlaces(){}},
  });
  try{
    domain.invalidateProject('startup');queue.shift()();
    assert.deepEqual(events,['commit',failure]);
    domain.invalidateView('camera');queue.shift()();
    assert.deepEqual(events,['commit',failure,'commit']);
  }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('a manual startup retry keeps the live renderer and never retries on focus alone',async()=>{
  const {createApplicationLifecycle}=await import('../../../src/app/application-lifecycle.js');
  const handlers=new Map(),events=[];
  const window={navigator:{onLine:true},addEventListener:(type,fn)=>handlers.set(type,fn),
    removeEventListener:type=>handlers.delete(type),CustomEvent:class{constructor(type){this.type=type;}},
    dispatchEvent:event=>events.push(event.type)};
  const document={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
  let attempts=0,disposed=0,retry;
  const lifecycle=createApplicationLifecycle({
    window,document,startup:async()=>{if(++attempts===1)throw Error('map admission');return true;},
    getDisposables:()=>[{dispose(){disposed++;}}],shouldRetryStartup:()=>'manual',
    onRecoverableError:(_error,options)=>{assert.equal(options.automatic,false);retry=options.retry;},
    onError:error=>assert.fail(error),
  });
  try {
    assert.equal(await lifecycle.start(),false);assert.equal(disposed,0);
    handlers.get('focus')();await Promise.resolve();
    assert.equal(attempts,1);
    assert.equal(await retry(),true);assert.equal(disposed,0);
    assert.deepEqual(events,['pandolab:ready']);
  } finally {lifecycle.dispose();}
});

test('debug notification retains the original startup exception and nested failure details',async()=>{
  const {formatNotificationErrorDetails}=await import('../../../src/ui/notification-presentation.js');
  const cause=new TypeError('Cannot read properties of undefined');
  const error=Object.assign(new Error('Map startup failed',{cause}),{code:'PL-MAP-START'});
  error.restoreError=new Error('Restore failed');error.cleanupError=error;
  const details=formatNotificationErrorDetails(error);
  assert.match(details,/PL-MAP-START/);
  assert.match(details,/TypeError: Cannot read properties of undefined/);
  assert.match(details,/restoreError: Error: Restore failed/);
  assert.ok(details.length<=4000);
});

test('compact notifications hide controls on plain toasts and retain actions and debug dismissal',async()=>{
  const {createNotificationPresentation}=await import('../../../src/ui/notification-presentation.js');
  const makeNode=()=>{
    const names=new Set(),listeners=new Map();
    return {hidden:false,textContent:'',dataset:{},classList:{add:(...values)=>values.forEach(value=>names.add(value)),
      remove:(...values)=>values.forEach(value=>names.delete(value)),contains:value=>names.has(value)},
      addEventListener:(type,listener)=>listeners.set(type,listener),removeEventListener:type=>listeners.delete(type),
      setAttribute(){},removeAttribute(){},listeners};
  };
  const strong=makeNode(),notice=makeNode(),action=makeNode(),close=makeNode(),details=makeNode(),body=makeNode();
  notice.querySelector=()=>strong;
  const document={body,defaultView:{location:{search:'?debug=1'}}};
  const nodes={actionStatus:notice,notificationActionBtn:action,notificationCloseBtn:close,notificationDebugDetails:details};
  const notifications=createNotificationPresentation({document,getElement:key=>nodes[key]});
  let retries=0;
  try {
    notifications.setActionStatus('지도 준비 중…','working');
    assert.equal(notice.classList.contains('ui-toast'),true);
    assert.equal(strong.textContent,'지도 준비 중…');assert.equal(action.hidden,true);assert.equal(close.hidden,true);
    notifications.setActionStatus('지도 불러오기 실패','error',0,{key:'viewer-load',action:{label:'다시 시도',run:()=>retries++}});
    assert.equal(notice.classList.contains('ui-snackbar'),true);
    assert.equal(action.hidden,false);assert.equal(close.hidden,false);
    action.listeners.get('click')();await Promise.resolve();assert.equal(retries,1);
    notifications.clearNotification('operation');
    const message = '원본 JSON 크기 또는 파일명을 확인하세요. · PL-E4-REVIEW-START';
    notifications.setActionStatus(message,'error',4400,{cause:Error('diagnostic')});
    assert.equal(strong.textContent,message);
    const hoverFailure = '지도 hover 대상을 찾지 못했습니다. · PL-MAP-HOVER-001';
    notifications.setActionStatus(hoverFailure,'error',4400,{cause:Error('diagnostic')});
    assert.equal(strong.textContent,hoverFailure);
    assert.equal(notice.classList.contains('ui-toast'),true);
    assert.equal(action.hidden,true);assert.equal(close.hidden,false);assert.equal(details.hidden,false);
    close.listeners.get('click')();assert.equal(notice.classList.contains('hidden'),true);
  }finally{notifications.dispose();}
});

test('deferred motion contributes to quality sampling without committing the frame',()=>{
  const previous=globalThis.requestAnimationFrame,queued=[],samples=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  let deferred=true,previewRendered=false,commits=0;
  const domain=createViewerRenderingDomain({
    mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,webglContextLost:false,moving:true}),
      setSelection(){},renderFrame:()=>({deferred,previewRendered}),canPresentVisualFrame:()=>true,
      commitVisualFrame:()=>{commits++;return true;},failMapPreparation:error=>assert.fail(error),
      reportAncillaryError:error=>assert.fail(error)},
    selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
    labelResources:{preparePlaces:()=>new Promise(()=>{}),beginPlaceInteraction(){},disposePlaces(){}},
    onFrameSample:(duration,details)=>samples.push({duration,...details}),
  });
  try{
    domain.invalidateView('blocked');queued.shift()();
    assert.equal(samples[0].moving,true);assert.equal(samples[0].waiting,true);
    assert.ok(samples[0].frameIntervalMs>=0);assert.equal(commits,0);
    previewRendered=true;domain.invalidateView('preview');queued.shift()();
    assert.equal(samples[1].waiting,false);assert.equal(commits,0);
    deferred=false;domain.invalidateView('canonical');queued.shift()();
    assert.equal(commits,1);
  }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});


test('reduced-motion map input coalesces wheel and pointer bursts into one camera calculation per frame',async()=>{
  const {createGlobeViewerInput}=await import('../../../src/map/globe-viewer-input.js');
  const handlers=new Map();let calculations=0,invalidations=0;
  let camera={view:{zoom:5},frame:{center:[0,0]},drag(){calculations++;return this;},zoomAt(point,delta){calculations++;this.view.zoom=Math.max(-2,Math.min(22,this.view.zoom+delta));return this;}};
  const input=createGlobeViewerInput({getCamera:()=>camera,getViewport:()=>({height:500}),setCamera:next=>{camera=next;},invalidate:()=>{invalidations++;},beforeMovement(){},onMovementStart(){},onMovementEnd(){},reducedMotion:()=>true});
  input.attach({getBoundingClientRect:()=>({left:0,top:0}),addEventListener:(type,fn)=>handlers.set(type,fn),setPointerCapture(){}});
  try{
    for(let i=0;i<100;i++)handlers.get('wheel')({clientX:100,clientY:100,deltaY:-40,deltaMode:0,preventDefault(){}});
    assert.equal(calculations,0);assert.equal(invalidations,1);
    assert.equal(input.flushInput(),true);assert.equal(calculations,1);assert.ok(Math.abs(camera.view.zoom-15)<1e-9);
    handlers.get('pointerdown')({button:0,pointerId:1,clientX:0,clientY:0});
    for(let i=1;i<=100;i++)handlers.get('pointermove')({pointerId:1,clientX:i*4,clientY:0});
    assert.equal(calculations,1);assert.equal(invalidations,2);
    assert.equal(input.flushInput(),true);assert.equal(calculations,2);assert.equal(input.flushInput(),false);
    camera.view.zoom=22;
    handlers.get('wheel')({clientX:100,clientY:100,deltaY:-400,deltaMode:0,preventDefault(){}});
    handlers.get('wheel')({clientX:100,clientY:100,deltaY:400,deltaMode:0,preventDefault(){}});
    assert.equal(input.flushInput(),true);assert.equal(camera.view.zoom,21);
  }finally{input.dispose();}
});

test('long gestures refresh cities without issuing a request on every camera frame',t=>{
 const previous=globalThis.requestAnimationFrame,queued=[],queries=[],timers=new Map();
 let released=0;
 let now=0;
 t.mock.method(globalThis.performance,'now',()=>now);
 globalThis.requestAnimationFrame=fn=>queued.push(fn);
 const domain=createViewerRenderingDomain({
  mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,moving:true}),setSelection(){},
   renderFrame:()=>({deferred:true}),failMapPreparation:e=>assert.fail(e),reportAncillaryError:e=>assert.fail(e)},
  selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
  setTimer(fn,ms){timers.set(fn,ms);return fn;},clearTimer(fn){timers.delete(fn);},
  labelResources:{preparePlaces(){queries.push(now);return Promise.resolve(false)},beginPlaceInteraction(){},endPlaceInteraction(){released++;},disposePlaces(){}}
 });
 try{
  for(now of [0,10,25,40,400,599,600,800,1200]){domain.invalidateView('wheel');queued.shift()();}
  assert.deepEqual(queries,[0,600,1200]);
  domain.endInteraction('drag',100);
  assert.equal(released,1);
  assert.deepEqual([...timers.values()],[100]);
  now=1250;domain.beginInteraction();
  assert.equal(timers.size,0);
  domain.endInteraction('pinch',150);
  assert.equal(queries.length,3);
  now=1400;
  const [finish]=timers.keys();timers.delete(finish);finish();
  assert.deepEqual(queries,[0,600,1200,1400]);
  domain.beginInteraction();domain.endInteraction('wheel',60);
  domain.dispose();assert.equal(timers.size,0);
 }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('the navigation pose is selected after input and before the immutable visual frame',()=>{
  const previous=globalThis.requestAnimationFrame,queued=[],events=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  let requested=0,pose=0,deferred=true;
  const renderer={loaded:true,getRuntimeState:()=>({mapReady:true,moving:true,webglContextLost:false}),
    flushInput(){requested=4;events.push('input');},
    prepareNavigationFrame(){pose=2;events.push('pose');},
    setSelection(){},renderFrame(frame){events.push(['draw',frame.pose]);return {deferred};},
    canPresentVisualFrame:()=>true,commitVisualFrame(frame){events.push(['commit',frame.pose]);return true;},
    failMapPreparation:error=>assert.fail(error),reportAncillaryError:error=>assert.fail(error)};
  const domain=createViewerRenderingDomain({mapRenderer:renderer,selectionDomain:{snapshot:()=>({})},
    prepareView:({frameId})=>{events.push('snapshot');return {frameId,pose};},
    labelResources:{preparePlaces:()=>new Promise(()=>{}),beginPlaceInteraction(){},disposePlaces(){}}});
  try{
    domain.invalidateView('input');queued.shift()();
    assert.equal(requested,4);assert.deepEqual(events,['input','pose','snapshot',['draw',2]]);
    deferred=false;domain.invalidateView('ready');queued.shift()();
    assert.deepEqual(events.slice(4),['input','pose','snapshot',['draw',2],['commit',2]]);
  }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});


test('only an accepted full foreground frame grants a navigation GPU scheduling sample',()=>{
  const previous=globalThis.requestAnimationFrame,queued=[],samples=[];
  globalThis.requestAnimationFrame=callback=>{queued.push(callback);return queued.length;};
  let deferred=true,previewRendered=false,commits=0;
  const domain=createViewerRenderingDomain({
    mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,moving:true,webglContextLost:false}),
      setSelection(){},renderFrame:()=>({deferred,previewRendered}),canPresentVisualFrame:()=>true,commitVisualFrame:()=>{commits++;return true;},
      noteNavigationFrameSample:sample=>samples.push(sample),failMapPreparation:assert.fail,reportAncillaryError:assert.fail},
    selectionDomain:{snapshot:()=>({})},prepareView:({frameId})=>({frameId}),
    labelResources:{preparePlaces:()=>new Promise(()=>{}),beginPlaceInteraction(){},disposePlaces(){}}
  });
  try{
    domain.invalidateView('deferred');queued.shift()();
    previewRendered=true;domain.invalidateView('bridge');queued.shift()();
    deferred=false;domain.invalidateView('accepted');queued.shift()();
    assert.deepEqual(samples.map(s=>[s.frameId,s.accepted,s.moving]),[[1,false,true],[2,false,true],[3,true,true]]);
    assert.equal(commits,1);assert.equal(queued.length,0);
    assert.ok(samples.every(s=>s.durationMs>=0&&s.intervalMs>=0));
  }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('ordinary startup retains the normal loading copy even after a diagnostic error',async()=>{
 const {readFileSync}=await import('node:fs'),vm=await import('node:vm');
 const html=readFileSync(new URL('../../../src/app/index.html',import.meta.url),'utf8');
 const script=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m=>m[1].includes('__PANDOLAB_STARTUP_TRACE__'))[1];
 let now=0,tick;
 const status={hidden:false,dataset:{ready:'false'},textContent:'지도 불러오는 중…'};
 const document={body:{},getElementById:id=>id==='viewerStatus'?status:null,
  createElement:()=>{throw Error('ordinary page must not create a diagnostic panel')}};
 const window={addEventListener(){}};
 vm.runInNewContext(script,{window,document,location:{search:''},Date:{now:()=>now},navigator:{onLine:true},
  setInterval(fn){tick=fn;return 1},clearInterval(){}});
 now=10000;window.__PANDOLAB_STARTUP_TRACE__.mark('CORE-WASM · 엔진 초기화');
 window.__PANDOLAB_STARTUP_TRACE__.error({code:'PL-TEST'});tick();
 assert.equal(status.textContent,'지도 불러오는 중…');
});

test('ordinary notification uses the user-facing summary without internal error codes',async()=>{
 const {createNotificationPresentation}=await import('../../../src/ui/notification-presentation.js');
 const node=()=>({hidden:false,textContent:'',dataset:{},classList:{add(){},remove(){}},
  setAttribute(){},removeAttribute(){},addEventListener(){},removeEventListener(){}});
 const strong=node(),notice=node(),details=node(),body=node();notice.querySelector=()=>strong;
 const notifications=createNotificationPresentation({document:{body,defaultView:{location:{search:''}}},
  getElement:key=>({actionStatus:notice,notificationDebugDetails:details})[key]});
 try{
  const message=notifications.reportOperationError(Error('내부 자료 확인 단계에서 오류가 발생했습니다.'),'지도 준비를 완료하지 못했습니다.','PL-PRIVATE-TEST');
  assert.equal(message,'지도 준비를 완료하지 못했습니다.');
  assert.equal(details.hidden,true);assert.doesNotMatch(strong.textContent,/PL-PRIVATE-TEST/);
 }finally{notifications.dispose();}
});

test('busy GPU coalesces gestures before any new view or map preparation',()=>{
 const previous=globalThis.requestAnimationFrame,queue=[],calls=[];globalThis.requestAnimationFrame=fn=>{queue.push(fn);return queue.length;};
 let ready=false;const domain=createViewerRenderingDomain({mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,moving:true,webglContextLost:false}),canBeginNavigationFrame:()=>ready,flushInput:()=>calls.push('input'),prepareNavigationFrame:()=>calls.push('navigation'),setSelection(){},renderFrame:()=>{calls.push('render');return{succeeded:true}},canPresentVisualFrame:()=>true,commitVisualFrame:()=>{calls.push('commit');return true},failMapPreparation:e=>assert.fail(e),reportAncillaryError:e=>assert.fail(e)},selectionDomain:{snapshot:()=>({})},prepareView:()=>{calls.push('view');return{frameId:1}},labelResources:{preparePlaces:()=>Promise.resolve(false),beginPlaceInteraction(){},disposePlaces(){}}});
 try{
  domain.invalidateView('drag');queue.shift()();assert.deepEqual(calls,[]);assert.equal(queue.length,1);
  domain.invalidateView('latest-drag');queue.shift()();assert.deepEqual(calls,[]);assert.equal(queue.length,1);
  ready=true;queue.shift()();assert.deepEqual(calls,['input','navigation','view','render','commit']);
 }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});

test('prolonged GPU wait polls at a bounded cadence and preserves latest input',()=>{
 const previous=globalThis.requestAnimationFrame,queue=[],timers=[],calls=[];globalThis.requestAnimationFrame=fn=>{queue.push(fn);return queue.length;};
 let ready=false;const domain=createViewerRenderingDomain({setTimer:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimer:()=>{},mapRenderer:{loaded:true,getRuntimeState:()=>({mapReady:true,moving:true,webglContextLost:false}),canBeginNavigationFrame:()=>ready,flushInput:()=>calls.push('input'),prepareNavigationFrame:()=>calls.push('navigation'),setSelection(){},renderFrame:()=>{calls.push('render');return{succeeded:true}},canPresentVisualFrame:()=>true,commitVisualFrame:()=>{calls.push('commit');return true},failMapPreparation:e=>assert.fail(e),reportAncillaryError:e=>assert.fail(e)},selectionDomain:{snapshot:()=>({})},prepareView:()=>{calls.push('view');return{frameId:1}},labelResources:{preparePlaces:()=>Promise.resolve(false),beginPlaceInteraction(){},disposePlaces(){}}});
 try{
  domain.invalidateView('drag');queue.shift()();queue.shift()();queue.shift()();
  assert.deepEqual(calls,[]);assert.equal(queue.length,0);assert.equal(timers.length,1);assert.equal(timers[0].ms,8);
  domain.invalidateView('latest');assert.equal(queue.length,0);ready=true;timers.shift().fn();queue.shift()();assert.deepEqual(calls,['input','navigation','view','render','commit']);
 }finally{domain.dispose();globalThis.requestAnimationFrame=previous;}
});
