import test from 'node:test';
import assert from 'node:assert/strict';
test('GPU addresses survive a float round trip',async()=>{
 const {encodeVectorAddress,decodeVectorAddress}=await import('../../../src/rendering/analytic-paged-role-authority.js');
 for(const ptr of [4050,2**24-1,2**24+1,2**25+1,2**26-1])assert.equal(decodeVectorAddress(Math.fround(encodeVectorAddress(ptr))),ptr);
});

test('a page straddling array layers uploads each range once and survives GPU recreation',async()=>{
 const THREE=await import('three'),{createPagedVectorGpu}=await import('../../../src/rendering/three-analytic-paged-vector.js');
 const page=Float32Array.from({length:8192*4},(_,i)=>i);
 const a={pagedRows:{arenaId:{},capacityRows:8192,usedRows:8192,pages:[page],pageRows:8192}};
 const gl={NO_ERROR:0,getParameter:()=>2,getError:()=>0,isContextLost:()=>false};
 const memory=new Float32Array(page.length);
 let calls=0;
 const renderer={getContext:()=>gl,initTexture(){},copyTextureToTexture(src,dest,region,{x,y,z}){
  assert(dest.isDataArrayTexture);
  const {width,height}=dest.image;
  assert(y+src.image.height<=height);
  memory.set(src.image.data,4*(x+width*(y+height*z)));calls++;
 }};
 const gpu=createPagedVectorGpu(THREE,{renderer,maxTextureSize:64,packRoots:()=>({data:new Float32Array(4),width:1,height:1})});
 const first=gpu.present(a);assert.equal(first.texture.image.depth,2);
 assert.deepEqual(memory.subarray(4050*4),page.subarray(4050*4));
 gpu.present(a);assert.equal(calls,2);
 gpu.dispose();memory.fill(0);gpu.present(a);
 assert.deepEqual(memory.subarray(4050*4),page.subarray(4050*4));
 gpu.dispose();
});

test('fragmented root-table transitions use bounded copy count rather than hundreds of tiny GL calls',async()=>{
 const {planPagedRootUploads}=await import('../../../src/rendering/three-analytic-paged-vector.js'),old=new Float32Array(4096*4),next=old.slice();
 for(let i=0;i<1000;i+=2)next[i*4]=i+1;
 assert.deepEqual(planPagedRootUploads(old,next),[[0,4096]]);
 next.fill(0);next[4]=12;assert.deepEqual(planPagedRootUploads(old,next),[[1,1]]);
 assert.deepEqual(planPagedRootUploads(old,old),[]);
});
