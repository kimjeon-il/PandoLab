// The canvas is the input surface throughout recovery. A bounded, optional
// copy of a previously accepted frame is not a new geographic presentation.
export function createGlobeFramePreservation({canvas,host,residency,maxBytes,captureBitmap=globalThis.createImageBitmap?.bind(globalThis),now=()=>performance.now()}){
  let snapshot=null,pending=null,wanted=null,epoch=0,closed=false,lastAttempt=-Infinity,lastMoving=false;
  const counters={captures:0,skipped:0,motionSkips:0,unchangedSkips:0,failed:0,shows:0};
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
  function capture(generation,frameId,{moving=false,force=false,pose=null}={}){
    if(closed||!captureBitmap)return false;
    const time=now(),settled=lastMoving&&!moving;
    lastMoving=moving;
    // Canvas readback can synchronously wait for GPU completion. Preserve
    // the most recent settled frame throughout a gesture instead.
    if(moving&&!force){counters.motionSkips++;return false;}
    if(pending)return false;
    if(!force&&snapshot?.generation===generation&&pose!==null&&snapshot.pose===pose){counters.unchangedSkips++;return false;}
    if(!force&&!settled&&time-lastAttempt<350)return false;
    lastAttempt=time;
    const width=canvas.width,height=canvas.height,bytes=width*height*4;
    if(!bytes||bytes>maxBytes||residency.isUnderPressure()){counters.skipped++;return false;}
    // Bound overlapping old snapshot, incoming bitmap and canvas backing.
    const release=residency.reserve(bytes*2,{kind:'frame-snapshot',optional:true,trimFirst:false});
    if(!release){counters.skipped++;return false;}
    const job={epoch,generation};pending=job;
    let task;
    try{task=captureBitmap(canvas);}catch(cause){pending=null;release();counters.failed++;return false;}
    Promise.resolve(task).then(bitmap=>{
      try{
        if(closed||job.epoch!==epoch||bitmap.width!==width||bitmap.height!==height)return;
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
    }).catch(()=>{counters.failed++;}).finally(()=>{release();if(pending===job)pending=null;});
    return true;
  }
  function clear(){epoch++;wanted=null;lastAttempt=-Infinity;lastMoving=false;drop();}
  return {capture,show,hide,clear,dispose(){closed=true;clear();},stats:()=>({...counters,pending:!!pending,
    frameId:snapshot?.frameId??null,bytes:snapshot?.bytes??0,visible:!!snapshot?.element.isConnected})};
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
