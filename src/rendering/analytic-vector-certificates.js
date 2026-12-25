// A certified point shortcut for vector programs, not a color/raster map.
// An entry is admitted only if the entire open geographic cell has the
// same source sample ID. Mixed cells always execute the original GPU vector
// query. Never infer membership merely from corners or sampled colors.
const EDGE_EPSILON=1e-6;
const lerp=(a,b,t)=>a+(b-a)*t;
export function buildVectorPointCertificates(world,scale=8){
 const rows=world.rows,cols=world.rootCols,rootRows=world.rootRows,rootCount=world.rootCount;
 if(!(rows instanceof Float32Array)||!Number.isSafeInteger(rootCount)||rootCount!==cols*rootRows||![4,8,16].includes(scale))throw Error('Invalid vector certificate source');
 const width=cols*scale,height=rootRows*scale,slots=new Float32Array(width*height*4);slots.fill(-1);
 function certify(pointer,x0,y0,x1,y1,depth=0){
  if(pointer<0)return 0;
  if(depth>24||!Number.isInteger(pointer)||pointer>=rows.length/4)return -1;
  const i=pointer*4,kind=rows[i],a=rows[i+1],b=rows[i+2];
  if(kind===0)return a;
  if(kind===1){
   let value=-2;
   for(let q=0;q<4;q++){
    const sx=q%2*.5,sy=Math.floor(q/2)*.5,l=Math.max(x0,sx),r=Math.min(x1,sx+.5),bot=Math.max(y0,sy),top=Math.min(y1,sy+.5);
    if(r<=l||top<=bot)continue;
    const v=certify(rows[a*4+q],2*(l-sx),2*(bot-sy),2*(r-sx),2*(top-sy),depth+1);
    if(v<0||value>=0&&value!==v)return -1;value=v;
   }
   return value<0?-1:value;
  }
  if(kind!==2)return -1;
  let low=a,high=a+b;
  while(low<high){const m=(low+high)>>1;if(rows[m*4+1]<=y0)low=m+1;else high=m;}
  let value=-2,covered=y0;
  for(let si=low;si<a+b;si++){
   const j=si*4,s0=rows[j],s1=rows[j+1];if(s0>=y1)break;if(s1<=y0)continue;if(s0>covered)return -1;
   const yl=Math.max(y0,s0),yh=Math.min(y1,s1);if(yh<=yl)continue;
   const t0=(yl-s0)/(s1-s0),t1=(yh-s0)/(s1-s0),tm=(t0+t1)*.5,mid=(x0+x1)*.5,first=rows[j+2],last=first+rows[j+3]-1;
   let lo=first,hi=last+1;while(lo<hi){const m=(lo+hi)>>1,k=m*4;if(mid<lerp(rows[k],rows[k+1],tm))hi=m;else lo=m+1;}
   const run=Math.min(lo,last),k=run*4,slot=rows[k+2];
   if(run>first){const q=(run-1)*4,l=Math.max(lerp(rows[q],rows[q+1],t0),lerp(rows[q],rows[q+1],t1));if(x0<l+EDGE_EPSILON)return -1;}
   if(run<last){const r=Math.min(lerp(rows[k],rows[k+1],t0),lerp(rows[k],rows[k+1],t1));if(x1>r-EDGE_EPSILON)return -1;}
   if(value>=0&&value!==slot)return -1;value=slot;covered=yh;
  }
  return covered>=y1&&value>=0?value:-1;
 }
 for(let ry=0;ry<rootRows;ry++)for(let rx=0;rx<cols;rx++){
  const root=(ry*cols+rx)*4;if(rows[root]<0)continue;
  for(let cy=0;cy<scale;cy++)for(let cx=0;cx<scale;cx++){
   const idx=((ry*scale+cy)*width+rx*scale+cx)*4;
   for(let k=0;k<4;k++)slots[idx+k]=certify(rows[root+k],cx/scale,cy/scale,(cx+1)/scale,(cy+1)/scale);
  }
 }
 return Object.freeze({scale,width,height,slots});
}
