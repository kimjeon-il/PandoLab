import test from 'node:test';import assert from 'node:assert/strict';import {packAtlasIndices,packVectorRootConstants,vectorTextureLayout,vectorStrokePrecision,selectVectorStrokePlan,createThreeAnalyticWorldAtlasSurface} from '../../../src/rendering/three-analytic-world-atlas-surface.js';import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
test('large geographic atlas packs into a WebGL2-minimum texture without changing source IDs',()=>{const a={w:4,h:2,ti:Uint16Array.from([1,2,3,256,257,258,259,65534]),pi:Uint16Array.from([44,45,46,47,48,49,50,51])};const p=packAtlasIndices(a,3);assert.deepEqual([p.width,p.height],[3,3]);const d=new DataView(p.bytes.buffer);for(let i=0;i<a.w*a.h;i++){assert.equal(d.getUint16(i*4,true),a.ti[i]);assert.equal(d.getUint16(i*4+2,true),a.pi[i]);}assert.throws(()=>packAtlasIndices(a,2),/texture limit/);});
test('GPU world surface reuses geographic index and palette on camera changes, recolors only changed palette',()=>{class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geo,material){this.geometry=geo;this.material=material}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};const scene={rows:[],add(v){this.rows.push(v)},remove(v){this.rows=this.rows.filter(x=>x!==v)}};const a={w:2,h:1,ti:new Uint16Array([0,1]),pi:new Uint16Array([0,0]),territory:[{},{}],physical:[{}]};const palette=new Uint8Array(24),s=createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize:2048});const ctx=zoom=>({camera:createGlobeCamera({center:[0,0],zoom},{width:10,height:10}),width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[0,0,0,255]}});s.present({atlas:a,palette},ctx(1));assert.equal(s.mesh.material.uniforms.fastMotion?.value,0);s.present({atlas:a,palette:palette.slice()},{...ctx(2),moving:true});assert.equal(s.mesh.material.uniforms.fastMotion?.value,1);assert.equal(s.stats().indexUploads,1);assert.equal(s.stats().paletteUploads,1);const changed=palette.slice();changed[0]=1;const colorTexture=s.mesh.material.uniforms.atlasPalette.value;s.present({atlas:a,palette:changed},ctx(2));assert.strictEqual(s.mesh.material.uniforms.atlasPalette.value,colorTexture);assert.equal(colorTexture.image.data[0],1);assert.equal(s.stats().indexUploads,1);assert.equal(s.stats().paletteUploads,2);const detail=()=>({bytes:new Uint8Array(32),lookup:new Uint8Array(23*45*4),width:8,height:1,resolution:16}),da=detail(),db=detail();s.present({atlas:a,palette:changed,detail:da},ctx(2));const originalTexture=s.mesh.material.uniforms.detailIds.value;s.present({atlas:a,palette:changed,detail:db},ctx(2));s.present({atlas:a,palette:changed,detail:da},ctx(2));assert.strictEqual(s.mesh.material.uniforms.detailIds.value,originalTexture,'returning to a recent detail plan must reuse its GPU texture');assert.equal(s.stats().detailUploads,2);s.hide();assert.equal(s.mesh.visible,false);s.reset();s.present({atlas:a,palette},ctx(2));assert.equal(s.stats().indexUploads,2);assert.equal(s.stats().paletteUploads,3);s.dispose();assert.equal(scene.rows.length,0);});
test('separate vector cache budget retains two plans and AA uses actual framebuffer scale',()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height}}dispose(){}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:{add(){},remove(){}},maxTextureSize:2048,detailCacheBytes:16,vectorCacheBytes:320});
 const a=()=>({rows:new Float32Array(16),territory:[{}],physical:[{land:false,waters:[]}]});
 const [one,two]=[a(),a()],palette=new Uint8Array(16),camera=createGlobeCamera({center:[0,0],zoom:1},{width:10,height:10});
 const c={camera,width:15,height:15,viewportWidth:10,viewportHeight:10,dpr:3,style:{backgroundRGBA:[255,255,255,255],strokeStyles:{country:{rgba:[0,0,0,255],width:.72,alpha:1},'hydro-boundary':{rgba:[0,0,0,255],width:1,alpha:1}},water:new Map()}};
 s.present({atlas:one,palette},c);s.present({atlas:one,palette},{...c,camera:createGlobeCamera({center:[1,0],zoom:1},{width:10,height:10})});assert.equal(s.stats().physicalMetaBuilds,1);assert.equal(s.mesh.material.uniforms.vectorLayers.value,2,'entirely hidden water and lake programs cannot affect display');const tex=s.mesh.material.uniforms.vectorTable.value;s.present({atlas:two,palette},c);s.present({atlas:one,palette},c);
 assert.equal(s.stats().vectorUploads,2);assert.equal(s.stats().physicalMetaBuilds,2);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,tex);assert.equal(s.mesh.material.uniforms.dpr.value,1.5);assert.equal(s.mesh.material.uniforms.hydroWidth.value,1);const style=(water,lakes=true)=>({...c.style,water:new Map(water),lakes});for(const [water,lakes,expected] of [[[['W',{visible:true,builtin:false}],['L',{visible:false,builtin:true}]],true,3],[[['W',{visible:true,builtin:false}],['L',{visible:true,builtin:true}]],true,4],[[['W',{visible:true,builtin:false}],['L',{visible:true,builtin:true}]],false,3],[[['L',{visible:true,builtin:true}]],true,4], [[],true,2]]){s.present({atlas:one,palette}, {...c,style:style(water,lakes)});assert.equal(s.mesh.material.uniforms.vectorLayers.value,expected);}assert.equal(s.stats().vectorUploads,2);s.dispose();
});

