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
  const c=ctx(139);let culls=0;Object.defineProperty(chunks,'filter',{value(...args){culls++;return Array.prototype.filter.apply(this,args);}});
  assert(first.covers(c));const initialCulls=culls;assert(initialCulls>0);
  assert(first.coversGeometry(c));assert(first.covers({...c}));assert.strictEqual(await loader.prepare(index,c),first);
  assert.equal(culls,initialCulls,'repeated admission of the identical camera must not recull the same geography');
  first.covers({...c,viewportWidth:391});assert(culls>initialCulls,'a changed viewport must recalculate coverage');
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

test('precompiled role programs preserve exact GPU source rows while owners and root addresses stay separate',async()=>{
 const m=await import('../../../src/rendering/analytic-vector-world.js');assert.equal(typeof m.encodeVectorRoleProgram,'function');
 const raw=m.encodeVectorRoleProgram(p),decoded=m.decodeVectorRoleProgram(raw);
 const second={depth:-4,x:46,y:22},physicalNames={land:{},water:{10:{id:'river1'}},lake:{10:{id:'lake1'}}};
 const exact=m.mergeVectorWorldPacks([{address,roles:{territory:p,land:p,water:p,lake:p}},{address:second,roles:{territory:p,land:p}}],{physicalNames});
 const cached=m.mergeVectorRolePrograms([{address,roles:{territory:decoded,land:decoded,water:decoded,lake:decoded}},{address:second,roles:{territory:decoded,land:decoded}}],{physicalNames});
 assert.deepEqual(cached,exact);assert.deepEqual(m.encodeVectorRoleProgram(p),raw);assert(!new TextDecoder().decode(raw).includes('1900-01-01'));
 assert.throws(()=>m.decodeVectorRoleProgram(raw.subarray(0,raw.length-1)),/Vector world/);
 const invalid={...p,nodes:p.nodes.map(row=>row.slice())};invalid.nodes[0]=[1,4*999999,0,0];assert.throws(()=>m.decodeVectorRoleProgram(m.encodeVectorRoleProgram(invalid)),/Vector world/);
});

