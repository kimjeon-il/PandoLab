// Three.js allocates immutable attributes lazily when a mesh first renders.
// Preflight the real geometry in a tiny offscreen target, never the map canvas.
export function createGlobeGpuPreupload(THREE,{renderer,camera,budget}){
  let uploadedGeometry=new WeakSet(),uploadedTexture=new WeakSet(),target=null;
  const uploadScene=new THREE.Scene();
  const counters={geometryUploads:0,textureUploads:0,bytes:0};
  function admit(bytes){
    if(bytes>budget.stats().limits.maxSingleUploadBytes)
      throw Object.assign(new RangeError('Immutable GPU resource exceeds single upload allowance'),{code:'PL-THREE-GPU-FRAME-BUDGET'});
    return budget.admitUpload(bytes,1);
  }
  function ready(objects,textures){
    return objects.every(mesh=>uploadedGeometry.has(mesh.geometry))&&textures.every(row=>uploadedTexture.has(row.texture));
  }
  function prepare(objects,textures){
    for(const {texture} of textures){
      if(uploadedTexture.has(texture))continue;
      const bytes=texture.image.data.byteLength;
      if(!admit(bytes))return false;
      renderer.initTexture(texture);uploadedTexture.add(texture);counters.textureUploads++;counters.bytes+=bytes;
    }
    for(const mesh of objects){
      if(uploadedGeometry.has(mesh.geometry))continue;
      const attributes=new Set(Object.values(mesh.geometry.attributes));
      if(mesh.geometry.index)attributes.add(mesh.geometry.index);
      const bytes=[...attributes].reduce((sum,row)=>sum+row.array.byteLength,0);
      if(!admit(bytes))return false;
      target??=new THREE.WebGLRenderTarget(1,1,{depthBuffer:false,stencilBuffer:false});
      const proxy=new THREE.Mesh(mesh.geometry,mesh.material);
      proxy.frustumCulled=false;
      const previous=renderer.getRenderTarget(),face=renderer.getActiveCubeFace?.()??0,level=renderer.getActiveMipmapLevel?.()??0;
      const geometry=mesh.geometry,{start,count}=geometry.drawRange,instances=geometry.instanceCount;
      uploadScene.add(proxy);
      try{
        // All attributes/index are initialized by Three's geometry path;
        // submit only one triangle/instance to avoid repeating full vertex work.
        geometry.setDrawRange(0,Math.min(3,geometry.index?.count??geometry.attributes.position.count));
        if(geometry.isInstancedBufferGeometry)geometry.instanceCount=Math.min(1,instances);
        renderer.setRenderTarget(target);
        renderer.render(uploadScene,camera);
        uploadedGeometry.add(mesh.geometry);counters.geometryUploads++;counters.bytes+=bytes;
      }finally{
        geometry.setDrawRange(start,count);
        if(geometry.isInstancedBufferGeometry)geometry.instanceCount=instances;
        uploadScene.remove(proxy);
        renderer.setRenderTarget(previous,face,level);
      }
    }
    return true;
  }
  function restore(){uploadedGeometry=new WeakSet();uploadedTexture=new WeakSet();target?.dispose();target=null;}
  return {ready,prepare,restore,dispose:restore,stats:()=>({...counters})};
}

// Resume a staged immutable sequence at the first unavailable resource.
// Completed work is never visited again until its input identity changes.
export function advanceGlobeStage(progress,key,items,prepare){
  let work=progress.get(key);
  if(!work||work.items!==items){
    work={items,cursor:0,rows:[]};progress.set(key,work);
  }
  while(work.cursor<items.length){
    const result=prepare(items[work.cursor]);
    if(result==null||result===false)return {rows:work.rows,complete:false};
    work.rows.push(result);work.cursor++;
  }
  return {rows:work.rows,complete:true};
}
