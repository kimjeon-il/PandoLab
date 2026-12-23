import {triangulateFace} from './globe-face-triangulation.mjs';
import {globeVector} from '../../src/rendering/globe-camera.js';
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2], unit=a=>{const n=Math.hypot(...a);return a.map(v=>v/n);};
const delta=(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const orient=(a,b,c)=>dot(a,cross(delta(b,a),delta(c,a)));
const pairs=(a,b,c)=>[[a,b],[b,c],[c,a]];
export function boundary(indices,n){
 const map=new Map();for(let i=0;i<indices.length;i+=3)for(const [a,b] of pairs(indices[i],indices[i+1],indices[i+2])){
   const k=Math.min(a,b)*n+Math.max(a,b), v=(map.get(k)??0)+(a<b?1:-1);if(v)map.set(k,v);else map.delete(k);
 }return map;
}
const rad=180/Math.PI;
export function refold(mesh,maxEdgeDegrees,id,{compactOutput=true,force=false,maxTriangles=Math.max(8192,mesh.indices.length/3*2)}={}){
 const {vertices:v,indices}=mesh,n=v.length/2, xyz=Array.from({length:n},(_,i)=>globeVector(v.subarray(2*i,2*i+2)));
 let bad=false;for(let i=0;i<indices.length;i+=3)if(orient(xyz[indices[i]],xyz[indices[i+1]],xyz[indices[i+2]])< -1e-16){bad=true;break;}
 if(!bad&&!force)return mesh;
 const outer=boundary(indices,n), ids=new Set();
 const edges=[...outer].map(([k,v])=>{if(Math.abs(v)!==1)throw Error('non-manifold '+id);const a=Math.floor(k/n),b=k%n;ids.add(a);ids.add(b);return v===1?[a,b]:[b,a];});
 const anchor=unit([...ids].reduce((s,i)=>s.map((v,k)=>v+xyz[i][k]),[0,0,0]));
 const east=unit(cross(Math.abs(anchor[2])>.7?[1,0,0]:[0,0,1],anchor)), north=cross(anchor,east);
 const toId=new Map(),pts=new Map();for(const i of ids){
  const p=xyz[i], d=dot(anchor,p);
  if(!(d>1e-6))throw Error('gnomonic horizon '+id);
  const xy=[dot(east,p)/d,dot(north,p)/d],key=xy.join(',');
  if(toId.has(key))throw Error('indistinguishable boundary vertices '+id);
  pts.set(i,{raw:xy,xy});toId.set(key,i);
 }
 const retri=triangulateFace(edges.map(e=>e.map(i=>pts.get(i))),id);
 const offset=Array.from({length:retri.vertices.length/2},(_,i)=>toId.get(retri.vertices.subarray(2*i,2*i+2).join(',')));
 const actual=Uint32Array.from(retri.indices,i=>offset[i]),test=boundary(actual,n);
 if(test.size!==outer.size||[...outer].some(([k,x])=>test.get(k)!==x))throw Error('changed boundary '+id);
 const max=4*Math.sin(maxEdgeDegrees*Math.PI/360)**2, coords=Array.from(v), mids=new Map(), ref=[];
 const resultBudget=()=>ref.length/3+mids.size;
 function split(a,b,c,depth=0){
  if(depth>64||resultBudget()>=maxTriangles)throw Error('spherical refinement budget '+id);
  const ds=pairs(a,b,c).map(([u,v])=>dot(delta(xyz[u],xyz[v]),delta(xyz[u],xyz[v]))),m=Math.max(...ds);
  if(m<=max*(1+1e-13)){if(orient(xyz[a],xyz[b],xyz[c])< -1e-16)throw Error('fold after retriangulation '+id);ref.push(a,b,c);return;}
  if(ds[1]===m)[a,b,c]=[b,c,a];else if(ds[2]===m)[a,b,c]=[c,a,b];
  const k=[Math.min(a,b),Math.max(a,b)].join(',');
  if(a<n&&b<n&&outer.has(Math.min(a,b)*n+Math.max(a,b)))throw Error('overlong fixed edge '+id);
  let mid=mids.get(k);if(mid===undefined){
   const p=unit(xyz[a].map((u,k)=>u+xyz[b][k])),lon=Math.atan2(p[1],p[0])*rad,lat=Math.atan2(p[2],Math.hypot(p[0],p[1]))*rad;
   mid=xyz.length;xyz.push(globeVector([lon,lat]));coords.push(lon,lat);mids.set(k,mid);
  }
  split(a,mid,c,depth+1);split(mid,b,c,depth+1);
 }
 for(let i=0;i<actual.length;i+=3)split(actual[i],actual[i+1],actual[i+2]);
 // Keep existing source (and prior reviewed) vertices byte-identical, while all
 // replacement interior subdivisions follow the same exact minor great circle.
 const out=Uint32Array.from(ref),result=boundary(out,xyz.length);
 if(result.size!==outer.size||[...outer].some(([k,x])=>result.get(Math.floor(k/n)*xyz.length+k%n)!==x))throw Error('changed refined boundary '+id);
 // Strip only unreferenced output-pool words. Retained coordinates are copied
 // verbatim and boundary identity is already checked in the stable old IDs.
 if(!compactOutput)return {vertices:Float64Array.from(coords),indices:out};
 const used=new Uint8Array(xyz.length), remap=new Uint32Array(xyz.length), compact=[];
 for(const i of out)used[i]=1;
 for(let i=0;i<used.length;i++)if(used[i]){remap[i]=compact.length/2;compact.push(coords[2*i],coords[2*i+1]);}
 for(let i=0;i<out.length;i++)out[i]=remap[out[i]];
 return {vertices:Float64Array.from(compact),indices:out};
}
