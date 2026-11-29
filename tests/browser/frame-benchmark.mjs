import {execFileSync,spawn} from 'node:child_process';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir,cpus,platform,release} from 'node:os';
import {resolve,join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {libraryCheckout} from '../../tools/data/library-context.mjs';

const baseline=process.env.PANDOLAB_FRAME_BENCHMARK_BASELINE??'b38fe281fdca4c6f2c4b045ad8e69ea13b663eae';
if(!/^[0-9a-f]{40}$/i.test(baseline))throw Error('Benchmark baseline must be a full commit SHA');
const duration=5000,interval=1000/60;
const profiles=[
  {name:'desktop',viewport:{width:1024,height:768},deviceScaleFactor:1.5},
  {name:'small-viewport',viewport:{width:390,height:844},deviceScaleFactor:2.625},
];
const round=n=>Math.round(n*100)/100;
const percentile=(values,p)=>{
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  return round(sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]);
};
const git=(root,...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const getPort=async()=>{
  const server=createServer();
  await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));
  const port=server.address().port;
  await new Promise(yes=>server.close(yes));
  return port;
};
async function startBaseline(root){
  const directory=await mkdtemp(join(tmpdir(),'pandolab-frame-ab-')),worktree=join(directory,'baseline');
  let child,output='';
  const close=async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){
      const exited=once(child,'exit');child.kill();await Promise.race([exited,sleep(5000)]);
      if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
    }
    try{git(root,'worktree','remove','--force',worktree);}catch{}
    await rm(directory,{recursive:true,force:true});
  };
  try{
    try{git(root,'cat-file','-e',baseline+'^{commit}');}
    catch{git(root,'fetch','--no-tags','--depth=1','origin',baseline);}
    git(root,'worktree','add','--detach',worktree,baseline);
    const pin=JSON.parse(await readFile(join(root,'config/library-data.json'),'utf8'));
    const oldPin=JSON.parse(await readFile(join(worktree,'config/library-data.json'),'utf8'));
    if(pin.repository!==oldPin.repository||pin.revision!==oldPin.revision)throw Error('A/B data pin differs');
    if(!(await readFile(join(root,'pnpm-lock.yaml'))).equals(await readFile(join(worktree,'pnpm-lock.yaml'))))
      throw Error('A/B dependency lock differs');
    await symlink(join(root,'node_modules'),join(worktree,'node_modules'),platform()==='win32'?'junction':'dir');
    const port=await getPort(),url='http://127.0.0.1:'+port;
    child=spawn(process.execPath,['tests/browser/server.mjs'],{cwd:worktree,
      env:{...process.env,PANDOLAB_TEST_PORT:String(port),PANDOLAB_LIBRARY_DATA_ROOT:libraryCheckout(root)},stdio:['ignore','pipe','pipe']});
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{output=(output+chunk.toString()).slice(-16000);});
    const deadline=Date.now()+300000;
    while(Date.now()<deadline){
      if(child.exitCode!==null||child.signalCode!==null)throw Error('Baseline server failed: '+output);
      try{
        const res=await fetch(url+'/__preview_health',{signal:AbortSignal.timeout(1000)});
        if(res.ok&&res.headers.get('X-Pando-Test-Source-Commit')===baseline)return {url,close,pin:pin.revision};
      }catch{}
      await sleep(500);
    }
    throw Error('Baseline server startup timed out: '+output);
  }catch(error){await close();throw error;}
}

