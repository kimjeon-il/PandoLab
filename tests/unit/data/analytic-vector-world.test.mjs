import test from 'node:test';
import assert from 'node:assert/strict';
import {crossingIndex} from '../../../scripts/lib/face-crossings.mjs';
import {bindFaceWorld,openSignedFaceWorld} from '../../../src/rendering/signed-face-world.js';
import {roleDependencies,readRoleSnapshot} from '../../../src/rendering/analytic-role-snapshot.js';
import {queryVectorWorld} from '../../../src/rendering/analytic-vector-world.js';
const address={depth:-4,x:45,y:22};
const p={nodes:[[2,0,3]],children:[],slabs:[[0,.25,0,1],[.25,.75,1,3],[.75,1,4,1]],
 runs:[[1,1,0],[.125,.125,0],[.5,.5,1],[1,1,0],[1,1,0]],samples:[{kind:'face',face:0,faces:[]},{kind:'face',face:10,faces:[10]}]};
const edge=(left,right,points)=>({left,right,points,crossings:crossingIndex(points)});
test('initial snapshot pauses on renewed navigation and commits only the replacement date',{timeout:5000},async t=>{
 const from='1910-01-01',to='1910-01-02',sourceDigest='a'.repeat(64);
 const points=[[0,0],[6,0],[6,5],[0,5],[0,0]],arc={id:1,sourceSha256:sourceDigest,variants:[],refs:[1,-2],...edge(1,0,points)};
 const pages=new Map();
 function page(id,rows,start){
  const sha256=id.repeat(64);pages.set(sha256,rows);
  return {sha256,contentSha256:sha256,start,rowCount:rows.length,decodedBytes:256};
 }
 const chunk=page('1',[arc]);
 const pools={owner:{0:page('2',[null,[{from,to,ids:['A']}]])},
  run:[page('3',{length:2,offsets:[0,3,6],refs:[0,1,2,0,3,2]},1)],
  vertex:[page('4',{length:4,xy:points.slice(0,4).flat()},0)]};
 const archive={schemaVersion:2,format:'signed-face-index',sourceDigest,pools,bands:[{bounds:[-90,90],chunks:[chunk]}],
  links:{[chunk.sha256]:{run:[0],vertex:[0]}},closure:{sourceDigest,verified:true,issues:[],arcCount:1,scope:'whole native source, signed incidence only; not overlap-free'}};
 const frame={from,to,palette:{},geometry:{land:1,water:1,lake:1}};
 const physical={from,to,frames:[frame],geometry:{1:{bands:[]}}};
 const spec={sourceDigest,manifestSha256:sourceDigest,chunkBase:'assets/data/analytic-source/chunks/',physical:{chunkBase:'assets/data/analytic-physical/chunks/'}};
 let now=0,moving=false,saved,writes=0,aborted=0;
 t.mock.method(performance,'now',()=>now);
 const started=Promise.withResolvers();
 const handle={getFile:async()=>saved??new Blob(),async createWritable(){
  const parts=[];
  return {async write(data){
   parts.push(data);
   if(++writes===1){moving=true;loader.noteNavigation();started.resolve();}
  },async close(){saved=new Blob(parts);},async abort(){aborted++;}};
 }};
 const storage={getDirectory:async()=>({getFileHandle:async()=>handle})};
 const {loader}=await openSignedFaceWorld({archive,spec,physical,storage,disposed:()=>false,json:async s=>pages.get(s.sha256)});
 t.after(()=>loader.clear());
 async function prepare(day){
  const result=await loader.prepare(day,loader.displayPlan().addresses,{physicalNames:{}});
  assert.deepEqual(result.rows,bindFaceWorld([[arc],[],[],[]],{}).rows);
  result.rows.strokes={cells:[],counts:[0,0,0,0],bytes:0};
  return result;
 }
 await prepare(from);
 const work=loader.warmHistory(new AbortController().signal,()=>moving);
 now=500;loader.noteNavigation();now=1200;
 await new Promise(resolve=>setTimeout(resolve,130));
 assert.equal(writes,0);
 now=1250;loader.noteNavigation();now=1400;
 await new Promise(resolve=>setTimeout(resolve,130));
 assert.equal(writes,0);
 now=2000;await started.promise;
 now=2800;
 await new Promise(resolve=>setTimeout(resolve,130));
 assert.equal(writes,1);
 const latest=await prepare(to);
 moving=false;await work;
 assert.equal(aborted,1);
 const restored=await readRoleSnapshot(roleDependencies(archive,frame),to,1024*1024,storage);
 assert.deepEqual(restored.world.rows.slice(),latest.rows.slice());
});
test('dated territory and land bounds retain open crossings, holes and islands across partial batches',async()=>{
 const {extractVectorStrokeRows}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 const ring=(x,y,r)=>edge(1,0,[[x,y],[x+r,y],[x+r,y+r],[x,y+r],[x,y]]);
 const coast=east=>[
  edge(1,0,[[-8,-1],[east,-1],[east,1]]),
  edge(1,0,[[east,1],[-8,1],[-8,-1]]),
  ring(-2,-.5,1),...Array.from({length:14},(_,i)=>ring(10+i,.1,.01))
 ].map((arc,id)=>({...arc,id,hash:JSON.stringify(arc.points)}));
 let previous;
 for(const east of [6,8,6]){
  const arcs=coast(east);
  const world=bindFaceWorld([arcs,arcs,[],[]],{},previous);
  const land=(lon,lat)=>{
   const result=queryVectorWorld(world,lon,lat);
   assert.equal(result.territory.face===1,result.land.land);
   return result.land.land;
  };
  assert.equal(land(0,0),true);
  assert.equal(land(7,0),east===8);
  assert.equal(land(-1.5,0),false);
  assert.equal(land(23.005,.105),true);
  assert.equal(land(23.02,.105),false);
  assert.deepEqual(extractVectorStrokeRows(world).counts.slice(0,2),[64,64]);
  // The two open arcs must both be eligible for a ray starting west
  // of them. The final partial batch must still cover the last island.
  for(const role of [0,1]){
   const r=world.rows,root=r[4*(22*90+45)+role],face=4*(r[4*root+1]+1);
   const header=-r[face+3];
   assert.ok(header>0);
   assert.equal(r[4*(header+1)+3],-45);
   assert.equal(r[4*(header+2)+3],-45);
   assert.ok(r[4*(header+18)+2]>=23.01/4);
   assert.equal(r[4*(header+19)+3],23/4);
  }
  previous=world;
 }
});
test('edge-local coordinates preserve a narrow high-latitude face and emit its shared edge once',async()=>{
 const a=[21.04944741299084,55.91],b=[21.050024197731727,55.90262130116813],c=[21.050025368312422,55.902622764256066],d=[21.05084654095389,55.89627940665163];
 const arcs=[edge(1,2,[a,b,d]),edge(1,0,[d,c,a]),edge(2,0,[d,[21,55.90],a])];
 const world=bindFaceWorld([arcs,[],[],[]],{});
 for(const end of [a,d])for(let i=1;i<10;i++){
  const q=end.map((x,j)=>x+(0.5*(b[j]+c[j])-x)*i/10);
  assert.equal(queryVectorWorld(world,...q).territory.face,1);
 }
 const {extractVectorStrokeRows}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 assert.equal(extractVectorStrokeRows(world).counts[0],6);
});
test('GPU vector world table relocates nested pointers without sampling a grid',async()=>{
 const {mergeVectorWorldPacks,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const w=mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}],{physicalNames:{land:{},water:{},lake:{}}});
 assert.deepEqual(queryVectorWorld(w,1,0).territory,{kind:'face',face:10,faces:[10]});
 assert.deepEqual(queryVectorWorld(w,3,0).territory,{kind:'face',face:0,faces:[]});
 assert.equal(queryVectorWorld(w,1,0).land.land,true);
 assert.equal(queryVectorWorld(w,3,0).land.land,false);
 assert.equal(queryVectorWorld(w,10,0),null);
 assert(w.rows.length<4050*4+1000);
});
test('line worker streams bounded signed-edge batches while exact fill and pick rows stay attached',async t=>{
 const {requestVectorStrokeCells}=await import('../../../src/rendering/analytic-vector-stroke-client.js');
 const edges=4097;
 const {buildVectorStrokeGpuCells}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 const rows=new Float32Array((4055+edges)*4).fill(-1);
 rows[0]=4050;rows.set([3,4051,1,0,0,0,0,0,0,4053,1,0,0,0,4055,edges,2,3,-45,-22.5],4050*4);
 for(let i=0;i<edges;i++)rows.set([0,0,1/64,0],4*(4055+i));
 const w={rootCount:4050,rootCols:90,rootRows:45,rows};
 const original=w.rows.slice(),expected=buildVectorStrokeGpuCells(w);
 let stopped=0,batches=0;
 const worker={postMessage(data,transfer=[]){
  if(data.world)assert.deepEqual(data.world,{rootCols:90,rootRows:45});
  if(data.chunks){batches++;assert(transfer.every(b=>b!==w.rows.buffer));assert(transfer.reduce((n,b)=>n+b.byteLength,0)<=256*1024);}
  const message=structuredClone(data,{transfer});queueMicrotask(()=>globalThis.self.onmessage({data:message}));
 },terminate(){stopped++;}};
 const before=globalThis.self;t.after(()=>{if(before===undefined)delete globalThis.self;else globalThis.self=before;});
 globalThis.self={postMessage(data,transfer=[]){worker.onmessage({data:structuredClone(data,{transfer})});}};
 await import('../../../src/rendering/workers/analytic-vector-stroke-worker.js');
 const run=requestVectorStrokeCells(w,{},{createWorker:()=>worker});
 const result=await run.promise;
 assert.equal(result.segments,edges);assert.deepEqual(result,expected);assert.equal(batches,2);
 assert.deepEqual(w.rows,original);assert.equal(stopped,1);
});
test('vector GPU surface binds a structural float texture and retains it across zoom',async()=>{
 const points=[[.5,-1],[2,-1],[2,1],[.5,1],[.5,-1]];
 const {createThreeAnalyticWorldAtlasSurface}=await import('../../../src/rendering/three-analytic-world-atlas-surface.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const THREE=await import('three'),copies=[];
 const renderer={getContext:()=>({NO_ERROR:0,getError:()=>0,isContextLost:()=>false}),initTexture(){},
  copyTextureToTexture(src){copies.push(src.image.data);}};
 const scene={add(){},remove(){}},atlas=bindFaceWorld([[edge(10,0,points)],[],[],[]],{}),palette=new Uint8Array((atlas.territory.length+atlas.physical.length)*8);
 const ctx=zoom=>({camera:createGlobeCamera({center:[1,0],zoom},{width:10,height:10}),width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[0,0,0,255]}});
 const surface=createThreeAnalyticWorldAtlasSurface(THREE,{scene,renderer,maxTextureSize:2048,enableDirectStrokes:false});surface.present({atlas,palette},ctx(2));
 const t=surface.mesh.material.uniforms.vectorTable.value;
 assert.equal(t.type,THREE.FloatType);assert.equal(surface.stats().vectorUploads,1);
 assert.equal(t.image.data,null);assert.equal(t.source.dataReady,false);
 assert.equal(copies.reduce((sum,v)=>sum+v.byteLength,0),atlas.rows.byteLength);
 assert(copies.every(v=>v.buffer===atlas.rows.buffer));
 assert.match(surface.mesh.material.fragmentShader,/queryProgram/);
 surface.present({atlas,palette},ctx(12));assert.equal(surface.mesh.material.uniforms.vectorTable.value,t);assert.equal(surface.stats().vectorUploads,1);
 assert.equal(surface.mesh.material.uniforms.nearView.value,1);
 const water=new Map([['sea',{visible:true}],['lake',{builtin:true,visible:true}]]);
 const painted=ctx(12);
 for(const [lakes,expected] of [[true,4],[false,3],[true,4]]){
  surface.present({atlas,palette},{...painted,style:{...painted.style,water,lakes}});
  assert.equal(surface.mesh.material.uniforms.vectorLayers.value,expected);
 }
 surface.present({atlas,palette},{...painted,style:{...painted.style,water:new Map()}});
 assert.equal(surface.mesh.material.uniforms.vectorLayers.value,2);
 assert.equal(surface.stats().vectorUploads,1);
 const other=bindFaceWorld([[edge(10,0,points.map(([x,y])=>[x+4,y]))],[],[],[]],{});
 surface.present({atlas:other,palette},ctx(12));surface.present({atlas,palette},ctx(12));
 assert.equal(surface.mesh.material.uniforms.vectorTable.value,t);assert.equal(surface.stats().vectorUploads,2);surface.dispose();
});
test('point certificates prove entire open vector cells, not sampled colors',async()=>{
 const {mergeVectorWorldPacks,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const {buildVectorPointCertificates}=await import('../../../src/rendering/analytic-vector-certificates.js');
 const world=mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}]),original=world.rows.slice(),cert=buildVectorPointCertificates(world,8);
 let checked=0,mixed=0;for(let y=0;y<8;y++)for(let x=0;x<8;x++){
  const j=((address.y*8+y)*cert.width+address.x*8+x)*4,slot=cert.slots[j];if(slot<0){mixed++;continue;}
  for(const u of [.01,.25,.5,.75,.99])for(const v of [.01,.25,.5,.75,.99]){
   const lon=address.x*4-180+4*(x+u)/8,lat=address.y*4-90+4*(y+v)/8,actual=queryVectorWorld(world,lon,lat);
   assert.deepEqual(actual.territory,world.territory[slot]);assert.deepEqual(actual.land,world.physical[cert.slots[j+1]]);checked++;
  }
 }
 assert(checked>0&&mixed>0);assert.deepEqual(world.rows,original);
});

