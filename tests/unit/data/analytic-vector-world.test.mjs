import test from 'node:test';
import assert from 'node:assert/strict';
import {packVectorCell} from '../../../src/rendering/analytic-vector-pack.js';
import {createCanonicalTileCompiler} from '../../../src/rendering/globe-analytic-compiler.js';
const day='2026-12-31',address={depth:-4,x:45,y:22};
const arcs=[{id:1,left:10,right:0,points:[[.5,-1],[2,-1],[2,1],[.5,1],[.5,-1]]}];
const ownerHistories=new Map([[10,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]]]);
const c=createCanonicalTileCompiler({arcs,ownerHistories,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true},{maxEdges:2});
const p=packVectorCell(c.materialize(day,address));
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
test('vector GPU surface binds a structural float texture and retains it across zoom',async()=>{
 const {mergeVectorWorldPacks}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createThreeAnalyticWorldAtlasSurface}=await import('../../../src/rendering/three-analytic-world-atlas-surface.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 class V{set(...v){this.v=v;}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v);}dispose(){}}class Mesh{constructor(geo,material){this.geometry=geo;this.material=material;}}class Texture{constructor(data,width,height,format,type){this.image={data,width,height};this.type=type;}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:3,NearestFilter:4,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const scene={add(){},remove(){}},atlas=mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}]),palette=new Uint8Array((atlas.territory.length+atlas.physical.length)*8);
 const ctx=zoom=>({camera:createGlobeCamera({center:[1,0],zoom},{width:10,height:10}),width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[0,0,0,255]}});
 const surface=createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize:2048});surface.present({atlas,palette},ctx(2));
 const t=surface.mesh.material.uniforms.vectorTable.value;
 assert.equal(t.type,THREE.FloatType);assert.equal(surface.stats().vectorUploads,1);
 assert.match(surface.mesh.material.fragmentShader,/queryProgram/);
 surface.present({atlas,palette},ctx(12));assert.equal(surface.mesh.material.uniforms.vectorTable.value,t);assert.equal(surface.stats().vectorUploads,1);
 assert.equal(surface.mesh.material.uniforms.nearView.value,1);
 const other=mergeVectorWorldPacks([{address:{depth:-4,x:46,y:22},roles:{territory:p,land:p}}]);
 surface.present({atlas:other,palette},ctx(12));surface.present({atlas,palette},ctx(12));
 assert.equal(surface.mesh.material.uniforms.vectorTable.value,t);assert.equal(surface.stats().vectorUploads,2);surface.dispose();
});
test('binary spatial vector chunks merge without changing roles or source picks',async()=>{
 const {mergeVectorWorldPacks,mergeVectorWorldChunks,encodeVectorWorldChunk,decodeVectorWorldChunk,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const address2={depth:-4,x:46,y:22},a=mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}]),b=mergeVectorWorldPacks([{address:address2,roles:{territory:p,land:p}}]);
 const ca=decodeVectorWorldChunk(encodeVectorWorldChunk(a,[address],[[10,['A']]])),cb=decodeVectorWorldChunk(encodeVectorWorldChunk(b,[address2],[[10,['A']]]));
 assert.equal(ca.rows.byteLength+ca.rootPointers.byteLength,a.rows.byteLength-(4050-1)*16);
 const both=mergeVectorWorldChunks([ca,cb]);
 for(const lon of [1,3,5,7])assert.deepEqual(queryVectorWorld(both,lon,0),queryVectorWorld(lon<4?a:b,lon,0));
 assert.deepEqual(both.histories,[[10,['A']]]);
});
test('vector chunk visibility is conservative at the limb, antimeridian and high zoom',async()=>{
 const {planVectorWorldChunks}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const chunks=[];for(let y=0;y<45;y++)for(let x=0;x<90;x+=8)chunks.push({x,y,count:Math.min(8,90-x),asset:{sha256:y+'-'+x}});
 for(const [center,zoom] of [[[179,0],1],[[0,80],2],[[18.5,49.8],10]]){
  const width=390,height=740,camera=createGlobeCamera({center,zoom},{width,height}),plan=planVectorWorldChunks(chunks,{camera,viewportWidth:width,viewportHeight:height});
  const included=new Set(plan.map(row=>row.asset.sha256));
  for(let y=0;y<height;y+=4)for(let x=0;x<width;x+=4){const p=camera.screenToGeo([x,y]);if(!p)continue;
   const rx=Math.min(89,Math.floor((p[0]+180)/4)),ry=Math.min(44,Math.floor((p[1]+90)/4));
   assert(included.has(ry+'-'+(rx-rx%8)),JSON.stringify({p,center,zoom}));
  }
 }
});
test('far vector LOD preserves all distinct interval owners and retains continuous boundaries',async()=>{
 const {mergeVectorWorldPacks,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const {generalizeVectorWorld}=await import('../../../src/rendering/analytic-vector-display-lod.js');
 const original=mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}]),coarse=generalizeVectorWorld(original,.025);
 assert(coarse.rows.length<=original.rows.length);assert.deepEqual(coarse.territory,original.territory);
 for(const lon of [0,.25,1,1.5,2.5,3.5])for(const lat of [-1.5,-.5,.5,1.5])assert.deepEqual(queryVectorWorld(coarse,lon,lat),queryVectorWorld(original,lon,lat));
});
test('historical close view wraps finer source programs into parent roots without resampling',async()=>{
 const {assembleAdaptiveVectorPacks,mergeVectorWorldPacks,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const fine={depth:-2,x:181,y:90},small=packVectorCell(c.materialize(day,fine));
 const a=assembleAdaptiveVectorPacks([{address:fine,roles:{territory:small,land:small}}],-2);
 const w=mergeVectorWorldPacks(a);
 assert.equal(queryVectorWorld(w,1.5,.5).territory.face,10);
 const {planHistoricVectorRoots,planHistoricVectorNavigationRoots}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const camera=createGlobeCamera({center:[18.5,49.8],zoom:12},{width:390,height:740});
 const plan=planHistoricVectorRoots({camera,viewportWidth:390,viewportHeight:740},-1);
 assert(plan.length<12&&plan.length>0);const context={camera,viewportWidth:390,viewportHeight:740};assert.strictEqual(planHistoricVectorRoots(context,-1),plan);const reserved=planHistoricVectorNavigationRoots(context,-1);const key=a=>JSON.stringify(a);assert(plan.every(a=>reserved.some(b=>key(a)===key(b))));
});
test('production vector band emits exact and coarse content-addressed assets with complete root coverage',async()=>{
 const {compileAnalyticVectorBand}=await import('../../../scripts/lib/globe-analytic-vector-band.mjs');
 const {gunzipSync}=await import('node:zlib');const {decodeVectorWorldChunk,mergeVectorWorldChunks,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const empty={arcs:[],ownerHistories:new Map(),latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true};
 const territory={arcs,ownerHistories,latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true};
 const result=compileAnalyticVectorBand({roles:{territory,land:empty,water:empty,lake:empty},palette:{},day,y:22});
 assert.equal(result.chunks.reduce((n,t)=>n+t.count,0),90);assert.equal(result.files.length,result.chunks.length*2);
 const chunks=result.files.filter((_,i)=>i%2===0).map(([,bytes])=>decodeVectorWorldChunk(gunzipSync(bytes)));
 const world=mergeVectorWorldChunks(chunks);assert.equal(queryVectorWorld(world,1,0).territory.face,10);
});

test('visible vector bundle transport reads one group for multiple members and retains it on return',async()=>{
 const {createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 let downloads=0;
 const bundle={sha256:'a'.repeat(64),compressedBytes:6};
 const a={bundle,bundleOffset:0,compressedBytes:2},b={bundle,bundleOffset:2,compressedBytes:4};
 const loader=createVectorBundleLoader({cacheBytes:10,concurrent:2,load:async()=>{downloads++;return new Uint8Array([1,2,3,4,5,6]).buffer;}});
 await loader.prepare([a,b]);
 const results=await Promise.all([loader.read(a),loader.read(b)]);
 assert.deepEqual([...new Uint8Array(results[0])],[1,2]);
 assert.deepEqual([...new Uint8Array(results[1])],[3,4,5,6]);
 assert.equal(downloads,1);
 await loader.prepare([a]);await loader.read(a);assert.equal(downloads,1);
 loader.clear();
});

test('members whose compressed bytes belong to a bundle do not duplicate the stored cache',async()=>{
 const {createAnalyticDetailPackCache}=await import('../../../src/rendering/analytic-detail-pack-cache.js');
 const cache=createAnalyticDetailPackCache({decodedBudget:8,storedBudget:4,load:async()=>({value:new Uint8Array(8),storedBuffer:new Uint8Array(2).buffer,cacheStored:false}),decode:async()=>new Uint8Array(8)});
 await cache.get({sha256:"8".repeat(64),compressedBytes:2,decodedBytes:8});assert.equal(cache.stats().storedBytes,0);assert.equal(cache.stats().decodedBytes,8);
});

test('resident vector navigation plan covers ordinary mobile globe rotation without new data or texture plans',async()=>{
 const {createVectorWorldLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const viewport={width:390,height:844,dpr:3},chunks=[];
 for(let y=0;y<45;y++)for(let x=0;x<90;x+=8){
  const count=Math.min(8,90-x),asset={sha256:y+':'+x,decodedBytes:4096,x,y,count};
  chunks.push({x,y,count,asset});
 }
 const index={chunks,day,range:{from:day,to:day}},ctx=lon=>({camera:createGlobeCamera({center:[lon,37],zoom:2},viewport),viewportWidth:viewport.width,viewportHeight:viewport.height,dpr:viewport.dpr});
 let loads=0;
 const loader=createVectorWorldLoader({cacheBytes:32*1024*1024,planBytes:48*1024*1024,load:async a=>{
  loads++;const addresses=Array.from({length:a.count},(_,i)=>({depth:-4,x:a.x+i,y:a.y}));
  return encodeVectorWorldChunk(mergeVectorWorldPacks(addresses.map(address=>({address,roles:{territory:p,land:p}}))),addresses,[[10,['A']]]);
 }});
 try{
  const first=await loader.prepare(index,ctx(127)),initialLoads=loads;
  for(let i=1;i<=8;i++){
   const c=ctx(127+i*2);
   assert(first.covers(c),'ordinary rotation must stay in the admitted resident plan at step '+i);
   assert.strictEqual(await loader.prepare(index,c),first);
   assert.equal(loads,initialLoads);
  }
 }finally{loader.clear();}
});

test('world-scale navigation promotes once to an affordable global coarse vector plan after first view',async()=>{
 const {createVectorWorldLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const viewport={width:390,height:844,dpr:3},chunks=[];
 for(let y=0;y<45;y++)for(let x=0;x<90;x+=8){
  const count=Math.min(8,90-x),asset={sha256:y+':'+x,decodedBytes:4096,x,y,count};
  chunks.push({x,y,count,asset,coarseAsset:asset,coarseTolerance:.025});
 }
 const index={chunks,day,range:{from:day,to:day}},ctx=lon=>({camera:createGlobeCamera({center:[lon,37],zoom:1.2},viewport),viewportWidth:viewport.width,viewportHeight:viewport.height,dpr:viewport.dpr});
 let loads=0;
 const loader=createVectorWorldLoader({cacheBytes:32*1024*1024,planBytes:48*1024*1024,globalPlanBudget:8*1024*1024,load:async a=>{
  loads++;const addresses=Array.from({length:a.count},(_,i)=>({depth:-4,x:a.x+i,y:a.y}));
  return encodeVectorWorldChunk(mergeVectorWorldPacks(addresses.map(address=>({address,roles:{territory:p,land:p}}))),addresses,[[10,['A']]]);
 }});
 try{
  const initial=await loader.prepare(index,ctx(127));assert(loads<chunks.length,'first paint remains viewport-first');
  assert(!initial.covers(ctx(-53)));
  const global=await loader.prepare(index,ctx(-53));
  for(const lon of [-170,-80,0,90,170]){
    assert(global.covers(ctx(lon)));
    assert.strictEqual(await loader.prepare(index,ctx(lon)),global);
  }
  assert.equal(loads,chunks.length,'each shared vector chunk is loaded once');
 }finally{loader.clear();}
});

test('vector display generalization stays below one physical screen pixel',async()=>{
 const {vectorWorldDisplayChunks}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const viewport={width:390,height:844},camera=createGlobeCamera({center:[0,0],zoom:2.5},viewport);
 const index={chunks:[{x:44,y:22,count:4,asset:{sha256:'exact'},coarseAsset:{sha256:'coarse'},coarseTolerance:.025}]};
 const context={camera,viewportWidth:390,viewportHeight:844};
 assert.equal(vectorWorldDisplayChunks(index,{...context,dpr:1})[0].lod,'coarse');
 assert.equal(vectorWorldDisplayChunks(index,{...context,dpr:3})[0].lod,'coarse');
 assert.equal(vectorWorldDisplayChunks(index,{...context,dpr:4})[0].lod,'exact');
});

test('navigation reserve budgets only resident vector programs, not hundreds of discarded disk root tables',async()=>{
 const {vectorWorldNavigationChunks,vectorWorldDisplayChunks}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const chunks=[];for(let y=0;y<45;y++)for(let x=0;x<90;x+=8){const count=Math.min(8,90-x),asset={sha256:y+':'+x,decodedBytes:64800+4096};chunks.push({x,y,count,asset,coarseAsset:asset,coarseTolerance:.025});}
 const index={chunks},ctx=lon=>({camera:createGlobeCamera({center:[lon,12],zoom:1.2317863042840913},{width:390,height:844}),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3});
 const resident=new Set(vectorWorldNavigationChunks(index,ctx(15),{reserveBudget:2*1024*1024}).map(t=>t.asset.sha256));
 for(let i=1;i<=8;i++)assert(vectorWorldDisplayChunks(index,ctx(15+i*2)).every(t=>resident.has(t.asset.sha256)),'ordinary world-fit pan would reload at step '+i);
});

test('first world view retains every geographic root when all transport bundles are already required',async()=>{
 const {createVectorWorldLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const chunks=[],bundle={sha256:'shared-world-transport',compressedBytes:50000};
 for(let y=0;y<45;y++)for(let x=0;x<90;x+=8){const count=Math.min(8,90-x),asset={sha256:y+':'+x,decodedBytes:64800+4096,compressedBytes:100,bundle,x,y,count};chunks.push({x,y,count,asset,coarseAsset:asset,coarseTolerance:.025});}
 const index={chunks,day,range:{from:day,to:day}},ctx=lon=>({camera:createGlobeCamera({center:[lon,12],zoom:1.23},{width:390,height:844}),viewportWidth:390,viewportHeight:844,dpr:3});
 const loader=createVectorWorldLoader({cacheBytes:16*1024*1024,planBytes:16*1024*1024,globalPlanBudget:8*1024*1024,load:async a=>{const addresses=Array.from({length:a.count},(_,i)=>({depth:-4,x:a.x+i,y:a.y}));return encodeVectorWorldChunk(mergeVectorWorldPacks(addresses.map(address=>({address,roles:{territory:p,land:p}}))),addresses,[[10,['A']]]);}});
 try{const world=await loader.prepare(index,ctx(15));assert(world.covers(ctx(-165)));assert.strictEqual(await loader.prepare(index,ctx(-165)),world);const c=ctx(31);let eyeReads=0;const observed={...c,camera:{view:c.camera.view,frame:new Proxy(c.camera.frame,{get(target,key){if(key==='eye')eyeReads++;return Reflect.get(target,key)}})}};assert(world.covers(observed));assert(world.coversGeometry(observed));assert.equal(eyeReads,0,'full resident uniform coarse plan does not recull descriptors');}finally{loader.clear();}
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

test('ordered sparse historical batches retain exact GPU rows, dictionaries and owner histories',async()=>{
 const {mergeVectorWorldPacks,mergeVectorWorldChunks,packSparseVectorWorldChunk,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const empty={nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}]};
 const plan=Array.from({length:19},(_,i)=>({address:{depth:-4,x:45+i,y:22},roles:{territory:i%3===0?p:empty,land:i%2===0?p:empty,water:i%4===0?p:empty,lake:empty}}));
 const options={physicalNames:{water:{10:{id:'sea'}},lake:{}}};
 const original=mergeVectorWorldPacks(plan,options),chunks=[];
 // Cache hits interleaved with misses must still follow original plan order.
 const cached=new Map(plan.filter((_,i)=>i%2===0).map(e=>[e.address.x,e]));
 for(let i=0;i<plan.length;i+=8){const group=plan.slice(i,i+8),rows=group.map(e=>cached.get(e.address.x)??e),chunk=packSparseVectorWorldChunk(rows,{...options,histories:rows.some(e=>e.roles.territory===p)?[[10,['A']]]:[]});
  assert.equal(chunk.rootPointers.length,rows.length*4);assert.equal(chunk.rows.length+chunk.rootPointers.length,mergeVectorWorldPacks(rows,options).rows.length-(4050-rows.length)*4);chunks.push(chunk);}
 const merged=mergeVectorWorldChunks(chunks);
 assert.deepEqual(merged.rows,original.rows);assert.deepEqual(merged.territory,original.territory);assert.deepEqual(merged.physical,original.physical);assert.deepEqual(merged.histories,[[10,['A']]]);
 for(const e of plan)for(const dx of [.1,1,3.9])for(const dy of [-1.9,0,1.9])assert.deepEqual(queryVectorWorld(merged,e.address.x*4-180+dx,dy),queryVectorWorld(original,e.address.x*4-180+dx,dy));
 const conflicting={...chunks[1],histories:[[10,['B']]]};assert.throws(()=>mergeVectorWorldChunks([chunks[0],conflicting]),/inconsistent ownership/);
});
