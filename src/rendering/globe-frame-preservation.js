// Only an explicitly requested idle recovery frame is copied. WebGL's
// default drawing buffer is not persistent after presentation, so initiate
// the PBO transfer on that frame and defer CPU access until its fence signals.
export function createGlobeAsyncFrameReadback({
  readContext,now=()=>performance.now(),setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),
  makeImageData=(pixels,width,height)=>new ImageData(pixels,width,height),
  makeBitmap=image=>globalThis.createImageBitmap(image),
}){
  const abortError=()=>Object.assign(new Error('Recovery readback superseded'),{name:'AbortError'});
  return function capture(canvas,{signal}={}){
    const gl=readContext(),width=canvas.width,height=canvas.height,bytes=width*height*4;
    if(signal?.aborted)return Promise.reject(abortError());
    if(!gl||gl.isContextLost()||!bytes||typeof gl.fenceSync!=='function'||typeof gl.getBufferSubData!=='function')
      return Promise.reject(Error('Asynchronous recovery readback unavailable'));
    return new Promise((resolve,reject)=>{
      let buffer=null,fence=null,timer=null,done=false;
      const started=now();
      function cleanup(){
        if(timer!==null){clearTimer(timer);timer=null;}
        signal?.removeEventListener('abort',abort);
        if(fence){gl.deleteSync(fence);fence=null;}
        if(buffer){gl.deleteBuffer(buffer);buffer=null;}
      }
      function fail(error){if(done)return;done=true;cleanup();reject(error);}
      function abort(){fail(abortError());}
      function bindPack(work){
        const previous=gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER,buffer);
        try{return work();}finally{gl.bindBuffer(gl.PIXEL_PACK_BUFFER,previous);}
      }
      function poll(){
        timer=null;
        try{
          if(signal?.aborted){abort();return;}
          if(gl.isContextLost())throw Error('Context lost during recovery readback');
          if(now()-started>2000)throw Error('Recovery readback fence timed out');
          const status=gl.clientWaitSync(fence,0,0);
          if(status===gl.TIMEOUT_EXPIRED){timer=setTimer(poll,16);return;}
          if(status!==gl.ALREADY_SIGNALED&&status!==gl.CONDITION_SATISFIED)throw Error('Recovery readback fence failed');
          // The transfer is complete; no blocking GPU wait is permitted.
          const pixels=new Uint8ClampedArray(bytes);
          bindPack(()=>gl.getBufferSubData(gl.PIXEL_PACK_BUFFER,0,pixels));
          cleanup();
          // GL rows start at the bottom; ImageData starts at the top.
          const stride=width*4,temp=new Uint8ClampedArray(stride);
          for(let y=0;y<Math.floor(height/2);y++){
            const a=y*stride,b=(height-1-y)*stride;
            temp.set(pixels.subarray(a,a+stride));pixels.copyWithin(a,b,b+stride);pixels.set(temp,b);
          }
          Promise.resolve(makeBitmap(makeImageData(pixels,width,height))).then(bitmap=>{
            if(signal?.aborted){bitmap.close?.();fail(abortError());return;}
            if(!done){done=true;resolve(bitmap);}else bitmap.close?.();
          },fail);
        }catch(error){fail(error);}
      }
      try{
        // Never copy an upload target or a resized/stale drawing buffer.
        if(gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)!==null||
          gl.drawingBufferWidth!==width||gl.drawingBufferHeight!==height)
          throw Error('Recovery readback requires the accepted default framebuffer');
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted){abort();return;}
        buffer=gl.createBuffer();if(!buffer)throw Error('Recovery pixel buffer allocation failed');
        bindPack(()=>{
          gl.bufferData(gl.PIXEL_PACK_BUFFER,bytes,gl.STREAM_READ);
          gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,0);
        });
        fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
        if(!fence)throw Error('Recovery readback fence allocation failed');
        gl.flush();
        timer=setTimer(poll,16);
      }catch(error){fail(error);}
    });
  };
}

