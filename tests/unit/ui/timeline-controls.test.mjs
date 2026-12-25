import test from 'node:test';
import assert from 'node:assert/strict';
import {installTimelineControls} from '../../../src/ui/timeline-controls.js';
import {createProjectMonthClock} from '../../../src/document/project-month-clock.js';

test('failed manual date keeps follow mode and the presented month is reused', async () => {
 const changes=[], follow=[];
 const clock=createProjectMonthClock({now:()=>new Date(2026,11,10),
  applyMonth:async month=>{changes.push(month);if(month==='1922-12')throw Error('unavailable');return true;},
  onFollowChange:value=>follow.push(value)});
 try {
  await clock.initialize();
  await assert.rejects(clock.selectMonth('1922-12'),/unavailable/);
  assert.equal(clock.isAutomatic(),true);
  assert.equal(await clock.selectMonth('2026-12'),true);
  assert.equal(clock.isAutomatic(),true);
  assert.deepEqual(changes,['2026-12','1922-12']);
  assert.deepEqual(follow,[]);
 } finally {clock.dispose();}
});

test('the displayed month is prepared again after a failed frame and rollback', async () => {
 const changes=[];
 let core=null, rendered=null;
 const clock=createProjectMonthClock({now:()=>new Date(2026,11,10),
  canReuseMonth:month=>core===month&&rendered===month,
  applyMonth:async month=>{
   changes.push(month);core=month;
   if(month==='1922-12')throw Error('frame and rollback failed');
   rendered=month;return true;
  }});
 try {
  await clock.initialize();
  await assert.rejects(clock.selectMonth('1922-12'),/frame and rollback failed/);
  assert.equal(await clock.selectMonth('2026-12'),true);
  assert.equal(core,'2026-12');assert.equal(rendered,'2026-12');
  assert.equal(clock.isAutomatic(),true);
  rendered=null;
  assert.equal(await clock.refresh(),true);
  assert.equal(rendered,'2026-12');
  assert.deepEqual(changes,['2026-12','1922-12','2026-12','2026-12']);
  assert.equal(await clock.refresh(),false);
 } finally {clock.dispose();}
});

const stepIds=['timelinePreviousDecade','timelinePreviousYear','timelineNextYear','timelineNextDecade'];
function node(){
 const listeners=new Map(),attrs=new Map();
 return {value:'',hidden:false,disabled:false,textContent:'',dataset:{},classList:{add(){},remove(){}},
  addEventListener(name,fn){if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(fn);},
  removeEventListener(name,fn){listeners.get(name)?.delete(fn);},
  setAttribute:(name,value)=>attrs.set(name,String(value)),getAttribute:name=>attrs.get(name),
  removeAttribute:name=>attrs.delete(name),querySelector:()=>null,
  focus(){},select(){},contains(){return true;},
  fire(name,event={}){for(const fn of [...(listeners.get(name)||[])])fn({preventDefault(){},stopPropagation(){},...event});}};
}

