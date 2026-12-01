import {execFileSync} from 'node:child_process';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {cpus,platform,release} from 'node:os';
import {resolve,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {classifyGpuEvidence,browserGpuInfo} from './gpu-evidence.mjs';
import {assertComparableBenchmark,summarizeRuns} from './benchmark-comparison.mjs';

const gpuMode=process.env.PANDOLAB_GPU_MODE??'hardware';
if(!['hardware','software-diagnostic'].includes(gpuMode))throw Error('Unknown GPU verification mode');
const inputSteps=120,interval=1000/30,duration=inputSteps*interval;
const navigationScenario=process.env.PANDOLAB_NAVIGATION_SCENARIO;
if(navigationScenario&&!['pan','cold-pan','lod-zoom'].includes(navigationScenario))throw Error('Unknown navigation scenario');
const scenarios=navigationScenario?[navigationScenario]:['pan','cold-pan','lod-zoom'];
const profiles=[{name:'desktop',viewport:{width:1024,height:768},deviceScaleFactor:1.5}];
const round=n=>Math.round(n*100)/100;
const percentile=(values,p)=>{
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  return round(sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]);
};
const git=(root,...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
async function benchmarkIdentity(baseURL){
  if(process.env.PANDO_PUBLIC_URL||process.env.PANDOLAB_TEST_BASE_URL)
    throw Error('Benchmark requires the local pinned-data Viewer test server');
  if(!baseURL||new URL(baseURL).hostname!=='127.0.0.1')throw Error('Local test server required');
  const root=resolve(process.cwd()),commit=git(root,'rev-parse','HEAD');
  if(git(root,'status','--porcelain','--untracked-files=no'))throw Error('Benchmark requires clean tracked sources');
  const pin=JSON.parse(await readFile(resolve(root,'config/library-data.json'),'utf8'));
  const response=await fetch(new URL('/__preview_health',baseURL),{signal:AbortSignal.timeout(10000)});
  if(!response.ok||!response.headers.get('x-pando-test-source-sha256')||
     response.headers.get('x-pando-test-source-commit')!==commit||
     response.headers.get('x-pando-test-data-pin')!==pin.revision)
    throw Error('Wrong benchmark source or data pin');
  const served=async name=>{
    const local=await readFile(resolve(root,'assets/wasm',name));
    const actual=await fetch(new URL('/assets/wasm/'+name,baseURL),{signal:AbortSignal.timeout(30000)});
    if(!actual.ok||sha256(Buffer.from(await actual.arrayBuffer()))!==sha256(local))
      throw Error('Wrong served native artifact: '+name);
    return local;
  };
  const manifest=await served('pandoeditor-core.manifest.json');
  const wasm=await served('pandoeditor-core.wasm'),js=await served('pandoeditor-core.js');
  const native=JSON.parse(manifest);
  if(native.assets?.wasm?.sha256!==sha256(wasm)||native.assets?.js?.sha256!==sha256(js))
    throw Error('WASM manifest does not certify the served pair');
  const lock=await readFile(resolve(root,'pnpm-lock.yaml'));
  return {commit,repository:pin.repository,dataPin:pin.revision,wasmSha256:sha256(wasm),wasmJsSha256:sha256(js),
    wasmManifestSha256:sha256(manifest),lockSha256:sha256(lock),
    sourceSha256:response.headers.get('x-pando-test-source-sha256')};
}
async function saveReport(testInfo,name,report){
  const file=testInfo.outputPath(name);
  await mkdir(dirname(file),{recursive:true});
  await writeFile(file,JSON.stringify(report,null,2)+'\n');
  return file;
}
async function readReference(kind){
  const path=process.env.PANDOLAB_BENCHMARK_REFERENCE;
  if(!path)return null;
  const report=JSON.parse(await readFile(resolve(path),'utf8'));
  if(report.kind!==kind||report.complete!==true)throw Error('Reference must be a complete matching benchmark capture');
  return report;
}
// Common external probe: do not use either renderer's own timing or count
// requestAnimationFrame callbacks as map FPS. Count only real draw calls
// to the map canvas' default framebuffer, excluding GPU upload targets.
function installProbe(){
  const p=window.WebGL2RenderingContext.prototype,states=new WeakMap();
  let sample=null,glContext=null;
  let replay=null,unexpected=null;
  const audit=e=>{
    if(!e.isTrusted||e.type==='pointermove'&&!(e.buttons&1))return;
    const map=Boolean(e.target?.closest?.('#map canvas'));
    const allowed=replay&&map&&e.type!=='keydown'&&e.type!=='pointercancel'&&
      (replay.kind==='lod-zoom'?e.type==='wheel':e.type!=='wheel');
    if(allowed){replay.counts[e.type]=(replay.counts[e.type]??0)+1;return;}
    unexpected??={type:e.type,onMap:map,replay:replay?.kind??null,time:performance.now()};
  };
  for(const type of ['pointerdown','pointerup','pointermove','pointercancel','wheel','keydown'])
    window.addEventListener(type,audit,true);
  function assertNoUnexpected(){
    if(unexpected)throw Error('Unexpected browser input outside the scripted replay: '+JSON.stringify(unexpected));
  }
  const get=gl=>{
    let state=states.get(gl);
    if(!state){
      state={map:false,framebuffer:null,drawn:false,work:{calls:0,triangles:0,instances:0,instancedTriangles:0}};
      states.set(gl,state);
    }
    if(!state.map&&gl.canvas instanceof HTMLCanvasElement&&gl.canvas.closest('#map')){
      state.map=true;glContext=gl;
    }
    return state;
  };
  const bind=p.bindFramebuffer,clear=p.clear;
  p.bindFramebuffer=function(target,buffer){
    const result=bind.call(this,target,buffer);
    if(target===this.FRAMEBUFFER||target===this.DRAW_FRAMEBUFFER)get(this).framebuffer=buffer;
    return result;
  };
  p.clear=function(mask){
    const result=clear.call(this,mask),state=get(this);
    if(state.map&&!state.framebuffer&&(mask&this.COLOR_BUFFER_BIT)){
      state.drawn=false;state.work={calls:0,triangles:0,instances:0,instancedTriangles:0};
    }
    return result;
  };
  for(const method of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced','drawRangeElements']){
    const original=p[method];if(typeof original!=='function')continue;
    p[method]=function(...args){
      const result=original.apply(this,args),state=states.get(this);
      if(state?.map&&!state.framebuffer){
        const work=state.work;work.calls++;
        if(args[0]===this.TRIANGLES){
          const count=method==='drawRangeElements'?args[3]:method.startsWith('drawArrays')?args[2]:args[1];
          if(method.endsWith('Instanced')){
            const instances=args.at(-1);work.instances+=instances;work.instancedTriangles+=count/3*instances;
          }else work.triangles+=count/3;
        }
      }
      if(sample&&state?.map&&!state.framebuffer&&!state.drawn){
        state.drawn=true;
        const now=performance.now();
        sample.draws.push(now);
        const view=this.canvas.__pandoDrawCamera;
        if(view){
          const pose=[view.zoom,...view.center,view.bearing,view.pitch,view.roll].join(':');
          if(pose!==sample.lastPose){sample.lastPose=pose;sample.poseDraws.push(now);}
        }
        for(const time of sample.pendingInputs)sample.latencies.push(now-time);
        sample.pendingInputs.length=0;
      }
      return result;
    };
  }
  const capture=e=>{
    if(!sample||!e.target?.closest?.('#map canvas'))return;
    if(e.type==='pointermove'&&!(e.buttons&1))return;
    const time=performance.now();
    // Track both event delivery and the next map framebuffer submission.
    sample.events.push(time);sample.pendingInputs.push(time);
    if(Number.isFinite(e.timeStamp)&&e.timeStamp>=0&&e.timeStamp<=time)sample.eventQueue.push(time-e.timeStamp);
  };
  window.addEventListener('pointermove',capture,true);
  window.addEventListener('wheel',capture,true);
  function raf(time){if(sample)sample.raf.push(time);requestAnimationFrame(raf);}
  requestAnimationFrame(raf);
  window.__pandoFrameProbe={
    unexpectedInput:()=>unexpected,
    beginReplay(kind){assertNoUnexpected();replay={kind,counts:{}};},
    finishReplay(expected){
      const actual=replay?.counts??{};replay=null;
      const keys=new Set([...Object.keys(expected),...Object.keys(actual)]);
      const matched=!unexpected&&[...keys].every(key=>(expected[key]??0)===(actual[key]??0));
      return {expected,actual,matched,unexpected};
    },
    begin(){const start=performance.now();sample={start,end:Infinity,draws:[],poseDraws:[],lastPose:null,raf:[],events:[],latencies:[],eventQueue:[],pendingInputs:[]};},
    stopInput(){sample.end=performance.now();},
    end(){const out=sample;sample=null;return out;},
    drawWork(){
      if(!glContext)throw Error('Map WebGL2 context missing');
      return {...states.get(glContext).work,glError:glContext.getError()};
    },
    info(){
      if(!glContext)throw Error('Map WebGL2 context missing');
      const debug=glContext.getExtension('WEBGL_debug_renderer_info');
      return {renderer:debug?glContext.getParameter(debug.UNMASKED_RENDERER_WEBGL):glContext.getParameter(glContext.RENDERER),
        vendor:debug?glContext.getParameter(debug.UNMASKED_VENDOR_WEBGL):glContext.getParameter(glContext.VENDOR),
        webgl2:true,unmasked:Boolean(debug),gpuTimerAvailable:Boolean(glContext.getExtension('EXT_disjoint_timer_query_webgl2')),
        width:glContext.drawingBufferWidth,height:glContext.drawingBufferHeight,devicePixelRatio:window.devicePixelRatio};
    },
  };
}
function summarize(sample){
  const inWindow=t=>t>=sample.start&&t<=sample.end;
  const draws=sample.draws.filter(inWindow),rafs=sample.raf.filter(inWindow);
  const gaps=[sample.start,...draws,sample.end].slice(1).map((t,i)=>t-[sample.start,...draws][i]);
  const poseDraws=sample.poseDraws.filter(inWindow);
  const poseGaps=[sample.start,...poseDraws,sample.end].slice(1).map((t,i)=>t-[sample.start,...poseDraws][i]);
  return {fps:round(draws.length/((sample.end-sample.start)/1000)),draws:draws.length,
    changedPoseFps:round(poseDraws.length/((sample.end-sample.start)/1000)),
    poseGapP95Ms:percentile(poseGaps,.95),poseGapP99Ms:percentile(poseGaps,.99),maxPoseGapMs:round(Math.max(...poseGaps)),
    poseGapsOver50Ms:poseGaps.filter(ms=>ms>50).length,
    rafFps:round(rafs.length/((sample.end-sample.start)/1000)),
    frameGapP95Ms:percentile(gaps,.95),frameGapP99Ms:percentile(gaps,.99),
    maxFrameGapMs:round(Math.max(...gaps)),gapsOver50Ms:gaps.filter(ms=>ms>50).length,
    inputToNextDrawP95Ms:percentile(sample.latencies,.95),inputQueueP95Ms:percentile(sample.eventQueue,.95),
    deliveredInputs:sample.events.filter(inWindow).length,totalDeliveredInputs:sample.events.length,
    unansweredInputs:sample.pendingInputs.length};
}
// Fixed sequence, never skip, merge or clamp a scheduled event due to
// an overloaded browser. Report the achieved cadence separately.
async function gesture(page,kind,measure){
  const rect=await page.locator('#map canvas:not([data-globe-preserved-frame])').boundingBox();
  if(!rect||rect.width<=0||rect.height<=0)throw Error('Missing map canvas');
  const x=rect.x+rect.width*.5,y=rect.y+rect.height*.45;
  const cdp=await page.context().newCDPSession(page);
  let dispatched=0,stroke=-1;
  const lag=[],ack=[];
  const dispatch=(type,fields={})=>cdp.send('Input.dispatchMouseEvent',{type,x,y,modifiers:0,timestamp:Date.now()/1000,...fields});
  try{
    await page.evaluate(kind=>window.__pandoFrameProbe.beginReplay(kind),kind);
    if(kind==='pan')await dispatch('mousePressed',{button:'left',buttons:1,clickCount:1});
    if(measure)await page.evaluate(()=>window.__pandoFrameProbe.begin());
    const started=performance.now(),steps=inputSteps;
    for(let i=0;i<steps;i++){
      const due=started+i*interval;
      if(due>performance.now())await sleep(due-performance.now());
      const sent=performance.now();lag.push(Math.max(0,sent-due));
      const phase=2*Math.PI*(i+1)/steps;
      if(kind==='pan')await dispatch('mouseMoved',{button:'none',buttons:1,
        x:x+rect.width*.22*Math.sin(phase),y:y+rect.height*.13*Math.sin(phase*2)});
      else if(kind==='cold-pan'){
        const segment=Math.floor(i/30),offset=(i-segment*30+1)/30;
        if(segment!==stroke){
          if(stroke>=0)await dispatch('mouseReleased',{button:'left',buttons:0,clickCount:1,x:x-rect.width*.32});
          await dispatch('mousePressed',{button:'left',buttons:1,clickCount:1,x:x+rect.width*.32});stroke=segment;
        }
        await dispatch('mouseMoved',{button:'none',buttons:1,x:x+rect.width*.32*(1-2*offset)});
      }else{
        // Three identical 1.0-zoom up/down cycles cross the first LOD
        // boundary. Each delta is below the viewer's per-event clamp.
        await dispatch('mouseWheel',{deltaX:0,deltaY:i%40<20?-20:20});
      }
      dispatched++;ack.push(performance.now()-sent);
    }
    if(kind==='pan'||kind==='cold-pan')await dispatch('mouseReleased',{button:'left',buttons:0,clickCount:1,x:kind==='cold-pan'?x-rect.width*.32:x});
    if(measure)await page.evaluate(()=>window.__pandoFrameProbe.stopInput());
    const expected=kind==='lod-zoom'?{wheel:steps}:{pointermove:steps,pointerdown:kind==='cold-pan'?4:1,pointerup:kind==='cold-pan'?4:1};
    const eventCounts=await page.evaluate(counts=>window.__pandoFrameProbe.finishReplay(counts),expected);
    if(!measure&&!eventCounts.matched)throw Error('Invalid warm-up replay: '+JSON.stringify(eventCounts));
    if(!measure)await sleep(400);
    return {dispatched,skipped:0,scheduled:steps,nominalMs:duration,elapsedMs:round(Math.max(0,performance.now()-started)),
      dispatchLatenessP95Ms:percentile(lag,.95),dispatchAckP95Ms:percentile(ack,.95),eventCounts};
  }finally{await cdp.detach();}
}
// A cold detail request must not own the camera. Use actual framebuffer
// submissions and trusted input, including the gaps at both gesture endpoints.
export async function measureWorldNavigation({browser,baseURL,open,ready,goToCoordinate,kind,delayMs,requireWorld=true}){
  const [{viewport,deviceScaleFactor}]=profiles;
  const context=await browser.newContext({baseURL,viewport,deviceScaleFactor,reducedMotion:'no-preference'});
  try{
    await context.addInitScript(installProbe);
    const page=await context.newPage();
    await open(page,'&perf=1');
    const info=await page.evaluate(()=>window.__pandoFrameProbe.info());
    const gpu=classifyGpuEvidence(info,await browserGpuInfo(browser));
    if(!gpu.hardware)throw Error('Hardware WebGL2 adapter required: '+gpu.reason);
    await goToCoordinate(page,[10,48],kind==='cold-pan'?7:3.45);
    await page.waitForFunction(requireWorld=>{
      const s=window.__PANDOLAB_VIEWER__.rendererStats();
      return (!requireWorld||s.navigationWorld?.gpuReady&&!s.navigationWorld.displayed)&&s.geometryLod.requested===s.geometryLod.displayed&&
        !s.loadGate.active&&!s.loadGate.queued&&!s.gpuPairPreparing;
    },requireWorld,{timeout:90000});
    let catalogReads=0,packetReads=0;
    await context.route('**/globe-preview/**',async route=>{
      if(route.request().url().includes('/globe-preview/catalog/'))catalogReads++;else packetReads++;
      if(delayMs)await sleep(delayMs);
      await route.continue().catch(error=>{if(!page.isClosed())throw error;});
    });
    const stats=()=>page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
    const before=await stats();
    const input=await gesture(page,kind,true);
    const sample=await page.evaluate(()=>window.__pandoFrameProbe.end());
    await ready(page,'final navigation pose',{settled:true,afterFrame:before.frameId});
    await page.waitForFunction(()=>{
      const s=window.__PANDOLAB_VIEWER__.rendererStats();
      return !s.navigationWorld?.displayed&&s.geometryLod.requested===s.geometryLod.displayed;
    },null,{timeout:30000});
    const after=await stats();
    if(!input.eventCounts.matched||!sample.poseDraws.length||after.projectRenderBlocked||after.optionalErrors.length)
      throw Error('Incomplete navigation replay: '+JSON.stringify([input.eventCounts,after.optionalErrors]));
    return {kind,delayMs,gpu:gpu.classification,adapter:info.renderer,catalogReads,packetReads,
      dataPin:await page.evaluate(()=>window.PANDOLAB_BUILD_META.dataRevision),
      worldFrames:requireWorld?after.navigationWorld.frames-before.navigationWorld.frames:null,
      firstMapMs:before.navigationWorld?.firstMapAt,worldReadyMs:before.navigationWorld?.readyAt,
      worldMemory:after.navigationWorld?.memory,residentBytes:after.residency.totalBytes,budgetBytes:after.residency.byteBudget,...summarize(sample)};
  }finally{await context.close();}
}
// Use the same startup drag and visited route for a deployed snapshot and
// its candidate. All timestamps come from the page's performance time origin.
export async function measureNavigationRevisit({browser,baseURL,ready,goToCoordinate}){
  const [{viewport,deviceScaleFactor}]=profiles;
  const context=await browser.newContext({baseURL,viewport,deviceScaleFactor,reducedMotion:'no-preference'});
  try{
    await context.addInitScript(installProbe);
    await context.addInitScript(()=>{
      const s=window.__pandoStartupSample={map:null,initialCenter:null,input:null,moved:null};
      function observe(){
        const view=document.querySelector('#map canvas')?.__pandoDrawCamera;
        if(s.map===null&&view&&window.__PANDOLAB_VIEWER__?.initialMapPresented()){
          s.map=performance.now();s.initialCenter=String(view.center);
        }
        if(s.input!==null&&view&&String(view.center)!==s.initialCenter){s.moved=performance.now();return;}
        requestAnimationFrame(observe);
      }
      requestAnimationFrame(observe);
    });
    const page=await context.newPage(),reads=[];
    page.on('response',response=>{
      if(response.ok()&&response.url().includes('/globe-preview/'))reads.push(response.url());
    });
    await page.goto('./?debug=1&perf=1',{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.__pandoStartupSample.map!==null,null,{timeout:90000});
    const rect=await page.locator('#map canvas').first().boundingBox();
    const x=rect.x+rect.width/2,y=rect.y+rect.height*.45;
    await page.evaluate(()=>window.__pandoFrameProbe.beginReplay('pan'));
    await page.mouse.move(x,y);await page.mouse.down();
    await page.evaluate(()=>{window.__pandoStartupSample.input=performance.now();});
    await page.mouse.move(x+30,y);
    await page.waitForFunction(()=>window.__pandoStartupSample.moved!==null);
    await page.mouse.up();await page.evaluate(()=>window.__pandoFrameProbe.finishReplay({pointerdown:1,pointermove:1,pointerup:1}));
    const gpu=classifyGpuEvidence(await page.evaluate(()=>window.__pandoFrameProbe.info()),await browserGpuInfo(browser));
    if(!gpu.hardware)throw Error(gpu.reason);
    const start=async()=>{
      await goToCoordinate(page,[10,48],4);
      await page.waitForFunction(()=>{
        const s=window.__PANDOLAB_VIEWER__.rendererStats(),w=s.navigationWorld;
        return (!w||w.gpuReady&&!w.displayed)&&!s.loadGate.active&&!s.loadGate.queued&&!s.gpuPairPreparing;
      },null,{timeout:90000});
    };
    await start();await gesture(page,'pan',false);await ready(page,'visited route',{settled:true});
    await start();
    const visited=new Set(reads),offset=reads.length;
    const input=await gesture(page,'pan',true);
    const sample=await page.evaluate(()=>window.__pandoFrameProbe.end());
    await ready(page,'revisited route',{settled:true});
    if(!input.eventCounts.matched)throw Error('Incomplete revisit input');
    const result=await page.evaluate(()=>{
      const {map,input,moved}=window.__pandoStartupSample,s=window.__PANDOLAB_VIEWER__.rendererStats();
      return {firstMapMs:map,firstMotionMs:moved,firstInputMs:input,firstInputToMotionMs:moved-input,
        dataPin:window.PANDOLAB_BUILD_META.dataRevision,residentBytes:s.residency.totalBytes,world:s.navigationWorld};
    });
    return {...result,revisitRequests:reads.length-offset,repeatResponses:reads.slice(offset).filter(url=>visited.has(url)).length,
      ...summarize(sample)};
  }finally{await context.close();}
}
async function collectRun({browser,url,profile,kind,open,ready,goToCoordinate,expectedCommit,pin,system}){
  const context=await browser.newContext({baseURL:url,viewport:profile.viewport,deviceScaleFactor:profile.deviceScaleFactor,reducedMotion:'no-preference'});
  try{
    await context.addInitScript(installProbe);
    const page=await context.newPage();
    const health=await page.request.get('./__preview_health');
    const headers=health.headers();
    if(headers['x-pando-test-source-commit']!==expectedCommit||headers['x-pando-test-data-pin']!==pin)
      throw Error('Incorrect source/data identity: '+JSON.stringify(headers));
    await open(page,'&perf=1');
    const info=await page.evaluate(()=>window.__pandoFrameProbe.info());
    const gpu=classifyGpuEvidence(info,system);
    console.log('[viewer-gpu-evidence]',JSON.stringify({info,system,gpu,mode:gpuMode}));
    if(gpuMode==='hardware'&&!gpu.hardware)throw Error('HARDWARE VERIFICATION BLOCKED: '+gpu.reason);
    if(gpuMode==='software-diagnostic'&&gpu.classification!=='software')throw Error('Software diagnostic requires a confirmed software renderer: '+gpu.reason);
    const identity=()=>page.evaluate(()=>({
      month:window.__PANDOLAB_VIEWER__.documentState().timelineCursor,
      dataRevision:window.PANDOLAB_BUILD_META.dataRevision,
    }));
    const data=await identity();
    const center=[10,48],zoom=kind==='pan'?4:kind==='cold-pan'?7:kind==='lod-zoom'?3.45:5;
    const requests=new Map();
    page.on('requestfinished',req=>{
      const path=new URL(req.url()).pathname;
      if(path.includes('/globe-preview/'))requests.set(path,(requests.get(path)??0)+1);
    });
    await goToCoordinate(page,center,zoom);
    if(kind!=='cold-pan'&&kind!=='lod-zoom'){
      await gesture(page,kind,false);
      await ready(page,'benchmark warm-up',{settled:true});
      await goToCoordinate(page,center,zoom);
    }
    await ready(page,'benchmark starting view',{settled:true});
    // Allow the initially visible region to settle without visiting the
    // cold route or crossing its LOD threshold before the measured gesture.
    await page.waitForFunction(()=>{
      const s=window.__PANDOLAB_VIEWER__.rendererStats(),n=s.navigation;
      return !s.loadGate.active&&!s.loadGate.queued&&!n.basePending&&!n.physicalPending&&!n.catalogPending;
    },null,{timeout:90000});
    // Give both builds the same opportunity to settle and prepare nearby
    // LOD resources; do not visit the measured cold route in advance.
    await page.waitForTimeout(1200);
    await ready(page,'benchmark fixed preparation interval',{settled:true});
    const beforeStats=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
    const before=beforeStats.presentedFrame,networkBefore=new Map(requests);
    const input=await gesture(page,kind,true);
    await ready(page,'benchmark final view',{settled:true,afterFrame:before.frameId});
    const {sample,finished}=await page.evaluate(()=>({sample:window.__pandoFrameProbe.end(),finished:performance.now()}));
    if(!sample)throw Error('No collected input sample');
    const settleMs=round(Math.max(0,finished-sample.end));
    const inputCount=sample.events.length;
    const inputMatched=input.eventCounts.matched&&input.dispatched===inputSteps&&input.skipped===0&&inputCount===inputSteps;
    // Keep evidence even when the browser coalesces or drops a replay
    // event; such a pair is not a valid performance comparison.
    const after=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
    if(!sample||!sample.events.length||!sample.draws.length||!sample.poseDraws.length||!after.presentedFrame||after.projectRenderBlocked||after.webglContextLost)
      throw Error('No valid map frame measurement');
    const delta=(path)=>{
      const get=s=>path.split('.').reduce((v,key)=>v?.[key],s);
      const a=get(beforeStats),b=get(after);return Number.isFinite(a)&&Number.isFinite(b)?b-a:null;
    };
    const diagnostics=Object.fromEntries(['navigation.coveredFastFrames','navigation.plannedFrames','navigation.coverageDeferredFrames',
      'navigation.gpuDeferredFrames','territorialChunkCache.misses','physicalCache.misses','packetWorker.cancelled',
      'spatialCatalog.cache.misses','spatialCatalog.selectionsBuilt','inputWork.wheelSteps','inputWork.inertiaSteps',
      'navigationMotion.waits','navigationMotion.reusedPending','navigationRequests.superseded',
      'navigationPrefetch.completed','publicationWork.residentLedgerSkips','pickPublication.coverageBuilds',
      'residency.reclaimPasses','preservedScreen.idleCaptures','preservedScreen.captures','gpuLookahead.ready',
      'gpuLookahead.budget.uploadBytes','residentCache.meshCache.prefetchReadyHits','navigationPrefetch.staleStops',
      'navigationPrefetch.partialPlans','navigationPrefetch.claimedBytes','territorialChunkCache.speculativePromotions',
      'physicalCache.speculativePromotions'].map(path=>[path,delta(path)]));
    const timings=Object.fromEntries(Object.entries(after.performance?.phases??{}).flatMap(([phase,row])=>{
      const old=beforeStats.performance?.phases?.[phase],count=row.count-(old?.count??0);
      return count>0?[[phase,{count,meanMs:round((row.totalMs-(old?.totalMs??0))/count)}]]:[];
    }));
    const networkDelta=[...requests].map(([path,count])=>({path,count:count-(networkBefore.get(path)??0),prior:networkBefore.get(path)??0})).filter(row=>row.count>0);
    return {commit:expectedCommit,profile:profile.name,kind,info,gpu,data,startCamera:before.camera,
      startSize:before.size,actualDpr:before.dpr,endCamera:after.presentedFrame.camera,
      ...summarize(sample),input:{...input,observed:inputCount,matched:inputMatched},settleMs,drawCallsAfter:after.drawCalls,
      lodBefore:beforeStats.geometryLod,lodAfter:after.geometryLod,optionalErrors:after.optionalErrors,
      network:{requests:networkDelta.reduce((n,row)=>n+row.count,0),unique:networkDelta.length,
        repeated:networkDelta.reduce((n,row)=>n+Math.max(0,row.count-(row.prior?0:1)),0)},
      memory:{before:beforeStats.residency,after:after.residency},diagnostics,timings};
  }finally{await context.close();}
}
// A capture uses only the current clean checkout. Comparing saved captures
// is deliberately sequential: no temporary clone, worktree, data pin edit,
// or force removal. A reference is optional and must use identical inputs.
export async function runFrameBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate}){
  const identity=await benchmarkIdentity(baseURL),system=await browserGpuInfo(browser);
  const reference=await readReference('navigation');
  const report={schema:'pando-viewer-benchmark-v2',kind:'navigation',complete:false,identity,
    gpuMode,system,networkMode:'local immutable server; no network emulation',chromium:browser.version(),platform:platform(),os:release(),
    cpu:cpus()[0]?.model,logicalCores:cpus().length,durationMs:duration,inputSteps,profiles,scenarios,
    method:'fixed-count sequential CDP replay; default framebuffer submissions and actual submitted camera; not compositor scanout or GPU execution time',
    results:[]};
  let activeRun=null;
  const partial=error=>saveReport(testInfo,'frame-ab-partial.json',{...report,complete:false,activeRun,failure:error?String(error.message??error):null});
  try{
    await partial();
    for(const profile of profiles)for(const kind of scenarios)for(let repeat=1;repeat<=2;repeat++){
      activeRun={profile:profile.name,kind,repeat};await partial();
      const result=await collectRun({browser,url:baseURL,profile,kind,open,ready,goToCoordinate,
        expectedCommit:identity.commit,pin:identity.dataPin,system});
      report.results.push({repeat,...result});await partial();
      if(!result.input.matched)throw Error('Input replay mismatch; raw measurement retained');
      if(result.optionalErrors?.length)throw Error('Optional renderer failures invalidate performance comparison');
      console.log('[viewer-frame-run]',JSON.stringify({profile:profile.name,kind,repeat,fps:result.fps,changedPoseFps:result.changedPoseFps}));
    }
    report.hardwareVerified=report.results.every(row=>row.gpu.hardware);
    report.inputReplayVerified=report.results.every(row=>row.input.matched);
    report.summaries=summarizeRuns(report.results);
    report.complete=true;
    if(reference){assertComparableBenchmark(reference,report);report.comparison={reference:reference.identity.commit,
      referenceSummaries:summarizeRuns(reference.results),candidateSummaries:report.summaries};}
    const file=await saveReport(testInfo,'frame-ab.json',report);
    await testInfo.attach('frame-ab',{path:file,contentType:'application/json'});
    console.log('[viewer-frame-summary]',JSON.stringify(report.summaries));
    return report;
  }catch(error){await partial(error);throw error;}
}

