// One screen primitive drives direct vector lookup over the globe. Every
// entry in vectorTable is a structural index or a continuous source edge;
// none is a geographic color pixel.
export const VECTOR_WORLD_VERTEX=`varying vec2 uvAtlas;
uniform vec2 viewportSize,rasterSize;
uniform float focal,eyeC;
flat out vec3 sampleFootprint;
void main(){
 vec2 pixel=viewportSize/rasterSize;
 float disk=focal/sqrt(max(eyeC,1e-12)),pad=2.0*max(pixel.x,pixel.y)+.005;
 sampleFootprint=vec3(0.25*pixel,disk+pad);
 uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const VECTOR_WORLD_FRAGMENT=`
precision highp float;
precision highp int;
precision highp sampler2D;
uniform highp sampler2DArray vectorPages;
uniform int vectorLayerRows;
uniform sampler2D vectorTable,rootTable,certifiedSlots,atlasPalette,vectorStrokeMask;
uniform vec2 certificateSize,paletteSize,dictCounts;
uniform vec2 viewportSize,rasterSize,screenCenter,centerRoot,centerFraction;
uniform vec3 eye,right,up,forward,localEye,localRight,localUp,localForward,background,vectorSelectedColor;
uniform float focal,dpr,nearView,centerLat,eyeC,fastMotion,certificateScale,vectorStrokesReady;
uniform int maxVectorSteps,vectorLayers,aaSamples,vectorRowMask,vectorRowShift,rootRowMask,rootRowShift;
uniform vec4 normalBorder,hydroBorder;
varying vec2 uvAtlas;
flat in vec3 sampleFootprint;
vec4 vecRow(int i){
 int y=i>>vectorRowShift,x=i&vectorRowMask;
#ifdef VECTOR_ARRAY
 return texelFetch(vectorPages,ivec3(x,y%vectorLayerRows,y/vectorLayerRows),0);
#else
 return texelFetch(vectorTable,ivec2(x,y),0);
#endif
}
vec4 rootRow(int i){return texelFetch(rootTable,ivec2(i&rootRowMask,i>>rootRowShift),0);}
int addressOf(float x){return x<16777216.0?int(x):floatBitsToInt(x)-0x4b800000+16777216;}
int signedFaceAt(vec4 n,vec2 origin,vec2 offset){
 vec2 point=origin+offset;
 for(int i=0;i<int(n.z);i++){
  int base=int(n.y)+2*i;vec4 b=vecRow(base);
  if(any(lessThan(point,b.xy))||any(greaterThan(point,b.zw)))continue;
  vec4 f=vecRow(base+1);bool inside=false;
  for(int j=0;j<int(f.z);j++){
   // Conservative padding covers float rounding in both the world and
   // edge-local coordinate systems. Near a bound use the exact test.
   if(f.w<0.0){
    int header=int(-f.w)+(j>>3);
    if((j&7)==0){
     vec4 bounds=vecRow(header+j);
     if(point.y<bounds.x-0.0001)break;
     if(point.y>bounds.y+0.0001||point.x>bounds.z+0.0001||point.x<bounds.w-0.0002){j+=7;continue;}
    }
    // Keep extra west padding for the edge-local whole-run test below.
    vec4 arcBounds=vecRow(header+j+1);
    if(point.y<arcBounds.x-0.0001||point.y>arcBounds.y+0.0001||
       point.x>arcBounds.z+0.0001||point.x<arcBounds.w-0.0002)continue;
   }else if(f.w>0.0&&(j&7)==0){
    vec3 bounds=vecRow(int(f.w)+(j>>3)).xyz;
    if(point.y<bounds.x-0.0001)break;
    if(point.y>bounds.y+0.0001||point.x>bounds.z+0.0001){j+=7;continue;}
   }
   vec4 arc=vecRow(int(f.y)+2*j);
   vec2 q=origin-vecRow(int(f.y)+2*j+1).zw+offset;
   for(int p=int(arc.x);p<int(arc.y);){
    vec4 box=vecRow(p);
    if(q.x>=box.x||q.y<box.y||q.y>=box.z){p=int(box.w);continue;}
    vec4 leaf=vecRow(p+1);
    // For a connected run entirely east of the ray origin every
    // intermediate vertex cancels in pairs, even at a local extremum.
    if(q.x<leaf.z-0.0001){
     if((vecRow(int(leaf.x)).y>q.y)!=(leaf.w>q.y))inside=!inside;
     p=int(box.w);continue;
    }
    p+=2;
    for(int k=0;k<int(leaf.y);k++){
     vec4 e=vecRow(int(leaf.x)+k);
     if((e.y>q.y)==(e.w>q.y))continue;
     float t=(q.y-e.y)/(e.w-e.y);
     if(q.x<e.x+(e.z-e.x)*t)inside=!inside;
    }
   }
  }
  if(inside)return int(f.x);
 }
 return 0;
}
int queryProgram(int root,vec2 p,vec2 origin){
 if(root<0)return root<-1?-root-2:0;
 vec4 n=vecRow(root);int depth=0;
 if(n.x==3.0)return signedFaceAt(n,origin-vec2(45.0,22.5),p);
 while(n.x==1.0&&depth<maxVectorSteps){depth++;ivec2 c=ivec2(greaterThanEqual(p,vec2(.5)));p=2.0*p-vec2(c);n=vecRow(addressOf(vecRow(addressOf(n.y))[c.x+2*c.y]));}
 if(n.x==0.0)return int(n.y);
 int lo=addressOf(n.y),hi=lo+int(n.z),i=0;
 while(lo+1<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;if(p.y>=vecRow(m).x)lo=m;else hi=m;}
 vec4 slab=vecRow(lo);float dy=slab.y-slab.x,t=dy>0.0?clamp((p.y-slab.x)/dy,0.0,1.0):0.0;
 lo=addressOf(slab.z);hi=lo+int(slab.w);int endRun=hi;i=0;while(lo<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;vec4 r=vecRow(m);if(p.x<mix(r.x,r.y,t))hi=m;else lo=m+1;}
 return int(vecRow(min(lo,endRun-1)).z);
}
float localAtan(float z){float z2=z*z;return z*(1.0-z2/3.0+z2*z2/5.0-z2*z2*z2/7.0);}
vec4 geographicRoot(vec2 css){
 vec2 delta=vec2(css.x-screenCenter.x,screenCenter.y-css.y)/focal;
 vec3 origin=nearView>0.5?localEye:eye;
 vec3 ray=normalize(nearView>0.5?localForward+localRight*delta.x+localUp*delta.y:forward+right*delta.x+up*delta.y);
 float d=length(origin);vec3 radial=origin/d;
 float along=-dot(radial,ray),q=d*length(cross(radial,ray)),disc=1.0-q*q;
 if(along<=0.0||disc<0.0)return vec4(-1.0);
 float t=eyeC/(d*along+sqrt(disc));vec3 hit=origin+t*ray;
 if(nearView>0.5){
  float cs=cos(centerLat),sn=sin(centerLat);
  float rad=cs*hit.x-sn*hit.z,hor=length(vec2(rad,hit.y));
  if(rad>0.0&&hor+rad>0.0){float correction=hit.y*hit.y/(hor+rad);
   float x=hit.y/rad,y=(hit.z-sn*correction)/(hit.x+cs*correction);
   vec2 diff=vec2(abs(x)<0.12?localAtan(x):atan(x),abs(y)<0.12?localAtan(y):atan(y))*14.32394487827058;
   vec2 rel=centerFraction+diff,rc=centerRoot+floor(rel);
   if(rc.y>=0.0&&rc.y<45.0){rc.x=mod(rc.x+90.0,90.0);return vec4(rc,fract(rel));}
  }
  // Pole/very wide local rays are handled by the global spherical path.
  vec3 worldRay=normalize(forward+right*delta.x+up*delta.y);
  hit=eye+t*worldRay;
 }
 vec2 root=vec2(fract(atan(hit.y,hit.x)/6.283185307179586+0.5)*90.0,clamp((atan(hit.z,length(hit.xy))/3.141592653589793+0.5)*45.0,0.0,44.999996));
 return vec4(floor(root),fract(root));
}
vec4 pointCertificate(vec4 p){if(certificateScale<=0.0)return vec4(-1.0);vec2 at=(p.xy+p.zw)*certificateScale,f=fract(at);if(min(min(f.x,1.0-f.x),min(f.y,1.0-f.y))<0.0001)return vec4(-1.0);vec2 q=floor(at);return texelFetch(certifiedSlots,ivec2(q),0);}
vec4 paletteAt(float i){int p=int(i),w=int(paletteSize.x);return texelFetch(atlasPalette,ivec2(p%w,p/w),0);}
vec4 sampleRoots(vec4 p){
 return p.x<0.0?vec4(-1.0):rootRow(int(p.y)*90+int(p.x));
}
float sampleSlot(float cert,float root,vec4 p){
 return cert>=0.0?cert:float(queryProgram(addressOf(root),p.zw,p.xy));
}
vec4 vectorLookRoot(vec4 p,vec4 roots,vec4 cert,out vec4 country){
 country=vec4(0.);
 if(roots.x==-1.0)return vec4(-1.);
 vec4 ids=vec4(0.);
 for(int k=0;k<4;k++){
  if(k>=vectorLayers)break;
  // Only the neutral background in paint() reads the land slot. Water
  // and lake slots still participate in both paint and stroke masking.
  if(k==1&&country.a>0.5)continue;
  ids[k]=sampleSlot(cert[k],roots[k],p);
  if(k==0&&ids.x>0.0)country=paletteAt(ids.x);
 }
 return ids;
}
vec3 paint(vec4 key,vec2 css,vec4 country){
 if(key.x<0.0)return background;
 float t=key.x,p=key.y,waterBase=dictCounts.x*2.0+dictCounts.y;
 if(key.w>0.0){vec4 lake=paletteAt(waterBase+key.w);if(lake.a>0.5)return lake.rgb;}
 if(key.z>0.0){vec4 water=paletteAt(waterBase+key.z);if(water.a>0.5)return water.rgb;}
 if(country.a<=0.5)return paletteAt(dictCounts.x*2.0+p).rgb;
 vec3 color=country.rgb;vec4 stripe=paletteAt(dictCounts.x+t);
 if(stripe.a>0.5){float u=(css.x-(viewportSize.y-css.y))*0.70710678,d=abs(mod(mod(u,9.0)+9.0,9.0)-4.5),aa=0.5/dpr;color=mix(stripe.rgb,color,smoothstep(1.3-aa,1.3+aa,d));}
 return color;
}
vec4 stronger(vec4 a,vec4 b){return a.a>=b.a?a:b;}
void main(){
 vec2 css=uvAtlas*viewportSize,stepSize=sampleFootprint.xy;
 // Outside the projected sphere, neither the four AA probes nor the
 // neighboring derivatives can reach a geographic sample. Keep a padded
 // band so derivatives and analytic globe-edge antialiasing are unchanged.
 if(length(css-screenCenter)>sampleFootprint.z){
  gl_FragColor=vec4(background,1.0);
  #include <colorspace_fragment>
  return;
 }

 vec4 center=geographicRoot(css);
 vec4 roots=sampleRoots(center);
 vec4 cert=center.x<0.0?vec4(-1.):pointCertificate(center);
 bool extra=fastMotion<.5&&aaSamples>1&&(center.x<0.||any(lessThan(cert,vec4(0.))));
 vec4 country;
 vec4 ids=vectorLookRoot(center,roots,cert,country);
 vec3 color=vec3(0.);
 if(extra){
  for(int j=0;j<aaSamples;j++){
   vec2 pos=css+vec2(j%2==0?-stepSize.x:stepSize.x,j<2?-stepSize.y:stepSize.y);
   vec4 p=geographicRoot(pos);
   vec4 subCountry;
   vec4 subIds=vectorLookRoot(p,sampleRoots(p),p.x<0.?vec4(-1.):pointCertificate(p),subCountry);
   color+=paint(subIds,pos,subCountry);
  }
  color/=float(aaSamples);
 }else{
  color=paint(ids,css,country);
 }
 if(vectorStrokesReady>.5&&roots.x!=-1.0){
  vec4 mask=texture2D(vectorStrokeMask,vec2(uvAtlas.x,1.-uvAtlas.y));
  if(any(greaterThan(mask,vec4(0.)))){
   vec4 ink=stronger(vec4(vectorSelectedColor,mask.a),vec4(normalBorder.rgb,mask.r));
   if(mask.g>ink.a){
    if(paletteAt(dictCounts.x*2.0+dictCounts.y+ids.w).a<=.5)ink=vec4(hydroBorder.rgb,mask.g);
   }
   ink=stronger(ink,vec4(hydroBorder.rgb,mask.b));
   color=mix(color,ink.rgb,ink.a);
  }
 }
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}
`;