test('historical precompiled role assets share unchanged bytes across dates and load only the changed program',async()=>{
 const {encodeVectorRoleProgram,mergeVectorWorldPacks}=await import('../../../src/rendering/analytic-vector-world.js');
 const loaderModule=await import('../../../src/rendering/analytic-vector-world-loader.js');assert.equal(typeof loaderModule.createHistoricRoleProgramLoader,'function');
 const a=encodeVectorRoleProgram(p),empty={nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0},b=encodeVectorRoleProgram(empty);
 const first='1924-01-01',last='1924-12-31',change='1924-07-01',p1='1'.repeat(64),p2='2'.repeat(64),source='a'.repeat(64),archive='b'.repeat(64),physical='c'.repeat(64);
 const receipt=(id,bytes)=>({sha256:id,decodedSha256:id,encoding:'gzip',url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',decodedBytes:bytes.byteLength,compressedBytes:bytes.byteLength});
 const assets={[p1]:receipt(p1,a),[p2]:receipt(p2,b)};
 const reused=[[first,last,p1]],blank=[[first,last,p2]],second={depth:-4,x:46,y:22};
 const index={schema:1,sourceDigest:source,archiveSha256:archive,physicalSha256:physical,from:first,to:last,assets,roots:[
  {address,roles:{territory:reused,land:blank,water:blank,lake:blank}},
  {address:second,roles:{territory:[[first,'1924-06-30',p1],[change,last,p2]],land:blank,water:blank,lake:blank}}
 ]};
 const calls=[];const loader=loaderModule.createHistoricRoleProgramLoader({index,pins:{sourceDigest:source,archiveSha256:archive,physicalSha256:physical},cacheBytes:1024*1024,load:async asset=>{calls.push(asset.sha256);return asset.sha256===p1?a:b;}});
 const physicalNames={land:{},water:{},lake:{}},addresses=[address,second];
 const firstWorld=await loader.prepare(first,addresses,{physicalNames});const laterWorld=await loader.prepare(change,addresses,{physicalNames});
 assert.deepEqual(firstWorld,mergeVectorWorldPacks(addresses.map(address=>({address,roles:{territory:p,land:empty,water:empty,lake:empty}})),{physicalNames}));
 assert.deepEqual(laterWorld,mergeVectorWorldPacks([{address,roles:{territory:p,land:empty,water:empty,lake:empty}},{address:second,roles:{territory:empty,land:empty,water:empty,lake:empty}}],{physicalNames}));
 assert.deepEqual(calls.sort(),[p1,p2]);assert.strictEqual(await loader.prepare(first,addresses,{physicalNames}),firstWorld);assert.equal(calls.length,2);
 await assert.rejects(loader.prepare(first,[{depth:-4,x:47,y:22}],{physicalNames}),/historic role root/);
 const gap=structuredClone(index);gap.roots[1].roles.territory[1][0]='1924-07-02';
 assert.throws(()=>loaderModule.createHistoricRoleProgramLoader({index:gap,pins:{sourceDigest:source,archiveSha256:archive,physicalSha256:physical},load:async()=>a}),/historic role epoch/);
});

test('offline historical role producer compiles only unique verified local epochs and reuses persistent bytes',async()=>{
 const {buildHistoricRoleProgramIndex}=await import('../../../scripts/lib/globe-analytic-vector-world.mjs');assert.equal(typeof buildHistoricRoleProgramIndex,'function');
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {gunzipSync}=await import('node:zlib'),{createHash}=await import('node:crypto');const sha=b=>createHash('sha256').update(b).digest('hex');
 const from='1924-01-01',to='1924-12-31',middle='1924-07-01',empty={nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0};
 const z='0'.repeat(64),one='1'.repeat(64),source='a'.repeat(64),archive='b'.repeat(64),physical='c'.repeat(64),compilerDigest='d'.repeat(64),pins={sourceDigest:source,archiveSha256:archive,physicalSha256:physical};
 const rows=[[from,to,z]],territory=[[from,'1924-06-30',one],[middle,to,z]],roots=[{address,roles:{territory,land:rows,water:rows,lake:rows}}];
 const saved=new Map(),reuse={get:(k,id)=>saved.get(k+id),put:(k,id,v)=>saved.set(k+id,v)},files=new Map();
 let calls=0;const compile=async({role,sourceKey})=>{calls++;return role==='territory'&&sourceKey===one?p:empty;};
 const options={...pins,compilerDigest,from,to,roots,compile,emit:(path,b)=>files.set(path,b),reuse};
 const index=await buildHistoricRoleProgramIndex(options);
 assert.equal(calls,5);assert.equal(Object.keys(index.assets).length,2);assert.equal(files.size,2);assert.equal(saved.size,7,'five epoch references and only two unique cached payloads');
 for(const [id,a]of Object.entries(index.assets)){assert.equal(sha(files.get(a.url)),id);assert.equal(sha(gunzipSync(files.get(a.url))),a.decodedSha256);}
 const next=await buildHistoricRoleProgramIndex(options);assert.equal(calls,5);assert.deepEqual(next,index);
 const loader=createHistoricRoleProgramLoader({index,pins,load:async a=>gunzipSync(files.get(a.url))});
 const before=await loader.prepare(from,[address]),after=await loader.prepare(middle,[address]);
 const {queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');assert.equal(queryVectorWorld(before,1,0).territory.face,10);assert.equal(queryVectorWorld(after,1,0).territory.face,0);
});

test('role epoch planner only retains actual regional structural changes, not owner-only dates',async()=>{
 const {planHistoricVectorRoleEpochs}=await import('../../../scripts/lib/globe-analytic-vector-world.mjs');assert.equal(typeof planHistoricVectorRoleEpochs,'function');
 const first='1924-01-01',ownerChange='1924-03-01',variant='1924-07-01',last='1924-12-31';
 const original={id:1,left:10,right:0,points:[[.5,-1],[2,-1],[2,1],[.5,1],[.5,-1]],variants:[{from:variant,to:variant,points:[[.5,-1],[3,-1],[3,1],[.5,1],[.5,-1]]}]};
 const source={arcs:[original],ownerHistories:new Map([[10,[{from:first,to:'1924-02-29',ids:['A']},{from:ownerChange,to:last,ids:['B']}]]]),latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true};
 const compiler=createCanonicalTileCompiler(source,{vectorFastUniform:true,maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0});
 const result=planHistoricVectorRoleEpochs({source,compiler,addresses:[address],from:first,to:last});
 assert.deepEqual(result.events,[first,ownerChange,variant,'1924-07-02']);assert.equal(result.roots.length,1);
 const rows=result.roots[0].epochs;assert.deepEqual(rows.map(r=>r.slice(0,2)),[[first,'1924-06-30'],[variant,variant],['1924-07-02',last]]);
 assert.equal(rows[0][2],rows[2][2]);assert.notEqual(rows[1][2],rows[0][2]);compiler.releaseDate();
});

test('historical role asset transport bundles each immutable program once, preserving compressed bytes',async()=>{
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');assert.equal(typeof bundleHistoricRolePrograms,'function');
 const {createHash}=await import('node:crypto'),{gzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const a=gzipSync(Buffer.from('program A')),b=gzipSync(Buffer.from('program B'));
 const receipt=bytes=>({sha256:sha(bytes),url:'assets/data/analytic-source/role-program-'+sha(bytes)+'.bin.gz',encoding:'gzip',compressedBytes:bytes.length,decodedBytes:9,decodedSha256:'b'.repeat(64)});
 const x=receipt(a),y=receipt(b),assets={[x.sha256]:x,[y.sha256]:y},original=new Map([[x.url,a],[y.url,b]]),output=new Map(),removed=new Set(),first='1924-01-01',last='1924-12-31',epoch=id=>[[first,last,id]];
 const roots=[{address,roles:{territory:epoch(x.sha256),land:epoch(y.sha256),water:epoch(y.sha256),lake:epoch(y.sha256)}},{address:{...address,x:46},roles:{territory:epoch(x.sha256),land:epoch(y.sha256),water:epoch(y.sha256),lake:epoch(y.sha256)}}];
 const index=bundleHistoricRolePrograms({roots,assets},{read:p=>original.get(p),emit:(p,bytes)=>output.set(p,bytes),remove:p=>removed.add(p)});
 assert.equal(output.size,1);assert.deepEqual(removed,new Set([x.url,y.url]));assert.equal(Object.keys(index.assets).length,2);
 for(const d of Object.values(index.assets)){const data=output.get(d.bundle.url);assert.equal(sha(data),d.bundle.sha256);assert.deepEqual(data.subarray(d.bundleOffset,d.bundleOffset+d.compressedBytes),original.get(d.url));}
});

test('historical precompiled programs resolve dated owner references separately from unchanged GPU geometry',async()=>{
 const {createHistoricRoleOwnerResolver}=await import('../../../src/rendering/analytic-vector-world-loader.js');assert.equal(typeof createHistoricRoleOwnerResolver,'function');
 const sourceDigest='a'.repeat(64),archiveSha256='b'.repeat(64),from='1924-01-01',to='1924-12-31';
 const table={schema:1,sourceDigest,archiveSha256,from,to,histories:[[10,[{from,to:'1924-06-30',ids:['A']},{from:'1924-07-01',to,ids:['B']}]]]};
 const world={territory:[{kind:'face',face:0,faces:[]},{kind:'face',face:10,faces:[10]}]};
 const resolver=createHistoricRoleOwnerResolver(table,{sourceDigest,archiveSha256,from,to});
 assert.deepEqual([...resolver.resolve(world,from)],[[10,['A']]]);assert.deepEqual([...resolver.resolve(world,to)],[[10,['B']]]);
 assert.throws(()=>resolver.resolve({territory:[{kind:'face',face:12,faces:[12]}]},from),/historic owner/);
 const invalid=structuredClone(table);invalid.histories[0][1][1].from='1924-06-30';assert.throws(()=>createHistoricRoleOwnerResolver(invalid,{sourceDigest,archiveSha256,from,to}),/historic owner/);
});

test('historic role transport keeps distant longitude blocks separate while preserving exact members',async()=>{
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {createHash}=await import('node:crypto'),{gzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const first='1924-01-01',last='1924-12-31',assets={},files=new Map(),output=new Map();
 const roots=[0,12,24].map((x,i)=>{const b=gzipSync(Buffer.from('different program '+i)),id=sha(b),url='assets/data/analytic-source/role-program-'+id+'.bin.gz';assets[id]={sha256:id,url,encoding:'gzip',decodedSha256:sha(Buffer.from('different program '+i)),decodedBytes:19,compressedBytes:b.length};files.set(url,b);const epoch=[[first,last,id]];return{address:{depth:-4,x,y:20},roles:{territory:epoch,land:epoch,water:epoch,lake:epoch}};});
 const index=bundleHistoricRolePrograms({roots,assets},{read:p=>files.get(p),emit:(p,b)=>output.set(p,b),remove:()=>{}});
 assert.equal(output.size,3);
 for(const d of Object.values(index.assets))assert.deepEqual(output.get(d.bundle.url).subarray(d.bundleOffset,d.bundleOffset+d.compressedBytes),files.get(d.url));
});

test('historical loader starts independent transport bundles without waiting for every member of one bundle',async()=>{
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const raw=encodeVectorRoleProgram(p),first='1924-01-01',last='1924-12-31',pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},assets={},roots=[],ids=['1','2','3','4'].map(c=>c.repeat(64));
 const bundles=['d','e'].map(c=>({sha256:c.repeat(64),url:'assets/data/analytic-source/vector-bundle-'+c.repeat(64)+'.bin',encoding:'identity',compressedBytes:2*raw.byteLength,decodedBytes:2*raw.byteLength}));
 ids.forEach((id,i)=>assets[id]={sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength,bundle:bundles[i>>1],bundleOffset:(i%2)*raw.byteLength});
 for(let i=0;i<4;i++){const epoch=[[first,last,ids[i]]];roots.push({address:{depth:-4,x:45+i,y:22},roles:{territory:epoch,land:epoch,water:epoch,lake:epoch}});}
 const calls=[],releases=[];const loader=createHistoricRoleProgramLoader({index:{schema:1,...pins,from:first,to:last,assets,roots},pins,concurrent:2,load:asset=>new Promise(resolve=>{calls.push(asset.bundle.sha256);releases.push(()=>resolve(raw));})});
 const pending=loader.prepare(first,roots.map(r=>r.address),{physicalNames:{land:{},water:{10:{id:'water1'}},lake:{10:{id:'lake1'}}}});await new Promise(r=>setImmediate(r));const started=[...calls];for(let i=0;i<3;i++){releases.splice(0).forEach(r=>r());await new Promise(r=>setImmediate(r));}await pending;
 assert.equal(new Set(started).size,2,'two independent transport requests begin concurrently');assert.equal(calls.length,4);
});

test('a historical group retains authenticated bundle bytes while other groups evict the LRU cache',async()=>{
 const {createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const a={sha256:'a',compressedBytes:4},b={sha256:'b',compressedBytes:4},calls=[];
 const bundle=createVectorBundleLoader({cacheBytes:4,load:async spec=>{calls.push(spec.sha256);return new Uint8Array(spec===a?[1,2,3,4]:[5,6,7,8]).buffer;}});
 await bundle.withBundle(a,async read=>{
  assert.deepEqual([...new Uint8Array(read({bundle:a,bundleOffset:0,compressedBytes:2}))],[1,2]);
  await bundle.read({bundle:b,bundleOffset:0,compressedBytes:4});
  assert.deepEqual([...new Uint8Array(read({bundle:a,bundleOffset:2,compressedBytes:2}))],[3,4]);
 });
 assert.deepEqual(calls,['a','b']);
});

test('historical planner skips owner-only events unrelated to active hierarchy and reuses returning whole-band signatures',async()=>{
 const {planHistoricVectorRoleEpochsMemoized:planHistoricVectorRoleEpochs}=await import('../../../scripts/lib/globe-analytic-role-epochs.mjs');
 const from='1924-01-01',to='1924-12-31',a='1924-04-01',b='1924-07-01';
 const original={id:1,left:10,right:0,points:[[.5,-1],[2,-1],[2,1],[.5,1],[.5,-1]],variants:[]},
 source={arcs:[original],ownerHistories:new Map([[10,[{from,to:'1924-03-31',ids:['A']},{from:a,to:'1924-06-30',ids:['B']},{from:b,to,ids:['A']}]]]),latitudeEnvelope:[-2,2],bandBounds:[-2,2],closedPlanarVerified:true};
 const c=createCanonicalTileCompiler(source,{vectorFastUniform:true,maxDepth:0,maxBudgetDepth:0,maxOverflowDepth:0});
 let calls=0;const reduced=planHistoricVectorRoleEpochs({source,compiler:{vectorEpochFingerprint(...args){calls++;return c.vectorEpochFingerprint(...args);}},addresses:[address],from,to});
 assert.equal(calls,1);assert.deepEqual(reduced.events,[from,a,b]);assert.equal(reduced.roots[0].epochs.length,1);
 for(const d of reduced.events)assert.equal(reduced.roots[0].epochs[0][2],c.vectorEpochFingerprint(d,address).structuralKey);
});

test('band signature does not skip a scoped child or explicit parent change',async()=>{
 const {planHistoricVectorRoleEpochsMemoized:planHistoricVectorRoleEpochs}=await import('../../../scripts/lib/globe-analytic-role-epochs.mjs');
 const from='1924-01-01',to='1924-12-31',middle='1924-07-01';
 const source={ownerHistories:new Map([[10,[{from,to:'1924-06-30',ids:['A']},{from:middle,to,ids:['B']}]], [11,[{from,to,ids:['C']}]]]),hierarchy:{scopes:[{face:11,childId:'C',parentId:'A',from,to,bbox:[0,0,2,2]}],relations:[{objectRef:{id:'C'},parentId:'A',coverageMode:'explicit',from,to}]}};
 const examined=[];const result=planHistoricVectorRoleEpochs({source,compiler:{vectorEpochFingerprint(day){examined.push(day);return{structuralKey:day===from?'before':'after'};}},addresses:[address],from,to});
 assert.deepEqual(examined,[from,middle]);assert.deepEqual(result.roots[0].epochs,[[from,'1924-06-30','before'],[middle,to,'after']]);
});

test('physical role epoch planner uses geometry rather than palette or unrelated frame changes',async()=>{
 const m=await import('../../../scripts/lib/globe-analytic-role-epochs.mjs');
 assert.equal(typeof m.planHistoricPhysicalVectorRoleEpochs,'function');
 const from='1924-01-01',to='1924-12-31',frames=[
  {from,to:'1924-02-29',geometry:{lake:'a'}},
  {from:'1924-03-01',to:'1924-04-30',geometry:{lake:'a'}},
  {from:'1924-05-01',to:'1924-06-30',geometry:{lake:'b'}},
  {from:'1924-07-01',to:'1924-12-31',geometry:{lake:'c'}}];
 const reads=[],compiled=[];
 const reader={frame:day=>frames.find(f=>f.from<=day&&day<=f.to),readScope:async(day,role,min,max)=>{reads.push([day,role,min,max]);const g=reader.frame(day).geometry[role];return{localKey:g==='c'?'changed':'stable'};}};
 const r=await m.planHistoricPhysicalVectorRoleEpochs({frames,reader,role:'lake',from,to,addresses:[address],createCompiler:scope=>({vectorEpochFingerprint(){compiled.push(scope.localKey);return{structuralKey:scope.localKey};},releaseDate(){}})});
 assert.equal(reads.length,3);assert.deepEqual(compiled,['stable','changed']);assert.deepEqual(r.roots[0].epochs,[[from,'1924-06-30','stable'],['1924-07-01',to,'changed']]);
});

test('historic publication validates every owner date and physical identity across a shared role program',async()=>{
 const {verifyHistoricRoleSemanticCoverage}=await import('../../../scripts/lib/globe-analytic-pages-identity.mjs');
 const from='1924-01-01',to='1924-12-31',mid='1924-07-01',root={address,roles:{territory:[[from,to,'t']],land:[[from,to,'land']],water:[[from,to,'w']],lake:[[from,to,'l']]}},index={roots:[root]};
 const owners={histories:[[10,[{from,to:'1924-06-30',ids:['A']},{from:mid,to,ids:['B']}]]]},faces=new Map([['t',[10]],['land',[11]],['w',[20]],['l',[30]]]);
 const frames=[{from,to:'1924-06-30'},{from:mid,to}],reader={frame:()=>({palette:{water:{20:{id:'river'}},lake:{30:{id:'lake'}}}})};
 assert.equal(verifyHistoricRoleSemanticCoverage(index,owners,faces,frames,reader),true);
 const missing=structuredClone(owners);missing.histories[0][1][1].from='1924-07-02';
 assert.throws(()=>verifyHistoricRoleSemanticCoverage(index,missing,faces,frames,reader),/owner coverage gap/);
 const absent={frame:day=>({palette:{water:day===mid?{}:{20:{id:'river'}},lake:{30:{id:'lake'}}}})};
 assert.throws(()=>verifyHistoricRoleSemanticCoverage(index,owners,faces,frames,absent),/identity coverage gap/);
});

test('historic multi-date transport separates date-specific programs from stable ones in one region',async()=>{
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {createHash}=await import('node:crypto'),{gzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const from='1924-01-01',to='1924-12-31',mid='1924-07-01',assets={},files=new Map(),output=new Map();
 const ids=['stable','early','late'].map(x=>{const b=gzipSync(Buffer.from(x)),id=sha(b),url='assets/data/analytic-source/role-program-'+id+'.bin.gz';assets[id]={sha256:id,url,encoding:'gzip',decodedSha256:sha(Buffer.from(x)),decodedBytes:x.length,compressedBytes:b.length};files.set(url,b);return id;});
 const blank=[[from,to,ids[0]]],roots=[{address,roles:{territory:[[from,'1924-06-30',ids[1]],[mid,to,ids[2]]],land:blank,water:blank,lake:blank}}];
 const packaged=bundleHistoricRolePrograms({from,to,roots,assets},{read:p=>files.get(p),emit:(p,b)=>output.set(p,b),remove:()=>{}});
 assert.equal(new Set(ids.map(id=>packaged.assets[id].bundle.sha256)).size,3);assert.equal(output.size,3);
});

test('one content-addressed role loader shares programs across disjoint verified calendars and rejects the unsupported gap',async()=>{
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const a=encodeVectorRoleProgram(p),b=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0});
 const ids=['1'.repeat(64),'2'.repeat(64)],pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},from='1924-12-31',to='2026-12-31',windows=[{from,to:from},{from:to,to}];
 const assets=Object.fromEntries(ids.map((id,i)=>[id,{sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:[a,b][i].byteLength,compressedBytes:[a,b][i].byteLength}]));
 const shared=windows.map(w=>[w.from,w.to,ids[1]]),territory=[[from,from,ids[0]],[to,to,ids[1]]],index={schema:1,...pins,from,to,windows,assets,roots:[{address,roles:{territory,land:shared,water:shared,lake:shared}}]};
 const calls=[];const loader=createHistoricRoleProgramLoader({index,pins:{...pins,windows},load:async asset=>{calls.push(asset.sha256);return asset.sha256===ids[0]?a:b;}});
 const modern=await loader.prepare(to,[address]),historical=await loader.prepare(from,[address]);assert.equal(calls.length,2);
 assert.strictEqual(await loader.prepare(to,[address]),modern);assert.equal(calls.length,2);
 await assert.rejects(loader.prepare('1950-01-01',[address]),/historic role date/);
 const bad=structuredClone(index);bad.roots[0].roles.territory=[[from,to,ids[0]]];assert.throws(()=>createHistoricRoleProgramLoader({index:bad,pins:{...pins,windows},load:async()=>a}),/historic role epoch/);
});

test('historical program cache retains compressed verified members after decoded eviction, not whole bundle refetches',async()=>{
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHistoricRoleProgramLoader,createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const a=encodeVectorRoleProgram(p),b=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0});
 const ids=['1'.repeat(64),'2'.repeat(64)],pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},from='1924-12-31',to='2026-12-31',windows=[{from,to:from},{from:to,to}];
 const bundles=ids.map((id,i)=>({sha256:['d','e'][i].repeat(64),url:'assets/data/analytic-source/vector-bundle-'+['d','e'][i].repeat(64)+'.bin',encoding:'identity',compressedBytes:[a,b][i].byteLength,decodedBytes:[a,b][i].byteLength}));
 const assets=Object.fromEntries(ids.map((id,i)=>[id,{sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:[a,b][i].byteLength,compressedBytes:[a,b][i].byteLength,bundle:bundles[i],bundleOffset:0}]));
 const shared=windows.map(w=>[w.from,w.to,ids[1]]),territory=[[from,from,ids[0]],[to,to,ids[1]]],index={schema:1,...pins,from,to,windows,assets,roots:[{address,roles:{territory,land:shared,water:shared,lake:shared}}]};
 let calls=0;const transport=createVectorBundleLoader({cacheBytes:0,load:async bundle=>{calls++;return Uint8Array.from(bundle.sha256===bundles[0].sha256?a:b).buffer;}});
 const loader=createHistoricRoleProgramLoader({index,pins:{...pins,windows},cacheBytes:0,planBytes:0,storedBudget:a.byteLength+b.byteLength,withBundle:transport.withBundle,decodeBundleMember:async(_,bytes)=>bytes,load:async asset=>transport.read(asset)});
 await loader.prepare(to,[address]);await loader.prepare(from,[address]);await loader.prepare(to,[address]);await loader.prepare(from,[address]);
 assert.equal(calls,2);assert.equal(loader.stats().storedBytes,a.byteLength+b.byteLength);
});

