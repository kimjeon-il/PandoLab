import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {encodePlaceTile} from '../../../src/data/place-codec.js';
import {createPlaceWorkerStore} from '../../../src/data/place-worker-store.js';
import {createPlaceTileWindow,placeTileSpecsForWindow} from '../../../src/data/place-tile-window.js';
import {mapPlaceLabelRowsAtMonth,resolvePlaceLabelRows} from '../../../src/data/place-name-policy.js';
import {normalizePlace,PLACE_LIMITS} from '../../../src/document/place-contract.js';
import {applyCapitalReview} from '../../../tools/build/build-place-runtime.mjs';
import {capitalPresentation} from '../../../src/ui/capital-presentation.js';

test('city names mark modern fallback only before the current year',()=>{
 const place={name:'런던',nameNative:'London',nameTimeline:[]};
 const languages={ko:true,native:true},referenceDate='2026-11-21';
 const resolve=(record,date)=>resolvePlaceLabelRows(record,languages,date,referenceDate);
 for(const date of ['2026-01-31','2026-10-31','2026-11-30']){
  assert.deepEqual(resolve(place,date).map(row=>[row.text,row.modernName]),[
   ['런던',false],['London',false],
  ]);
 }
 assert.deepEqual(resolve(place,'2025-12-31').map(row=>[row.text,row.modernName]),[
  ['(현)런던',true],['(현)London',true],
 ]);
 assert.equal(resolvePlaceLabelRows(place,languages,'2025-12-31','2025-01-01')[0].modernName,false);
 assert.throws(()=>resolvePlaceLabelRows(place,languages,'2025-12-31','2025-02-29'));
 assert.equal(resolve(place,'2025-12-31')[0].modernName,true);
 const historical={...place,nameTimeline:[{fromYear:100,ko:'론디니움',native:'Londinium'},{fromYear:600,ko:'런던',native:'London'}]};
 assert.deepEqual(resolve(historical,'0200-12-31').map(row=>[row.text,row.modernName]),[
  ['론디니움',false],['Londinium',false],
 ]);
});

test('a bounded historical name applies only between its reviewed months',()=>{
 const source={source:'fixture',sourceId:'city',name:'새 이름',nameNative:'Current',coordinates:[1,1],
  nameTimeline:[{fromYear:1900,ko:'이전 이름',native:'Earlier'},
   {fromMonth:'1940-06',untilMonthExclusive:'1942-10',ko:'당시 이름',native:'Historical'}]};
 const place=normalizePlace(source);
 const names=date=>resolvePlaceLabelRows(place,{ko:true,native:true},date,'2026-12-10').map(row=>row.text);
 assert.deepEqual(names('1940-05-31'),['이전 이름','Earlier']);
 assert.deepEqual(names('1940-06-30'),['당시 이름','Historical']);
 assert.deepEqual(names('1942-09-30'),['당시 이름','Historical']);
 assert.deepEqual(names('1942-10-31'),['(현)새 이름','(현)Current']);
 assert.equal(mapPlaceLabelRowsAtMonth(place,'1942-09')[0].text,'당시 이름');
 assert.equal(mapPlaceLabelRowsAtMonth(place,'1942-10')[0].text,'(현)새 이름');
 assert.throws(()=>normalizePlace({...source,nameTimeline:[{fromMonth:'1940-06',untilMonthExclusive:'1940-06',ko:'오류'}]}),/period/i);
});

