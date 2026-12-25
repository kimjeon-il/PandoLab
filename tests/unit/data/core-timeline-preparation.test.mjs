import test from 'node:test';
import assert from 'node:assert/strict';
import {createCoreDocumentClient} from '../../../src/document/core-document-client.js';
import {createProjectDomain} from '../../../src/document/project-domain.js';

test('builtin source transfer moves only owned bytes and keeps stale inputs intact',async()=>{
 const received=[];
 const worker={postMessage(message,transfer=[]){
  const {operation,payload}=structuredClone(message,{transfer});
  let result={state:{epoch:1}};
  if(operation==='core.document-temporal-source-prepare'){
   received.push([...payload.source.sourceBytes]);
   result={sourceId:received.length};
  }
  queueMicrotask(()=>worker.onmessage({data:{...message,type:'result',ok:true,result}}));
 },terminate(){}};
 const client=createCoreDocumentClient({createWorker:()=>worker});
 try{
  await client.load('{}');
  const owned={sourceBytes:Uint8Array.of(1,2,3)};
  await client.temporalSourcePrepare(owned,{transferSource:true});
  assert.equal(owned.sourceBytes.byteLength,0);
  const reusable={sourceBytes:Uint8Array.of(4,5)};
  await client.temporalSourcePrepare(reusable);
  assert.deepEqual([...reusable.sourceBytes],[4,5]);
  await assert.rejects(client.temporalSourcePrepare(reusable,{transferSource:true,isCurrent:()=>false}),{code:'PL-CORE-STALE'});
  assert.deepEqual([...reusable.sourceBytes],[4,5]);
  assert.deepEqual(received,[[1,2,3],[4,5]]);
 }finally{client.dispose();}
});

test('unchanged builtin water identities do not re-enter Core until the project changes',async()=>{
 const calls=[];
 const project=createProjectDomain({
  documentClient:{async selectionCatalogLoad(domain,refs){calls.push({domain,refs});return {accepted:true};}},
  publishCommand:async()=>{}});
 const river={domain:'hydroBuiltin',id:'river:1',logicalId:'river:1',type:'river',sourceIds:['hydro:1']};
 const lake={...river,id:'lake:2',logicalId:'lake:2',type:'lake'};
 try{
  await project.admitSelectionCatalog('hydroBuiltin',[river,lake]);
  await project.admitSelectionCatalog('hydroBuiltin',()=>[{...lake},{...river}]);
  assert.equal(calls.length,1);
  await project.admitSelectionCatalog('hydroBuiltin',[river]);
  assert.equal(calls.length,2);
  await project.resetRenderGeneration('fixture-replacement');
  await project.admitSelectionCatalog('hydroBuiltin',[river]);
  assert.equal(calls.length,3);
 }finally{project.dispose();}
});

test('failed project replacement restores the prior accepted owner and retires its generation',async()=>{
 const before=Object.freeze({documentId:'original',mapProjectIdentity:{projectId:'world'}});
 const first=Object.freeze({documentId:'accepted',mapProjectIdentity:{projectId:'world'}});
 const rejected=Object.freeze({documentId:'rejected',mapProjectIdentity:{projectId:'world'}});
 let snapshot=before,checkpoint=null,id=0;
 const state=[],published=[],restored=[],released=[],resets=[];
 const project=createProjectDomain({
  documentClient:{
   async captureReplacement(){checkpoint=snapshot;return ++id;},
   state:()=>({epoch:1}),
   async temporalCandidateAdopt({candidateId}){snapshot=candidateId===1?first:rejected;},
   async selectionCatalogLoad(){},
   async rollbackReplacement(){snapshot=checkpoint;},
   async releaseReplacement(replacementId){released.push(replacementId);},
  },
  documentModel:{snapshot:()=>snapshot},
  readBuiltinSelectionCatalogs:()=>[{domain:'hydroBuiltin',refs:[]}],
  replaceSnapshot:async value=>value!==rejected,
  restoreReplacement:async(value,generation,active)=>{restored.push({value,generation,active});},
  onProjectReset:event=>resets.push(event.generation),
  onReplacementState:(value)=>state.push(value),
  onReplacementCommitted:()=>published.push(snapshot.documentId),
 });
 try{
  assert.equal(await project.open(async()=>({kind:'temporal-candidate',candidateId:1,expectedEpoch:1,expectedGeneration:0})),true);
  const accepted=project.activeProject();
  assert.equal(accepted.documentId,'accepted');
  await assert.rejects(project.open(async()=>({kind:'temporal-candidate',candidateId:2,expectedEpoch:1,expectedGeneration:1})),/Project replacement was rejected/);
  assert.equal(project.snapshot(),first);
  assert.equal(project.activeProject().documentId,'accepted');
  assert.equal(project.getGeneration(),3);
  assert.deepEqual(resets,[1,2,3]);
  assert.deepEqual(state,[true,false,true,false]);
  assert.deepEqual(published,['accepted']);
  assert.deepEqual(released,[1,2]);
  assert.equal(restored.length,1);
  assert.equal(restored[0].value,first);
  assert.equal(restored[0].generation,3);
  assert.equal(restored[0].active.documentId,accepted.documentId);
  assert.equal(project.isReplacing(),false);
  assert.equal(project.isOpening(),false);
 }finally{project.dispose();}
});

