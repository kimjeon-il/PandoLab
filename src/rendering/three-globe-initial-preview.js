import { createGlobeDataTexture, createGlobeMesh, gpuResourceFootprint } from './globe-gpu-resources.js';

/* The startup surface is a two-triangle analytic unit sphere on the same
 * WebGL scene and camera as the map. No fixed geographic picture or second
 * camera can move independently of the map. Only the startup pass sees it. */
const initialGlobeVertex = `
  varying vec2 screen;
  void main() {
    screen = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
const initialGlobeFragment = `
  uniform vec3 eyeHigh, eyeLow, landColor, oceanColor, gridColor;
  uniform sampler2D landMask;
  uniform mat3 viewRotation;
  uniform vec2 viewSize, viewCenter;
  uniform float focal, sphereC, gridStep;
  varying vec2 screen;
  void main() {
    vec3 v = vec3((screen * viewSize - viewCenter) / focal, -1.0);
    vec3 ray = normalize(vec3(dot(viewRotation[0], v),
      dot(viewRotation[1], v), dot(viewRotation[2], v)));
    float b = dot(eyeHigh, ray) + dot(eyeLow, ray);
    float disc = b * b - sphereC;
    if (b >= 0.0 || disc < 0.0) discard;
    float t = sphereC / (-b + sqrt(disc));
    vec3 p = normalize(eyeHigh + (eyeLow + t * ray));
    vec2 lonLat=vec2(atan(p.y,p.x),asin(clamp(p.z,-1.0,1.0)));
    vec2 uv=vec2(lonLat.x/6.28318530718+0.5,0.5-lonLat.y/3.14159265359);
    vec3 globeColor=mix(oceanColor,landColor,texture2D(landMask,uv).r);
    vec2 cell = lonLat / gridStep;
    vec2 gap = abs(fract(cell + 0.5) - 0.5);
    vec2 width = max(fwidth(cell), vec2(0.0000001));
    // Suppress meridian aliasing where angular derivatives become very large.
    vec2 line = (1.0 - smoothstep(vec2(0.0), width, gap))
      * (1.0 - smoothstep(vec2(0.15), vec2(0.5), width));
    gl_FragColor = vec4(mix(globeColor, gridColor, 0.40 * max(line.x, line.y)), 1.0);
    #include <colorspace_fragment>
  }
`;
export function decodeInitialGlobeLandMask(spec,decode=globalThis.atob) {
  const {width,height,bits}=spec??{};
  if(!Number.isInteger(width)||!Number.isInteger(height)||width!==height*2||width%8!==0||
      width<16||width>2048||typeof bits!=='string')throw Error('Invalid initial globe land mask');
  const packed=decode(bits);
  if(packed.length!==width*height/8)throw Error('Incomplete initial globe land mask');
  const pixels=new Uint8Array(width*height);
  for(let i=0;i<packed.length;i++){
    const byte=packed.charCodeAt(i),at=i*8;
    for(let bit=0;bit<8;bit++)pixels[at+bit]=byte&(1<<bit)?255:0;
  }
  return {width,height,pixels};
}
/** Noncanonical startup display. Never used to fill missing map tiles. */
export function createInitialGlobePreview(THREE,{renderer,scene,camera,cameraUniforms,initialLandMask,gpuFrameBudget,residency,readPalette}){
  let initialGlobe=null,maskUploaded=false,lastDraw=null;
  function releaseInitialGlobe() {
    if (!initialGlobe)return;
    residency.remove(initialGlobe);
    scene.remove(initialGlobe);initialGlobe.geometry.dispose();
    initialGlobe.material.uniforms.landMask.value.dispose();initialGlobe.material.dispose();
    initialGlobe=null;maskUploaded=false;lastDraw=null;
  }
  function prepareInitialGlobe() {
    if (!initialGlobe) {
      const bytes=initialLandMask.width*initialLandMask.height;
      if (!gpuFrameBudget.admitCreate(bytes+256,1))return null;
      const {width:maskWidth,height:maskHeight,pixels}=decodeInitialGlobeLandMask(initialLandMask);
      const landMask=createGlobeDataTexture(THREE,pixels,maskWidth,maskHeight,{format:THREE.RedFormat,filter:THREE.LinearFilter});
      landMask.wrapS=THREE.RepeatWrapping;landMask.needsUpdate=true;
      const geometry=new THREE.PlaneGeometry(2,2);
      const material=new THREE.ShaderMaterial({
        vertexShader:initialGlobeVertex,fragmentShader:initialGlobeFragment,
        depthTest:false,depthWrite:false,
        uniforms:{...cameraUniforms,viewSize:{value:new THREE.Vector2()},viewCenter:{value:new THREE.Vector2()},
          focal:{value:1},sphereC:{value:1},gridStep:{value:1},landColor:{value:new THREE.Color()},oceanColor:{value:new THREE.Color()},
          landMask:{value:landMask},gridColor:{value:new THREE.Color()}},
      });
      initialGlobe=createGlobeMesh(THREE,geometry,material,0);
      initialGlobe.layers.set(1);scene.add(initialGlobe);
      residency.set(initialGlobe,{...gpuResourceFootprint([geometry],[landMask]),protected:true});
    }
    if(!maskUploaded){const texture=initialGlobe.material.uniforms.landMask.value;
      if(!gpuFrameBudget.admitUpload(texture.image.data.byteLength,1))return false;
      renderer.initTexture(texture);maskUploaded=true;}
    return true;
  }
  function drawInitialGlobe(globeCamera,width,height) {
    if(!initialGlobe||!maskUploaded)return null;
    const {frame,view}=globeCamera,u=initialGlobe.material.uniforms,palette=readPalette();
    if(lastDraw?.camera===globeCamera&&lastDraw.width===width&&lastDraw.height===height&&lastDraw.palette===palette)return 'retained';
    u.viewSize.value.set(width,height);
    u.viewCenter.value.set(frame.center[0],height-frame.center[1]);
    u.focal.value=frame.focal;
    u.sphereC.value=frame.distance*(frame.distance+2*Math.cos(view.pitch*Math.PI/180));
    const gridDegrees=view.zoom<3?30:view.zoom<6?10:view.zoom<10?1:10**(-Math.floor((view.zoom-7)/3));
    u.gridStep.value=gridDegrees*Math.PI/180;
    u.landColor.value.set(palette.loadingSurface?.land??palette.defaultLand);
    u.oceanColor.value.set(palette.loadingSurface?.ocean??palette.ocean);
    u.gridColor.value.set(palette.strokes.country.color);
    // Startup/error previews upload and draw only the loading globe.
    // Canonical territorial and water geometry are activated atomically.
    const previousMask=camera.layers.mask;
    try {camera.layers.set(1);renderer.render(scene,camera);lastDraw={camera:globeCamera,width,height,palette};return 'globe';}
    finally {camera.layers.mask=previousMask;}
  }
  return {prepare:prepareInitialGlobe,draw:drawInitialGlobe,dispose:releaseInitialGlobe,invalidateDraw:()=>{lastDraw=null;},
    restore:()=>{maskUploaded=false;lastDraw=null;if(initialGlobe)initialGlobe.material.uniforms.landMask.value.needsUpdate=true;}};
}