test('historical display grade controls viewport visibility for its reviewed period',async()=>{
 const record={source:'geonames',sourceId:'9',name:'City',kind:'city',coordinates:[1,1],priority:60,minZoom:2};
 const bytes=new Uint8Array(encodePlaceTile([record]));
 const row={shard:'cities',offset:0,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',search:{},
  stages:[{id:0,minZoom:0,columns:1,rows:1}],tiles:{'0/0-0':row},
  shards:{cities:{url:'cities.bin',bytes:bytes.length}},
  displayRanking:{schema:'pando-place-population-spatial-display-v1',approvedCount:1,neighbourhoodCandidateCount:0,sourceSha256:'a'.repeat(64),
   entries:{9:{population:202000,tier:3,priority:60,minZoom:2,score:5.3,periods:[
    {fromMonth:'1955-10',untilMonthExclusive:'1957-02',tier:5,population:47500,minZoom:5,priority:56}
   ]}}}}, fetchBytes:async()=>bytes});
 const query=(month,threshold)=>store.queryViewport({projection:'globe',threshold,bounds:[-5,-5,5,5],presentation:{month}});
 assert.equal((await query('1955-10',4.9)).records.length,0);
 assert.equal((await query('1955-10',5)).records[0].population,47500);
 assert.equal((await query('2026-12',4.9)).records[0].population,202000);
 const {createPlaceRuntime}=await import('../../../src/data/place-runtime.js');
 let calls=0;
 const runtime=createPlaceRuntime({
  urbanLifetimes:{schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,sourceReviewRevision:'a'.repeat(40),entries:[]},
  rpc:{request:async(_operation,{view})=>{calls++;return {result:await store.queryViewport(view)};},stop(){}},
  admitReferences:async()=>{},onError:error=>{throw error;},
 });
 try{
  const move=(threshold,month='1955-10')=>runtime.prepare({projection:'globe',threshold,bounds:[-5,-5,5,5],presentation:{month}});
  await move(4.8);await move(4.99);
  assert.equal(calls,1);
  assert.equal(runtime.snapshot().records.length,0);
  await move(5);await move(5.1);
  assert.equal(calls,2);
  const city=runtime.snapshot().records[0];
  assert.equal(runtime.resolve(city.id).population,47500);
  await move(5.1,'2026-12');
  assert.equal(calls,3);
  assert.equal(runtime.resolve(city.id).population,202000);
 }finally{runtime.dispose();}
 assert.equal(store.stats().networkCount,1);
});

test('inactive cities do not enter the Worker search or viewport candidate budget',async()=>{
 const records=[{source:'geonames',sourceId:'1',name:'City modern',kind:'city',coordinates:[1,1],priority:90,minZoom:2},
  {source:'geonames',sourceId:'2',name:'City historic',kind:'city',coordinates:[2,2],priority:60,minZoom:2}];
 const bytes=new Uint8Array(encodePlaceTile(records));
 const row={shard:'cities',offset:0,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 const lifetimeIndex=new Map([['geonames:1',{status:'verified',intervals:[{fromMonth:'2025-06'}]}]]);
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',search:{ci:[{...row,first:'ci',last:'ci\uffff'}]},
  stages:[{id:0,minZoom:0,columns:1,rows:1}],tiles:{'0/0-0':row},shards:{cities:{url:'cities.bin',bytes:bytes.length}}},
  fetchBytes:async()=>bytes,lifetimeIndex});
 const presentation={month:'1955-10',languages:{ko:true}};
 const view=await store.queryViewport({projection:'globe',threshold:5,bounds:[-5,-5,5,5],presentation});
 assert.deepEqual(view.records.map(r=>r.sourceId),['2']);
 const search=await store.search('City',undefined,presentation);
 assert.deepEqual(search.records.map(r=>r.sourceId),['2']);
});

test('territorial history can precede its capital review without claiming that it had no capital',()=>{
 const manifest={version:1,revision:'fixture',stages:[],tiles:{},shards:{},search:{}};
 const id='FIX';
 assert.throws(()=>createPlaceWorkerStore({manifest}).capitals(id),/capital index/i);
 const store=createPlaceWorkerStore({manifest:{...manifest,capitalIndex:{
  other:{status:'none',periods:[]},pending:{status:'unknown',periods:[]}
 }}});
 const show=key=>capitalPresentation(store.capitals(key),'1859-01');
 assert.deepEqual(show(id),{current:[],history:[],empty:'수도 자료 미수록'});
 assert.equal(show('other').empty,'공식 수도 없음');
 assert.equal(show('pending').empty,'이 시기의 공식 수도 미확인');
});