// Exact submitted geometry can be measured independently of motion FPS.
// A reduction is an observation, not a success condition for every change.
export async function runSpatialDrawBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate}){
  const identity=await benchmarkIdentity(baseURL),reference=await readReference('spatial');
  const system=await browserGpuInfo(browser);
  const views=[{center:[10,45],zoom:4},{center:[10,48],zoom:5},{center:[30.36,46.24],zoom:10}];
  const report={schema:'pando-viewer-benchmark-v2',kind:'spatial',complete:false,identity,system,
    chromium:browser.version(),platform:platform(),os:release(),cpu:cpus()[0]?.model,
    logicalCores:cpus().length,gpuMode,networkMode:'local immutable server; no network emulation',views,results:[]};
  const context=await browser.newContext({baseURL,viewport:{width:1024,height:768},deviceScaleFactor:1,reducedMotion:'reduce'});
  try{
    await context.addInitScript(installProbe);
    const page=await context.newPage();
    await open(page);
    for(const target of views){
      await goToCoordinate(page,target.center,target.zoom);
      await page.waitForFunction(()=>{
        const s=window.__PANDOLAB_VIEWER__.rendererStats(),n=s.navigation;
        return !s.loadGate.active&&!s.loadGate.queued&&!s.packetWorker.running&&
          !n.basePending&&!n.physicalPending&&!n.catalogPending;
      },null,{timeout:90000});
      const afterFrame=await page.evaluate(()=>{
        const frameId=window.__PANDOLAB_VIEWER__.rendererStats().frameId;
        window.__PANDOLAB_MAP_HOST__.requestRepaint('spatial-draw-benchmark');
        return frameId;
      });
      await ready(page,'fixed spatial draw '+target.zoom,{afterFrame,settled:true});
      const measured=await page.evaluate(()=>{
        const s=window.__PANDOLAB_VIEWER__.rendererStats();
        return {camera:s.presentedFrame.camera,size:s.presentedFrame.size,dpr:s.presentedFrame.dpr,
          lod:s.geometryLod,spatial:s.spatialRendering,drawCalls:s.drawCalls,
          errors:s.optionalErrors,actual:window.__pandoFrameProbe.drawWork(),info:window.__pandoFrameProbe.info()};
      });
      const gpu=classifyGpuEvidence(measured.info,system);
      const row={target,...measured,gpu};report.results.push(row);
      if(row.actual.glError!==0||row.lod.displayed!==row.lod.requested||row.errors.length||
         row.actual.triangles!==row.spatial.submittedTriangles||row.actual.instances<row.spatial.submittedSegments)
        throw Error('Invalid submitted geometry measurement');
      if(gpu.classification!==(gpuMode==='hardware'?'hardware':'software'))throw Error('Requested GPU evidence mode not verified: '+gpu.reason);
    }
    report.complete=true;
    if(reference){assertComparableBenchmark(reference,report);
      report.comparison=views.map((target,i)=>({target,before:reference.results[i].actual,after:report.results[i].actual}));}
    const file=await saveReport(testInfo,'spatial-draw-ab.json',report);
    await testInfo.attach('spatial-draw-ab',{path:file,contentType:'application/json'});
    return report;
  }catch(error){await saveReport(testInfo,'spatial-draw-ab-partial.json',{...report,complete:false,failure:String(error.message??error)});throw error;}
  finally{await context.close();}
}