test('Viewer retry restores the last displayed date after the preferred rollback failed',async()=>{
 const {createViewerTimelineComposition}=await import('../../../src/app/viewer-timeline-composition.js');
 const {deviceCurrentMonth}=await import('../../../src/document/calendar-month.js');
 const currentMonth=deviceCurrentMonth(new Date());
 const nodes=new Map();
 const document={...node(),body:node(),getElementById:id=>{
  if(!nodes.has(id))nodes.set(id,node());
  return nodes.get(id);
 }};
 const window={...node(),setTimeout:()=>0,clearTimeout(){},
  CustomEvent:class {constructor(type){this.type=type;}},dispatchEvent(event){this.fire(event.type);}};
 const status={...node(),ownerDocument:document};
 let accepted=null,core=null,painted=null,activeTicket=null,blockRestore=true,retries=0;
 const cursorWrites=[];
 const renderer={
  getRuntimeState:()=>({projectRenderBlocked:false,temporalPresentationFailed:activeTicket?.failed===true}),
  hasPresentedMonth:month=>painted===month&&!activeTicket,
  measureWork:(_name,work)=>work(),
  beginTemporalViewTransition(_isCurrent,onPresented){
   activeTicket={onPresented};return activeTicket;
  },
  finishTemporalViewTransition(ticket){if(activeTicket===ticket)activeTicket=null;},
  holdFailedTemporalViewTransition(ticket){if(activeTicket!==ticket)return false;ticket.failed=true;return true;},
  preserveTemporalFrame(){},retryMapPreparation(){retries++;},
  admitTemporalViewTransition:ticket=>activeTicket===ticket,
  async waitForTemporalPresentation(ticket){
   if(core==='1922-12')throw Error('could not draw');
   painted=core;activeTicket=null;ticket.onPresented?.();return true;
  }
 };
 const features=[];
 const timeline=createViewerTimelineComposition({document,window,status,
  map:{renderer,features:()=>features,update:async()=>({membershipMayHaveChanged:false}),
   prepareTimelineView:async()=>null,preparePhysicalContext:async()=>{if(blockRestore)throw Error('previous geometry unavailable');}},
  activeSession:{documentClient:{state:()=>({timelineCursor:core}),setTimelineCursor:async month=>{cursorWrites.push(month);core=month;}}},
  projectDomain:{isOpening:()=>false,activeProject:()=>({source:'builtin'}),activeProjectScope:()=>1,
   timelineNavigation:()=>({}),requireTimelineMonth(){},getGeneration:()=>1},
  preferencePresentation:{current:{timeline:{defaultWorldFollowCurrentMonth:true}}},postPresentation:{schedule(){}},
  getPresentedMonth:()=>accepted,setPresentedMonth:state=>{accepted=state;},
  openBuiltinProject:async month=>{core=painted=month;status.dataset.ready='true';return true;},
 });
 try {
  assert.equal(await timeline.clock.initialize(),true);
  await assert.rejects(timeline.clock.selectMonth('1922-12'), error =>
   error.message==='could not draw'&&error.restoreError?.message==='previous geometry unavailable');
  assert.equal(core,'1922-12');assert.equal(painted,currentMonth);assert.equal(accepted.month,currentMonth);
  assert.equal(status.dataset.ready,'false');assert.ok(activeTicket);
  const retry=document.getElementById('notificationActionBtn');
  assert.equal(retry.textContent,'다시 시도');assert.equal(retry.hidden,false);
  blockRestore=false;
  retry.fire('click');
  for(let i=0;i<40;i++)await Promise.resolve();
  assert.deepEqual(cursorWrites,['1922-12',currentMonth]);
  assert.equal(retries,2);
  assert.equal(painted,currentMonth);assert.equal(status.dataset.ready,'true');
  assert.equal(retry.hidden,true);assert.equal(timeline.clock.isAutomatic(),true);
 } finally {timeline.disposeControls();timeline.clock.dispose();}
});
function fixture(){
 const ids=['timelineControls','timelinePopover','timelineDateForm','timelineYearInput','timelineMonthInput',
  'timelineGoBtn','timelineDateButton','timelineDateButtonText','timelineDateError','timelineViewUnit','timelineMonthFields',...stepIds];
 const nodes=new Map(ids.map(id=>[id,node()])),get=id=>nodes.get(id);
 const diagnostics=[],window={...node(),console:{error:(...args)=>diagnostics.push(args)}},document={...node(),getElementById:get};
 let month='2025-12';const requests=[],notifications=[];
 const clock=createProjectMonthClock({now:()=>new Date(2026,10,25),coalesceRequests:false,
  onPendingChange:()=>window.fire('pandolab:timeline-pending'),
  applyMonth:(value,{commit})=>new Promise((resolve,reject)=>requests.push({value,complete:()=>{
   month=value;commit();resolve(true);
  },reject,cancel:()=>resolve(false)}))});
 const dispose=installTimelineControls({document,window,getMonth:()=>month,isPending:clock.isPending,
  setMonth:clock.selectMonth,notify:(...args)=>notifications.push(args),getRange:()=>({start:'1900-12',end:'2026-11'}),now:()=>new Date(2026,10,25)});
 const locked=()=>[...stepIds,'timelineDateButton','timelineGoBtn','timelineYearInput','timelineMonthInput','timelineViewUnit'].every(id=>get(id).disabled);
 const flush=async()=>{for(let i=0;i<24;i++)await Promise.resolve();};
 return {get,window,clock,requests,notifications,diagnostics,locked,flush,dispose(){dispose();clock.dispose();}};
}

test('timeline buttons reject repeated and synthetic input until the date promise settles',async()=>{
 const f=fixture(),{get,requests}=f;
 try{
  get('timelinePreviousYear').fire('click');
  assert.equal(requests.length,1);assert.equal(requests[0].value,'2024-12');
  assert.equal(f.locked(),true);assert.equal(get('timelineControls').getAttribute('aria-busy'),'true');
  get('timelinePreviousDecade').fire('click');get('timelineDateButton').fire('click');
  get('timelineDateForm').fire('submit');assert.equal(requests.length,1);
  // An unrelated sync or an input event may not release the lock.
  f.window.fire('pandolab:project-changed');assert.equal(f.locked(),true);
  requests[0].complete();await f.flush();
  assert.equal(get('timelineDateButton').disabled,false);
  assert.equal(get('timelineControls').getAttribute('aria-busy'),'false');
  get('timelineDateButton').fire('click');get('timelineYearInput').value='1922';
  get('timelineDateForm').fire('submit');assert.equal(requests.length,2);assert.equal(f.locked(),true);
  get('timelineDateForm').fire('submit');get('timelineNextYear').fire('click');
  assert.equal(requests.length,2);
  requests[1].reject(Error('date preparation failed'));await f.flush();
  assert.equal(get('timelineGoBtn').disabled,false);
  assert.equal(get('timelineYearInput').value,'1922');assert.equal(get('timelineDateError').textContent,'지도를 불러오지 못했습니다.');
  assert.deepEqual(f.notifications.at(-1),['지도를 불러오지 못했습니다.','error',4400,{key:'timeline'}]);
  assert.equal(f.diagnostics.at(-1)[1].message,'date preparation failed');
  get('timelineDateForm').fire('submit');assert.equal(requests.length,3);
  requests[2].cancel();await f.flush();assert.equal(get('timelineGoBtn').disabled,false);
  get('timelineDateForm').fire('submit');requests[3].complete();await f.flush();
  assert.equal(get('timelinePopover').hidden,true);assert.equal(get('timelineDateButtonText').textContent,'1922년 말');
 }finally{f.dispose();}
});

test('external date requests also lock controls but can still supersede each other',async()=>{
 const f=fixture(),{get,clock,requests}=f;
 try{
  const first=clock.selectMonth('1912-12');assert.equal(f.locked(),true);
  get('timelineNextDecade').fire('click');assert.equal(requests.length,1);
  const second=clock.selectMonth('1900-12');assert.equal(requests.length,2);
  requests[0].cancel();assert.equal(await first,false);assert.equal(f.locked(),true);
  requests[1].complete();assert.equal(await second,true);await f.flush();
  assert.equal(get('timelineDateButton').disabled,false);
  assert.equal(get('timelinePreviousYear').disabled,true,'Project range remains enforced after unlocking');
  assert.equal(get('timelineNextYear').disabled,false);
 }finally{f.dispose();}
});
