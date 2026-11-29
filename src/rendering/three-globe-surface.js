import { globeBudgetError, globeCostFits } from './globe-active-budget.js';
import { createGlobeGpuFrameBudget } from './globe-gpu-frame-budget.js';
import { createGlobeDataTexture, createGlobeMesh, globeMeshMaterials, gpuResourceFootprint, createGlobeGpuResidency, disposeGlobeGpuResources, createGlobeTextureCopier } from './globe-gpu-resources.js';
import { GLOBE_FIELD_OF_VIEW } from './globe-camera.js';
import { createThreeGlobeStrokes, createGlobeStrokePointTexture, hydroStyleLookup } from './three-globe-strokes.js';
import { createGlobeOutlineCache } from './globe-outline-cache.js';
import { mergeGlobeDrawRanges, planGlobeCompactionUpdates, useDirectGlobeStrokeAttributes, writeDirectGlobeStrokes, groupGlobeGpuMeshes, combineGlobeDrawMeshes } from './globe-draw-compaction.js';
export { indexGlobeOutlineRanges, selectGlobeOutlineGroups, globeOutlineRanges } from './globe-outline-cache.js';
import { createThreeGlobeLabels } from './three-globe-labels.js';
import { PLACE_LIMITS } from '../document/place-limits.js';
import { renderCacheBudget, renderPacketBuffers, touchRenderCache } from './render-cache-budget.js';
import { createGlobeRangeCuller, createGlobeSpatialSelection } from './globe-spatial-partition.js';

const surfaceVertex = `
  attribute vec3 positionLow;
  #ifdef COUNTRY_PALETTE
    attribute float objectSlot;
    uniform sampler2D objectColors;
    uniform vec2 objectSize;
  #endif
  #ifdef HYDRO_PALETTE
    attribute float objectSlot;
    ${hydroStyleLookup}
  #endif
  uniform vec3 eyeHigh, eyeLow, surfaceColor;
  uniform float zoom, minZoom;
  uniform mat3 viewRotation;
  varying vec3 surfaceNormal, surfaceRay;
  varying vec4 paint;
  void main() {
    if (zoom < minZoom) {
      gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
      return;
    }
    surfaceNormal = position;
    surfaceRay = (position - eyeHigh) + (positionLow - eyeLow);
    #ifdef COUNTRY_PALETTE
      vec2 pixel=vec2(mod(objectSlot,objectSize.x),floor(objectSlot/objectSize.x));
      paint=texture2D(objectColors,(pixel+0.5)/objectSize);
    #elif defined(HYDRO_PALETTE)
      paint = vec4(mix(surfaceColor, hydroTint, hydroStyle(objectSlot).z), 1.0);
    #else
      paint = vec4(surfaceColor,1.0);
    #endif
    gl_Position = projectionMatrix * vec4(viewRotation * surfaceRay, 1.0);
  }
`;

const surfaceFragment = `
  varying vec3 surfaceNormal, surfaceRay;
  varying vec4 paint;
  void main() {
    if (paint.a == 0.0 || dot(surfaceNormal, surfaceRay) >= 0.0) discard;
    gl_FragColor = paint;
    #include <colorspace_fragment>
  }
`;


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
const emptySpatialStats = () => ({triangles:0, submittedTriangles:0, segments:0,
  submittedSegments:0, ranges:0, visibleRanges:0, strokeBatches:0, strokeDrawCalls:0,
  directStrokeSegments:0, compactionUploadBytes:0, meshDrawCalls:0, immutableIndexTriangles:0, rewrittenBlocks:0});

// Consecutive changed bytes in one texture row form one upload. Identical
// spans in adjacent rows merge into one rectangle.
export function globeHydroTextureRects(slots, width) {
  const ordered = [...new Set(slots)].sort((a, b) => a-b), rows = [];
  for (const slot of ordered) {
    const x = slot%width, y = Math.floor(slot/width),last=rows.at(-1);
    if (last&&last.y===y&&last.x+last.width===x)last.width++;
    else rows.push({x, y, width:1, height:1});
  }
  const merged = [], bySpan = new Map();
  for (const row of rows) {
    const key = row.x+':'+row.width, last = bySpan.get(key);
    if (last&&last.y+last.height===row.y)last.height++;
    else {merged.push(row); bySpan.set(key, row);}
  }
  return merged;
}

