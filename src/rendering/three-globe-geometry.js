import { neutralGlobeLandColor } from './three-globe-initial-preview.js';
import { createGlobeMesh, globeMeshMaterials, gpuResourceFootprint, createGlobeGpuResidency, disposeGlobeGpuResources } from './globe-gpu-resources.js';
import { createThreeGlobeStrokes, createGlobeStrokeBatch, createGlobeStrokePointTexture, createGlobeStrokeRangeViews, updateGlobeStrokeRangeViews, GLOBE_STROKE_VIEW_BYTES } from './three-globe-strokes.js';
import { createGlobeOutlineCache } from './globe-outline-cache.js';
import { INTERACTION_ROLE_PRIORITY } from '../ui/layer-presentation.js';
import { useDirectGlobeStrokeAttributes, createDirectGlobeStrokePacket, groupGlobeGpuMeshes, combineGlobeDrawMeshes, globeGpuContentKey, uniqueGlobeGpuKey } from './globe-gpu-batches.js';
import { renderPacketBuffers, renderBufferBytes, touchRenderCache } from './render-cache-budget.js';
import { globeSpatialUnion, createGlobeDrawSelection, globeDrawRangeCount, GLOBE_DRAW_GAP_POLICY } from './globe-spatial-partition.js';
import { advanceGlobeStage } from './globe-gpu-stage.js';
import {GLOBE_LOD_RETENTION,nearGlobeLodBoundary} from './globe-lod.js';

