import test from 'node:test';
import assert from 'node:assert/strict';
import {crossingIndex} from '../../../scripts/lib/face-crossings.mjs';
import {bindFaceWorld} from '../../../src/rendering/signed-face-world.js';
import {queryVectorWorld} from '../../../src/rendering/analytic-vector-world.js';
const address={depth:-4,x:45,y:22};
const p={nodes:[[2,0,3]],children:[],slabs:[[0,.25,0,1],[.25,.75,1,3],[.75,1,4,1]],
 runs:[[1,1,0],[.125,.125,0],[.5,.5,1],[1,1,0],[1,1,0]],samples:[{kind:'face',face:0,faces:[]},{kind:'face',face:10,faces:[10]}]};
const edge=(left,right,points)=>({left,right,points,crossings:crossingIndex(points)});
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
test('vector GPU surface binds a structural float texture and retains it across zoom',async()=>{
 const points=[[.5,-1],[2,-1],[2,1],[.5,1],[.5,-1]];
 const {createThreeAnalyticWorldAtlasSurface}=await import('../../../src/rendering/three-analytic-world-atlas-surface.js');
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 class V{set(...v){this.v=v;}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v);}dispose(){}}class Mesh{constructor(geo,material){this.geometry=geo;this.material=material;}}class Texture{constructor(data,width,height,format,type){this.image={data,width,height};this.type=type;}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:3,NearestFilter:4,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const scene={add(){},remove(){}},atlas=bindFaceWorld([[edge(10,0,points)],[],[],[]],{}),palette=new Uint8Array((atlas.territory.length+atlas.physical.length)*8);
 const ctx=zoom=>({camera:createGlobeCamera({center:[1,0],zoom},{width:10,height:10}),width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[0,0,0,255]}});
 const surface=createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize:2048,enableDirectStrokes:false});surface.present({atlas,palette},ctx(2));
 const t=surface.mesh.material.uniforms.vectorTable.value;
 assert.equal(t.type,THREE.FloatType);assert.equal(surface.stats().vectorUploads,1);
 assert.match(surface.mesh.material.fragmentShader,/queryProgram/);
 surface.present({atlas,palette},ctx(12));assert.equal(surface.mesh.material.uniforms.vectorTable.value,t);assert.equal(surface.stats().vectorUploads,1);
 assert.equal(surface.mesh.material.uniforms.nearView.value,1);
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