test('city tiles carry capital periods through viewport reads without changing rank or zoom',async()=>{
 const capitalPeriods=[{countryId:'source:fixture',role:'joint',functions:['legislative'],fromDate:'1922-02-28',untilDateExclusive:'1922-04-01',source:'Fixture record'},
   {countryId:'source:fixture',role:'secondary',functions:[],fromMonth:'1922-04',untilYear:1924,source:'Second designation'}];
 const cities=[
  {source:'fixture',sourceId:'ordinary',name:'Ordinary',kind:'city',coordinates:[0,0],priority:70,minZoom:1.25},
  {source:'fixture',sourceId:'capital',name:'Capital',kind:'city',coordinates:[1,1],priority:70,minZoom:1.25,capitalPeriods},
 ];
 const bytes=new Uint8Array(encodePlaceTile(cities));
 const row={shard:'cities',offset:0,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',search:{},
  stages:[{id:0,minZoom:0,columns:1,rows:1}],tiles:{'0/0-0':row},
  shards:{cities:{url:'cities.bin',bytes:bytes.length}}},fetchBytes:async()=>bytes});
 const {records}=await store.queryViewport({projection:'globe',threshold:4,bounds:[-5,-5,5,5]});
 assert.deepEqual(records.map(({sourceId,capitalPeriods,priority,minZoom})=>({sourceId,capitalPeriods,priority,minZoom})),[
  {sourceId:'capital',capitalPeriods,priority:70,minZoom:1.25},
  {sourceId:'ordinary',capitalPeriods:[],priority:70,minZoom:1.25},
 ]);
 for(const threshold of [3.499999,3.5,3.500001]){
  const {records:visible}=await store.queryViewport({projection:'globe',threshold,bounds:[-5,-5,5,5]});
  assert.equal(visible.length,threshold<3.5?0:2);
 }
 assert.throws(()=>encodePlaceTile([{...cities[1],capitalPeriods:[{...capitalPeriods[0],fromDate:'1922-02-29'}]}]),/capital/i);
 assert.throws(()=>encodePlaceTile([{...cities[1],capitalPeriods:[{...capitalPeriods[0],role:'unofficial'}]}]),/capital/i);
});

test('a capital survives the viewport cap only during its designated months',async()=>{
 const count=PLACE_LIMITS.candidates+1,columns=Math.ceil(count/PLACE_LIMITS.tileRecords);
 const tiles={},parts=[];
 let offset=0;
 for(let i=0;i<columns;i++){
  const first=i*PLACE_LIMITS.tileRecords;
  const bytes=new Uint8Array(encodePlaceTile(Array.from({length:Math.min(count-first,PLACE_LIMITS.tileRecords)},(_,j)=>{
   const id=first+j,seat=id===count-1;
   return {source:'fixture',sourceId:String(id),name:'City '+id,kind:'city',
    coordinates:[(i+.5)*360/columns-180,0],minZoom:1,priority:seat?20:70,
    capitalPeriods:seat?[{role:'temporary',fromMonth:'1951-01',untilMonthExclusive:'1951-02',countryId:'fixture',source:'Fixture'}]:[]};
  })));
  tiles['0/'+i+'-0']={shard:'cities',offset,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  parts.push(bytes);offset+=bytes.length;
 }
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',search:{},
  stages:[{id:0,minZoom:0,columns,rows:1}],tiles,shards:{cities:{url:'cities.bin',bytes:offset}}},
  fetchBytes:async()=>Buffer.concat(parts)});
 for(const [month,capitalOwnerIds,expected] of [['1951-01',['fixture'],true],['1951-01',[],false],['1951-02',['fixture'],false]]){
  const view=await store.queryViewport({projection:'globe',threshold:4,bounds:[-180,-80,180,80],presentation:{month,capitalOwnerIds}});
  assert.equal(view.truncated,true);
  assert.equal(view.records.length,PLACE_LIMITS.candidates);
  assert.equal(view.records.some(r=>r.sourceId===String(count-1)),expected);
 }
});

