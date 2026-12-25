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
 const {planHistoricVectorRoots}=await import('../../../src/rendering/analytic-vector-world-loader.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 const camera=createGlobeCamera({center:[18.5,49.8],zoom:12},{width:390,height:740});
 const plan=planHistoricVectorRoots({camera,viewportWidth:390,viewportHeight:740},-1);
 assert(plan.length<12&&plan.length>0);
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
