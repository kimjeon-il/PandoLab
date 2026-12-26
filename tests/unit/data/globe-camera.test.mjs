import test from 'node:test';

test('camera persistence receives only the latest settled, accepted pose',async()=>{
  const {createGlobeNavigationFrame}=await import('../../../src/rendering/globe-navigation-frame.js');
  const origin={view:{center:[15,12],zoom:2,bearing:0,pitch:0,roll:0}};
  const moved={view:{...origin.view,center:[5,12]}};
  const focused={view:{...moved.view,center:[127,36],zoom:5}};
  const writes=[];
  const navigation=createGlobeNavigationFrame({onSettledCamera:view=>writes.push(view)});
  navigation.reset(origin);
  navigation.publishSettledCamera(origin);
  navigation.request(moved,{gesture:true});
  navigation.publishSettledCamera(origin);
  navigation.accept(moved);
  navigation.publishSettledCamera(moved,{moving:true});
  assert.deepEqual(writes,[]);
  navigation.publishSettledCamera(moved);
  navigation.publishSettledCamera({view:{...moved.view,center:[5,12]}});
  navigation.request(focused);
  navigation.publishSettledCamera(moved);
  assert.deepEqual(writes,[moved.view]);
  navigation.accept(focused);
  navigation.publishSettledCamera(focused);
  assert.deepEqual(writes,[moved.view,focused.view]);
});
import assert from 'node:assert/strict';
import {createGlobeCamera, globeVector} from '../../../src/rendering/globe-camera.js';
import {createGlobeViewerInput} from '../../../src/map/globe-viewer-input.js';
import {globeFeatureBounds} from '../../../src/geometry/coordinate-bounds.js';

const viewport = { width: 900, height: 650 };
const view = { center: [179, 25], zoom: 2, bearing: 18, pitch: 15, roll: 2 };
const close = (actual, expected, tolerance = 1e-6) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < tolerance,
    `${value} differs from ${expected[index]}`));
};

test('feature focus keeps dateline paths together and preserves a full longitude ring', () => {
  const crossing = {type:'LineString',coordinates:[[179,2],[-179,3]]};
  const points = {type:'MultiPoint',coordinates:[[178,-1],[-178,5]]};
  const group = {type:'GeometryCollection',geometries:[crossing,points]};
  assert.deepEqual(globeFeatureBounds({type:'FeatureCollection',features:[{type:'Feature',geometry:group}]}),[[178,-1],[-178,5]]);
  assert.deepEqual(globeFeatureBounds({type:'LineString',coordinates:[[10,0],[150,1],[-70,2]]}),[[10,0],[-70,2]]);
  assert.deepEqual(globeFeatureBounds({type:'Polygon',coordinates:[[[-180,75],[-60,75],[60,75],[180,75],[-180,75]]]}),[[-180,75],[180,75]]);
  assert.equal(globeFeatureBounds({type:'GeometryCollection',geometries:[]}),null);
});

test('a saved camera round-trips CSS coordinates across the date line and rejects the far side', () => {
  const camera = createGlobeCamera(view, viewport);
  close(camera.projectVisibleCoordinate(view.center), [450, 325]);
  const coordinate = [-176, 26];
  close(camera.screenToGeo(camera.projectVisibleCoordinate(coordinate)), coordinate);
  assert.equal(camera.projectVisibleCoordinate([-1, -25]), null);
  assert.equal(camera.screenToGeo([-1, 200]), null);
  assert.equal(camera.screenToGeo([0, 0]), null);
  assert.deepEqual(camera.view.center, view.center);
});

test('pointer-centred zoom and drag retain a geographic anchor without flipping at a pole', () => {
  const camera = createGlobeCamera({ center: [10, 75], zoom: 2 }, viewport);
  const point = [480, 345];
  const coordinate = camera.screenToGeo(point);
  const zoomed = camera.zoomAt(point, 1);
  assert.equal(zoomed.view.zoom, 3);
  close(zoomed.projectVisibleCoordinate(coordinate), point, 0.1);
  const movedPoint = [490, 330];
  const moved = zoomed.drag(point, movedPoint);
  close(moved.projectVisibleCoordinate(coordinate), movedPoint, 0.1);
  const polar = createGlobeCamera({ center: [180, 90], zoom: 2 }, viewport);
  const movedFromPole = polar.drag([450, 325], [450, 420]);
  assert.ok(Math.abs(movedFromPole.view.center[1]) <= 90);
  assert.ok(movedFromPole.view.center.every(Number.isFinite));
});

