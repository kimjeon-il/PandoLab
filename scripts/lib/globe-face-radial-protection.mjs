import {refineFaceMesh} from './globe-face-triangulation.mjs';
import {localRefold} from './globe-face-spherical-cavity.mjs';
import {refold} from './globe-face-spherical-retriangulation.mjs';
import {writeGlobePosition} from '../../src/rendering/globe-mesh.js';
function det(a,b,c){
 const x=b[0]-a[0],y=b[1]-a[1],z=b[2]-a[2],u=c[0]-a[0],v=c[1]-a[1],w=c[2]-a[2];
 return a[0]*(y*w-z*v)+a[1]*(z*u-x*w)+a[2]*(x*v-y*u);
}
const budget=300_000;
function auditEncoded(mesh){
 const n=mesh.vertices.length/2, h=new Float32Array(3), l=new Float32Array(3);
 const positions=Array.from({length:n},(_,i)=>{
  writeGlobePosition(h,l,0,mesh.vertices[2*i],mesh.vertices[2*i+1]);return [h[0]+l[0],h[1]+l[1],h[2]+l[2]];
 });
 const negative=[],uncertain=[];
 for(let i=0;i<mesh.indices.length;i+=3){
  const [a,b,c]=[mesh.indices[i],mesh.indices[i+1],mesh.indices[i+2]].map(i=>positions[i]);
  const x=det(a,b,c),span=a.reduce((s,v,j)=>s+Math.abs(b[j]-v)+Math.abs(c[j]-v),0);
  const epsilon=8e-15*span+8e-29; // conservative high+low Float32 roundoff propagated to edge differences
  if(x< -epsilon)negative.push(i/3);
  else if(x<=epsilon)uncertain.push(i/3);
 }return {negative,uncertain};
}
export function protectGlobeFace(mesh,maxEdgeDegrees,id){
 const baseline=auditEncoded(mesh);
 const first=localRefold(mesh,maxEdgeDegrees,id,{encodedBad:baseline.negative});
 if(!first.holds.length){
  if(first.mesh===mesh){
   if(baseline.uncertain.length)return {mesh,mode:'hold',holds:[{id,reason:'encoded orientation below precision certificate',triangles:baseline.uncertain.length}]};
   return first;
  }
  const check=auditEncoded(first.mesh);
  if(!check.negative.length&&!check.uncertain.length)return {...first,mode:'local'};
 }
 if(mesh.indices.length/3>budget)return {mesh,mode:'hold',holds:[{id,reason:'whole-face fallback budget exceeded',prior:first.holds[0]?.reason}]};
 try{
  const fixed=refold(mesh,maxEdgeDegrees,id,{force:!!baseline.negative.length});
  const check=auditEncoded(fixed);
  if(fixed===mesh||check.negative.length||check.uncertain.length)throw Error('candidate fails encoded orientation certificate');
  return {mesh:fixed,mode:'whole',holds:[]};
 }catch(e){return {mesh,mode:'hold',holds:[{id,reason:e.message,prior:first.holds[0]?.reason}]};}
}

export function refineSourceFace(source,lod,{onRadialFoldHold}={}){
 const mesh=refineFaceMesh(source.geometry,lod.maxEdgeDegrees);
 if(typeof onRadialFoldHold!=='function')return mesh;
 const result=protectGlobeFace(mesh,lod.maxEdgeDegrees,source.id);
 for(const hold of result.holds)onRadialFoldHold({...hold,lod:lod.id});
 return result.mesh;
}
