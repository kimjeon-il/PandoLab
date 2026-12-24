import test from 'node:test';import assert from 'node:assert/strict';
const api=await import('../../../src/rendering/analytic-globe-raster.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return{};throw e});
const addr=(depth,x,y)=>({depth,x,y}),key=a=>[a.depth,a.x,a.y].join('/'),sha='a'.repeat(64),childSha='b'.repeat(64);
const camera={geographicBounds:()=>[179,-1,181,1],screenToGeo:([x])=>x<1?[179.5,0]:[-179.5,0]};
function fixture(){
 const rootA=addr(-4,89,22),rootB=addr(-4,0,22);
 const cells=new Map([[key(rootA),{address:rootA,schemaVersion:1,sha256:sha,payload:{kind:'uniform',face:1,faces:[1]}}],[key(rootB),{address:rootB,schemaVersion:1,sha256:sha,payload:{kind:'vector'}}]]);
 let loads=[];const runtime=api.createAnalyticGlobeRaster({verifyCell:()=>true,loadCell:async(a,{expectedSha256})=>{loads.push(key(a));assert.equal(expectedSha256,sha);return cells.get(key(a));},rootHash:()=>sha,queryCanonicalCell:(c,p)=>c.payload.kind==='uniform'?{kind:'face',face:1,faces:[1]}:p[0]===-179.5?{kind:'boundary',faces:[1,2]}:{kind:'face',face:2,faces:[2]},maxPixels:100});
 return{runtime,cells,loads,rootA,rootB};
}
test('viewport demand wraps antimeridian and roots are bounded',()=>{
 assert.equal(typeof api.planAnalyticTileDemand,'function');
 const rows=api.planAnalyticTileDemand(camera,{rootDepth:-4,maxTiles:16});
 assert.deepEqual(new Set(rows.map(a=>a.x)),new Set([89,0]));
 assert.throws(()=>api.planAnalyticTileDemand({geographicBounds:()=>[-180,-90,180,90]},{rootDepth:0,maxTiles:16}),/budget/);
});
test('raster uses verified source cells, reuses samples for dated colors; exact picking never uses raster',async()=>{
 assert.equal(typeof api.createAnalyticGlobeRaster,'function');const{runtime,loads}=fixture();
 const frame=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1});
 assert.equal(frame.status,'ready');assert.equal(loads.length,2);
 const histories=new Map([[1,[{from:'1900',to:'1999',ids:['A']},{from:'2000',to:'2099',ids:['B']}]], [2,[{from:'1900',to:'2099',ids:['C']}]]]);
 const paintById=new Map([['A',{rgba:[255,0,0,255]}],['B',{rgba:[0,0,255,255]}],['C',{rgba:[0,255,0,255]}]]);
 const style={histories,paintById,boundaryRGBA:[128,128,128,255],backgroundRGBA:[0,0,0,255]};
 assert.deepEqual([...runtime.colorize(frame,{...style,day:'1950'})],[255,0,0,255,128,128,128,255]);
 assert.deepEqual([...runtime.colorize(frame,{...style,day:'2020'})],[0,0,255,255,128,128,128,255]);assert.equal(loads.length,2);
 const hit=await runtime.pick([-179.6,0],{...style,day:'2020',coordinate:true}); // direct exact coordinate, not raster pixel
 assert.equal(hit.status,'ready');assert.deepEqual(hit.owners,['C']);
 const hit2=await runtime.pick([1.5,.5],{...style,day:'2020',camera});assert.equal(hit2.boundary,true);assert.deepEqual(new Set(hit2.owners),new Set(['B','C']));
});
test('missing/authentication/hold and superseded frame do not replace accepted samples',async()=>{
 assert.equal(typeof api.createAnalyticGlobeRaster,'function');const{runtime,cells,rootB}=fixture();
 const frame=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1});assert.equal(frame.status,'ready');
 runtime.clearCache();cells.set(key(rootB),{address:rootB,schemaVersion:1,sha256:'x'.repeat(64),payload:{kind:'uniform',face:1,faces:[1]}});
 const bad=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1});assert.equal(bad.status,'held');assert.equal(runtime.acceptedFrame(),frame);
 const stale=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1,isCurrent:()=>false});assert.equal(stale.status,'superseded');assert.equal(runtime.acceptedFrame(),frame);
});
test('branch traversal verifies child reference digest and does not load unrelated child',async()=>{
 assert.equal(typeof api.createAnalyticGlobeRaster,'function');
 const root=addr(-4,45,22),child=addr(-3,90,44),other=addr(-3,91,44),calls=[];
 const cells=new Map([[key(root),{address:root,sha256:sha,schemaVersion:1,payload:{kind:'branch',children:[{address:child,sha256:childSha},{address:other,sha256:'c'.repeat(64)}]}}],[key(child),{address:child,sha256:childSha,schemaVersion:1,payload:{kind:'uniform',face:3,faces:[3]}}]]);
 const runtime=api.createAnalyticGlobeRaster({verifyCell:()=>true,rootHash:()=>sha,loadCell:async a=>{calls.push(key(a));return cells.get(key(a));},queryCanonicalCell:c=>({kind:'face',face:c.payload.face,faces:c.payload.faces})});
 const r=await runtime.pick([1,-1],{coordinate:true,day:'2020',histories:new Map([[3,[{from:'1900',to:'2099',ids:['A']}]]]),paintById:new Map([['A',{rgba:[1,2,3,255]}]])});assert.equal(r.status,'ready');assert.deepEqual(r.owners,['A']);assert.deepEqual(calls,[key(root),key(child)]);
});
test('prepare without commit preserves displayed pick frame until explicit acceptance',async()=>{
 const {runtime}=fixture(),a=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1});
 const b=await runtime.prepareViewport(camera,{width:2,height:1,viewportWidth:2,viewportHeight:1,commit:false});
 assert.equal(runtime.acceptedFrame(),a);assert.equal(typeof runtime.acceptFrame,'function');
 assert.equal(runtime.acceptFrame(a),false);assert.equal(runtime.acceptFrame(b),true);assert.equal(runtime.acceptedFrame(),b);
});