test('role far-view program uses the existing vector LOD formula and preserves raw semantic samples',async()=>{
 const {encodeVectorRoleProgram,decodeVectorRoleProgram,mergeVectorRolePrograms,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const {generalizeVectorRoleProgram,HISTORIC_ROLE_COARSE_TOLERANCE}=await import('../../../src/rendering/analytic-vector-role-lod.js');
 const {generalizeVectorWorld}=await import('../../../src/rendering/analytic-vector-display-lod.js');
 const raw=decodeVectorRoleProgram(encodeVectorRoleProgram(p)),coarse=decodeVectorRoleProgram(encodeVectorRoleProgram(generalizeVectorRoleProgram(raw)));
 assert.deepEqual(coarse.metadata.samples,raw.metadata.samples);
 const a=generalizeVectorWorld(mergeVectorRolePrograms([{address,roles:{territory:raw}}]),HISTORIC_ROLE_COARSE_TOLERANCE),b=mergeVectorRolePrograms([{address,roles:{territory:coarse}}]);
 for(let x=.05;x<4;x+=.11)for(let y=-1.95;y<2;y+=.11)assert.deepEqual(queryVectorWorld(a,x,y),queryVectorWorld(b,x,y));
});

test('historical role loader independently admits a bounded existing-LOD program only when explicitly requested',async()=>{
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const a=encodeVectorRoleProgram(p),b=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0});
 const ids=['1'.repeat(64),'2'.repeat(64)],pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},day='1924-12-31',assets=Object.fromEntries(ids.map((id,i)=>[id,{sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:[a,b][i].byteLength,compressedBytes:[a,b][i].byteLength}]));
 const exact=[[day,day,ids[0]]],blank=[[day,day,ids[1]]],index={schema:1,...pins,from:day,to:day,assets,coarseTolerance:.025,coarseByExact:{[ids[0]]:ids[1],[ids[1]]:ids[1]},roots:[{address,roles:{territory:exact,land:blank,water:blank,lake:blank}}]};
 const calls=[];const loader=createHistoricRoleProgramLoader({index,pins,load:async d=>{calls.push(d.sha256);return d.sha256===ids[0]?a:b;}});
 const {queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 assert.equal(queryVectorWorld(await loader.prepare(day,[address],{coarse:true}),1,0).territory.face,0);
 assert.deepEqual(calls,[ids[1]]);
 assert.equal(queryVectorWorld(await loader.prepare(day,[address]),1,0).territory.face,10);assert.deepEqual(calls,[ids[1],ids[0]]);
 const invalid=structuredClone(index);delete invalid.coarseByExact[ids[0]];assert.throws(()=>createHistoricRoleProgramLoader({index:invalid,pins,load:async()=>a}),/coarse role/);
});