test('native camera bounds admit the centered city and reuse only overlapping place tiles',async()=>{
 const bytes=new Uint8Array(encodePlaceTile([
  {source:'fixture',sourceId:'center',name:'Centered city',kind:'capital',coordinates:[3.4,6.45],minZoom:1},
  {source:'fixture',sourceId:'outside',name:'Outside city',kind:'capital',coordinates:[9,9],minZoom:1},
 ]));
 const stage={id:0,minZoom:1,columns:36,rows:18};let requests=0;
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',stages:[stage],search:{},
  shards:{local:{url:'local.bin',bytes:bytes.length}},
  tiles:{'0/18-8':{shard:'local',offset:0,length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}},
  fetchBytes:async()=>{requests++;return bytes;}});
 const view={projection:'globe',threshold:4,width:1280,height:752,bounds:[2,2,7,8]};
 for(let i=0;i<2;i++)assert.deepEqual((await store.queryViewport(view)).records.map(record=>record.sourceId),['center']);
 assert.equal(requests,1);
 const wrapped=placeTileSpecsForWindow(createPlaceTileWindow({manifest:{stages:[stage]},projection:'globe',threshold:4,bounds:[175,-19,185,-11]}));
 assert.deepEqual(wrapped,[{stage:0,x:0,y:10},{stage:0,x:35,y:10}]);
 const world=placeTileSpecsForWindow(createPlaceTileWindow({manifest:{stages:[stage]},projection:'globe',threshold:4,bounds:[-200,-19,200,-11]}));
 assert.equal(world.length,36);
 const crossed=placeTileSpecsForWindow(createPlaceTileWindow({manifest:{stages:[stage]},projection:'globe',threshold:4,bounds:[175,-19,-175,-11]}));
 assert.deepEqual(crossed,wrapped);
});

test('parallel place tiles share whole shards and request distinct ranges independently',async(t)=>{
 const encode=(sourceId,coordinates)=>new Uint8Array(encodePlaceTile([
  {source:'fixture',sourceId,name:'City '+sourceId,kind:'capital',coordinates,minZoom:1},
 ]));
 const left=encode('left',[-2,2]),right=encode('right',[2,2]);
 const bytes=Buffer.concat([left,right]);
 const row=(offset,tile)=>({shard:'local',offset,length:tile.length,
  sha256:createHash('sha256').update(tile).digest('hex')});
 const view={projection:'globe',threshold:4,width:1280,height:752,bounds:[-3,1,3,3]};
 for(const transport of ['full fetch','HTTP 200','HTTP 206'])await t.test(transport,async t=>{
  let requests=0,bodiesRead=0,bodiesCancelled=0,releaseFirstRange;
  const fetchBytes=transport==='full fetch'?async()=>{requests++;return bytes;}:null;
  if(!fetchBytes)t.mock.method(globalThis,'fetch',async(_url,{headers})=>{
   const request=++requests;
   if(transport==='HTTP 200')return new Response(new ReadableStream({
    pull(controller){bodiesRead++;controller.enqueue(bytes);controller.close();},
    cancel(){bodiesCancelled++;},
   },{highWaterMark:0}));
   if(request===1)await new Promise(resolve=>{releaseFirstRange=resolve;});
   const [,start,end]=/^bytes=(\d+)-(\d+)$/.exec(headers.Range);
   return new Response(bytes.subarray(Number(start),Number(end)+1),{status:206,
    headers:{'Content-Range':`bytes ${start}-${end}/${bytes.length}`}});
  });
  const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture',search:{},
   stages:[{id:0,minZoom:1,columns:36,rows:18}],shards:{local:{url:'local.bin',bytes:bytes.length}},
   tiles:{'0/17-8':row(0,left),'0/18-8':row(left.length,right)}},fetchBytes,cacheBytes:0});
  const viewport=store.queryViewport(view);
  let requestsBeforeFirstHeaders;
  if(transport==='HTTP 206'){
   await new Promise(resolve=>setImmediate(resolve));
   requestsBeforeFirstHeaders=requests;
   releaseFirstRange();
  }
  const {records}=await viewport;
  assert.deepEqual(records.map(record=>record.sourceId).sort(),['left','right']);
  if(transport==='HTTP 206')assert.equal(requestsBeforeFirstHeaders,2);
  else if(transport==='HTTP 200'){
   assert.equal(bodiesRead,1);
   assert.equal(bodiesCancelled,requests-1);
  }else assert.equal(requests,1);
 });
});