test('country labels stay in front of the globe and give larger countries priority at overlapping anchors', async () => {
  const {orderGlobeLabels,placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const camera=createGlobeCamera({center:[0,0],zoom:4},viewport);
  const candidates=[
    {key:'small',coordinate:[0,0],area:.0002,groupAreaKm2:.0002*6371**2,groupWidthKm:200,width:90,height:45,lineMetrics:[[72,0,72]]},
    {key:'large',coordinate:[0,0],area:.013,groupAreaKm2:.013*6371**2,groupWidthKm:1000,width:90,height:45,lineMetrics:[[72,0,72]]},
    {key:'behind',coordinate:[180,0],area:.027,groupAreaKm2:.027*6371**2,groupWidthKm:1000,width:90,height:45,lineMetrics:[[72,0,72]]},
    {key:'clear',coordinate:[8,0],area:.0002,groupAreaKm2:.0002*6371**2,groupWidthKm:200,width:90,height:45,lineMetrics:[[72,0,72]]},
    {key:'competing city',place:true,coordinate:[0,0],priority:1000,width:110,height:45},
    {key:'city',place:true,coordinate:[-8,0],priority:500,width:110,height:45},
  ];
  const placed=placeGlobeLabels(orderGlobeLabels(candidates),camera,viewport,new Set());
  assert.deepEqual(placed.map(row=>row.key),['large','clear','competing city','city']);
  assert.ok(placed[0].bottom-placed[0].top>placed[1].bottom-placed[1].top);
  const firstPixels=15.3+5.85*2*Math.log2(.013*6371**2/250000)/14.5;
  assert.ok(Math.abs(placed[0].bottom-placed[0].top-45*firstPixels*2/56)<1e-9);
  assert.ok(Math.abs(placed[2].bottom-placed[2].top-45*12/56)<1e-9);
  assert.equal((placed[0].left+placed[0].right)/2,viewport.width/2);
});

test('the viewport bounds include visible locations across the date line and stay local at city zoom', () => {
  const camera=createGlobeCamera({...view,zoom:9},viewport);
  const [west,south,east,north]=camera.geographicBounds();
  assert.ok(east-west<4&&north-south<4);
  for(let y=25;y<viewport.height;y+=100)for(let x=25;x<viewport.width;x+=100){
    const [lon,lat]=camera.screenToGeo([x,y]);
    const unwrapped=lon+360*Math.round(((west+east)/2-lon)/360);
    assert.ok(unwrapped>=west&&unwrapped<=east&&lat>=south&&lat<=north);
  }
});

test('printed country type grows from fractional admission and remains visible past the viewport edge',async()=>{
 const {placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
 const {territorialLabelMetrics,placeLabelPixelSize}=await import('../../../src/rendering/label-layout.js');
 const country={key:'islands',coordinate:[0,0],area:1e-5,groupAreaKm2:405,groupWidthKm:300,width:280,height:56,lineMetrics:[[262,0,262]]};
 const {firstZoom}=territorialLabelMetrics(country);
 const camera=zoom=>({view:{zoom},frame:{eye:[2,0,0]},projectVisibleVector(_p,{allowOutsideViewport}){return allowOutsideViewport?[-6,64]:null;}});
 const at=zoom=>placeGlobeLabels([country],camera(zoom),{width:128,height:128},new Set())[0];
 assert.ok(firstZoom>3&&!Number.isInteger(firstZoom));
 assert.equal(at(firstZoom-.0001),undefined);
 const first=at(firstZoom+.0001),later=at(firstZoom+1.0001);
 assert.ok(first.left<0&&first.right>0);
 assert.ok(Math.abs(later.unit/first.unit-2)<1e-9);
 assert.equal(later.haloTexels,first.haloTexels);
 assert.equal(placeLabelPixelSize(9),2*placeLabelPixelSize(8));
});

test('a long country name waits for readable width and scales with the same shores on fractional zooms',async()=>{
 const {placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
 const name={key:'name',coordinate:[0,0],area:.006,groupAreaKm2:250000,groupWidthKm:160,
   width:254,height:160,lineMetrics:[[68,0,56],[236,-4,228]]};
 const at=(zoom,label=name)=>placeGlobeLabels([label],createGlobeCamera({center:[0,0],zoom},viewport),viewport,new Set(['name']))[0];
 const width=.5*160*512/(2*Math.PI*6371);
 const start=Math.log2((4*9.45+2*.53)/width);
 assert.equal(at(start-.0001),undefined);
 for(const step of [.0001,.5,1,4]){
   const row=at(start+step);
   assert.ok(Math.abs(row.unit*56-9.45*2**step)<1e-8);
   assert.ok(Math.abs((224+2*row.haloTexels)*row.unit-width*2**(start+step))<1e-8);
 }
 const shortStart=Math.log2((9.45+2*.53)/width);
 const short=at(shortStart,{...name,lineMetrics:[name.lineMetrics[0]]});
 assert.ok(Math.abs(short.unit*56-9.45)<1e-8);
 assert.ok(Math.abs((56+2*short.haloTexels)*short.unit-width*2**shortStart)<1e-8);
});

test('place labels can cover country strokes while place collisions remain independent',async()=>{
  const {placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const camera={view:{zoom:7},frame:{eye:[2,0,0]},projectVisibleCoordinate:([x])=>[64+x,64]};
  function glyph(solid){
    const pixels=new Uint8Array(56*56);
    for(let y=0;y<56;y++)for(let x=0;x<56;x++)if(solid||Math.abs(x-28)>10)pixels[56*y+x]=255;
    return {width:56,height:56,start:0,page:{stride:56,pixels}};
  }
  const common={width:56,height:56,coordinate:[0,0]};
  const name={...common,key:'name',area:.001,groupAreaKm2:10000,groupWidthKm:200,lineMetrics:[[38,0,38]],inkRun:glyph(false)};
  const city={...common,key:'center',place:true,inkRun:glyph(true)};
  const overStroke={...city,key:'overStroke',coordinate:[48,0]};
  const duplicate={...city,key:'duplicate'};
  const placed=placeGlobeLabels([name,city,overStroke,duplicate],camera,{width:128,height:128},new Set());
  assert.deepEqual(placed.map(row=>row.key),['name','center','overStroke']);
});

test('detail tiers preserve the reference layout and prefer a ready sharper tier',async()=>{
 const {globeLabelDetailTiers,globeLabelTargetTier,globeLabelRunOrder}=await import('../../../src/rendering/three-globe-labels.js');
 const tiers=globeLabelDetailTiers({width:600,height:72},2048);
 assert.deepEqual(tiers,[1,2,3]);
 assert.equal(globeLabelTargetTier(tiers,1.25),2);
 assert.equal(globeLabelTargetTier(tiers,2.5),3);
 assert.deepEqual(globeLabelRunOrder(tiers,2),[2,3,1]);
 assert.deepEqual(globeLabelRunOrder(tiers,3),[3,2,1]);
});

test('label collision grid keeps the retained gap rule across cell boundaries', async () => {
  const {placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const camera={view:{zoom:4},frame:{eye:[2,2,0]},projectVisibleCoordinate:([x])=>[x,64]};
  const base={place:true,width:56,height:56};
  const candidates=[
    {...base,key:'first',coordinate:[57,0]},
    {...base,key:'overlap-gap',coordinate:[70,0]},
    {...base,key:'clear',coordinate:[90,0]},
  ];
  const ordinary=placeGlobeLabels(candidates,camera,{width:128,height:128},new Set());
  assert.deepEqual(ordinary.map(row=>row.key),['first','clear']);
  const retained=placeGlobeLabels(candidates,camera,{width:128,height:128},new Set(['overlap-gap']));
  assert.deepEqual(retained.map(row=>row.key),['first','overlap-gap','clear']);
});

test('atlas compaction repacks live runs without mixing place and country pages', async () => {
  const {planGlobeAtlasPages}=await import('../../../src/rendering/three-globe-labels.js');
  const run=(place,width,height)=>({page:{place},width,height});
  const plan=planGlobeAtlasPages([run(false,40,32),run(false,24,32),run(true,64,32)],64);
  assert.equal(plan.length,2);
  assert.deepEqual(plan[0].placements.map(row=>[row.x,row.y]),[[0,0],[40,0]]);
  assert.equal(plan[1].place,true);
  assert.equal(planGlobeAtlasPages([run(false,65,20)],64),null);
});

test('range culling preserves visible date-line and polar bounds and stroke padding', async () => {
  const {createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const pointBounds=coordinate=>{const v=globeVector(coordinate);return [...v,...v];};
  const viewport={width:800,height:600};
  const dateLine=createGlobeCamera({center:[179.9,0],zoom:5},viewport);
  const visible=createGlobeRangeCuller(dateLine.frame,800,600);
  assert.equal(visible(pointBounds([-179.9,0])),true);
  assert.equal(visible(pointBounds([0,0])),false);
  const polar=createGlobeCamera({center:[0,89.9],zoom:5},viewport);
  assert.equal(createGlobeRangeCuller(polar.frame,800,600)(pointBounds([180,89.9])),true);
  const frame={eye:[2,0,0],right:[0,1,0],up:[0,0,1],forward:[-1,0,0],focal:100,center:[50,50]};
  const edge=[1,.55,0,1,.55,0];
  assert.equal(createGlobeRangeCuller(frame,100,100)(edge),false);
  assert.equal(createGlobeRangeCuller(frame,100,100,6)(edge),true);
  // A large triangle/chord can cross the viewport even when its vertices
  // fall outside. The conservative bound must survive.
  assert.equal(createGlobeRangeCuller(frame,100,100)([.8,-.8,-.1,1,.8,.1]),true);
});


test('label spatial selection preserves priority across the date line and defers off-screen measurements',async()=>{
  const {createGlobeLabelSpatialIndex,orderGlobeLabels,placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
  const {createGlobeRangeCuller}=await import('../../../src/rendering/globe-spatial-partition.js');
  const camera=createGlobeCamera({center:[179.9,0],zoom:5},viewport);
  const rows=orderGlobeLabels([
    {key:'near-city',place:true,priority:10,coordinate:[-179.9,0]},
    {key:'far-country',area:.01,groupAreaKm2:.01*6371**2,groupWidthKm:1000,coordinate:[0,0]},
    {key:'hidden',area:.1,groupAreaKm2:.1*6371**2,groupWidthKm:1000,coordinate:[179.9,0],visible:false},
    {key:'near-country',area:.01,groupAreaKm2:.01*6371**2,groupWidthKm:1000,coordinate:[179.9,0]},
  ]);
  const index=createGlobeLabelSpatialIndex(rows),visible=index.query(createGlobeRangeCuller(camera.frame,viewport.width,viewport.height));
  assert.deepEqual(visible.map(row=>row.key),['near-country','near-city']);
  assert.ok(visible.every(row=>Array.isArray(row.vector)));
  const measured=[];
  placeGlobeLabels(visible,camera,viewport,new Set(),null,row=>{measured.push(row.key);return {width:56,height:56,lineMetrics:[[38,0,38]]};});
  assert.ok(measured.includes('near-country'));assert.ok(!measured.includes('far-country'));assert.ok(!measured.includes('hidden'));
});

test('label dirty rectangles merge adjacent updates and dynamic batches shrink without losing rows',async()=>{
  const {mergeLabelTextureRects,labelInstanceCapacity}=await import('../../../src/rendering/three-globe-labels.js');
  assert.deepEqual(mergeLabelTextureRects([
    {x:0,y:4,width:2,height:1},{x:0,y:5,width:2,height:2},{x:20,y:30,width:10,height:10},
  ]),[{x:0,y:4,width:2,height:3},{x:20,y:30,width:10,height:10}]);
  assert.equal(labelInstanceCapacity(0,5,2048),16);
  assert.equal(labelInstanceCapacity(1024,350,2048),1024);
  assert.equal(labelInstanceCapacity(1024,200,2048),256);
  assert.equal(labelInstanceCapacity(0,1500,1500),1500);
});


test('SDF transform consumes a single-channel mask and preserves signed distances',async()=>{
 const {distanceMask}=await import('../../../src/rendering/globe-label-sdf.js');
 const mask=Uint8Array.of(0,0,0,0,255,0,0,0,0);
 const field=distanceMask(mask,3,3,7);
 assert.equal(field.length,9);
 assert.ok(field[4]>127);assert.ok(field[0]<127);
 assert.equal(field[1],field[3]);assert.equal(field[5],field[7]);
 // At high zoom an eight-direction approximation makes round halos faceted.
 const dot=new Uint8Array(11*11);dot[60]=255;
 const ring=distanceMask(dot,11,11,7);
 assert.equal(ring[60+5],ring[60+3+4*11]);
});

test('label worker retries the same font after a transient failure and caches a verified mismatch',async t=>{
  let attempts=0,clock=0,reply;
  const scope={fonts:new Set(),AbortController,postMessage:msg=>reply(msg)};
  const context={textAlign:'left',textBaseline:'alphabetic',measureText(){return {
    width:1,actualBoundingBoxLeft:this.textAlign==='center'?0.5:0,actualBoundingBoxAscent:this.textBaseline==='middle'?0.5:1,
  };},clearRect(){},fillText(){},getImageData:()=>({data:new Uint8Array(4)})};
  class Font {async load(){if(++attempts===1)throw Error('offline');return this;}}
  class Canvas {getContext(){return context;}}
  for(const [key,value] of Object.entries({self:scope,FontFace:Font,OffscreenCanvas:Canvas})){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{if(before)Object.defineProperty(globalThis,key,before);else delete globalThis[key];});
  }
  t.mock.method(performance,'now',()=>clock);
  await import('../../../src/rendering/workers/globe-label-sdf-worker.js');
  const row={key:'one',font:'test',width:1,height:1,lines:['A'],lineMetrics:[[1,0,null,1,null]],outlineRange:1};
  async function request(fontUrl,pixel=0,rows=[row]){
    const response=new Promise(resolve=>{reply=resolve;});
    scope.onmessage({data:{rpc:'pandolab-worker-rpc',protocolVersion:1,type:'request',requestId:1,
      operation:'globe.label-sdf',payload:{fontUrl,rows,probes:[{...row,mask:Uint8Array.of(pixel)}]}}});
    const msg=await response;assert.equal(msg.ok,true,msg.error?.message);return msg.result[0];
  }
  const url='https://fixture.test/font';
  assert.equal((await request(url)).workerRasterCompatible,null);
  assert.equal((await request(url)).workerRasterCompatible,null);
  assert.ok((await request(url,0,[{...row,mask:Uint8Array.of(0)}])).pixels);
  assert.equal(attempts,1);
  clock+=60_000;
  assert.ok((await request(url)).pixels);assert.equal(attempts,2);
  assert.equal((await request(url,0,[{...row,lineMetrics:[[2,null,null,null,null]]}])).workerRasterCompatible,true);
  assert.equal((await request(url+'2',127)).workerRasterCompatible,false);
  clock+=60_000;
  assert.equal((await request(url+'2',127)).workerRasterCompatible,false);
  assert.equal(attempts,3);
});

test('SDF retains coverage on both sides of a fractional glyph edge',async()=>{
 const {distanceMask}=await import('../../../src/rendering/globe-label-sdf.js');
 const edge=Uint8Array.of(0,32,96,127,128,159,223,255);
 const sdf=distanceMask(edge,edge.length,1,10);
 assert.deepEqual([...sdf.slice(3,5)],[127,128]);
 assert.ok(sdf.every((value,i)=>i===0||sdf[i-1]<value));
 const binary=distanceMask(edge.map(value=>value<128?0:255),edge.length,1,10);
 assert.notDeepEqual(sdf,binary);
});

test('label Worker probes are omitted only after that worker verifies the font', async () => {
 const {createGlobeLabelSdfTasks}=await import('../../../src/rendering/globe-label-sdf-tasks.js');
 const sent=[],fail=Error('Worker stopped');
 let workerCount=0;
 const tasks=createGlobeLabelSdfTasks({createWorker:()=>{
  const identity=++workerCount;
  return {terminate(){},postMessage(message){
   sent.push([identity,message.payload.fontUrl,!!message.payload.probes]);
   if(sent.length===4)throw fail;
   const result=[{workerRasterCompatible:sent.length===1?null:true}];
   queueMicrotask(()=>this.onmessage({data:{...message,type:'result',ok:true,result}}));
  }};
 }});
 const options={fontUrl:'fixture-font',probes:[{mask:Uint8Array.of(0)}]};
 try{
  for(let i=0;i<3;i++)await tasks.run([{}],null,options);
  await assert.rejects(tasks.run([{}],null,options));
  await tasks.run([{}],null,options);
  assert.deepEqual(sent,[
   [1,'fixture-font',true],[1,'fixture-font',true],[1,'fixture-font',false],
   [1,'fixture-font',false],[2,'fixture-font',true],
  ]);
 }finally{tasks.dispose();}
});

test('single-channel hydro upload rectangles merge only compatible changed slots',async()=>{
 const {globeHydroTextureRects}=await import('../../../src/rendering/three-globe-surface.js');
 assert.deepEqual(globeHydroTextureRects(new Set([1,2,5,6,11]),4),[
  {x:1,y:0,width:2,height:2},{x:3,y:2,width:1,height:1},
 ]);
});


test('accepted map camera state is published before temporal presentation listeners',async()=>{
 const {createMapPresentationSession}=await import('../../../src/rendering/map-presentation-session.js');
 const order=[],session=createMapPresentationSession({
  getGeneration:()=>1,getContextRevision:()=>0,isDisposed:()=>false,
  getReadiness:()=>({mapReady:true}),invalidateFrame:()=>{},
  isProjectBlocked:()=>false,isRecoveryFrameAdmissible:()=>true,waitForCanonicalFrame:()=>Promise.resolve(true),
 });
 const token=session.beginTemporalViewTransition(()=>true,()=>order.push('presented'));
 assert.equal(session.acceptTemporalCountrySource(token,'world'),true);
 session.admitTemporalViewTransition(token);
 const frame={frameId:1,projectGeneration:1};
 session.markTemporalFrame(frame);
 assert.equal(session.commitVisualFrame(frame,()=>order.push('published-camera')),true);
 assert.deepEqual(order,['published-camera','presented']);
 session.dispose();
});

test('a superseded timeline frame cannot admit content or leave an old waiter active',async()=>{
 const {createMapPresentationSession}=await import('../../../src/rendering/map-presentation-session.js');
 const session=createMapPresentationSession({
  getGeneration:()=>1,getContextRevision:()=>0,isDisposed:()=>false,
  getReadiness:()=>({mapReady:true}),invalidateFrame(){},isProjectBlocked:()=>false,
  isRecoveryFrameAdmissible:()=>true,
 });
 try {
  const old=session.beginTemporalViewTransition();
  const waiting=session.waitForTemporalPresentation(old);
  const next=session.beginTemporalViewTransition();
  assert.equal(await waiting,false);
  assert.equal(session.acceptTemporalCountrySource(old,'old'),false);
  assert.equal(session.acceptTemporalCountrySource(next,'new'),true);
  assert.equal(session.admitTemporalViewTransition(next),true);
  assert.equal(session.countrySourceAdmitted('old'),false);
  assert.equal(session.countrySourceAdmitted('new'),true);
 }finally{session.dispose();}
});

test('a failed date restore keeps publication closed until a fresh request',async()=>{
 const {createMapPresentationSession}=await import('../../../src/rendering/map-presentation-session.js');
 const session=createMapPresentationSession({
  getGeneration:()=>1,getContextRevision:()=>0,isDisposed:()=>false,
  getReadiness:()=>({mapReady:true}),invalidateFrame(){},isProjectBlocked:()=>false,
  isRecoveryFrameAdmissible:()=>true,
 });
 try {
  const failed=session.beginTemporalViewTransition();
  const waiting=session.waitForTemporalPresentation(failed);
  assert.equal(session.holdFailedTemporalViewTransition(failed,Error('restore unavailable')),true);
  await assert.rejects(waiting,/restore unavailable/);
  assert.equal(session.canPresentVisualFrame({frameId:1,projectGeneration:1}),false);
  assert.equal(session.countrySourceAdmitted('unrestored'),false);
  const retry=session.beginTemporalViewTransition();
  assert.equal(session.holdFailedTemporalViewTransition(failed,Error('stale')),false);
  assert.equal(session.acceptTemporalCountrySource(retry,'restored'),true);
  assert.equal(session.admitTemporalViewTransition(retry),true);
  const frame={frameId:2,projectGeneration:1};
  session.markTemporalFrame(frame);
  assert.equal(session.commitVisualFrame(frame),true);
 }finally{session.dispose();}
});

test('country labels follow active parents through independence and back',async()=>{
 const {createGlobeLabelContent}=await import('../../../src/rendering/globe-label-content.js');
 const {createGlobeTemporalPresentation}=await import('../../../src/rendering/globe-temporal-presentation.js');
 const timeline=createGlobeTemporalPresentation();
 const refs=['republic','union'].map(id=>({id,key:id}));
 const state={layerVisibility:{labels:false},labelSettings:{}};
 const labels=createGlobeLabelContent({state,refs,labelsBySlot:refs.map(()=>({coordinate:[0,0]})),
  territorialName:row=>row.properties.name,readPreferences:()=>({labels:{place:{showNativeNames:true}}}),
  objectRefVisible:()=>true,isLayerItemVisible:()=>true});
 const republic={id:'republic',properties:{entityKind:'general',name:'Republic',parentId:'union',metadata:{nativeName:'Local'}}};
 const union={id:'union',properties:{entityKind:'general',name:'Union'}};
 let shown;
 const surface={labels:{setCandidateGroups(countries){shown=countries.map(item=>item.lines);}}};
 function display(month,rows){
  state.timelineCursor=month;
  const delta=timeline.advance(rows,month);
  refs.forEach(({id},i)=>{if(delta.dirtyIds.has(id))labels.markCountrySlot(i);});
  const features=new Map(rows.map(row=>[row.id,row]));
  labels.update({surface,view:{zoom:6},features,activeSlots:new Set(rows.keys()),fontReady:true});
  return shown;
 }
 assert.deepEqual(display('1985-12',[republic,union]),[['Union']]);
 assert.deepEqual(display('1992-12',[republic]),[['Republic','Local']]);
 assert.deepEqual(display('1985-12',[republic,union]),[['Union']]);
});

test('city symbols survive a middle insertion and removal while panning',async()=>{
 const {createGlobeLabelContent}=await import('../../../src/rendering/globe-label-content.js');
 const [a,b,c]=['alpha','beta','gamma'].map(id=>({source:{id,kind:'city'},coordinate:[0,0],rows:[{text:id}]}));
 let rows,shown;
 const state={layerVisibility:{labels:true},labelSettings:{}};
 const labels=createGlobeLabelContent({state,objectRefVisible:()=>true,placeLabelCandidates:()=>({rows})});
 const surface={labels:{setCandidateGroups(_,places){shown=places;}}};
 function pan(next){
  rows=next;
  const camera={geographicBounds:()=>[-5,-5,5,5]},view={zoom:8};
  labels.refreshView({camera,view,limit:256});
  labels.update({surface,camera,view,fontReady:true,activeSlots:new Set(),limit:256});
  return shown;
 }
 const first=pan([a,c]);
 const expanded=pan([a,b,c]);
 assert.deepEqual(expanded.map(row=>row.ref.id),['alpha','beta','gamma']);
 assert.equal(expanded[2],first[1]);
 assert.deepEqual(pan([a,c]),first);
});

test('map label content uses the actual candidate limit and the certified capital month', async () => {
 const {createGlobeLabelContent}=await import('../../../src/rendering/globe-label-content.js');
 const {createTerritorialLabels}=await import('../../../src/rendering/territorial-labels.js');
 const labelPresentation=await import('../../../src/rendering/label-layout.js');
 const {rankPlaceLabelCandidates,selectPlaceLabelCandidates}=labelPresentation;
 const {normalizePlace}=await import('../../../src/document/place-contract.js');
 const {createTerritorialEntityRepository}=await import('../../../src/document/territorial-entity-repository.js');
 const source=normalizePlace({source:'fixture',sourceId:'seat',kind:'city',name:'수도',coordinates:[0,0],minZoom:1,priority:20,capitalPeriods:[
  {countryId:'fixture',role:'joint',fromMonth:'1922-03',untilMonthExclusive:'1922-04'},
  {countryId:'fixture',role:'temporary',fromDate:'1922-02-28',untilDateExclusive:'1922-04-30'},
  {countryId:'fixture-history',role:'secondary',fromMonth:'1922-02',untilYear:1923},
  {countryId:'parent',role:'joint',fromMonth:'1922-03',untilMonthExclusive:'1922-04'},
 ].map(period=>({...period,source:'Fixture record'}))});
 const state={labels:[source],layerVisibility:{labels:true},labelSettings:{},timelineCursor:'1922-01'};
 const entity=(id,parentId='',sourceEntityIds=[])=>({id,properties:{entityKind:'general',parentId,metadata:{historicalTimeline:{sourceEntityIds}}}});
 const independent=[entity('fixture','',['fixture-history']),entity('parent')];
 let entities=independent;
 const entityRepository=createTerritorialEntityRepository({getEntities:()=>entities});
 const territory=createTerritorialLabels();
 territory.connect({projectState:{state},labelPresentation,territorialModel:{entityRepository},
  domains:{selectionDomain:{snapshot:()=>({selection:{items:[]}})}},
  preferences:{userPreferences:{labels:{place:{showNativeNames:false}}}},
  rendering:{mapRenderer:{labelZoomVisibility:()=>({places:true})}},
  platform:{runtimeAssetUrl:path=>new URL(path,'https://fixture.invalid/assets/')}});
 territory.initializePlaceRuntime();
 territory.setProjectSource('project');
 const months=[],limits=[];
 const labels=createGlobeLabelContent({state,refs:[],labelsBySlot:[],objectRefVisible:()=>true,
  placeLabelCandidates(options){limits.push(options.limit);return territory.placeLabelCandidates(options);}});
 const surface={labels:{setCandidateGroups(_countries,places){months.push(places[0].marker);}}};
 const camera={geographicBounds:()=>[-20,-20,20,20]},view={zoom:4};
 for (const [month,limit] of [['1922-01',120],['1922-02',120],['1922-03',120],['1922-04',90]]) {
  state.timelineCursor=month;
  labels.invalidate({countries:false});
  labels.refreshView({camera,view,limit});
  labels.update({surface,camera,view,fontReady:true,activeSlots:new Set(),limit});
 }
 const marker=()=>territory.placeLabelCandidates({zoom:4,geographicBounds:camera.geographicBounds(),limit:90,reuseViewport:true}).rows[0].marker;
 entities=[entity('fixture','parent',['fixture-history']),entity('parent')];
 assert.equal(marker(),'city');
 state.timelineCursor='1922-03';
 assert.equal(marker(),'capital'); // also the parent state's joint capital
 state.timelineCursor='1922-04';
 entities=[entity('parent')];
 assert.equal(marker(),'city');
 entities=independent;
 assert.equal(marker(),'secondary');
 territory.disposePlaces();
 assert.deepEqual(months,['city','temporary','capital','secondary']);
 assert.deepEqual(limits,[120,120,120,90]);
 const sample=[
  {key:'standby',priority:100,coordinate:[15,0]},
  {key:'preferred',priority:40,coordinate:[0,0]},
  {key:'crowded',priority:30,coordinate:[1,0]},
  {key:'outside',priority:200,coordinate:[40,0]},
 ];
 assert.deepEqual(selectPlaceLabelCandidates(rankPlaceLabelCandidates(sample),1,[-10,-10,10,10],[-20,-20,20,20]).map(row=>row.key),['preferred','standby']);
});

test('capital priority survives candidate limits and collisions while the symbol scales with its label',async()=>{
 const {rankPlaceLabelCandidates,placeLabelPixelSize}=await import('../../../src/rendering/label-layout.js');
 const {orderGlobeLabels,placeGlobeLabels}=await import('../../../src/rendering/three-globe-labels.js');
 const rows=['city','secondary','temporary','capital','city'].map((marker,i)=>({
  place:true,marker,key:String(i),priority:90-i,selected:i===4,coordinate:[0,0],
  width:110,height:89,anchorX:9,anchorY:44.5,
 }));
 const expected=['4','3','2','1','0'];
 assert.deepEqual(rankPlaceLabelCandidates([...rows]).map(r=>r.key),expected);
 const ordered=orderGlobeLabels(rows);
 assert.deepEqual(ordered.map(r=>r.key),expected);
 for(const zoom of [3.5,4,8,8.5,9,10,22]){
  const camera=createGlobeCamera({...view,center:[0,0],zoom},viewport);
  const scale=placeLabelPixelSize(zoom)/17;
  for(const [index,diameter] of [6,14,12,11,6].entries()){
   const placed=placeGlobeLabels(ordered.slice(index),camera,viewport,new Set());
   assert.deepEqual(placed.map(r=>r.key),[expected[index]]);
   const [row]=placed;
   close([row.markerX,row.markerY,2*row.radii[0],row.markerHalo],[450,325,diameter*scale,scale]);
   close([row.textLeft+row.unit*(row.anchorX-row.haloTexels)-row.markerX-row.radii[0]-row.markerHalo],[3*scale]);
   const extent=row.radii[0]+row.markerHalo;
   assert.ok(row.left<=row.markerX-extent&&row.right>=row.markerX+extent);
   assert.ok(row.top<=row.markerY-extent&&row.bottom>=row.markerY+extent);
  }
 }
 // The symbol can remain visible while the entire text leaves the screen.
 const edgeCamera={view:{zoom:10},frame:{eye:[2,0,0]},projectVisibleVector:()=>[viewport.width+10,325]};
 const [edge]=placeGlobeLabels([ordered[1]],edgeCamera,viewport,new Set());
 assert.ok(edge.left<viewport.width&&edge.textStart>viewport.width);
});

test('globe gesture owner publishes one movement lifecycle for an explicit pan', () => {
  const events = [], controller = new AbortController();
  let camera = {frame:{center:[10,20]},drag(from,to){events.push(['drag',from,to]);return this;}};
  const input = createGlobeViewerInput({
    getCamera:()=>camera,getViewport:()=>viewport,setCamera:value=>{camera=value;},
    invalidate:()=>{},beforeMovement:()=>events.push('before'),
    onMovementStart:()=>events.push('start'),onMovementEnd:()=>events.push('end'),
    signal:controller.signal,
  });
  const offStart=input.subscribeInput('movestart',()=>events.push(['movestart',input.isMoving()]));
  input.subscribeInput('moveend',()=>events.push(['moveend',input.isMoving()]));
  assert.equal(input.panBy(3,-4),true);
  assert.deepEqual(events,['before',['movestart',true],'start',['drag',[10,20],[13,16]],['moveend',false],'end']);
  assert.equal(input.isMoving(),false);
  offStart();
  camera=null;
  assert.equal(input.panBy(1,1),false);
  controller.abort();
  input.dispose();
});

test('pointer gestures settle on elapsed time even after a long deferred render',t=>{
 const oldMatchMedia=Object.getOwnPropertyDescriptor(globalThis,'matchMedia');
 Object.defineProperty(globalThis,'matchMedia',{configurable:true,writable:true,value:()=>({matches:false})});
 t.after(()=>{if(oldMatchMedia)Object.defineProperty(globalThis,'matchMedia',oldMatchMedia);else delete globalThis.matchMedia;});
 let now=1000;
 t.mock.method(performance,'now',()=>now);
 const events=[],handlers=new Map(),controller=new AbortController();
 let current={frame:{center:[450,325]},drag(from,to){events.push(['drag',from,to]);return this;}};
 const input=createGlobeViewerInput({
  getCamera:()=>current,getViewport:()=>viewport,setCamera:value=>{current=value;},
  invalidate:()=>{},beforeMovement:()=>{},onMovementStart:()=>{},onMovementEnd:()=>{},
  signal:controller.signal,
 });
 t.after(()=>{controller.abort();input.dispose();});
 input.subscribeInput('movestart',()=>events.push('start'));
 input.subscribeInput('moveend',()=>events.push('end'));
 input.subscribeInput('click',()=>events.push('click'));
 input.attach({addEventListener(type,callback){handlers.set(type,callback);},
  getBoundingClientRect:()=>({left:0,top:0}),setPointerCapture(){}});
 const send=(type,x,y)=>handlers.get(type)({type,pointerId:1,button:0,clientX:x,clientY:y});
 send('pointerdown',450,325);
 now+=16;send('pointermove',466,325);
 now+=16;send('pointermove',482,325);
 now+=1;send('pointerup',482,325);
 assert.equal(input.isMoving(),true);
 now+=32;input.advanceInertia();
 assert.equal(input.isMoving(),true);
 now+=2000;input.advanceInertia();
 assert.equal(input.isMoving(),false);
 assert.deepEqual(events.filter(row=>typeof row==='string'),['start','end']);
 send('pointerdown',450,325);
 now+=16;send('pointermove',470,325);
 send('pointercancel',470,325);
 assert.equal(input.isMoving(),false);
 assert.deepEqual(events.filter(row=>typeof row==='string'),['start','end','start','end']);
 send('pointerdown',450,325);send('pointerup',450,325);
 assert.deepEqual(events.filter(row=>typeof row==='string'),['start','end','start','end','click']);
});

test('moving label layout reprojects the prior winners without another spatial scan or text measurement',async()=>{
  const {createGlobeLabelLayoutCadence,orderGlobeLabels,GLOBE_MOTION_LABEL_LAYOUT_MS}=await import('../../../src/rendering/three-globe-labels.js');
  const rows=orderGlobeLabels([
    {key:'country',atlasKey:'country',coordinate:[0,0],area:.01,groupAreaKm2:.01*6371**2,groupWidthKm:1000,width:90,height:45,lineMetrics:[[72,0,72]],ref:{key:'country'}},
    {key:'small',atlasKey:'small',coordinate:[0,0],area:.001,groupAreaKm2:.001*6371**2,groupWidthKm:200,width:90,height:45,lineMetrics:[[72,0,72]]},
    {key:'city',atlasKey:'city',place:true,priority:2,coordinate:[5,0],width:56,height:56,ref:{key:'city'}},
    {key:'hidden',atlasKey:'hidden',place:true,priority:1,coordinate:[180,0],width:56,height:56},
  ]);
  let time=0,scans=0,measures=0;
  const cadence=createGlobeLabelLayoutCadence({now:()=>time});
  const cameraAt=lon=>createGlobeCamera({center:[lon,0],zoom:4},viewport);
  const args={width:viewport.width,height:viewport.height,revision:1,candidateLimit:768,moving:true,
    totalCandidates:rows.length,readVisible:()=>{scans++;return rows;},ready:()=>true,
    measureLabel:row=>{measures++;return row;},previous:new Set()};
  const a=cadence.update({...args,camera:cameraAt(0)});
  assert.deepEqual(a.layout.map(row=>row.key),['country','city']);
  const measured=measures;
  time=16;
  const b=cadence.update({...args,camera:cameraAt(.3),previous:new Set(['country','city'])});
  assert.equal(b.stats.layoutMode,'reproject');
  assert.equal(scans,1);assert.equal(measures,measured);
  assert.equal(b.stats.projectedCandidates,2);assert.equal(b.stats.candidateChecksSaved,2);
  assert.notEqual(b.layout[0].left,a.layout[0].left);
  assert.equal(b.layout[0].left+b.layout[0].right,2*cameraAt(.3).projectVisibleCoordinate([0,0])[0]);
  assert.notEqual(b.hitGrid.cells,a.hitGrid.cells,'published pick snapshots retain their own grid');
  time=GLOBE_MOTION_LABEL_LAYOUT_MS+100;
  assert.equal(cadence.update({...args,camera:cameraAt(.6)}).stats.layoutMode,'reproject','slow GPU frames must still reuse the measured winners');
  assert.equal(scans,1);
  time+=100;
  assert.equal(cadence.update({...args,camera:cameraAt(.9)}).stats.layoutMode,'full','the bounded accepted-frame cadence still refreshes new labels');
  assert.equal(scans,2);
  time+=10;
  assert.equal(cadence.update({...args,camera:cameraAt(25)}).stats.layoutMode,'full','a large camera displacement admits new labels immediately');
});
test('moving label reuse checks current overlap, zoom visibility, atlas availability and screen clipping',async()=>{
  const {createGlobeLabelLayoutCadence}=await import('../../../src/rendering/three-globe-labels.js');
  const candidates=[
    {key:'a',atlasKey:'a',place:true,coordinate:[0,0],width:56,height:56,maxZoom:4.1},
    {key:'b',atlasKey:'b',place:true,coordinate:[1,0],width:56,height:56},
    {key:'c',atlasKey:'c',place:true,coordinate:[2,0],width:56,height:56},
    {key:'d',atlasKey:'d',place:true,coordinate:[3,0],width:56,height:56},
  ];
  let time=0,scans=0;
  const cadence=createGlobeLabelLayoutCadence({now:()=>time});
  const fake=(zoom,positions)=>({view:{zoom},frame:{eye:[2,0,0]},projectVisibleCoordinate:([lon])=>[positions[lon],64]});
  const args={width:128,height:128,revision:1,moving:true,totalCandidates:4,readVisible:()=>{scans++;return candidates;},
    ready:()=>true,measureLabel:row=>row,previous:new Set()};
  const first=cadence.update({...args,camera:fake(4,[16,48,80,112])});
  assert.equal(first.layout.length,4);
  time=16;
  const next=cadence.update({...args,camera:fake(4.15,[16,48,53,1]),ready:key=>key!=='c'});
  assert.equal(next.stats.layoutMode,'reproject');
  assert.deepEqual(next.layout.map(row=>row.key),['b']);
  assert.equal(scans,1);
  time=32;
  const restored=cadence.update({...args,camera:fake(4,[16,48,80,112])});
  assert.deepEqual(restored.layout.map(row=>row.key),['a','b','c','d'],'temporary suppression does not shrink the seed');
  const collision=cadence.update({...args,camera:fake(4,[16,48,53,112])});
  assert.deepEqual(collision.layout.map(row=>row.key),['a','b','d']);
});
test('label content, viewport, zoom band, quality and settled frames force an immediate full layout',async()=>{
  const {createGlobeLabelLayoutCadence}=await import('../../../src/rendering/three-globe-labels.js');
  const cadence=createGlobeLabelLayoutCadence({now:()=>1});
  const pose=zoom=>createGlobeCamera({center:[0,0],zoom},viewport);
  let scans=0;
  const args={camera:pose(4),width:900,height:650,revision:1,candidateLimit:10,moving:true,
    totalCandidates:0,readVisible:()=>{scans++;return [];},ready:()=>true,previous:new Set()};
  assert.equal(cadence.update(args).stats.layoutMode,'full');
  assert.equal(cadence.update(args).stats.layoutMode,'reproject');
  for(const change of [{revision:2},{width:800},{candidateLimit:4},{camera:pose(4.3)},{moving:false},{requireComplete:true}]){
    cadence.reset();cadence.update(args);
    assert.equal(cadence.update({...args,...change}).stats.layoutMode,'full');
  }
  cadence.reset();
  cadence.update({...args,camera:pose(2.99)});
  assert.equal(cadence.update({...args,camera:pose(3.01)}).stats.layoutMode,'full');
  assert.ok(scans>0);
});
test('label batch position changes upload only the position texel, preserving atlas coordinates',async()=>{
  const {writeGlobeLabelBatchRows,mergeLabelTextureRects}=await import('../../../src/rendering/three-globe-labels.js');
  const values=new Float32Array(16),keys=[],dirty=[];
  const write=rows=>writeGlobeLabelBatchRows(values,keys,rows,0,rows.length,(x,y,width,height)=>dirty.push({x,y,width,height}));
  const rows=[
    {key:'a',left:10,top:20,right:30,bottom:40,uv:[.1,.2,.3,.4]},
    {key:'b',left:50,top:60,right:70,bottom:80,uv:[.5,.6,.7,.8]},
  ];
  write(rows);dirty.length=0;
  write(rows.map(row=>({...row,left:row.left+1,right:row.right+1})));
  assert.deepEqual(dirty,[{x:0,y:0,width:1,height:2}]);
  assert.deepEqual(keys,['a','b']);
  dirty.length=0;
  const moved=rows.map(row=>({...row,left:row.left+1,right:row.right+1}));
  write(moved);assert.deepEqual(dirty,[]);
  write([moved[0],{...moved[1],key:'c',uv:[.2,.3,.4,.5]}]);
  assert.deepEqual(mergeLabelTextureRects(dirty),[{x:1,y:1,width:1,height:1}]);
  assert.deepEqual(keys,['a','c']);
});

test('arcball bounds the formerly unstable five-pixel near-limb drag',()=>{
  const size={width:1280,height:720},first=createGlobeCamera({center:[0,30],zoom:1},size);
  const from=[508.16583688695687,414.6074983455293],to=[503.16583688695687,414.6074983455293];
  const next=first.drag(from,to),a=globeVector(first.view.center),b=globeVector(next.view.center);
  const angle=Math.acos(Math.max(-1,Math.min(1,a.reduce((sum,x,j)=>sum+x*b[j],0))))*180/Math.PI;
  assert.ok(angle>0&&angle<=5.00001,`unexpected ${angle} degree rotation`);
  assert.ok(next.view.center.every(Number.isFinite));
});
test('free globe crosses both poles and returns north at the same center and zoom',async()=>{
  const {interpolateGlobeOrientation}=await import('../../../src/rendering/globe-camera.js');
  for(const sign of [-1,1]){
    const size={width:900,height:650},from=[450,325],to=[450,325+sign*60];
    const first=createGlobeCamera({center:[25,sign*89],zoom:3},size);
    const next=first.drag(from,to,false);
    assert.ok(Math.abs(next.view.bearing)>179.99);
    assert.ok(Math.abs(next.view.center[1])<89);
    const point=next.projectVisibleCoordinate(first.view.center);
    assert.ok(Math.hypot(point[0]-to[0],point[1]-to[1])<1e-5);
    const midway=createGlobeCamera(interpolateGlobeOrientation(first.view,next.view,.5),size);
    assert.ok(midway.frame.right.every((v,i)=>Math.abs(v-first.frame.right[i])<1e-9));
    const back=next.drag(to,from,false);
    assert.ok(Math.hypot(...back.view.center.map((v,i)=>v-first.view.center[i]))<1e-7);
    const zoom=next.zoomAt([510,355],.25,false);
    const hit=zoom.projectVisibleCoordinate(next.screenToGeo([510,355]));
    assert.ok(Math.hypot(hit[0]-510,hit[1]-355)<1e-5);
  }
  let camera=createGlobeCamera({center:[14,76],zoom:4,bearing:83,roll:0},viewport),time=0,frame,locked=false;
  const initial=camera.view;
  const input=createGlobeViewerInput({getCamera:()=>camera,getViewport:()=>viewport,readNorthUp:()=>locked,
    setCamera:next=>{camera=next;},beforeMovement(){},onMovementStart(){},onMovementEnd(){},invalidate(){},
    signal:new AbortController().signal,now:()=>time,reducedMotion:()=>false,requestFrame:fn=>{frame=fn;return 1;},cancelFrame:()=>{frame=null;}});
  locked=true;input.syncNorthUp();
  time=140;frame();assert.ok(camera.view.bearing>0&&camera.view.bearing<83);
  time=280;frame();assert.equal(camera.view.bearing,0);
  assert.deepEqual(camera.view.center,initial.center);assert.equal(camera.view.zoom,initial.zoom);
  assert.equal(input.isMoving(),false);
  input.dispose();
});

test('constrained arcball keeps feasible interior surface grabs and the saved bearing',()=>{
  const size={width:1280,height:720};
  for(const zoom of [2,5,12,22])for(const center of [[179.9,0],[15,35],[20,75],[-20,-75]]){
    const first=createGlobeCamera({center,zoom,bearing:18,pitch:15,roll:2},size);
    const from=[640,360],to=[646,356],anchor=first.screenToGeo(from);
    assert.ok(anchor);
    const next=first.drag(from,to),projected=next.projectVisibleCoordinate(anchor);
    assert.ok(projected,`anchor lost at ${center} / ${zoom}`);
    assert.ok(Math.hypot(projected[0]-to[0],projected[1]-to[1])<.25);
    assert.equal(next.view.pitch,first.view.pitch);assert.equal(next.view.roll,first.view.roll);
    assert.equal(next.view.bearing,first.view.bearing);
    const back=next.drag(to,from);
    for(const axis of ['right','up','forward'])close(back.frame[axis],first.frame[axis],1e-7);
  }
});
test('small arcball movements at the limb and in background cannot spin the globe',()=>{
  const size={width:1280,height:720};
  for(const zoom of [-2,0,1,2,6,15])for(const latitude of [-90,-80,0,80,90]){
    const first=createGlobeCamera({center:[179.99,latitude],zoom},size);
    for(const from of [[640,360],[0,0],[1280,720],[640,80],[540,400],[-50,300],[1500,500]]){
      const to=[from[0]+5,from[1]-3],next=first.drag(from,to);
      assert.ok([...next.view.center,next.view.bearing,...next.frame.eye].every(Number.isFinite));
      const a=globeVector(first.view.center),b=globeVector(next.view.center),dot=a.reduce((sum,x,j)=>sum+x*b[j],0);
      assert.ok(Math.acos(Math.max(-1,Math.min(1,dot)))<=Math.hypot(5,3)*Math.PI/180+1e-9);
    }
  }
});
test('wheel zoom uses a bounded spherical anchor correction without changing zoom or pitch',()=>{
  const size={width:1280,height:720};
  for(const center of [[179.8,15],[0,70],[0,-70]]){
    const first=createGlobeCamera({center,zoom:4,bearing:15,pitch:10,roll:2},size),point=[680,385];
    const anchor=first.screenToGeo(point),next=first.zoomAt(point,.5);
    assert.equal(next.view.zoom,4.5);assert.equal(next.view.pitch,10);assert.equal(next.view.bearing,15);
    const projected=next.projectVisibleCoordinate(anchor);
    assert.ok(projected&&Math.hypot(projected[0]-point[0],projected[1]-point[1])<.25);
    const back=next.zoomAt(point,-.5);
    for(const axis of ['right','up','forward'])close(back.frame[axis],first.frame[axis],1e-7);
  }
  const far=createGlobeCamera({center:[0,30],zoom:1},size),point=[640,500],next=far.zoomAt(point,-.2);
  assert.equal(next.view.zoom,.8);assert.ok(next.view.center.every(Number.isFinite));
});
test('constrained drag and zoom retain the polar axis even when the exact grab is impossible',()=>{
  for(const latitude of [-90,-89.99,89.99,90]){
    let camera=createGlobeCamera({center:[179.99,latitude],zoom:4},viewport);
    for(let j=0;j<10;j++){
      const before=camera;
      camera=camera.drag([450,325],[455,325+Math.sign(latitude)*3]);
      assert.equal(camera.view.bearing,0);assert.equal(camera.view.roll,0);
      assert.ok(Math.abs(camera.view.center[1])<=90);
      assert.ok(Math.abs(((camera.view.center[0]-before.view.center[0]+540)%360)-180)<=Math.hypot(5,3)+1e-9);
      camera=camera.zoomAt([480,325],j%2?.1:-.1);
      assert.equal(camera.view.bearing,0);
    }
  }
});
test('constrained orientation interpolation preserves bearing and avoids pole crossing',async()=>{
  const {interpolateGlobeOrientation}=await import('../../../src/rendering/globe-camera.js');
  const a=createGlobeCamera({center:[179,89],zoom:4,bearing:0},viewport),
    b=createGlobeCamera({center:[-179,88],zoom:4,bearing:0},viewport);
  for(let i=1;i<10;i++){
    const pose=interpolateGlobeOrientation(a.view,b.view,i/10);
    assert.equal(pose.bearing,0);assert.ok(pose.center[1]>=88&&pose.center[1]<=89);
    assert.ok(Math.abs(pose.center[0])>=179);
  }
});

test('verified temporal work renews only its live date waiter, not a stale or stalled request',async t=>{
 const {createMapPresentationSession}=await import('../../../src/rendering/map-presentation-session.js');
 t.mock.timers.enable({apis:['setTimeout']});
 const session=createMapPresentationSession({getGeneration:()=>1,getContextRevision:()=>0,isDisposed:()=>false,
  getReadiness:()=>({mapReady:true}),invalidateFrame(){},isProjectBlocked:()=>false,isRecoveryFrameAdmissible:()=>true,
  presentationTimeoutMs:30,presentationMaxTimeoutMs:100});
 try{
  const token=session.beginTemporalViewTransition(),ticket=session.ticket,job={};
  session.acceptTemporalCountrySource(token,'world');session.admitTemporalViewTransition(token);
  const waiting=session.waitForTemporalPresentation(token);let outcome='pending';waiting.then(()=>outcome='ready',()=>outcome='rejected');
  t.mock.timers.tick(20);assert.equal(session.noteTemporalProgress(ticket,job,8,24),true);
  t.mock.timers.tick(20);await Promise.resolve();assert.equal(outcome,'pending');
  assert.equal(session.noteTemporalProgress(ticket,job,8,24),false);
  assert.equal(session.noteTemporalProgress({},job,16,24),false);
  assert.equal(session.noteTemporalProgress(ticket,job,16,24),true);
  t.mock.timers.tick(20);const frame={frameId:5,projectGeneration:1};session.markTemporalFrame(frame);assert.equal(session.commitVisualFrame(frame),true);assert.equal(await waiting,true);
  const next=session.beginTemporalViewTransition(),nextTicket=session.ticket;
  session.acceptTemporalCountrySource(next,'next');session.admitTemporalViewTransition(next);
  const stalled=session.waitForTemporalPresentation(next);stalled.catch(()=>{});
  assert.equal(session.noteTemporalProgress(ticket,job,24,24),false);
  t.mock.timers.tick(31);await assert.rejects(stalled,{code:'PL-MAP-PRESENTATION-TIMEOUT'});
  assert.equal(session.noteTemporalProgress(nextTicket,job,8,24),false);
  const long=session.beginTemporalViewTransition(),longTicket=session.ticket;
  session.acceptTemporalCountrySource(long,'long');session.admitTemporalViewTransition(long);
  const capped=session.waitForTemporalPresentation(long);capped.catch(()=>{});
  for(let i=1;i<=4;i++){t.mock.timers.tick(20);assert.equal(session.noteTemporalProgress(longTicket,job,i,10),true);}
  t.mock.timers.tick(21);await assert.rejects(capped,{code:'PL-MAP-PRESENTATION-TIMEOUT'});

 }finally{session.dispose();t.mock.timers.reset();}
});
