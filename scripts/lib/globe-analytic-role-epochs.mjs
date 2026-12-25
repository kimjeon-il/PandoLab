import {createHash}from'node:crypto';
import {VECTOR_ROOT_COLS,VECTOR_ROOT_ROWS}from'../../src/rendering/analytic-vector-world.js';
const sha=b=>createHash('sha256').update(b).digest('hex');

// Enumerate only events in the authenticated source band and its explicit
// hierarchy. Consecutive equal local structure intervals collapse even if
// owner labels changed; returning nonconsecutive keys reuse compiled bytes.
export function planHistoricVectorRoleEpochsMemoized({source,compiler,addresses,from,to,progress=()=>{}}){
 const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
 const shift=(value,n)=>{const d=new Date(value+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
 if(!date(from)||!date(to)||from>to||!Array.isArray(addresses)||!addresses.length||typeof compiler.vectorEpochFingerprint!=='function'||source.projectedDay&&!(from===to&&from===source.projectedDay))throw Error('Invalid historical role epoch plan');
 const events=new Set([from]),add=value=>{if(value>from&&value<=to)events.add(value);};
 function interval(r){const a=r.from??r.validFrom??'0001-01-01',b=r.to??r.validTo??'9999-12-31';if(!date(a)||!date(b)||a>b)throw Error('Invalid source epoch interval');add(a);if(b<'9999-12-31')add(shift(b,1));}
 for(const [,rows]of source.ownerHistories??[])for(const row of rows)interval(row);
 for(const a of source.arcs??[])for(const row of a.variants??[])interval(row);
 for(const [,a]of source.arcEditions??[])for(const row of a.variants??[])interval(row);
 for(const row of source.hierarchy?.scopes??[])interval(row);
 for(const row of source.hierarchy?.relations??[])interval(row);
 const days=[...events].sort(),roots=addresses.map(address=>({address,epochs:[]}));
 const ownerRows=[...(source.ownerHistories??[])],variantLists=[...(source.arcs??[]).map(a=>a.variants??[]),...[...(source.arcEditions??[])].map(([,a])=>a.variants??[])].filter(list=>list.length);
 const scopes=source.hierarchy?.scopes??[],relations=source.hierarchy?.relations??[],bandMemo=new Map();
 const active=(row,day)=>(row.from??row.validFrom??'0001-01-01')<=day&&day<=(row.to??row.validTo??'9999-12-31');
 // Equivalent complete-band source signatures require the same active face
 // IDs, exact source editions and hierarchy admission. An owner label is
 // structural only if it participates as a scoped child or potential
 // explicit parent. Calendar/name/sovereignty metadata alone must not
 // trigger the expensive signed arrangement or root fingerprint.
 function bandKey(day){
  const childFaces=new Set(),parentIds=new Set(),scopeIds=[],relationIds=[];
  scopes.forEach((row,i)=>{if(active(row,day)){scopeIds.push(i);childFaces.add(+row.face);}});
  relations.forEach((row,i)=>{if(active(row,day)){relationIds.push(i);if(row.coverageMode==='explicit')parentIds.add(row.parentId);}});
  const activeOwners=[];for(const [face,rows]of ownerRows){const row=rows.find(row=>active(row,day));if(!row?.ids?.length)continue;const terminal=row.ids.at(-1);activeOwners.push([+face,childFaces.has(+face)||parentIds.has(terminal)?terminal:null]);}
  const editions=variantLists.map(list=>list.findIndex(row=>active(row,day)));
  return sha(Buffer.from(JSON.stringify([activeOwners,editions,scopeIds,relationIds])));
 }
 let evaluatedBands=0;
 for(let i=0;i<days.length;i++){
  const day=days[i],end=i+1<days.length?shift(days[i+1],-1):to,k=bandKey(day);
  let keys=bandMemo.get(k);if(!keys){keys=roots.map(root=>compiler.vectorEpochFingerprint(day,root.address).structuralKey);bandMemo.set(k,keys);evaluatedBands++;}
  for(const [j,root]of roots.entries()){
   const structuralKey=keys[j],last=root.epochs.at(-1);
   if(last&&last[2]===structuralKey)last[1]=end;else root.epochs.push([day,end,structuralKey]);
  }progress({completed:i+1,total:days.length,day,evaluatedBands});
 }
 return {events:days,roots,evaluatedBands};
}

// Physical epochs are driven by the authenticated geometry frame, not by
// palette visibility/name dates. A changed global edition is still reused
// in any source band where the verified local raw rows and IDs are unchanged.
export async function planHistoricPhysicalVectorRoleEpochs({frames,reader,role,from,to,addresses,createCompiler,progress=()=>{}}){
 const day=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
 const next=d=>{const v=new Date(d+'T00:00:00Z');v.setUTCDate(v.getUTCDate()+1);return v.toISOString().slice(0,10);};
 if(!['land','water','lake'].includes(role)||!day(from)||!day(to)||from>to||!Array.isArray(frames)||!Array.isArray(addresses)||!addresses.length||typeof createCompiler!=='function'||typeof reader?.readScope!=='function'||typeof reader?.frame!=='function')throw Error('Invalid physical role epoch input');
 const y=addresses[0].y;if(!Number.isInteger(y)||y<0||y>=VECTOR_ROOT_ROWS||addresses.some(a=>a.depth!==-4||a.y!==y||!Number.isInteger(a.x)||a.x<0||a.x>=VECTOR_ROOT_COLS)||new Set(addresses.map(a=>a.x)).size!==addresses.length)throw Error('Physical role epochs require one exact source band');
 const min=-90+y*4,max=min+4,roots=addresses.map(address=>({address,epochs:[]})),byGeometry=new Map(),byLocal=new Map(),events=[];
 const selected=frames.filter(f=>f.to>=from&&f.from<=to);
 if(!selected.length||selected[0].from>from||selected.at(-1).to<to)throw Error('Physical role epoch range not covered');
 for(const [i,frame]of selected.entries()){
  const start=frame.from<from?from:frame.from,end=frame.to>to?to:frame.to,id=frame.geometry?.[role];
  if(!day(start)||!day(end)||start>end||i&&next(selected[i-1].to)!==frame.from||typeof id!=='string'||reader.frame(start).geometry[role]!==id)throw Error('Unverified physical frame sequence');
  events.push(start);let keys=byGeometry.get(id);
  if(!keys){
   const scope=await reader.readScope(start,role,min,max),localKey=scope.localKey;
   if(typeof localKey!=='string'||!localKey)throw Error('Missing verified physical band identity');
   keys=byLocal.get(localKey);
   if(!keys){const compiler=createCompiler(scope);try{keys=addresses.map(a=>compiler.vectorEpochFingerprint(start,a).structuralKey);byLocal.set(localKey,keys);}finally{compiler.releaseDate();}}
   byGeometry.set(id,keys);
  }
  for(const [j,root]of roots.entries()){const last=root.epochs.at(-1);if(last&&last[2]===keys[j])last[1]=end;else root.epochs.push([start,end,keys[j]]);}
  progress({role,completed:i+1,total:selected.length,day:start,geometryCount:byGeometry.size,evaluatedBands:byLocal.size});
 }
 return {events,roots,geometryCount:byGeometry.size,evaluatedBands:byLocal.size};
}
