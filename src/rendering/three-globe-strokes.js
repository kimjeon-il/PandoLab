import { createGlobeDataTexture, createGlobeMesh } from './globe-gpu-resources.js';
import { globeDrawRangeStarts } from './globe-spatial-partition.js';

const vertexShader = `
  #ifdef DIRECT_ENDPOINTS
    attribute vec3 start,startLow,end,endLow;
  #else
    attribute uvec2 endpointIndices;
    uniform sampler2D pointCoordinates;
    uniform int pointTextureMask,pointTextureShift;
    vec4 pointTexel(uint texel){
      return texelFetch(pointCoordinates,ivec2(int(texel & uint(pointTextureMask)),int(texel >> uint(pointTextureShift))),0);
    }
    // Exact six-word packing, two fetches per point. Power-of-two rows
    // replace division/modulo with shifts/masks, and avoid parity branches.
    void readEndpoint(uint index,out vec3 high,out vec3 low){
      uint first=(index*3u)>>1u;
      vec4 a=pointTexel(first),b=pointTexel(first+1u);
      bool even=(index&1u)==0u;
      high=even?a.xyz:vec3(a.zw,b.x);
      low=even?vec3(a.w,b.xy):b.yzw;
    }
  #endif
  uniform vec3 eyeHigh, eyeLow;
  uniform mat3 viewRotation;
  uniform vec2 viewport;
  uniform float radius, margin;
  #ifdef DASHED_BORDER
    attribute vec2 dashDistances;
    uniform float zoom;
    varying float dashPixel;
  #endif
  #ifdef BORDER_OWNERS
    attribute float ownerGroup;
    uniform sampler2D borderVisibility;
    uniform vec2 borderSize;
    uniform float borderCount;
  #endif
  #ifdef OUTLINE_OWNERS
    attribute float ownerGroup;
    uniform vec2 outlineStyles[5];
    uniform sampler2D outlineRoles;
    uniform vec2 outlineRoleSize;
    varying float strokeAlpha;
  #endif
  varying vec2 strokePoint;
  varying float strokeLength;
  varying float strokeRadius;
  void main() {
    strokePoint = vec2(0.0);
    strokeLength = 0.0;
    strokeRadius = radius;
    #ifdef DASHED_BORDER
      dashPixel = 0.0;
    #endif
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    #ifdef BORDER_OWNERS
      if(ownerGroup >= 0.0 && ownerGroup < borderCount) {
        vec2 pixel = vec2(mod(ownerGroup,borderSize.x),floor(ownerGroup/borderSize.x));
        if(texture2D(borderVisibility,(pixel+0.5)/borderSize).r < 0.5) return;
      }
    #endif
    #ifdef OUTLINE_OWNERS
      vec2 ownerPixel = vec2(mod(ownerGroup,outlineRoleSize.x),floor(ownerGroup/outlineRoleSize.x));
      int code = int(texture2D(outlineRoles,(ownerPixel+0.5)/outlineRoleSize).r*255.0+0.5);
      if (code == 0) return;
      vec2 style = outlineStyles[code];
      strokeRadius = style.x;
      strokeAlpha = style.y;
      if (strokeRadius <= 0.0 || strokeAlpha <= 0.0) return;
    #endif
    #ifndef DIRECT_ENDPOINTS
      vec3 start,startLow,end,endLow;
      readEndpoint(endpointIndices.x,start,startLow);
      readEndpoint(endpointIndices.y,end,endLow);
    #endif
    vec3 a = (start - eyeHigh) + (startLow - eyeLow);
    vec3 b = (end - eyeHigh) + (endLow - eyeLow);
    float facingA = dot(start, a), facingB = dot(end, b);
    if (facingA >= 0.0 && facingB >= 0.0) return;
    float clipA = facingA >= 0.0 ? facingA / (facingA - facingB) : 0.0;
    float clipB = facingB >= 0.0 ? facingB / (facingB - facingA) : 0.0;
    a = mix(a, b, clipA);
    b = mix(b, a, clipB);
    vec4 p = projectionMatrix * vec4(viewRotation * a, 1.0);
    vec4 q = projectionMatrix * vec4(viewRotation * b, 1.0);
    if (p.w <= 0.0 || q.w <= 0.0) return;
    vec2 origin = p.xy / p.w * viewport * 0.5;
    vec2 delta = q.xy / q.w * viewport * 0.5 - origin;
    strokeLength = length(delta);
    if (strokeLength < 0.0001) return;
    vec2 axis = delta / strokeLength;
    float extent = strokeRadius + margin;
    strokePoint = vec2(mix(-extent, strokeLength + extent, position.x), position.y * extent);
    #ifdef DASHED_BORDER
      float distanceA = mix(dashDistances.x, dashDistances.y, clipA);
      float distanceB = mix(dashDistances.y, dashDistances.x, clipB);
      // Match the globe camera's center scale in CSS pixels per radian.
      dashPixel = mix(distanceA, distanceB, strokePoint.x / strokeLength) * exp2(zoom) * (256.0 / 3.14159265359);
    #endif
    vec2 pixel = origin + axis * strokePoint.x + vec2(-axis.y, axis.x) * strokePoint.y;
    gl_Position = vec4(pixel * 2.0 / viewport, 0.0, 1.0);
  }
`;

