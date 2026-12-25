// Original JSON numbers retain their exact IEEE754 value. Rational strings
// retain the original source intersection, never a rounded display position.
const gcd=(a,b)=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){const t=a%b;a=b;b=t;}return a||1n;};
export const rational=(n,d=1n)=>{if(!d)throw Error('zero rational denominator');if(d<0n){n=-n;d=-d;}if(!n)return[0n,1n];if(d===1n)return[n,1n];const q=(d&(d-1n))===0n?((n&-n)<d?(n&-n):d):gcd(n,d);return[n/q,d/q];};
const bits=new DataView(new ArrayBuffer(8));
export function rat(value) {
  if(Array.isArray(value)&&value.length===2&&typeof value[0]==='bigint')return rational(value[0],value[1]);
  if(typeof value==='number'){
    if(!Number.isFinite(value))throw Error('nonfinite source coordinate');
    if(!value)return[0n,1n];if(Number.isInteger(value))return[BigInt(value),1n];
    bits.setFloat64(0,value);const b=bits.getBigUint64(0),e=Number((b>>52n)&2047n),m=(b&((1n<<52n)-1n))+(e?1n<<52n:0n),k=Math.max(1,e)-1075;
    const n=(b>>63n)?-m:m;return k>=0?rational(n<<BigInt(k)):rational(n,1n<<BigInt(-k));
  }
  if(typeof value!=='string'||!/^[-+]?\d+(?:\/\d+|\.\d+)?$/.test(value))throw Error('invalid rational coordinate '+value);
  if(value.includes('/'))return rational(...value.split('/').map(BigInt));
  if(value.includes('.')){const negative=value.startsWith('-'),[a,b]=value.replace(/^[-+]/,'').split('.');return rational((negative?-1n:1n)*BigInt(a+b),10n**BigInt(b.length));}
  return rational(BigInt(value));
}
export const add=(a,b)=>rational(a[0]*b[1]+b[0]*a[1],a[1]*b[1]);
export const sub=(a,b)=>rational(a[0]*b[1]-b[0]*a[1],a[1]*b[1]);
export const mul=(a,b)=>rational(a[0]*b[0],a[1]*b[1]);
export const div=(a,b)=>rational(a[0]*b[1],a[1]*b[0]);
export const cmp=(a,b)=>{const v=a[0]*b[1]-b[0]*a[1];return v<0n?-1:v>0n?1:0;};
export const min=(a,b)=>cmp(a,b)<0?a:b,max=(a,b)=>cmp(a,b)>0?a:b;
export const fmt=a=>String(a[0])+'/'+String(a[1]);
export const num=a=>Number(a[0])/Number(a[1]);
export const zero=rational(0n),one=rational(1n),two=rational(2n);
export const mid=(a,b)=>div(add(a,b),two);
export const rawOf=p=>p?.raw??p;
export const point=p=>{const q=rawOf(p);if(!Array.isArray(q)||q.length!==2)throw Error('invalid source point');return q.map(rat);};
export const pointFmt=p=>p.map(fmt);
export const same=(a,b)=>cmp(a[0],b[0])===0&&cmp(a[1],b[1])===0;
export const between=(p,a,b)=>cmp(p,min(a,b))>=0&&cmp(p,max(a,b))<=0;
export const cross=(a,b,p)=>sub(mul(sub(b[0],a[0]),sub(p[1],a[1])),mul(sub(b[1],a[1]),sub(p[0],a[0])));
export const on=(a,b,p)=>cmp(cross(a,b,p),zero)===0&&between(p[0],a[0],b[0])&&between(p[1],a[1],b[1]);
// The intermediate intersection determinants need only signs and ratios.
// Keep unreduced integer fractions until a genuine intersection survives
// the exact parameter range tests; normalize only the returned point.
const rawSub=(a,b)=>[a[0]*b[1]-b[0]*a[1],a[1]*b[1]];
const rawMul=(a,b)=>[a[0]*b[0],a[1]*b[1]];
const rawDet=(a,b,c,d)=>rawSub(rawMul(a,d),rawMul(b,c));
function unitRatio(a,b){
  let n=a[0]*b[1],d=a[1]*b[0];
  if(d<0n){n=-n;d=-d;}
  return n>=0n&&n<=d?[n,d]:null;
}
export function intersection(a,b,c,d) {
  const dx=rawSub(b[0],a[0]),dy=rawSub(b[1],a[1]),ex=rawSub(d[0],c[0]),ey=rawSub(d[1],c[1]);
  const den=rawDet(dx,dy,ex,ey);if(!den[0])return null;
  const ux=rawSub(c[0],a[0]),uy=rawSub(c[1],a[1]),t=unitRatio(rawDet(ux,uy,ex,ey),den);
  if(!t||!unitRatio(rawDet(ux,uy,dx,dy),den))return null;
  const q=rational(t[0],t[1]);return[add(a[0],mul(q,rational(...dx))),add(a[1],mul(q,rational(...dy)))];
}
export function clip(a,b,bounds){
  const dx=sub(b[0],a[0]),dy=sub(b[1],a[1]),[x0,y0,x1,y1]=bounds;
  let lo=zero,hi=one;
  for(const [p,q]of [[sub(zero,dx),sub(a[0],x0)],[dx,sub(x1,a[0])],[sub(zero,dy),sub(a[1],y0)],[dy,sub(y1,a[1])]]){
    const s=cmp(p,zero);if(!s){if(cmp(q,zero)<0)return null;continue;}
    const t=div(q,p);if(s<0)lo=max(lo,t);else hi=min(hi,t);if(cmp(lo,hi)>0)return null;
  }
  const at=t=>[add(a[0],mul(t,dx)),add(a[1],mul(t,dy))];return[at(lo),at(hi)];
}
export function crossing(e,y){
  const {a,b}=e,dy=sub(b[1],a[1]);if(!cmp(dy,zero)||cmp(y,min(a[1],b[1]))<0||cmp(y,max(a[1],b[1]))>=0)return null;
  const x=add(a[0],mul(div(sub(b[0],a[0]),dy),sub(y,a[1])));
  return{x,west:cmp(dy,zero)>0?e.left:e.right,east:cmp(dy,zero)>0?e.right:e.left};
}
export function tileBounds({depth,x,y}){
  if(!Number.isInteger(depth)||depth< -4||depth>20||!Number.isSafeInteger(x)||!Number.isSafeInteger(y)||x<0||y<0||x>=1440*2**depth||y>=720*2**depth)throw Error('invalid tile address');
  const step=depth<0?rational(1n<<BigInt(-depth),4n):rational(1n,4n*(1n<<BigInt(depth)));
  return[sub(mul(rational(BigInt(x)),step),rational(180n)),sub(mul(rational(BigInt(y)),step),rational(90n)),sub(mul(rational(BigInt(x+1)),step),rational(180n)),sub(mul(rational(BigInt(y+1)),step),rational(90n))];
}