import {createCanonicalTileCompiler,queryCanonicalCell} from '../../../src/rendering/globe-analytic-compiler.js';
test('actual canonical cell digest verified before accepting branch or leaf',async()=>{
 const compiler=createCanonicalTileCompiler({arcs:[{id:1,left:1,right:0,points:[[0,0],[1,0],[1,1],[0,1],[0,0]]}],ownerHistories:new Map([[1,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]]]),latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true},{maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0});
 const cell=compiler.materialize('1941-08-01',{depth:-4,x:45,y:22});
 let tampered=false;
 const runtime=api.createAnalyticGlobeRaster({rootHash:()=>cell.sha256,loadCell:async()=>tampered?{...cell,payload:{kind:'uniform',face:99,faces:[99]}}:cell,queryCanonicalCell});
 const view={geographicBounds:()=>[0,0,1,1],screenToGeo:()=>[.5,.5]};
 const frame=await runtime.prepareViewport(view,{width:1,height:1,viewportWidth:1,viewportHeight:1});
 assert.equal(frame.status,'ready');assert.equal(frame.samples.at(-1).face,1);
 runtime.clearCache();tampered=true;
 const invalid=await runtime.prepareViewport(view,{width:1,height:1,viewportWidth:1,viewportHeight:1});
 assert.equal(invalid.status,'held');assert.equal(runtime.acceptedFrame(),frame);
});
test('viewport samples grouped by source latitude avoid repeated band cache churn',async()=>{
 const calls=[],runtime=api.createAnalyticGlobeRaster({verifyCell:()=>true,rootHash:()=>sha,loadCell:async a=>{calls.push(key(a));return {address:a,schemaVersion:1,sha256:sha,payload:{kind:'uniform'}};},queryCanonicalCell:c=>({kind:'face',face:c.address.y+1,faces:[c.address.y+1]}),maxCells:1,rowsPerYield:1});
 const view={geographicBounds:()=>[0,-3,1,7],screenToGeo:([x])=>[.5,Math.floor(x)%2?6:-2]};
 const frame=await runtime.prepareViewport(view,{width:6,height:1});
 assert.equal(frame.status,'ready');assert.equal(calls.length,2);assert.deepEqual([...frame.slots].map(i=>frame.samples[i].face),[23,25,23,25,23,25]);
});

test('display fallback loads one bounded sampler per root while pick uses canonical source',async()=>{
 const calls=[],runtime=api.createAnalyticGlobeRaster({verifyCell:()=>true,rootHash:()=>sha,loadCell:async a=>{calls.push('pick');return {address:a,schemaVersion:1,sha256:sha,payload:{kind:'uniform'}};},queryCanonicalCell:()=>({kind:'face',face:1,faces:[1]}),loadDisplaySampler:async a=>{calls.push('display:'+a.x);return()=>({kind:'face',face:1,faces:[1]})}});
 const view={geographicBounds:()=>[0,0,1,1],screenToGeo:()=>[.5,.5]};
 const frame=await runtime.prepareViewport(view,{width:8,height:4});assert.equal(frame.status,'ready');assert.deepEqual(calls,['display:45']);assert.equal(frame.samples[frame.slots[0]].face,1);
 const hit=await runtime.pick([.5,.5],{coordinate:true,day:'2020',histories:new Map([[1,[{from:'1900',to:'2099',ids:['A']}]]]),paintById:new Map([['A',{rgba:[1,2,3,255]}]])});
 assert.equal(hit.status,'ready');assert.deepEqual(calls,['display:45','pick']);
});