const fragmentShader = `
  uniform vec3 strokeColor;
  uniform float strokeOpacity;
  uniform float margin;
  varying vec2 strokePoint;
  varying float strokeLength;
  varying float strokeRadius;
  #ifdef DASHED_BORDER
    varying float dashPixel;
  #endif
  #ifdef OUTLINE_OWNERS
    varying float strokeAlpha;
  #endif
  void main() {
    float past = max(0.0, max(-strokePoint.x, strokePoint.x - strokeLength));
    float distance = length(vec2(past, strokePoint.y));
    float coverage = 1.0 - smoothstep(max(0.0, strokeRadius - margin), strokeRadius + margin, distance);
    #ifdef DASHED_BORDER
      float phase = abs(mod(dashPixel + 4.5, 9.0) - 4.5);
      float edge = clamp(fwidth(dashPixel) * 0.5, 0.1, 1.5);
      coverage *= 1.0 - smoothstep(2.5 - edge, 2.5 + edge, phase);
    #endif
    #ifdef OUTLINE_OWNERS
      coverage *= strokeAlpha;
    #endif
    if (coverage <= 0.0) discard;
    gl_FragColor = vec4(strokeColor, coverage * strokeOpacity);
    #include <colorspace_fragment>
  }
`;

/** Keep the exact six-word CPU layout; only texture-row padding is added. */
export function createGlobeStrokePointTexture(THREE, {points,endpointIndices}, maxTextureSize) {
  const texels = Math.max(1, Math.ceil(points.length/4));
  const shift = Math.min(Math.floor(Math.log2(maxTextureSize)), Math.ceil(Math.log2(Math.max(1, Math.sqrt(texels)))));
  const width = 2**shift, height = Math.ceil(texels/width);
  if (height>maxTextureSize)throw Error('Globe stroke point texture capacity exceeded');
  const words=width*height*4, padding=(words-points.length)*points.BYTES_PER_ELEMENT;
  // In decoded packets the index table follows the coordinates. The shader
  // reads exactly six words per point, so the unused tail of the last row
  // can borrow those immutable bytes without copying the entire coast.
  const adjacent=points.buffer===endpointIndices.buffer&&points.byteOffset+points.byteLength===endpointIndices.byteOffset;
  let data=points;
  if(padding&&adjacent&&padding<=endpointIndices.byteLength)data=new Float32Array(points.buffer,points.byteOffset,words);
  else if(padding){data=new Float32Array(words);data.set(points);}
  const texture = createGlobeDataTexture(THREE, data, width, height, {format:THREE.RGBAFormat, type:THREE.FloatType, upload:true});
  return {texture, bytes:data.byteLength, uniforms:{pointCoordinates:{value:texture}, pointTextureWidth:{value:width}, pointTextureMask:{value:width-1}, pointTextureShift:{value:shift}}};
}

export function createThreeGlobeStrokes(THREE, { packet, style, cameraUniforms, viewport, margin, multisampling, order, outlineUniforms, borderUniforms, pointUniforms, sharedMaterial, sharedQuad }) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position',sharedQuad?.position??new THREE.BufferAttribute(Float32Array.of(0,-1,0,1,-1,0,0,1,0,1,1,0),3));
  geometry.setIndex(sharedQuad?.index??[0,1,2,2,1,3]);
  const direct = Boolean(packet.start);
  if (direct) {
    for (const name of ['start','startLow','end','endLow'])geometry.setAttribute(name, new THREE.InstancedBufferAttribute(packet[name], 3));
  }else {
    const endpoints = new THREE.InstancedBufferAttribute(packet.endpointIndices, 2);
    endpoints.gpuType = THREE.IntType;
    geometry.setAttribute('endpointIndices', endpoints);
  }
  if (outlineUniforms||borderUniforms) geometry.setAttribute('ownerGroup', new THREE.InstancedBufferAttribute(packet.ownerGroups, 1));
  if (packet.dashDistances)geometry.setAttribute('dashDistances', new THREE.InstancedBufferAttribute(packet.dashDistances, 2));
  geometry.instanceCount = packet.count;
  const material = sharedMaterial??new THREE.ShaderMaterial({ vertexShader, fragmentShader,
    depthTest: false, depthWrite: false, alphaToCoverage: multisampling, transparent: !multisampling,
    defines: { ...(direct?{DIRECT_ENDPOINTS:1}:{}), ...(outlineUniforms?{OUTLINE_OWNERS:1}:{}),
      ...(borderUniforms?{BORDER_OWNERS:1}:{}), ...(packet.dashDistances?{DASHED_BORDER:1}:{}) },
    uniforms: { ...cameraUniforms, viewport, margin,
      radius: { value: style.width / 2 }, strokeColor: { value: new THREE.Color(style.color) },
      strokeOpacity:{value:style.opacity??1}, ...pointUniforms, ...outlineUniforms, ...borderUniforms } });
  return createGlobeMesh(THREE, geometry, material, order);
}


