// One screen primitive drives direct vector lookup over the globe. Every
// entry in vectorTable is a structural index or a continuous source edge;
// none is a geographic color pixel.
export const VECTOR_WORLD_VERTEX=`varying vec2 uvAtlas;
void main(){uvAtlas=vec2((position.x+1.0)*0.5,(1.0-position.y)*0.5);gl_Position=vec4(position.xy,0.0,1.0);}`;
export const VECTOR_WORLD_FRAGMENT=`
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D vectorTable,atlasPalette,ownerMeta,ownerRoles;
uniform vec2 vectorSize,paletteSize,ownerSize,dictCounts;
uniform vec2 viewportSize,rasterSize,screenCenter,centerRoot,centerFraction;
uniform vec3 eye,right,up,forward,localEye,localRight,localUp,localForward,background;
uniform float focal,dpr,nearView,centerLat,eyeC,bordersEnabled;
uniform int maxVectorSteps,vectorLayers,aaSamples,borderAxes;
uniform vec4 normalBorder,internalBorder,selectedBorder[7];
uniform vec2 borderWidth;
uniform float selectedWidth[7];
varying vec2 uvAtlas;
vec4 vecRow(int i){
 int width=int(vectorSize.x);
 return texture2D(vectorTable,(vec2(float(i%width),float(i/width))+0.5)/vectorSize);
}
vec2 queryProgramMargin(int root,vec2 p){
 if(root<0)return vec2(0.0,1.0);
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
int queryProgram(int root,vec2 p){return int(queryProgramMargin(root,p).x);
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
 margins=vec4(0.0);if(p.x<0.0)return vec4(-1.0);
 vec4 r=vecRow(int(p.y)*90+int(p.x));if(r.x<0.0)return vec4(-1.0);
 vec4 ids=vec4(0.0);int k=0;while(k<layers){
  vec2 q=queryProgramMargin(int(r[k]),p.zw);ids[k]=q.x;margins[k]=q.y;k++;
 }
 return ids;
}
vec4 vectorLook(vec2 css,bool onlyOwner){vec4 margins;return vectorSample(geographicRoot(css),onlyOwner?1:vectorLayers,margins);}
vec4 paletteAt(float i){return texture2D(atlasPalette,(vec2(mod(i,paletteSize.x),floor(i/paletteSize.x))+0.5)/paletteSize);}
vec3 paint(vec4 key,vec2 css){
 if(key.x<0.0)return background;
 float t=key.x,p=key.y;
 vec4 country=paletteAt(t),stripe=paletteAt(dictCounts.x+t),physical=paletteAt(dictCounts.x*2.0+p);
 vec4 lake=paletteAt(dictCounts.x*2.0+dictCounts.y+key.w),water=paletteAt(dictCounts.x*2.0+dictCounts.y+key.z);
 if(lake.a>0.5)return lake.rgb;if(water.a>0.5)return water.rgb;
 vec3 color=country.a>0.5?country.rgb:physical.rgb;
 if(stripe.a>0.5&&country.a>0.5){float u=(css.x-(viewportSize.y-css.y))*0.70710678,d=abs(mod(mod(u,9.0)+9.0,9.0)-4.5),aa=0.5/dpr;color=mix(stripe.rgb,color,smoothstep(1.3-aa,1.3+aa,d));}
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
vec4 strokeAt(vec2 css,vec2 axis,float along,float maxRadius){
 float width=0.0,radius=maxRadius,op=0.0;vec4 ink=vec4(0.0);
 int j=0;while(j<3){
  vec2 ids=vec2(-1.0);int side=0;while(side<borderAxes){ids[side]=vectorLook(css+axis*radius*(side==0?-1.0:1.0),true).x;side++;}
  float candidate;vec4 q=borderPair(ids.x,ids.y,along,candidate);
  if(j==0){ink=q;width=candidate;if(ink.a<=0.0||width<=0.0)return vec4(0.0);radius=width*.5+.5/dpr;}
  else if(j==1){if(q.a<=0.0)return vec4(0.0);radius=max(0.0,width*.5-.5/dpr);}
  else op=q.a>0.0?1.0:0.5;
  j++;
 }
 ink.a*=op;return ink;
}
void main(){
 vec2 css=uvAtlas*viewportSize,stepSize=0.25*viewportSize/rasterSize;
 vec2 a=css+vec2(-stepSize.x,-stepSize.y),b=css+vec2(stepSize.x,-stepSize.y),c=css+vec2(-stepSize.x,stepSize.y),d=css+stepSize;
 vec4 center=geographicRoot(css),margins;vec4 ids=vectorSample(center,vectorLayers,margins);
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
 if(safe&&coverage>footprint)color=paint(ids,css);
 else{color=vec3(0.0);int j=0;while(j<aaSamples){vec2 pos=css+vec2(j%2==0?-stepSize.x:stepSize.x,j<2?-stepSize.y:stepSize.y);color+=paint(vectorLook(pos,false),pos);j++;}color/=float(aaSamples);}
 float r=max(borderWidth.x,borderWidth.y);for(int j=1;j<7;j++)r=max(r,selectedWidth[j]);r=r*.5+0.5/dpr;
 if(!safe||margins.x<=footprint*max(1.0,r*dpr)){vec4 ink=vec4(0.0);int j=0;while(j<borderAxes){vec2 axis=j==0?vec2(1.0,0.0):vec2(0.0,1.0);vec4 b=strokeAt(css,axis,j==0?css.y:css.x,r);if(b.a>ink.a)ink=b;j++;}color=mix(color,ink.rgb,ink.a);}
 gl_FragColor=vec4(color,1.0);
 #include <colorspace_fragment>
}
`;
