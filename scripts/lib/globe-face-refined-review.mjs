import {createHash} from 'node:crypto';
import {refineFaceMesh} from './globe-face-triangulation.mjs';
import {protectGlobeFace} from './globe-face-radial-protection.mjs';
const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const meshHash=(v,i)=>sha([Array.from(v),Array.from(i)]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
// These reviews authorize only an exact interior diagonal change in an existing
// per-LOD mesh. Coordinates, boundary edges, owners, and native triangles remain immutable.
function refineOriginalFaceMesh(source,lod){
  const mesh=refineFaceMesh(source.geometry,lod.maxEdgeDegrees),review=source.refinedDiagonalReview;
  if(!review)return mesh;
  const level=review.levels.find(r=>r.lod===lod.id&&r.maxEdgeDegrees===lod.maxEdgeDegrees);
  if(!level||source.asset.contentSha256!==review.sourceSha256||meshHash(mesh.vertices,mesh.indices)!==level.preimage)
    throw Error('Stale reviewed refined diagonal '+source.id+' '+lod.id);
  const v=mesh.vertices,indices=Uint32Array.from(mesh.indices);
  // Coordinate convention follows geographic right-handed unit-sphere orientation.
  const unit=k=>{const a=v[2*k]*Math.PI/180,b=v[2*k+1]*Math.PI/180;return [Math.cos(b)*Math.cos(a),Math.cos(b)*Math.sin(a),Math.sin(b)];};
  const orient=([a,b,c])=>cross(unit(a),unit(b)).reduce((s,x,j)=>s+x*unit(c)[j],0);
  const key=(a,b)=>Math.min(a,b)+','+Math.max(a,b);
  const edges=new Map(),adjust=([a,b,c],n)=>{for(const [x,y]of [[a,b],[b,c],[c,a]]){const k=key(x,y),m=(edges.get(k)??0)+n;if(m)edges.set(k,m);else edges.delete(k);}};
  for(let i=0;i<indices.length;i+=3)adjust(indices.slice(i,i+3),1);
  function directedBoundary(triangles){
    const e=new Map();
    for(const [a,b,c]of triangles)for(const [x,y]of [[a,b],[b,c],[c,a]]){const k=key(x,y),n=(e.get(k)??0)+(x<y?1:-1);if(n)e.set(k,n);else e.delete(k);}
    return JSON.stringify([...e].sort(([a],[b])=>a.localeCompare(b)));
  }
  function diagonal(ts){const [a,b]=ts.map(t=>new Set(t)),common=[...a].filter(i=>b.has(i));return common.length===2?key(...common):null;}
  for(const e of level.edits){
    const {first,second,before,after}=e;
    if(![first,second].every(i=>Number.isInteger(i)&&i>=0&&i<indices.length/3)||first===second||
      ![before,after].every(t=>Array.isArray(t)&&t.length===2&&t.every(q=>Array.isArray(q)&&q.length===3&&new Set(q).size===3&&q.every(i=>Number.isInteger(i)&&i>=0&&i<v.length/2))))
      throw Error('Invalid reviewed refined diagonal '+source.id);
    const actual=[Array.from(indices.slice(3*first,3*first+3)),Array.from(indices.slice(3*second,3*second+3))];
    const old=diagonal(before),next=diagonal(after),same=JSON.stringify([...new Set(before.flat())].sort((a,b)=>a-b))===JSON.stringify([...new Set(after.flat())].sort((a,b)=>a-b));
    if(JSON.stringify(actual)!==JSON.stringify(before)||!same||!old||!next||old===next||edges.get(old)!==2||edges.has(next)||
      directedBoundary(before)!==directedBoundary(after)||Math.min(...before.map(orient))>=-1e-16||Math.min(...after.map(orient))<=1e-16)
      throw Error('Unsafe reviewed refined diagonal '+source.id+' '+lod.id);
    before.forEach(t=>adjust(t,-1));after.forEach(t=>adjust(t,1));
    indices.set(after[0],3*first);indices.set(after[1],3*second);
  }
  if(meshHash(v,indices)!==level.postimage)throw Error('Stale refined diagonal output '+source.id);
  return{vertices:v,indices};
}

// Optional scoped generator check. Existing releases are intentionally inert
// until the explicit acceptance harness collects and reviews every hold.
export function refineReviewedFaceMesh(source,lod,{onRadialFoldHold}={}){
 const mesh=refineOriginalFaceMesh(source,lod);
 if(typeof onRadialFoldHold!=='function')return mesh;
 const reviewed=!!source.refinedDiagonalReview||!!(source.meshContentSha256&&
   source.meshContentSha256!==source.asset?.contentSha256);
 const result=protectGlobeFace(mesh,lod.maxEdgeDegrees,source.id,{reviewed});
 for(const hold of result.holds)onRadialFoldHold({...hold,lod:lod.id});
 return result.mesh;
}