// All members of one stroke resource retire together. Share the static
// quad and compatible shader materials only within that ownership boundary.
export function createGlobeStrokeBatch(THREE,options){
  let sharedQuad=null;
  const materials=[];
  return (packet,pointUniforms,borderUniforms)=>{
    const direct=Boolean(packet.start),dashed=Boolean(packet.dashDistances);
    const compatible=materials.find(row=>row.direct===direct&&row.dashed===dashed&&row.pointUniforms===pointUniforms&&row.borderUniforms===borderUniforms);
    const mesh=createThreeGlobeStrokes(THREE,{...options,packet,pointUniforms,borderUniforms,sharedQuad,sharedMaterial:compatible?.material});
    sharedQuad??={position:mesh.geometry.getAttribute('position'),index:mesh.geometry.index};
    if(!compatible)materials.push({direct,dashed,pointUniforms,borderUniforms,material:mesh.material});
    return mesh;
  };
}

// Three r187 supports an InterleavedBufferAttribute view of an existing
// InstancedBufferAttribute. A fixed instance offset needs only a VAO
// binding, not an extra coordinate buffer or an upload. All views are
// owned and disposed together with the source mesh.
export const GLOBE_STROKE_VIEW_BYTES=2048; // estimated object/VAO metadata, not buffer bytes
export function createGlobeStrokeRangeViews(THREE,mesh,index){
  const starts=globeDrawRangeStarts(index),views=[mesh],byFirst=new Map([[0,mesh]]),firstByView=new WeakMap([[mesh,0]]),source=mesh.geometry;
  let order=mesh.renderOrder,span=0;
  function orderAt(first){return order+span*first/Math.max(1,index.count);}
  function get(first){
    let view=byFirst.get(first);if(view)return view;
    let lo=0,hi=starts.length-1;
    while(lo<hi){const mid=(lo+hi)>>1;if(starts[mid]<first)lo=mid+1;else hi=mid;}
    if(starts[lo]!==first||lo>=starts.length-1)throw Error('Missing immutable stroke range start');
    // Create a fixed binding view only when its source offset is first used.
    // All actual arrays, index and material are the already owned objects.
    const geometry=new THREE.InstancedBufferGeometry();geometry.setIndex(source.index);
    for(const [name,attribute] of Object.entries(source.attributes)){
      if(!attribute.isInstancedBufferAttribute){geometry.setAttribute(name,attribute);continue;}
      const attributeView=new THREE.InterleavedBufferAttribute(attribute,attribute.itemSize,first*attribute.itemSize,attribute.normalized);
      attributeView.gpuType=attribute.gpuType;geometry.setAttribute(name,attributeView);
    }
    geometry.instanceCount=starts[lo+1]-first;
    view=createGlobeMesh(THREE,geometry,mesh.material,orderAt(first));view.visible=false;
    views.push(view);byFirst.set(first,view);firstByView.set(view,first);return view;
  }
  function setOrder(nextOrder,nextSpan=0){
    order=nextOrder;span=nextSpan;
    for(const [first,view] of byFirst)view.renderOrder=orderAt(first);
  }
  return {views,get,firstOf:view=>firstByView.get(view),setOrder,count:starts.length-1};
}

// Only submitted views belong to the scene. Their geometry, attributes and
// VAO identity stay stable across camera changes; range counts alone change.
export function updateGlobeStrokeRangeViews(scene,rangeViews,ranges,visible,next){
  const prior=rangeViews.views.length;
  let old=0;next.length=0;
  function hide(mesh){mesh.visible=false;if(mesh.parent===scene)scene.remove(mesh);}
  for(let i=0;i<ranges.length;i+=2){
    const first=ranges[i],count=ranges[i+1]-first,mesh=rangeViews.get(first);
    while(old<visible.length&&rangeViews.firstOf(visible[old])<first)hide(visible[old++]);
    if(visible[old]===mesh)old++;
    if(mesh.geometry.instanceCount!==count)mesh.geometry.instanceCount=count;
    if(!mesh.visible)mesh.visible=true;
    if(mesh.parent!==scene)scene.add(mesh);
    next.push(mesh);
  }
  while(old<visible.length)hide(visible[old++]);
  visible.length=0;for(const mesh of next)visible.push(mesh);
  return rangeViews.views.length-prior;
}
