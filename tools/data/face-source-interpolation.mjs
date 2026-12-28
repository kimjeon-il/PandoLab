import {junctionKey} from '../../scripts/lib/globe-face-triangulation.mjs';
const gcd=(a,b)=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){const n=a%b;a=b;b=n}return a||1n};
function r(n,d=1n){if(!d)throw Error('Zero source denominator');if(d<0n){n=-n;d=-d}const g=gcd(n,d);return [n/g,d/g]}
const add=(a,b)=>r(a[0]*b[1]+b[0]*a[1],a[1]*b[1]),sub=(a,b)=>r(a[0]*b[1]-b[0]*a[1],a[1]*b[1]),mul=(a,b)=>r(a[0]*b[0],a[1]*b[1]),div=(a,b)=>r(a[0]*b[1],a[1]*b[0]),cmp=(a,b)=>{const x=a[0]*b[1]-b[0]*a[1];return x<0n?-1:x>0n?1:0},fmt=a=>String(a[0])+'/'+String(a[1]),zero=[0n,1n],one=[1n,1n];
function ratio(v){if(typeof v==='number'&&!Number.isFinite(v)||typeof v!=='number'&&!(typeof v==='string'&&/^-?\d+(?:\/[1-9]\d*)?$/.test(v)))throw Error('Invalid exact source coordinate');const s=junctionKey({raw:[v,0]}).split(',')[0];return s.split('/').map(BigInt)}
function roundRatio(n,d){if(!n)return 0;const a=n<0n?-n:n,shift=BigInt(53+d.toString(2).length-a.toString(2).length),wanted=(a<<shift)>=d*(1n<<53n)?shift-1n:shift,scale=wanted>1074n?1074n:wanted,scaled=a<<scale;let q=scaled/d;const rest=(scaled%d)*2n;if(rest>d||rest===d&&q%2n)q++;return Number(n<0n?-q:q)*2**-Number(scale)}
function exactPoint(p){if(!Array.isArray(p?.raw)||p.raw.length!==2||!Array.isArray(p.xy)||p.xy.length!==2||!p.xy.every(Number.isFinite))throw Error('Invalid source point');const v=p.raw.map(ratio);if(v.some((q,i)=>roundRatio(...q)!==p.xy[i]))throw Error('Source raw/display point mismatch');return v}
function canonicalPoint(Q){
 const xy=Q.map(([n,d],i)=>{
  const bound=(i?90n:180n)*d;
  if(n < -bound||n > bound)throw Error('Invalid derived WGS84 coordinate');
  return roundRatio(n,d);
 });
 const raw=Q.map((v,i)=>cmp(v,ratio(xy[i]))===0?xy[i]:fmt(v));
 return {raw,xy};
}
// Existing binary64 values denote their precise binary rationals. A source
// fraction may use a number only if the reverse conversion is exact.
export function canonicalSourcePair(raw){
 if(!Array.isArray(raw)||raw.length!==2)throw Error('Invalid source coordinate pair');
 if(Number.isFinite(raw[0])&&Number.isFinite(raw[1])){
  if(Math.abs(raw[0])>180||Math.abs(raw[1])>90)throw Error('Invalid WGS84 coordinate');
  return Object.is(raw[0],-0)||Object.is(raw[1],-0)?[raw[0]||0,raw[1]||0]:raw;
 }
 return canonicalPoint([ratio(raw[0]),ratio(raw[1])]).raw;
}
export function sourcePairKey(raw){
 return canonicalSourcePair(raw).join(',');
}
const cross2=(a,b)=>sub(mul(a[0],b[1]),mul(a[1],b[0])),minus=(a,b)=>a.map((v,i)=>sub(v,b[i]));
// Both ends of the step must be on the directed segment. Projecting to
// binary64 first would collapse distinct positions at the same display XY.
export function exactSourceStep(start,end,previous,next){
 const [a,b,p,q]=[start,end,previous,next].map(pair=>pair.map(ratio));
 const d=minus(b,a);
 if(cmp(cross2(d,minus(p,a)),zero)||cmp(cross2(d,minus(q,a)),zero))return 'off-line';
 const k=cmp(d[0],zero)?0:1,sign=cmp(d[k],zero);
 return sign*cmp(p[k],a[k])>=0&&sign*cmp(q[k],p[k])>0&&sign*cmp(b[k],q[k])>=0
  ?'ordered':'unordered';
}
export function exactSourceIntersection(a,b,c,d){
 const A=exactPoint(a),B=exactPoint(b),C=exactPoint(c),D=exactPoint(d);if(Math.abs(a.xy[0]-b.xy[0])>180||Math.abs(c.xy[0]-d.xy[0])>180)throw Error('Unwrapped source segment');
 const u=minus(B,A),v=minus(D,C),w=minus(C,A),det=cross2(u,v);if(cmp(det,zero)===0)throw Error('Parallel or collinear source segments require shared-path handling');
 const t=div(cross2(w,v),det),s=div(cross2(w,u),det);
 if(cmp(t,zero)<0||cmp(t,one)>0||cmp(s,zero)<0||cmp(s,one)>0)throw Error('Intersection is outside authoritative source segments');
 const Q=A.map((x,i)=>add(x,mul(t,u[i]))),R=C.map((x,i)=>add(x,mul(s,v[i])));
 if(Q.some((x,i)=>cmp(x,R[i])!==0))throw Error('Inconsistent exact intersection');
 return {point:canonicalPoint(Q),parameterA:fmt(t),parameterB:fmt(s),interiorA:cmp(t,zero)>0&&cmp(t,one)<0,interiorB:cmp(s,zero)>0&&cmp(s,one)<0};
}
export function exactSourceCut(a,b,cut){
 const A=exactPoint(a),B=exactPoint(b),d=B.map((v,i)=>sub(v,A[i]));if(cmp(d[0],zero)===0&&cmp(d[1],zero)===0)throw Error('Zero source segment');
 if(Math.abs(a.xy[0]-b.xy[0])>180)throw Error('Unwrapped source segment');
 let t;if(Object.hasOwn(cut,'parameter')){if(Object.hasOwn(cut,'axis')||Object.hasOwn(cut,'value'))throw Error('Ambiguous source cut');if(typeof cut.parameter!=='string')throw Error('Derived source parameter must be an exact rational string');t=ratio(cut.parameter)}
 else{const k=cut.axis==='longitude'?0:cut.axis==='latitude'?1:-1;if(k<0||!Object.hasOwn(cut,'value')||cmp(d[k],zero)===0)throw Error('Invalid source cut axis');t=div(sub(ratio(cut.value),A[k]),d[k])}
 if(cmp(t,zero)<=0||cmp(t,one)>=0)throw Error('Source cut must be strictly interior');
 const Q=A.map((v,i)=>add(v,mul(t,d[i])));
 return {point:canonicalPoint(Q),parameter:t};
}
export function exactSourceSubdivision(points,start,end,inside,sourceSha256){
 if(!Array.isArray(inside)||typeof sourceSha256!=='string')throw Error('Missing source subdivision input');
 let lastSegment=start,lastParameter=zero,nextOriginal=start+1,cutCount=0;
 const line=[points[start]],cuts=[];
 for(const item of inside){
  if(Number.isInteger(item)){
   if(item!==nextOriginal||item>=end||item<lastSegment+1)throw Error('Original source vertices must be retained in order');
   line.push(points[item]);lastSegment=item;lastParameter=zero;nextOriginal++;continue;
  }
  const cut=item?.sourceCut;if(!cut||cut.sourceSha256!==sourceSha256||!Number.isInteger(cut.segmentIndex)||cut.segmentIndex<start||cut.segmentIndex>=end||cut.segmentIndex!==nextOriginal-1)throw Error('Stale or out-of-order source cut');
  const {point,parameter}=exactSourceCut(points[cut.segmentIndex],points[cut.segmentIndex+1],cut);
  if(cut.segmentIndex===lastSegment&&cmp(parameter,lastParameter)<=0)throw Error('Duplicate or reordered source cut');
  lastSegment=cut.segmentIndex;lastParameter=parameter;line.push(point);cuts.push({segmentIndex:cut.segmentIndex,parameter:fmt(parameter),raw:point.raw});cutCount++;
 }
 if(nextOriginal!==end||!cutCount)throw Error('Subdivision must retain every original vertex and add a cut');
 line.push(points[end]);return {line,proof:{sourceSha256,exactDirectedLineConserved:true,cuts}};
}
