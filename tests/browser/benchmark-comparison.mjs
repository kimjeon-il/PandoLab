// Saved captures are comparable only if actual inputs and environment match.
// Source commit may differ; immutable data, native runtime and lock may not.
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const round=n=>Math.round(n*100)/100;
const requiredIdentity=['repository','dataPin','wasmSha256','wasmJsSha256','wasmManifestSha256','lockSha256'];
const metrics=['fps','changedPoseFps','poseGapP95Ms','poseGapP99Ms','maxPoseGapMs','poseGapsOver50Ms','rafFps',
  'frameGapP95Ms','frameGapP99Ms','maxFrameGapMs','inputToNextDrawP95Ms','inputQueueP95Ms','settleMs','deliveredInputs',
  'totalDeliveredInputs','unansweredInputs','gapsOver50Ms'];
export function summarizeRuns(rows){
  const groups=new Map();
  for(const row of rows){
    const key=JSON.stringify([row.profile,row.kind]);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(row);
  }
  return [...groups.values()].map(rows=>({profile:rows[0].profile,kind:rows[0].kind,repeats:rows.length,
    ...Object.fromEntries(metrics.map(key=>[key,rows.every(row=>Number.isFinite(row[key]))?
      round(rows.reduce((sum,row)=>sum+row[key],0)/rows.length):null]))}));
}
export function assertComparableBenchmark(before,after){
  if(before.schema!=='pando-viewer-benchmark-v2'||before.schema!==after.schema||before.kind!==after.kind||
     before.complete!==true||after.complete!==true)throw Error('Incomplete or incompatible capture');
  for(const key of requiredIdentity){
    if(!before.identity?.[key]||before.identity[key]!==after.identity?.[key])throw Error('Benchmark identity mismatch: '+key);
  }
  for(const key of ['gpuMode','chromium','platform','os','cpu','logicalCores','system','networkMode']){
    if(before[key]===undefined||!equal(before[key],after[key]))throw Error('Benchmark environment mismatch: '+key);
  }
  const left=before.results,right=after.results;
  if(!Array.isArray(left)||!left.length||left.length!==right?.length)throw Error('Benchmark coverage mismatch');
  const navigation=before.kind==='navigation';
  if(!navigation&&before.kind!=='spatial')throw Error('Unknown capture kind');
  for(const key of navigation?['inputSteps','durationMs','profiles','scenarios','method']:['views']){
    if(before[key]===undefined||!equal(before[key],after[key]))throw Error('Benchmark scenario mismatch: '+key);
  }
  if(navigation&&(!before.inputReplayVerified||!after.inputReplayVerified))throw Error('Input replay not verified');
  for(let i=0;i<left.length;i++){
    const a=left[i],b=right[i];
    for(const row of [a,b]){
      if(row.gpu?.classification!==(before.gpuMode==='hardware'?'hardware':'software'))
        throw Error('GPU evidence not verified');
      if(navigation&&(!row.input?.matched||!(row.changedPoseFps>0)))throw Error('Invalid navigation measurement');
    }
    for(const key of navigation?['profile','kind','repeat','info','data','startCamera','startSize','actualDpr']:['target','info','camera','size','dpr','lod']){
      if(a[key]===undefined||!equal(a[key],b[key]))throw Error('Benchmark run mismatch: '+key);
    }
  }
  return true;
}