test('physical paint identity excludes only irrelevant hidden lakes, not dated geography or visible active flags',async()=>{
 const {createPhysicalBandReader}=await import('../../../src/rendering/globe-analytic-physical-band-reader.js'),{sha256String}=await import('../../../src/rendering/globe-analytic-sha256.js'),hash=x=>sha256String(JSON.stringify(x));
 const geometry={},palette={},bands=Array.from({length:36},(_,i)=>({bounds:[-90+5*i,-85+5*i],chunks:[]}));
 function role(role,items,edition=0){const p=Object.fromEntries(items.map(([id,name,minZoom])=>[id,{id:name,role,minZoom}])),g={role,edition,closedPlanarVerified:true,bands,identities:items.map(([id,name])=>[id,JSON.stringify([role,name])])};const gi=hash(g),pi=hash(p);geometry[gi]=g;palette[pi]=p;return[gi,pi];}
 const land=role('land',[[1,'land',0]]),land2=role('land',[[1,'land',0]],1),water=role('water',[]),lake=role('lake',[[2,'low',2],[3,'high',5]]);
 const frames=[{from:'2020-01-01',to:'2020-01-01',land,hiddenLakeFaces:[]},{from:'2020-01-02',to:'2020-01-02',land:land2,hiddenLakeFaces:[3]},{from:'2020-01-03',to:'2020-01-03',land,hiddenLakeFaces:[2,3]}].map(f=>({from:f.from,to:f.to,geometry:{land:f.land[0],water:water[0],lake:lake[0]},palette:{land:f.land[1],water:water[1],lake:lake[1]},hiddenLakeFaces:f.hiddenLakeFaces}));
 const manifest={schemaVersion:1,format:'pando-analytic-physical-band-v1',from:frames[0].from,to:frames.at(-1).to,geometry,palette,frames},r=createPhysicalBandReader(manifest,hash(manifest),()=>{throw Error('geometry read');});
 const a=r.frame('2020-01-01',{zoom:3}),b=r.frame('2020-01-02',{zoom:3}),c=r.frame('2020-01-03',{zoom:3});
 assert.strictEqual(a.palette,b.palette);assert.notEqual(a.day,b.day);assert.notDeepEqual(a.geometry,b.geometry);assert.notStrictEqual(b.palette,c.palette);assert.equal(c.palette.lake[2].active,false);
 assert.notStrictEqual(r.frame(a.day,{zoom:5}).palette,r.frame(b.day,{zoom:5}).palette);
 assert.strictEqual(r.frame(a.day,{zoom:0}).palette,r.frame(c.day,{zoom:6,lakesVisible:false}).palette);
});
