import {mkdir,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

// Use actual calendar/camera commands and the same accepted-frame checks
// as the ordinary Viewer scenarios. Retained heap is a diagnostic trend,
// not a driver-memory estimate or proof of a leak.
export async function runViewerStability({page,testInfo,open,ready,month,goToCoordinate}){
  const errors=[],samples=[],transitions=[],dates=['1801-01','1922-12','2025-12','1950-06','1912-12','2024-12'];
  const views=[{center:[10,45],zoom:3},{center:[30,46],zoom:5},{center:[-75,40],zoom:8},
    {center:[130,35],zoom:4},{center:[179,65],zoom:3},{center:[10,45],zoom:3}];
  const started=performance.now();
  const file=testInfo.outputPath('stability.json');
  await mkdir(dirname(file),{recursive:true});
  let identity=null,complete=false,failure=null,soakStarted=null,iterations=0;
  const persist=()=>writeFile(file,JSON.stringify({schema:'pando-viewer-stability-v2',complete,failure,
    identity,elapsedMs:performance.now()-started,soakElapsedMs:soakStarted===null?0:performance.now()-soakStarted,
    iterations,transitions,samples,errors},null,2)+'\n');
  const onError=error=>errors.push(error.message);
  page.on('pageerror',onError);
  const session=await page.context().newCDPSession(page);
  const state=()=>page.evaluate(()=>{
    const viewer=window.__PANDOLAB_VIEWER__,s=viewer.rendererStats();
    return {month:viewer.documentState().timelineCursor,frame:s.presentedFrame,
      projectRenderBlocked:s.projectRenderBlocked,webglContextLost:s.webglContextLost,
      optionalErrors:s.optionalErrors,residency:s.residency,cache:s.residentCache,
      packetWorker:s.packetWorker,labels:s.labelAtlas,loadGate:s.loadGate,
      navigation:s.navigation,geometryLod:s.geometryLod,performance:s.performance};
  });
  const verify=async()=>{
    const s=await state();
    if(s.projectRenderBlocked||s.webglContextLost||s.optionalErrors?.length||errors.length)
      throw Error('Viewer error during stability capture: '+JSON.stringify({errors,optional:s.optionalErrors}));
    if(!s.frame||s.frame.month!==s.month)throw Error('Missing accepted dated frame');
    return s;
  };
  async function moveTo(target){
    const s=await state(),view=s.frame?.camera;
    if(view&&view.zoom===target.zoom&&view.center?.every((value,i)=>Math.abs(value-target.center[i])<1e-7))
      return;
    await goToCoordinate(page,target.center,target.zoom);
    await ready(page,'stability camera',{settled:true});
  }
  async function changeDate(target,phase){
    const before=await state();
    if(before.month===target)return false;
    const start=performance.now();
    await month(page,target);
    await ready(page,'stability date '+target,{month:target,afterFrame:before.frame.frameId,settled:true});
    const after=await verify();
    if(after.month!==target||after.frame.frameId<=before.frame.frameId)throw Error('Date change not presented');
    transitions.push({phase,from:before.month,to:target,ms:performance.now()-start,frameId:after.frame.frameId});
    return true;
  }
  async function sample(label){
    await ready(page,'stability checkpoint '+label,{settled:true});
    await session.send('HeapProfiler.collectGarbage');
    const perf=await session.send('Performance.getMetrics'),s=await verify();
    samples.push({label,elapsedMs:performance.now()-started,
      heapBytes:perf.metrics.find(m=>m.name==='JSHeapUsedSize')?.value??null,
      nodes:perf.metrics.find(m=>m.name==='Nodes')?.value??null,state:s});
    await persist();
  }
  try{
    await session.send('Performance.enable');
    const health=await page.request.get('./__preview_health');
    if(!health.ok())throw Error('Pinned local verification server required');
    const headers=health.headers();
    identity={commit:headers['x-pando-test-source-commit'],dataPin:headers['x-pando-test-data-pin'],
      sourceSha256:headers['x-pando-test-source-sha256']};
    if(!identity.commit||!identity.dataPin||!identity.sourceSha256)throw Error('Missing test source/data identity');
    await open(page,'&perf=1');
    identity.dataRevision=await page.evaluate(()=>window.PANDOLAB_BUILD_META.dataRevision);
    for(const target of dates)await changeDate(target,'warm-up');
    await moveTo(views[0]);
    await sample('warm');
    let completed=0;
    for(let i=0;completed<100;i++){
      if(await changeDate(dates[i%dates.length],'date-cycle'))completed++;
      // Sample only comparable date-cycle endpoints (multiples of the
      // six-date cycle) so retained heap does not mix different maps.
      if(completed>0&&completed%12===0&&samples.at(-1)?.label!=='date-'+completed)await sample('date-'+completed);
    }
    await changeDate(dates.at(-1),'checkpoint');
    await sample('date-cycle-final');
    soakStarted=performance.now();
    while(performance.now()-soakStarted<30*60*1000){
      const view=views[iterations%views.length];
      await moveTo(view);
      await changeDate(dates[iterations%dates.length],'navigation-soak');
      await verify();
      iterations++;
      if(iterations%views.length===0)await sample('soak-'+iterations);
      await page.waitForTimeout(1000);
    }
    await changeDate(dates.at(-1),'final');
    await moveTo(views[0]);
    await sample('final');
    if(transitions.filter(row=>row.phase==='date-cycle').length!==100||performance.now()-soakStarted<30*60*1000)
      throw Error('Stability scope incomplete');
    complete=true;
  }catch(error){failure=String(error.message??error);throw error;}
  finally{
    page.off('pageerror',onError);
    try{await persist();await testInfo.attach('stability',{path:file,contentType:'application/json'});}
    finally{await session.detach();}
  }
}
