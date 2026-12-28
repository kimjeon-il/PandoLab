// Explicit local diagnostic against the deployed, pinned Viewer. Never serves a new map.
// node tests/browser/stencil-benchmark.mjs [3|2|pc] [A|B] [quick|views|motion|history|restore|control|cold|full]
// A/B selects the cold path. Paired draws share a pose. Metrics are [count, median ms, p95 ms].
// The history scenario deliberately fails on any slot or color mismatch.
import {chromium} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {instrumentViewer,installLab} from './stencil-fill-lab.mjs';
const origin='https://kimjeon-il.github.io/PandoLab/';
const expected=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const data=JSON.parse(readFileSync('config/library-data.json')).revision;
const [profile='3',mode='A',kind='quick']=process.argv.slice(2);
if(!['3','2','pc'].includes(profile)||!['A','B'].includes(mode)||
  !['quick','views','motion','history','restore','control','cold','full','save','historySave'].includes(kind))
  throw Error('Unknown benchmark configuration');
if(['save','historySave'].includes(kind))mkdirSync('test-results/stencil-lab',{recursive:true});
const mobile=profile!=='pc';
const browser=await chromium.launch({channel:'msedge',args:['--use-angle=d3d11']});
const log=(...args)=>console.log(profile,mode,...args.map(x=>typeof x==='string'?x:JSON.stringify(x)));
const quant=(xs,q)=>xs.length?+xs.slice().sort((a,b)=>a-b)[Math.ceil(q*xs.length)-1].toFixed(2):null;
const summary=xs=>[xs.length,quant(xs,.5),quant(xs,.95)];
const report=rows=>Object.fromEntries(['A','B'].map(v=>{
 const list=rows.filter(x=>x.name===v);
 return [v,[summary(list.map(x=>x.gpu).filter(Number.isFinite)),summary(list.map(x=>x.cpu))]];
}));
try{
 const p=await browser.newPage({viewport:mobile?{width:390,height:844}:{width:1920,height:1080},
   deviceScaleFactor:mobile?Number(profile):1,isMobile:mobile,hasTouch:true,timezoneId:'Asia/Seoul'});
 const errors=[];
 const mismatches=[];
 const check=(label,row)=>{
   if(row.badIds||row.changed)mismatches.push([label,row.badIds,row.changed]);
   log(label,row);
 };
 p.on('pageerror',e=>{errors.push(e.message);log('error',e.stack?.slice(0,450));});
 p.on('console',m=>{if(m.type()==='warning'&&/INVALID|WebGL:/.test(m.text()))log('warning',m.text().slice(0,240));if(m.type()==='error'){errors.push(m.text());log('gl',m.text().slice(0,500));}});
 await p.addInitScript(installLab,mode);
 await p.addInitScript(()=>{window.long=[];new PerformanceObserver(l=>window.long.push(...l.getEntries().map(e=>Math.round(e.duration)))).observe({type:'longtask',buffered:true});});
 await p.route('**/modules/viewer-composition.js*',async route=>{
   const response=await route.fetch(),code=await response.text();
   try{await route.fulfill({response,body:instrumentViewer(code)});}
   catch(e){log('inject',e.message);await route.abort();}
 });
 const cdp=await p.context().newCDPSession(p);
 if(mobile)await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
 await cdp.send('Network.enable');let bytes=0;
 cdp.on('Network.loadingFinished',e=>bytes+=e.encodedDataLength);
 await p.goto(origin+'?debug=1',{waitUntil:'domcontentloaded',timeout:60000});
 const ready=async(view=null,month=null)=>p.waitForFunction(({view,month})=>{
   const v=window.__PANDOLAB_VIEWER__,s=v?.rendererStats(),a=document.querySelector('#map canvas:not([data-globe-preserved-frame])')?.__pandoCompletedCamera;
   if(s?.errorMessage||s?.temporalPresentation?.sourceError)throw Error(s.errorMessage||s.temporalPresentation.sourceError);
   return !!(v?.initialMapPresented()&&s.mapReady&&!s.temporalPresentationPending&&a&&!s.surface.gpuCadence.pending&&
    (!view||(Math.abs(a.zoom-view.zoom)<.001&&a.center.every((x,i)=>Math.abs(x-view.center[i])<.001)))&&
    (!month||v.documentState().timelineCursor===month));
 },{view,month},{timeout:90000});
 await ready().catch(async e=>{log('state',await p.evaluate(()=>document.body.innerText.slice(-450)));throw e;});
 const init=await p.evaluate(()=>{const m=window.PANDOLAB_BUILD_META,s=window.__PANDOLAB_VIEWER__.rendererStats();return {sha:m.sourceCommit,data:m.dataCommit,ms:performance.now(),r:s.acceptedRaster,long:Math.max(...window.long),stats:window.fillLab.stats};});
 if(init.sha!==expected||init.data!==data)throw Error('Unpaired deployment '+JSON.stringify(init));
 log('initial',init,bytes);
 const close=async()=>{if(await p.locator('#reviewCloseBtn').isVisible())await p.locator('#reviewCloseBtn').click();};
 await close();await p.waitForTimeout(1500);
 const visit=async(center,zoom)=>{
   const view={center,zoom};
   await p.evaluate(view=>window.__PANDOLAB_MAP_HOST__.setViewState({projection:'globe',view}),view);
   await ready(view);await p.waitForTimeout(300);await ready(view);
 };
 async function pair(name,save=false){
   const out=await p.evaluate(save=>window.fillLab.compare(save),save);
   if(save)for(const key of ['A','B','diff','mask']){
     writeFileSync('test-results/stencil-lab/'+name+'-'+key+'.png',Buffer.from(out[key],'base64'),{flag:'wx'});delete out[key];
   }
   check(name,out);
   const rows=await p.evaluate(async()=>{window.fillLab.begin();await window.fillLab.bench(6);return window.fillLab.stop();});
   log(name+'-gpu',report(rows.slice(2)));
 }
 if(kind!=='cold'&&kind!=='control')await pair('start');
 if(['save','views','full'].includes(kind)){
   for(const [name,center,z] of [['world',[12,32],1.6],['Europe',[12,49],5],['Korea',[129,37],6],['Islands',[119,-4],5],['Arctic',[175,79],3],['Seam',[-179,12],3]]){
     await visit(center,z);await pair(name,kind==='save'&&['world','Europe','Korea'].includes(name));
   }
 }
 async function gestures(){
   const touch=(type,coords)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:coords.map(([x,y],id)=>({id,x,y}))});
   const center=mobile?[195,422]:[950,500];
   const kinds=['pan','pinch'];
   for(const action of kinds){
     const results={A:[],B:[]};
     for(let i=0;i<5;i++)for(const v of i%2?['B','A']:['A','B']){
       await p.evaluate(v=>window.fillLab.setMode(v),v);
       await visit([12,32],1.6);
       await p.evaluate(v=>window.fillLab.motion(v),v);
       const [x,y]=center;
       const points=i=>action==='pan'?[[x-65+i*7,y+i*2]]:[[x-32-i*7,y],[x+32+i*7,y]];
       await touch('touchStart',points(0));
       for(let j=1;j<=16;j++){
         await touch('touchMove',points(action==='pan'?j:j<=8?j:16-j));
         await p.waitForTimeout(18);
       }
       await p.waitForTimeout(200);await touch('touchEnd',[]);
       await p.waitForTimeout(450);await ready();
       const result=await p.evaluate(()=>window.fillLab.finish());
       if(result.times.length<2||!Number.isFinite(result.lag))throw Error('Gesture not rendered '+action+' '+JSON.stringify(result).slice(0,130));
       results[v].push(result);
     }
     for(const [name,parts] of Object.entries(results)){
       const rows=parts.flatMap(r=>r.rows);
       log(action,name,{gpu:summary(rows.map(x=>x.gpu).filter(Number.isFinite)),cpu:summary(rows.map(x=>x.cpu)),
         lag:summary(parts.map(x=>x.lag)),gap:summary(parts.flatMap(r=>r.times.slice(1).map((t,i)=>t-r.times[i])))});
     }
   }
 }
 async function history(){
   for(const v of ['A','B']){
     await p.evaluate(v=>window.fillLab.setMode(v),v);await visit([10,51],5);
     const hit=await p.evaluate(()=>{const pt=window.__PANDOLAB_MAP_HOST__.project([10,51]),r=document.querySelector('#map canvas:not([data-globe-preserved-frame])').getBoundingClientRect();return [pt[0]+r.x,pt[1]+r.y];});
     await p.mouse.click(...hit);await p.waitForFunction(()=>window.__PANDOLAB_VIEWER__.selectionSnapshot().items.some(x=>x.id==='DEU'));
     await p.locator('#reviewCloseBtn').waitFor({timeout:15000});await close();await ready();
     check('selection '+v,await p.evaluate(()=>window.fillLab.compare(false)));
     await p.mouse.click(10,Math.floor((mobile?844:1080)/2));await close();
   }
   for(const year of ['1910','1945','2026']){
     await p.locator('#timelineDateButton').click();await p.locator('#timelineViewUnit').selectOption('month');
     await p.locator('#timelineYearInput').fill(year);await p.locator('#timelineMonthInput').selectOption('7');
     await p.locator('#timelineGoBtn').click();await ready(null,year+'-07');
     await visit([12,49],5);await pair(year,kind==='historySave'&&year==='1910');
   }
 }
 if(kind==='motion'||kind==='full')await gestures();
 if(kind==='history'||kind==='full'||kind==='historySave')await history();
 if(kind==='restore'||kind==='full'||kind==='control'){
   await p.evaluate(v=>window.fillLab.setMode(v),kind==='control'?'A':'B');
   await visit([12,49],5);
   await p.waitForTimeout(2200);
   const prior=await p.evaluate(()=>window.__PANDOLAB_VIEWER__.rendererStats().preservedScreen);
   log('preservation',prior);
   await p.evaluate(()=>{
     window.loss=document.querySelector('#map canvas:not([data-globe-preserved-frame])').getContext('webgl2').getExtension('WEBGL_lose_context');
     window.loss.loseContext();
   });
   await p.waitForFunction(()=>window.__PANDOLAB_VIEWER__.rendererStats().webglContextLost);
   if(prior?.frameId>0)await p.locator('#map canvas[data-globe-preserved-frame]').waitFor();
   await p.evaluate(()=>window.loss.restoreContext());
   await p.waitForFunction(()=>{const s=window.__PANDOLAB_VIEWER__.rendererStats();
     return !s.webglContextLost&&s.mapReadiness.mapReady;
   },null,{timeout:45000});
   await ready({center:[12,49],zoom:5});await p.waitForTimeout(600);
   await pair('restored');
 }
 if(errors.length)throw Error(errors[0]);
 if(mismatches.length)throw Error('Reject stencil coverage '+JSON.stringify(mismatches));
}finally{await browser.close();}
