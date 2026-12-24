import {exactAnalyticFraction} from './globe-analytic-source.mjs';

const abs=x=>x<0n?-x:x;
function gcd(a,b){a=abs(a);b=abs(b);while(b){const r=a%b;a=b;b=r;}return a||1n;}
function Q(n,d=1n){if(!d)throw Error('Zero denominator');if(d<0n){n=-n;d=-d;}const g=gcd(n,d);return [n/g,d/g];}
const zero=Q(0n),one=Q(1n),two=Q(2n),raw=x=>Q(...exactAnalyticFraction(x));
const add=(a,b)=>Q(a[0]*b[1]+b[0]*a[1],a[1]*b[1]);
const sub=(a,b)=>Q(a[0]*b[1]-b[0]*a[1],a[1]*b[1]);
const mul=(a,b)=>Q(a[0]*b[0],a[1]*b[1]);
const div=(a,b)=>Q(a[0]*b[1],a[1]*b[0]);
function cmp(a,b){const s=a[0]*b[1]-b[0]*a[1];return s<0n?-1:s>0n?1:0;}
const eq=(a,b)=>cmp(a,b)===0,min=(a,b)=>cmp(a,b)<=0?a:b,max=(a,b)=>cmp(a,b)>=0?a:b;
const str=a=>`${a[0]}/${a[1]}`,point=p=>p.map(raw),pkey=p=>p.map(str).join(',');
const peq=(a,b)=>eq(a[0],b[0])&&eq(a[1],b[1]);
const vsub=(a,b)=>[sub(a[0],b[0]),sub(a[1],b[1])];
const cross=(a,b)=>sub(mul(a[0],b[1]),mul(a[1],b[0]));
const mid=(a,b)=>div(add(a,b),two);
const xAt=(e,y)=>add(e.a[0],div(mul(sub(y,e.a[1]),sub(e.b[0],e.a[0])),sub(e.b[1],e.a[1])));
function properIntersection(e,f) {
  const a=e.a,b=e.b,c=f.a,d=f.b,u=vsub(b,a),v=vsub(d,c),den=cross(u,v);
  if(eq(den,zero))return null;
  const t=div(cross(vsub(c,a),v),den),s=div(cross(vsub(c,a),u),den);
  if(cmp(t,zero)<=0||cmp(t,one)>=0||cmp(s,zero)<=0||cmp(s,one)>=0)return null;
  return [add(a[0],mul(t,u[0])),add(a[1],mul(t,u[1]))];
}
const span=(e,k)=>[min(e.a[k],e.b[k]),max(e.a[k],e.b[k])];
function bounds(edges) {
  let r=null;
  for(const {a,b} of edges)for(const p of [a,b])
    r=r?[min(r[0],p[0]),min(r[1],p[1]),max(r[2],p[0]),max(r[3],p[1])]:[p[0],p[1],p[0],p[1]];
  return r;
}
function intersectsBox(a,b) {
  return cmp(a[0],b[2])<=0&&cmp(b[0],a[2])<=0&&cmp(a[1],b[3])<=0&&cmp(b[1],a[3])<=0;
}
function faceEdges(scope,face,day,tag) {
  const edges=[],balance=new Map();
  function bump(p,n){const k=pkey(p),v=(balance.get(k)??0)+n;if(v)balance.set(k,v);else balance.delete(k);}
  for(const arc of scope.arcs) {
    if(arc.left!==face&&arc.right!==face)continue;
    const edition=arc.variants?.find(v=>v.from<=day&&day<=v.to)??arc;
    const p=edition.points.map(point);
    for(let i=0;i+1<p.length;i++) {
      let a=p[i],b=p[i+1];
      if(arc.right===face)[a,b]=[b,a];
      if(peq(a,b))continue;
      bump(a,-1);bump(b,1);
      edges.push({a,b,arcId:arc.id,offset:i,tag});
    }
  }
  return {edges,balance};
}
function approximate(a) {
  const [n,d]=a;
  if(!n)return 0;
  const bit=abs(n).toString(2).length-d.toString(2).length,k=Math.max(0,60-bit);
  return Number((n<<BigInt(k))/d)*2**-k;
}

