import { renderPacketBuffers, renderFootprintBytes } from './render-cache-budget.js';

// Data textures and screen-space geometry use explicit culling and filter policy.
export function createGlobeDataTexture(THREE, data, width, height, {format, type, filter = THREE.NearestFilter, upload = false} = {}) {
  const texture = new THREE.DataTexture(data, width, height, format, type);
  texture.minFilter = texture.magFilter = filter;
  texture.generateMipmaps = false;
  if (upload)texture.needsUpdate = true;
  return texture;
}

export function createGlobeMesh(THREE, geometry, material, order) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  return mesh;
}

export function globeMeshMaterials(meshes) {
  return new Set(meshes.flatMap(mesh => Array.isArray(mesh.material)?mesh.material:[mesh.material]));
}

// CPU backing stores are counted by identity; GPU storage by distinct
// attributes/textures. Do not walk material uniforms (shared texture owners).
export function gpuResourceFootprint(geometries, textures = [], retained = [], immutableBuffers = null) {
  const buffers = renderPacketBuffers(retained), attributes = new Set();
  for (const buffer of immutableBuffers??[])buffers.add(buffer);
  let extraBytes = 0;
  for (const geometry of geometries) {
    for (const attribute of Object.values(geometry.attributes))attributes.add(attribute.isInterleavedBufferAttribute?attribute.data:attribute);
    if (geometry.index)attributes.add(geometry.index);
  }
  for (const attribute of attributes) {
    buffers.add(attribute.array.buffer);
    extraBytes+=attribute.array.byteLength;
  }
  for (const texture of new Set(textures)) {
    const data = texture.image?.data;
    if (!data)continue;
    buffers.add(data.buffer);
    extraBytes+=data.byteLength;
  }
  return {buffers, extraBytes};
}

// Footprint data and protection are independent. Only dirty resources are
// remeasured, and protection-only changes reuse the previous footprint.
// The shared residency ledger owns actual eviction and backing-buffer
// deduplication; local totals are maintained by deltas for cache diagnostics.
export function createGlobeGpuResidency(residency = null, {now = () => performance.now()} = {}) {
  const rows = new Map(), dirty = new Set(), groups = new Map();
  let total = 0, reads = 0, updates = 0;
  function groupDelta(group, bytes) {
    if (group)groups.set(group, (groups.get(group)??0)+bytes);
  }
  function track(resource, read, options = {}) {
    if (rows.has(resource))throw Error('GPU resource already tracked');
    rows.set(resource, {read, footprint:null, bytes:0, accounted:0, accountedGroup:null, group:null, protected:true, ...options});
    dirty.add(resource);
  }
  function measure(row) {
    if (!row.footprint) {
      row.footprint = row.read(); row.bytes = renderFootprintBytes(row.footprint); reads++;
    }
    return row;
  }
  function mark(resource) {
    const row = rows.get(resource); if (!row)return;
    row.footprint = null; dirty.add(resource);
  }
  function configure(resource, options) {
    const row = rows.get(resource); if (!row)throw Error('GPU resource not tracked');
    Object.assign(row, options); dirty.add(resource);
  }
  function protect(resource, value) {
    const row = rows.get(resource);
    if (!row)return;
    // Refresh recency on both cache hits and release. A resource's standby
    // age starts when it was last used, not when it first became active.
    resource.lastUsed = now();
    if(row.protected===value&&value)return;
    row.protected=value;dirty.add(resource);
  }
  function flush() {
    if (!dirty.size)return false;
    for (const resource of [...dirty]) {
      dirty.delete(resource);
      const row = rows.get(resource); if (!row)continue;
      const {footprint, bytes} = measure(row);
      const previous = row.accounted;
      total+=bytes-previous;
      if (row.accountedGroup===row.group)groupDelta(row.group, bytes-previous);
      else {groupDelta(row.accountedGroup, -previous); groupDelta(row.group, bytes);}
      row.accounted = bytes; row.accountedGroup = row.group;
      residency?.set(resource, {...footprint, lastUsed:resource.lastUsed, protected:row.protected,
        groups:row.group?[row.group]:[],evictionPriority:row.evictionPriority??(row.group==='mesh'?2:1),
        retentionPriority:row.retentionPriority,retentionUntil:row.retentionUntil,evict:row.evict});
      updates++;
      if (previous!==bytes)row.onBytesChanged?.(bytes);
    }
    return true;
  }
  function remove(resource) {
    const row = rows.get(resource); if (!row)return;
    rows.delete(resource); dirty.delete(resource);
    total-=row.accounted; groupDelta(row.accountedGroup, -row.accounted);
    residency?.remove(resource);
  }
  return Object.freeze({track, mark, configure, protect, flush, remove,hasDirty:()=>dirty.size>0,
    footprint:resource => measure(rows.get(resource)).footprint,
    bytes:resource => measure(rows.get(resource)).bytes,
    stats:() => ({bytes:total, reads, updates, entries:rows.size}),
    groupBytes:group => groups.get(group)??0});
}

// Only explicitly owned textures are retired. Shared uniforms and retained
// textures must not be traversed/disposed automatically.
export function disposeGlobeGpuResources(scene, meshes, {
  geometries = meshes.map(mesh => mesh.geometry), materials = globeMeshMaterials(meshes),
  textures = [], afterGeometry,
} = {}) {
  for (const mesh of meshes)scene.remove(mesh);
  for (const geometry of new Set(geometries))geometry.dispose();
  afterGeometry?.();
  for (const material of new Set(materials))material.dispose();
  for (const texture of new Set(textures))texture.dispose();
}