test('initial Core candidate and required geometry preparation run concurrently with rollback on geometry failure',async()=>{
 const {prepareProjectCandidateWithGeometry}=await import('../../../src/document/project-source-runtime.js');
 const started=[],coreGate=Promise.withResolvers(),geometryGate=Promise.withResolvers(),discarded=[];
 const candidate={kind:'temporal-candidate'};
 const pending=prepareProjectCandidateWithGeometry({
  prepareCandidate:async()=>{started.push('core');await coreGate.promise;return candidate;},
  prepareGeometry:async()=>{started.push('geometry');await geometryGate.promise;},
  discardCandidate:async value=>discarded.push(value),
 });
 await Promise.resolve();assert.deepEqual(started,['core','geometry']);
 coreGate.resolve();geometryGate.reject(Error('initial geometry failed'));
 await assert.rejects(pending,/initial geometry failed/);
 assert.deepEqual(discarded,[candidate]);
});

test('initial geometry failure waits for Core candidate settlement before discarding it',async()=>{
 const {prepareProjectCandidateWithGeometry}=await import('../../../src/document/project-source-runtime.js');
 const coreGate=Promise.withResolvers(),geometryGate=Promise.withResolvers(),discarded=[];
 const pending=prepareProjectCandidateWithGeometry({
  prepareCandidate:()=>coreGate.promise,prepareGeometry:()=>geometryGate.promise,
  discardCandidate:async value=>discarded.push(value),
 });
 geometryGate.reject(Error('packet failure'));await Promise.resolve();
 assert.deepEqual(discarded,[]);
 const candidate={kind:'temporal-candidate'};coreGate.resolve(candidate);
 await assert.rejects(pending,/packet failure/);
 assert.deepEqual(discarded,[candidate]);
});


test('dated auxiliary catalog cleanup runs after hydration and before search refresh',async()=>{
 const {createViewerPostPresentation}=await import('../../../src/app/viewer-post-presentation.js');
 const events=[],hydration=Promise.withResolvers(),reported=[];
 const post=createViewerPostPresentation({
  afterMap:[()=>events.push('overlay')],
  hydrate:async()=>{events.push('hydrate');await hydration.promise;},
  refresh:()=>events.push('search'),
  onError:(error,stage)=>reported.push([error.message,stage]),
 });
 const returned=post.schedule(()=>true,{beforeRefresh:[async()=>{events.push('prune');}]});
 assert.equal(returned,undefined);
 await new Promise(resolve=>setTimeout(resolve,5));
 assert.deepEqual(events,['overlay','hydrate']);
 hydration.resolve();
 await new Promise(resolve=>setTimeout(resolve,5));
 assert.deepEqual(events,['overlay','hydrate','prune','search']);
 assert.deepEqual(reported,[]);
 post.dispose();
});

test('superseded dated auxiliary cleanup cannot refresh stale search results',async()=>{
 const {createViewerPostPresentation}=await import('../../../src/app/viewer-post-presentation.js');
 const events=[],hydration=Promise.withResolvers();let current=true;
 const post=createViewerPostPresentation({
  hydrate:async()=>{events.push('hydrate');await hydration.promise;},
  refresh:()=>events.push('search'),
 });
 post.schedule(()=>current,{beforeRefresh:[()=>events.push('prune')]});
 await new Promise(resolve=>setTimeout(resolve,5));
 current=false;post.invalidate();hydration.resolve();
 await new Promise(resolve=>setTimeout(resolve,5));
 assert.deepEqual(events,['hydrate']);
 post.dispose();
});