// Common external probe: do not use either renderer's own timing or count
// requestAnimationFrame callbacks as map FPS. Count only real draw calls
// to the map canvas' default framebuffer, excluding GPU upload targets.
function installProbe(){
  const p=WebGL2RenderingContext.prototype,states=new WeakMap();
  let sample=null,glContext=null;
  const get=gl=>{
    let state=states.get(gl);
    if(!state){
      state={map:false,framebuffer:null,drawn:false};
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
    if(state.map&&!state.framebuffer&&(mask&this.COLOR_BUFFER_BIT))state.drawn=false;
    return result;
  };
  for(const method of ['drawArrays','drawElements','drawArraysInstanced','drawElementsInstanced','drawRangeElements']){
    const original=p[method];if(typeof original!=='function')continue;
    p[method]=function(...args){
      const result=original.apply(this,args),state=states.get(this);
      if(sample&&state?.map&&!state.framebuffer&&!state.drawn){
        state.drawn=true;
        const now=performance.now();
        sample.draws.push(now);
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
  addEventListener('pointermove',capture,true);
  addEventListener('wheel',capture,true);
  function raf(time){if(sample)sample.raf.push(time);requestAnimationFrame(raf);}
  requestAnimationFrame(raf);
  window.__pandoFrameProbe={
    begin(ms){const start=performance.now()+100;sample={start,end:start+ms,draws:[],raf:[],events:[],latencies:[],eventQueue:[],pendingInputs:[]};},
    end(){const out=sample;sample=null;return out;},
    info(){
      if(!glContext)throw Error('Map WebGL2 context missing');
      const debug=glContext.getExtension('WEBGL_debug_renderer_info');
      return {renderer:debug?glContext.getParameter(debug.UNMASKED_RENDERER_WEBGL):glContext.getParameter(glContext.RENDERER),
        vendor:debug?glContext.getParameter(debug.UNMASKED_VENDOR_WEBGL):glContext.getParameter(glContext.VENDOR),
        width:glContext.drawingBufferWidth,height:glContext.drawingBufferHeight,devicePixelRatio};
    },
  };
}
function summarize(sample){
  const inWindow=t=>t>=sample.start&&t<=sample.end;
  const draws=sample.draws.filter(inWindow),rafs=sample.raf.filter(inWindow);
  const gaps=[sample.start,...draws,sample.end].slice(1).map((t,i)=>t-[sample.start,...draws][i]);
  return {fps:round(draws.length/((sample.end-sample.start)/1000)),draws:draws.length,
    rafFps:round(rafs.length/((sample.end-sample.start)/1000)),
    frameGapP95Ms:percentile(gaps,.95),frameGapP99Ms:percentile(gaps,.99),
    maxFrameGapMs:round(Math.max(...gaps)),gapsOver50Ms:gaps.filter(ms=>ms>50).length,
    inputToNextDrawP95Ms:percentile(sample.latencies,.95),inputQueueP95Ms:percentile(sample.eventQueue,.95),
    deliveredInputs:sample.events.filter(inWindow).length,totalDeliveredInputs:sample.events.length,
    unansweredInputs:sample.pendingInputs.length};
}
async function gesture(page,kind,measure){
  const rect=await page.locator('#map canvas').boundingBox();
  if(!rect||rect.width<=0||rect.height<=0)throw Error('Missing map canvas');
  const x=rect.x+rect.width*.5,y=rect.y+rect.height*.45;
  const cdp=await page.context().newCDPSession(page);
  let dispatched=0,skipped=0;
  const dispatch=(type,fields={})=>cdp.send('Input.dispatchMouseEvent',{type,x,y,modifiers:0,timestamp:Date.now()/1000,...fields});
  try{
    if(kind==='pan')await dispatch('mousePressed',{button:'left',buttons:1,clickCount:1});
    if(measure)await page.evaluate(ms=>window.__pandoFrameProbe.begin(ms),duration);
    const started=performance.now()+100,steps=Math.floor(duration/interval);
    let previous=-1;
    while(previous<steps-1){
      const next=previous+1,due=started+next*interval;
      if(due>performance.now())await sleep(due-performance.now());
      const i=Math.max(next,Math.min(steps-1,Math.floor((performance.now()-started)/interval)));
      const phase=2*Math.PI*i/(steps-1);
      skipped+=i-next;
      if(kind==='pan')await dispatch('mouseMoved',{button:'none',buttons:1,
        x:x+rect.width*.22*Math.sin(phase),y:y+rect.height*.13*Math.sin(phase*2)});
      else{
        let deltaY=0;for(let j=next;j<=i;j++)deltaY+=j%32<16?-12.5:12.5;
        if(deltaY)await dispatch('mouseWheel',{deltaX:0,deltaY});
      }
      dispatched++;previous=i;
    }
    if(kind==='pan')await dispatch('mouseReleased',{button:'left',buttons:0,clickCount:1});
    if(!measure)await sleep(400);
    return {dispatched,skipped,elapsedMs:round(Math.max(0,performance.now()-started))};
  }finally{await cdp.detach();}
}
async function collectRun({browser,url,profile,kind,open,ready,goToCoordinate,expectedCommit,pin}){
  const context=await browser.newContext({baseURL:url,viewport:profile.viewport,deviceScaleFactor:profile.deviceScaleFactor,reducedMotion:'reduce'});
  try{
    await context.addInitScript(installProbe);
    const page=await context.newPage();
    const health=await page.request.get('./__preview_health');
    const headers=health.headers();
    if(headers['x-pando-test-source-commit']!==expectedCommit||headers['x-pando-test-data-pin']!==pin)
      throw Error('Incorrect source/data identity: '+JSON.stringify(headers));
    await open(page);
    const info=await page.evaluate(()=>window.__pandoFrameProbe.info());
    const identity=()=>page.evaluate(()=>({
      month:window.__PANDOLAB_VIEWER__.documentState().timelineCursor,
      dataRevision:window.PANDOLAB_BUILD_META.dataRevision,
    }));
    const data=await identity();
    const center=[10,48],zoom=kind==='pan'?4:5;
    await goToCoordinate(page,center,zoom);
    await gesture(page,kind,false);
    await ready(page,'benchmark warm-up',{settled:true});
    await goToCoordinate(page,center,zoom);
    await ready(page,'benchmark starting view',{settled:true});
    const before=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().presentedFrame);
    const input=await gesture(page,kind,true);
    await ready(page,'benchmark final view',{settled:true,afterFrame:before.frameId});
    const {sample,finished}=await page.evaluate(()=>({sample:window.__pandoFrameProbe.end(),finished:performance.now()}));
    const settleMs=round(Math.max(0,finished-sample.end));
    const after=await page.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats());
    if(!sample||!sample.events.length||!sample.draws.length||!after.presentedFrame||after.projectRenderBlocked||after.webglContextLost)
      throw Error('No valid map frame measurement');
    return {commit:expectedCommit,profile:profile.name,kind,info,data,startCamera:before.camera,
      startSize:before.size,actualDpr:before.dpr,endCamera:after.presentedFrame.camera,
      ...summarize(sample),input,settleMs,drawCallsAfter:after.drawCalls};
  }finally{await context.close();}
}
export async function runFrameBenchmark({browser,baseURL,testInfo,open,ready,goToCoordinate}){
  if(process.env.PANDO_PUBLIC_URL||process.env.PANDOLAB_TEST_BASE_URL)
    throw Error('A/B benchmark requires the local pinned-data Viewer test server');
  const root=resolve(process.cwd()),candidate=git(root,'rev-parse','HEAD');
  const previous=await startBaseline(root),results=[];
  const comparable=(a,b)=>JSON.stringify([a.info,a.data,a.startCamera,a.startSize,a.actualDpr])===
    JSON.stringify([b.info,b.data,b.startCamera,b.startSize,b.actualDpr]);
  try{
    for(const profile of profiles)for(const kind of ['pan','zoom']){
      // ABBA order balances run-order effects; each context gets identical
      // warm-up, source pin, input sequence, viewport and initial camera.
      const pair=[];
      for(const variant of ['before','after','after','before']){
        const result=await collectRun({browser,url:variant==='before'?previous.url:baseURL,
          profile,kind,open,ready,goToCoordinate,expectedCommit:variant==='before'?baseline:candidate,pin:previous.pin});
        if(pair.length&&!comparable(pair[0],result))throw Error('Unmatched A/B conditions: '+JSON.stringify([pair[0],result]));
        pair.push(result);results.push({variant,...result});
        console.log('[viewer-frame-ab-run]',JSON.stringify({variant,...result}));
      }
    }
    const summaries=profiles.flatMap(profile=>['pan','zoom'].map(kind=>{
      const variants=['before','after'].map(variant=>{
        const rows=results.filter(row=>row.profile===profile.name&&row.kind===kind&&row.variant===variant);
        const metrics=['fps','rafFps','frameGapP95Ms','frameGapP99Ms','maxFrameGapMs','inputToNextDrawP95Ms','inputQueueP95Ms','settleMs','deliveredInputs','totalDeliveredInputs','unansweredInputs','gapsOver50Ms'];
        return {variant,...Object.fromEntries(metrics.map(key=>[key,rows.every(row=>Number.isFinite(row[key]))?
          round(rows.reduce((sum,row)=>sum+row[key],0)/rows.length):null]))};
      });
      return {profile:profile.name,kind,before:variants[0],after:variants[1]};
    }));
    const report={baseline,candidate,dataPin:previous.pin,chromium:browser.version(),platform:platform(),os:release(),
      cpu:cpus()[0]?.model,logicalCores:cpus().length,durationMs:duration,method:'default framebuffer draw submissions, not compositor scanout; one in-flight input, coalesced elapsed samples',results,summaries};
    const file=testInfo.outputPath('frame-ab.json');
    await writeFile(file,JSON.stringify(report,null,2)+'\n');
    await testInfo.attach('frame-ab',{path:file,contentType:'application/json'});
    console.log('[viewer-frame-ab-summary]',JSON.stringify(summaries));
    return report;
  }finally{await previous.close();}
}
