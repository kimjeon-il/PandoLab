import test from'node:test';import assert from'node:assert/strict';import{rat,rational,add,sub,mul,div,cmp,zero,one,intersection}from'../../../src/rendering/globe-analytic-rational.js';
const oldGcd=(a,b)=>{a=a<0n?-a:a;b=b<0n?-b:b;while(b){const t=a%b;a=b;b=t;}return a||1n;};function prior(n,d=1n){if(!d)throw Error('zero');if(d<0n){n=-n;d=-d;}const q=oldGcd(n,d);return[n/q,d/q];}const bits=new DataView(new ArrayBuffer(8));function priorRat(value){if(!Number.isFinite(value))throw Error('nonfinite');if(!value)return[0n,1n];bits.setFloat64(0,value);const b=bits.getBigUint64(0),e=Number((b>>52n)&2047n),m=(b&((1n<<52n)-1n))+(e?1n<<52n:0n),k=Math.max(1,e)-1075;const n=(b>>63n)?-m:m;return k>=0?prior(n<<BigInt(k)):prior(n,1n<<BigInt(-k));}
test('dyadic normalization exact including all exponent ranges',()=>{let seed=123456789n;const mask=(1n<<64n)-1n;for(let i=0;i<10000;i++){seed=(seed*6364136223846793005n+1442695040888963407n)&mask;bits.setBigUint64(0,seed);const x=bits.getFloat64(0);if(Number.isFinite(x))assert.deepEqual(rat(x),priorRat(x));else assert.throws(()=>rat(x));}for(const x of [0,-0,1,-1,Number.MIN_VALUE,-Number.MIN_VALUE,Number.MAX_VALUE,Number.MAX_SAFE_INTEGER,Math.PI,-180,90])assert.deepEqual(rat(x),priorRat(x));});
test('power-of-two reduction preserves canonical arithmetic and general fractions',()=>{for(let k=0;k<1100;k+=13){for(const n of [-((1n<<BigInt(k+4))+16n),-3n,-1n,0n,1n,2n,32n,(1n<<BigInt(k+7))])for(const d of [1n<<BigInt(k),-(1n<<BigInt(k)),3n*(1n<<BigInt(k))])assert.deepEqual(rational(n,d),prior(n,d));}for(const a of [rat(-Math.PI),rat('1/3'),rat('4.125'),rat(Number.MIN_VALUE)])for(const b of [rat('2/7'),rat(0.25),rat(-90)]){assert.deepEqual(add(a,b),prior(a[0]*b[1]+b[0]*a[1],a[1]*b[1]));assert.deepEqual(sub(a,b),prior(a[0]*b[1]-b[0]*a[1],a[1]*b[1]));assert.deepEqual(mul(a,b),prior(a[0]*b[0],a[1]*b[1]));assert.deepEqual(div(a,b),prior(a[0]*b[1],a[1]*b[0]));}assert.throws(()=>rational(0n,0n));});

test('unreduced determinant range tests preserve exact segment intersections',()=>{
 function before(a,b,c,d){
  const dx=sub(b[0],a[0]),dy=sub(b[1],a[1]),ex=sub(d[0],c[0]),ey=sub(d[1],c[1]);
  const den=sub(mul(dx,ey),mul(dy,ex));if(!cmp(den,zero))return null;
  const ux=sub(c[0],a[0]),uy=sub(c[1],a[1]),t=div(sub(mul(ux,ey),mul(uy,ex)),den),u=div(sub(mul(ux,dy),mul(uy,dx)),den);
  if(cmp(t,zero)<0||cmp(t,one)>0||cmp(u,zero)<0||cmp(u,one)>0)return null;
  return[add(a[0],mul(t,dx)),add(a[1],mul(t,dy))];
 }
 let seed=123456789;const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
 const p=()=>Array.from({length:2},()=>rational(BigInt(rnd()%2001-1000),BigInt(rnd()%997+1)));
 let hits=0;for(let i=0;i<5000;i++){const x=p(),y=p(),z=p(),w=i%11===0?x:i%17===0?y:p();const expected=before(x,y,z,w);assert.deepEqual(intersection(x,y,z,w),expected);if(expected)hits++;}
 assert.equal(hits,1568);
});
