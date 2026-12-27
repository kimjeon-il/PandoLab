// One GPU atlas; authoritative CPU pages are uploaded directly. Three's
// public TextureSource.dataReady=false allocates storage without a full CPU
// texture image or an eager full upload. Array layers share one address space.
const ROOTS=4050;
const texture=(THREE,data,w,h)=>{const t=new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.FloatType);t.flipY=false;t.generateMipmaps=false;t.minFilter=t.magFilter=THREE.NearestFilter;t.colorSpace=THREE.NoColorSpace;return t;};
function check(renderer){const gl=renderer.getContext();if(gl.isContextLost())throw Error('Paged vector context lost');const e=gl.getError();if(e!==gl.NO_ERROR)throw Error('Paged vector GL error '+e);}
function copy(THREE,renderer,dest,data,start,count){const width=dest.image.width;let consumed=0;while(count){const x=start%width,row=Math.floor(start/width),y=row%dest.image.height,z=Math.floor(row/dest.image.height),w=Math.min(count,width-x),h=x||w<width?1:Math.min(dest.image.height-y,Math.floor(count/width)),n=w*h,t=texture(THREE,data.subarray(consumed*4,(consumed+n)*4),w,h);try{renderer.copyTextureToTexture(t,dest,null,dest.isDataArrayTexture?new THREE.Vector3(x,y,z):new THREE.Vector2(x,y));}finally{t.dispose();}start+=n;count-=n;consumed+=n;}return consumed*16;}
export function planPagedRootUploads(old,next){const out=[];for(let i=0;i<next.length/4;){const same=k=>[0,1,2,3].every(j=>Object.is(old[k*4+j],next[k*4+j]));if(same(i)){i++;continue;}const start=i++;while(i<next.length/4&&!same(i))i++;out.push([start,i-start]);}
 // A globe epoch can change hundreds of scattered four-float root texels.
 // Upload the tiny root table in one/two rectangular copies in that case;
 // avoid hundreds of GL calls while leaving structural pages untouched.
 return out.length>16?[[0,next.length/4]]:out;}
export function createPagedVectorGpu(THREE,{renderer,maxTextureSize,packRoots}){
 let state=null,uploads=0,bytes=0;
 function dispose(){state?.texture.dispose();state?.rootTexture?.dispose();state=null;}
 function present(a){
  const p=a.pagedRows;if(!p||typeof renderer?.initTexture!=='function'||typeof renderer?.copyTextureToTexture!=='function')throw Error('Paged vector GPU unavailable');
  if(!state||state.arenaId!==p.arenaId){
   const width=2**Math.floor(Math.log2(Math.min(maxTextureSize,p.capacityRows>2048**2?4096:2048)));
   const rows=Math.ceil(p.capacityRows/width),layers=Math.ceil(rows/maxTextureSize),height=Math.ceil(rows/layers);
   const gl=renderer.getContext();
   if(layers>1&&layers>gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS))throw Error('Paged vector array capacity');
   const t=layers===1?texture(THREE,null,width,height):new THREE.DataArrayTexture(null,width,height,layers);
   if(layers>1){t.type=THREE.FloatType;t.format=THREE.RGBAFormat;t.generateMipmaps=false;t.minFilter=t.magFilter=THREE.NearestFilter;}
   t.source.dataReady=false;t.needsUpdate=true;try{renderer.initTexture(t);check(renderer);}catch(e){t.dispose();throw e;}
   dispose();state={arenaId:p.arenaId,texture:t,used:ROOTS,pages:[],rootTexture:null,rootData:null,width,height,layers,structuralBytes:width*height*layers*16};
  }
  const st=state,packed=packRoots(a,maxTextureSize);
  // Only append addresses which have never been visible through a root.
  // On backward date changes the requested snapshot may be shorter.
  let appended=0;
  for(let i=st.used;i<p.usedRows;){const count=Math.min(p.usedRows-i,p.pageRows-i%p.pageRows),page=p.pages[Math.floor(i/p.pageRows)],off=i%p.pageRows;appended+=copy(THREE,renderer,st.texture,page.subarray(off*4,(off+count)*4),i,count);i+=count;uploads++;}
  check(renderer);bytes+=appended;
  if(!st.rootTexture){const t=texture(THREE,packed.data,packed.width,packed.height);t.needsUpdate=true;try{renderer.initTexture(t);check(renderer);}catch(e){t.dispose();throw e;}st.rootTexture=t;st.rootData=packed.data;bytes+=packed.data.byteLength;uploads++;}
  else{
   const changes=planPagedRootUploads(st.rootData,packed.data);
   try{for(const [start,count]of changes){bytes+=copy(THREE,renderer,st.rootTexture,packed.data.subarray(start*4,(start+count)*4),start,count);uploads++;}check(renderer);}
   catch(error){try{for(const [start,count]of changes)copy(THREE,renderer,st.rootTexture,st.rootData.subarray(start*4,(start+count)*4),start,count);check(renderer);}catch{error.rollbackFailed=true;}throw error;}
   st.rootTexture.image.data.set(packed.data);st.rootData=st.rootTexture.image.data;
  }
  if(p.usedRows>st.used){st.used=p.usedRows;st.pages=p.pages;}
  return {texture:st.texture,rootTexture:st.rootTexture,rootStride:packed.stride,rootMask:packed.mask,rootShift:packed.shift,w:st.width,h:st.height,mask:st.width-1,shift:Math.log2(st.width)};
 }
 return {present,dispose,stats:()=>({layers:state?.layers??0,uploads,bytes,usedRows:state?.used??0,gpuBytes:(state?.structuralBytes??0)+(state?.rootData?.byteLength??0),cpuPages:state?.pages??[],cpuRoot:state?.rootData??null})};
}
