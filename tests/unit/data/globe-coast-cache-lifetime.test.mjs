import test from 'node:test';
import assert from 'node:assert/strict';
import {serialize,deserialize} from 'node:v8';
import {createGlobeCoasts} from '../../../scripts/lib/globe-coast.mjs';
import {prepareCoast,packGlobeBorders} from '../../../scripts/lib/globe-border-geometry.mjs';
import {GLOBE_LODS} from '../../../src/rendering/globe-lod.js';
const box=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
const shape=(id,...coordinates)=>({id,asset:{contentSha256:id},geometry:{type:'Polygon',coordinates}});
const land={sha256:'base',geometry:shape('neutral',box(-1,-1,2,2),box(-.2,-.2,.4,.4)).geometry};
const history=Array.from({length:32},(_,i)=>[
  shape('island'+i,box(3+i*.04,0,1,1)),shape('child',box(1,0,1,1)),
  shape('detail'+i,box(7+i*.04,0,.4,.4))
]);
history.push(history[1],history[31],history[0],history[10]);
// Exercise the actual record boundary, not just shared JS object identity.
function recordCache(){
  const store=new Map();
  return {
    get(kind,key){const value=store.get(JSON.stringify([kind,key]));return value&&deserialize(value);},
    put(kind,key,value){store.set(JSON.stringify([kind,key]),serialize(value));return value;}
  };
}
function build(options,withDisk){
  const reuse=withDisk?recordCache():null,shared={groups:new Map()};
  let prepared=0,peak=0;
  shared.prepare=(...args)=>{prepared++;return prepareCoast(...args);};
  const select=createGlobeCoasts(shared,reuse,options),views=[],strokes=[];
  const emit=(_id,_segments,group)=>group;
  for(const features of history){
    const result=select(land,features,emit);
    views.push(result);peak=Math.max(peak,[...shared.groups.values()].reduce((n,g)=>n+g.segments.length,0));
    strokes.push(GLOBE_LODS.map(lod=>packGlobeBorders([...result.values()].map((group,index)=>({index,segments:group.segments})),lod)));
  }
  const initialPrepared=prepared;
  const related=createGlobeCoasts(shared,reuse,options);
  const cross=related(land,history[1],emit);
  return {views,strokes,cross,peak,prepared,initialPrepared};
}
test('bounded coast caches preserve all historical stroke bytes and reuse exact view identities',()=>{
  for(const withDisk of [false,true]){
    const before=build({maxGroupSegments:Infinity,maxRingPoints:Infinity},withDisk);
    const after=build({maxGroupSegments:18,maxRingPoints:11},withDisk);
    assert.ok(before.peak>18);
    assert.ok(after.peak<=18);
    assert.deepEqual(after.views,before.views);
    assert.deepEqual(after.strokes,before.strokes);
    assert.deepEqual(after.cross,before.cross);
    assert.equal(after.initialPrepared,before.initialPrepared);
    if(withDisk)assert.equal(after.prepared,before.prepared);
  }
});
