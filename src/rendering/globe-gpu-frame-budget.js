// Per-frame admission for new WebGL objects and their first uploads.
// Existing draw state is never gated by this allowance; residency owns
// actual memory pressure and the renderer owns driver allocations.
const MiB=1024*1024;
const bounded=(value,min,max)=>Math.max(min,Math.min(max,Math.floor(value)));
export function globeGpuFrameLimits(totalRenderBytes=320*MiB) {
  const factor=Math.max(.25,Math.min(1,Number(totalRenderBytes)/(320*MiB)||1));
  const createBytes=bounded(6*MiB*factor,1*MiB,12*MiB);
  const uploadBytes=bounded(8*MiB*factor,2*MiB,16*MiB);
  return Object.freeze({
    createBytes,createOperations:8,maxSingleCreateBytes:Math.min(32*MiB,Math.max(createBytes,Number(totalRenderBytes)*.12)),
    uploadBytes,uploadOperations:6,maxSingleUploadBytes:Math.min(32*MiB,Math.max(uploadBytes,Number(totalRenderBytes)*.12)),
  });
}
// Feedback adjusts only preparation throughput, not memory admission or
// the quality of an existing draw. CPU/driver submission wall time and
// continuous rAF cadence are observable; neither is a GPU execution timer.
const GLOBE_GPU_FRAME_TIMING=Object.freeze({
  targetMs:1000/60,slowMs:20,severeMs:32,fastMs:11,
  minScale:.25,slowFrames:2,fastFrames:8,restoreStep:.125,
  preparationDeadlineMs:12,lookaheadMaxMs:8,
});
const scaleLimit=(value,factor)=>Math.max(value>0?1:0,Math.floor(value*factor));
function scaledFrameLimits(limits,factor){
  return {...limits,createBytes:scaleLimit(limits.createBytes,factor),
    createOperations:scaleLimit(limits.createOperations,factor),
    uploadBytes:scaleLimit(limits.uploadBytes,factor),
    uploadOperations:scaleLimit(limits.uploadOperations,factor)};
}
export function createGlobeGpuFrameBudget({totalRenderBytes=320*MiB,limits=globeGpuFrameLimits(totalRenderBytes),
  now=()=>globalThis.performance.now()}={}) {
  const policy=GLOBE_GPU_FRAME_TIMING;
  let frameId=null,creates=0,createBytes=0,uploads=0,uploadBytes=0;
  let frameLimits=limits,optionalLimits=limits,scale=1,slowFrames=0,fastFrames=0;
  let startupFrame=false,movingFrame=false,startedAt=null,sampledFrame=null,motionPermit=true;
  const timing={samples:0,ignored:0,downshifts:0,upshifts:0,lastDurationMs:0,lastCadenceMs:0,lastCostMs:0,
    timeDeferredCreate:0,timeDeferredUpload:0,optionalDeferredCreate:0,optionalDeferredUpload:0};
  const deferred={create:0,upload:0};
  function resetTiming(){
    scale=1;slowFrames=fastFrames=0;sampledFrame=null;motionPermit=true;
    frameLimits=optionalLimits=limits;startupFrame=movingFrame=false;startedAt=null;
  }
  function noteFrame({frameId:sampleId,durationMs,cadenceMs=0,painted=false,moving=false,suspended=false}={}){
    if(frameId===null||sampleId!==frameId||sampledFrame===sampleId)return false;
    sampledFrame=sampleId;
    // A blocked frame with no actual preparation must not use the elapsed
    // network/worker wait as a GPU cost, nor earn a fast recovery sample.
    const worked=creates>0||uploads>0;
    if(suspended||!Number.isFinite(durationMs)||durationMs<0||(!painted&&!worked)){
      slowFrames=fastFrames=0;motionPermit=false;timing.ignored++;return false;
    }
    const cadence=painted&&moving&&Number.isFinite(cadenceMs)&&cadenceMs>0?cadenceMs:0;
    const cost=Math.max(durationMs,cadence);
    timing.samples++;timing.lastDurationMs=durationMs;timing.lastCadenceMs=cadence;timing.lastCostMs=cost;
    motionPermit=painted&&moving&&durationMs<=policy.lookaheadMaxMs&&(!cadence||cadence<=policy.slowMs);
    const prior=scale;
    if(cost>=policy.severeMs){
      scale=Math.max(policy.minScale,scale*.65);slowFrames=fastFrames=0;
    }else if(cost>policy.slowMs){
      fastFrames=0;
      if(++slowFrames>=policy.slowFrames){
        scale=Math.max(policy.minScale,scale*.8);slowFrames=0;
      }
    }else if(durationMs<=policy.fastMs&&(!cadence||cadence<=policy.targetMs*1.12)){
      slowFrames=0;
      if(++fastFrames>=policy.fastFrames){
        scale=Math.min(1,scale+policy.restoreStep);fastFrames=0;
      }
    }else slowFrames=fastFrames=0;
    if(scale<prior)timing.downshifts++;
    if(scale>prior)timing.upshifts++;
    return scale!==prior;
  }
  let speculative=null,lastMotionFrame=null;
  const speculativeStats={runs:0,creates:0,createBytes:0,uploads:0,uploadBytes:0,declined:0,
    motionRuns:0,motionCreates:0,motionCreateBytes:0,motionUploads:0,motionUploadBytes:0,motionDeclined:0};
  const speculativeLimits={createBytes:Math.min(2*MiB,limits.createBytes),uploadBytes:Math.min(3*MiB,limits.uploadBytes),createOperations:1,uploadOperations:Math.min(2,limits.uploadOperations)};
  const optionalFactor=()=>Math.max(.125,scale*scale);
  const motionCeilings=()=>({
    createBytes:scaleLimit(512*1024,optionalFactor()),
    uploadBytes:scaleLimit(768*1024,optionalFactor()),
    createOperations:1,uploadOperations:scaleLimit(2,optionalFactor()),
  });
  const motionLimits=()=>{
    const cap=motionCeilings();
    return {
      createBytes:Math.max(0,Math.min(cap.createBytes,optionalLimits.createBytes-createBytes)),
      uploadBytes:Math.max(0,Math.min(cap.uploadBytes,optionalLimits.uploadBytes-uploadBytes)),
      createOperations:Math.max(0,Math.min(cap.createOperations,optionalLimits.createOperations-creates)),
      uploadOperations:Math.max(0,Math.min(cap.uploadOperations,optionalLimits.uploadOperations-uploads)),
    };
  };
  function canRunMotionSpeculative(expected){
    if(frameId===null||expected!==frameId||lastMotionFrame===frameId||speculative||deferred.create||deferred.upload||!motionPermit||scale<.65)return false;
    return Object.values(motionLimits()).every(value=>value>0);
  }
  function runSpeculative(work,{moving=false,frameId:expected}={}){
    if(speculative)throw Error('Nested speculative GPU work');
    if(moving&&!canRunMotionSpeculative(expected)){speculativeStats.motionDeclined++;return 'idle-only';}
    if(moving){lastMotionFrame=frameId;speculativeStats.motionRuns++;}
    speculative={creates:0,createBytes:0,uploads:0,uploadBytes:0,moving,limits:moving?motionLimits():speculativeLimits};speculativeStats.runs++;
    try{return work();}finally{speculative=null;}
  }
  function admitSpeculative(kind,bytes,count){
    const operations=kind==='create'?'creates':'uploads',size=kind+'Bytes';
    if(speculative[operations]+count>speculative.limits[kind+'Operations']||speculative[size]+bytes>speculative.limits[size]){
      speculativeStats.declined++;if(speculative.moving)speculativeStats.motionDeclined++;return false;
    }
    speculative[operations]+=count;speculative[size]+=bytes;speculativeStats[operations]+=count;speculativeStats[size]+=bytes;
    if(speculative.moving){
      speculativeStats[kind==='create'?'motionCreates':'motionUploads']+=count;
      speculativeStats[kind==='create'?'motionCreateBytes':'motionUploadBytes']+=bytes;
    }
    return true;
  }
  function beginFrame(next,{startup=false,moving=false,startedAt:frameStarted=null}={}) {
    if (Object.is(frameId,next))return false;
    frameId=next;lastMotionFrame=null;creates=createBytes=uploads=uploadBytes=0;
    startupFrame=startup&&!moving&&totalRenderBytes>=200*MiB;
    movingFrame=moving;startedAt=Number.isFinite(frameStarted)?frameStarted:null;
    // Freeze quotas for this frame; feedback is applied on the next one.
    // The skeleton has no published scene competing for these uploads.
    // Keep the normal time deadline and memory admission even on a fast GPU.
    frameLimits=scaledFrameLimits(limits,startupFrame?6*scale:scale);
    optionalLimits=scaledFrameLimits(limits,optionalFactor());
    deferred.create=deferred.upload=0;
    return true;
  }
  // A mandatory indivisible operation always has a first-operation
  // escape hatch, even on a slow frame. No time estimate is a memory error.
  // Optional creates/uploads yield before required geometry. Settled
  // frames still admit bounded indivisible optional resources so labels
  // cannot be permanently starved by reduced quotas.
  function admit(kind,bytes,operations,required,visiblePage=false){
    const size=Math.max(0,Number(bytes)||0),count=Math.max(1,Math.floor(operations)||1);
    if(speculative)return admitSpeculative(kind,size,count);
    const creation=kind==='create',used=creation?creates:uploads,usedBytes=creation?createBytes:uploadBytes;
    const quota=required?frameLimits:optionalLimits;
    const first=!used&&usedBytes===0&&count===1;
    const maximum=limits[creation?'maxSingleCreateBytes':'maxSingleUploadBytes'];
    const fits=usedBytes+size<=quota[kind+'Bytes']&&used+count<=quota[kind+'Operations'];
    // A visible atlas page has a fixed size. Allow one on a fresh frame
    // even at reduced throughput, still respecting the deadline and cap.
    const oversize=first&&(required||(!movingFrame||scale===1||visiblePage)&&size<=maximum);
    const late=(movingFrame||startupFrame)&&startedAt!==null&&now()-startedAt>=policy.preparationDeadlineMs;
    if(late&&!(first&&required)){
      deferred[kind]+=count;timing[creation?'timeDeferredCreate':'timeDeferredUpload']+=count;return false;
    }
    if(!fits&&!oversize){
      deferred[kind]+=count;
      if(!required)timing[creation?'optionalDeferredCreate':'optionalDeferredUpload']+=count;
      return false;
    }
    if(creation){creates+=count;createBytes+=size;}
    else{uploads+=count;uploadBytes+=size;}
    return true;
  }
  const admitCreate=(bytes=0,operations=1,{required=false}={})=>admit('create',bytes,operations,required);
  const admitUpload=(bytes=0,operations=1,{required=false,visiblePage=false}={})=>admit('upload',bytes,operations,required,visiblePage);
  function stats() {
    return {frameId,limits:{...frameLimits},baseLimits:{...limits},optionalLimits:{...optionalLimits},creates,createBytes,uploads,uploadBytes,
      timing:{...timing,targetMs:policy.targetMs,nextScale:scale,slowFrames,fastFrames,motionPermit},
      deferred:{...deferred},remaining:{createBytes:Math.max(0,frameLimits.createBytes-createBytes),
        uploadBytes:Math.max(0,frameLimits.uploadBytes-uploadBytes),
        createOperations:Math.max(0,frameLimits.createOperations-creates),uploadOperations:Math.max(0,frameLimits.uploadOperations-uploads)}};
  }
  return Object.freeze({beginFrame,noteFrame,resetTiming,admitCreate,admitUpload,runSpeculative,canRunMotionSpeculative,motionLimits,
    speculativeStats:()=>({...speculativeStats,limits:{...speculativeLimits},motionLimits:motionCeilings()}),
    stats,hasDeferred:()=>deferred.create>0||deferred.upload>0});
}