// Both scalar hydro roles and SDF atlas rectangles need a temporary CPU
// source wrapper. Do not retain the backing store after the copy.
export function createGlobeTextureCopier(THREE, renderer) {
  const source = new THREE.DataTexture(null, 1, 1, THREE.RedFormat);
  const region = new THREE.Box2(new THREE.Vector2(), new THREE.Vector2()), position = new THREE.Vector2();
  function copy(texture, rects, onCopied) {
    source.image = texture.image;
    try {
      for (const {x, y, width, height} of rects) {
        region.min.set(x, y);
        region.max.set(x+width, y+height);
        position.set(x, y);
        renderer.copyTextureToTexture(source, texture, region, position);
        onCopied(width*height);
      }
    }finally {source.image = null;}
  }
  return Object.freeze({copy, dispose:() => source.dispose()});
}


// First-use preparation is real WebGL work, not just construction of JS
// BufferGeometry objects. Three's render path initializes the complete
// attribute/index storage even when the submitted draw is a single triangle.
// A dedicated target and shader avoid touching the published canvas, the
// actual selection uniforms or palette-upload acknowledgements.
export function createGlobeGpuPreparation(THREE,{renderer,camera,gpuFrameBudget}){
  let warmAttributes=new WeakSet(),warmTextures=new WeakSet(),compiledMaterials=new WeakSet(),warmMeshes=new WeakSet();
  let stage=null,target=null,uploadMaterial=null,revision=0;
  const counters={bufferBytes:0,textureBytes:0,bufferPreparations:0,texturePreparations:0,programPreparations:0};
  function attributes(geometry){
    const out=new Set();
    for(const value of Object.values(geometry.attributes))out.add(value.isInterleavedBufferAttribute?value.data:value);
    if(geometry.index)out.add(geometry.index);
    return out;
  }
  function prepareTexture(texture,required){
    if(warmTextures.has(texture))return true;
    const bytes=texture.image?.data?.byteLength??0;
    if(!gpuFrameBudget.admitUpload(bytes,1,{required}))return false;
    renderer.initTexture(texture);
    warmTextures.add(texture);counters.textureBytes+=bytes;counters.texturePreparations++;return true;
  }
  function prepare(mesh,textures=[],required=true){
    for(const texture of textures)if(texture&&!prepareTexture(texture,required))return false;
    if(warmMeshes.has(mesh))return true;
    const {geometry}=mesh,materials=Array.isArray(mesh.material)?mesh.material:[mesh.material];
    const pending=[...attributes(geometry)].filter(attribute=>!warmAttributes.has(attribute));
    const programs=materials.filter(material=>!compiledMaterials.has(material));
    if(!pending.length&&!programs.length){warmMeshes.add(mesh);return true;}
    const bytes=pending.reduce((sum,attribute)=>sum+attribute.array.byteLength,0);
    if(!gpuFrameBudget.admitUpload(bytes,1,{required}))return false;
    stage??=new THREE.Scene();
    const previousTarget=renderer.getRenderTarget(),previousAutoClear=renderer.autoClear;
    const proxy=createGlobeMesh(THREE,geometry,mesh.material,0);
    stage.add(proxy);
    try{
      if(programs.length){
        // Prepare the real default-framebuffer shader variants. Compiling
        // alone is not sufficient to populate vertex buffers or VAOs.
        if(previousTarget!==null)renderer.setRenderTarget(null);
        renderer.compile(stage,camera);
        for(const material of programs)compiledMaterials.add(material);
        counters.programPreparations+=programs.length;
      }
      if(pending.length){
        target??=new THREE.WebGLRenderTarget(1,1,{depthBuffer:false,stencilBuffer:false});
        uploadMaterial??=new THREE.ShaderMaterial({
          vertexShader:'void main(){gl_Position=vec4(position*0.000001,1.0);}',
          fragmentShader:'void main(){gl_FragColor=vec4(0.0);}',
          depthTest:false,depthWrite:false,colorWrite:false,side:THREE.DoubleSide,
        });
        const {start,count}=geometry.drawRange,instances=geometry.instanceCount;
        proxy.material=uploadMaterial;
        try{
          geometry.setDrawRange(0,Math.min(3,geometry.index?.count??geometry.attributes.position.count));
          if(instances!==undefined)geometry.instanceCount=1;
          renderer.setRenderTarget(target);renderer.autoClear=false;
          renderer.render(stage,camera);
        }finally{
          geometry.setDrawRange(start,count);
          if(instances!==undefined)geometry.instanceCount=instances;
        }
        for(const attribute of pending)warmAttributes.add(attribute);
        counters.bufferBytes+=bytes;counters.bufferPreparations++;
      }
    }finally{
      stage.remove(proxy);renderer.setRenderTarget(previousTarget);renderer.autoClear=previousAutoClear;
    }
    warmMeshes.add(mesh);return true;
  }
  function restore(){
    warmMeshes=new WeakSet();warmAttributes=new WeakSet();warmTextures=new WeakSet();compiledMaterials=new WeakSet();revision++;
    target?.dispose();target=null;
  }
  return {prepare,restore,revision:()=>revision,stats:()=>({...counters}),dispose(){target?.dispose();uploadMaterial?.dispose();stage=null;target=null;uploadMaterial=null;}};
}