test('failed deferred catalog cleanup is reported but does not suppress search refresh',async()=>{
 const {createViewerPostPresentation}=await import('../../../src/app/viewer-post-presentation.js');
 const events=[],reported=[],failure=Error('catalog prune failed');
 const post=createViewerPostPresentation({
  hydrate:async()=>events.push('hydrate'),
  refresh:()=>events.push('search'),
  onError:(error,stage)=>reported.push([error,stage]),
 });
 post.schedule(()=>true,{beforeRefresh:[()=>{throw failure;}]});
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual(events,['hydrate','search']);
 assert.deepEqual(reported,[[failure,'auxiliary-refresh']]);
 post.dispose();
});


test('reference-only Viewer timeline does not fetch coordinate payloads; exact geometry is admitted on demand',async()=>{
 const calls=[],required=[{id:'fixture',version:2,type:'Polygon',contentSha256:'a'.repeat(64),decodedBytes:2}];
 const state={epoch:1,timelineCursor:'2026-12'};let loads=0;
 const worker={postMessage(message){
  calls.push([message.operation,message.payload]);
  const result=message.operation==='core.document-timeline-cursor'?{state:{epoch:2,timelineCursor:message.payload.month}}:{state:message.operation==='core.document-geometry-admit'?{epoch:2,timelineCursor:'1922-12'}:state};
  queueMicrotask(()=>worker.onmessage({data:{...message,type:'result',ok:true,result}}));
 },terminate(){}};
 const client=createCoreDocumentClient({createWorker:()=>worker});
 try {
  await client.load('{}');client.setGeometryLoader(async rows=>{loads++;assert.deepEqual(rows,required);return [{id:'fixture',version:2,source:'{}'}];});
  await client.setTimelineCursor('1922-12');
  assert.equal(loads,0);assert.equal(calls.length,2);
  await client.prepareGeometryRefs(required,'1922-12');
  assert.equal(loads,1);assert.equal(calls.at(-1)[0],'core.document-geometry-admit');assert.equal(calls.at(-1)[1].expectedEpoch,2);
 }finally{client.dispose();}
});
test('more than twelve name changes share the property-only classification',async()=>{
 const {createTerritorialEntityStore}=await import('../../../src/document/territorial-entity-store.js');
 const previous=Array.from({length:20},(_,i)=>({id:String(i),geometry:null,properties:{name:'old',entityKind:'general'}}));
 let rows=previous, moved, change;
 const store=createTerritorialEntityStore({documentModel:{territorialViews:()=>rows,list:()=>[]},
  documentClient:{subscribeTransitions:callback=>{moved=callback;return ()=>{};}},
  onEntitiesReplaced:(_rows,details)=>{change=details;}});
 rows=previous.map(row=>({...row,properties:{...row.properties,name:'new',
  metadata:{nameDetails:{ko:{formal:'new'}},nameSource:{nameExplicit:true}}}}));
 moved();
 assert.equal(change.propertyOnly,true);
 assert.deepEqual(store.presentationChange(previous,rows).labelChangedIds,rows.map(row=>row.id));
 const named=rows;
 rows=rows.map(row=>({...row,properties:{...row.properties,metadata:{...row.properties.metadata,flagDataUrl:'flag'}}}));
 moved();
 assert.deepEqual(store.presentationChange(named,rows),{labelChangedIds:[],paintChangedIds:[]});
 const before=rows;
 rows=[{...before[0],properties:{...before[0].properties,parentId:'parent'}},...before.slice(1)];
 moved();
 assert.equal(change.propertyOnly,false);
 assert.equal(store.presentationChange(before,rows),null);
 store.dispose();
});

test('unacknowledged atomic document load retires the Worker before an explicit reload',async()=>{
 const workers=[];let transitions=0;
 const client=createCoreDocumentClient({documentOperationTimeoutMs:20,onTransition:()=>transitions++,
  createWorker:()=>{
   const worker={messages:[],postMessage(message){this.messages.push(message)},terminate(){this.terminated=true}};
   workers.push(worker);return worker;
  }});
 try{
  const stalled=client.load('{}').then(()=>null,error=>error);
  const failure=await Promise.race([stalled,new Promise(resolve=>setTimeout(()=>resolve('still loading'),250))]);
  assert.equal(failure?.code,'PL-WORKER-RPC-TIMEOUT');assert.equal(failure.outcomeUnknown,true);
  assert.equal(workers[0].terminated,true);assert.equal(client.state(),null);assert.equal(transitions,0);
  const explicit=client.load('{}');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(workers.length,2);const request=workers[1].messages[0];
  workers[1].onmessage({data:{...request,type:'result',ok:true,result:{state:{epoch:1}}}});
  await explicit;assert.equal(client.state().epoch,1);assert.equal(transitions,1);
 }finally{client.dispose();}
});
