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
uniform sampler2D detailIds,detailLookup,ownerMeta,ownerRoles;
uniform vec2 detailSize,detailTileSize,ownerSize;
uniform float detailCols, detailResolution,detailEnabled, bordersEnabled,fastMotion;
uniform vec4 normalBorder,internalBorder;
uniform vec2 borderWidth;
uniform vec4 selectedBorder[7];
uniform float selectedWidth[7];
uniform vec2 viewportSize, rasterSize, screenCenter, geoSize, packedSize, paletteSize, dictCounts;
uniform vec3 eye, right, up, forward, background;
uniform float focal, dpr;
varying vec2 uvAtlas;
vec3 globeGeo(vec2 css){
 vec2 delta=vec2(css.x-screenCenter.x,screenCenter.y-css.y)/focal;
 vec3 ray=normalize(forward+right*delta.x+up*delta.y);
 float d=length(eye);vec3 radial=eye/d;float along=-dot(radial,ray),q=d*length(cross(radial,ray)),disc=1.0-q*q;
 if(along<=0.0||disc<0.0)return vec3(0.0,0.0,along<=0.0?-1.0:disc);
 float nearDist=(d-1.0)*(d+1.0)/(d*along+sqrt(disc));vec3 hit=eye+nearDist*ray;
 vec2 geo=vec2(fract(atan(hit.y,hit.x)/6.28318530718+0.5),clamp(atan(hit.z,length(hit.xy))/3.14159265359+0.5,0.0,0.99999994));
 return vec3(geo,disc);
}
vec4 geoKey(vec2 geo){
 if(detailEnabled>0.5){vec2 ll=geo*vec2(360.0,180.0);vec2 cell=min(vec2(22.0,44.0),floor(ll/vec2(16.0,4.0)));vec4 ix=floor(texture2D(detailLookup,(cell+0.5)/vec2(23.0,45.0))*255.0+0.5);if(ix.a>0.0){vec2 local=floor((ll-cell*vec2(16.0,4.0))*ix.b);vec2 pixel=ix.rg*64.0+local;return texture2D(detailIds,(pixel+0.5)/detailSize);}}
 vec2 ij=min(geoSize-1.0,floor(geo*geoSize));float i=ij.y*geoSize.x+ij.x;
 return texture2D(atlasIds,(vec2(mod(i,packedSize.x),floor(i/packedSize.x))+0.5)/packedSize);
}
vec2 centerCss,centerGeo,geoDx,geoDy;
bool fastGeo;
vec4 look(vec2 css){if(fastGeo){vec2 delta=(css-centerCss)*rasterSize/viewportSize,geo=centerGeo+geoDx*delta.x-geoDy*delta.y;geo=vec2(fract(geo.x),clamp(geo.y,0.0,0.99999994));return geoKey(geo);}vec3 g=globeGeo(css);return g.z<0.0?vec4(1.0):geoKey(g.xy);}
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
vec4 ownerAt(vec4 key,sampler2D table){if(all(equal(key,vec4(1.0))))return vec4(0.0);vec4 code=floor(key*255.0+0.5);float t=code.r+256.0*code.g;return floor(texture2D(table,(vec2(mod(t,ownerSize.x),floor(t/ownerSize.x))+0.5)/ownerSize)*255.0+0.5);}
vec4 borderPair(vec4 a,vec4 b,float along,out float width){width=0.0;if(all(equal(a,vec4(1.0)))||all(equal(b,vec4(1.0))))return vec4(0.0);vec4 aa=ownerAt(a,ownerMeta),bb=ownerAt(b,ownerMeta);if(all(equal(aa.xy,bb.xy)))return vec4(0.0);vec4 ar=ownerAt(a,ownerRoles),br=ownerAt(b,ownerRoles);bool internal=all(equal(aa.zw,bb.zw))&&any(notEqual(aa.zw,vec2(0.0)));int role=int(max(max(ar.x,br.x),internal?0.0:max(ar.y,br.y)));if(role>0&&role<7&&selectedBorder[role].a>0.0){width=selectedWidth[role];return selectedBorder[role];}if(bordersEnabled<0.5)return vec4(0.0);if(internal){width=borderWidth.y;return mod(along,5.0)<3.0?internalBorder:vec4(0.0);}width=borderWidth.x;return normalBorder;}
vec4 strokeAt(vec2 css,vec2 axis,float along,float maxRadius){float width;vec4 ink=borderPair(look(css-axis*maxRadius),look(css+axis*maxRadius),along,width);if(ink.a<=0.0||width<=0.0)return vec4(0.0);float aa=0.5/dpr,outer=width*.5+aa,inner=max(0.0,width*.5-aa),unused;vec4 o=borderPair(look(css-axis*outer),look(css+axis*outer),along,unused);if(o.a<=0.0)return vec4(0.0);vec4 i=borderPair(look(css-axis*inner),look(css+axis*inner),along,unused);ink.a*=i.a>0.0?1.0:0.5;return ink;}
void main(){vec2 css=uvAtlas*viewportSize,stepSize=0.25*viewportSize/rasterSize;
 fastGeo=false;
 if(fastMotion>0.5){vec3 g=globeGeo(css);centerCss=css;centerGeo=g.xy;geoDx=dFdx(g.xy);geoDy=dFdy(g.xy);geoDx.x=fract(geoDx.x+0.5)-0.5;geoDy.x=fract(geoDy.x+0.5)-0.5;fastGeo=g.z>0.06&&abs(g.y-0.5)<0.42&&max(length(geoDx),length(geoDy))<0.004;
 if(g.z< -0.06){gl_FragColor=vec4(background,1.0);
 #include <colorspace_fragment>
 return;}}

 vec2 a=css+vec2(-stepSize.x,-stepSize.y),b=css+vec2(stepSize.x,-stepSize.y),c=css+vec2(-stepSize.x,stepSize.y),d=css+stepSize;
 vec4 ka=look(a),kb=look(b),kc=look(c),kd=look(d);
 vec3 color=all(equal(ka,kb))&&all(equal(ka,kc))&&all(equal(ka,kd))?paint(ka,css):(paint(ka,a)+paint(kb,b)+paint(kc,c)+paint(kd,d))*0.25;
 float r=max(borderWidth.x,borderWidth.y);for(int j=1;j<7;j++)r=max(r,selectedWidth[j]);r=r*.5+0.5/dpr;
 vec4 bx=strokeAt(css,vec2(1.0,0.0),css.y,r),by=strokeAt(css,vec2(0.0,1.0),css.x,r);vec4 ink=bx.a>=by.a?bx:by;color=mix(color,ink.rgb,ink.a);
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}`;
export function createThreeAnalyticWorldAtlasSurface(THREE,{scene,maxTextureSize,residency,renderOrder=-1}){
 const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]),3));
 const uniforms={atlasIds:{value:null},atlasPalette:{value:null},detailIds:{value:null},detailLookup:{value:null},ownerMeta:{value:null},ownerRoles:{value:null},detailSize:{value:new THREE.Vector2()},detailTileSize:{value:new THREE.Vector2()},ownerSize:{value:new THREE.Vector2()},detailCols:{value:1},detailResolution:{value:1},detailEnabled:{value:0},bordersEnabled:{value:0},fastMotion:{value:0},normalBorder:{value:new THREE.Vector4()},internalBorder:{value:new THREE.Vector4()},borderWidth:{value:new THREE.Vector2()},selectedBorder:{value:Array.from({length:7},()=>new THREE.Vector4())},selectedWidth:{value:Array(7).fill(0)},viewportSize:{value:new THREE.Vector2()},rasterSize:{value:new THREE.Vector2()},screenCenter:{value:new THREE.Vector2()},geoSize:{value:new THREE.Vector2()},packedSize:{value:new THREE.Vector2()},paletteSize:{value:new THREE.Vector2()},dictCounts:{value:new THREE.Vector2()},eye:{value:new THREE.Vector3()},right:{value:new THREE.Vector3()},up:{value:new THREE.Vector3()},forward:{value:new THREE.Vector3()},background:{value:new THREE.Vector3()},focal:{value:1},dpr:{value:1}};
 const material=new THREE.ShaderMaterial({uniforms,depthTest:false,depthWrite:false,transparent:false,toneMapped:false,vertexShader:WORLD_ATLAS_VERTEX,fragmentShader:WORLD_ATLAS_FRAGMENT});
 const mesh=new THREE.Mesh(geometry,material);mesh.renderOrder=renderOrder;mesh.frustumCulled=false;mesh.visible=false;scene.add(mesh);
 let source=null,ids=null,colors=null,lastColors=null,uploads=0,paletteUploads=0,detailUploads=0,detailSource=null,detailTex=null,lookupTex=null,metaTex=null,rolesTex=null,lastMeta=null;const key={};
 const texture=(data,w,h,colorSpace)=>{const t=new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.UnsignedByteType);t.flipY=false;t.generateMipmaps=false;t.minFilter=t.magFilter=THREE.NearestFilter;t.colorSpace=colorSpace;t.needsUpdate=true;return t;};
 function charge(){if(ids)residency?.set(key,{protected:true,extraBytes:2*([ids,colors,detailTex,lookupTex,metaTex,rolesTex].reduce((n,t)=>n+(t?.image.data.byteLength??0),0))});else residency?.remove(key);}
 function present(g,c){const a=g.atlas;
  if(!source||a.ti!==source.ti||a.pi!==source.pi){const packed=packAtlasIndices(a,maxTextureSize);ids?.dispose();ids=texture(packed.bytes,packed.width,packed.height,THREE.NoColorSpace);uniforms.atlasIds.value=ids;uniforms.geoSize.value.set(a.w,a.h);uniforms.packedSize.value.set(packed.width,packed.height);uniforms.dictCounts.value.set(a.territory.length,a.physical.length);uploads++;lastColors=null;}source=a;uniforms.dictCounts.value.set(a.territory.length,a.physical.length);
  const palette=g.palette;if(!(palette instanceof Uint8Array)||palette.length!==(a.territory.length+a.physical.length)*8)throw Error('GPU atlas palette size mismatch');
  if(lastColors!==palette&&(!lastColors||lastColors.length!==palette.length||palette.some((v,i)=>v!==lastColors[i]))){const count=palette.length/4,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w);if(h>maxTextureSize)throw Error('GPU atlas palette texture limit');const bytes=new Uint8Array(w*h*4);bytes.set(palette);colors?.dispose();colors=texture(bytes,w,h,THREE.SRGBColorSpace);uniforms.atlasPalette.value=colors;uniforms.paletteSize.value.set(w,h);lastColors=palette;paletteUploads++;}
  const detail=g.detail;if(detail&&detail!==detailSource){detailTex?.dispose();lookupTex?.dispose();detailTex=texture(detail.bytes,detail.width,detail.height,THREE.NoColorSpace);lookupTex=texture(detail.lookup,23,45,THREE.NoColorSpace);uniforms.detailIds.value=detailTex;uniforms.detailLookup.value=lookupTex;uniforms.detailSize.value.set(detail.width,detail.height);uniforms.detailResolution.value=detail.resolution;detailSource=detail;detailUploads++;}uniforms.detailEnabled.value=detail?1:0;
 const meta=g.ownerMeta;if(meta&&meta!==lastMeta&&(!lastMeta||meta.meta.length!==lastMeta.meta.length||meta.meta.some((x,i)=>x!==lastMeta.meta[i])||meta.roles.some((x,i)=>x!==lastMeta.roles[i]))){const count=meta.meta.length/4,w=Math.min(maxTextureSize,count),h=Math.ceil(count/w),buf=new Uint8Array(w*h*4),rb=new Uint8Array(w*h*4);buf.set(meta.meta);rb.set(meta.roles);metaTex?.dispose();rolesTex?.dispose();metaTex=texture(buf,w,h,THREE.NoColorSpace);rolesTex=texture(rb,w,h,THREE.NoColorSpace);uniforms.ownerMeta.value=metaTex;uniforms.ownerRoles.value=rolesTex;uniforms.ownerSize.value.set(w,h);lastMeta=meta;}
 const style=c.style,normal=style.strokeStyles?.country,internal=style.strokeStyles?.['country-internal'];const set=(v,s)=>v.set(...(s?.rgba??[0,0,0,255]).slice(0,3).map(linear),s?.alpha??0);set(uniforms.normalBorder.value,normal);set(uniforms.internalBorder.value,internal);uniforms.bordersEnabled.value=style.borders?1:0;uniforms.borderWidth.value.set(normal?.width??0,internal?.width??0);for(let i=0;i<7;i++){set(uniforms.selectedBorder.value[i],style.strokeRoleStyles?.[i]);uniforms.selectedWidth.value[i]=style.strokeRoleStyles?.[i]?.width??0;}
 const f=c.camera.frame;uniforms.viewportSize.value.set(c.viewportWidth,c.viewportHeight);uniforms.rasterSize.value.set(c.width,c.height);uniforms.screenCenter.value.set(...f.center);for(const k of ['eye','right','up','forward'])uniforms[k].value.set(...f[k]);uniforms.focal.value=f.focal;uniforms.dpr.value=c.dpr;uniforms.fastMotion.value=c.moving?1:0;uniforms.background.value.set(...c.style.backgroundRGBA.slice(0,3).map(linear));charge();mesh.visible=true;
 }
 function reset(){for(const t of [ids,colors,detailTex,lookupTex,metaTex,rolesTex])t?.dispose();ids=colors=lastColors=source=detailSource=detailTex=lookupTex=metaTex=rolesTex=lastMeta=null;mesh.visible=false;charge();}
 return Object.freeze({mesh,present,hide:()=>{mesh.visible=false},reset,stats:()=>({indexUploads:uploads,paletteUploads,detailUploads,detailResolution:detailSource?.resolution??0,bordersEnabled:!!uniforms.bordersEnabled.value}),dispose(){reset();scene.remove(mesh);material.dispose();geometry.dispose()}});
}