// The canvas remains the input surface. A recovery image is optional and
// never certifies a different geographic presentation. Ordinary accepted
// frames only update idle intent, not pixels or GPU buffers.
export function createGlobeFramePreservation({canvas,host,residency,maxBytes,captureBitmap,
  now=()=>performance.now(),requestCaptureFrame=()=>{},canCapture=()=>true,idleMs=500,
  setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id)}){
  let snapshot=null,pending=null,wanted=null,epoch=0,closed=false,lastAttempt=-Infinity,lastMoving=false;
  let idle=null,armed=null,attempted=null;
  const counters={captures:0,skipped:0,motionSkips:0,unchangedSkips:0,failed:0,shows:0,idleRequests:0,idleCaptures:0,cancelled:0};
  const key={};
  function detach(){snapshot?.element.remove();}
  function drop(){detach();if(snapshot){snapshot.element.width=snapshot.element.height=1;snapshot=null;}residency.remove(key);}
  function sync(){
    if(!snapshot)return;
    const visible=wanted!==null&&wanted===snapshot.generation;
    residency.set(key,{extraBytes:snapshot.bytes,protected:visible,evictionPriority:0,lastUsed:snapshot.at,evict:drop});
    if(visible&&!snapshot.element.isConnected){host.appendChild(snapshot.element);counters.shows++;}
    else if(!visible)detach();
  }
  function show(generation){if(closed||wanted===generation)return;wanted=generation;sync();}
  function hide(){if(wanted===null)return;wanted=null;sync();}
  function cancelScheduled(){
    if(idle){clearTimer(idle.timer);idle=null;}
    armed=null;attempted=null;
    if(pending&&!pending.controller.signal.aborted){pending.controller.abort();counters.cancelled++;}
  }
  function captureReservation(){
    const bytes=canvas.width*canvas.height*4;
    if(!bytes||bytes>maxBytes)return 0;
    // The prefetch threshold can stay latched long after downloads end.
    // Budget the PBO, pixel array, bitmap and row scratch by actual size.
    // Never trim standby data for an attempt that cannot fit.
    const required=bytes*3+canvas.width*4;
    const {protectedBytes,workingBytes,byteBudget}=residency.pressure();
    return protectedBytes+workingBytes+required<=byteBudget?required:0;
  }
  function capture(generation,frameId,{moving=false,force=false,pose=null}={}){
    if(closed||!captureBitmap)return false;
    const time=now(),settled=lastMoving&&!moving;
    lastMoving=moving;
    if(moving&&!force){counters.motionSkips++;return false;}
    if(pending)return false;
    if(!force&&snapshot?.generation===generation&&pose!==null&&snapshot.pose===pose){counters.unchangedSkips++;return false;}
    if(!force&&!settled&&time-lastAttempt<350)return false;
    lastAttempt=time;
    const width=canvas.width,height=canvas.height,bytes=width*height*4;
    const required=captureReservation();
    const release=required&&residency.reserve(required,{kind:'frame-snapshot',optional:true});
    if(!release){counters.skipped++;return false;}
    const job={epoch,generation,controller:new AbortController()};pending=job;
    let task;
    try{task=captureBitmap(canvas,{signal:job.controller.signal});}catch(cause){pending=null;release();counters.failed++;return false;}
    Promise.resolve(task).then(bitmap=>{
      try{
        if(closed||job.epoch!==epoch||job.controller.signal.aborted||bitmap.width!==width||bitmap.height!==height)return;
        const element=canvas.ownerDocument.createElement('canvas');
        element.width=width;element.height=height;
        element.dataset.globePreservedFrame=String(frameId);
        element.setAttribute('aria-hidden','true');
        element.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:1';
        const target=element.getContext('bitmaprenderer');
        if(target)target.transferFromImageBitmap(bitmap);
        else {const ctx=element.getContext('2d');if(!ctx)throw Error('Frame snapshot context unavailable');ctx.drawImage(bitmap,0,0);}
        drop();snapshot={element,bytes,generation,frameId,pose,at:time};counters.captures++;sync();
      }finally{bitmap.close?.();}
    }).catch(error=>{if(error?.name!=='AbortError'&&!job.controller.signal.aborted)counters.failed++;}).finally(()=>{release();if(pending===job)pending=null;});
    return true;
  }
  function observe(generation,frameId,{moving=false,eligible=true,pose=null}={}){
    if(closed)return false;
    // These pixels have already been submitted. A recovery image for an
    // older camera, size, date, or appearance can no longer represent them.
    if(snapshot&&(snapshot.generation!==generation||snapshot.pose!==pose))drop();
    if(moving||!eligible||pose===null){if(moving)counters.motionSkips++;cancelScheduled();return false;}
    const matches=entry=>entry?.generation===generation&&entry.pose===pose;
    if(armed){
      const ticket=armed;armed=null;
      if(matches(ticket)&&canCapture()){
        attempted=ticket;
        if(capture(generation,frameId,{force:true,pose})){counters.idleCaptures++;return true;}
        return false;
      }
    }
    if(matches(snapshot)||matches(attempted)||matches(idle))return false;
    if(idle||pending)cancelScheduled();
    const ticket={generation,pose,timer:null};
    idle=ticket;
    ticket.timer=setTimer(()=>{
      if(idle!==ticket)return;
      idle=null;
      if(closed||!canCapture()||pending||!captureReservation()){attempted=ticket;return;}
      armed=ticket;counters.idleRequests++;
      requestCaptureFrame();
    },idleMs);
    return false;
  }
  function clear(){epoch++;cancelScheduled();wanted=null;lastAttempt=-Infinity;lastMoving=false;drop();}
  return {capture,observe,cancelScheduled,show,hide,clear,dispose(){closed=true;clear();},stats:()=>({...counters,pending:!!pending,
    scheduled:!!idle,armed:!!armed,frameId:snapshot?.frameId??null,bytes:snapshot?.bytes??0,visible:!!snapshot?.element.isConnected})};
}