test('returning to a resident vector plan retains its distinct GPU palette and ownership textures',()=>{
 class V{set(...v){this.v=v}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v)}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}class Texture{constructor(data,width,height){this.image={data,width,height};this.disposed=false}dispose(){this.disposed=true}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Texture,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 const s=createThreeAnalyticWorldAtlasSurface(THREE,{scene:{add(){},remove(){}},maxTextureSize:2048,vectorCacheBytes:512});
 const plan=(color,id)=>({atlas:{rows:new Float32Array(16),territory:[{}],physical:[{land:false,waters:[id]}]},palette:Uint8Array.from([color,0,0,255,0,0,0,0,0,0,0,255,0,0,0,255]),ownerMeta:{meta:Uint8Array.from([color,0,0,0]),roles:new Uint8Array(4)}});
 const a=plan(1,'A'),b=plan(2,'B'),camera=createGlobeCamera({center:[0,0],zoom:1},{width:10,height:10});
 const c={camera,width:10,height:10,viewportWidth:10,viewportHeight:10,dpr:1,style:{backgroundRGBA:[255,255,255,255],water:new Map([['A',{visible:true}],['B',{visible:false}]])}};
 const refs=()=>['vectorTable','rootTable','atlasPalette','ownerMeta','ownerRoles','physicalMeta'].map(k=>s.mesh.material.uniforms[k].value);
 s.present(a,c);const old=refs();s.present(b,c);assert(old.every(t=>!t.disposed),'leaving view must not dispose resident GPU paint');s.present(a,c);
 assert.deepEqual(refs(),old);assert.equal(s.stats().vectorUploads,2);assert.equal(s.stats().paletteUploads,2);assert.equal(s.stats().physicalMetaBuilds,2);s.dispose();assert(old.every(t=>t.disposed));
});

test('GPU root constants inline uniform sample pointers without mutating canonical vector rows',()=>{const rows=new Float32Array([1,2,-1,3,0,7,0,0,1,9,0,0,0,0,0,0]);const before=rows.slice(),p=packVectorRootConstants({rows,rootCount:1},16);assert.deepEqual([...p.data],[-9,2,-1,-2]);assert.deepEqual(rows,before);});

test('vector table addressing uses exact integer texels and power-of-two rows',()=>{
 assert.deepEqual(vectorTextureLayout(4050,4096),{width:4096,height:1,mask:4095,shift:12});
 assert.deepEqual(vectorTextureLayout(4050,2048),{width:2048,height:2,mask:2047,shift:11});
 const layout=vectorTextureLayout(2421751,8192);assert(layout.height<=8192);
 for(const i of [0,8191,8192,123456,2421750])assert.equal((i>>layout.shift)*layout.width+(i&layout.mask),i);
 assert.throws(()=>vectorTextureLayout(17,3),/capacity/);
});

test('local vector stroke precision scales to detailed views without imposing a zoom cap',()=>{
 const make=zoom=>({camera:createGlobeCamera({center:[15,12],zoom},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3});
 const far=vectorStrokePrecision(make(1.23),true),local=vectorStrokePrecision(make(9),false);
 assert.equal(far.toleranceRoot,.003);assert(local.toleranceRoot<far.toleranceRoot);assert(local.maxSpanRoot<far.maxSpanRoot);
 assert.equal(vectorStrokePrecision(make(24),false),null,'very close views retain the original exact local coordinate renderer, not a zoom limit');
});

test('selects a retained coarse stroke plan only within its screen error bound, then a tighter ready plan',()=>{
 const c=zoom=>({camera:createGlobeCamera({center:[15,12],zoom},{width:390,height:844}),width:1170,height:2532,viewportWidth:390,viewportHeight:844,dpr:3});
 const coarse=vectorStrokePrecision(c(1.23),true),fine=vectorStrokePrecision(c(9),false);
 assert.equal(selectVectorStrokePlan([coarse,fine],c(1.23)),coarse);
 assert.equal(selectVectorStrokePlan([coarse],c(9)),undefined);
 assert.equal(selectVectorStrokePlan([coarse,fine],c(9)),fine);
 assert.equal(selectVectorStrokePlan([fine],c(24)),undefined);
});
