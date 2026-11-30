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
export function createGlobeGpuFrameBudget({totalRenderBytes=320*MiB,limits=globeGpuFrameLimits(totalRenderBytes)}={}) {
  let frameId=null,creates=0,createBytes=0,uploads=0,uploadBytes=0;
  const deferred={create:0,upload:0};
  let speculative=null,lastMotionFrame=null;
  const speculativeStats={runs:0,creates:0,createBytes:0,uploads:0,uploadBytes:0,declined:0,
    motionRuns:0,motionCreates:0,motionCreateBytes:0,motionUploads:0,motionUploadBytes:0,motionDeclined:0};
  const speculativeLimits={createBytes:Math.min(2*MiB,limits.createBytes),uploadBytes:Math.min(3*MiB,limits.uploadBytes),createOperations:1,uploadOperations:Math.min(2,limits.uploadOperations)};
  const motionLimits=()=>({
    createBytes:Math.max(0,Math.min(512*1024,limits.createBytes-createBytes)),
    uploadBytes:Math.max(0,Math.min(768*1024,limits.uploadBytes-uploadBytes)),
    createOperations:Math.max(0,Math.min(1,limits.createOperations-creates)),
    uploadOperations:Math.max(0,Math.min(2,limits.uploadOperations-uploads)),
  });
  function canRunMotionSpeculative(expected){
    if(frameId===null||expected!==frameId||lastMotionFrame===frameId||speculative||deferred.create||deferred.upload)return false;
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
  function beginFrame(next) {
    if (Object.is(frameId,next))return false;
    frameId=next;lastMotionFrame=null;creates=createBytes=uploads=uploadBytes=0;
    deferred.create=deferred.upload=0;
    return true;
  }
  // A required, indivisible operation may run alone even if its estimate
  // exceeds the per-frame target. Total residency is checked independently.
  function admitCreate(bytes=0,operations=1,{required=false}={}) {
    const size=Math.max(0,Number(bytes)||0),count=Math.max(1,Math.floor(operations)||1);
    if(speculative)return admitSpeculative('create',size,count);
    const fits=createBytes+size<=limits.createBytes&&creates+count<=limits.createOperations;
    const oversize=!creates&&createBytes===0&&count===1&&(required||size<=limits.maxSingleCreateBytes);
    if (!fits&&!oversize) {deferred.create+=count;return false;}
    creates+=count;createBytes+=size;return true;
  }
  function admitUpload(bytes=0,operations=1,{required=false}={}) {
    const size=Math.max(0,Number(bytes)||0),count=Math.max(1,Math.floor(operations)||1);
    if(speculative)return admitSpeculative('upload',size,count);
    const fits=uploadBytes+size<=limits.uploadBytes&&uploads+count<=limits.uploadOperations;
    const oversize=!uploads&&uploadBytes===0&&count===1&&(required||size<=limits.maxSingleUploadBytes);
    if (!fits&&!oversize) {deferred.upload+=count;return false;}
    uploads+=count;uploadBytes+=size;return true;
  }
  function stats() {
    return {frameId,limits:{...limits},creates,createBytes,uploads,uploadBytes,
      deferred:{...deferred},remaining:{createBytes:Math.max(0,limits.createBytes-createBytes),
        uploadBytes:Math.max(0,limits.uploadBytes-uploadBytes),
        createOperations:Math.max(0,limits.createOperations-creates),uploadOperations:Math.max(0,limits.uploadOperations-uploads)}};
  }
  return Object.freeze({beginFrame,admitCreate,admitUpload,runSpeculative,canRunMotionSpeculative,motionLimits,
    speculativeStats:()=>({...speculativeStats,limits:{...speculativeLimits},motionLimits:{createBytes:512*1024,uploadBytes:768*1024,createOperations:1,uploadOperations:2}}),
    stats,hasDeferred:()=>deferred.create>0||deferred.upload>0});
}
