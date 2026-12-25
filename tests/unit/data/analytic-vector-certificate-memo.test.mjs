import test from'node:test';import assert from'node:assert/strict';
import{buildVectorPointCertificates}from'../../../src/rendering/analytic-vector-certificates.js';
function fixture(paged){
 const rows=Float32Array.from([
  5,6,-1,999, 5,6,12,13, -1,5,5,5, 11,5,5,5, 6,5,5,5,
  0,9,0,0, // uniform
  1,7,0,0, // quadrant subdivision
  8,9,10,12, // children
  0,2,0,0, 0,3,0,0, 0,4,0,0,
  9,0,0,0, // unknown kind
  2,14,1,0, // scanline
  0,-1,0,0, // explicit mixed
  0,1,15,2, // slab
  .375,.625,7,0, 1,1,8,0 // moving edge
 ]);
 const w={rootCols:5,rootRows:1,rootCount:5};
 if(!paged)return{...w,rows};
 const pageRows=8,pages=[];for(let i=0;i<rows.length;i+=pageRows*4){const page=new Float32Array(pageRows*4);page.set(rows.subarray(i,i+pageRows*4));pages.push(page);}
 return{...w,pagedRows:{pageRows,roots:rows.slice(0,20),pages,usedRows:rows.length/4}};
}
function expected(scale,x,y,root,role){
 if(root===2)return -1;
 const q=(x<scale/2?0:1)+(y<scale/2?0:2),qVal=[2,3,4,null][q];
 function slab(x0,y0,x1,y1){const l=.375+.25*y0,r=.375+.25*y1;return x1<=l-1e-6?7:x0>=r+1e-6?8:-1;}
 const s=slab(x/scale,y/scale,(x+1)/scale,(y+1)/scale);
 const divided=qVal??slab((x-scale/2)/(scale/2),(y-scale/2)/(scale/2),(x+1-scale/2)/(scale/2),(y+1-scale/2)/(scale/2));
 return [[9,divided,0,-1],[9,divided,s,-1],[],[-1,9,9,9],[divided,9,9,9]][root][role];
}
test('repeated role pointers preserve exact mixed, negative, uniform and missing cells in flat and paged worlds',()=>{
 for(const scale of [4,8,16])for(const paged of [false,true]){
  const world=fixture(paged),cert=buildVectorPointCertificates(world,scale);assert.equal(cert.width,5*scale);assert.equal(cert.height,scale);
  for(let root=0;root<5;root++)for(let y=0;y<scale;y++)for(let x=0;x<scale;x++)for(let k=0;k<4;k++)assert.equal(cert.slots[(y*cert.width+root*scale+x)*4+k],expected(scale,x,y,root,k));
 }
});
test('same pointer in a subsequent world does not reuse certificates from a failed/stale append',()=>{
 const w=fixture(true),a=buildVectorPointCertificates(w,8);
 w.pagedRows.pages[0][5*4+1]=19;
 const b=buildVectorPointCertificates(w,8);
 assert.equal(a.slots[0],9);assert.equal(b.slots[0],19);assert.equal(b.slots[8*4],19);
});
