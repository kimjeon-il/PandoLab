import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobeAsyncFrameReadback,createGlobeFramePreservation} from '../../../src/rendering/globe-frame-preservation.js';

function clock(){
  let time=0,seq=0;const timers=new Map();
  return {now:()=>time,setTimer(fn,ms){const id=++seq;timers.set(id,{fn,due:time+ms});return id;},
    clearTimer:id=>timers.delete(id),advance(ms){time+=ms;for(const [id,t] of [...timers])if(t.due<=time&&timers.delete(id))t.fn();},
    count:()=>timers.size};
}
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
function glFixture(){
  const original={},calls={read:0,copy:0,wait:[],deletedBuffers:0,deletedFences:0,flush:0},source=Uint8Array.from({length:16},(_,i)=>i+1);
  let bound=original,ready=false,readTarget=null,lost=false;
  const gl={PIXEL_PACK_BUFFER:1,PIXEL_PACK_BUFFER_BINDING:2,STREAM_READ:3,RGBA:4,UNSIGNED_BYTE:5,SYNC_GPU_COMMANDS_COMPLETE:6,
    TIMEOUT_EXPIRED:7,ALREADY_SIGNALED:8,CONDITION_SATISFIED:9,READ_FRAMEBUFFER_BINDING:10,
    drawingBufferWidth:2,drawingBufferHeight:2,isContextLost:()=>lost,
    getParameter:p=>p===10?readTarget:bound,createBuffer:()=>({}),bindBuffer:(_t,v)=>{bound=v;},
    bufferData(_t,bytes){assert.equal(bytes,16);},
    readPixels(...args){assert.equal(args.at(-1),0);assert.notEqual(bound,original);calls.read++;},
    fenceSync:()=>({}),flush(){calls.flush++;},clientWaitSync(_s,flags,timeout){calls.wait.push([flags,timeout]);return ready?8:7;},
    getBufferSubData(_t,offset,data){assert.equal(offset,0);assert.notEqual(bound,original);data.set(source);calls.copy++;},
    deleteSync(){calls.deletedFences++;},deleteBuffer(){calls.deletedBuffers++;}};
  return {gl,calls,source,original,bound:()=>bound,signal:()=>{ready=true;},setReadTarget:v=>{readTarget=v;},lose:()=>{lost=true;}};
}
test('pixel pack readback does not copy CPU pixels before a nonblocking fence and preserves row order',async()=>{
  const time=clock(),f=glFixture(),capture=createGlobeAsyncFrameReadback({readContext:()=>f.gl,...time,
    makeImageData:(data,width,height)=>({data,width,height}),makeBitmap:async image=>image});
  const result=capture({width:2,height:2});
  assert.equal(f.calls.read,1);assert.equal(f.calls.copy,0);assert.equal(f.bound(),f.original);
  time.advance(16);assert.equal(f.calls.copy,0);
  f.signal();time.advance(16);
  const image=await result;
  assert.deepEqual([...image.data],[...f.source.slice(8),...f.source.slice(0,8)]);
  assert.deepEqual(f.calls.wait,[[0,0],[0,0]]);
  assert.equal(f.calls.copy,1);assert.equal(f.calls.deletedBuffers,1);assert.equal(f.calls.deletedFences,1);
  assert.equal(f.bound(),f.original);assert.equal(time.count(),0);
});
test('input cancellation releases in-flight recovery buffers before CPU access',async()=>{
  const time=clock(),f=glFixture(),controller=new AbortController();
  const capture=createGlobeAsyncFrameReadback({readContext:()=>f.gl,...time,makeBitmap:()=>assert.fail('unexpected bitmap')});
  const pending=capture({width:2,height:2},{signal:controller.signal});
  controller.abort();await assert.rejects(pending,{name:'AbortError'});
  f.signal();time.advance(100);
  assert.equal(f.calls.copy,0);assert.equal(f.calls.deletedBuffers,1);assert.equal(f.calls.deletedFences,1);
  assert.equal(f.bound(),f.original);assert.equal(time.count(),0);
});
test('recovery readback rejects offscreen targets and expired GPU waits',async()=>{
  const time=clock(),f=glFixture(),capture=createGlobeAsyncFrameReadback({readContext:()=>f.gl,...time});
  f.setReadTarget({});
  await assert.rejects(capture({width:2,height:2}),/default framebuffer/);
  assert.equal(f.calls.read,0);
  f.setReadTarget(null);
  const pending=capture({width:2,height:2});time.advance(2010);
  await assert.rejects(pending,/timed out/);assert.equal(f.calls.copy,0);
  assert.equal(f.calls.deletedBuffers,1);assert.equal(time.count(),0);
});
function preservationFixture(){
  const time=clock(),ledger=new Map(),counts={requests:0,reads:0,closed:0,releases:0};
  let eligible=true,pending=[];
  const pressure={protectedBytes:900,workingBytes:0,byteBudget:1024};
  const canvas={width:2,height:2,ownerDocument:{createElement:()=>({width:1,height:1,dataset:{},style:{},isConnected:false,
    setAttribute(){},remove(){this.isConnected=false;},getContext:()=>({transferFromImageBitmap(){}})})}};
  const owner=createGlobeFramePreservation({canvas,host:{appendChild(el){el.isConnected=true;}},maxBytes:1024,...time,
    requestCaptureFrame:()=>{counts.requests++;},canCapture:()=>eligible,
    residency:{set:(k,row)=>ledger.set(k,row),remove:k=>ledger.delete(k),reserve:()=>()=>{counts.releases++;},pressure:()=>pressure},
    captureBitmap:(_canvas,{signal})=>{counts.reads++;return new Promise(resolve=>pending.push({signal,resolve}));}});
  return {owner,time,counts,ledger,pressure,eligible:v=>{eligible=v;},pending:()=>pending.at(-1),
    finish:()=>pending.shift().resolve({width:2,height:2,close(){counts.closed++;}})};
}
test('ordinary motion and stable publications never read pixels until one explicitly armed idle frame',async()=>{
  const f=preservationFixture(),{owner,time,counts}=f;
  try{
    for(let i=0;i<100;i++){owner.observe(1,i,{moving:true});time.advance(16);}
    f.pressure.workingBytes=100;
    owner.observe(1,100,{pose:'busy'});time.advance(500);
    assert.equal(counts.requests,0);assert.equal(counts.reads,0);
    f.pressure.workingBytes=0;
    for(let i=0;i<10;i++){owner.observe(1,100+i,{pose:'a'});time.advance(40);}
    assert.equal(counts.requests,0);assert.equal(counts.reads,0);
    time.advance(100);assert.equal(counts.requests,1);assert.equal(counts.reads,0);
    assert.equal(owner.observe(1,110,{pose:'a'}),true);assert.equal(counts.reads,1);
    f.finish();await settle();
    for(let i=0;i<20;i++){owner.observe(1,111+i,{pose:'a'});time.advance(500);}
    assert.equal(counts.requests,1);assert.equal(counts.reads,1);
    owner.show(1);assert.equal(owner.stats().frameId,110);assert.equal(owner.stats().visible,true);
    owner.hide();assert.equal(owner.stats().visible,false);
  }finally{owner.dispose();}
});
test('new input cancels idle intent, armed redraw and in-flight copy after a changed publication',async()=>{
  const f=preservationFixture(),{owner,time,counts}=f;
  try{
    owner.observe(1,1,{pose:'old'});time.advance(500);owner.observe(1,2,{pose:'old'});f.finish();await settle();
    owner.observe(1,3,{pose:'new'});owner.cancelScheduled();time.advance(500);
    assert.equal(counts.requests,1);
    owner.observe(1,4,{pose:'new'});time.advance(500);assert.equal(counts.requests,2);
    owner.cancelScheduled();owner.observe(1,5,{moving:true});assert.equal(counts.reads,1);
    owner.observe(1,6,{pose:'new'});time.advance(500);owner.observe(1,7,{pose:'new'});
    const task=f.pending();owner.cancelScheduled();assert.equal(task.signal.aborted,true);
    f.finish();await settle();assert.equal(owner.stats().frameId,null);assert.equal(counts.releases,2);
    owner.show(1);assert.equal(owner.stats().visible,false);owner.clear();owner.show(2);
    assert.equal(owner.stats().visible,false);assert.equal(f.ledger.size,0);
  }finally{owner.dispose();}
});

test('a layer change retires its old recovery image until the changed scene is captured',async()=>{
  const f=preservationFixture(),{owner,time}=f;
  try{
    owner.observe(1,1,{pose:'camera-1/grid-on'});time.advance(500);
    owner.observe(1,2,{pose:'camera-1/grid-on'});f.finish();await settle();
    owner.observe(1,3,{pose:'camera-1/grid-off'});owner.show(1);
    assert.equal(owner.stats().visible,false);
    time.advance(500);owner.observe(1,4,{pose:'camera-1/grid-off'});f.finish();await settle();
    assert.equal(owner.stats().frameId,4);assert.equal(owner.stats().visible,true);
  }finally{owner.dispose();}
});
