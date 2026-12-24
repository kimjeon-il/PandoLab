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
async function run(readScope,day,center,override={}){const camera=createGlobeCamera({center,zoom:10,bearing:12,pitch:10,roll:8},{width,height,left:6,right:0,top:0,bottom:4});return rasterizeAnalyticSourceStrokes({camera,day,width,height,viewportWidth,viewportHeight,paint:[['A',true],['B',true]],styles:{...style,...override},readScope,bands});}
test('verified signed borders: exact same terminal owner cancels, dated peer emits selected stroke',async()=>{
 const reader=await prepare([arc(1,10,11,[[0,-2],[0,2]]),arc(2,10,0,[[0,2],[-2,2],[-2,-2],[0,-2]]),arc(3,11,0,[[0,-2],[2,-2],[2,2],[0,2]])]);
 const old=await run(reader,'1949-12-31',[0,0]);assert.equal(old.stats.painted,0);const now=await run(reader,'1950-01-01',[0,0]);assert(now.stats.painted>30&&now.stats.painted<220,JSON.stringify(now.stats));
 const sel=await run(reader,'1950-01-01',[0,0],{borders:false,selected:[['B',1]]});assert(sel.stats.painted>now.stats.painted);assert(sel.rgba.some((v,i)=>i%4===0&&v===255));
});
test('date-line split source rings with same terminal owner are not painted as a fake border',async()=>{
 const reader=await prepare([arc(4,10,0,[[178,-2],[180,-2],[180,2],[178,2],[178,-2]]),arc(5,11,0,[[-180,-2],[-178,-2],[-178,2],[-180,2],[-180,-2]])]);
 const old=await run(reader,'1949-12-31',[179.999,0]);assert.equal(old.stats.painted,0,JSON.stringify(old.stats));assert(old.stats.seamIntervals>1);
 const now=await run(reader,'1950-01-01',[179.999,0]);assert(now.stats.painted>30&&now.stats.painted<220,JSON.stringify(now.stats));
});
