// One screen primitive drives direct vector lookup over the globe. Every
// entry in vectorTable is a structural index or a continuous source edge;
// none is a geographic color pixel.
export const VECTOR_WORLD_VERTEX=`varying vec2 uvAtlas;
void main(){uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const VECTOR_WORLD_FRAGMENT=`
precision highp float;
precision highp int;
precision highp sampler2D;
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
 return texelFetch(vectorTable,ivec2(i&vectorRowMask,i>>vectorRowShift),0);
}
vec4 rootRow(int i){return texelFetch(rootTable,ivec2(i&rootRowMask,i>>rootRowShift),0);}
int uniformSlot(int root){return (-root-2)%rootSlotStride;}
float uniformClearance(int root){return float((-root-2)/rootSlotStride);}
vec2 queryProgramEdges(int root,vec2 p,out vec4 leftEdge,out vec4 rightEdge,out float seam,out vec2 span,out vec4 slabs){
 leftEdge=rightEdge=vec4(0.0);seam=min(min(p.x,1.0-p.x),min(p.y,1.0-p.y));span=vec2(0.0);slabs=vec4(-1.0,-1.0,0.0,1.0);
 if(root<0)return vec2(root<-1?float(uniformSlot(root)):0.0,seam);
 vec4 n=vecRow(root);float scale=1.0;
 int depth=0;while(n.x==1.0&&depth<maxVectorSteps){
  depth++;
  ivec2 c=ivec2(greaterThanEqual(p,vec2(0.5)));
  p=2.0*p-vec2(c);scale*=0.5;vec4 child=vecRow(int(n.y));int k=c.x+2*c.y;
  n=vecRow(int(child[k]));
 }
 float margin=min(min(p.x,1.0-p.x),min(p.y,1.0-p.y));
 seam=margin*scale;
 if(n.x==0.0)return vec2(n.y,seam);
 int lo=int(n.y),hi=lo+int(n.z);
 int i=0;while(lo+1<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;if(p.y>=vecRow(m).x)lo=m;else hi=m;}
 slabs=vec4(lo>int(n.y)?float(lo-1):-1.0,lo+1<int(n.y+n.z)?float(lo+1):-1.0,p.x,scale);
 vec4 slab=vecRow(lo);float dy=slab.y-slab.x;
 float t=dy>0.0?clamp((p.y-slab.x)/dy,0.0,1.0):0.0;
 lo=int(slab.z);hi=lo+int(slab.w);
 i=0;while(lo<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;vec4 r=vecRow(m);if(p.x<mix(r.x,r.y,t))hi=m;else lo=m+1;}
 int first=int(slab.z),last=int(slab.z+slab.w)-1,at=min(lo,last);
 vec4 curr=vecRow(at);float left=0.0,right=mix(curr.x,curr.y,t),leftSlope=0.0,rightSlope=dy>0.0?abs(curr.y-curr.x)/dy:0.0;
 if(at>first){vec4 prev=vecRow(at-1);left=mix(prev.x,prev.y,t);float m=dy>0.0?(prev.y-prev.x)/dy:0.0;leftSlope=abs(m);leftEdge=vec4((p.x-left)*scale,m,prev.z,1.0);}
 if(at<last){float m=dy>0.0?(curr.y-curr.x)/dy:0.0;rightEdge=vec4((p.x-right)*scale,m,vecRow(at+1).z,1.0);}
 span=vec2(slab.x-p.y,slab.y-p.y)*scale;
 seam=min(seam,min(-span.x,span.y));
 margin=min(margin,min(p.y-slab.x,slab.y-p.y));
 margin=min(margin,min((p.x-left)/(1.0+leftSlope),(right-p.x)/(1.0+rightSlope)));
 return vec2(curr.z,max(0.0,margin)*scale);
}
vec2 queryProgramMargin(int root,vec2 p){
 if(root<0)return vec2(root<-1?float(uniformSlot(root)):0.0,min(min(p.x,1.0-p.x),min(p.y,1.0-p.y))+(root<-1?uniformClearance(root):0.0));
 vec4 n=vecRow(root);float scale=1.0;
 int depth=0;while(n.x==1.0&&depth<maxVectorSteps){
  depth++;
  ivec2 c=ivec2(greaterThanEqual(p,vec2(0.5)));
  p=2.0*p-vec2(c);scale*=0.5;vec4 child=vecRow(int(n.y));int k=c.x+2*c.y;
  n=vecRow(int(child[k]));
 }
 float margin=min(min(p.x,1.0-p.x),min(p.y,1.0-p.y));
 if(n.x==0.0)return vec2(n.y,margin*scale);
 int lo=int(n.y),hi=lo+int(n.z);
 int i=0;while(lo+1<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;if(p.y>=vecRow(m).x)lo=m;else hi=m;}
 vec4 slab=vecRow(lo);float dy=slab.y-slab.x;
 float t=dy>0.0?clamp((p.y-slab.x)/dy,0.0,1.0):0.0;
 lo=int(slab.z);hi=lo+int(slab.w);
 i=0;while(lo<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;vec4 r=vecRow(m);if(p.x<mix(r.x,r.y,t))hi=m;else lo=m+1;}
 int first=int(slab.z),last=int(slab.z+slab.w)-1,at=min(lo,last);
 vec4 curr=vecRow(at);float left=0.0,right=mix(curr.x,curr.y,t),leftSlope=0.0,rightSlope=dy>0.0?abs(curr.y-curr.x)/dy:0.0;
 if(at>first){vec4 prev=vecRow(at-1);left=mix(prev.x,prev.y,t);leftSlope=dy>0.0?abs(prev.y-prev.x)/dy:0.0;}
 margin=min(margin,min(p.y-slab.x,slab.y-p.y));
 margin=min(margin,min((p.x-left)/(1.0+leftSlope),(right-p.x)/(1.0+rightSlope)));
 return vec2(curr.z,max(0.0,margin)*scale);
}
// Hot-path owner lookup: no adjacent segment/clearance texture reads.
int queryProgram(int root,vec2 p){
 if(root<0)return root<-1?uniformSlot(root):0;
 vec4 n=vecRow(root);int depth=0;
 while(n.x==1.0&&depth<maxVectorSteps){depth++;ivec2 c=ivec2(greaterThanEqual(p,vec2(.5)));p=2.0*p-vec2(c);n=vecRow(int(vecRow(int(n.y))[c.x+2*c.y]));}
 if(n.x==0.0)return int(n.y);
 int lo=int(n.y),hi=lo+int(n.z),i=0;
 while(lo+1<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;if(p.y>=vecRow(m).x)lo=m;else hi=m;}
 vec4 slab=vecRow(lo);float dy=slab.y-slab.x,t=dy>0.0?clamp((p.y-slab.x)/dy,0.0,1.0):0.0;
 lo=int(slab.z);hi=lo+int(slab.w);i=0;while(lo<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;vec4 r=vecRow(m);if(p.x<mix(r.x,r.y,t))hi=m;else lo=m+1;}
 return int(vecRow(min(lo,int(slab.z+slab.w)-1)).z);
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
vec4 vectorSample(vec4 p,int layers,out vec4 margins){
 // Invisible trailing physical programs have no fill or stroke transitions.
 margins=vec4(1e6);if(p.x<0.0)return vec4(-1.0);
 vec4 r=rootRow(int(p.y)*90+int(p.x));if(r.x==-1.0)return vec4(-1.0);
 vec4 ids=vec4(0.0);int k=0;while(k<layers){
  vec2 q=queryProgramMargin(int(r[k]),p.zw);ids[k]=q.x;margins[k]=q.y;k++;
 }
 return ids;
}
vec4 pointCertificate(vec4 p){if(certificateScale<=0.0)return vec4(-1.0);vec2 at=(p.xy+p.zw)*certificateScale,f=fract(at);if(min(min(f.x,1.0-f.x),min(f.y,1.0-f.y))<0.0001)return vec4(-1.0);vec2 q=floor(at);return texelFetch(certifiedSlots,ivec2(q),0);}
vec4 vectorLookRoot(vec4 p,bool onlyOwner){if(p.x<0.0)return vec4(-1.0);vec4 roots=rootRow(int(p.y)*90+int(p.x));if(roots.x==-1.0)return vec4(-1.0);vec4 ids=vec4(0.0),cert=pointCertificate(p);int layers=onlyOwner?1:vectorLayers;for(int k=0;k<4;k++){if(k>=layers)break;ids[k]=cert[k]>=0.0?cert[k]:float(queryProgram(int(roots[k]),p.zw));}return ids;}
vec4 vectorLook(vec2 css,bool onlyOwner){return vectorLookRoot(geographicRoot(css),onlyOwner);}
vec4 paletteAt(float i){int p=int(i),w=int(paletteSize.x);return texelFetch(atlasPalette,ivec2(p%w,p/w),0);}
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
vec4 ownerAt(float t,sampler2D table){if(t<0.0)return vec4(0.0);return floor(texture2D(table,(vec2(mod(t,ownerSize.x),floor(t/ownerSize.x))+0.5)/ownerSize)*255.0+0.5);}
vec4 borderPair(float a,float b,float along,out float width){
 width=0.0;if(a<0.0||b<0.0||a==b)return vec4(0.0);
 vec4 aa=ownerAt(a,ownerMeta),bb=ownerAt(b,ownerMeta);if(all(equal(aa.xy,bb.xy)))return vec4(0.0);
 vec4 ar=ownerAt(a,ownerRoles),br=ownerAt(b,ownerRoles);bool internal=all(equal(aa.zw,bb.zw))&&any(notEqual(aa.zw,vec2(0.0)));
 int role=int(max(max(ar.x,br.x),internal?0.0:max(ar.y,br.y)));
 if(role>0&&role<7&&selectedBorder[role].a>0.0){width=selectedWidth[role];return selectedBorder[role];}
 if(bordersEnabled<0.5)return vec4(0.0);if(internal){width=borderWidth.y;return mod(along,5.0)<3.0?internalBorder:vec4(0.0);}
 width=borderWidth.x;return normalBorder;
}
// The exact vector arrangement stores continuous slab-edge endpoints. Their
// signed line equation and the geographic-to-screen Jacobian give CSS-pixel
// perpendicular distance rather than an axis-dependent binary outline.
vec4 physicalAt(float t){return floor(texture2D(physicalMeta,(vec2(mod(t,physicalSize.x),floor(t/physicalSize.x))+0.5)/physicalSize)*255.0+0.5);}
vec4 layerPair(int layer,float a,float b,float along,out float width){
 width=0.0;if(a<0.0||b<0.0||a==b)return vec4(0.0);
 if(layer==0)return borderPair(a,b,along,width);
 if(layer==1){if(bordersEnabled<0.5||(a>0.0)==(b>0.0))return vec4(0.0);width=borderWidth.x;return normalBorder;}
 if(hydroBorder.a<=0.0)return vec4(0.0);
 if(all(equal(physicalAt(a).xy,physicalAt(b).xy)))return vec4(0.0);
 width=hydroWidth;return hydroBorder;
}
vec4 distanceInk(vec4 q,float width,float distance){
 if(q.a<=0.0||width<=0.0)return vec4(0.0);
 float aa=.5/dpr,r=width*.5;
 q.a*=1.0-smoothstep(max(0.0,r-aa),r+aa,distance);
 return q;
}
vec4 stronger(vec4 a,vec4 b){return a.a>=b.a?a:b;}
vec4 exactEdgeInk(int layer,float slot,vec4 edge,vec2 span,vec2 dx,vec2 dy,vec2 css){
 if(edge.w==0.0)return vec4(0.0);
 vec2 grad=vec2(dx.x-edge.y*dx.y,dy.x-edge.y*dy.y);
 float norm=dot(grad,grad);if(norm<=0.0)return vec4(0.0);
 vec2 foot=-edge.x*grad/norm;
 // Clamp to the actual stored segment, never extend a line beyond its
 // source slab endpoint. The local Jacobian maps that endpoint to screen.
 float y=dot(vec2(dx.y,dy.y),foot);
 if(y<span.x||y>span.y){
  y=clamp(y,span.x,span.y);float x=-edge.x+edge.y*y,det=dx.x*dy.y-dy.x*dx.y;
  if(abs(det)<1e-20)return vec4(0.0);
  foot=vec2(x*dy.y-y*dy.x,dx.x*y-dx.y*x)/det;
 }
 float width;vec4 q=layerPair(layer,slot,edge.z,abs(grad.x)>=abs(grad.y)?css.y:css.x,width);
 return distanceInk(q,width,length(foot)/dpr);
}
// Horizontal transitions must inspect the immediate adjacent slab, not
// a distant sample that can jump completely over a thin territory.
float slabEndSlot(int row,float x,bool upper){
 vec4 slab=vecRow(row);int lo=int(slab.z),hi=lo+int(slab.w),i=0;
 while(lo<hi&&i<maxVectorSteps){i++;int m=(lo+hi)/2;vec4 r=vecRow(m);if(x<(upper?r.y:r.x))hi=m;else lo=m+1;}
 return vecRow(min(lo,int(slab.z+slab.w)-1)).z;
}
vec4 horizontalSlabInk(int layer,vec4 slabs,vec2 span,vec2 dx,vec2 dy,vec2 css,float r){
 vec4 ink=vec4(0.0);vec2 grad=vec2(dx.y,dy.y);float norm=dot(grad,grad);
 if(norm<=0.0)return ink;
 for(int k=0;k<2;k++){
  int other=int(slabs[k]);if(other<0)continue;
  vec2 foot=span[k]*grad/norm;float dist=length(foot)/dpr;if(dist>r)continue;
  float x=slabs.z+dot(vec2(dx.x,dy.x),foot)/slabs.w;if(x<0.0||x>=1.0)continue;
  float a=slabEndSlot(other+(k==0?1:-1),x,k!=0),b=slabEndSlot(other,x,k==0),width;
  vec4 q=layerPair(layer,a,b,css.x,width);
  ink=stronger(ink,distanceInk(q,width,dist));
 }
 return ink;
}
float layerLookPoint(vec4 p,int layer){if(p.x<0.0)return -1.0;vec4 r=rootRow(int(p.y)*90+int(p.x));if(r.x==-1.0)return -1.0;float cert=pointCertificate(p)[layer];return cert>=0.0?cert:float(queryProgram(int(r[layer]),p.zw));}
float layerLook(vec2 css,int layer){return layerLookPoint(geographicRoot(css),layer);}
// Horizontal edges and hierarchy/root/slab junctions need neighboring
// programs. Restrict this bounded fallback to pixels near those seams.
// Find the real transition along each axis, then combine perpendicular
// crossing distances for the same neighboring region (orientation invariant).
vec4 seamStroke(int layer,vec4 center,vec2 css,float radius,vec4 farGeo[4]){
 float slot=center[layer],farX=-1.0,farY=-1.0,distX=1e10,distY=1e10,widthX=0.0,widthY=0.0;
 vec4 inkX=vec4(0.0),inkY=vec4(0.0);
 for(int k=0;k<4;k++){
  vec2 axis=k<2?vec2(1.0,0.0):vec2(0.0,1.0);if(k%2==1)axis=-axis;
  float other=layerLookPoint(farGeo[k],layer),width;
  vec4 ink=layerPair(layer,slot,other,k<2?css.y:css.x,width);
  if(ink.a<=0.0)continue;
  float lo=0.0,hi=radius;
  for(int j=0;j<4;j++){float at=(lo+hi)*.5;
   float value=layerLook(css+axis*at,layer),unused;
   if(layerPair(layer,slot,value,k<2?css.y:css.x,unused).a>0.0)hi=at;else lo=at;}
  float dist=(lo+hi)*.5;
  if(k<2&&dist<distX){distX=dist;inkX=ink;widthX=width;farX=other;}
  if(k>=2&&dist<distY){distY=dist;inkY=ink;widthY=width;farY=other;}
 }
 if(farX>=0.0&&farX==farY){
  float d=distX*distY/max(length(vec2(distX,distY)),1e-10);
  return distanceInk(inkX,widthX,d);
 }
 return stronger(distanceInk(inkX,widthX,distX),distanceInk(inkY,widthY,distY));
}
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

 vec2 a=css+vec2(-stepSize.x,-stepSize.y),b=css+vec2(stepSize.x,-stepSize.y),c=css+vec2(-stepSize.x,stepSize.y),d=css+stepSize;
 vec4 center=geographicRoot(css),margins;vec4 ids;
 #ifdef VECTOR_DIRECT_STROKES
 // The moving fill already uses the exact center sample. Its independent
 // antialiased line pass does not need the adjacent-edge clearances.
 // Certified cells provide an exact constant owner; otherwise trace the
 // same source program. Keep the settled clearance/AA path unchanged.
 if(fastMotion>0.5){ids=vectorLookRoot(center,false);margins=vec4(0.0);}
 else ids=vectorSample(center,vectorLayers,margins);
 #else
 ids=vectorSample(center,vectorLayers,margins);
 #endif
 // The root-relative derivative is continuous across tile seams. Only skip
 // extra source queries when the exact local edge/slab clearance is larger
 // than a conservative screen footprint. Limb/pole and any missing root
 // use the full path.
 vec2 dx=dFdx(center.zw),dy=dFdy(center.zw);
 dx-=round(dx);dy-=round(dy);
 float footprint=max(length(dx),length(dy))*3.0;
 bool safe=center.x>=0.0&&ids.x>=0.0&&footprint>0.0&&footprint<0.2&&center.y>0.0&&center.y<44.0;
 float coverage=min(min(margins.x,margins.y),min(margins.z,margins.w));
 vec3 color;
 // During an actual gesture, retain the full framebuffer and analytical
 // antialiased strokes. Avoid four repeated fill classifications only for
 // interior pixels; the settled frame restores full fill supersampling.
 if((safe&&coverage>footprint)||(fastMotion>0.5&&center.x>=0.0&&ids.x>=0.0))color=paint(ids,css);
 else{color=vec3(0.0);int j=0;while(j<aaSamples){vec2 pos=css+vec2(j%2==0?-stepSize.x:stepSize.x,j<2?-stepSize.y:stepSize.y);color+=paint(vectorLook(pos,false),pos);j++;}color/=float(aaSamples);}
 float r=max(max(borderWidth.x,borderWidth.y),hydroWidth);for(int j=1;j<7;j++)r=max(r,selectedWidth[j]);r=r*.5+0.5/dpr;
 float budget=footprint*max(1.0,r*dpr);
 #ifdef VECTOR_DIRECT_STROKES
 if(center.x>=0.0&&ids.x>=0.0){
  // Full-resolution source-vector line coverage. No repeated seam
  // search exists in this separately compiled interactive program.
  vec4 mask=texture2D(vectorStrokeMask,vec2(uvAtlas.x,1.-uvAtlas.y)),ink=vec4(0.);
  ink=stronger(ink,vec4(vectorSelectedColor,mask.a));
  ink=stronger(ink,vec4(normalBorder.rgb,mask.r));
  if(paletteAt(dictCounts.x*2.0+dictCounts.y+ids.w).a<=.5)ink=stronger(ink,vec4(hydroBorder.rgb,mask.g));
  ink=stronger(ink,vec4(hydroBorder.rgb,mask.b));
  color=mix(color,ink.rgb,ink.a);
 }
 #else
 if(center.x>=0.0&&ids.x>=0.0&&(!safe||coverage<=budget)){
  vec4 ink=vec4(0.0),roots=rootRow(int(center.y)*90+int(center.x));vec4 farGeo[4];bool farReady=false;float seamBudget=max(length(dx),length(dy))*r*dpr*1.76776695;
  for(int layer=0;layer<4;layer++){
   if(layer>=vectorLayers||(layer==1&&bordersEnabled<.5)||(layer>=2&&hydroBorder.a<=0.0)||safe&&margins[layer]>budget)continue;
   // A higher visible water layer covers the lower water edge.
   if(layer==2&&paletteAt(dictCounts.x*2.0+dictCounts.y+ids.w).a>0.5)continue;
   vec4 l,q,slabs;float seam;vec2 span;queryProgramEdges(int(roots[layer]),center.zw,l,q,seam,span,slabs);
   if(safe){ink=stronger(ink,exactEdgeInk(layer,ids[layer],l,span,dx,dy,css));ink=stronger(ink,exactEdgeInk(layer,ids[layer],q,span,dx,dy,css));if(seam<=seamBudget)ink=stronger(ink,horizontalSlabInk(layer,slabs,span,dx,dy,css,r));}
   if(!safe||seam<=seamBudget){
    float radius=r*1.41421356;
    if(!farReady){farGeo[0]=geographicRoot(css+vec2(radius,0.0));farGeo[1]=geographicRoot(css-vec2(radius,0.0));farGeo[2]=geographicRoot(css+vec2(0.0,radius));farGeo[3]=geographicRoot(css-vec2(0.0,radius));farReady=true;}
    ink=stronger(ink,seamStroke(layer,ids,css,radius,farGeo));
   }
  }
  color=mix(color,ink.rgb,ink.a);
 }
 #endif
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}
`;
