import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobeNavigationFrame} from '../../../src/rendering/globe-navigation-frame.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';

const viewport={width:1000,height:800};
const camera=(lon,zoom=4)=>createGlobeCamera({center:[lon,0],zoom},viewport);

test('a newer drag pose immediately supersedes the previously blocked pose',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),first=camera(1),latest=camera(3);
  nav.request(first,{gesture:true});
  assert.equal(nav.choose(last),first);
  nav.defer(first);
  nav.request(latest,{gesture:true});
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.stats(last).skippedWaypoints,1);
  assert.deepEqual(nav.accept(latest),{pending:false,settled:true});
});

test('continuous input retains only the latest target and does not replay intermediate poses',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0,7);
  let latest;
  for(let i=1;i<=100;i++){
    latest=camera(i/2,7);
    nav.request(latest,{gesture:true});
    assert.equal(nav.choose(last),latest);
    nav.defer(latest);
  }
  assert.equal(nav.target,latest);
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.stats(last).skippedWaypoints,99);
  assert.equal(nav.stats(last).steps,0);
  assert.equal(nav.accept(latest).pending,false);
  assert.equal(nav.isPending(latest),false);
});

test('unchanged deferred targets are retried without creating new request revisions',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),target=camera(3);
  nav.request(target,{gesture:true});nav.defer(target);
  for(let i=0;i<100;i++){
    nav.request(camera(3),{gesture:true});
    assert.equal(nav.choose(last),target);
    nav.defer(target);
  }
  assert.equal(nav.stats(last).requests,1);
  assert.equal(nav.stats(last).duplicateRequests,100);
  assert.equal(nav.stats(last).skippedWaypoints,0);
  assert.equal(nav.stats(last).reusedPending,100);
});

test('a long drag or pinch across the antimeridian is never subdivided',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(179),target=camera(-160,8);
  nav.request(target,{gesture:true});assert.equal(nav.choose(last),target);
  assert.equal(nav.accept(target).pending,false);
});

test('return to the displayed pose bypasses an obsolete cold target',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),cold=camera(20);
  nav.request(cold,{gesture:true});nav.defer(cold);
  nav.request(last,{gesture:true});assert.equal(nav.choose(last),last);
  assert.equal(nav.isPending(last),false);
  assert.deepEqual(nav.accept(last),{pending:false,settled:true});
});

test('a late publication never acknowledges a newer requested pose',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),first=camera(1),latest=camera(2);
  nav.request(first,{gesture:true});nav.defer(first);nav.request(latest,{gesture:true});
  assert.equal(nav.accept(first).pending,true);
  assert.equal(nav.choose(last),latest);
  assert.equal(nav.accept(latest).pending,false);
});

test('programmatic jumps and fatal deferrals still bypass gesture state',()=>{
  const nav=createGlobeNavigationFrame(),last=camera(0),jump=camera(130,10);
  nav.request(camera(40),{gesture:true});nav.defer(nav.target);
  nav.request(jump);assert.equal(nav.choose(last),jump);assert.equal(nav.isPending(last),false);
  nav.request(camera(10),{gesture:true});nav.defer(nav.target);nav.abandonWait();
  assert.equal(nav.isPending(last),false);
  assert.equal(nav.choose(last).view.center[0],10);
});
