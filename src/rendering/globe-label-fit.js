import { COUNTRY_MIN_PIXELS, COUNTRY_HALO } from './label-layout.js';
import { GLOBE_LABEL_FONT_SIZE as em } from './globe-label-raster.js';

// The mask is already needed for the first glyph atlas entry. Reduce its ink
// to weighted 5-pixel cells once, independent of zoom or subsequent detail tiers.
function sampleInk(mask,width,height){
  let left=width,right=0,sum=0,X=0,Y=0;
  const samples=[];
  // Align the grid to the typographic centre (a 64px sampling window),
  // not to the top padding. Extend in both directions for native-name rows.
  const firstRow=(Math.ceil(height/2)-32)%5;
  for(let j=firstRow;j<height;j+=5)for(let i=0;i<width;i+=5){
    let weight=0,px=0,py=0;
    for(let y=j;y<Math.min(height,j+5);y++)for(let x=i;x<Math.min(i+5,width);x++){
      const alpha=mask[y*width+x]/255;
      if(!alpha)continue;
      weight+=alpha;px+=alpha*(x+.5);py+=alpha*(y+.5);
      if(alpha<48/255)continue;
      sum+=alpha;X+=(x+.5)*alpha;Y+=(y+.5)*alpha;
      left=Math.min(left,x);right=Math.max(right,x+1);
    }
    if(weight>.4)samples.push([(px/weight-width*.5)/em,(height*.5-py/weight)/em,Math.sqrt(weight)]);
  }
  if(!sum||!samples.length)return null;
  return {samples,cx:(X/sum-width*.5)/em,cy:(Y/sum-height*.5)/em,left:(left-width*.5)/em,right:(right-width*.5)/em};
}

// A safe original anchor can be in the sea between nearby islands. All new
// candidates must be on land. Never optimise a manual anchor.
export function fitGlobeLabelInk(row,mask){
 const p=row.fitProfile;
 if(!p)return null;
 const ink=sampleInk(mask,row.width,row.height);
 if(!ink)return null;
 const {samples,cx,cy,left,right}=ink;
 const {w,h,step,L,B,width,height,lon,lat,frac}=p;
 const km=6371*Math.PI/180,scale=km*Math.max(.08,Math.cos(lat*Math.PI/180));
 const k=2*Math.PI*6371/512;
 const bound=row.initialFit;
 const target=bound.firstPixels*k/2**bound.firstZoom;
 const u=Math.min(1,frac/.20),mix=u*u*(3-2*u);
 const oldX=(((row.coordinate[0]-lon+540)%360)-180)*scale,oldY=(row.coordinate[1]-lat)*km;
 const focusX=oldX*mix,focusY=oldY*mix;
 const K=1/step;
 if(!(width>=7&&width<=348&&height>=7&&height<=188&&step>0))throw Error('Invalid territory label grid');
 const grid=new Uint8Array(width*height),bytes=atob(p.spans);
 let pos=0;
 function read(){
   if(pos+2>bytes.length)throw Error('Incomplete territory label spans');
   const n=bytes.charCodeAt(pos)+256*bytes.charCodeAt(pos+1);pos+=2;return n;
 }
 for(let y=3;y<height-3;y++){
   for(let a=read();a;a=read()){
     const b=read();
     if(a>=b||b>width)throw Error('Invalid territory label span');
     grid.fill(1,y*width+a,y*width+b);
   }
 }
 function signed(flag){
  const out=new Int32Array(grid.length);
  for(let i=0;i<grid.length;i++)if(grid[i]===flag)out[i]=1e6;
  for(let k=width+1;k<out.length-width-1;k++)if(out[k])out[k]=Math.min(out[k],out[k-1]+3,out[k-width]+3,out[k-width-1]+4,out[k-width+1]+4);
  for(let k=out.length-width-2;k>width;k--)if(out[k])out[k]=Math.min(out[k],out[k+1]+3,out[k+width]+3,out[k+width+1]+4,out[k+width-1]+4);
  return out;
 }
 const inside=signed(1),outside=signed(0);
 const distance=new Float32Array(grid.length);
 for(let i=0;i<distance.length;i++)distance[i]=(inside[i]-outside[i])*step/3;
 const wt=samples.reduce((t,v)=>t+v[2],0);
 // Balance apparent ink centre and readable width, progressively relaxing
 // shore clearance for archipelagos. Penalties only increase, so losing
 // candidates need not inspect every glyph cell.
 let best;
 function test(x,y,ratio,allow=false){
  const f=target*ratio;
  const centerX=x+f*(cx*.4+.3*(left+right)),centerY=y-f*.4*cy;
  const off=Math.hypot((centerX-focusX)/w,(centerY-focusY)/h);
  let merit=ratio-2.8*off-8*off*off;
  if(best&&merit<=best.merit)return;
  const q0=(x-L)*K,r0=(y-B)*K;
  if(!allow&&(q0<0||q0>=width||r0<0||r0>=height||!grid[Math.floor(r0)*width+Math.floor(q0)]))return;
  const unit=f*K;
  let pen=0,out=0;const relax=(1-mix)**2;
  for(let i=0;i<samples.length;i++){
   const a=samples[i],qx=Math.floor(q0+a[0]*unit),qy=Math.floor(r0+a[1]*unit);
   const d=qx<1||qy<1||qx>=width-1||qy>=height-1?-.5:distance[qy*width+qx]/f;
   if(d>.63)continue;
   const delta=.63-Math.max(-.45,d);
   pen+=delta*delta*a[2];
   if(d<.06)out+=a[2]*(.06-Math.max(-.35,d));
   if(best&&merit-relax*(pen*12+out*80)/wt<=best.merit)return;
  }
  merit-=relax*(pen*12+out*80)/wt;
  if(!best||merit>best.merit)best={x,y,f,merit};
 }
 function locate(x,y,allow=false){
  for(let n=0;n<33;n++){
    const ratio=1-n*.025;
    if(best&&ratio<=best.merit)break;
    test(x,y,ratio,allow);
  }
 }
 locate(oldX,oldY,true); locate(focusX,focusY);locate(0,0);
 for(let j=-10;j<=10;j++)for(let i=-10;i<=10;i++)locate(focusX+i*w/36,focusY+j*h/36);
 for(const r of [180,720]){
   const {x,y}=best;
   for(let j=-5;j<=5;j++)for(let i=-5;i<=5;i++)locate(x+i*w/r,y+j*h/r)
 }
 const coord=[((lon+best.x/scale+540)%360)-180,lat+best.y/km];
 // A smooth area constraint reins in short names; island groups can
 // spread farther across their nearby shores. This limits only the entry size.
 const floor=COUNTRY_MIN_PIXELS*k/2**4.25;
 const base=((.16*Math.sqrt(row.groupAreaKm2))**6+floor**6)**(1/6);
 const heightKm=Math.min(best.f,base+mix*Math.max(0,.1*row.groupWidthKm-base));
 const firstZoom=Math.max(bound.firstZoom,Math.log2(COUNTRY_MIN_PIXELS*k/heightKm));
 const firstPixels=heightKm*2**firstZoom/k;
 return {coordinate:coord,firstZoom,firstPixels,widthZoom:firstZoom,haloRatio:COUNTRY_HALO/firstPixels};
}