test('slow place Worker startup leaves a fresh query budget for the latest viewport', async t => {
 const {createPlaceRuntime}=await import('../../../src/data/place-runtime.js');
 t.mock.timers.enable({apis:['setTimeout']});
 const requests=[],errors=[];
 const worker={postMessage(message){requests.push(message);},terminate(){}};
 const runtime=createPlaceRuntime({manifestUrl:'https://fixture.test/places.json',
  urbanLifetimes:{schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,sourceReviewRevision:'a'.repeat(40),entries:[]},
  createWorker:()=>worker,admitReferences:async()=>{},onError:error=>errors.push(error)});
 const drain=()=>new Promise(resolve=>setImmediate(resolve));
 const reply=(request,result)=>worker.onmessage({data:{...request,type:'result',ok:true,result}});
 try {
  const first=runtime.prepare({bounds:[0,0,1,1]});
  await drain();
  assert.deepEqual(requests.map(message=>message.operation),['place.prepare']);
  t.mock.timers.tick(16_000);
  await drain();
  assert.deepEqual(errors,[]);
  runtime.resetProject();
  const latestView={bounds:[2,2,3,3]};
  const latest=runtime.prepare(latestView);
  await drain();
  assert.equal(requests.length,1,'a newer project can still use the immutable startup result');
  reply(requests[0],null);
  await drain();
  assert.deepEqual(requests.map(message=>message.operation),['place.prepare','place.viewport']);
  assert.deepEqual(requests[1].payload.view,latestView);
  t.mock.timers.tick(14_000);
  reply(requests[1],{records:[],signature:'latest'});
  assert.equal(await first,false);
  assert.equal(await latest,true);
  assert.equal(runtime.snapshot().signature,'latest');
  assert.deepEqual(errors,[]);
 } finally {
  runtime.dispose();
 }
});

test('cancelling place search during Core admission restores the last accepted city catalog', async () => {
 const {createPlaceRuntime}=await import('../../../src/data/place-runtime.js');
 for(const cancellation of ['signal','cancelSearch']) {
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  let catalog=[],hold=false;
  const runtime=createPlaceRuntime({rpc:{request:async (_operation,{query})=>({result:{records:[{
   source:'fixture',sourceId:query,name:query,kind:'city',coordinates:[0,0],
  }]}}),stop(){}},admitReferences:async produce=>{
   catalog=produce();
   if(hold){hold=false;started.resolve();await finish.promise;}
  }});
  try {
   await runtime.search('accepted');
   hold=true;
   const controller=new AbortController();
   const pending=runtime.search('obsolete',{signal:controller.signal});
   await started.promise;
   assert.equal(catalog.length,2);
   if(cancellation==='signal')controller.abort();else runtime.cancelSearch();
   finish.resolve();
   await assert.rejects(pending,{name:'AbortError'});
   assert.deepEqual(catalog.map(row=>row.id),['builtin:place:fixture:accepted']);
   assert.deepEqual(runtime.selectionReferences(),catalog);
   assert.equal(runtime.resolve('builtin:place:fixture:obsolete'),null);
  } finally {finish.resolve();runtime.dispose();}
 }
});

test('capital review keeps independent duties and rejects duplicate duties at the same seat',()=>{
 const period={seatName:'Seat',role:'temporary',functions:['administrative'],source:'Fixture'};
 const periods=[{...period,fromYear:1948,untilDateExclusive:'1950-12-31'},
  {...period,fromYear:1950},{...period,fromDate:'1951-03-01',functions:['legislative']}];
 const build=()=>applyCapitalReview({records:[]},{schema:'pando-territorial-capitals-v1',
  entities:[{countryId:'KOR',status:'documented',periods}]}).KOR;
 const entry=build();
 assert.deepEqual(capitalPresentation(entry,'1950-11').current,capitalPresentation(entry,'1950-12').current);
 const joint=capitalPresentation(entry,'1951-03');
 assert.equal(joint.current.length,1);
 assert.equal(joint.current[0].label,'임시수도');
 assert.ok(entry.periods.some(row=>row.functions.includes('administrative')));
 assert.ok(entry.periods.some(row=>row.functions.includes('legislative')));
 assert.deepEqual(joint.history,[]);
 periods.push({...period,fromDate:'1951-03-02'});
 assert.throws(build,/Overlapping/);
});