test('far-view role bundles do not include exact-only bytes',async()=>{
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {createHash}=await import('node:crypto'),{gzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const from='1924-01-01',to='1924-12-31',assets={},files=new Map(),out=new Map();
 const ids=['exact','coarse'].map(x=>{const b=gzipSync(Buffer.from(x)),id=sha(b),url='assets/data/analytic-source/role-program-'+id+'.bin.gz';assets[id]={sha256:id,url,encoding:'gzip',decodedSha256:sha(Buffer.from(x)),decodedBytes:x.length,compressedBytes:b.length};files.set(url,b);return id;});
 const e=[[from,to,ids[0]]],index=bundleHistoricRolePrograms({from,to,assets,roots:[{address,roles:{territory:e,land:e,water:e,lake:e}}],coarseByExact:{[ids[0]]:ids[1]},coarseTolerance:.025},{read:p=>files.get(p),emit:(p,b)=>out.set(p,b),remove:()=>{}});
 assert.notEqual(index.assets[ids[0]].bundle.sha256,index.assets[ids[1]].bundle.sha256);
 assert.equal(out.get(index.assets[ids[1]].bundle.url).length,assets[ids[1]].compressedBytes);
});

test('far-view historical loader admits the entire globe under the established screen-error and resident bounds',async()=>{
 const {encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const raw=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0}),id='1'.repeat(64),day='1924-12-31',pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},asset={sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength},epoch=[[day,day,id]];
 const roots=Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:{territory:epoch,land:epoch,water:epoch,lake:epoch}}));
 const index={schema:1,...pins,from:day,to:day,roots,assets:{[id]:asset},coarseTolerance:.025,coarseByExact:{[id]:id}},camera=createGlobeCamera({center:[15,12],zoom:1.2317863042840913,bearing:0,pitch:0,roll:0},{width:390,height:844}),context={camera,viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3};
 let cullReads=0;const instrumented={...camera,frame:new Proxy({...camera.frame},{get(target,key){if(['eye','right','up','forward'].includes(key))cullReads++;return target[key];}})},observed={...context,camera:instrumented};
 const loader=createHistoricRoleProgramLoader({index,pins,planBytes:48*1024*1024,load:async()=>raw}),plan=loader.displayPlan(day,observed);
 assert.equal(plan.global,true);assert.equal(plan.coarse,true);assert.equal(plan.addresses.length,4050);
 assert.deepEqual(plan.addresses,roots.map(r=>r.address));assert.equal(cullReads,0,'global admission must not compute an unused visible region');
 assert.strictEqual(loader.displayPlan(day,context),plan,'unchanged global date admission must reuse the result, not rescan all roots');
 const lowMemory=createHistoricRoleProgramLoader({index,pins,planBytes:1024,load:async()=>raw}),local=lowMemory.displayPlan(day,observed);
 assert.equal(local.global,false);assert(cullReads>0,'local fallback still calculates exact visible region');
 const {planHistoricVectorNavigationRoots}=await import('../../../src/rendering/analytic-vector-world-loader.js');assert.deepEqual(local.addresses,planHistoricVectorNavigationRoots(context,-4));
 const near={...context,camera:createGlobeCamera({center:[15,12],zoom:8,bearing:0,pitch:0,roll:0},{width:390,height:844})};assert.equal(loader.displayPlan(day,near).coarse,false);
});

