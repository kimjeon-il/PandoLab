import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_METADATA_PAGE_ROWS, CORE_METADATA_PAGE_EVENT, streamCoreMetadataResponse,
  createCoreMetadataPageReceiver, copyCoreMetadata, prepareCoreMetadataSteps,
} from '../../../src/document/core-metadata-pages.js';
import {createCoreDocumentClient} from '../../../src/document/core-document-client.js';

const operation='core.document-load';
function fixture() {
  const rows=Array.from({length:CORE_METADATA_PAGE_ROWS*2+3},(_,i)=>({
    id:String(i),properties:{metadata:{names:['name '+i]}},
  }));
  return {state:{epoch:7,timelineCursor:'2026-10'},
    project:{territorialEntities:rows,timelineRecords:{lifetimes:rows.map(row=>({id:row.id}))}},
    world:{month:'2026-10',sourceEpoch:7,entities:rows}};
}
async function encode(result,requestId=1,emit=()=>{}) {
  const events=[];
  const final=await streamCoreMetadataResponse(result,{
    requestId,operation,projectRevision:0,throwIfCancelled(){},
    emitEvent(name,payload,options) {
      const event=structuredClone({operation:name,payload,...options});
      events.push(event);emit(event);
    },
  });
  return {events,final:structuredClone(final)};
}

test('Core metadata is transmitted in bounded ordered pages and reused immutably',async()=>{
  const original=fixture(),{events,final}=await encode(original);
  assert.equal(events.length,9);
  assert.equal(final.header.project.territorialEntities,null);
  assert.equal(final.header.project.timelineRecords.lifetimes,null);
  assert.equal(final.header.world.entities,null);
  assert.equal(original.project.territorialEntities.length,CORE_METADATA_PAGE_ROWS*2+3);
  const receiver=createCoreMetadataPageReceiver(operation);
  for(const event of events) {
    assert.equal(event.operation,CORE_METADATA_PAGE_EVENT);
    assert.ok(event.payload.rows.length<=CORE_METADATA_PAGE_ROWS);
    assert.equal(receiver.accept(event),true);
  }
  const result=receiver.finish(final);
  assert.deepEqual(result,original);
  assert.ok(Object.isFrozen(result.project.territorialEntities));
  assert.ok(Object.isFrozen(result.project.territorialEntities[0].properties.metadata.names));
  assert.equal(copyCoreMetadata(result.project.territorialEntities),result.project.territorialEntities);
  assert.equal(copyCoreMetadata(result.project.timelineRecords).lifetimes,result.project.timelineRecords.lifetimes);
});

test('Core metadata rejects missing, repeated, out-of-order and wrong-operation pages',async()=>{
  const original=fixture();
  for(const kind of ['missing','duplicate','out-of-order','wrong-operation','missing-manifest']) {
    const {events,final}=await encode(original);
    const receiver=createCoreMetadataPageReceiver(operation);
    if(kind==='missing')events.pop();
    if(kind==='duplicate')events.splice(1,0,structuredClone(events[0]));
    if(kind==='out-of-order')[events[0],events[1]]=[events[1],events[0]];
    if(kind==='wrong-operation')events[0].payload.requestOperation='core.document-state';
    for(const event of events)receiver.accept(event);
    assert.throws(()=>receiver.finish(kind==='missing-manifest'?original:final),{code:'PL-CORE-METADATA-PAGES'});
  }
});

test('small Core metadata responses retain their ordinary response shape',async()=>{
  const source={state:{epoch:1},project:{territorialEntities:[{id:'a'}]}};
  const {events,final}=await encode(source);
  assert.equal(events.length,0);
  assert.deepEqual(createCoreMetadataPageReceiver(operation).finish(final),source);
});

test('Core read-model preparation yields and stops when its transport is retired',async()=>{
  let current=true,processed=0,pauses=0;
  function* steps(){while(processed<3){processed++;yield;}return processed;}
  await assert.rejects(prepareCoreMetadataSteps(steps(),{
    isCurrent:()=>current,
    pause:async()=>{if(++pauses===2)current=false;},
  }),{code:'PL-CORE-STALE'});
  assert.equal(processed,2);
});

test('Core document acknowledgement publishes only after all pages and private preparation',async()=>{
  let request,prepared,unblock,committed=null,transitions=0;
  const dispatched=new Promise(resolve=>{request=resolve;});
  const preparationStarted=new Promise(resolve=>{prepared=resolve;});
  const gate=new Promise(resolve=>{unblock=resolve;});
  const worker={postMessage(message){if(message.type==='request')request(message);},terminate(){}};
  const client=createCoreDocumentClient({
    createWorker:()=>worker,
    prepareTransition:async result=>{
      assert.equal(result.project.territorialEntities.length,CORE_METADATA_PAGE_ROWS*2+3);
      prepared();await gate;return ()=>{committed=result;};
    },
    onTransition:()=>{transitions++;assert.equal(client.state().epoch,7);assert.ok(committed);},
  });
  try {
    const pending=client.load('{}');
    const sent=await dispatched;
    const {final}=await encode(fixture(),sent.requestId,event=>{
      worker.onmessage({data:{rpc:sent.rpc,protocolVersion:sent.protocolVersion,type:'event',...event}});
      assert.equal(client.state(),null);
      assert.equal(transitions,0);
    });
    worker.onmessage({data:{...sent,type:'result',ok:true,result:final}});
    await preparationStarted;
    assert.equal(client.state(),null);
    assert.equal(committed,null);
    unblock();
    await pending;
    assert.equal(transitions,1);
    assert.equal(client.state().epoch,7);
  } finally {client.dispose();}
});

test('an incomplete Core response never publishes the candidate document',async()=>{
  let dispatch,transitions=0;
  const dispatched=new Promise(resolve=>{dispatch=resolve;});
  const worker={postMessage(message){if(message.type==='request')dispatch(message);},terminate(){}};
  const client=createCoreDocumentClient({createWorker:()=>worker,onTransition:()=>transitions++});
  try {
    const pending=client.load('{}');
    const sent=await dispatched,{events,final}=await encode(fixture(),sent.requestId);
    for(const event of events.slice(0,-1))worker.onmessage({data:{
      rpc:sent.rpc,protocolVersion:sent.protocolVersion,type:'event',...event,
    }});
    worker.onmessage({data:{...sent,type:'result',ok:true,result:final}});
    await assert.rejects(pending,{code:'PL-CORE-METADATA-PAGES'});
    assert.equal(transitions,0);
    assert.equal(client.state(),null);
  } finally {client.dispose();}
});
