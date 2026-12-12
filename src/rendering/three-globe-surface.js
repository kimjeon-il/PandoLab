import { createGlobeGpuPreparation, createGlobeMesh } from './globe-gpu-resources.js';
import { createGlobeGpuFrameBudget } from './globe-gpu-frame-budget.js';
import { GLOBE_FIELD_OF_VIEW } from './globe-camera.js';
import { createThreeGlobePaint } from './three-globe-paint.js';
import { createThreeGlobeGeometry } from './three-globe-geometry.js';
import { initialGlobeLandColor } from './three-globe-initial-preview.js';
import { createThreeGlobeLabels } from './three-globe-labels.js';
import { PLACE_LIMITS } from '../document/place-limits.js';
import { renderCacheBudget } from './render-cache-budget.js';
import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { createGlobeDeferredSize } from './globe-frame-preservation.js';
export { globeHydroTextureRects } from './three-globe-paint.js';
export { indexGlobeOutlineRanges, selectGlobeOutlineGroups, globeOutlineRanges } from './globe-outline-cache.js';

const emptySpatialStats = () => ({triangles:0, submittedTriangles:0, segments:0,
  submittedSegments:0, ranges:0, visibleRanges:0, strokeBatches:0, strokeDrawCalls:0,
  directStrokeSegments:0, meshDrawCalls:0, mergedGapTriangles:0, mergedGapSegments:0, savedDrawCalls:0, drawSelections:0, reusedDrawSelections:0, reusedCullRegions:0, recomputedCullRegions:0});

// Invert the active off-axis projection on a single triangle. The same
// ray/unit-sphere intersection as globe-camera keeps the limb aligned even
// when an inspector displaces the centre or the camera is tilted.
function createOcean(THREE,cameraUniforms,palette) {
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array([-1,-1,0, 3,-1,0, -1,3,0]),3));
  const material=new THREE.ShaderMaterial({
    depthWrite:false,depthTest:false,
    uniforms:{...cameraUniforms,ocean:{value:new THREE.Color(palette.ocean)},outside:{value:new THREE.Color(palette.background)}},
    vertexShader:`
      uniform mat3 viewRotation;
      uniform vec3 eyeHigh, eyeLow;
      varying vec3 eye, ray;
      void main() {
        eye = viewRotation * (eyeHigh + eyeLow);
        ray = vec3((position.xy + projectionMatrix[2].xy) / vec2(projectionMatrix[0].x,projectionMatrix[1].y),-1.0);
        gl_Position = vec4(position.xy,0.0,1.0);
      }`,
    fragmentShader:`
      uniform vec3 ocean, outside;
      varying vec3 eye, ray;
      void main() {
        vec3 normal = cross(eye,normalize(ray));
        float inside = 1.0 - dot(normal,normal);
        float edge = max(fwidth(inside)*0.5,1e-7);
        float coverage = dot(eye,ray) < 0.0 ? smoothstep(-edge,edge,inside) : 0.0;
        gl_FragColor = vec4(mix(outside,ocean,coverage),1.0);
        #include <colorspace_fragment>
      }`,
  });
  const mesh=createGlobeMesh(THREE,geometry,material,-1);
  mesh.visible=palette.ocean!==palette.background;
  return mesh;
}