test('verified historical role plan cache is local, reuses identical receipts and rejects changed source or incomplete calendar',async()=>{
 const {historicTerritoryPlanKey,getHistoricRolePlan}=await import('../../../scripts/lib/globe-analytic-role-plan-cache.mjs'),from='1924-01-01',to='1924-12-31',compilerDigest='a'.repeat(64),addresses=[address];
 const source={closedPlanarVerified:true,bandBounds:[-2,2],latitudeEnvelope:[-2,2],segments:[{arcId:1,left:10,right:0,sourceSha256:'b'.repeat(64),offset:0,points:[[0,0],[1,1]],from:null,to:null}],arcEditions:new Map(),ownerHistories:new Map([[10,[{from,to,ids:['A']}]]])};
 const hierarchy={scopes:[],relations:[]},key=historicTerritoryPlanKey({scope:source,hierarchy,addresses,from,to,compilerDigest}),reuseMap=new Map(),reuse={get:(k,id)=>reuseMap.get(k+id),put:(k,id,v)=>reuseMap.set(k+id,v)};
 let computations=0;const compute=()=>{computations++;return{roots:[{address,epochs:[[from,to,'c'.repeat(64)]]}]};},opts={reuse,key,addresses,from,to,compute};
 await getHistoricRolePlan(opts);await getHistoricRolePlan(opts);assert.equal(computations,1);
 const moved=structuredClone(source);moved.segments[0].sourceSha256='d'.repeat(64);assert.notEqual(historicTerritoryPlanKey({scope:moved,hierarchy,addresses,from,to,compilerDigest}),key);
 const stale=structuredClone(source);stale.segments[0].points[0][0]=.1;assert.notEqual(historicTerritoryPlanKey({scope:stale,hierarchy,addresses,from,to,compilerDigest}),key);
 reuseMap.set('historical-role-plan-v1'+key,{roots:[{address,epochs:[[from,'1924-02-01','c'.repeat(64)]]}]});await getHistoricRolePlan(opts);assert.equal(computations,2);
});

test('an unchanged projected modern edition reuses its verified local structural keys across calendar days',async()=>{
 const {historicTerritoryPlanKey,getHistoricRolePlan}=await import('../../../scripts/lib/globe-analytic-role-plan-cache.mjs'),a='2026-12-31',b='2027-01-31',compilerDigest='a'.repeat(64),addresses=[address];
 const source={closedPlanarVerified:true,bandBounds:[-2,2],latitudeEnvelope:[-2,2],segments:[{arcId:1,left:10,right:0,sourceSha256:'b'.repeat(64),offset:0,points:[[0,0],[1,1]]}],arcEditions:new Map(),ownerHistories:new Map([[10,[{from:'2026-01-01',to:'9999-12-31',ids:['A']}]]])};
 const hierarchy={scopes:[],relations:[]},key=day=>historicTerritoryPlanKey({scope:{...source,projectedDay:day},hierarchy,addresses,from:day,to:day,compilerDigest});
 assert.equal(key(a),key(b));
 const map=new Map(),reuse={get:(k,id)=>map.get(k+id),put:(k,id,v)=>map.set(k+id,v)};let calls=0;
 await getHistoricRolePlan({reuse,key:key(a),addresses,from:a,to:a,compute:()=>{calls++;return{roots:[{address,epochs:[[a,a,'c'.repeat(64)]]}]};}});
 const out=await getHistoricRolePlan({reuse,key:key(b),addresses,from:b,to:b,compute:()=>{throw Error('unchanged edition recompiled');}});
 assert.equal(calls,1);assert.deepEqual(out.roots[0].epochs,[[b,b,'c'.repeat(64)]]);
});

test('historical coarse derived asset reuses authenticated compressed bytes by exact program and formula',async()=>{
 const {historicCoarseRoleAsset}=await import('../../../scripts/lib/globe-analytic-role-coarse-cache.mjs'),{encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js'),{createHash}=await import('node:crypto'),{gzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const raw=encodeVectorRoleProgram(p),bytes=gzipSync(raw,{level:6,mtime:0}),id=sha(bytes),exact={sha256:id,decodedSha256:sha(raw),compressedBytes:bytes.length,decodedBytes:raw.length,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz'},cache=new Map(),reuse={get:(k,id)=>cache.get(k+id),put:(k,id,v)=>cache.set(k+id,v)};
 let reads=0;const options={exact,read:()=>{reads++;return bytes;},formulaDigest:'a'.repeat(64),reuse};
 const first=historicCoarseRoleAsset(options),second=historicCoarseRoleAsset(options);assert.equal(reads,1);assert.equal(second.reused,true);assert.deepEqual(first.descriptor,second.descriptor);assert.deepEqual(first.bytes,second.bytes);
 historicCoarseRoleAsset({...options,formulaDigest:'b'.repeat(64)});assert.equal(reads,2);
});

test('historical physical plan cache does not invalidate for a palette-only frame or a different geographic band',async()=>{
 const {historicPhysicalPlanKey}=await import('../../../scripts/lib/globe-analytic-role-plan-cache.mjs');
 const from='1924-01-01',to='1924-12-31',mid='1924-07-01',compilerDigest='a'.repeat(64),addresses=[address],local={bounds:[-5,0],chunks:[{sha256:'b'.repeat(64),contentSha256:'c'.repeat(64)}]},remote={bounds:[20,25],chunks:[{sha256:'d'.repeat(64)}]};
 const manifest={frames:[{from,to,geometry:{land:'a'}}],geometry:{a:{role:'land',identities:[[1,'land']],bands:[local,remote]}}},key=m=>historicPhysicalPlanKey({manifest:m,role:'land',addresses,from,to,compilerDigest});
 const two=structuredClone(manifest);two.frames=[{from,to:'1924-06-30',geometry:{land:'a'}},{from:mid,to,geometry:{land:'b'}}];two.geometry.b={...two.geometry.a,bands:[local,{...remote,chunks:[{sha256:'e'.repeat(64)}]}]};
 assert.equal(key(two),key(manifest));two.geometry.b.bands=[{...local,chunks:[{sha256:'f'.repeat(64)}]},remote];assert.notEqual(key(two),key(manifest));
});

