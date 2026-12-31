import {validateBuiltinReadIndex} from '../data/builtin-country-files.js';
import {validateRegionalOwners} from '../document/territorial-affiliation.js';
import {rat,cmp} from './globe-analytic-rational.js';

const START='0001-01-01',END='9999-12-31';
const min=(a,b)=>a<b?a:b,max=(a,b)=>a>b?a:b;
const cloneRef=ref=>({id:ref.id,version:ref.version});
const overlaps=(a,b)=>a.from<=b.to&&b.from<=a.to;
function intersection(...rows){
  const from=rows.reduce((v,r)=>max(v,r.from),START),to=rows.reduce((v,r)=>min(v,r.to),END);
  return from<=to?{from,to}:null;
}
function exactDay(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<START||value>END)throw Error('Invalid exact positive source date '+value);
  const date=new Date(value+'T00:00:00Z');
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value)throw Error('Invalid exact positive source date '+value);
  return value;
}
// The archive uses positive civil-date endpoints. Expand an explicitly
// recorded year/month to its existing interval bounds; this is not an
// effective-date inference or historical reconstruction.
export function analyticHierarchyDateBound(value,end=false){
  if(value===null||value===undefined)return end?END:START;
  if(typeof value!=='string')throw Error('Invalid hierarchy date');
  if(/^\d{4}$/.test(value))return exactDay(value+(end?'-12-31':'-01-01'));
  if(/^\d{4}-\d{2}$/.test(value)){
    const first=exactDay(value+'-01');if(!end)return first;
    const next=new Date(first+'T00:00:00Z');next.setUTCMonth(next.getUTCMonth()+1);next.setUTCDate(0);
    return exactDay(next.toISOString().slice(0,10));
  }
  return exactDay(value);
}
function dayShift(day,n){
  if(day===END&&n>0||day===START&&n<0)return null;
  const value=new Date(exactDay(day)+'T00:00:00Z');value.setUTCDate(value.getUTCDate()+n);
  return exactDay(value.toISOString().slice(0,10));
}
function interval(row,bound){
  const from=bound(row.validFrom,false),to=bound(row.validTo,true);exactDay(from);exactDay(to);
  if(from>to)throw Error('Reversed hierarchy interval '+row.id);return{from,to};
}
function disjoint(rows,label){
  const ordered=[...rows].sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to));
  if(ordered.some((r,i)=>i&&ordered[i-1].to>=r.from))throw Error('Overlapping '+label);
  return ordered;
}
function groupRecords(rows,bound,known,label){
  const group=new Map();
  for(const r of rows){
    const id=r.objectRef?.id;if(r.objectRef?.domain!=='territorial'||!known.has(id))throw Error('Unknown '+label+' object');
    const list=group.get(id)??[];list.push({...r,...interval(r,bound)});group.set(id,list);
  }
  for(const [id,list]of group)group.set(id,disjoint(list,label+' '+id));
  return group;
}
function subtract(row,cuts){
  const parts=[];let from=row.from;
  for(const cut of cuts){
    if(cut.to<from||cut.from>row.to)continue;
    if(from<cut.from)parts.push({...row,from,to:dayShift(cut.from,-1)});
    if(cut.to>=row.to)return parts;
    from=dayShift(cut.to,1);
  }
  parts.push({...row,from});return parts;
}
const cmpRaw=(a,b)=>typeof a==='number'&&typeof b==='number'?(a<b?-1:a>b?1:0):cmp(rat(a),rat(b));
function checkedRaw(value){if(typeof value==='number'){if(!Number.isFinite(value))throw Error('nonfinite source coordinate');}else rat(value);}
function sourceBounds(points){
  let box=null;
  for(const p of points){
    if(!Array.isArray(p)||p.length!==2)throw Error('Invalid hierarchy source point');
    checkedRaw(p[0]);checkedRaw(p[1]);
    if(!box)box=[p[0],p[1],p[0],p[1]];
    else{
      if(cmpRaw(p[0],box[0])<0)box[0]=p[0];if(cmpRaw(p[1],box[1])<0)box[1]=p[1];
      if(cmpRaw(p[0],box[2])>0)box[2]=p[0];if(cmpRaw(p[1],box[3])>0)box[3]=p[1];
    }
  }
  if(!box)throw Error('Empty hierarchy source arc');
  return box;
}
function mergeBounds(a,b){
  if(!a)return [...b];
  for(let i=0;i<4;i++){const v=cmpRaw(b[i],a[i]);if(i<2?v<0:v>0)a[i]=b[i];}
  return a;
}
const positiveBox=b=>b&&cmpRaw(b[0],b[2])<0&&cmpRaw(b[1],b[3])<0;
// Every selected edition changes only at these exact boundaries. Cache the
// face's source-only box once per epoch, never an owner or hierarchy decision.
function faceEpochBounds(faceArcs){
  const days=new Set([START]);
  for(const arc of faceArcs.values())for(const v of arc.variants){days.add(v.from);const following=dayShift(v.to,1);if(following)days.add(following);}
  const ordered=[...days].sort(),boxes=new Map();
  function at(day){
    let lo=0,hi=ordered.length;
    while(lo+1<hi){const mid=(lo+hi)>>1;if(ordered[mid]<=day)lo=mid;else hi=mid;}
    const epoch=ordered[lo];if(boxes.has(epoch))return boxes.get(epoch);
    let box=null;
    for(const a of faceArcs.values()){
      const selected=a.variants.find(v=>v.from<=epoch&&epoch<=v.to);
      const key=selected?JSON.stringify([selected.sourceSha256,selected.from,selected.to]):JSON.stringify([a.base,null,null]);
      const bounds=a.bounds.get(key);if(bounds)box=mergeBounds(box,bounds);
    }
    boxes.set(epoch,box);return box;
  }
  return {ordered,at};
}
function scopeBounds(epochs,scope,projectedDay=null){
  const sorted=[scope.from,...epochs.ordered.filter(d=>scope.from<d&&d<=scope.to)],result=[];
  if(projectedDay!==null){if(projectedDay<scope.from||projectedDay>scope.to)return result;let lo=0,hi=sorted.length;while(lo+1<hi){const mid=(lo+hi)>>1;if(sorted[mid]<=projectedDay)lo=mid;else hi=mid;}const from=sorted[lo],to=lo+1<sorted.length?dayShift(sorted[lo+1],-1):scope.to,box=epochs.at(from);return positiveBox(box)?[{...scope,from,to,bbox:[...box]}]:result;}
  for(let i=0;i<sorted.length;i++){
    const from=sorted[i],to=i+1<sorted.length?dayShift(sorted[i+1],-1):scope.to,box=epochs.at(from);
    if(positiveBox(box))result.push({...scope,from,to,bbox:[...box]});
  }
  return result;
}
function initializeArcBounds(source,wanted,storeWanted=wanted){
  const editions=source.arcEditions instanceof Map?source.arcEditions:new Map(source.arcEditions??[]);
  const faceArcs=new Map();
  for(const row of source.segments??[]){
    const faces=[row.left,row.right].filter(f=>wanted.has(f));if(!faces.length)continue;
    const e=editions.get(row.arcId);if(!e)throw Error('Missing hierarchy source arc edition');
    const variants=disjoint((e.variants??[]).map(v=>({sourceSha256:v.sourceSha256,from:exactDay(v.from),to:exactDay(v.to)})),'arc edition '+row.arcId);
    const from=row.from??null,to=row.to??null,variant=variants.find(v=>v.sourceSha256===row.sourceSha256&&v.from===from&&v.to===to);
    if(!variant&&!(from===null&&to===null&&row.sourceSha256===e.base))throw Error('Unlisted hierarchy source arc edition');
    const storedFaces=faces.filter(f=>storeWanted.has(f));
    // Preserve all prior source structural validation, including inactive
    // editions and raw rational values. No inactive bbox allocation/merge.
    if(!storedFaces.length){if(!row.points.length)throw Error('Empty hierarchy source arc');for(const p of row.points){if(!Array.isArray(p)||p.length!==2)throw Error('Invalid hierarchy source point');checkedRaw(p[0]);checkedRaw(p[1]);}for(const f of faces)if(!faceArcs.has(f))faceArcs.set(f,new Map());continue;}
    const key=JSON.stringify([row.sourceSha256,from,to]),box=sourceBounds(row.points);
    for(const f of faces){
      const arcs=faceArcs.get(f)??new Map();faceArcs.set(f,arcs);if(!storeWanted.has(f))continue;
      const a=arcs.get(row.arcId)??{base:e.base,variants,bounds:new Map()};
      a.bounds.set(key,mergeBounds(a.bounds.get(key),box));arcs.set(row.arcId,a);
    }
  }
  return faceArcs;
}
/** Build only the geographic scopes that have recorded temporal authority.
 * Native face histories use legacy runtime IDs; do not map them to a
 * country lineage or a different regime. The compiler validates actual
 * winding and terminal ownership independently of this bbox scope. */