// Exact directed pair overlap of selected original native polygons.
// A bounded failure reports a hold, never a false zero.
export function auditAnalyticFacePair(scope,left,right,day,{maxIntersectionChecks=1000000}={}) {
  if(!Array.isArray(scope.arcs)||left===right)throw Error('Need two source faces');
  const a=faceEdges(scope,left,day,0),b=faceEdges(scope,right,day,1);
  const owners=scope.ownerHistories instanceof Map?scope.ownerHistories:new Map(scope.ownerHistories??[]);
  const owner=f=>owners.get(f)?.find(r=>r.from<=day&&day<=r.to)?.ids??[];
  const result={sourceDigest:scope.sourceDigest,faces:[left,right],day,owners:[owner(left),owner(right)],sourceOnly:true};
  if(!a.edges.length||!b.edges.length||a.balance.size||b.balance.size)
    return {...result,status:'hold',reason:'missing/open exact source ring',unbalanced:[a.balance.size,b.balance.size]};
  const A=bounds(a.edges),B=bounds(b.edges);
  const bb=[max(A[0],B[0]),max(A[1],B[1]),min(A[2],B[2]),min(A[3],B[3])];
  if(cmp(bb[0],bb[2])>=0||cmp(bb[1],bb[3])>=0)
    return {...result,status:'clear',exactOverlapDegrees2:'0/1',properIntersections:0,cells:0};
  // Preserve the distant westward ray crossings; only arrangement-critical
  // edges intersecting the rectangle need pairwise intersection tests.
  const ray=[...a.edges,...b.edges].filter(e=>cmp(span(e,1)[1],bb[1])>=0&&cmp(span(e,1)[0],bb[3])<=0&&cmp(span(e,0)[0],bb[2])<=0);
  const local=ray.filter(e=>cmp(span(e,0)[1],bb[0])>=0);
  const ys=new Map([[str(bb[1]),bb[1]],[str(bb[3]),bb[3]]]);
  const addY=y=>{if(cmp(y,bb[1])>=0&&cmp(y,bb[3])<=0)ys.set(str(y),y);};
  for(const edge of local) {
    for(const p of [edge.a,edge.b])addY(p[1]);
    const dx=sub(edge.b[0],edge.a[0]);
    if(!eq(dx,zero))for(const x of [bb[0],bb[2]]) {
      const t=div(sub(x,edge.a[0]),dx);
      if(cmp(t,zero)>0&&cmp(t,one)<0)addY(add(edge.a[1],mul(t,sub(edge.b[1],edge.a[1]))));
    }
  }
  let checks=0,proper=0;
  const crossings=[];
  for(let i=0;i<local.length;i++)for(let j=i+1;j<local.length;j++) {
    if(++checks>maxIntersectionChecks)return {...result,status:'hold',reason:'exact arrangement intersection budget reached',checks};
    const e=local[i],f=local[j];
    if(!intersectsBox(bounds([e]),bounds([f])))continue;
    const p=properIntersection(e,f);
    if(!p||cmp(p[0],bb[0])<0||cmp(p[0],bb[2])>0||cmp(p[1],bb[1])<0||cmp(p[1],bb[3])>0)continue;
    addY(p[1]);
    if(e.tag!==f.tag){proper++;crossings.push({leftArc:e.arcId,rightArc:f.arcId,point:p.map(str)});}
  }
  const cuts=[...ys.values()].sort(cmp);
  let area=zero,cells=0,witness=null,nonunit=0;
  for(let j=0;j+1<cuts.length;j++) {
    const lo=cuts[j],hi=cuts[j+1],y=mid(lo,hi);
    if(eq(lo,hi))continue;
    const xs=new Map();
    function at(x,edge){const k=str(x),r=xs.get(k)??{x,edges:[]};r.edges.push(edge);xs.set(k,r);}
    for(const e of ray)if(cmp(min(e.a[1],e.b[1]),y)<0&&cmp(y,max(e.a[1],e.b[1]))<0)at(xAt(e,y),e);
    const vertical=x=>({a:[x,lo],b:[x,hi],tag:-1});
    at(bb[0],vertical(bb[0]));at(bb[2],vertical(bb[2]));
    const xx=[...xs.values()].sort((a,b)=>cmp(a.x,b.x)),w=[0,0];
    for(let i=0;i<xx.length;i++) {
      const r=xx[i];
      for(const e of r.edges)if(e.tag>=0)w[e.tag]+=cmp(e.a[1],e.b[1])>0?1:-1;
      const n=xx[i+1];
      if(!n||cmp(r.x,bb[0])<0||cmp(n.x,bb[2])>0||eq(r.x,n.x))continue;
      if(w.some(x=>x!==0&&x!==1))nonunit++;
      if(w[0]>0&&w[1]>0) {
        const le=r.edges[0],re=n.edges[0];
        const width0=sub(xAt(re,lo),xAt(le,lo)),width1=sub(xAt(re,hi),xAt(le,hi));
        const cell=div(mul(sub(hi,lo),add(width0,width1)),two);
        if(cmp(cell,zero)<0)return {...result,status:'hold',reason:'negative exact arrangement cell'};
        area=add(area,cell);cells++;witness??=[str(mid(r.x,n.x)),str(y)];
      }
    }
  }
  return {...result,status:nonunit?'hold':eq(area,zero)?'clear':'overlap',reason:nonunit?'non-unit source winding':undefined,
    exactOverlapDegrees2:str(area),approxOverlapDegrees2:approximate(area),properIntersections:proper,
    intersectionPoints:crossings,cells,nonunit,witness,checks};
}