// Update shader dimensions during preparation, but do not clear the real
// canvas until the complete replacement is about to be submitted.
// Conservative framebuffer estimate, not driver-reported memory. The same
// estimate is used by viewport planning and the shared residency ledger.
export function estimateGlobeFramebufferBytes(width,height,dpr=1){
  return Math.max(0,Math.floor(width*dpr)*Math.floor(height*dpr)*12);
}
export function createGlobeDeferredSize(apply,beforeApply=()=>{},residency=null){
  let requested=null,applied=null,changes=0,chargedBytes=0;
  const key={},bytes=size=>size?estimateGlobeFramebufferBytes(size.width,size.height,size.dpr):0;
  function syncMemory(){
    const next=Math.max(bytes(requested),bytes(applied));
    if(next===chargedBytes)return;
    chargedBytes=next;
    if(next)residency?.set(key,{protected:true,extraBytes:next});
    else residency?.remove(key);
  }
  function request(width,height,dpr){
    if(width>0&&height>0&&dpr>0){requested={width,height,dpr};syncMemory();}
  }
  function commit(){
    if(!requested)return false;
    const {width,height,dpr}=requested;
    if(applied&&width===applied.width&&height===applied.height&&dpr===applied.dpr)return false;
    beforeApply(applied);apply(width,height,dpr);applied=requested;changes++;syncMemory();return true;
  }
  return {request,commit,restore(){applied=null;syncMemory();},dispose(){requested=applied=null;syncMemory();},
    stats:()=>({requested,applied,changes,estimatedBytes:chargedBytes})};
}

// Resolution follows the device, except for actual framebuffer limits.
export function globeRenderPixelRatio(width,height,nativeDpr=1,maxWidth=Infinity,maxHeight=Infinity){
  const value=Number(nativeDpr),native=Number.isFinite(value)&&value>0?value:1;
  return Math.min(native,maxWidth/Math.max(1,width),maxHeight/Math.max(1,height));
}
