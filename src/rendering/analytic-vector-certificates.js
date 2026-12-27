// A certified point shortcut for vector programs, not a color/raster map.
// An entry is admitted only if the entire open geographic cell has the
// same source sample ID. Mixed cells always execute the original GPU vector
// query. Never infer membership merely from corners or sampled colors.
const EDGE_EPSILON=1e-6;
const lerp=(a,b,t)=>a+(b-a)*t;
import {decodeVectorAddress} from './analytic-paged-role-authority.js';
export function buildVectorPointCertificates(world,scale=8,previous=null){
 const reuse=world.pagedRows?.arenaId&&world.pagedRows.arenaId===previous?.pagedRows?.arenaId&&previous.certificate?.scale===scale;
 const rows=world.rows,paged=world.pagedRows,shift=paged?Math.log2(paged.pageRows):0,mask=paged?paged.pageRows-1:0,scalar=paged?i=>i<world.rootCount*4?paged.roots[i]:decodeVectorAddress(paged.pages[(i>>>2)>>>shift][((i>>>2)&mask)*4+(i&3)]):i=>rows[i],rowCount=paged?.usedRows??rows?.length/4,cols=world.rootCols,rootRows=world.rootRows,rootCount=world.rootCount;
 if(!(rows instanceof Float32Array)&&!paged||!Number.isSafeInteger(rootCount)||rootCount!==cols*rootRows||![4,8,16].includes(scale))throw Error('Invalid vector certificate source');
 const width=cols*scale,height=rootRows*scale,slots=reuse?previous.certificate.slots.slice():new Float32Array(width*height*4);if(!reuse)slots.fill(-1);
 function certify(pointer,x0,y0,x1,y1,depth=0){
  if(pointer<0)return 0;
  if(depth>24||!Number.isInteger(pointer)||pointer>=rowCount)return -1;
  const i=pointer*4,kind=scalar(i),a=scalar(i+1),b=scalar(i+2);
  if(kind===0)return a;
  if(kind===1){
   let value=-2;
   for(let q=0;q<4;q++){
    const sx=q%2*.5,sy=Math.floor(q/2)*.5,l=Math.max(x0,sx),r=Math.min(x1,sx+.5),bot=Math.max(y0,sy),top=Math.min(y1,sy+.5);
    if(r<=l||top<=bot)continue;
    const v=certify(scalar(a*4+q),2*(l-sx),2*(bot-sy),2*(r-sx),2*(top-sy),depth+1);
    if(v<0||value>=0&&value!==v)return -1;value=v;
   }
   return value<0?-1:value;
  }
  if(kind!==2)return -1;
  let low=a,high=a+b;
  while(low<high){const m=(low+high)>>1;if(scalar(m*4+1)<=y0)low=m+1;else high=m;}
  let value=-2,covered=y0;
  for(let si=low;si<a+b;si++){
   const j=si*4,s0=scalar(j),s1=scalar(j+1);if(s0>=y1)break;if(s1<=y0)continue;if(s0>covered)return -1;
   const yl=Math.max(y0,s0),yh=Math.min(y1,s1);if(yh<=yl)continue;
   const t0=(yl-s0)/(s1-s0),t1=(yh-s0)/(s1-s0),tm=(t0+t1)*.5,mid=(x0+x1)*.5,first=scalar(j+2),last=first+scalar(j+3)-1;
   let lo=first,hi=last+1;while(lo<hi){const m=(lo+hi)>>1,k=m*4;if(mid<lerp(scalar(k),scalar(k+1),tm))hi=m;else lo=m+1;}
   const run=Math.min(lo,last),k=run*4,slot=scalar(k+2);
   if(run>first){const q=(run-1)*4,l=Math.max(lerp(scalar(q),scalar(q+1),t0),lerp(scalar(q),scalar(q+1),t1));if(x0<l+EDGE_EPSILON)return -1;}
   if(run<last){const r=Math.min(lerp(scalar(k),scalar(k+1),t0),lerp(scalar(k),scalar(k+1),t1));if(x1>r-EDGE_EPSILON)return -1;}
   if(value>=0&&value!==slot)return -1;value=slot;covered=yh;
  }
  return covered>=y1&&value>=0?value:-1;
 }
 // The source pointer names an immutable role-local vector program during
 // this invocation. Reuse its already-certified block directly in slots,
 // avoiding an extra block allocation and any cross-transaction pointer cache.
 const memo=new Map(),rowStride=width*4;
 for(let ry=0;ry<rootRows;ry++)for(let rx=0;rx<cols;rx++){
  const root=(ry*cols+rx)*4;if(scalar(root)<0)continue;
  const base=(ry*scale*width+rx*scale)*4;
  for(let k=0;k<4;k++){
   const pointer=scalar(root+k),dst=base+k;
   if(reuse&&pointer===previous.pagedRows.roots[root+k])continue;
   let constant;
   if(pointer<0)constant=0;
   else if(!Number.isInteger(pointer)||pointer>=rowCount)constant=-1;
   else if(scalar(pointer*4)===0)constant=scalar(pointer*4+1);
   if(constant!==undefined){
    for(let cy=0;cy<scale;cy++)for(let cx=0;cx<scale;cx++)slots[dst+cy*rowStride+cx*4]=constant;
    continue;
   }
   const src=memo.get(pointer);
   if(src!==undefined){
    for(let cy=0;cy<scale;cy++)for(let cx=0;cx<scale;cx++){const off=cy*rowStride+cx*4;slots[dst+off]=slots[src+off];}
   }else{
    for(let cy=0;cy<scale;cy++)for(let cx=0;cx<scale;cx++)slots[dst+cy*rowStride+cx*4]=certify(pointer,cx/scale,cy/scale,(cx+1)/scale,(cy+1)/scale);
    memo.set(pointer,dst);
   }
  }
 }
 return Object.freeze({scale,width,height,slots});
}
