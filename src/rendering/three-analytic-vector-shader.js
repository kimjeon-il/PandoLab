// One screen primitive drives direct vector lookup over the globe. Every
// entry in vectorTable is a structural index or a continuous source edge;
// none is a geographic color pixel.
export const VECTOR_WORLD_VERTEX=`varying vec2 uvAtlas;
void main(){uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const VECTOR_WORLD_FRAGMENT=`
precision highp float;
precision highp int;
precision highp sampler2D;
uniform highp sampler2DArray vectorPages;
uniform int vectorLayerRows;
uniform sampler2D vectorTable,rootTable,certifiedSlots,atlasPalette,ownerMeta,ownerRoles,physicalMeta,vectorStrokeMask;
uniform vec2 vectorSize,rootSize,certificateSize,paletteSize,ownerSize,physicalSize,dictCounts;
uniform vec2 viewportSize,rasterSize,screenCenter,centerRoot,centerFraction;
uniform vec3 eye,right,up,forward,localEye,localRight,localUp,localForward,background,vectorSelectedColor;
uniform float focal,dpr,nearView,centerLat,eyeC,bordersEnabled,fastMotion,certificateScale,vectorStrokesReady;
uniform int maxVectorSteps,vectorLayers,aaSamples,borderAxes,rootSlotStride,vectorRowMask,vectorRowShift,rootRowMask,rootRowShift;
uniform vec4 normalBorder,internalBorder,hydroBorder,selectedBorder[7];
uniform float hydroWidth;
uniform vec2 borderWidth;
uniform float selectedWidth[7];
varying vec2 uvAtlas;
vec4 vecRow(int i){
 int y=i>>vectorRowShift,x=i&vectorRowMask;
 if(vectorLayerRows>0)return texelFetch(vectorPages,ivec3(x,y%vectorLayerRows,y/vectorLayerRows),0);
 return texelFetch(vectorTable,ivec2(x,y),0);
}
vec4 rootRow(int i){return texelFetch(rootTable,ivec2(i&rootRowMask,i>>rootRowShift),0);}
int uniformSlot(int root){return (-root-2)%rootSlotStride;}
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
   if(f.w>0.0&&(j&7)==0){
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
 if(root<0)return root<-1?uniformSlot(root):0;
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
vec4 vectorLookRoot(vec4 p){
 if(p.x<0.0)return vec4(-1.0);
 vec4 roots=rootRow(int(p.y)*90+int(p.x));
 if(roots.x==-1.0)return vec4(-1.0);
 vec4 ids=vec4(0.0),cert=pointCertificate(p);
 for(int k=0;k<4;k++){
  if(k>=vectorLayers)break;
  // Only the neutral background in paint() reads the land slot. Water
  // and lake slots still participate in both paint and stroke masking.
  if(k==1&&ids.x>0.0&&paletteAt(ids.x).a>0.5)continue;
  ids[k]=cert[k]>=0.0?cert[k]:float(queryProgram(addressOf(roots[k]),p.zw,p.xy));
 }
 return ids;
}
vec3 paint(vec4 key,vec2 css){
 if(key.x<0.0)return background;
 float t=key.x,p=key.y,waterBase=dictCounts.x*2.0+dictCounts.y;
 if(key.w>0.0){vec4 lake=paletteAt(waterBase+key.w);if(lake.a>0.5)return lake.rgb;}
 if(key.z>0.0){vec4 water=paletteAt(waterBase+key.z);if(water.a>0.5)return water.rgb;}
 vec4 country=t>0.0?paletteAt(t):vec4(0.0);
 if(country.a<=0.5)return paletteAt(dictCounts.x*2.0+p).rgb;
 vec3 color=country.rgb;vec4 stripe=paletteAt(dictCounts.x+t);
 if(stripe.a>0.5){float u=(css.x-(viewportSize.y-css.y))*0.70710678,d=abs(mod(mod(u,9.0)+9.0,9.0)-4.5),aa=0.5/dpr;color=mix(stripe.rgb,color,smoothstep(1.3-aa,1.3+aa,d));}
 return color;
}
vec4 stronger(vec4 a,vec4 b){return a.a>=b.a?a:b;}
void main(){
 vec2 css=uvAtlas*viewportSize,stepSize=0.25*viewportSize/rasterSize;
 // Outside the projected sphere, neither the four AA probes nor the
 // neighboring derivatives can reach a geographic sample. Keep a padded
 // band so derivatives and analytic globe-edge antialiasing are unchanged.
 float disk=focal/sqrt(max(eyeC,1e-12)),pad=2.0*max(viewportSize.x/rasterSize.x,viewportSize.y/rasterSize.y)+.005;
 if(length(css-screenCenter)>disk+pad){
  gl_FragColor=vec4(background,1.0);
  #include <colorspace_fragment>
  return;
 }

 vec4 center=geographicRoot(css);
 vec4 ids=vectorLookRoot(center);
 vec3 color=paint(ids,css);
 // Only settled edge pixels need extra coverage samples. Both passes
 // classify the same exact source coordinates at every camera scale.
 if(fastMotion<.5&&aaSamples>1&&(center.x<0.||any(lessThan(pointCertificate(center),vec4(0.))))){
  color=vec3(0.);
  for(int j=0;j<aaSamples;j++){
   vec2 pos=css+vec2(j%2==0?-stepSize.x:stepSize.x,j<2?-stepSize.y:stepSize.y);
   color+=paint(vectorLookRoot(geographicRoot(pos)),pos);
  }
  color/=float(aaSamples);
 }
 if(vectorStrokesReady>.5&&center.x>=0.0&&ids.x>=0.0){
  // Full-resolution source-vector line coverage. No repeated seam
  // search exists in this separately compiled interactive program.
  vec4 mask=texture2D(vectorStrokeMask,vec2(uvAtlas.x,1.-uvAtlas.y)),ink=vec4(0.);
  ink=stronger(ink,vec4(vectorSelectedColor,mask.a));
  ink=stronger(ink,vec4(normalBorder.rgb,mask.r));
  if(paletteAt(dictCounts.x*2.0+dictCounts.y+ids.w).a<=.5)ink=stronger(ink,vec4(hydroBorder.rgb,mask.g));
  ink=stronger(ink,vec4(hydroBorder.rgb,mask.b));
  color=mix(color,ink.rgb,ink.a);
 }
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}
`;
