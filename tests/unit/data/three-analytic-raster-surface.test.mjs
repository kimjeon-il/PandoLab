import test from 'node:test';import assert from 'node:assert/strict';
const code=await import('../../../src/rendering/three-analytic-raster-surface.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return{};throw e});
test('same raster survives label redraw but uploads again for a restored context',()=>{
 const {THREE,scene}=fake(),s=code.createThreeAnalyticRasterSurface(THREE,{scene});
 const frame={status:'ready',width:1,height:1,contextRevision:0},pixels=new Uint8Array(4);
 s.present(frame,pixels);const texture=s.mesh.material.uniforms.rasterTexture.value;
 texture.needsUpdate=false;s.hide();s.present(frame,pixels);assert(s.mesh.visible);assert.equal(texture.needsUpdate,false);
 s.present({...frame,contextRevision:1},pixels);assert.equal(texture.needsUpdate,true);s.dispose();
});
function fake(){
 const state={geometry:0,textures:0,disposed:0,geometryDisposed:0,materialDisposed:0};
 class BufferGeometry{constructor(){state.geometry++;this.attrs={};}setAttribute(k,a){this.attrs[k]=a;}dispose(){state.geometryDisposed++;}}
 class BufferAttribute{constructor(array,itemSize){this.array=array;this.itemSize=itemSize;}}
 class DataTexture{constructor(data,width,height,format,type){state.textures++;this.image={data,width,height};this.format=format;this.type=type;}dispose(){state.disposed++;}}
 class ShaderMaterial{constructor(o){Object.assign(this,o);}dispose(){state.materialDisposed++;}}
 class Mesh{constructor(g,m){this.geometry=g;this.material=m;}}
 const THREE={BufferGeometry,BufferAttribute,DataTexture,ShaderMaterial,Mesh,RGBAFormat:'rgba',UnsignedByteType:'u8',NearestFilter:'nearest',SRGBColorSpace:'srgb'};
 const scene={rows:[],add(x){this.rows.push(x)},remove(x){this.rows=this.rows.filter(y=>y!==x)}};return{THREE,scene,state};
}
test('one fullscreen triangle displays top-origin RGBA texture; recolor does not allocate a new geometry or texture',()=>{
 assert.equal(typeof code.createThreeAnalyticRasterSurface,'function');const {THREE,scene,state}=fake(),s=code.createThreeAnalyticRasterSurface(THREE,{scene});
 const frame={status:'ready',width:2,height:1},a=Uint8Array.from([255,0,0,255,0,255,0,255]),b=Uint8Array.from([0,0,255,255,0,255,0,255]);
 s.present(frame,a);assert.equal(scene.rows.length,1);assert.equal(state.geometry,1);assert.equal(state.textures,1);assert.equal(s.mesh.geometry.attrs.position.array.length,9);assert.equal(s.mesh.material.depthTest,false);
 const old=s.mesh.material.uniforms.rasterTexture.value;
 assert.equal(old.flipY,false);assert.equal(old.minFilter,'nearest');assert.match(s.mesh.material.vertexShader,/1\.0-position\.y/);
 s.present(frame,b);assert.equal(state.geometry,1);assert.equal(state.textures,1);assert.equal(s.mesh.material.uniforms.rasterTexture.value,old);assert.deepEqual(old.image.data,b);
 s.present({status:'ready',width:1,height:1},b.slice(0,4));assert.equal(state.textures,2);assert.equal(state.disposed,1);s.dispose();assert.equal(state.disposed,2);assert.equal(scene.rows.length,0);
});
test('presenter rejects incomplete frame without clearing prior accepted texture',()=>{
 assert.equal(typeof code.createThreeAnalyticRasterSurface,'function');const {THREE,scene}=fake(),s=code.createThreeAnalyticRasterSurface(THREE,{scene});
 s.present({status:'ready',width:1,height:1},new Uint8Array(4));const old=s.mesh.material.uniforms.rasterTexture.value;
 assert.throws(()=>s.present({status:'held',width:1,height:1},new Uint8Array(4)),/accepted/);assert.throws(()=>s.present({status:'ready',width:2,height:1},new Uint8Array(4)),/size/);assert.equal(s.mesh.material.uniforms.rasterTexture.value,old);
});