/** Coordinate one scene, one camera and one real draw path. */
export function createThreeGlobeSurface(THREE,{canvas,context,palette,packets,countryCount,hydroCount,
  cacheBudget=renderCacheBudget(),residency,workScheduler=null,measure=(_name,work)=>work(),onBeforeResize=()=>{},onLabelReady=()=>{},onLabelError=()=>{},onOptionalError=()=>{},onOutlineReady=()=>{},onOutlineEvicted=()=>{}}){
  const renderer = new THREE.WebGLRenderer({ canvas, context });
  const deferredSize=createGlobeDeferredSize((width,height,dpr)=>renderer.setDrawingBufferSize(width,height,dpr),onBeforeResize,residency);
  const gpuFrameBudget=createGlobeGpuFrameBudget({totalRenderBytes:cacheBudget.totalRenderBytes});
  const maxPointTextureSize = renderer.capabilities.maxTextureSize;
  renderer.setClearColor(palette.background);
  renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
    throw new Error([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertexShader), gl.getShaderInfoLog(fragmentShader)].filter(Boolean).join('\n'));
  };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(GLOBE_FIELD_OF_VIEW, 1);
  const gpuPreparation=createGlobeGpuPreparation(THREE,{renderer,camera,gpuFrameBudget});
  const eyeHigh = new THREE.Vector3(), eyeLow = new THREE.Vector3();
  const viewRotation = new THREE.Matrix3();
  const zoom = { value: 0 };
  const cameraUniforms = { eyeHigh: { value: eyeHigh }, eyeLow: { value: eyeLow }, viewRotation: { value: viewRotation }, zoom };
  const ocean=createOcean(THREE,cameraUniforms,palette);
  scene.add(ocean);
  const viewport = { value: new THREE.Vector2() }, margin = { value: 0.5 };
  const labels=createThreeGlobeLabels(THREE,{scene,renderer,palette:palette.labels,capacity:PLACE_LIMITS.layoutCandidates,maxTextureSize:maxPointTextureSize,viewport,byteBudget:cacheBudget.labelAtlasBytes,residency,workScheduler,gpuFrameBudget,gpuPreparation,onReady:onLabelReady,onError:onLabelError});
  const paint=createThreeGlobePaint(THREE,{renderer,residency,gpuFrameBudget,countryCount,hydroCount,
    borderCount:Math.max(1,packets.borderGroupCount??0),maxPointTextureSize,readPalette:()=>palette});
  const geometry=createThreeGlobeGeometry(THREE,{scene,renderer,context,palette,countryCount,maxPointTextureSize,cacheBudget,
    cameraUniforms,viewport,margin,paint,residency,gpuFrameBudget,gpuPreparation,onOptionalError,onOutlineReady,onOutlineEvicted});
  let loadingStarted=null;
  let spatialStats=emptySpatialStats(),visibleDrawCalls=0;
  let cullingCamera=null,cullingWidth=0,cullingHeight=0;const cullers=new Map();
  const getCurrentCuller=padding=>{
    let cull=cullers.get(padding);
    if(!cull){cull=createGlobeRangeCuller(cullingCamera.frame,cullingWidth,cullingHeight,padding);cullers.set(padding,cull);}
    return cull;
  };
  function cameraCuller(globeCamera,width,height){
    if(globeCamera!==cullingCamera||width!==cullingWidth||height!==cullingHeight){cullingCamera=globeCamera;cullingWidth=width;cullingHeight=height;cullers.clear();}
    return getCurrentCuller;
  }
  let gpuCamera=null,submittedCamera=null,submittingCamera=null,gpuWidth=0,gpuHeight=0;
  let appearanceRevision=0,lastLabelHit=null;
  function updateGpuCamera(globeCamera,width,height) {
    if(gpuCamera===globeCamera&&gpuWidth===width&&gpuHeight===height)return;
    gpuCamera=globeCamera;gpuWidth=width;gpuHeight=height;
    const {frame,view}=globeCamera;
    zoom.value=view.zoom;eyeHigh.set(Math.fround(frame.eye[0]),Math.fround(frame.eye[1]),Math.fround(frame.eye[2]));
    eyeLow.set(frame.eye[0]-eyeHigh.x,frame.eye[1]-eyeHigh.y,frame.eye[2]-eyeHigh.z);
    viewRotation.set(...frame.right,...frame.up,...frame.forward.map(value=>-value));
    camera.near=frame.distance*.01;camera.far=frame.distance+4;
    camera.setViewOffset(width,height,width/2-frame.center[0],height/2-frame.center[1],width,height);
  }
  function resize(width, height, dpr) {
    viewport.value.set(width, height);
    margin.value = 0.5 / dpr;
    deferredSize.request(width,height,dpr);
  }
  function prepareLabels(globeCamera,width,height,requireComplete=false,candidateLimit=Infinity,options) {
    return labels.update(globeCamera,width,height,cameraCuller(globeCamera,width,height)(0),requireComplete,candidateLimit,options);
  }
  function beginGpuFrame(frameId,timing) {gpuFrameBudget.beginFrame(frameId,timing);}
  function setPalette(next){
    if(!next)return;
    appearanceRevision++;
    if(palette.background!==next.background) {
      renderer.setClearColor(next.background);
      ocean.material.uniforms.outside.value.set(next.background);
    }
    ocean.material.uniforms.ocean.value.set(next.ocean);
    ocean.visible=next.ocean!==next.background;
    if(palette.labels.text!==next.labels.text||palette.labels.halo!==next.labels.halo)labels.setPalette(next.labels);
    geometry.setPalette(next);
    palette=next;
  }
  function restoreCountryPaint(){
    renderer.setClearColor(palette.background);
    gpuFrameBudget.resetTiming();deferredSize.restore();gpuCamera=cullingCamera=null;cullers.clear();
    gpuPreparation.restore();geometry.restoreGpu();paint.restore();loadingStarted=null;labels.restoreTextures();
  }
  const reducedMotion=()=>globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches===true;
  function releaseInitialGlobe(){
    geometry.setLoadingMode(false);paint.releaseLoadingPaint();loadingStarted=null;
  }
  function drawInitialGlobe(globeCamera,width,height,slots,{optionalFaults=new Map()}={}){
    // The existing complete territorial/physical pair is sufficient for
    // the first real draw. Graticule is an optional later refinement.
    loadingStarted??=performance.now();
    if(!paint.setLoadingPaint(slots,initialGlobeLandColor(performance.now()-loadingStarted,reducedMotion())))return null;
    geometry.setLoadingMode(true);
    const prepared=prepareDraw(globeCamera,width,height,false,optionalFaults,false,false,false,true);
    return prepared&&submitPreparedDraw(prepared)?'globe':null;
  }
  // Resident and newly activated frames share one cull/submit path.
  function prepareDraw(globeCamera,width,height,allowOptional=true,optionalFaults=new Map(),residentOnly=false,keepOutlines=false,keepLabels=false,loading=false){
    if(!loading){geometry.setLoadingMode(false);paint.endLoadingPaint();}
    updateGpuCamera(globeCamera,width,height);
    if(!geometry.warmActive()||!paint.flush())return false;
    const stats=emptySpatialStats(),getCuller=cameraCuller(globeCamera,width,height);
    const withoutGrid=measure('three.geometry-cull',()=>geometry.update(getCuller,globeCamera.view.zoom,stats));
    const requiredStats={...stats};
    const allowed=kind=>allowOptional&&!optionalFaults.has('draw')&&!optionalFaults.has(kind);
    const showOutlines=!optionalFaults.has('outlines')&&!optionalFaults.has('draw')&&(keepOutlines||allowed('outlines'));
    measure('three.outline-cull',()=>geometry.updateOutlines(getCuller,stats,showOutlines,residentOnly&&!keepOutlines));
    if(optionalFaults.has('outlines')||optionalFaults.has('draw')){
      geometry.suppressOutlines();Object.assign(stats,requiredStats);
    }
    if((keepLabels||allowed('labels'))&&!optionalFaults.has('labels')&&!optionalFaults.has('draw')){
      try{measure('three.label-upload',()=>labels.flushUploads());}catch(cause){labels.suppress();onOptionalError('labels',cause);}
    }else if(residentOnly&&!optionalFaults.has('labels')&&!optionalFaults.has('draw'))labels.pause();
    else labels.suppress();
    return {stats,requiredStats,withoutGrid,allowOptional:allowOptional||keepOutlines||keepLabels,optionalFaults};
  }
  // The external benchmark must sample the actual submitted camera, not
  // the host's desired view while a certified LOD handover is pending.
  Object.defineProperty(canvas,'__pandoDrawCamera',{configurable:true,get:()=>(submittingCamera??submittedCamera)?.view??null});
  function submitPreparedDraw(prepared){
    const {stats,requiredStats,withoutGrid,allowOptional,optionalFaults}=prepared;
    deferredSize.commit();
    const draw=()=>measure('three.webgl-submit',()=>{
      submittingCamera=gpuCamera;
      try{renderer.render(scene,camera);submittedCamera=submittingCamera;}
      finally{submittingCamera=null;}
    });
    try{draw();}
    catch(cause){
      if((!allowOptional||optionalFaults.has('draw'))&&!geometry.hasVisibleGraticule())throw cause;
      geometry.suppressOutlines();labels.suppress();Object.assign(stats,requiredStats);
      try{draw();}
      catch(gridError){
        if(!geometry.hasVisibleGraticule())throw gridError;
        geometry.setLayerVisibility('graticule',false);Object.assign(stats,withoutGrid);
        onOptionalError('graticule',gridError);draw();
      }
      onOptionalError('draw',cause);
    }
    const labelHit=labels.hitSnapshot();
    if(lastLabelHit!==labelHit||spatialStats.graticuleDrawCalls!==stats.graticuleDrawCalls||
        spatialStats.submittedSegments!==stats.submittedSegments)appearanceRevision++;
    lastLabelHit=labelHit;spatialStats=stats;visibleDrawCalls=renderer.info.render.calls;return true;
  }
  function drawResident(globeCamera,width,height,rows,parts,keepOutlines=false,keepLabels=false,optionalFaults=new Map(),flushPaint=false){
    if(!geometry.hasActivePair(rows,parts)||!flushPaint&&!paint.ready())return false;
    const prepared=prepareDraw(globeCamera,width,height,false,optionalFaults,true,keepOutlines,keepLabels);
    return Boolean(prepared&&submitPreparedDraw(prepared));
  }
  function trimResidency({trimLabels=true}={}){
    const changed=trimLabels&&labels.trim();
    return geometry.trimResidency()||changed;
  }
  function dispose(){
    delete canvas.__pandoDrawCamera;releaseInitialGlobe();labels.dispose();geometry.dispose();
    scene.remove(ocean);ocean.geometry.dispose();ocean.material.dispose();
    paint.dispose();gpuPreparation.dispose();renderer.dispose();deferredSize.dispose();
  }
  return Object.freeze({resize,prepareDraw,submitPreparedDraw,drawResident,
    hasActivePair:geometry.hasActivePair,hasActivePhysical:geometry.hasActivePhysical,
    drawInitialGlobe,releaseInitialGlobe,reducedMotion,beginGpuFrame,noteGpuFrame:gpuFrameBudget.noteFrame,
    prepareGpuPair:geometry.prepareGpuPair,prepareWorldGpu:geometry.prepareWorldGpu,worldMemory:geometry.worldMemory,activateWorldGpu:geometry.activateWorldGpu,clearWorldGpu:geometry.clearWorldGpu,prepareGpuLookaheadItem:geometry.prepareGpuLookaheadItem,
    commitGpuActivations:geometry.commitGpuActivations,cancelGpuActivations:geometry.cancelGpuActivations,commitGpuPublication:geometry.commitGpuPublication,
    observeLodPublication:geometry.observeLodPublication,clearLodRetention:geometry.clearLodRetention,
    gpuFrameStats:()=>({...gpuFrameBudget.stats(),preparation:gpuPreparation.stats(),size:deferredSize.stats()}),hasDeferredGpuWork:gpuFrameBudget.hasDeferred,gpuLookaheadStats:gpuFrameBudget.speculativeStats,
    canRunMotionGpuLookahead:gpuFrameBudget.canRunMotionSpeculative,setPalette,restoreCountryPaint,
    appearanceRevision:()=>appearanceRevision,
    setCountryPaint(...args){paint.setCountryPaint(...args);appearanceRevision++;},
    setHydroPaint(...args){paint.setHydroPaint(...args);appearanceRevision++;},
    installGraticule:geometry.installGraticule,hasGraticule:geometry.hasGraticule,
    installOutlines:geometry.installOutlines,hasOutlines:geometry.hasOutlines,
    setOutlinePaint(...args){geometry.setOutlinePaint(...args);appearanceRevision++;},
    setLayerVisibility:geometry.setLayerVisibility,
    prepareLabels,trimResidency,hasPendingGeometryResidency:geometry.hasPendingResidency,hasDeferredCleanup:labels.trimNeeded,cacheStats:geometry.cacheStats,labels,dispose,drawCalls:()=>visibleDrawCalls,
    hydroUploadStats:paint.hydroUploadStats,spatialStats:()=>({...spatialStats})});
}
