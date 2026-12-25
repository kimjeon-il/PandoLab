import {createHash}from'node:crypto';
import {rat,cmp}from'../../src/rendering/globe-analytic-rational.js';
import {planHistoricVectorRoleEpochsMemoized}from'./globe-analytic-role-epochs.mjs';
const sha=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex'),validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const active=(r,d)=>(r.from??r.validFrom??'0001-01-01')<=d&&d<=(r.to??r.validTo??'9999-12-31'),shift=(d,n)=>{const t=new Date(d+'T00:00:00Z');t.setUTCDate(t.getUTCDate()+n);return t.toISOString().slice(0,10);};
// Certified signed incidence guarantees zero winding west/east of every
// face's full longitude envelope in this band. The envelope includes every
// original edition; any intersecting arc/face is conservatively relevant.
// This is only a candidate filter: actual keys still come from the exact
// arrangement compiler, never from a rounded bbox or a new geometry.
export function planHistoricVectorRoleEpochsSpatial(options){
 const {source,compiler,addresses,from,to,progress=()=>{}}=options;
 if(!source.closedPlanarVerified||!Array.isArray(source.segments)||source.projectedDay||source.physicalUnion||from===to||addresses.length<2)return planHistoricVectorRoleEpochsMemoized(options);
 if(!validDay(from)||!validDay(to)||from>to||addresses.some(a=>a.depth!==-4||!Number.isInteger(a.x)||a.x<0||a.x>=90||a.y!==addresses[0].y))throw Error('Invalid spatial history band');
 const faceBounds=new Map(),arcFaces=new Map(),arcs=new Map(source.arcEditions),points=new Map(),ownerRows=[...source.ownerHistories],scopes=source.hierarchy?.scopes??[],relations=source.hierarchy?.relations??[];
 function expand(face,lo,hi){if(!face)return;const b=faceBounds.get(face);if(!b)faceBounds.set(face,[lo,hi]);else{if(cmp(lo,b[0])<0)b[0]=lo;if(cmp(hi,b[1])>0)b[1]=hi;}}
 for(const row of source.segments){let lo=null,hi=null;for(const p of row.points){const x=p[0];let r=points.get(x);if(!r){r=rat(x);points.set(x,r);}if(!lo||cmp(r,lo)<0)lo=r;if(!hi||cmp(r,hi)>0)hi=r;}
  if(!lo||!hi)throw Error('Empty certified source range');expand(row.left,lo,hi);expand(row.right,lo,hi);
  let fs=arcFaces.get(row.arcId);if(!fs){fs=new Set();arcFaces.set(row.arcId,fs);}if(row.left)fs.add(row.left);if(row.right)fs.add(row.right);
 }
 points.clear();
 const inRoot=(face,r)=>{const b=faceBounds.get(face);return !b||cmp(b[1],r.lo)>=0&&cmp(b[0],r.hi)<=0;};
 const faceToRoots=new Map(),arcToRoots=new Map(),variantRows=[...arcs].filter(([,v])=>v.variants?.length),add=(map,k,i)=>{let list=map.get(k);if(!list){list=[];map.set(k,list);}list.push(i);};
 const roots=addresses.map((address,i)=>{const r={address,lo:rat(address.x*4-180),hi:rat(address.x*4-176),epochs:[],memo:new Map(),last:null};
  r.faces=ownerRows.filter(([f])=>inRoot(f,r)).map(([id])=>{add(faceToRoots,id,i);return id;});
  r.variants=variantRows.filter(([id])=>!arcFaces.has(id)||[...arcFaces.get(id)].some(f=>inRoot(f,r))).map(([id])=>{add(arcToRoots,id,i);return id;});
  return r;});
 const events=new Set([from]);function interval(r){const a=r.from??r.validFrom??'0001-01-01',b=r.to??r.validTo??'9999-12-31';if(!validDay(a)||!validDay(b)||a>b)throw Error('Invalid spatial role interval');if(a>from&&a<=to)events.add(a);if(b<'9999-12-31'){const c=shift(b,1);if(c>from&&c<=to)events.add(c);}}
 for(const [,rows]of ownerRows)for(const r of rows)interval(r);for(const [,a]of variantRows)for(const v of a.variants)interval(v);for(const r of scopes)interval(r);for(const r of relations)interval(r);
 const days=[...events].sort();let evaluated=0,evaluatedDates=0,priorOwners=new Map(),priorEditions=new Map(),priorHierarchy=null;
 for(let i=0;i<days.length;i++){
  const day=days[i],end=i+1<days.length?shift(days[i+1],-1):to,childFaces=new Set(),parentIds=new Set(),scopeIds=[],relationIds=[],dirty=new Set();let updated=false;
  scopes.forEach((r,i)=>{if(active(r,day)){scopeIds.push(i);childFaces.add(+r.face);}});
  relations.forEach((r,i)=>{if(active(r,day)){relationIds.push(i);if(r.coverageMode==='explicit')parentIds.add(r.parentId);}});
  const owners=new Map();for(const [id,rows]of ownerRows){const row=rows.find(r=>active(r,day));if(row?.ids.length){const t=row.ids.at(-1);owners.set(id,childFaces.has(+id)||parentIds.has(t)?t:null);}}
  const editions=new Map(variantRows.map(([id,v])=>[id,v.variants.findIndex(r=>active(r,day))])),hierarchy=JSON.stringify([scopeIds,relationIds]);
  if(hierarchy!==priorHierarchy){for(let j=0;j<roots.length;j++)dirty.add(j);}else{
   for(const id of new Set([...priorOwners.keys(),...owners.keys()]))if(priorOwners.has(id)!==owners.has(id)||priorOwners.get(id)!==owners.get(id))for(const j of faceToRoots.get(id)??[])dirty.add(j);
   for(const [id,v]of editions)if(priorEditions.get(id)!==v)for(const j of arcToRoots.get(id)??[])dirty.add(j);
  }
  for(const [j,r]of roots.entries()){
   if(dirty.has(j)||r.last===null){
    const signature=sha([r.faces.filter(id=>owners.has(id)).map(id=>[id,owners.get(id)]),r.variants.map(id=>editions.get(id)),scopeIds,relationIds]);let key=r.memo.get(signature);
    if(!key){key=compiler.vectorEpochFingerprint(day,r.address).structuralKey;r.memo.set(signature,key);evaluated++;updated=true;}r.last=key;
   }
   const last=r.epochs.at(-1);if(last&&last[2]===r.last)last[1]=end;else r.epochs.push([day,end,r.last]);
  }
  if(updated)evaluatedDates++;priorOwners=owners;priorEditions=editions;priorHierarchy=hierarchy;progress({completed:i+1,total:days.length,day,evaluated,evaluatedBands:evaluatedDates});
 }
 return {events:days,roots:roots.map(r=>({address:r.address,epochs:r.epochs})),evaluatedRootFingerprints:evaluated,evaluatedBands:evaluatedDates};
}
