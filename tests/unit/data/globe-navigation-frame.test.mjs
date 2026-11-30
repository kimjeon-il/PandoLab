import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobeNavigationFrame} from '../../../src/rendering/globe-navigation-frame.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
import {referenceZoomPixelsPerDegree} from '../../../src/map/map-display-zoom.js';

const viewport={width:1000,height:800};
const camera=(lon,zoom=4)=>createGlobeCamera({center:[lon,0],zoom},viewport);
const create=()=>createGlobeNavigationFrame({createCamera:createGlobeCamera,pixelsPerDegree:referenceZoomPixelsPerDegree});
const policy={canReuse:true};
test('ordinary covered motion keeps its input pose; data waits lock only one forward waypoint',()=>{
  const nav=create(),last=camera(0),first=camera(1),latest=camera(3);
  nav.request(first,{gesture:true});
  assert.equal(nav.choose(last,viewport,policy),first);
  nav.defer(first);nav.request(latest,{gesture:true});
  assert.equal(nav.choose(last,viewport,policy),first);
  assert.equal(nav.accept(first).pending,true);
  assert.equal(nav.choose(first,viewport,policy),latest);
  assert.deepEqual(nav.accept(latest),{pending:false,settled:true});
});
test('return to covered resources supersedes a pending camera without a stale jump',()=>{
  const nav=create(),last=camera(0),pending=camera(2),back=camera(-1);
  nav.request(pending,{gesture:true});nav.defer(pending);nav.request(back,{gesture:true});
  assert.equal(nav.choose(last,viewport,{canReuse:true,covers:pose=>pose===back}),back);
  assert.equal(nav.accept(back).pending,false);
});
test('recovery steps converge across the antimeridian without a large zoom jump',()=>{
  const nav=create(),target=camera(-160,8);let last=camera(179),count=0;
  nav.request(target,{gesture:true});
  for(;count<1000;count++){
    const next=nav.choose(last,viewport,policy);
    assert.ok(Math.abs(next.view.zoom-last.view.zoom)<=.5000001);
    if(count===0)assert.ok(((next.view.center[0]-last.view.center[0]+540)%360)-180>0);
    last=next;
    if(!nav.accept(next).pending)break;
  }
  assert.ok(count<1000);assert.deepEqual(last.view,target.view);
});
test('fully resident long moves and programmatic jumps are not throttled',()=>{
  const nav=create(),last=camera(0),jump=camera(130,10);
  nav.request(jump,{gesture:true});
  assert.equal(nav.choose(last,viewport,{canReuse:true,covers:()=>true}),jump);
  nav.defer(jump);
  assert.equal(nav.choose(last,viewport,{canReuse:false}),jump);
  nav.request(camera(40),{gesture:true});nav.defer(camera(40));nav.request(jump);
  assert.equal(nav.choose(last,viewport,policy),jump);assert.equal(nav.isPending(last),false);
});
test('fatal or temporal deferral retires the interactive wait',()=>{
  const nav=create(),last=camera(0),target=camera(2);
  nav.request(target,{gesture:true});nav.defer(target);nav.abandonWait();
  assert.equal(nav.isPending(last),false);
  assert.equal(nav.choose(last,viewport,policy),target);
});

test('wheel trajectory poses skip old waypoints and zoom caps without changing drag recovery',()=>{
  const nav=create(),last=camera(0,4),first=camera(1,4.2),latest=camera(20,7);
  nav.request(first,{gesture:true,latestPose:true});
  assert.equal(nav.choose(last,viewport,policy),first);
  nav.defer(first);
  nav.request(latest,{gesture:true,latestPose:true});
  assert.equal(nav.choose(last,viewport,policy),latest);
  assert.equal(nav.stats(last).skippedWaypoints,1);
  nav.defer(latest);assert.equal(nav.choose(last,viewport,policy),latest);
  const reversed=camera(-1,3);
  nav.request(reversed,{gesture:true,latestPose:true});
  assert.equal(nav.choose(last,viewport,policy),reversed);
  assert.equal(nav.accept(reversed).pending,false);
  const drag=camera(130,3);
  nav.request(drag,{gesture:true});
  assert.notEqual(nav.choose(reversed,viewport,policy),drag);
});