export function buildAnalyticHierarchy(index,source,options){
 return prepareAnalyticHierarchy(index,options).resolve(source);
}
export function prepareAnalyticHierarchy(index,{dateBound=analyticHierarchyDateBound,projectedDay=null}={}){
  if(projectedDay!==null)exactDay(projectedDay);
  const read=validateBuiltinReadIndex(index),known=new Map(read.identities.map(r=>[r.id,r]));
  const lifetimes=groupRecords(read.records.lifetimes,dateBound,known,'lifetime');
  const geometries=groupRecords(read.records.geometryBindings,dateBound,known,'geometry binding');
  const parents=groupRecords(read.records.parentRelations,dateBound,known,'parent relation');
  const presence=new Map();
  for(const id of known.keys()){
    const spans=[];
    for(const a of lifetimes.get(id)??[])for(const b of geometries.get(id)??[]){
      const p=intersection(a,b);if(p)spans.push({...p,geometryRef:cloneRef(b.geometryRef),bindingId:b.id,lifetimeId:a.id});
    }
    presence.set(id,disjoint(spans,'active geometry presence '+id));
  }
  const allRelations=new Map(),regionalOwners=new Map();
  for(const [id,identity]of known){
    const occupations=disjoint((identity.properties.metadata?.occupationHistory??[]).map(o=>{
      validateRegionalOwners(o);
      if(o.regionalOwners?.length){
        const regions=regionalOwners.get(id)??[];
        regions.push(...o.regionalOwners);
        regionalOwners.set(id,regions);
      }
      for(const region of o.regionalOwners??[])if(!known.has(region.territorialOwnerId)||region.territorialOwnerId===id)
        throw Error('Unknown regional occupation identity '+id);
      if(!['wartime','postwar','transition'].includes(o.phase)||typeof o.sourceId!=='string'||!o.sourceId)throw Error('Invalid occupation evidence '+id);
      if(o.territorialOwnerId!=null&&!known.has(o.territorialOwnerId)||o.occupierId!=null&&!known.has(o.occupierId))throw Error('Unknown occupation identity '+id);
      return {...o,...interval(o,dateBound)};
    }),'occupation evidence '+id);
    const candidates=[];
    for(const row of parents.get(id)??[]){
      if(!['explicit','partition'].includes(row.coverageMode))throw Error('Unknown territorial coverage mode');
      if(row.coverageMode!=='explicit'||!row.parentId||row.parentId===id)continue;
      for(const part of subtract(row,occupations))candidates.push({...part,sourceId:row.id,presentation:'territorial-parent'});
    }
    for(const o of occupations){
      // Postwar military administration without a known territorial owner
      // does not authorize any overlap. The occupier is never the substitute.
      if(o.phase==='postwar'||!o.territorialOwnerId||o.territorialOwnerId===id||o.territorialOwnerId===o.occupierId)continue;
      candidates.push({objectRef:{domain:'territorial',id},parentId:o.territorialOwnerId,coverageMode:'explicit',from:o.from,to:o.to,
        presentation:'occupation',occupationPhase:o.phase,occupierId:o.occupierId??null,sourceId:o.sourceId});
    }
    const allowed=[];
    for(const r of disjoint(candidates,'effective hierarchy '+id))for(const c of presence.get(id)??[])for(const p of presence.get(r.parentId)??[]){
      const t=intersection(r,c,p);if(!t)continue;
      allowed.push({...t,id:r.sourceId+'@'+t.from+'..'+t.to,objectRef:{domain:'territorial',id},parentId:r.parentId,coverageMode:'explicit',
        validFrom:t.from,validTo:t.to,presentation:r.presentation,sourceId:r.sourceId,
        ...(r.presentation==='occupation'?{occupationPhase:r.occupationPhase,occupierId:r.occupierId}:{}),
        childGeometryRef:c.geometryRef,parentGeometryRef:p.geometryRef,childBindingId:c.bindingId,parentBindingId:p.bindingId});
    }
    if(allowed.length)allRelations.set(id,disjoint(allowed,'bound hierarchy '+id));
  }
  function dependencies(ids){
    return ids.map(id=>{
      if(!known.has(id))throw Error('Unknown source owner ID');
      const rows=allRelations.get(id)??[];
      return [id,rows.filter(r=>!projectedDay||r.from<=projectedDay&&projectedDay<=r.to).map(r=>[r.id,r.parentId,r.coverageMode])];
    });
  }
  return {resolve,dependencies};
  function resolve(source){
  if(!Array.isArray(source?.segments)||!(source.ownerHistories instanceof Map))throw Error('Verified band source required');
  const candidates=new Map(),wanted=new Set();
  for(const [face,rows]of source.ownerHistories){
    if(!Number.isSafeInteger(face)||face<=0||!Array.isArray(rows))throw Error('Invalid hierarchy source owner history');
    const history=disjoint(rows.map(r=>{
      if(!Array.isArray(r.ids)||r.ids.some(id=>!known.has(id)))throw Error('Unknown source owner ID');
      const from=exactDay(r.from),to=exactDay(r.to??END);if(from>to)throw Error('Reversed source owner interval');
      return {...r,from,to};
    }),'native owner '+face);
    for(const own of history){
      const id=own.ids.at(-1);
      for(const r of allRelations.get(id)??[]){
        const t=intersection(own,r);if(!t)continue;
        // A regional owner is already in the signed chain on its own faces.
        // Scope the default owner's authority only outside that intersection.
        if(r.presentation==='occupation'&&own.ids.length>1&&regionalOwners.has(id)){
          const matches=regionalOwners.get(id).filter(v=>own.ids.includes(v.territorialOwnerId)&&v.validFrom<=t.to&&t.from<=v.validTo);
          if(matches.length>1)throw Error('Conflicting regional occupation on face '+face);
          if(matches.length){
            if(matches[0].validFrom>t.from||matches[0].validTo<t.to)
              throw Error('Split ownership at regional occupation change '+face);
            continue;
          }
        }
        const parts=candidates.get(face)??[];
        parts.push({...t,face,childId:id,parentId:r.parentId,relationId:r.id,childGeometryRef:r.childGeometryRef,parentGeometryRef:r.parentGeometryRef,
          childBindingId:r.childBindingId,parentBindingId:r.parentBindingId});
        candidates.set(face,parts);wanted.add(face);
      }
    }
  }
  const storeWanted=projectedDay===null?wanted:new Set([...candidates].filter(([,parts])=>parts.some(p=>p.from<=projectedDay&&projectedDay<=p.to)).map(([face])=>face));
  const faceArcs=initializeArcBounds(source,wanted,storeWanted),scopes=[],usedRelations=new Set();
  for(const [face,parts]of candidates){
    const arcs=faceArcs.get(face);if(!arcs)continue;const ordered=disjoint(parts,'face hierarchy '+face),selected=projectedDay===null?ordered:ordered.filter(p=>p.from<=projectedDay&&projectedDay<=p.to);if(!selected.length)continue;const epochs=faceEpochBounds(arcs);
    for(const part of selected)for(const scope of scopeBounds(epochs,part,projectedDay)){
      scopes.push(scope);usedRelations.add(scope.relationId);
    }
  }
  const relations=[...allRelations.values()].flat().filter(r=>usedRelations.has(r.id)).sort((a,b)=>a.objectRef.id.localeCompare(b.objectRef.id)||a.from.localeCompare(b.from)||a.parentId.localeCompare(b.parentId));
  scopes.sort((a,b)=>a.face-b.face||a.from.localeCompare(b.from)||a.parentId.localeCompare(b.parentId));
  return {relations,scopes,owners:source.ownerHistories,...(projectedDay===null?{}:{projectedDay})};
  }
}
