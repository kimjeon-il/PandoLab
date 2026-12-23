import {globeVector} from '../../src/rendering/globe-camera.js';
import {boundary,refold} from './globe-face-spherical-retriangulation.mjs';
function determinant(a,b,c){const ux=b[0]-a[0],uy=b[1]-a[1],uz=b[2]-a[2],wx=c[0]-a[0],wy=c[1]-a[1],wz=c[2]-a[2];return a[0]*(uy*wz-uz*wy)+a[1]*(uz*wx-ux*wz)+a[2]*(ux*wy-uy*wx);}
export function localRefold(source,maxEdgeDegrees,id,{reviewed=false,maxSteps=5,maxCavityTriangles=4096,encodedBad=[]}={}){
 const {vertices:v,indices}=source,n=v.length/2;
 const xyz=Array.from({length:n},(_,i)=>globeVector(v.subarray(2*i,2*i+2)));
 const bad=new Set(),triCount=indices.length/3;
 for(let t=0;t<triCount;t++)if(determinant(xyz[indices[3*t]],xyz[indices[3*t+1]],xyz[indices[3*t+2]])< -1e-16)bad.add(t);
 for(const i of encodedBad)bad.add(i);
 if(!bad.size)return {mesh:source,holds:[],changedTriangles:0};
 if(reviewed)return {mesh:source,holds:[{id,reason:'reviewed-postimage-must-remain-exact',triangles:bad.size}],changedTriangles:0};
 const edges=new Map(),key=(a,b)=>Math.min(a,b)*n+Math.max(a,b);
 const adj=Array.from({length:triCount},()=>[]);
 for(let t=0;t<triCount;t++)for(let i=0;i<3;i++){
  const k=key(indices[3*t+i],indices[3*t+(i+1)%3]),u=edges.get(k);
  if(u!==undefined){adj[t].push(u);adj[u].push(t);}else edges.set(k,t);
 }
 const holds=[],removed=new Set(),pieces=[],append=[];
 for(const seed of bad){
  if(removed.has(seed))continue;
  const group=new Set([seed]);let error='cavity-budget-exhausted';
  for(let step=0;step<=maxSteps;step++){
   if(group.size>maxCavityTriangles)break;
   try{
    const oldIds=[...new Set([...group].flatMap(t=>Array.from(indices.subarray(3*t,3*t+3))))],
      toLocal=new Map(oldIds.map((id,i)=>[id,i])), vertices=Float64Array.from(oldIds.flatMap(i=>[v[2*i],v[2*i+1]]));
    const localIndices=Uint32Array.from([...group].flatMap(t=>Array.from(indices.subarray(3*t,3*t+3),i=>toLocal.get(i))));
    const fix=refold({vertices,indices:localIndices},maxEdgeDegrees,id,{compactOutput:false,force:true});
    for(let i=vertices.length;i<fix.vertices.length;i+=2){oldIds.push(n+append.length/2);append.push(fix.vertices[i],fix.vertices[i+1]);}
    pieces.push(Uint32Array.from(fix.indices,i=>oldIds[i]));for(const t of group)removed.add(t);
    error=null; break;
   }catch(e){error=e.message;}
   const before=group.size;for(const t of [...group])for(const u of adj[t])if(!removed.has(u))group.add(u);
   if(before===group.size)break;
  }
  if(error){holds.push({id,triangle:seed,reason:error});break;}
 }
 // A hold retains the entire face's previously published geometry and a
 // machine-readable diagnostic; never silently output a partial fix.
 if(holds.length)return {mesh:source,holds,changedTriangles:0};
 const vi=Float64Array.from([...v,...append]),ix=new Uint32Array((triCount-removed.size)*3+pieces.reduce((a,p)=>a+p.length,0));
 let at=0;for(let t=0;t<triCount;t++)if(!removed.has(t)){ix.set(indices.subarray(3*t,3*t+3),at);at+=3;}
 for(const q of pieces){ix.set(q,at);at+=q.length;}
 const b0=boundary(indices,n),b1=boundary(ix,vi.length/2);
 if(b0.size!==b1.size||[...b0].some(([k,v])=>b1.get(Math.floor(k/n)*(vi.length/2)+k%n)!==v))
   return {mesh:source,holds:[{id,reason:'changed-global-boundary'}],changedTriangles:0};
 return {mesh:{vertices:vi,indices:ix},holds:[],changedTriangles:removed.size};
}
