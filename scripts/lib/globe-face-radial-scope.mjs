import {createHash} from 'node:crypto';
import {GLOBE_LODS} from '../../src/rendering/globe-lod.js';
import {refineReviewedFaceMesh} from './globe-face-refined-review.mjs';
import {protectGlobeFace} from './globe-face-radial-protection.mjs';

const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const digest=m=>sha([Array.from(m.vertices),Array.from(m.indices)]);
const isSha=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const isDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s);
function fail(item,detail){throw Error('Rejected scoped globe radial repair '+item+': '+detail);}

export function createGlobeRadialScope(data,spec){
 if(spec?.schemaVersion!==1||!isSha(spec.arcRevision)||spec.arcRevision!==data.arcRevision||
   !Array.isArray(spec.rules)||!spec.rules.length)fail('manifest','stale or missing topology revision');
 const byFace=new Map(),ids=new Set();
 for(const rule of spec.rules){
  const {id,start,end,faces}=rule;
  if(typeof id!=='string'||!id.length||ids.has(id)||!isDate(start)||!isDate(end)||start>end||
     !Array.isArray(faces)||faces.length!==2||faces[0].face===faces[1].face)fail(id,'invalid pair');
  ids.add(id);
  for(const r of faces){
   if(!Number.isSafeInteger(r.face)||typeof r.owner!=='string'||!r.owner||!data.owners.has(r.face)||
      ![r.ownerHistorySha256,r.sourceSha256,r.meshSourceSha256].every(isSha)||!Array.isArray(r.levels)||r.levels.length!==GLOBE_LODS.length||
      GLOBE_LODS.some((l,i)=>r.levels[i].id!==l.id||r.levels[i].maxEdgeDegrees!==l.maxEdgeDegrees||![r.levels[i].before,r.levels[i].after].every(isSha)))fail(id,'invalid or duplicate face/LOD descriptor');
   if(sha(data.owners.get(r.face))!==r.ownerHistorySha256)fail(id,'owner history digest changed');
   if(r.reviewedLocal!==undefined&&r.reviewedLocal!==true)fail(id,'invalid reviewed-local scope');
   if(r.reviewedLocal&&!r.levels.every(l=>Array.isArray(l.preserveIndices)&&l.preserveIndices.length&&l.preserveIndices.every((v,i)=>Number.isSafeInteger(v)&&v>=0&&(!i||v>l.preserveIndices[i-1]))))fail(id,'invalid protected triangle indices');
   const prior=byFace.get(r.face)??[];
   for(const p of prior)if(p.start<=rule.end&&rule.start<=p.end&&sha(p.faces.find(f=>f.face===r.face))!==sha(r))fail(id,'conflicting overlapping face certificates');
   byFace.set(r.face,[...prior,rule]);
  }
 }
 const compiled=new WeakMap();
 function selectRule(rule,face,day){
  const contexts=rule.faces.map(r=>{
   const owner=data.owners.get(r.face).find(h=>h.from<=day&&day<=h.to);
   if(owner?.ids.length!==1||owner.ids[0]!==r.owner)fail(rule.id,'active owner changed');
   const base=data.feature(r.face,day),s=data.sharedFeature?data.sharedFeature(r.face,day,base):base;
   if(s.asset.contentSha256!==r.sourceSha256||s.meshContentSha256!==r.meshSourceSha256)fail(rule.id,'source mesh digest changed');
   return [r,s];
  });
  if(!compiled.has(rule)){
   const both=new Map();
   for(const [r,s] of contexts){

    const all=GLOBE_LODS.map((lod,i)=>{
     const before=refineReviewedFaceMesh(s,lod);
     if(digest(before)!==r.levels[i].before)fail(rule.id,'refined preimage changed');
     let after;
     if(r.reviewedLocal){
      if(!s.refinedDiagonalReview&&s.meshContentSha256===s.asset.contentSha256)fail(rule.id,'reviewed scope lost prior review');
      const result=protectGlobeFace(before,lod.maxEdgeDegrees,s.id);
      if(result.holds.length||result.mode==='whole'||!Buffer.from(result.mesh.vertices.buffer).equals(Buffer.from(before.vertices.buffer)))fail(rule.id,'unsafe reviewed-local repair');
      after=result.mesh;
      // Keep each explicitly certified old triangle, with all its original
      // vertex coordinates and indices. The complete pre/post mesh fingerprints
      // also authenticate every changed interior triangle.
      const tri=(m,i)=>Array.from(m.indices.subarray(3*i,3*i+3)).sort((a,b)=>a-b).join(',');
      const actual=new Set(Array.from({length:after.indices.length/3},(_,i)=>tri(after,i)));
      if(r.levels[i].preserveIndices.some(t=>t>=before.indices.length/3||!actual.has(tri(before,t))))fail(rule.id,'protected reviewed triangle changed');
     }else after=refineReviewedFaceMesh(s,lod,{onRadialFoldHold:h=>fail(rule.id,h.reason)});
     if(digest(after)!==r.levels[i].after)fail(rule.id,'refined postimage changed');
     return after;
    });
    if(r.levels.some(l=>l.before!==l.after))both.set(r.face,{key:sha(r),levels:all});
   }
   compiled.set(rule,both);
  }
  return compiled.get(rule).get(face)??null;
 }
 function select(face,day){
  const active=(byFace.get(face)??[]).filter(r=>r.start<=day&&day<=r.end);
  const outputs=active.map(rule=>selectRule(rule,face,day));
  if(outputs.some(o=>o?.key!==outputs[0]?.key))fail('manifest','conflicting face variants');
  return outputs[0]??null;
 }
 return {faces:new Set(byFace.keys()),select};
}