test('spatial epoch planner only evaluates roots affected by a certified face or geometry change',async()=>{
 const {planHistoricVectorRoleEpochsSpatial}=await import('../../../scripts/lib/globe-analytic-role-spatial-epochs.mjs'),from='1924-01-01',mid='1924-07-01',to='1924-12-31',other={...address,x:55};
 const source={closedPlanarVerified:true,segments:[{arcId:1,left:10,right:0,points:[[.1,0],[1,1]]},{arcId:2,left:20,right:0,points:[[41,0],[42,1]]}],arcEditions:new Map([[1,{variants:[]}],[2,{variants:[]}]]),ownerHistories:new Map([[10,[{from,to,ids:['A']}]], [20,[{from,to:'1924-06-30',ids:['B']}] ]])};
 const evaluated=[];const plan=planHistoricVectorRoleEpochsSpatial({source,compiler:{vectorEpochFingerprint(day,a){evaluated.push([day,a.x]);return{structuralKey:a.x===address.x?'a':day===from?'b':'c'};}},addresses:[address,other],from,to});
 assert.deepEqual(evaluated,[[from,address.x],[from,other.x],[mid,other.x]]);assert.deepEqual(plan.roots.map(r=>r.epochs.length),[1,2]);
});

test('outer gzip role transport decodes each verified member once and preserves exact role identities',async()=>{
 const {bundleHistoricRolePrograms}=await import('../../../scripts/lib/globe-analytic-vector-transport.mjs');
 const {createVectorBundleLoader,createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {encodeVectorRoleProgram,queryVectorWorld}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createHash}=await import('node:crypto'),{gzipSync,gunzipSync}=await import('node:zlib'),sha=b=>createHash('sha256').update(b).digest('hex');
 const day='1924-12-31',pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},assets={},files=new Map(),bundles=new Map();
 const ids=[0,10].map(face=>{const raw=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face,faces:face?[face]:[]}],maxDepth:0,maxSlabs:0,maxRuns:0}),stored=gzipSync(raw,{level:6,mtime:0}),id=sha(stored),url='assets/data/analytic-source/role-program-'+id+'.bin.gz';assets[id]={sha256:id,url,encoding:'gzip',decodedSha256:sha(raw),decodedBytes:raw.byteLength,compressedBytes:stored.length};files.set(url,stored);return id;});
 const epoch=id=>[[day,day,id]],index=bundleHistoricRolePrograms({schema:1,...pins,from:day,to:day,assets,roots:[{address,roles:{territory:epoch(ids[1]),land:epoch(ids[0]),water:epoch(ids[0]),lake:epoch(ids[0])}}],coarseByExact:Object.fromEntries(ids.map(id=>[id,id])),coarseTolerance:.025},{read:p=>files.get(p),emit:(p,b)=>bundles.set(p,b),remove:()=>{},outerGzip:true});
 const a=index.assets[ids[1]],b=index.assets[ids[0]];assert.equal(a.bundle.memberEncoding,'decoded');assert.equal(a.bundle.encoding,'gzip');assert.deepEqual(a.bundle,b.bundle);
 const whole=gunzipSync(bundles.get(a.bundle.url));assert.equal(sha(whole),a.bundle.decodedSha256);let downloads=0;
 const transport=createVectorBundleLoader({load:async spec=>{downloads++;const bytes=gunzipSync(bundles.get(spec.url));return Uint8Array.from(bytes).buffer;}});
 const loader=createHistoricRoleProgramLoader({index,pins,load:()=>{throw Error('standalone not expected');},withBundle:transport.withBundle,decodeBundleMember:async(spec,raw)=>{assert.equal(sha(Buffer.from(raw)),spec.decodedSha256);assert.equal(raw.byteLength,spec.decodedBytes);return raw;}});
 assert.equal(queryVectorWorld(await loader.prepare(day,[address],{coarse:true}),1,0).territory.face,10);assert.equal(downloads,1);
 // The already installed territorial program has only one admitted use.
 // Retain raw bytes for the shared physical program only, not for both.
 const wholeIndex={...index,roots:Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:index.roots[0].roles}))},direct=createHistoricRoleProgramLoader({index:wholeIndex,pins,load:()=>{throw Error('standalone not expected');},withBundle:transport.withBundle,decodeBundleMember:async(spec,raw)=>{assert.equal(sha(Buffer.from(raw)),spec.decodedSha256);return raw;},planBytes:48*1024*1024,pagedBudget:24*1024*1024,storedBudget:1024*1024});
 const world=await direct.prepare(day,wholeIndex.roots.map(r=>r.address),{coarse:true});assert(world.pagedRows);assert.equal(direct.stats().storedMembers,1);assert.equal(downloads,1);direct.clear();
 const broken=structuredClone(index);broken.assets[ids[1]].bundleOffset++;assert.throws(()=>createHistoricRoleProgramLoader({index:broken,pins,load:async()=>null}),/bundle/);
});

test('historical date preparation prefetches only missing coarse transport without decoding or duplicating a completed date',async()=>{
 const {createHistoricRoleProgramLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js'),{encodeVectorRoleProgram}=await import('../../../src/rendering/analytic-vector-world.js'),{createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const a='1'.repeat(64),b='2'.repeat(64),day='1924-12-31',to='1925-01-31',pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},raw=encodeVectorRoleProgram({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:0,faces:[]}],maxDepth:0,maxSlabs:0,maxRuns:0}),spec=id=>({sha256:id,url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',encoding:'gzip',decodedSha256:id,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength}),assets={[a]:spec(a),[b]:spec(b)},list=[[day,'1925-01-01',a],['1925-01-02',to,b]],roots=Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:{territory:list,land:list,water:list,lake:list}})),index={schema:1,...pins,from:day,to,roots,assets,coarseTolerance:.025,coarseByExact:{[a]:a,[b]:b}};
 const camera=createGlobeCamera({center:[15,12],zoom:1.2317863042840913,bearing:0,pitch:0,roll:0},{width:390,height:844}),ctx={camera,viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3},prefetch=[],loaded=[];
 const loader=createHistoricRoleProgramLoader({index,pins,planBytes:48*1024*1024,load:async s=>{loaded.push(s.sha256);return raw;},prepareBundles:async specs=>prefetch.push(specs.map(s=>s.sha256))});
 await loader.prefetch(day,ctx);assert.deepEqual(prefetch,[[a]]);assert.deepEqual(loaded,[]);
 await loader.prepare(day,loader.displayPlan(day,ctx).addresses,{coarse:true});await loader.prefetch(day,ctx);assert.deepEqual(prefetch,[[a]]);
 await loader.prefetch(to,ctx);assert.deepEqual(prefetch,[[a],[b]]);assert.deepEqual(loaded,[a]);loader.clear();
});

