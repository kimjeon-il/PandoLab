// Presentation only: a single fixed screen triangle, no country fill mesh.
// The accepted analytic viewport raster is sampled with nearest pixel
// filtering. Geographic selection is handled independently by exact vectors.
export function createThreeAnalyticRasterSurface(THREE,{scene,renderOrder=-1}={}){
 if(!scene?.add||!scene?.remove)throw Error('Analytic raster surface requires a scene');
 const geometry=new THREE.BufferGeometry();
 geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]),3));
 const material=new THREE.ShaderMaterial({
   uniforms:{rasterTexture:{value:null}},depthTest:false,depthWrite:false,transparent:false,toneMapped:false,
   vertexShader:`
     varying vec2 rasterUV;
     void main() {
       rasterUV=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);
       gl_Position=vec4(position.xy,0.0,1.0);
     }`,
   fragmentShader:`
     uniform sampler2D rasterTexture;
     varying vec2 rasterUV;
     void main() {
       gl_FragColor=texture2D(rasterTexture,rasterUV);
       #include <colorspace_fragment>
     }`,
 });
 const mesh=new THREE.Mesh(geometry,material);mesh.renderOrder=renderOrder;mesh.frustumCulled=false;mesh.visible=false;scene.add(mesh);
 let texture=null,disposed=false,uploadedContext;
 function present(frame,rgba){
   if(disposed)throw Error('Analytic raster surface disposed');
   if(frame?.status!=='ready')throw Error('Analytic raster frame not accepted');
   const {width,height}=frame;
   if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<=0||height<=0||!(rgba instanceof Uint8Array)||rgba.length!==width*height*4)throw Error('Analytic raster texture size mismatch');
   // Published raster buffers are immutable. A label-only frame shares the same pixels.
   if(texture&&texture.image.data===rgba&&texture.image.width===width&&texture.image.height===height&&uploadedContext===frame.contextRevision){
     mesh.visible=true;return;
   }
   if(!texture||texture.image.width!==width||texture.image.height!==height){
     const previous=texture;
     texture=new THREE.DataTexture(rgba,width,height,THREE.RGBAFormat,THREE.UnsignedByteType);
     texture.flipY=false;texture.generateMipmaps=false;texture.minFilter=THREE.NearestFilter;texture.magFilter=THREE.NearestFilter;texture.colorSpace=THREE.SRGBColorSpace;
     material.uniforms.rasterTexture.value=texture;
     previous?.dispose();
   }else texture.image.data=rgba;
   texture.needsUpdate=true;uploadedContext=frame.contextRevision;mesh.visible=true;
 }
 function dispose(){if(disposed)return;disposed=true;mesh.visible=false;scene.remove(mesh);texture?.dispose();material.dispose();geometry.dispose();texture=null;}
 return Object.freeze({mesh,present,hide:()=>{mesh.visible=false},dispose});
}