export function decodeInitialGlobeLandMask(spec,decode=globalThis.atob) {
  const {width,height,bits}=spec??{};
  if(!Number.isInteger(width)||!Number.isInteger(height)||width!==height*2||width%8!==0||
      width<16||width>2048||typeof bits!=='string')throw Error('Invalid initial globe land mask');
  const packed=decode(bits);
  if(packed.length!==width*height/8)throw Error('Incomplete initial globe land mask');
  const pixels=new Uint8Array(width*height);
  for(let i=0;i<pixels.length;i++)pixels[i]=(packed.charCodeAt(i>>3)&(1<<(i&7)))?255:0;
  return {width,height,pixels};
}
export function createThreeGlobeSurface(THREE, { canvas, context, palette, packets, countryCount, baseCountryCount = countryCount, hydroCount, initialLandMask, cacheBudget = renderCacheBudget(), residency, workScheduler = null, onLabelReady = () => {}, onLabelError = () => {}, onOptionalError = () => {} }) {
  const renderer = new THREE.WebGLRenderer({ canvas, context });
  const gpuFrameBudget=createGlobeGpuFrameBudget({totalRenderBytes:cacheBudget.totalRenderBytes});
  const uploadScene=new THREE.Scene(),uploadTarget=new THREE.WebGLRenderTarget(1,1);
  let warmedGeometries=new WeakSet(),warmedTextures=new WeakSet();
  let initialGlobe=null, initialGlobeUploaded=false;
  const maxPointTextureSize = renderer.capabilities.maxTextureSize;
  renderer.setClearColor(palette.ocean);
  renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
    throw new Error([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertexShader), gl.getShaderInfoLog(fragmentShader)].filter(Boolean).join('\n'));
  };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(GLOBE_FIELD_OF_VIEW, 1);
  const countryWidth = Math.min(maxPointTextureSize, Math.max(1, countryCount)), countryHeight = Math.ceil(Math.max(1, countryCount)/countryWidth);
  const channels = new Uint8Array(countryWidth*countryHeight*4);
  let borderVisibilityRevision = 0, countryVisibilityRevision=0;
  const borderSlotRevisions = new Float64Array(Math.max(1, packets.borderGroupCount));
  const texture = createGlobeDataTexture(THREE, channels, countryWidth, countryHeight);
  texture.colorSpace = THREE.SRGBColorSpace;
  let countryTextureUploaded = false, countryPendingFull = true;
  const countryDirtySlots = new Set();
  texture.onUpdate = () => {countryTextureUploaded = true; countryPendingFull = false; countryDirtySlots.clear();};
  const hydroWidth = Math.min(1024, Math.max(1, hydroCount)), hydroHeight = Math.ceil(Math.max(1, hydroCount)/hydroWidth);
  const hydroBytes = new Uint8Array(hydroWidth*hydroHeight);
  const hydroTexture = createGlobeDataTexture(THREE, hydroBytes, hydroWidth, hydroHeight, {format:THREE.RedFormat});
  const hydroCopier = createGlobeTextureCopier(THREE, renderer), hydroDirtySlots = new Set();
  let hydroUploaded = false;
  const hydroUploadStats = {fullUploads:0, partialUploads:0, fullBytes:0, partialBytes:0};
  hydroTexture.onUpdate = () => {hydroUploaded=true;hydroPendingFull=false;hydroDirtySlots.clear();hydroUploadStats.fullUploads++;hydroUploadStats.fullBytes+=hydroBytes.byteLength;};
  let hydroPendingFull=true;
  const hydroTint = new THREE.Color(), hydroStyles = Array.from({length:5}, () => new THREE.Vector3());
  const hydroUniforms = {hydroRoles:{value:hydroTexture}, hydroSize:{value:new THREE.Vector2(hydroWidth, hydroHeight)},
    hydroTint:{value:hydroTint}, hydroStyles:{value:hydroStyles}, hasHydroHighlight:{value:false}};
  let previousHydro = new Map(), waterMeshes = new Map(), previousWaters = new Map(), waterPaintDirty = true, previousWaterTint = null, previousWaterStyles = [];
  const eyeHigh = new THREE.Vector3(), eyeLow = new THREE.Vector3();
  const viewRotation = new THREE.Matrix3();
  const zoom = { value: 0 };
  const cameraUniforms = { eyeHigh: { value: eyeHigh }, eyeLow: { value: eyeLow }, viewRotation: { value: viewRotation }, zoom };
  const viewport = { value: new THREE.Vector2() }, margin = { value: 0.5 };
  const labels=createThreeGlobeLabels(THREE,{scene,renderer,palette:palette.labels,capacity:PLACE_LIMITS.layoutCandidates,maxTextureSize:maxPointTextureSize,viewport,byteBudget:cacheBudget.labelAtlasBytes,residency,workScheduler,gpuFrameBudget,prepareGpuMesh,onReady:onLabelReady,onError:onLabelError});
  const reusableColor = new THREE.Color(), highlightColor = new THREE.Color();
  function restoreCountryPaint() {
    publishedReplay=null;publishedReplayDirty=true;
    warmedGeometries=new WeakSet();warmedTextures=new WeakSet();initialGlobeUploaded=false;
    countryTextureUploaded=false;countryPendingFull=true;texture.clearUpdateRanges();
    hydroUploaded=false;hydroPendingFull=true;hydroDirtySlots.clear();labels.restoreTextures();
  }
  function setCountryPaint(paint, {full = false} = {}) {
    // Keep unconsumed full and partial writes across deferred frames.
    // Only the actual texture upload callback may acknowledge them.
    countryPendingFull||=full||!countryTextureUploaded;
    for (const [index, {color, visible, highlight}] of paint) {
      reusableColor.set(color||palette.defaultLand);
      if (highlight?.alpha>0)reusableColor.lerp(highlightColor.set(highlight.color), highlight.alpha);
      reusableColor.convertLinearToSRGB();
      const offset = index*4, next = [Math.round(reusableColor.r*255), Math.round(reusableColor.g*255), Math.round(reusableColor.b*255), visible?255:0];
      if (next.every((value, channel) => value===channels[offset+channel]))continue;
      if(channels[offset+3]!==next[3])countryVisibilityRevision++;
      channels.set(next, offset); countryDirtySlots.add(index);
    }
  }
  function flushCountryPaint() {
    if (!countryPendingFull&&!countryDirtySlots.size)return true;
    const full=countryPendingFull,bytes=full?channels.byteLength:countryDirtySlots.size*4;
    assertSingleUpload(bytes);
    if (!gpuFrameBudget.admitUpload(bytes,1))return false;
    texture.clearUpdateRanges();
    if (countryTextureUploaded&&!full)for (const slot of countryDirtySlots)texture.addUpdateRange(slot*4,4);
    texture.needsUpdate=true;renderer.initTexture(texture);return true;
  }
  const layers = new Map(), residentMeshes = new Map();
  const meshLedger = createGlobeGpuResidency(residency);
  const meshCacheStats = {hits:0, misses:0, evictions:0};
  const spatialResources = new Set(), activeSpatialResources = new Set(), dirtyOutlineOwners = new Map();
  const strokeResources = {country:new Set(), river:new Set()};
  let spatialStats = emptySpatialStats();
  let cullingCamera = null, cullingWidth = 0, cullingHeight = 0, cullers = new Map();
  let activePhysical = null, physicalLayers = null;
  const visibleLayers = {lakes:true, rivers:true};
  let activeView = null, activeTerritoryInput = null, activeBorders = [], activeBase = [], showBorders = true;
  function addLayer(name, mesh) {
    if (!layers.has(name))layers.set(name, []);
    layers.get(name).push(mesh);
  }
  function geometryUploadBytes(geometry) {
    const attributes=new Set(Object.values(geometry.attributes??{}));let bytes=0;
    for (const attribute of attributes)bytes+=attribute.array?.byteLength??0;
    if (geometry.index)bytes+=geometry.index.array?.byteLength??0;
    return bytes;
  }
  function assertSingleUpload(bytes) {
    if (bytes>gpuFrameBudget.stats().limits.maxSingleUploadBytes)
      throw Object.assign(new RangeError('GPU resource exceeds single upload allowance'),{code:'PL-THREE-GPU-FRAME-BUDGET'});
  }
  function prepareGpuMesh(mesh) {
    const texture=mesh.material?.uniforms?.pointCoordinates?.value??null;
    if (texture&&!warmedTextures.has(texture)) {
      const bytes=texture.image?.data?.byteLength??0;
      assertSingleUpload(bytes);
      if (!gpuFrameBudget.admitUpload(bytes,1))return false;
      texture.needsUpdate=true;renderer.initTexture(texture);warmedTextures.add(texture);
    }
    const geometry=mesh.geometry;
    if (!warmedGeometries.has(geometry)) {
      const bytes=geometryUploadBytes(geometry);assertSingleUpload(bytes);
      if (!gpuFrameBudget.admitUpload(bytes,1))return false;
      stageGpuMesh(mesh);warmedGeometries.add(geometry);
    }
    return true;
  }
  function stageGpuMesh(mesh) {
    const geometry=mesh.geometry,parent=mesh.parent,visible=mesh.visible;
    const drawRange={...geometry.drawRange},instanceCount=geometry.instanceCount;
    const previousTarget=renderer.getRenderTarget(),previousAutoClear=renderer.autoClear;
    parent?.remove(mesh);uploadScene.add(mesh);mesh.visible=true;
    if (instanceCount!==undefined)geometry.instanceCount=1;
    if (geometry.setDrawRange) {
      const available=geometry.index?.count??geometry.getAttribute?.('position')?.count??3;
      geometry.setDrawRange(0,Math.min(3,available));
    }
    try {
      renderer.setRenderTarget(uploadTarget);renderer.autoClear=true;renderer.clear(true,true,true);
      renderer.render(uploadScene,camera);
    } finally {
      uploadScene.remove(mesh);parent?.add(mesh);mesh.visible=visible;
      if (geometry.setDrawRange)geometry.setDrawRange(drawRange.start,drawRange.count);
      if (instanceCount!==undefined)geometry.instanceCount=instanceCount;
      renderer.setRenderTarget(previousTarget);renderer.autoClear=previousAutoClear;
    }
  }
  function updateGpuCamera(globeCamera,width,height) {
    const {frame,view}=globeCamera;
    zoom.value=view.zoom;eyeHigh.fromArray(frame.eye.map(Math.fround));
    eyeLow.set(frame.eye[0]-eyeHigh.x,frame.eye[1]-eyeHigh.y,frame.eye[2]-eyeHigh.z);
    viewRotation.set(...frame.right,...frame.up,...frame.forward.map(value=>-value));
    camera.near=frame.distance*.01;camera.far=frame.distance+4;
    camera.setViewOffset(width,height,width/2-frame.center[0],height/2-frame.center[1],width,height);
  }
  // The logical visibility/ownership of a packet is independent of which
  // spatial ranges its current camera actually submits.
  function spatialResource(objects, material, update, pointResources = [], retained = null, {geometries = null, workspace = () => [], disposeExtra = () => {}, optional = false, warm = null} = {}) {
    let enabled = true, disposed = false;
    const materials = globeMeshMaterials(objects);
    if (material)materials.add(material);
    const immutableBuffers = renderPacketBuffers(retained);
    function readFootprint() {
      return gpuResourceFootprint(geometries?geometries():objects.map(mesh => mesh.geometry),
        pointResources.map(row => row.texture), workspace(), immutableBuffers);
    }
    const resource = {
      material,optional,drawReady:false,update, lastUsed:performance.now(),
      markFootprint:() => meshLedger.mark(resource),
      warmGpu() {if (warm)return warm();for (const mesh of objects)if (!prepareGpuMesh(mesh))return false;return true;},
      hideObjects() {for (const mesh of objects)mesh.visible=false;},
      replayOrder:()=>objects.map(mesh=>mesh.renderOrder),
      beginReplay(order){
        const prior=objects.map(mesh=>({visible:mesh.visible,mask:mesh.layers.mask,order:mesh.renderOrder}));
        for(let i=0;i<objects.length;i++){objects[i].layers.enable(2);objects[i].renderOrder=order[i];}
        return ()=>{for(let i=0;i<objects.length;i++){objects[i].visible=prior[i].visible;objects[i].layers.mask=prior[i].mask;objects[i].renderOrder=prior[i].order;}};
      },
      setOrder(order, span = 0) {objects.forEach((mesh, i) => {mesh.renderOrder = order+span*i/Math.max(1,objects.length);});},
      setStrokeStyle(style) {for (const material of materials) {const u = material.uniforms; if (u.radius)u.radius.value = style.width/2;if(u.strokeColor)u.strokeColor.value.set(style.color);if(u.strokeOpacity)u.strokeOpacity.value=style.opacity??style.alpha??1;}},
      get visible() {return enabled;},
      set visible(value) {
        if (disposed||enabled===Boolean(value))return;
        enabled = Boolean(value);
        if (enabled) {resource.lastUsed = performance.now(); activeSpatialResources.add(resource);}
        else {resource.drawReady=false;activeSpatialResources.delete(resource);for (const mesh of objects)mesh.visible=false;}
      },
      dispose() {
        if (disposed)return;
        disposed = true; activeSpatialResources.delete(resource); spatialResources.delete(resource); meshLedger.remove(resource);
        disposeGlobeGpuResources(scene, objects, {
          geometries:geometries?geometries():objects.map(mesh => mesh.geometry), materials,
          textures:pointResources.map(row => row.texture), afterGeometry:disposeExtra,
        });
      },
    };
    for (const mesh of objects) {mesh.visible = false; scene.add(mesh);}
    spatialResources.add(resource); activeSpatialResources.add(resource); meshLedger.track(resource, readFootprint);
    return resource;
  }
  function strokePadding(options, maxWidth) {
    let radius = options.style.width/2*maxWidth;
    if (options.hydroUniforms)for (const role of hydroStyles)if (role.y>0)radius = Math.max(radius, role.x/2);
    if (options.outlineUniforms)for (const role of options.outlineUniforms.outlineStyles.value)if (role.y>0)radius = Math.max(radius, role.x);
    // Include the end cap and normal expansion in both screen axes.
    return 2*(radius+margin.value)+1;
  }
  const admitNone=()=>false;
  // Update only the compacted prefix. A previous deferred draw may not have
  // uploaded it yet, so never discard unconsumed attribute writes.
  function uploadPrefix(attribute,count){
    if(!count)return 0;
    attribute.clearUpdateRanges();attribute.addUpdateRange(0,count*attribute.itemSize);attribute.needsUpdate=true;
    return count*attribute.itemSize*attribute.array.BYTES_PER_ELEMENT;
  }
  function copyPrefix(attribute,source,writes,count,stride=attribute.itemSize){
    if(!writes.length)return 0;
    for(const {first,end,offset} of writes)attribute.array.set(source.subarray(first*stride,end*stride),offset*stride);
    return uploadPrefix(attribute,count);
  }
  const borderOwnerVisible=slot=>slot==null||slot<0||borderBytes[slot]!==0;
  const countryOwnerVisible=slot=>slot<0||channels[slot*4+3]!==0;
  function localOwnerRevision(slots) {
    const owners=[...new Set(slots)];let global=-1,local=0;
    return ()=>{
      if(global!==borderVisibilityRevision){
        global=borderVisibilityRevision;
        for(const owner of owners)local=Math.max(local,borderSlotRevisions[owner]??0);
      }
      return local;
    };
  }
  function spatialStrokes(packet,options) {
    const pointResources=[],textures=new Map(),drawParts=[];
    let maxWidth=1;
    if(packet.widths.length){maxWidth=1.5;for(const width of packet.widths)maxWidth=Math.max(maxWidth,width);}
    // Keep a spatial packet's own culling granularity rather than merging
    // unrelated parts into a half-million-segment submission.
    for(const row of packet.spatialParts){
      const source=row.packet,direct=useDirectGlobeStrokeAttributes(source);
      let points=null;
      if(!direct){
        points=textures.get(source.points);
        if(!points){points=createGlobeStrokePointTexture(THREE,source.points,maxPointTextureSize);textures.set(source.points,points);pointResources.push(points);}
      }
      const output={count:source.count,widths:new Float32Array(source.widths.length),
        ownerGroups:new Uint16Array(options.hydroUniforms?source.ownerGroups.length:0)};
      if(direct)for(const name of ['start','startLow','end','endLow'])output[name]=new Float32Array(source.count*3);
      else output.endpointIndices=new Uint32Array(source.count*2);
      const mesh=createThreeGlobeStrokes(THREE,{...options,packet:output,pointUniforms:points?.uniforms});
      for(const attribute of Object.values(mesh.geometry.attributes))if(attribute.isInstancedBufferAttribute)attribute.setUsage(THREE.DynamicDrawUsage);
      mesh.geometry.instanceCount=0;
      drawParts.push({source,mesh,output,direct,index:row.index,
        selection:createGlobeSpatialSelection(source,row.index),priorRanges:new Uint32Array(),
        ownerRevision:options.baseBorder?localOwnerRevision(source.ownerGroups):()=>0});
    }
    const resource=spatialResource(drawParts.map(row=>row.mesh),null,(getCuller,currentZoom,stats,moving=false)=>{
      stats.segments+=packet.count;stats.strokeBatches+=drawParts.length;
      const cull=currentZoom>=(options.minZoom??-2)?getCuller(strokePadding(options,maxWidth)+(moving?24:0)):admitNone;
      for(const batch of drawParts){
        const {source,mesh,output,direct,index,selection,ownerRevision}=batch;
        const selected=selection.select(cull,ownerRevision(),options.baseBorder?borderOwnerVisible:null);
        stats.ranges+=index.leafCount;
        if(selected.changed){
          const writes=planGlobeCompactionUpdates(selected.ranges,batch.priorRanges);
          batch.priorRanges=selected.ranges;
          if(writes.length&&direct){
            writeDirectGlobeStrokes(output,source,writes);
            for(const name of ['start','startLow','end','endLow'])stats.compactionUploadBytes+=uploadPrefix(mesh.geometry.getAttribute(name),selected.count);
          }else if(writes.length)stats.compactionUploadBytes+=copyPrefix(mesh.geometry.getAttribute('endpointIndices'),source.endpointIndices,writes,selected.count);
          if(output.widths.length)stats.compactionUploadBytes+=copyPrefix(mesh.geometry.getAttribute('sourceWidth'),source.widths,writes,selected.count);
          if(output.ownerGroups.length)stats.compactionUploadBytes+=copyPrefix(mesh.geometry.getAttribute('ownerGroup'),source.ownerGroups,writes,selected.count);
        }
        if(selected.changed)resource.markFootprint();
        mesh.geometry.instanceCount=selected.count;mesh.visible=selected.count>0;
        if(mesh.visible){stats.visibleRanges+=selected.leaves;stats.submittedSegments+=selected.count;stats.strokeDrawCalls++;if(direct)stats.directStrokeSegments+=selected.count;}
      }
      return true;
    },pointResources,packet,{optional:Boolean(options.optional),workspace:()=>drawParts.flatMap(row=>row.selection.footprint()),
      disposeExtra:()=>strokeResources[options.strokeKind]?.delete(resource)});
    if(options.strokeKind)strokeResources[options.strokeKind].add(resource);
    return resource;
  }
  function setLayerVisibility(name, visible) {
    if((name==='borders'&&showBorders!==visible)||(Object.hasOwn(visibleLayers,name)&&visibleLayers[name]!==visible))publishedReplayDirty=true;
    if (name==='graticule')graticuleVisible = visible;
    for (const mesh of layers.get(name)??[])mesh.visible = visible;
    if (Object.hasOwn(visibleLayers, name)) {
      visibleLayers[name] = visible;
      for (const mesh of physicalLayers?.[name]??[])mesh.visible = visible;
    }
    if (name==='borders') {
      showBorders = visible;
      for (const mesh of activeBorders)mesh.visible = visible;
    }
  }
  function register(name, packet, color, order, minZoom = -2, style = '') {
    const attributes={
      position:new THREE.BufferAttribute(packet.positions,3),
      positionLow:new THREE.BufferAttribute(packet.residuals,3),
    };
    if(packet.slots.length)attributes.objectSlot=new THREE.BufferAttribute(packet.slots,1);
    function makeGeometry(index){
      const geometry=new THREE.BufferGeometry();
      for(const [key,attribute] of Object.entries(attributes))geometry.setAttribute(key,attribute);
      geometry.setIndex(index);return geometry;
    }
    const source=makeGeometry(new THREE.BufferAttribute(packet.indices,1));
    source.addGroup(0,packet.indices.length,0);
    let compact=null,compactIndex=null,compactRanges=new Uint32Array(),submitted=0,visibleLeaves=0,calls=0;
    const material=new THREE.ShaderMaterial({
      vertexShader:surfaceVertex,fragmentShader:surfaceFragment,depthTest:false,depthWrite:false,side:THREE.DoubleSide,
      defines:style==='country'?{COUNTRY_PALETTE:1}:style==='lake'?{HYDRO_PALETTE:1}:{},
      uniforms:{...cameraUniforms,surfaceColor:{value:new THREE.Color(color)},objectColors:{value:texture},
        objectSize:{value:new THREE.Vector2(countryWidth,countryHeight)},minZoom:{value:minZoom},...hydroUniforms},
    });
    const parts=(packet.drawParts??[{packet,index:packet.spatial,offset:0}]).map(row=>({...row,selection:createGlobeSpatialSelection(row.packet,row.index)}));
    const primitiveCount=packet.indices.length/3,totalLeaves=parts.reduce((sum,row)=>sum+row.index.leafCount,0);
    const mesh=createGlobeMesh(THREE,source,[material],order);
    const resource=spatialResource([mesh],material,(getCuller,currentZoom,stats,moving=false)=>{
      const cull=currentZoom>=minZoom?getCuller(moving?24:0):admitNone;
      let changed=false,count=0,leaves=0;
      const selections=parts.map(row=>{
        const selected=row.selection.select(cull,style==='country'?countryVisibilityRevision:0,style==='country'?countryOwnerVisible:null);
        changed||=selected.changed;count+=selected.count;leaves+=selected.leaves;
        return {ranges:selected.ranges,offset:row.offset};
      });
      if(changed){
        const {ranges}=mergeGlobeDrawRanges(selections);
        submitted=count;visibleLeaves=leaves;calls=0;
        if(count&&ranges.length<=4){
          mesh.geometry=source;source.clearGroups();source.setDrawRange(0,Infinity);
          for(let i=0;i<ranges.length;i+=2)source.addGroup(ranges[i]*3,(ranges[i+1]-ranges[i])*3,0);
          calls=ranges.length/2;
        }else if(count){
          // One reusable index allocation; no block growth, per-frame
          // offscreen renders or replacement geometry churn.
          if(!compact){
            compactIndex=new THREE.BufferAttribute(new Uint32Array(packet.indices.length),1).setUsage(THREE.DynamicDrawUsage);
            compact=makeGeometry(compactIndex);resource.markFootprint();
          }
          const writes=planGlobeCompactionUpdates(ranges,compactRanges);compactRanges=ranges;
          stats.compactionUploadBytes+=copyPrefix(compactIndex,packet.indices,writes,count*3,3);
          compact.clearGroups();compact.addGroup(0,count*3,0);compact.setDrawRange(0,count*3);
          mesh.geometry=compact;calls=1;
        }
        resource.markFootprint();
      }
      mesh.visible=submitted>0;
      stats.triangles+=primitiveCount;stats.ranges+=totalLeaves;stats.submittedTriangles+=submitted;
      stats.visibleRanges+=visibleLeaves;stats.meshDrawCalls+=calls;
      if(mesh.geometry===source)stats.immutableIndexTriangles+=submitted;
      return true;
    },[],packet,{geometries:()=>[source,...(compact?[compact]:[])],
      workspace:()=>[compactRanges,...parts.flatMap(row=>row.selection.footprint())],
      warm:()=>{const old=mesh.geometry;try{mesh.geometry=source;return prepareGpuMesh(mesh);}finally{mesh.geometry=old;}}});
    if(name)addLayer(name,resource);
    return resource;
  }
  function registerGpuGroups(rows,role,compatibility,create,stage) {
    const groups=groupGlobeGpuMeshes(rows,compatibility),result=[];
    for (const group of groups) {
      const estimate=group.vertices*26+group.triangles*12+4096;
      const resource=useMesh(role,group.key,()=>{
        const packet=group.rows.length===1?group.rows[0].mesh.packet:
          residency.withTemporary(group.vertices*52+group.triangles*24,'gpu-mesh-batch',()=>combineGlobeDrawMeshes(group.rows));
        return create(packet,group.rows[0]);
      },estimate,stage);
      if (!resource||!resource.warmGpu())return {rows:result,complete:false};
      result.push({resource,rows:group.rows});
    }
    return {rows:result,complete:true};
  }
  if (packets.countries)register('objects', packets.countries, palette.defaultLand, 1, -2,'country');
  const multisampling = Boolean(context.getContextAttributes().antialias);
  const riverStyle = { ...palette.strokes.river, color: palette.ocean };
  const riverMesh = (packet, minZoom, optional=false) => spatialStrokes(packet, {order:3, minZoom, optional,strokeKind:'river',
    style:riverStyle, cameraUniforms, viewport, margin, multisampling, hydroUniforms});
  function strokeCreationBytes(packet) {
    return packet.points.byteLength+packet.count*16+Math.min(packet.count,2048)*48+4096;
  }
  function attachRiverDetail(row, packet) {
    const estimate=strokeCreationBytes(packet);
    if (estimate>gpuFrameBudget.stats().limits.maxSingleCreateBytes)
      throw Object.assign(new RangeError('Detailed river exceeds GPU creation allowance'),{code:'PL-THREE-GPU-FRAME-BUDGET'});
    if (!gpuFrameBudget.admitCreate(estimate,1))return null;
    const resource = riverMesh(packet, row.minZoom,true);resource.visible=false;
    const order = Math.max(0, row.order??0); resource.setOrder(4+.49*order/(order+1));
    return {residentBytes:meshLedger.bytes(resource),warmGpu:()=>resource.warmGpu(),drawReady:()=>resource.drawReady,
      setResidency:options=>meshLedger.configure(resource,options),
      setProtected:value=>meshLedger.protect(resource,value),
      setVisible:visible=>{resource.visible=visible;},dispose:()=>resource.dispose()};
  }
  const countryStrokeStyle = {...palette.strokes.country};
  const strokeOptions = {style:countryStrokeStyle, cameraUniforms, viewport, margin, multisampling, strokeKind:'country'};
  let graticule=null,graticulePacket=null,graticuleVisible=true;
  const graticuleStagingKey={};
  function installGraticule(packet) {
    if (graticule||graticulePacket)return;
    graticulePacket=packet;
    residency.set(graticuleStagingKey,{buffers:renderPacketBuffers(packet),protected:true});
  }
  function prepareGraticule() {
    if (!graticuleVisible)return true;
    if (!graticule&&graticulePacket) {
      const estimate=strokeCreationBytes(graticulePacket);
      if (estimate>gpuFrameBudget.stats().limits.maxSingleCreateBytes)
        throw Object.assign(new RangeError('Graticule exceeds GPU creation allowance'),{code:'PL-THREE-GPU-FRAME-BUDGET'});
      if (!gpuFrameBudget.admitCreate(estimate,1))return false;
      graticule=spatialStrokes(graticulePacket,{...strokeOptions,order:5.5,optional:true,
        multisampling:false,strokeKind:null,style:{color:'#aaaaaa',width:.55,opacity:.34}});
      addLayer('graticule',graticule);graticulePacket=null;residency.remove(graticuleStagingKey);
    }
    if (!graticule)return false;
    const ready=graticule.warmGpu();
    graticule.visible=ready&&graticuleVisible;
    return ready;
  }
  function updateGraticule(getCuller,currentZoom,stats) {
    stats.graticuleDrawCalls=0;
    if(!graticuleVisible)return;
    try {
      if(!prepareGraticule())return;
      const before=stats.strokeDrawCalls;
      graticule.drawReady=graticule.update(getCuller,currentZoom,stats)!==false;
      if(!graticule.drawReady)graticule.hideObjects();
      stats.graticuleDrawCalls=stats.strokeDrawCalls-before;
    }catch(cause){
      if(graticule){graticule.drawReady=false;graticule.visible=false;}
      graticuleVisible=false;onOptionalError('graticule',cause);
    }
  }
  if (packets.graticule)installGraticule(packets.graticule);
  const stages={territory:{input:null,resources:new Set()},physical:{input:null,resources:new Set()}};
  let publishedMeshes=new Set(),publishedReplay=null,publishedReplayDirty=true;
  const isActiveMesh=resource=>activeBase.includes(resource)||activeBorders.includes(resource)||
    Object.values(physicalLayers??{}).some(rows=>rows.includes(resource));
  function retireMesh(resource) {
    if (!isActiveMesh(resource)&&!publishedMeshes.has(resource)&&
        !Object.values(stages).some(stage=>stage.resources.has(resource)))meshLedger.protect(resource,false);
  }
  function resetStage(stage,input=null) {
    if (stage.input===input)return;
    const old=stage.resources;stage.resources=new Set();stage.input=input;
    for (const resource of old)retireMesh(resource);
  }
  function useMesh(role,identity,prepare,estimatedBytes,stage) {
    const key=role+':'+identity,existing=residentMeshes.get(key);
    if (existing) {
      meshCacheStats.hits++;stage.resources.add(existing.mesh);meshLedger.protect(existing.mesh,true);
      return existing.mesh;
    }
    if (estimatedBytes>gpuFrameBudget.stats().limits.maxSingleCreateBytes)
      throw Object.assign(new RangeError('GPU mesh exceeds single creation allowance'),{code:'PL-THREE-GPU-FRAME-BUDGET'});
    if (!gpuFrameBudget.admitCreate(estimatedBytes,1))return null;
    meshCacheStats.misses++;
    const mesh=prepare(),entry={mesh};mesh.visible=false;residentMeshes.set(key,entry);stage.resources.add(mesh);
    meshLedger.configure(mesh,{group:'mesh',evict:()=>evictMesh(key,entry)});
    return mesh;
  }
  let pendingPhysicalActivation=null,pendingTerritoryActivation=null;
  function cancelGpuActivations() {
    pendingPhysicalActivation=pendingTerritoryActivation=null;
    resetStage(stages.territory);resetStage(stages.physical);
  }
  function commitGpuPublication() {
    const previous=publishedMeshes;
    publishedMeshes=new Set([...activeBase,...activeBorders,...Object.values(physicalLayers??{}).flat()]);
    publishedReplayDirty=true;refreshPublishedReplay();
    for (const resource of previous)retireMesh(resource);
    resetStage(stages.territory);resetStage(stages.physical);
  }
  function refreshPublishedReplay(){
    if(!publishedReplayDirty)return;
    publishedReplayDirty=false;
    publishedReplay={rows:activeTerritoryInput,parts:activePhysical,view:activeView,borderRevision:borderVisibilityRevision,
      resources:[...publishedMeshes].filter(resource=>resource.visible&&resource.drawReady).map(resource=>({resource,order:resource.replayOrder()}))};
  }
  function activatePhysicalContext(parts) {
    const stage=stages.physical;
    if (stage.input!==parts) {pendingPhysicalActivation=null;resetStage(stage,parts);}
    if (activePhysical===parts) {
      pendingPhysicalActivation=null;
      for (const resource of Object.values(physicalLayers??{}).flat())if (!resource.warmGpu())return false;
      return true;
    }
    const water=registerGpuGroups(parts.waters,'water',row=>row.id,packet=>register(null,packet,palette.ocean,2),stage);
    if (!water.complete)return false;
    const lakes=registerGpuGroups(parts.lakes,'lake',row=>String(row.minZoom),(packet,row)=>register(null,packet,palette.ocean,2,row.minZoom,'lake'),stage);
    if (!lakes.complete)return false;
    const rivers=[];
    for (const row of parts.riverChunks) {
      const packet=row.packet,estimate=strokeCreationBytes(packet);
      const resource=useMesh('river',row.key,()=>riverMesh(packet,row.minZoom),estimate,stage);
      if (!resource||!resource.warmGpu())return false;
      rivers.push(resource);
    }
    const nextLayers={
      waters:water.rows.map(({resource},i)=>{resource.setOrder(1.6+.3*i/Math.max(1,water.rows.length));return resource;}),
      lakes:lakes.rows.map(({resource},i)=>{resource.setOrder(2+.9*i/Math.max(1,lakes.rows.length));return resource;}),
      rivers:rivers.map((resource,i)=>{resource.setOrder(3+.9*i/Math.max(1,rivers.length));return resource;}),
    };
    const nextWaterMeshes=new Map();
    water.rows.forEach(({rows,resource})=>{const id=rows[0].id;let group=nextWaterMeshes.get(id);if(!group){group=[];nextWaterMeshes.set(id,group);}group.push(resource);});
    pendingPhysicalActivation={parts,physicalLayers:nextLayers,waterMeshes:nextWaterMeshes};return true;
  }
  function activateTerritorialChunks(view,rows) {
    const stage=stages.territory;
    if (stage.input!==rows) {pendingTerritoryActivation=null;resetStage(stage,rows);}
    if (activeTerritoryInput===rows&&view===activeView) {
      pendingTerritoryActivation=null;
      for (const resource of [...activeBase,...activeBorders])if (!resource.warmGpu())return false;
      return true;
    }
    const countries=rows.filter(row=>row.role==='country'),borders=rows.filter(row=>row.role==='border');
    const groups=registerGpuGroups(countries,'territory',()=> 'country',packet=>register(null,packet,palette.defaultLand,1,-2,'country'),stage);
    if (!groups.complete)return false;
    const nextBase=groups.rows.map(({resource},i)=>{resource.setOrder(1+.5*i/Math.max(1,groups.rows.length));return resource;});
    const nextBorders=[];
    for (const row of borders) {
      const packet=row.packet,estimate=strokeCreationBytes(packet);
      const resource=useMesh('border',row.key,()=>spatialStrokes(packet,{...strokeOptions,order:5,baseBorder:row.baseBorder===true}),estimate,stage);
      if (!resource||!resource.warmGpu())return false;
      nextBorders.push(resource);
    }
    nextBorders.forEach((resource,i)=>resource.setOrder(5+.4*i/Math.max(1,nextBorders.length),.4/Math.max(1,nextBorders.length)));
    pendingTerritoryActivation={view,rows,activeBase:nextBase,activeBorders:nextBorders};return true;
  }
  function commitGpuActivations() {
    if (pendingTerritoryActivation) {
      const {view,rows,activeBase:nextBase,activeBorders:nextBorders}=pendingTerritoryActivation;
      const previous=[...activeBase,...activeBorders];
      activeBase=nextBase;activeBorders=nextBorders;activeTerritoryInput=rows;
      for (const resource of previous)if (!isActiveMesh(resource)) {resource.visible=false;retireMesh(resource);}
      if (view!==activeView) {
        activeView=view;const hidden=new Set(view?.hiddenBorders??[]);
        for (let slot=0;slot<borderBytes.length;slot++) {
          const next=hidden.has(slot)?0:255;
          if (borderBytes[slot]!==next) {borderBytes[slot]=next;borderSlotRevisions[slot]=++borderVisibilityRevision;}
        }
      }
      for (const resource of activeBase)resource.visible=true;
      for (const resource of activeBorders)resource.visible=showBorders;
      pendingTerritoryActivation=null;
    }
    if (pendingPhysicalActivation) {
      const {parts,physicalLayers:nextLayers,waterMeshes:nextWaterMeshes}=pendingPhysicalActivation;
      const previous=new Set(Object.values(physicalLayers??{}).flat());
      for (const [role,meshes] of Object.entries(nextLayers))for (const resource of meshes) {resource.visible=visibleLayers[role]!==false;previous.delete(resource);}
      physicalLayers=nextLayers;waterMeshes=nextWaterMeshes;activePhysical=parts;waterPaintDirty=true;
      for (const resource of previous) {resource.visible=false;retireMesh(resource);}
      pendingPhysicalActivation=null;
    }
  }
  function setHydroPaint(slots, waters, styles, color) {
    for (const slot of new Set([...previousHydro.keys(), ...slots.keys()])) {
      const next = slots.get(slot)??0;
      if (hydroBytes[slot]!==next) {hydroBytes[slot] = next; hydroDirtySlots.add(slot);}
    }
    previousHydro = slots;
    hydroUniforms.hasHydroHighlight.value = slots.size>0;
    if (color)hydroTint.set(color);
    for (const [code, style] of styles.entries())hydroStyles[code].set(style.width, style.alpha, style.fillAlpha??0);
    const fills = styles.map(row => row?.fillAlpha??0), tint = hydroTint.getHex();
    const allWater = waterPaintDirty||tint!==previousWaterTint||fills.length!==previousWaterStyles.length||fills.some((value, i) => value!==previousWaterStyles[i]);
    const changed = allWater?waterMeshes.keys():new Set([...previousWaters.keys(), ...waters.keys()].filter(id => previousWaters.get(id)!==waters.get(id)));
    for (const id of changed) {
      const fill = styles[waters.get(id)??0]?.fillAlpha??0;
      for (const mesh of waterMeshes.get(id)??[])mesh.material.uniforms.surfaceColor.value.set(palette.ocean).lerp(hydroTint, fill);
    }
    previousWaters = waters; previousWaterTint = tint; previousWaterStyles = fills; waterPaintDirty = false;
  }
  function flushHydroPaint() {
    if (hydroPendingFull) {
      assertSingleUpload(hydroBytes.byteLength);
      if (!gpuFrameBudget.admitUpload(hydroBytes.byteLength,1))return false;
      hydroTexture.needsUpdate=true;renderer.initTexture(hydroTexture);return true;
    }
    if (!hydroDirtySlots.size)return true;
    const rects=globeHydroTextureRects(hydroDirtySlots,hydroWidth),area=rects.reduce((sum,row)=>sum+row.width*row.height,0);
    if (!hydroUploaded) {hydroPendingFull=true;return flushHydroPaint();}
    if (rects.length>gpuFrameBudget.stats().limits.uploadOperations||area>=hydroBytes.length*.6||!renderer.copyTextureToTexture) {
      if (!gpuFrameBudget.admitUpload(hydroBytes.byteLength,1))return false;
      hydroPendingFull=true;hydroTexture.needsUpdate=true;renderer.initTexture(hydroTexture);return true;
    }
    if (!gpuFrameBudget.admitUpload(area,rects.length))return false;
    hydroCopier.copy(hydroTexture,rects,pixels=>{hydroUploadStats.partialUploads++;hydroUploadStats.partialBytes+=pixels;});
    hydroDirtySlots.clear();return true;
  }
  const borderBytes = new Uint8Array(Math.max(1, packets.borderGroupCount)).fill(255);

  let baseBordersInstalled = false;
  function installBaseBorders(packet) {
    if (baseBordersInstalled)return;
    if (packet.count) {
      const resource = spatialStrokes(packet, {...strokeOptions, order:5, baseBorder:true});
      addLayer('borders', resource); resource.visible = showBorders;
    }
    baseBordersInstalled = true;
  }
  if (packets.borders)installBaseBorders(packets.borders);

  const outlineCache = new Map();
  let paintedOutlines = new Set();
  function installOutlines(key, data, {slot = null, order = 0, count = 1} = {}) {
    if (outlineCache.has(key))return;
    const outline=createGlobeOutlineCache(THREE,{scene,...data,strokeOptions,maxTextureSize:maxPointTextureSize,
      orderForChunk:(part,parts)=>6+.9*((slot===null?0:slot+1)+(order+(part+1)/(parts+1))/Math.max(1,count))/(countryCount+1),
      residency,gpuFrameBudget,prepareGpuMesh,onResidencyChange:()=>{dirtyOutlineOwners.set(outline,key);}});
    outlineCache.set(key, outline); dirtyOutlineOwners.set(outline, key);
  }
  function setOutlinePaint(requested, styles, color) {
    const targets = new Map();
    for (const [key, roles] of requested) {
      const target = touchRenderCache(outlineCache, key); if (target)targets.set(target, roles);
    }
    for (const target of paintedOutlines)if (!targets.has(target))target.hide();
    paintedOutlines = new Set([...targets].filter(([target, local]) => target.paint(local, styles, color)).map(([target]) => target));
  }
  function setPalette(next) {
    if (!next)return;
    if (palette.ocean!==next.ocean) {renderer.setClearColor(next.ocean); waterPaintDirty = true;
      for (const resource of physicalLayers?.lakes??[])resource.material.uniforms.surfaceColor.value.set(next.ocean);}
    const styles = {country:next.strokes.country, river:{...next.strokes.river, color:next.ocean}};
    for (const [kind, target] of [['country', countryStrokeStyle], ['river', riverStyle]]) {
      const value = styles[kind];
      if (target.width===value.width&&target.color===value.color&&target.alpha===value.alpha&&target.opacity===value.opacity)continue;
      Object.assign(target, value);
      for (const resource of strokeResources[kind])resource.setStrokeStyle(target);
    }
    if (palette.labels.text!==next.labels.text||palette.labels.halo!==next.labels.halo)labels.setPalette(next.labels);
    palette = next;
  }


  // Only called after successful visual publication. Never dispose the
  // previously published scene while a replacement is still being drawn.
  function evictMesh(key, entry) {
    if (residentMeshes.get(key)!==entry)return;
    residentMeshes.delete(key); meshCacheStats.evictions++; entry.mesh.dispose();
  }
  residency.set(channels, {buffers:renderPacketBuffers([channels, hydroBytes, borderBytes, borderSlotRevisions]), extraBytes:channels.byteLength+hydroBytes.byteLength, protected:true});
  function evictOutline(slot, entry) {
    if (outlineCache.get(slot)!==entry)return;
    outlineCache.delete(slot); dirtyOutlineOwners.delete(entry); entry.dispose(); dirtyOutlineOwners.delete(entry);
  }
  function trimResidency() {
    const labelsChanged = labels.trim();
    const meshChanged = meshLedger.flush(), outlineChanged = dirtyOutlineOwners.size>0;
    for (const [entry, slot] of dirtyOutlineOwners) {
      if (outlineCache.get(slot)===entry)entry.syncResidency({active:paintedOutlines.has(entry), evict:() => evictOutline(slot, entry)});
    }
    dirtyOutlineOwners.clear();
    return labelsChanged||meshChanged||outlineChanged;
  }
  function cacheStats() {
    const outlineChunks = {residentChunks:0, visibleChunks:0, activeChunks:0, evictedChunks:0, createdChunks:0, shrunkBuffers:0, updatedChunks:0, subsetHits:0, subsetBuilds:0};
    let outlineResidentBytes = 0;
    for (const entry of outlineCache.values()) {
      outlineResidentBytes+=entry.bytes();
      for (const [key, value] of Object.entries(entry.stats()))outlineChunks[key]+=value;
    }
    return {meshes:residentMeshes.size, meshResidentBytes:meshLedger.groupBytes('mesh'), meshLedger:meshLedger.stats(), meshCache:{...meshCacheStats}, gpuObjects:{geometries:renderer.info.memory.geometries,textures:renderer.info.memory.textures}, outlines:outlineCache.size, outlineResidentBytes, outlineChunks};
  }

  function resize(width, height, dpr) {
    viewport.value.set(width, height);
    margin.value = 0.5 / dpr;
    renderer.setPixelRatio(dpr);
    renderer.setSize(width, height, false);
  }
  function prepareLabels(globeCamera,width,height,requireComplete=false,candidateLimit=Infinity) {
    return labels.update(globeCamera,width,height,createGlobeRangeCuller(globeCamera.frame,width,height),requireComplete,candidateLimit);
  }
  function beginGpuFrame(frameId) {gpuFrameBudget.beginFrame(frameId);}
  function prepareGpuFrame(globeCamera,width,height) {
    updateGpuCamera(globeCamera,width,height);
    const country=flushCountryPaint(),hydro=flushHydroPaint();
    return country&&hydro&&countryTextureUploaded&&hydroUploaded;
  }
  function prepareStaticGpuResources(required) {
    for (const name of ['objects','borders'])for (const resource of layers.get(name)??[])if (resource.visible&&!resource.warmGpu())return false;
    return !required||prepareGraticule();
  }
  function releaseInitialGlobe() {
    if (!initialGlobe)return;
    residency.remove(initialGlobe);
    scene.remove(initialGlobe);initialGlobe.geometry.dispose();
    initialGlobe.material.uniforms.landMask.value.dispose();initialGlobe.material.dispose();
    initialGlobe=null;initialGlobeUploaded=false;
  }
  function prepareInitialGlobe(globeCamera,width,height) {
    updateGpuCamera(globeCamera,width,height);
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
    if (!initialGlobeUploaded) {
      const mask=initialGlobe.material.uniforms.landMask.value;
      if(!warmedTextures.has(mask)){
        const bytes=mask.image.data.byteLength;assertSingleUpload(bytes);
        if(!gpuFrameBudget.admitUpload(bytes,1))return false;
        mask.needsUpdate=true;renderer.initTexture(mask);warmedTextures.add(mask);
      }
      const previousMask=camera.layers.mask;
      try {
        camera.layers.set(1);
        if(!prepareGpuMesh(initialGlobe))return false;
      }finally{camera.layers.mask=previousMask;}
      initialGlobeUploaded=true;
    }
    return true;
  }
  function drawInitialGlobe(globeCamera,width,height) {
    if(!initialGlobeUploaded||!initialGlobe)return null;
    updateGpuCamera(globeCamera,width,height);
    const {frame,view}=globeCamera,u=initialGlobe.material.uniforms;
    u.viewSize.value.set(width,height);
    u.viewCenter.value.set(frame.center[0],height-frame.center[1]);
    u.focal.value=frame.focal;
    u.sphereC.value=frame.distance*(frame.distance+2*Math.cos(view.pitch*Math.PI/180));
    const gridDegrees=view.zoom<3?30:view.zoom<6?10:view.zoom<10?1:10**(-Math.floor((view.zoom-7)/3));
    u.gridStep.value=gridDegrees*Math.PI/180;
    u.landColor.value.set(palette.loadingSurface?.land??palette.defaultLand);
    u.oceanColor.value.set(palette.loadingSurface?.ocean??palette.ocean);
    u.gridColor.value.set(palette.strokes.country.color);
    // Startup/error previews submit only the already uploaded land mask.
    // Canonical territorial and water geometry are activated atomically.
    const previousMask=camera.layers.mask;
    try {camera.layers.set(1);renderer.render(scene,camera);return 'globe';}
    finally {camera.layers.mask=previousMask;}
  }
  let residentDrawMode=false;
  function hasActivePair(rows,parts,view=activeView) {return activeTerritoryInput===rows&&activePhysical===parts&&activeView===view;}
  function hasWarmActivePair(rows,parts,view){return hasActivePair(rows,parts,view)&&countryTextureUploaded&&hydroUploaded;}
  // Use the same culling identities for both the moving and settled paths.
  // A repaint at an unchanged camera (e.g. a packet completion) must not
  // rewalk every spatial tree.
  function cameraCuller(globeCamera,width,height){
    if(globeCamera!==cullingCamera||width!==cullingWidth||height!==cullingHeight){
      cullingCamera=globeCamera;cullingWidth=width;cullingHeight=height;cullers=new Map();
    }
    return padding=>{
      if(!cullers.has(padding))cullers.set(padding,createGlobeRangeCuller(globeCamera.frame,width,height,padding));
      return cullers.get(padding);
    };
  }
  function drawResident(globeCamera,width,height,rows,parts,allowRiverDetail=false) {
    if(!countryTextureUploaded||!hydroUploaded||countryPendingFull||hydroPendingFull||countryDirtySlots.size||hydroDirtySlots.size)return false;
    const getCuller=cameraCuller(globeCamera,width,height);
    if(!hasActivePair(rows,parts))return false;
    for (const resource of activeSpatialResources)if(!resource.optional&&!resource.drawReady)return false;
    updateGpuCamera(globeCamera,width,height);
    const stats=emptySpatialStats();
    for (const resource of activeSpatialResources)if(!resource.optional)resource.update(getCuller,globeCamera.view.zoom,stats,true);
    updateGraticule(getCuller,globeCamera.view.zoom,stats);
    // Retain the enabled grid and uploaded detailed rivers on every view.
    for(const resource of activeSpatialResources)if(resource.optional&&resource!==graticule){
      if(allowRiverDetail&&resource.drawReady){
        try{resource.drawReady=resource.update(getCuller,globeCamera.view.zoom,stats,true)!==false;}
        catch(cause){resource.drawReady=false;onOptionalError('rivers',cause);}
        if(!resource.drawReady)resource.hideObjects();
      }else{resource.drawReady=false;resource.hideObjects();}
    }
    if(!residentDrawMode){
      for(const outline of paintedOutlines)outline.suppress();
      labels.suppress();residentDrawMode=true;
    }
    spatialStats=stats;renderer.render(scene,camera);return true;
  }
  function prepareDraw(globeCamera,width,height,activeLimits=null,allowOptional=true,minimumReserved=false,optionalFaults=new Map(),residentOnly=false,allowRiverDetail=allowOptional) {
    residentDrawMode=false;
    updateGpuCamera(globeCamera,width,height);
    const {view}=globeCamera,getCuller=cameraCuller(globeCamera,width,height);
    const countryReady=flushCountryPaint(),hydroReady=flushHydroPaint();
    if (!countryReady||!hydroReady)return false;
    const stats = emptySpatialStats();
    let requiredReady=true;
    for (const resource of activeSpatialResources)if (!resource.optional) {
      resource.drawReady=resource.update(getCuller,view.zoom,stats,residentOnly)!==false;
      requiredReady&&=resource.drawReady;
    }
    if (!requiredReady)return false;
    const actual=()=>({triangles:stats.submittedTriangles,segments:stats.submittedSegments,
      drawCalls:stats.meshDrawCalls+stats.strokeDrawCalls,bytes:0,chunks:0});
    // Mandatory coverage has priority over every optional draw. At minimum
    // precision, an imperfect count estimate cannot invalidate the map.
    if (activeLimits&&!globeCostFits(actual(),activeLimits)&&!minimumReserved)
      throw globeBudgetError(actual(),activeLimits);
    const optionalFits=()=>!activeLimits||globeCostFits(actual(),activeLimits);
    // Ready river chunks were admitted when requested. Do not withdraw them
    // from a visible frame just because estimated spare draw capacity changed.
    const optionalAllowed=kind=>(kind==='rivers'?allowRiverDetail:allowOptional&&optionalFits())&&!optionalFaults.has('draw')&&!optionalFaults.has(kind);
    updateGraticule(getCuller,view.zoom,stats);
    const requiredStats={...stats};
    for (const resource of activeSpatialResources)if (resource.optional&&resource!==graticule) {
      const kind='rivers';
      if (!optionalAllowed(kind)) {resource.drawReady=false;resource.hideObjects();continue;}
      const before={...stats};
      try {resource.drawReady=resource.update(getCuller,view.zoom,stats)!==false;}
      catch (cause) {resource.drawReady=false;onOptionalError(kind,cause);}
      if (!resource.drawReady||!optionalAllowed(kind)) {
        resource.drawReady=false;resource.hideObjects();Object.assign(stats,before);
      }
    }
    // If one optional resource failed, hide other resources of that kind
    // that were prepared earlier in this frame before submission.
    for (const resource of activeSpatialResources)if(resource.optional&&resource!==graticule&&
      optionalFaults.has('rivers')) {resource.drawReady=false;resource.hideObjects();}
    for (const outline of paintedOutlines) {
      if (!optionalAllowed('outlines')) {outline.suppress();continue;}
      const before={...stats};
      try {outline.update(getCuller,strokePadding,stats);}
      catch (cause) {outline.suppress();Object.assign(stats,before);onOptionalError('outlines',cause);continue;}
      if (!optionalFits()) {outline.suppress();Object.assign(stats,before);}
    }
    if(optionalFaults.has('outlines'))for(const outline of paintedOutlines)outline.suppress();
    if (optionalAllowed('labels')) {
      try {labels.flushUploads();}
      catch(cause){labels.suppress();onOptionalError('labels',cause);}
    } else labels.suppress();
    if (activeLimits&&!globeCostFits({...actual(),drawCalls:actual().drawCalls+labels.drawCalls()},activeLimits))labels.suppress();
    return {stats,requiredStats,allowOptional:allowOptional||allowRiverDetail,optionalFaults};
  }
  function submitPreparedDraw(prepared,globeCamera,width,height) {
    const {stats,requiredStats,allowOptional,optionalFaults}=prepared;
    updateGpuCamera(globeCamera,width,height);spatialStats=stats;
    try {renderer.render(scene,camera);}
    catch (cause) {
      if ((!allowOptional||optionalFaults.has('draw'))&&!graticule?.drawReady)throw cause;
      // Shader/driver errors during the combined submission may originate
      // in an optional draw. Verify that the mandatory scene can still draw.
      for(const resource of activeSpatialResources)if(resource.optional&&resource!==graticule){resource.drawReady=false;resource.hideObjects();}
      for(const outline of paintedOutlines)outline.suppress();
      labels.suppress();Object.assign(stats,requiredStats);
      try{renderer.render(scene,camera);}
      catch(gridError){
        if(!graticule?.drawReady)throw gridError;
        graticule.visible=false;graticuleVisible=false;stats.graticuleDrawCalls=0;
        onOptionalError('graticule',gridError);renderer.render(scene,camera);
      }
      onOptionalError('draw',cause);
    }
    return true;
  }
  function dispose() {
    releaseInitialGlobe();labels.dispose();uploadTarget.dispose();
    for (const entry of outlineCache.values())entry.dispose();
    outlineCache.clear(); paintedOutlines.clear(); dirtyOutlineOwners.clear(); residentMeshes.clear();
    residency.remove(channels);residency.remove(graticuleStagingKey);graticulePacket=null;
    for (const resource of [...spatialResources])resource.dispose();
    publishedReplay=null;publishedMeshes.clear();layers.clear(); waterMeshes.clear(); activeBorders = []; activeBase = []; activeTerritoryInput = null; physicalLayers = activePhysical = null; graticule = null;
    texture.dispose(); hydroTexture.dispose(); hydroCopier.dispose();
    renderer.dispose();
  }
  return Object.freeze({resize,prepareDraw,submitPreparedDraw,drawResident,hasActivePair,hasWarmActivePair,prepareInitialGlobe,drawInitialGlobe,releaseInitialGlobe,beginGpuFrame,prepareGpuFrame,prepareStaticGpuResources,
    activateTerritorialChunks,activatePhysicalContext,commitGpuActivations,cancelGpuActivations,commitGpuPublication,refreshPublishedReplay,gpuFrameStats:()=>gpuFrameBudget.stats(),setPalette, setCountryPaint, restoreCountryPaint, installGraticule, hasGraticule:()=>Boolean(graticule||graticulePacket), installBaseBorders, hasBaseBorders:() => baseBordersInstalled, installOutlines, hasOutlines:slot => outlineCache.has(slot), setOutlinePaint, setHydroPaint, setLayerVisibility, attachRiverDetail, prepareLabels, trimResidency, cacheStats, labels, dispose,
    drawCalls:() => renderer.info.render.calls, hydroUploadStats:() => ({...hydroUploadStats}), spatialStats:() => ({...spatialStats})});
}
