import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {rasterizeAnalyticSourceStrokes} from '../../../src/rendering/analytic-source-strokes.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
import {streamAnalyticBandArchive} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
import {createAnalyticBandReader} from '../../../src/rendering/globe-analytic-band-reader.js';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const bands=[];for(let y=-90;y<90;y+=4)bands.push([y,y+4]);
const arc=(id,left,right,points)=>({id,left,right,points,sourceSha256:sha(points),variants:[]});
const sourceDigest=sha('stroke fixture');
const owners=new Map([[10,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]], [11,[{from:'1900-01-01',to:'1949-12-31',ids:['A']},{from:'1950-01-01',to:'9999-12-31',ids:['B']}]]]);
async function prepare(arcs){const bytes=new Map(),archive=streamAnalyticBandArchive({sourceDigest,*iterateArcs(){yield*arcs},ownerHistories(){return owners}},bands,(k,v)=>bytes.set(k,v));return createAnalyticBandReader(archive.manifest,{manifestSha256:archive.manifestSha256,sourceDigest,getChunk:async k=>bytes.get(k)});}
const style={borders:true,normal:{width:1,alpha:1,rgba:[0,0,0,255]},internal:{width:1,alpha:1,rgba:[0,0,0,255],dash:[3,2]},roles:[null,{width:3,alpha:1,rgba:[255,0,0,255]}],selected:[]};
const width=80,height=70,viewportWidth=80,viewportHeight=70;
test('split exterior runs respect project visibility and the selected owner',async()=>{
 const points=[[0,-1],[0,0],[0,1]],day='1918-09-01';
 const segments=[points,points.toReversed()].map((points,i)=>({arcId:i+1,left:10+i,right:0,points,sourceSha256:sha(points)}));
 const readScope=async()=>({closedPlanarVerified:true,segments,arcEditions:new Map(segments.map(e=>[e.arcId,{base:e.sourceSha256,variants:[]}])),
  ownerHistories:new Map([[10,owners.get(10)],[11,[{from:day,to:day,ids:['A','B']}]]])});
 const camera=createGlobeCamera({center:[0,0],zoom:10,bearing:0,pitch:0,roll:0},{width,height});
 const frame=(child,id,borders=true)=>rasterizeAnalyticSourceStrokes({camera,day,width,height,viewportWidth,viewportHeight,
  paint:[['A',true],['B',child]],styles:{...style,borders,selected:[[id,1]]},readScope,bands:[[-90,90]]});
 assert.equal((await frame(false,'A')).stats.painted,0);
 assert.equal((await frame(true,'A',false)).stats.painted,0);
 assert.ok((await frame(true,'A')).stats.painted>0);
 assert.ok((await frame(true,'B',false)).stats.painted>0);
 segments.pop();
 assert.ok((await frame(false,'A')).stats.painted>0);
});
async function run(readScope,day,center,override={},bandOrder=bands){const camera=createGlobeCamera({center,zoom:10,bearing:12,pitch:10,roll:8},{width,height,left:6,right:0,top:0,bottom:4});return rasterizeAnalyticSourceStrokes({camera,day,width,height,viewportWidth,viewportHeight,paint:[['A',true],['B',true]],styles:{...style,...override},readScope,bands:bandOrder});}
test('verified signed borders: exact same terminal owner cancels, dated peer emits selected stroke',async()=>{
 const reader=await prepare([arc(1,10,11,[[0,-2],[0,2]]),arc(2,10,0,[[0,2],[-2,2],[-2,-2],[0,-2]]),arc(3,11,0,[[0,-2],[2,-2],[2,2],[0,2]])]);
 const old=await run(reader,'1949-12-31',[0,0]);assert.equal(old.stats.painted,0);const now=await run(reader,'1950-01-01',[0,0]);assert(now.stats.painted>30&&now.stats.painted<220,JSON.stringify(now.stats));
 const sel=await run(reader,'1950-01-01',[0,0],{borders:false,selected:[['B',1]]});assert(sel.stats.painted>now.stats.painted);assert(sel.rgba.some((v,i)=>i%4===0&&v===255));
});
test('date-line split source rings with same terminal owner are not painted as a fake border',async()=>{
 const reader=await prepare([arc(4,10,0,[[178,-2],[180,-2],[180,2],[178,2],[178,-2]]),arc(5,11,0,[[-180,-2],[-178,-2],[-178,2],[-180,2],[-180,-2]])]);
 const old=await run(reader,'1949-12-31',[179.999,0]);assert.equal(old.stats.painted,0,JSON.stringify(old.stats));assert(old.stats.seamIntervals>1);
 const now=await run(reader,'1950-01-01',[179.999,0]);assert(now.stats.painted>30&&now.stats.painted<220,JSON.stringify(now.stats));const reversed=await run(reader,'1950-01-01',[179.999,0],{},[...bands].reverse());assert.deepEqual(reversed.rgba,now.rgba);
});

test('world horizon crossing with one visible endpoint admits a bounded source stroke',async()=>{
 const a=[-49.075759340884986,-28.73192507918587],b=[-49.075759340468565,-28.731925078920067],v=[b[0]-a[0],b[1]-a[1]],p=[a[0]-v[0]*70000000,a[1]-v[1]*70000000],q=[b[0]+v[0]*70000000,b[1]+v[1]*70000000],points=[p,q,[q[0]+.02,q[1]+.01],p],h=sha(points);
 const readScope=async()=>({closedPlanarVerified:true,segments:[{arcId:1,left:10,right:0,points,sourceSha256:h,from:null,to:null}],arcEditions:new Map([[1,{base:h,variants:[]}]]),ownerHistories:owners});
 const camera=createGlobeCamera({center:[15,12],zoom:1.33,bearing:0,pitch:0,roll:0},{width:640,height:360});
 const f=await rasterizeAnalyticSourceStrokes({camera,day:'2026-12-24',width:640,height:360,viewportWidth:640,viewportHeight:360,paint:[['A',true],['B',true]],styles:style,readScope,bands:[[-90,90]]});
 assert.equal(f.status,'ready');assert.ok(f.stats.painted>0);assert.ok(f.stats.painted<20);
});
