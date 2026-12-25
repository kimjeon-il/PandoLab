// Fixed screen triangle, GPU ray-to-globe texture lookup. The texture stores
// display sample IDs only; exact geographic picking stays in the vector Worker.
export function packAtlasIndices(atlas,maxSize){
 const count=atlas.w*atlas.h,width=Math.min(maxSize,atlas.w),height=Math.ceil(count/width);
 if(width<1||height>maxSize||atlas.ti.length!==count||atlas.pi.length!==count)throw Error('GPU atlas index size exceeds texture limit');
 const bytes=new Uint8Array(width*height*4);
 for(let i=0;i<count;i++){const t=atlas.ti[i],p=atlas.pi[i],j=i*4;bytes[j]=t&255;bytes[j+1]=t>>8;bytes[j+2]=p&255;bytes[j+3]=p>>8;}
 return {bytes,width,height};
}
const linear=n=>n/255<=.04045?n/255/12.92:((n/255+.055)/1.055)**2.4;
export const WORLD_ATLAS_VERTEX=`varying vec2 uvAtlas;
void main(){uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const WORLD_ATLAS_FRAGMENT=`precision highp float;
uniform sampler2D atlasIds;
uniform sampler2D atlasPalette;
uniform vec2 viewportSize, rasterSize, screenCenter, geoSize, packedSize, paletteSize, dictCounts;
uniform vec3 eye, right, up, forward, background;
uniform float focal, dpr;
varying vec2 uvAtlas;
vec4 look(vec2 css){
 vec2 delta=vec2(css.x-screenCenter.x,screenCenter.y-css.y)/focal;
 vec3 ray=normalize(forward+right*delta.x+up*delta.y);
 float d=length(eye);vec3 radial=eye/d;float along=-dot(radial,ray),q=d*length(cross(radial,ray)),disc=1.0-q*q;
 if(along<=0.0||disc<0.0)return vec4(1.0);
 float nearDist=(d-1.0)*(d+1.0)/(d*along+sqrt(disc));vec3 hit=eye+nearDist*ray;
 vec2 geo=vec2(fract(atan(hit.y,hit.x)/6.28318530718+0.5),clamp(atan(hit.z,length(hit.xy))/3.14159265359+0.5,0.0,0.99999994));
 vec2 ij=min(geoSize-1.0,floor(geo*geoSize));float i=ij.y*geoSize.x+ij.x;
 return texture2D(atlasIds,(vec2(mod(i,packedSize.x),floor(i/packedSize.x))+0.5)/packedSize);
}
vec4 paletteAt(float i){return texture2D(atlasPalette,(vec2(mod(i,paletteSize.x),floor(i/paletteSize.x))+0.5)/paletteSize);}
vec3 paint(vec4 key,vec2 css){
 if(all(equal(key,vec4(1.0))))return background;
 vec4 code=floor(key*255.0+0.5);float t=code.r+256.0*code.g,p=code.b+256.0*code.a;
 vec4 country=paletteAt(t),stripe=paletteAt(dictCounts.x+t),physical=paletteAt(dictCounts.x*2.0+p),water=paletteAt(dictCounts.x*2.0+dictCounts.y+p);
 if(water.a>0.5)return water.rgb;
 vec3 color=country.a>0.5?country.rgb:physical.rgb;
 if(stripe.a>0.5&&country.a>0.5){float u=(css.x-(viewportSize.y-css.y))*0.70710678,d=abs(mod(mod(u,9.0)+9.0,9.0)-4.5),aa=0.5/dpr;color=mix(stripe.rgb,color,smoothstep(1.3-aa,1.3+aa,d));}
 return color;
}
void main(){vec2 css=uvAtlas*viewportSize,stepSize=0.25*viewportSize/rasterSize;
 vec2 a=css+vec2(-stepSize.x,-stepSize.y),b=css+vec2(stepSize.x,-stepSize.y),c=css+vec2(-stepSize.x,stepSize.y),d=css+stepSize;
 vec4 ka=look(a),kb=look(b),kc=look(c),kd=look(d);
 vec3 color=all(equal(ka,kb))&&all(equal(ka,kc))&&all(equal(ka,kd))?paint(ka,css):(paint(ka,a)+paint(kb,b)+paint(kc,c)+paint(kd,d))*0.25;
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}`;
export function createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize,residency,renderOrder=-1}){
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]),3));
 const uniforms={atlasIds:{value:null},atlasPalette:{value:null},viewportSize:{value:new THREE.Vector2()},rasterSize:{value:new THREE.Vector2()},screenCenter:{value:new THREE.Vector2()},geoSize:{value:new THREE.Vector2()},packedSize:{value:new THREE.Vector2()},paletteSize:{value:new THREE.Vector2()},dictCounts:{value:new THREE.Vector2()},eye:{value:new THREE.Vector3()},right:{value:new THREE.Vector3()},up:{value:new THREE.Vector3()},forward:{value:new THREE.Vector3()},background:{value:new THREE.Vector3()},focal:{value:1},dpr:{value:1}};
 const material=new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,transparent:false,toneMapped:false,vertexShader:WORLD_ATLAS_VERTEX,fragmentShader:WORLD_ATLAS_FRAGMENT});
 const mesh=new THREE.Mesh(geometry,material);mesh.renderOrder=renderOrder;mesh.frustumCulled=false;mesh.visible=false;scene.add(mesh);
 let source=null,ids=null,colors=null,lastColors=null,uploads=0,paletteUploads=0;const key={};
 const texture=(data,w,h,colorSpace)=>{const t=new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.UnsignedByteType);t.flipY=false;t.generateMipmaps=false;t.minFilter=t.magFilter=THREE.NearestFilter;t.colorSpace=colorSpace;t.needsUpdate=true;return t;};
 function charge(){if(ids)residency?.set(key,{protected:true,extraBytes:2*(ids.image.data.byteLength+(colors?.image.data.byteLength??0))});else residency?.remove(key);}
 function present(g,c){const a=g.atlas;
  if(a!==source){const packed=packAtlasIndices(a,maxTextureSize);ids?.dispose();ids=texture(packed.bytes,packed.width,packed.height,THREE.NoColorSpace);uniforms.atlasIds.value=ids;uniforms.geoSize.value.set(a.w,a.h);uniforms.packedSize.value.set(packed.width,packed.height);uniforms.dictCounts.value.set(a.territory.length,a.physical.length);source=a;uploads++;lastColors=null;}
  const palette=g.palette;if(!(palette instanceof Uint8Array)||palette.length!==(a.territory.length+a.physical.length)*8)throw Error('GPU atlas palette size mismatch');
  if(!lastColors||lastColors.length!==palette.length||palette.some((v,i)=>v!==lastColors[i])){const count=palette.length/4,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w);if(h>maxTextureSize)throw Error('GPU atlas palette texture limit');const bytes=new Uint8Array(w*h*4);bytes.set(palette);colors?.dispose();colors=texture(bytes,w,h,THREE.SRGBColorSpace);uniforms.atlasPalette.value=colors;uniforms.paletteSize.value.set(w,h);lastColors=palette;paletteUploads++;}
  const f=c.camera.frame;uniforms.viewportSize.value.set(c.viewportWidth,c.viewportHeight);uniforms.rasterSize.value.set(c.width,c.height);uniforms.screenCenter.value.set(...f.center);for(const k of ['eye','right','up','forward'])uniforms[k].value.set(...f[k]);uniforms.focal.value=f.focal;uniforms.dpr.value=c.dpr;uniforms.background.value.set(...c.style.backgroundRGBA.slice(0,3).map(linear));charge();mesh.visible=true;
 }
 function reset(){ids?.dispose();colors?.dispose();ids=colors=lastColors=source=null;mesh.visible=false;charge();}
 return Object.freeze({mesh,present,hide:()=>{mesh.visible=false},reset,stats:()=>({indexUploads:uploads,paletteUploads}),dispose(){reset();scene.remove(mesh);material.dispose();geometry.dispose()}});
}