test('actual exact navigation intent starts only the existing bundle flight before source preparation and joins it after cancellation',async()=>{
 const {createVectorWorldLoader,createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const raw=encodeVectorWorldChunk(mergeVectorWorldPacks([{address,roles:{territory:p,land:p}}]),[address],[[10,['A']]]);
 const bundle={sha256:'bundle',compressedBytes:raw.byteLength,decodedBytes:raw.byteLength},asset={sha256:'exact',decodedBytes:raw.byteLength,compressedBytes:raw.byteLength,bundle,bundleOffset:0},coarseAsset={...asset,sha256:'coarse',bundle:{...bundle,sha256:'coarse-bundle'}};
 const index={chunks:[{x:address.x,y:address.y,count:1,asset,coarseAsset,coarseTolerance:.025}],day,range:{from:day,to:day}};
 const cAt=z=>({camera:createGlobeCamera({center:[1,0],zoom:z},{width:390,height:844}),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3});
 let downloads=0,decodes=0,release;const bundles=createVectorBundleLoader({cacheBytes:raw.byteLength*2,load:()=>{downloads++;return new Promise(resolve=>release=()=>resolve(Uint8Array.from(raw).buffer));}});
 const loader=createVectorWorldLoader({prepareBundles:bundles.prepare,load:async a=>{decodes++;return bundles.read(a);}});
 try{assert.equal(await loader.prefetch(index,cAt(2.347)),false);assert.equal(downloads,0);
  const controller=new AbortController(),prefetch=loader.prefetch(index,cAt(3.428),{signal:controller.signal});await Promise.resolve();assert.equal(downloads,1);assert.equal(decodes,0,'bundle read begins without merging a future camera');
  controller.abort();const admitted=loader.prepare(index,cAt(3.428));await Promise.resolve();assert.equal(downloads,1,'actual request joins exact in-flight bundle');release();
  await assert.rejects(prefetch,{name:'AbortError'});const result=await admitted;assert(result.covers(cAt(3.428)));assert.equal(downloads,1);assert.equal(decodes,1);assert.strictEqual(await loader.prepare(index,cAt(3.428)),result);assert.equal(await loader.prefetch(index,cAt(3.428)),false);
 }finally{loader.clear();bundles.clear();}
});

test('queued exact navigation prefetch overlaps mixed standalone and bundle flights within the shared decode budget',async()=>{
 const {createVectorWorldLoader,createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const rows=[0,1,2].map(i=>{const a={...address,x:address.x+i},raw=encodeVectorWorldChunk(mergeVectorWorldPacks([{address:a,roles:{territory:p,land:p}}]),[a],[[10,['A']]]),asset={sha256:'exact-'+i,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength};return{a,raw,asset};});
 const bundle={sha256:'bundle',compressedBytes:rows[0].raw.byteLength,decodedBytes:rows[0].raw.byteLength};Object.assign(rows[0].asset,{bundle,bundleOffset:0});
 const index={chunks:rows.map(({a,asset},i)=>({x:a.x,y:a.y,count:1,asset,coarseAsset:{...asset,sha256:'coarse-'+i},coarseTolerance:.025})),day,range:{from:day,to:day}},ctx={camera:createGlobeCamera({center:[3,0],zoom:3.428},{width:390,height:844}),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3};
 const transfers=[],decodes=[],release=new Map();let active=0,peak=0;
 const delayed=(id,raw)=>{transfers.push(id);return new Promise(resolve=>release.set(id,()=>resolve(Uint8Array.from(raw).buffer)));};
 const bundles=createVectorBundleLoader({cacheBytes:rows[0].raw.byteLength*2,load:()=>delayed('bundle',rows[0].raw)});
 const loader=createVectorWorldLoader({concurrent:2,cacheBytes:1024*1024,prepareBundles:bundles.prepare,load:async a=>{decodes.push(a.sha256);active++;peak=Math.max(peak,active);try{return await(a.bundle?bundles.read(a):delayed(a.sha256,rows.find(r=>r.asset===a).raw));}finally{active--;}}});
 try{const controller=new AbortController(),prefetch=loader.prefetch(index,ctx,{signal:controller.signal}),prefetchResult=prefetch.catch(e=>e);await new Promise(r=>setImmediate(r));
  assert.deepEqual(new Set(transfers),new Set(['bundle','exact-1','exact-2']),'all actual standalone transfers must begin in parallel with bundle prefetch');assert.deepEqual(new Set(decodes),new Set(['exact-1','exact-2']));assert.equal(loader.stats().plans,0,'never merge or publish a speculative future view');
  controller.abort();const actual=loader.prepare(index,ctx);release.get('bundle')();await new Promise(r=>setImmediate(r));assert.equal(active,2);release.get('exact-1')();await new Promise(r=>setImmediate(r));release.get('exact-2')();
  const world=await actual;await prefetchResult;assert(world.covers(ctx));assert.equal(transfers.length,3);assert.equal(decodes.length,3);assert.equal(peak,2,'normal request shares the same bounded decode admission');assert.strictEqual(await loader.prepare(index,ctx),world);assert.equal(transfers.length,3);
 }finally{loader.clear();bundles.clear();}
});

test('standalone intent reserves spare bytes and cancellation stops unstarted chunks without losing existing immutable reads',async()=>{
 const {createVectorWorldLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const rows=[0,1,2].map(i=>{const a={...address,x:address.x+i},raw=encodeVectorWorldChunk(mergeVectorWorldPacks([{address:a,roles:{territory:p,land:p}}]),[a],[[10,['A']]]);return{a,raw,asset:{sha256:'exact-'+i,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength}};});
 const index={chunks:rows.map(({a,asset})=>({x:a.x,y:a.y,count:1,asset})),day,range:{from:day,to:day}},ctx={camera:createGlobeCamera({center:[3,0],zoom:3.428},{width:390,height:844}),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3};
 let calls=0;const tight=createVectorWorldLoader({cacheBytes:Math.min(...rows.map(r=>r.raw.byteLength)),prepareBundles:async()=>{},load:async a=>{calls++;return rows.find(r=>r.asset===a).raw;}});
 try{await tight.prefetch(index,ctx);assert.equal(calls,0,'no speculative allocation beyond spare decoded plus packed bytes');assert.equal(tight.stats().chunks,0);}finally{tight.clear();}
 const loads=[],release=[];const loader=createVectorWorldLoader({cacheBytes:1024*1024,concurrent:1,prepareBundles:async()=>{},load:a=>new Promise(resolve=>{loads.push(a.sha256);release.push(()=>resolve(rows.find(r=>r.asset===a).raw));})});
 try{const controller=new AbortController(),pending=loader.prefetch(index,ctx,{signal:controller.signal}),result=pending.catch(e=>e);await new Promise(r=>setImmediate(r));assert.deepEqual(loads,['exact-0']);
  controller.abort();release.shift()();assert.equal((await result).name,'AbortError');assert.deepEqual(loads,['exact-0']);assert.equal(loader.stats().chunks,1,'started immutable chunk remains reusable after reversal');
  const actual=loader.prepare(index,ctx);await new Promise(r=>setImmediate(r));release.shift()();await new Promise(r=>setImmediate(r));release.shift()();assert((await actual).covers(ctx));assert.deepEqual(loads,['exact-0','exact-1','exact-2']);
 }finally{loader.clear();}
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

test('admitted paged exact kind-0 physical roles skip empty raw RPC roots and preserve exact missing subset',async()=>{
 const {createHistoricUniformPhysicalCache,historicPhysicalDemand,validateHistoricPhysicalDemand}=await import('../../../src/rendering/analytic-historic-uniform-physical.js'),{sha256String}=await import('../../../src/rendering/globe-analytic-sha256.js'),hash=x=>sha256String(JSON.stringify(x));
 const day='1924-12-31',sourceDigest='a'.repeat(64),archiveSha256='b'.repeat(64),geometry={},frame={from:day,to:day,geometry:{}},bands=Array.from({length:36},(_,i)=>({bounds:[-90+5*i,-85+5*i],chunks:[]}));
 for(const [i,role]of ['land','water','lake'].entries()){const g={role,closedPlanarVerified:true,bands,identities:[[i+1,JSON.stringify([role,role])]]},key=hash(g);geometry[key]=g;frame.geometry[role]=key;}
 const manifest={frames:[frame],geometry},physicalSha256=hash(manifest),cache=createHistoricUniformPhysicalCache({manifest,manifestSha256:physicalSha256,sourceDigest,archiveSha256,modernDay:day});
 const roots=new Float32Array(4050*4);roots.fill(-1);roots.set([4050,4051,4052,4053]);const table=[[0,0,0,0],[0,1,0,0],[0,2,0,0],[0,3,0,0]],pagedRows={roots,usedRows:4054,rowAt:i=>table[i-4050]},world={pagedRows,rootCount:4050,rootCols:90,rootRows:45,physical:[{land:false,waters:[]},{land:true,waters:[]},{land:false,waters:['water']},{land:false,waters:['lake']}],sourceDigest,archiveSha256,physicalSha256,day};
 assert.throws(()=>cache.remember({...world,physicalSha256:'c'.repeat(64)}),/mismatch/);cache.remember(world);
 const a={depth:-4,x:0,y:0},b={depth:-4,x:1,y:0},c={depth:-4,x:2,y:0},reuse=cache.materialize(day,a);
 assert.deepEqual(Object.keys(reuse),['land','water','lake']);assert.deepEqual(reuse.land.samples,[{kind:'face',face:1,faces:[1]}]);assert.deepEqual(reuse.water.samples,[{kind:'face',face:2,faces:[2]}]);assert.deepEqual(reuse.lake.samples,[{kind:'face',face:3,faces:[3]}]);
 assert.deepEqual(cache.materialize(day,{...a,depth:-3}),{});assert.deepEqual(cache.materialize(day,b),{});
 const demand=historicPhysicalDemand([a,b,c],[[],['water'],['land','lake']]);assert.deepEqual(demand.addresses,[b,c]);assert.deepEqual(demand.rolesByAddress,[['water'],['land','lake']]);
 const result={day,sourceDigest,rows:[{address:b,roles:{water:reuse.water}},{address:c,roles:{land:reuse.land,lake:reuse.lake}}]};
 assert.deepEqual(validateHistoricPhysicalDemand(demand,result,{day,sourceDigest,count:3}),[{},result.rows[0].roles,result.rows[1].roles]);
 assert.throws(()=>validateHistoricPhysicalDemand(demand,{...result,rows:result.rows.slice(1)},{day,sourceDigest,count:3}),/mismatch/);
 assert.deepEqual(validateHistoricPhysicalDemand(historicPhysicalDemand([a],[[]]),null,{day,sourceDigest,count:1}),[{}]);
});

test('bounded exact queued-intent assembly shares one immutable source plan with the actual covered camera',async()=>{
 const {createVectorWorldLoader,createVectorBundleLoader}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {mergeVectorWorldPacks,encodeVectorWorldChunk}=await import('../../../src/rendering/analytic-vector-world.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const rows=[0,1,2].map(i=>{const a={...address,x:address.x+i},raw=encodeVectorWorldChunk(mergeVectorWorldPacks([{address:a,roles:{territory:p,land:p}}]),[a],[[10,['A']]]),asset={sha256:'exact-'+i,decodedBytes:raw.byteLength,compressedBytes:raw.byteLength};return{a,raw,asset};});
 const bundle={sha256:'bundle',compressedBytes:rows[0].raw.byteLength,decodedBytes:rows[0].raw.byteLength};Object.assign(rows[0].asset,{bundle,bundleOffset:0});
 const index={chunks:rows.map(({a,asset},i)=>({x:a.x,y:a.y,count:1,asset,coarseAsset:{...asset,sha256:'coarse-'+i},coarseTolerance:.025})),day,range:{from:day,to:day},sourceDigest:'a'.repeat(64)};
 const cAt=z=>({camera:createGlobeCamera({center:[3,0],zoom:z},{width:390,height:844}),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3,day,sourceDigest:index.sourceDigest,generation:1,contextRevision:0,navigationEpoch:2});
 const forecast=cAt(3.1),actualContext=cAt(3.428),transfers=[],decodes=[],release=new Map();
 const delayed=(id,raw)=>{transfers.push(id);return new Promise(resolve=>release.set(id,()=>resolve(Uint8Array.from(raw).buffer)));};
 const bundles=createVectorBundleLoader({cacheBytes:rows[0].raw.byteLength*2,load:()=>delayed('bundle',rows[0].raw)});
 const loader=createVectorWorldLoader({concurrent:2,cacheBytes:4*1024*1024,planBytes:4*1024*1024,prepareBundles:bundles.prepare,load:async a=>{decodes.push(a.sha256);return a.bundle?bundles.read(a):delayed(a.sha256,rows.find(r=>r.asset===a).raw);}});
 const tick=()=>new Promise(r=>setImmediate(r));
 try{
  assert.equal(await loader.preflight(index,cAt(2.347)),false,'coarse-admitted intent does not assemble');
  assert.equal(await loader.preflight(index,forecast,{canContinue:()=>false}),false,'pressure guard declines');
  const controller=new AbortController(),early=loader.preflight(index,forecast,{signal:controller.signal}),earlyResult=early.catch(e=>e);await tick();assert.deepEqual(new Set(transfers),new Set(['bundle','exact-1','exact-2']));assert.equal(loader.stats().plans,0);
  const foreground=loader.prepare(index,actualContext);await tick();controller.abort();release.get('bundle')();release.get('exact-1')();await tick();assert(decodes.includes('exact-0'));release.get('exact-2')();
  const world=await foreground;assert(world.covers(actualContext));assert.equal((await earlyResult).name,'AbortError');assert.equal(transfers.length,3);assert.equal(decodes.length,3);
  assert.strictEqual(await loader.prepare(index,actualContext),world);assert.equal(loader.stats().plans,1);
  assert.equal(loader.stats().sourcePreflightAdopted,1);assert.equal(loader.stats().sourcePreflightAssembled,1,'foreground shares one source merge');
 }finally{loader.clear();bundles.clear();}
 const fast=createVectorWorldLoader({cacheBytes:4*1024*1024,planBytes:4*1024*1024,prepareBundles:async()=>{},load:async a=>rows.find(r=>r.asset===a).raw});
 try{assert.equal(await fast.preflight(index,forecast),true);assert.equal(fast.stats().sourcePreflightAssembled,1);const world=await fast.prepare(index,actualContext);assert(world.covers(actualContext));assert.equal(fast.stats().sourcePreflightAdopted,1);assert.strictEqual(await fast.prepare(index,actualContext),world);}finally{fast.clear();}
 let permits=true;const loaded=[];let unblock;const pressure=createVectorWorldLoader({cacheBytes:4*1024*1024,planBytes:4*1024*1024,concurrent:1,prepareBundles:async()=>{},load:async a=>{loaded.push(a.sha256);if(!unblock)await new Promise(r=>unblock=r);return rows.find(r=>r.asset===a).raw;}});
 try{const pending=pressure.preflight(index,forecast,{canContinue:()=>permits}).catch(e=>e);await tick();assert.equal(loaded.length,1);permits=false;unblock();assert.equal((await pending).name,'AbortError');assert.equal(pressure.stats().plans,0);assert.equal(pressure.stats().sourcePreflightAssembled,0);assert((await pressure.prepare(index,actualContext)).covers(actualContext));assert.equal(new Set(loaded).size,loaded.length,'foreground reuses prior admitted immutable chunk');}finally{pressure.clear();}
 let releaseMismatch;const mismatchLoads=[];const mismatch=createVectorWorldLoader({cacheBytes:4*1024*1024,planBytes:4*1024*1024,concurrent:1,prepareBundles:async()=>{},load:async a=>{mismatchLoads.push(a.sha256);if(!releaseMismatch)await new Promise(r=>releaseMismatch=r);return rows.find(r=>r.asset===a).raw;}});
 try{const pending=mismatch.preflight(index,forecast).catch(e=>e);await tick();const actual=mismatch.prepare(index,{...actualContext,navigationEpoch:actualContext.navigationEpoch+1});releaseMismatch();assert.equal((await pending).name,'AbortError');assert((await actual).covers(actualContext));assert.equal(mismatch.stats().sourcePreflightAssembled,0,'superseded navigation cannot publish a speculative plan');assert.equal(mismatch.stats().sourcePreflightAdopted,0);assert.equal(new Set(mismatchLoads).size,mismatchLoads.length);}finally{mismatch.clear();}
 const tight=createVectorWorldLoader({cacheBytes:rows[0].raw.byteLength,planBytes:rows[0].raw.byteLength,prepareBundles:async()=>{},load:async()=>{throw Error('speculative allocation over budget');}});
 try{assert.equal(await tight.preflight(index,forecast),false);assert.equal(tight.stats().plans,0);}finally{tight.clear();}
});
