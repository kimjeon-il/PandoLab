import {createHash} from 'node:crypto';
import {GLOBE_LODS} from '../../src/rendering/globe-lod.js';
import {refineReviewedFaceMesh} from './globe-face-refined-review.mjs';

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
   if(!Number.isSafeInteger(r.face)||byFace.has(r.face)||typeof r.owner!=='string'||!r.owner||!data.owners.has(r.face)||
      ![r.ownerHistorySha256,r.sourceSha256,r.meshSourceSha256].every(isSha)||!Array.isArray(r.levels)||r.levels.length!==GLOBE_LODS.length||
      GLOBE_LODS.some((l,i)=>r.levels[i].id!==l.id||r.levels[i].maxEdgeDegrees!==l.maxEdgeDegrees||![r.levels[i].before,r.levels[i].after].every(isSha)))fail(id,'invalid or duplicate face/LOD descriptor');
   if(sha(data.owners.get(r.face))!==r.ownerHistorySha256)fail(id,'owner history digest changed');
   byFace.set(r.face,rule);
  }
 }
 const compiled=new WeakMap();
 function select(face,day){
  const rule=byFace.get(face);
  if(!rule||day<rule.start||day>rule.end)return null;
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
     const after=refineReviewedFaceMesh(s,lod,{onRadialFoldHold:h=>fail(rule.id,h.reason)});
     if(digest(after)!==r.levels[i].after)fail(rule.id,'refined postimage changed');
     return after;
    });
    if(r.levels.some(l=>l.before!==l.after))both.set(r.face,{key:sha([rule.id,rule.start,rule.end,r.levels]),levels:all});
   }
   compiled.set(rule,both);
  }
  return compiled.get(rule).get(face)??null;
 }
 return {faces:new Set(byFace.keys()),select};
}