const surfaceVertex = `
  attribute vec3 positionLow;
  #ifdef COUNTRY_PALETTE
    attribute float objectSlot;
    uniform sampler2D objectColors;
    uniform vec2 objectSize;
    uniform bool loadingCountry;
    uniform vec3 loadingLandColor;
  #endif
  #ifdef HYDRO_PALETTE
    attribute float objectSlot;
    uniform sampler2D hydroRoles;
    uniform vec2 hydroSize;
    uniform float hydroFills[5];
    uniform vec3 hydroTint;
    uniform bool hasHydroHighlight;
    float hydroFill(float slot){
      if (!hasHydroHighlight) return 0.0;
      vec2 pixel = vec2(mod(slot, hydroSize.x), floor(slot / hydroSize.x));
      float code = texture2D(hydroRoles, (pixel + 0.5) / hydroSize).r;
      return hydroFills[int(code * 255.0 + 0.5)];
    }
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
      if(loadingCountry)paint.rgb=loadingLandColor;
    #elif defined(HYDRO_PALETTE)
      paint = vec4(mix(surfaceColor, hydroTint, hydroFill(objectSlot)), 1.0);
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


// Follow the fill's own LOD and lifetime. The source boundary is identified
// before partitioning, so neither diagonals nor chunk seams become strokes.
function shorelinePacket(parts){
  const count=parts.reduce((sum,{packet})=>sum+(packet.shoreCount??0),0);
  if(!count)return null;
  const start=new Float32Array(count*3),startLow=new Float32Array(count*3);
  const end=new Float32Array(count*3),endLow=new Float32Array(count*3);
  let at=0;
  for(const {packet:{shores,positions,residuals,indices}} of parts){
    if(!shores)continue;
    for(let t=0;t<shores.length;t++){
      if(!shores[t])continue;
      for(let i=0;i<3;i++)if(shores[t]&(1<<i)){
        const a=indices[3*t+i]*3,b=indices[3*t+(i+1)%3]*3;
        for(let axis=0;axis<3;axis++,at++){
          start[at]=positions[a+axis];startLow[at]=residuals[a+axis];
          end[at]=positions[b+axis];endLow[at]=residuals[b+axis];
        }
      }
    }
  }
  return {count,start,startLow,end,endLow};
}

function meshCreationBytes(group){
  const shores=group.rows.reduce((n,row)=>n+(row.mesh.packet.shoreCount??0),0);
  return group.vertices*26+group.triangles*12+4096+(shores?shores*48+4096:0);
}

/** Own immutable meshes, staged replacements and their residency. */
export function createThreeGlobeGeometry(THREE,{scene,renderer,context,palette,countryCount,maxPointTextureSize,cacheBudget,cameraUniforms,viewport,margin,paint,residency,gpuFrameBudget,gpuPreparation=null,onOptionalError,onOutlineReady=()=>{},onOutlineEvicted=()=>{},now=()=>performance.now()}){
  const {countryUniforms,borderUniforms,hydroUniforms}=paint;
  const residentMeshes=new Map();
  const meshLedger = createGlobeGpuResidency(residency);
  const meshCacheStats = {hits:0, misses:0, evictions:0,prefetchCreates:0,prefetchReady:0,prefetchPromotions:0,prefetchReadyHits:0,prefetchDeclined:0,prefetchEvictions:0};
  const speculativeEntries=new Map();
  let speculativeBytes=0;
  const speculativeLimit=Math.min(12*1024*1024,Math.floor((cacheBudget.totalRenderBytes??320*1024*1024)*.04));
  const speculativeCountLimit=24;
  const spatialResources = new Set(), activeSpatialResources = new Set(), dirtyOutlineOwners = new Map();
  const countryStrokes = new Set(),lakeStrokes=new Set();
  let activePhysical = null, physicalLayers = null;
  const visibleLayers = {lakes:true};
  let activeView = null, activeTerritoryInput = null, activeBorders = [], activeBase = [], showBorders = true, loadingMode=false;
  // The logical visibility/ownership of a packet is independent of which
  // spatial ranges its current camera actually submits.
  function spatialResource(objects, material, update, pointResources = [], retained = null, {disposeExtra=()=>{},strokeParts=null,selectionBytes=0}={}) {
    let enabled=false,disposed=false,warmRevision=-1,warmCursor=0;
    const materials = globeMeshMaterials(objects);
    if (material)materials.add(material);
    const immutableBuffers = renderPacketBuffers(retained);
    const allObjects=()=>strokeParts?strokeParts.flatMap(part=>part.rangeViews.views):objects;
    function readFootprint() {
      const footprint=gpuResourceFootprint(objects.map(mesh=>mesh.geometry),pointResources.map(row=>row.texture),[],immutableBuffers);
      footprint.gpuBytes=footprint.extraBytes;
      footprint.extraBytes+=selectionBytes;
      if(strokeParts)footprint.extraBytes+=strokeParts.reduce((n,part)=>n+part.rangeViews.views.length,0)*GLOBE_STROKE_VIEW_BYTES;
      return footprint;
    }
    const resource = {
      material,update,lastUsed:performance.now(),lastSubmitted:false,
      warmGpu(required=true){
        if(!gpuPreparation)return true;
        const revision=gpuPreparation.revision();
        if(warmRevision!==revision){warmRevision=revision;warmCursor=0;}
        while(warmCursor<objects.length){
          const mesh=objects[warmCursor],texture=mesh.material?.uniforms?.pointCoordinates?.value;
          if(!gpuPreparation.prepare(mesh,texture?[texture]:[],required))return false;
          warmCursor++;
        }
        return true;
      },
      setOrder(order,span=0){
        if(strokeParts){
          const step=span/Math.max(1,strokeParts.length);
          strokeParts.forEach((part,i)=>part.rangeViews.setOrder(order+i*step,step));
        }else objects.forEach((mesh,i)=>{mesh.renderOrder=lakeStrokes.has(resource)&&i===1?3:order+span*i/Math.max(1,objects.length);});
      },
      setStrokeStyle(style) {for (const material of materials) {const u = material.uniforms; if (u.radius)u.radius.value = style.width/2;if(u.strokeColor)u.strokeColor.value.set(style.color);if(u.strokeOpacity)u.strokeOpacity.value=style.opacity??style.alpha??1;}},
      get visible() {return enabled;},
      set visible(value) {
        if (disposed||enabled===Boolean(value))return;
        enabled = Boolean(value);
        if(enabled){resource.lastUsed=performance.now();activeSpatialResources.add(resource);}
        else {
          activeSpatialResources.delete(resource);
          if(strokeParts)for(const part of strokeParts){
            for(const mesh of part.visible){mesh.visible=false;if(mesh.parent===scene)scene.remove(mesh);}
            part.visible.length=0;part.applied=false;
          }else for(const mesh of objects){mesh.visible=false;if(mesh.parent===scene)scene.remove(mesh);}
        }
      },
      dispose() {
        if (disposed)return;
        disposed = true; activeSpatialResources.delete(resource); spatialResources.delete(resource); meshLedger.remove(resource);
        const retired=allObjects();
        disposeGlobeGpuResources(scene,retired,{
          geometries:retired.map(mesh=>mesh.geometry),materials,
          textures:pointResources.map(row => row.texture), afterGeometry:disposeExtra,
        });
      },
    };
    for(const mesh of objects)mesh.visible=false;
    // A cached GPU mesh need not remain in the Three scene graph. Keep
    // its buffers resident, but never traverse standby objects each frame.
    spatialResources.add(resource);meshLedger.track(resource,readFootprint);
    return resource;
  }
  function strokePadding(options) {
    let radius = options.style.width/2;
    if (options.outlineUniforms)for (const role of options.outlineUniforms.outlineStyles.value)if (role.y>0)radius = Math.max(radius, role.x);
    // Include the end cap and normal expansion in both screen axes.
    return 2*(radius+margin.value)+1;
  }
  // Immutable coordinate/instance buffers with conservative range-level
  // CPU culling. The shader still handles exact clipping and owner masks.
  function spatialStrokes(packet,options) {
    const pointResources=[],textures=new Map(),drawParts=[],createBatchMesh=createGlobeStrokeBatch(THREE,options);
    for(const {packet:source,index} of packet.spatialParts){
      if(!source.count)continue;
      const direct=useDirectGlobeStrokeAttributes(source);
      let points=null,drawPacket=source;
      if(direct){
        drawPacket=createDirectGlobeStrokePacket(source);
      }else{
        points=textures.get(source.points);
        if(!points){points=createGlobeStrokePointTexture(THREE,source,maxPointTextureSize);textures.set(source.points,points);pointResources.push(points);}
      }
      const mesh=createBatchMesh(drawPacket,points?.uniforms,options.baseBorder&&source.ownerGroups.length?borderUniforms:undefined);
      const rangeViews=createGlobeStrokeRangeViews(THREE,mesh,index);
      const selection=createGlobeDrawSelection([{index}],{maxGap:GLOBE_DRAW_GAP_POLICY.stroke,
        visibility:options.baseBorder&&source.ownerGroups.length?paint.borderVisibility:null});
      drawParts.push({rangeViews,direct,selection,visible:[],next:[],applied:false});
    }
    const resource=spatialResource(drawParts.map(row=>row.rangeViews.views[0]),null,(getCuller,currentZoom,stats)=>{
      stats.segments+=packet.count;stats.strokeBatches+=drawParts.length;
      const cull=getCuller(strokePadding(options));
      resource.lastSubmitted=false;
      for(const part of drawParts){
        const {rangeViews,selection,direct,visible:previous,next}=part;
        stats.ranges+=rangeViews.count;
        const {ranges,submitted,extra,savedDraws,reused,changed,reusedRegions,recomputedRegions}=selection.select(cull,true);
        if(reused)stats.reusedDrawSelections++;else stats.drawSelections++;
        stats.reusedCullRegions=(stats.reusedCullRegions??0)+reusedRegions;
        stats.recomputedCullRegions=(stats.recomputedCullRegions??0)+recomputedRegions;
        if(changed||!part.applied){
          if(updateGlobeStrokeRangeViews(scene,rangeViews,ranges,previous,next))meshLedger.mark(resource);
          part.applied=true;
        }
        resource.lastSubmitted||=submitted>0;
        stats.visibleRanges+=ranges.length/2;stats.strokeDrawCalls+=ranges.length/2;
        stats.submittedSegments+=submitted;stats.mergedGapSegments+=extra;stats.savedDrawCalls+=savedDraws;
        if(direct)stats.directStrokeSegments+=submitted;
      }
      return true;
    },pointResources,packet,{strokeParts:drawParts,selectionBytes:drawParts.reduce((n,part)=>n+part.selection.cacheBytes,0),disposeExtra:()=>countryStrokes.delete(resource)});
    if(options.style===countryStrokeStyle)countryStrokes.add(resource);
    return resource;
  }
  function setLayerVisibility(name, visible) {
    if(name==='graticule'){graticuleVisible=visible;if(graticule)graticule.visible=visible;}
    if (Object.hasOwn(visibleLayers, name)) {
      visibleLayers[name] = visible;
      for (const mesh of physicalLayers?.[name]??[])mesh.visible = visible;
    }
    if (name==='borders') {
      showBorders = visible;
      for (const mesh of activeBorders)mesh.visible = visible&&!loadingMode;
    }
  }
  function setLoadingMode(value){
    if(loadingMode===value)return;
    loadingMode=value;
    for(const mesh of activeBorders)mesh.visible=showBorders&&!loadingMode;
  }
  function register(packet,color,order,minZoom=-2,style='') {
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(packet.positions,3));
    geometry.setAttribute('positionLow',new THREE.BufferAttribute(packet.residuals,3));
    if(packet.slots.length)geometry.setAttribute('objectSlot',new THREE.BufferAttribute(packet.slots,1));
    geometry.setIndex(new THREE.BufferAttribute(packet.indices,1));
    const material=new THREE.ShaderMaterial({
      vertexShader:surfaceVertex,fragmentShader:surfaceFragment,depthTest:false,depthWrite:false,side:THREE.DoubleSide,
      defines:style==='country'?{COUNTRY_PALETTE:1}:style==='lake'?{HYDRO_PALETTE:1}:{},
      uniforms:{...cameraUniforms,surfaceColor:{value:new THREE.Color(color)},...countryUniforms,minZoom:{value:minZoom},...hydroUniforms},
    });
    const parts=packet.drawParts??[{packet,index:packet.spatial,offset:0}];
    const shore=shorelinePacket(parts);
    const styleLake=palette.strokes['hydro-boundary'];
    const line=shore?createThreeGlobeStrokes(THREE,{packet:shore,style:{...styleLake,opacity:styleLake.alpha},
      cameraUniforms,viewport,margin,multisampling,order:3}):null;
    const bounds=packet.spatialBounds??globeSpatialUnion(parts.map(row=>row.index.rootBounds));
    const count=packet.indices.length/3,mesh=createGlobeMesh(THREE,geometry,[material],order);
    const blockCount=parts.reduce((sum,{index})=>sum+globeDrawRangeCount(index),0);
    const selection=createGlobeDrawSelection(parts,{bounds,maxGap:GLOBE_DRAW_GAP_POLICY.mesh,visibility:style==='country'?paint.countryVisibility:null});
    const resource=spatialResource(line?[mesh,line]:[mesh],material,(getCuller,currentZoom,stats)=>{
      stats.triangles+=count;stats.ranges+=blockCount;
      const {ranges,submitted,extra,savedDraws,reused,changed,reusedRegions,recomputedRegions}=selection.select(getCuller(0),count>0&&currentZoom>=minZoom);
      if(reused)stats.reusedDrawSelections++;else stats.drawSelections++;
      stats.reusedCullRegions=(stats.reusedCullRegions??0)+reusedRegions;
      stats.recomputedCullRegions=(stats.recomputedCullRegions??0)+recomputedRegions;
      stats.mergedGapTriangles+=extra;stats.savedDrawCalls+=savedDraws;
      mesh.visible=submitted>0;resource.lastSubmitted=mesh.visible;
      if(line){
        line.visible=mesh.visible&&!loadingMode&&line.material.uniforms.strokeOpacity.value>0;
        if(line.visible){
          if(line.parent!==scene)scene.add(line);
          stats.segments+=shore.count;stats.strokeBatches++;stats.strokeDrawCalls++;
        }else if(line.parent===scene)scene.remove(line);
      }
      if(mesh.visible){
        if(mesh.parent!==scene)scene.add(mesh);
        // Existing groups need no writes while the selection is valid.
        const n=ranges.length/2;
        if(changed){
          const groups=geometry.groups;groups.length=Math.min(groups.length,n);
          for(let i=0;i<n;i++){
            const start=ranges[i*2]*3,length=(ranges[i*2+1]-ranges[i*2])*3;
            if(i<groups.length){const group=groups[i];if(group.start!==start)group.start=start;if(group.count!==length)group.count=length;}
            else geometry.addGroup(start,length,0);
          }
        }
        stats.submittedTriangles+=submitted;stats.visibleRanges+=n;stats.meshDrawCalls+=n;
      }else if(mesh.parent===scene)scene.remove(mesh);
      return true;
    },[],packet,{selectionBytes:selection.cacheBytes,disposeExtra:()=>lakeStrokes.delete(resource)});
    if(line)lakeStrokes.add(resource);
    return resource;
  }
  const gpuGroupsByRows=new WeakMap();
  function gpuGroups(rows,compatibility){
    let groups=gpuGroupsByRows.get(rows);if(!groups){groups=groupGlobeGpuMeshes(rows,compatibility);gpuGroupsByRows.set(rows,groups);}
    return groups;
  }
  function registerGpuGroups(rows,role,compatibility,create,stage) {
    return advanceGlobeStage(stage.progress,role,gpuGroups(rows,compatibility),group=>{
      const estimate=meshCreationBytes(group);
      const resource=useMesh(role,group.gpuKey,()=>{
        const packet=group.rows.length===1?group.rows[0].mesh.packet:combineGlobeDrawMeshes(group.rows);
        return create(packet,group.rows[0]);
      },estimate,stage);
      return resource&&resource.warmGpu()?{resource,rows:group.rows}:null;
    });
  }
  const gpuStrokesByRows=new WeakMap();
  function gpuStrokeItems(rows){
    let items=gpuStrokesByRows.get(rows);
    if(!items){
      const seen=new Map();
      items=rows.map(row=>({row,key:uniqueGlobeGpuKey(globeGpuContentKey([row]),seen)}));
      gpuStrokesByRows.set(rows,items);
    }
    return items;
  }
  function registerGpuStrokes(rows,role,create,stage){
    return advanceGlobeStage(stage.progress,role,gpuStrokeItems(rows),({row,key})=>{
      const packet=row.packet;
      const resource=useMesh(role,key,()=>create(row,packet),strokeCreationBytes(packet),stage);
      return resource&&resource.warmGpu()?resource:null;
    });
  }
  const multisampling = Boolean(context.getContextAttributes().antialias);
  function strokeCreationBytes(packet) {
    return packet.points.byteLength+(packet.dashDistances?.byteLength??0)+packet.count*16+Math.min(packet.count,2048)*48+4096+
      packet.spatialParts.length*GLOBE_STROKE_VIEW_BYTES;
  }
  const countryStrokeStyle = {...palette.strokes.country};
  const strokeOptions = {style:countryStrokeStyle, cameraUniforms, viewport, margin, multisampling};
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
      if (!gpuFrameBudget.admitCreate(estimate,1,{required:true}))return false;
      graticule=spatialStrokes(graticulePacket,{...strokeOptions,order:5.5,
        multisampling:false,style:{color:'#aaaaaa',width:.55,opacity:.34}});
      graticulePacket=null;meshLedger.flush();residency.remove(graticuleStagingKey);
    }
    if (!graticule||!graticule.warmGpu(false))return false;
    graticule.visible=graticuleVisible;
    return true;
  }
  function updateGraticule(getCuller,currentZoom,stats) {
    stats.graticuleDrawCalls=0;
    if(!graticuleVisible)return;
    try {
      if(!prepareGraticule())return;
      const before=stats.strokeDrawCalls;
      graticule.update(getCuller,currentZoom,stats);
      stats.graticuleDrawCalls=stats.strokeDrawCalls-before;
    }catch(cause){
      if(graticule)graticule.visible=false;
      graticuleVisible=false;onOptionalError('graticule',cause);
    }
  }
  const newStage=()=>({input:null,resources:new Set(),byKey:new Map(),progress:new Map()});
  const stages={territory:newStage(),physical:newStage()};
  const worldStages=new Map();
  let publishedMeshes=new Set(),activeTerritoryMeshes=new Set(),activePhysicalMeshes=new Set();
  const isActiveMesh=resource=>activeTerritoryMeshes.has(resource)||activePhysicalMeshes.has(resource);
  const lodPolicy=GLOBE_LOD_RETENTION;
  const lodByteLimit=Math.min(lodPolicy.maxBytes,Math.floor((cacheBudget.totalRenderBytes??320*1024*1024)*lodPolicy.maxFraction),
    Math.floor((cacheBudget.residentMeshBytes??128*1024*1024)/4));
  const lodStandby=new Map();
  let lodStandbyBytes=0,lodStandbyTier=null,lodStandbyContext=null,lodStandbyUntil=0,publishedLodState=null;
  const lodStats={transitions:0,retained:0,hits:0,hitBytes:0,evictions:0,expired:0,cleared:0,pressureSkips:0,budgetSkips:0};
  function staged(resource){
    if(stages.territory.resources.has(resource)||stages.physical.resources.has(resource))return true;
    for(const batch of worldStages.values())if(batch.territory.resources.has(resource)||batch.physical.resources.has(resource))return true;
    return false;
  }
  function dropLodStandby(resource,reason){
    const bytes=lodStandby.get(resource);
    if(bytes===undefined)return false;
    lodStandby.delete(resource);lodStandbyBytes-=bytes;
    if(reason!=='evict')meshLedger.configure(resource,{retentionPriority:undefined,retentionUntil:undefined});
    if(reason==='reuse'&&now()<lodStandbyUntil){lodStats.hits++;lodStats.hitBytes+=bytes;}
    else if(reason==='evict')lodStats.evictions++;
    else if(reason==='expired')lodStats.expired++;
    else lodStats.cleared++;
    if(!lodStandby.size){lodStandbyTier=null;lodStandbyContext=null;lodStandbyUntil=0;}
    return true;
  }
  function clearLodStandby(reason='clear'){
    for(const resource of lodStandby.keys())dropLodStandby(resource,reason);
  }
  function clearLodRetention(){
    clearLodStandby();publishedLodState=null;meshLedger.flush();
  }
  function checkLodStandby(state){
    if(!lodStandby.size)return;
    if(now()>=lodStandbyUntil){clearLodStandby('expired');return;}
    if(residency.isUnderPressure()||!state?.enabled||state.context!==lodStandbyContext||
        !nearGlobeLodBoundary({...state,adjacentLod:lodStandbyTier}))clearLodStandby();
  }
  function observeLodPublication(state){
    checkLodStandby(state);publishedLodState=state??null;meshLedger.flush();
  }
  function retainPreviousLod(previous,prior,next){
    if(!prior?.enabled||!next?.enabled||prior.context!==next.context||
      !nearGlobeLodBoundary({...next,adjacentLod:prior.lod})||
      !nearGlobeLodBoundary({...prior,adjacentLod:next.lod}))return;
    lodStats.transitions++;
    const pressure=residency.pressure();
    // Entries are already counted by the ordinary ledger. Only prefer
    // existing standby resources when active/working usage leaves room.
    if(residency.isUnderPressure()||pressure.protectedBytes+pressure.workingBytes>=pressure.byteBudget*.8){
      lodStats.pressureSkips++;return;
    }
    lodStandbyTier=prior.lod;lodStandbyContext=next.context;lodStandbyUntil=now()+lodPolicy.ttlMs;
    // Prefer actually submitted groups, with a round-robin across geometry
    // families so a large land layer cannot monopolize the preference.
    const visible=new Map(),margin=new Map();
    for(const resource of previous){
      if(isActiveMesh(resource)||publishedMeshes.has(resource)||staged(resource))continue;
      const groups=resource.lastSubmitted?visible:margin,key=resource.cacheRole??'other';
      let queue=groups.get(key);if(!queue){queue=[];groups.set(key,queue);}queue.push(resource);
    }
    for(const groups of [visible,margin]){
      const queues=[...groups.values()];let depth=0;
      while(lodStandby.size<lodPolicy.maxEntries&&queues.some(queue=>depth<queue.length)){
        for(const queue of queues){
          const resource=queue[depth];if(!resource||lodStandby.size>=lodPolicy.maxEntries)continue;
          const bytes=meshLedger.bytes(resource);
          if(!Number.isFinite(bytes)||bytes<=0||lodStandbyBytes+bytes>lodByteLimit){lodStats.budgetSkips++;continue;}
          lodStandby.set(resource,bytes);lodStandbyBytes+=bytes;lodStats.retained++;
          meshLedger.configure(resource,{retentionPriority:3,retentionUntil:lodStandbyUntil});
        }
        depth++;
      }
    }
    if(!lodStandby.size){lodStandbyTier=null;lodStandbyContext=null;lodStandbyUntil=0;}
  }
  function lodRetentionStats(){
    const live=now()<lodStandbyUntil;
    return {...lodStats,entries:live?lodStandby.size:0,bytes:live?lodStandbyBytes:0,
      lod:live?lodStandbyTier:null,remainingMs:live?Math.max(0,lodStandbyUntil-now()):0,
      byteLimit:lodByteLimit,countLimit:lodPolicy.maxEntries,ttlMs:lodPolicy.ttlMs,zoomMargin:lodPolicy.zoomMargin};
  }
  function retireMesh(resource) {
    if (!isActiveMesh(resource)&&!publishedMeshes.has(resource)&&
        !staged(resource))meshLedger.protect(resource,false);
  }
  function resetStage(stage,input=null) {
    if (stage.input===input)return;
    stage.activation=null;
    const old=stage.resources;stage.resources=new Set();stage.byKey.clear();stage.progress.clear();stage.input=input;
    for (const resource of old)retireMesh(resource);
  }
  function releaseSpeculative(key,entry){
    if(!speculativeEntries.has(key))return false;
    speculativeEntries.delete(key);speculativeBytes-=entry.speculativeBytes;entry.speculativeBytes=0;return true;
  }
  function promoteMesh(key,entry){
    dropLodStandby(entry.mesh,'reuse');
    if(!releaseSpeculative(key,entry))return;
    meshCacheStats.prefetchPromotions++;
    if(entry.prefetchReady)meshCacheStats.prefetchReadyHits++;
    meshLedger.configure(entry.mesh,{evictionPriority:2});
  }
  function admitSpeculativeMesh(bytes,planKey){
    if(!Number.isFinite(bytes)||bytes<=0||bytes>speculativeLimit)return false;
    meshLedger.flush();residency.syncOwners?.();
    const hasHeadroom=()=>{
      const p=residency.pressure();
      return !residency.isUnderPressure()&&p.totalBytes+bytes<=p.byteBudget*.85&&
        p.protectedBytes+p.workingBytes+bytes<=p.byteBudget*.8;
    };
    if(!hasHeadroom())return false;
    while(speculativeEntries.size>=speculativeCountLimit||speculativeBytes+bytes>speculativeLimit){
      // Only old never-used predictions are candidates. Never evict
      // a previously visited or active resource to fund lookahead.
      const victim=[...speculativeEntries].find(([,entry])=>entry.planKey!==planKey&&
        !isActiveMesh(entry.mesh)&&!publishedMeshes.has(entry.mesh)&&!staged(entry.mesh));
      if(!victim)return false;
      evictMesh(victim[0],victim[1]);
    }
    return hasHeadroom();
  }
  function useMesh(role,identity,prepare,estimatedBytes,stage) {
    const key=role+':'+identity;
    if(stage.byKey.has(key))return stage.byKey.get(key);
    const existing=residentMeshes.get(key);
    if (existing) {
      if(!stage.speculative){meshCacheStats.hits++;promoteMesh(key,existing);}
      stage.resources.add(existing.mesh);stage.byKey.set(key,existing.mesh);meshLedger.protect(existing.mesh,true);
      return existing.mesh;
    }
    const speculative=stage.speculative===true,bytes=Math.ceil(estimatedBytes*2);
    if(speculative&&(!gpuFrameBudget.admitCreate(estimatedBytes,1,{required:false})||!admitSpeculativeMesh(bytes,stage.planKey))){
      meshCacheStats.prefetchDeclined++;return null;
    }
    if(!speculative&&!gpuFrameBudget.admitCreate(estimatedBytes,1,{required:true}))return null;
    // Publish prior protections before reclaiming. Account for CPU-side
    // assembly plus GPU buffers while old and new scenes coexist.
    meshLedger.flush();
    let release=residency.reserve(bytes,{kind:speculative?'gpu-lookahead-create':'gpu-mesh-create',optional:true,trimFirst:!speculative});
    if(!release){
      if(speculative){meshCacheStats.prefetchDeclined++;return null;}
      const pressure=residency.pressure();
      if(pressure.protectedBytes+pressure.workingBytes+bytes>pressure.byteBudget+cacheBudget.pendingBytes)
        throw Object.assign(new RangeError('Globe GPU staging exceeds memory headroom'),{code:'PL-THREE-MEMORY-PRESSURE',memoryPressure:true,requestedBytes:bytes});
      release=residency.reserve(bytes,{kind:'gpu-mesh-create',trimFirst:false});
    }
    let mesh;
    try{
      mesh=prepare();const entry={mesh};mesh.cacheRole=role;mesh.visible=false;residentMeshes.set(key,entry);stage.resources.add(mesh);stage.byKey.set(key,mesh);
      meshLedger.configure(mesh,{group:'mesh',evictionPriority:speculative?0:2,evict:()=>evictMesh(key,entry)});
      if(speculative){
        const actual=meshLedger.bytes(mesh);
        const pressure=residency.pressure();
        if(speculativeBytes+actual>speculativeLimit||pressure.totalBytes-bytes+actual>pressure.byteBudget*.85){
          stage.resources.delete(mesh);stage.byKey.delete(key);evictMesh(key,entry);meshCacheStats.prefetchDeclined++;return null;
        }
        entry.speculativeBytes=actual;entry.planKey=stage.planKey;
        speculativeEntries.set(key,entry);speculativeBytes+=actual;meshCacheStats.prefetchCreates++;
      }else meshCacheStats.misses++;
      meshLedger.flush();
    }finally{release();}
    return mesh;
  }
  function cancelGpuActivations() {
    resetStage(stages.territory);resetStage(stages.physical);meshLedger.flush();
  }
  function commitGpuPublication(lodState=null) {
    const previous=publishedMeshes,prior=publishedLodState;
    const transition=prior?.lod!==lodState?.lod||prior?.context!==lodState?.context;
    if(transition)clearLodStandby();
    else checkLodStandby(lodState);
    publishedMeshes=new Set([...activeBase,...activeBorders,...Object.values(physicalLayers??{}).flat()]);
    for (const resource of previous)retireMesh(resource);
    resetStage(stages.territory);resetStage(stages.physical);
    // Release the old publication before checking headroom. The prior
    // buffers remain reclaimable; no duplicate pair or second lease.
    meshLedger.flush();
    if(transition)retainPreviousLod(previous,prior,lodState);
    publishedLodState=lodState;
    meshLedger.flush();
  }
  function activatePhysicalContext(parts,stage) {
    if(stage.activation?.parts===parts)return true;
    if (activePhysical===parts&&stage===stages.physical) {
      return true;
    }
    const land=registerGpuGroups(parts.lands??[],'land',()=> 'neutral-land',packet=>register(packet,neutralGlobeLandColor,0),stage);
    if (!land.complete)return false;
    const water=registerGpuGroups(parts.waters,'water',row=>row.id,packet=>register(packet,palette.ocean,2),stage);
    if (!water.complete)return false;
    const lakes=registerGpuGroups(parts.lakes,'lake',row=>String(row.minZoom),(packet,row)=>register(packet,palette.ocean,2,row.minZoom,'lake'),stage);
    if (!lakes.complete)return false;
    const nextLayers={
      lands:land.rows.map(({resource})=>resource),
      waters:water.rows.map(({resource})=>resource),
      lakes:lakes.rows.map(({resource})=>resource),
    };
    const nextWaterMeshes=new Map();
    water.rows.forEach(({rows,resource})=>{const id=rows[0].id;let group=nextWaterMeshes.get(id);if(!group){group=[];nextWaterMeshes.set(id,group);}group.push(resource);});
    stage.activation={parts,physicalLayers:nextLayers,waterMeshes:nextWaterMeshes};return true;
  }
  const territoryRolesByRows=new WeakMap();
  function territoryRoles(rows){
    let split=territoryRolesByRows.get(rows);
    if(!split){split={countries:rows.filter(row=>row.role==='country'),borders:rows.filter(row=>row.role==='border')};territoryRolesByRows.set(rows,split);}
    return split;
  }
  function activateTerritorialChunks(view,rows,stage) {
    if(stage.activation?.rows===rows&&stage.activation.view===view)return true;
    if (activeTerritoryInput===rows&&view===activeView&&stage===stages.territory) {
      return true;
    }
    const {countries,borders}=territoryRoles(rows);
    const groups=registerGpuGroups(countries,'territory',()=> 'country',packet=>register(packet,palette.defaultLand,1,-2,'country'),stage);
    if (!groups.complete)return false;
    const stagedBorders=registerGpuStrokes(borders,'border',(row,packet)=>spatialStrokes(packet,{...strokeOptions,order:5,baseBorder:row.baseBorder===true}),stage);
    if(!stagedBorders.complete)return false;
    stage.activation={view,rows,activeBase:groups.rows.map(({resource})=>resource),activeBorders:stagedBorders.rows};return true;
  }
  function protectCachedStage(stage,role,items,keyOf){
    for(const item of items){
      const entry=residentMeshes.get(role+':'+keyOf(item));
      if(entry){promoteMesh(role+':'+keyOf(item),entry);stage.resources.add(entry.mesh);meshLedger.protect(entry.mesh,true);}
    }
  }
  // Retarget both halves before allocating either. Protect common resources
  // even if their position in the preparation queue has not been reached.
  // Startup and replacements both warm new resources within the frame budget.
  function prepareGpuPair(view,rows,parts,{batch=stages}={}){
    const {territory,physical}=batch;
    const territoryChanged=territory.input!==rows,physicalChanged=physical.input!==parts;
    if(territoryChanged)resetStage(territory,rows);
    if(physicalChanged)resetStage(physical,parts);
    const groupKey=group=>group.gpuKey,strokeKey=item=>item.key;
    if(territoryChanged&&rows!==activeTerritoryInput){
      const {countries,borders}=territoryRoles(rows);
      protectCachedStage(territory,'territory',gpuGroups(countries,()=> 'country'),groupKey);
      protectCachedStage(territory,'border',gpuStrokeItems(borders),strokeKey);
    }
    if(physicalChanged&&parts!==activePhysical){
      protectCachedStage(physical,'land',gpuGroups(parts.lands??[],()=> 'neutral-land'),groupKey);
      protectCachedStage(physical,'water',gpuGroups(parts.waters,row=>row.id),groupKey);
      protectCachedStage(physical,'lake',gpuGroups(parts.lakes,row=>String(row.minZoom)),groupKey);
    }
    if(territoryChanged||physicalChanged)meshLedger.flush();
    const landReady=activateTerritorialChunks(view,rows,territory);
    const waterReady=activatePhysicalContext(parts,physical);
    return landReady&&waterReady;
  }
  // No activation, draw order, visibility or foreground stage is changed.
  // All packet references are borrowed synchronously from the CPU cache.
  function prepareGpuLookaheadItem(item,peek,planKey,options={}){
    if(!gpuFrameBudget.runSpeculative||restorePending||residency.isUnderPressure())return 'skip';
    if(options.moving&&!gpuFrameBudget.canRunMotionSpeculative?.(options.frameId))return 'idle-only';
    const rows=item.rows.map(peek);
    if(rows.some(row=>!row))return 'missing';
    let identity,estimate,create;
    const role=item.role;
    if(role==='border'){
      if(rows.length!==1)return 'skip';
      const row=rows[0],packet=row.packet;
      identity=globeGpuContentKey(rows);
      estimate=strokeCreationBytes(packet);
      create=()=>spatialStrokes(packet,{...strokeOptions,order:5,baseBorder:row.baseBorder===true});
    }else{
      const compatibility=role==='territory'?()=> 'country':role==='water'?row=>row.id:row=>String(row.minZoom);
      const groups=groupGlobeGpuMeshes(rows,compatibility);
      // Only warm complete foreground-equivalent batches.
      if(groups.length!==1)return 'skip';
      const group=groups[0],row=rows[0];
      identity=group.gpuKey;estimate=meshCreationBytes(group);
      create=()=>{
        const packet=rows.length===1?row.mesh.packet:combineGlobeDrawMeshes(rows);
        if(role==='territory')return register(packet,palette.defaultLand,1,-2,'country');
        if(role==='water')return register(packet,palette.ocean,2);
        return register(packet,palette.ocean,2,row.minZoom,'lake');
      };
    }
    const key=role+':'+identity,existing=residentMeshes.get(key);
    // Foreground cache hits are already valuable; do not change their LRU
    // order or touch active draw state merely to speculate.
    if(existing&&!speculativeEntries.has(key))return 'cached';
    if(existing?.prefetchReady)return 'cached';
    // A large indivisible batch still belongs to the idle path. Never
    // allocate a CPU mesh that cannot fit the small motion slice.
    if(options.moving&&!existing&&estimate>gpuFrameBudget.motionLimits().createBytes)return 'idle-only';
    const stage={...newStage(),speculative:true,planKey};
    try{
      return gpuFrameBudget.runSpeculative(()=>{
        const mesh=useMesh(role,identity,create,estimate,stage);
        if(!mesh)return 'skip';
        meshLedger.flush();
        if(!mesh.warmGpu(false))return 'retry';
        const entry=residentMeshes.get(key);
        if(entry&&!entry.prefetchReady){entry.prefetchReady=true;meshCacheStats.prefetchReady++;}
        return 'ready';
      },options);
    }catch(error){
      const entry=residentMeshes.get(key);
      if(entry&&speculativeEntries.has(key)){
        stage.resources.delete(entry.mesh);stage.byKey.delete(key);evictMesh(key,entry);
      }
      throw error;
    }finally{
      // Release immediately to ordinary standby. The foreground acquires
      // the exact same cache key with its own protection before allocating.
      for(const resource of stage.resources)retireMesh(resource);
      meshLedger.flush();
    }
  }
  function commitGpuActivations(batch=stages) {
    const pendingTerritoryActivation=batch.territory.activation,pendingPhysicalActivation=batch.physical.activation;
    if (pendingTerritoryActivation&&(activeTerritoryInput!==pendingTerritoryActivation.rows||activeView!==pendingTerritoryActivation.view)) {
      const {view,rows,activeBase:nextBase,activeBorders:nextBorders}=pendingTerritoryActivation;
      const previous=[...activeBase,...activeBorders];
      activeBase=nextBase;activeBorders=nextBorders;activeTerritoryInput=rows;
      activeTerritoryMeshes=new Set([...nextBase,...nextBorders]);
      nextBase.forEach((resource,i)=>resource.setOrder(1+.5*i/Math.max(1,nextBase.length)));
      nextBorders.forEach((resource,i)=>resource.setOrder(5+.4*i/Math.max(1,nextBorders.length),.4/Math.max(1,nextBorders.length)));
      for (const resource of previous)if (!isActiveMesh(resource)) {resource.visible=false;retireMesh(resource);}
      if (view!==activeView) {
        activeView=view;paint.setHiddenBorders(view?.hiddenBorders);
      }
      for (const resource of activeBase)resource.visible=true;
      for (const resource of activeBorders)resource.visible=showBorders&&!loadingMode;
    }
    if (pendingPhysicalActivation&&activePhysical!==pendingPhysicalActivation.parts) {
      const {parts,physicalLayers:nextLayers,waterMeshes:nextWaterMeshes}=pendingPhysicalActivation;
      nextLayers.lands.forEach((resource,i)=>resource.setOrder(.1+.3*i/Math.max(1,nextLayers.lands.length)));
      nextLayers.waters.forEach((resource,i)=>resource.setOrder(1.6+.3*i/Math.max(1,nextLayers.waters.length)));
      nextLayers.lakes.forEach((resource,i)=>resource.setOrder(2+.9*i/Math.max(1,nextLayers.lakes.length)));
      const previous=new Set(Object.values(physicalLayers??{}).flat());
      for (const [role,meshes] of Object.entries(nextLayers))for (const resource of meshes) {resource.visible=visibleLayers[role]!==false;previous.delete(resource);}
      physicalLayers=nextLayers;activePhysical=parts;activePhysicalMeshes=new Set(Object.values(nextLayers).flat());paint.setWaterMeshes(nextWaterMeshes);
      for(const resource of nextLayers.lakes)resource.material.uniforms.surfaceColor.value.set(palette.ocean);
      for (const resource of previous) {resource.visible=false;retireMesh(resource);}
    }
    // A cache hit can have been recorded as standby in the shared ledger.
    // Protect every staged/active mesh before labels or outlines reserve
    // memory; otherwise their reclaim can dispose a newly reactivated mesh.
    meshLedger.flush();
  }
  const outlineCache = new Map(),outlineKeys=new WeakMap();
  let paintedOutlines = new Map(), pendingOutlineSlots = new Set();
  function installOutlines(key, data, {slot = null, order = 0, count = 1} = {}) {
    if (outlineCache.has(key))return;
    const outline=createGlobeOutlineCache(THREE,{scene,...data,strokeOptions,maxTextureSize:maxPointTextureSize,
      orderForChunk:(part,parts)=>6+.9*((slot===null?0:slot+1)+(order+(part+1)/(parts+1))/Math.max(1,count))/(countryCount+1),
      residency,gpuFrameBudget,gpuPreparation,onReady:onOutlineReady,onResidencyChange:()=>{dirtyOutlineOwners.set(outline,key);}});
    outlineCache.set(key, outline);outlineKeys.set(outline,key);dirtyOutlineOwners.set(outline,key);
  }
  function setOutlinePaint(requested, styles, color, unadmittedSlots) {
    const targets = new Map();
    pendingOutlineSlots = new Set(unadmittedSlots);
    for (const [key, roles] of requested) {
      const target = touchRenderCache(outlineCache, key);
      if(target)targets.set(target,roles);
      else for(const [slot,code] of roles)if(code>=INTERACTION_ROLE_PRIORITY.hover)pendingOutlineSlots.add(slot);
    }
    for(const target of paintedOutlines.keys())if(!targets.has(target)){
      target.hide();dirtyOutlineOwners.set(target,outlineKeys.get(target));
    }
    paintedOutlines = new Map([...targets].filter(([target, local]) => target.paint(local, styles, color)));
    // The following outline allocations may reclaim standby memory.
    trimResidency();
  }
  function setPalette(next) {
    if (!next)return;
    if (palette.ocean!==next.ocean) {paint.invalidateWaterPaint();
      for (const resource of physicalLayers?.lakes??[])resource.material.uniforms.surfaceColor.value.set(next.ocean);}
    const value=next.strokes.country;
    if(countryStrokeStyle.width!==value.width||countryStrokeStyle.color!==value.color||countryStrokeStyle.alpha!==value.alpha||countryStrokeStyle.opacity!==value.opacity){
      Object.assign(countryStrokeStyle,value);
      for(const resource of countryStrokes)resource.setStrokeStyle(value);
    }
    const shore=next.strokes['hydro-boundary'],prior=palette.strokes['hydro-boundary'];
    if(shore&&(!prior||shore.width!==prior.width||shore.color!==prior.color||shore.alpha!==prior.alpha)){
      for(const resource of lakeStrokes)resource.setStrokeStyle(shore);
    }
    palette = next;
  }


  // Only called after successful visual publication. Never dispose the
  // previously published scene while a replacement is still being drawn.
  function evictMesh(key, entry) {
    if (residentMeshes.get(key)!==entry)return;
    residentMeshes.delete(key);
    dropLodStandby(entry.mesh,'evict');
    if(releaseSpeculative(key,entry))meshCacheStats.prefetchEvictions++;
    else meshCacheStats.evictions++;
    entry.mesh.dispose();
  }
  function evictOutline(slot, entry) {
    if (outlineCache.get(slot)!==entry)return;
    outlineCache.delete(slot); dirtyOutlineOwners.delete(entry); entry.dispose(); dirtyOutlineOwners.delete(entry);onOutlineEvicted(slot);
  }
  function trimResidency(){
    if(lodStandby.size&&(now()>=lodStandbyUntil||residency.isUnderPressure()))
      clearLodStandby(now()>=lodStandbyUntil?'expired':'clear');
    const meshChanged = meshLedger.flush(), outlineChanged = dirtyOutlineOwners.size>0;
    for (const [entry, slot] of dirtyOutlineOwners) {
      if (outlineCache.get(slot)===entry)entry.syncResidency({active:paintedOutlines.has(entry), evict:() => evictOutline(slot, entry)});
    }
    dirtyOutlineOwners.clear();
    return meshChanged||outlineChanged;
  }
  function cacheStats() {
    const outlineChunks = {residentChunks:0, visibleChunks:0, activeChunks:0, evictedChunks:0, createdChunks:0, updatedChunks:0};
    let outlineResidentBytes = 0;
    for (const entry of outlineCache.values()) {
      outlineResidentBytes+=entry.bytes();
      for (const [key, value] of Object.entries(entry.stats()))outlineChunks[key]+=value;
    }
    return {meshes:residentMeshes.size,activeSpatialResources:activeSpatialResources.size,standbySpatialResources:spatialResources.size-activeSpatialResources.size, meshResidentBytes:meshLedger.groupBytes('mesh'), meshLedger:meshLedger.stats(), meshCache:{...meshCacheStats},lodRetention:lodRetentionStats(), gpuLookahead:{entries:speculativeEntries.size,bytes:speculativeBytes,byteLimit:speculativeLimit,countLimit:speculativeCountLimit}, gpuObjects:{geometries:renderer.info.memory.geometries,textures:renderer.info.memory.textures}, outlines:outlineCache.size, outlineResidentBytes, outlineChunks};
  }

  let restorePending=false;
  function warmActive(){
    if(!restorePending)return true;
    for(const resource of activeSpatialResources)if(resource!==graticule&&!resource.warmGpu())return false;
    restorePending=false;return true;
  }
  function update(getCuller,zoom,stats){
    for(const resource of activeSpatialResources)if(resource!==graticule)resource.update(getCuller,zoom,stats);
    const withoutGrid={...stats,graticuleDrawCalls:0};
    updateGraticule(getCuller,zoom,stats);
    // First-use binding metadata is accounted before optional allocations.
    meshLedger.flush();
    if(!graticuleVisible)Object.assign(stats,withoutGrid);
    return withoutGrid;
  }
  function updateOutlines(getCuller,stats,allow,residentOnly){
    const blockedSlots=new Set(pendingOutlineSlots);
    const prepared=[];
    let progressed=false;
    for(const [outline,roles] of paintedOutlines){
      if(!allow){outline.suppress();continue;}
      const before={...stats};
      try{
        if(outline.prepare(getCuller,strokePadding,stats,residentOnly,blockedSlots))progressed=true;
        prepared.push(outline);
      }catch(cause){
        for(const slot of roles.keys())blockedSlots.add(slot);
        outline.suppress();Object.assign(stats,before);onOptionalError('outlines',cause);
      }
    }
    for(const outline of prepared){
      const before={...stats};
      try{outline.draw(blockedSlots,stats);}
      catch(cause){outline.suppress();Object.assign(stats,before);onOptionalError('outlines',cause);}
    }
    if(progressed&&!residentOnly&&gpuFrameBudget.hasDeferred())onOutlineReady();
  }
  function dispose(){
    clearWorldGpu();cancelGpuActivations();clearLodStandby();publishedLodState=null;
    for(const entry of outlineCache.values())entry.dispose();
    outlineCache.clear();paintedOutlines.clear();dirtyOutlineOwners.clear();residentMeshes.clear();speculativeEntries.clear();speculativeBytes=0;
    residency.remove(graticuleStagingKey);
    for(const resource of [...spatialResources])resource.dispose();
    publishedMeshes.clear();activeTerritoryMeshes.clear();activePhysicalMeshes.clear();
  }
  function clearWorldGpu(keep=null){
    for(const [pair,batch] of worldStages){
      if(pair===keep)continue;
      worldStages.delete(pair);
      resetStage(batch.territory);resetStage(batch.physical);
    }
    meshLedger.flush();
  }
  function prepareWorldGpu(pair){
    let batch=worldStages.get(pair);
    if(!batch){
      batch={territory:newStage(),physical:newStage()};worldStages.set(pair,batch);
    }
    return prepareGpuPair(pair.territories.view,pair.base.parts,pair.physical,{batch});
  }
  function worldMemory(pair){
    const batch=worldStages.get(pair);
    if(!batch)return null;
    if(batch.memory)return batch.memory;
    const packets=[...pair.base.parts,...(pair.physical.lands??[]),...pair.physical.waters,...pair.physical.lakes];
    const buffers=renderPacketBuffers(packets.map(row=>row.mesh??row.packet));
    let gpuBufferBytes=0,layoutBytes=0;
    for(const stage of Object.values(batch))for(const mesh of stage.resources){
      const footprint=meshLedger.footprint(mesh);
      for(const buffer of footprint.buffers)buffers.add(buffer);
      gpuBufferBytes+=footprint.gpuBytes;
      layoutBytes+=footprint.extraBytes-footprint.gpuBytes;
    }
    // Sizes of owned arrays, uploaded attributes and textures, excluding driver overhead.
    return batch.memory={cpuBufferBytes:renderBufferBytes(buffers),gpuBufferBytes,layoutBytes};
  }
  return {prepareGpuPair,prepareWorldGpu,worldMemory,activateWorldGpu:pair=>commitGpuActivations(worldStages.get(pair)),clearWorldGpu,prepareGpuLookaheadItem,commitGpuActivations,cancelGpuActivations,commitGpuPublication,observeLodPublication,clearLodRetention,
    hasActivePair:(rows,parts,view=activeView)=>activeTerritoryInput===rows&&activePhysical===parts&&activeView===view,
    hasActivePhysical:parts=>activePhysical===parts,setPalette,setLayerVisibility,setLoadingMode,installGraticule,prepareGraticule,
    hasGraticule:()=>Boolean(graticule||graticulePacket),hasVisibleGraticule:()=>Boolean(graticule?.visible&&graticuleVisible),
    installOutlines,hasOutlines:key=>outlineCache.has(key),setOutlinePaint,update,updateOutlines,
    suppressOutlines:()=>{for(const outline of paintedOutlines.keys())outline.suppress();},
    trimResidency,hasPendingResidency:()=>meshLedger.hasDirty()||dirtyOutlineOwners.size>0,cacheStats,warmActive,restoreGpu:()=>{restorePending=true;clearWorldGpu();clearLodRetention();cancelGpuActivations();for(const entry of speculativeEntries.values())entry.prefetchReady=false;for(const outline of outlineCache.values())outline.restoreGpu();},dispose};
}
