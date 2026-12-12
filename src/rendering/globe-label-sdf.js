// Separable squared Euclidean distance. The lower envelope of parabolas
// gives circular offsets even for large halos, without searching a radius
// around each pixel. Reuse scratch rows within each Worker batch.
export function createGlobeDistanceWorkspace() {
  let inside=new Float32Array(0),outside=new Float32Array(0);
  let costs=new Float32Array(0),sites=new Int32Array(0),cuts=new Float64Array(0);
  function line(data,base,stride,n){
    let last=-1;
    for(let i=0,at=base;i<n;i++,at+=stride){
      const cost=data[at];
      if(cost===Infinity)continue;
      let cut=-Infinity;
      while(last>=0){
        const previous=sites[last];
        cut=(cost-costs[last])/(2*(i-previous))+(i+previous)/2;
        if(cut>cuts[last])break;
        last--;
      }
      last++;sites[last]=i;costs[last]=cost;cuts[last]=cut;
    }
    if(last<0)return;
    let k=0;
    for(let i=0,at=base;i<n;i++,at+=stride){
      while(k<last&&i>cuts[k+1])k++;
      const dx=i-sites[k];
      data[at]=costs[k]+dx*dx;
    }
  }
  function distanceTo(alpha,width,height,foreground,values){
    for(let i=0;i<alpha.length;i++){
      const a=foreground?alpha[i]:255-alpha[i];
      const edge=.5-a/255;
      values[i]=a===0?Infinity:a>=128?0:edge*edge;
    }
    for(let y=0;y<height;y++)line(values,y*width,1,width);
    for(let x=0;x<width;x++)line(values,x,width,height);
  }
  function transform(alpha, width, height, outlineRange = 7) {
    const count = width*height;
    if (!Number.isSafeInteger(count)||count<=0||alpha.length!==count||outlineRange<=0)throw Error('Invalid SDF input');
    if (inside.length<count) {inside = new Float32Array(count); outside = new Float32Array(count);}
    const n=Math.max(width,height);
    if(costs.length<n){costs=new Float32Array(n);sites=new Int32Array(n);cuts=new Float64Array(n);}
    distanceTo(alpha,width,height,true,inside);
    distanceTo(alpha,width,height,false,outside);
    const output = new Uint8Array(count);
    for (let i = 0; i<count; i++)output[i] = Math.round(127.5+127.5*Math.max(-1, Math.min(1, (Math.sqrt(outside[i])-Math.sqrt(inside[i]))/outlineRange)));
    return output;
  }
  return {transform};
}
export function distanceMask(alpha, width, height, outlineRange = 7) {
  return createGlobeDistanceWorkspace().transform(alpha, width, height, outlineRange);
}
