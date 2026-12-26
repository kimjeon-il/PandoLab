import {createHash}from'node:crypto';
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex'),hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const entries=v=>v instanceof Map?[...v]:Array.isArray(v)?v:Object.entries(v??{});
const validDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const next=d=>{const n=new Date(d+'T00:00:00Z');n.setUTCDate(n.getUTCDate()+1);return n.toISOString().slice(0,10);};
// Archive receipts authenticate original point ranges. Include exact
// coordinate payload, full arc digest, offset, signed incidence, selected
// editions, owner rows and actual hierarchy scopes (not unrelated metadata
// or a whole repository digest). A stale edition label cannot reuse a plan.
export function historicTerritoryPlanKey({scope,hierarchy,addresses,from,to,compilerDigest}){
 if(!scope?.closedPlanarVerified||!hex(compilerDigest)||!Array.isArray(scope.segments)||!addresses.length)throw Error('Invalid verified historical plan inputs');
 const calendar=from===to&&scope.projectedDay===from?['single-verified-edition']:[from,to];
 return sha(['territory-role-plan-v1',compilerDigest,addresses,calendar,scope.bandBounds,scope.latitudeEnvelope,
  scope.segments.map(r=>[r.arcId,r.left,r.right,r.sourceSha256,r.offset,r.points,r.from??null,r.to??null]),
  entries(scope.arcEditions),entries(scope.ownerHistories),hierarchy?.scopes??[],hierarchy?.relations??[]]);
}
// Every relevant physical frame is authenticated before this function is
// used. Include just this band’s immutable source chunks and physical face
// identity pairs; a new lake name/palette alone cannot change display geometry.
export function historicPhysicalPlanKey({manifest,role,addresses,from,to,compilerDigest}){
 if(!hex(compilerDigest)||!['land','water','lake'].includes(role)||!addresses.length)throw Error('Invalid verified physical plan input');
 const min=addresses[0].y*4-90,max=min+4,frames=manifest.frames.filter(f=>f.to>=from&&f.from<=to),geometry=new Map();
 if(!frames.length||frames[0].from>from||frames.at(-1).to<to)throw Error('Uncovered physical plan range');
 const calendar=frames.map(f=>{const id=f.geometry[role];let key=geometry.get(id);if(!key){const g=manifest.geometry[id];if(!g||g.role!==role)throw Error('Invalid verified physical geometry');key=sha([g.role,g.identities,g.bands.filter(b=>b.bounds[1]>min&&b.bounds[0]<max).map(b=>[b.bounds,b.chunks])]);geometry.set(id,key);}return [f.from<from?from:f.from,f.to>to?to:f.to,key];});
 const merged=[];for(const row of calendar){const prior=merged.at(-1);if(prior&&prior[2]===row[2]&&next(prior[1])===row[0])prior[1]=row[1];else merged.push(row);}
 return sha(['physical-role-plan-v1',compilerDigest,role,addresses,from===to?['single-verified-edition',merged[0]?.[2]]:[from,to,merged]]);
}
function validPlan(plan,addresses,from,to){
 if(!Array.isArray(plan?.roots)||plan.roots.length!==addresses.length)return false;
 return plan.roots.every((r,i)=>JSON.stringify(r.address)===JSON.stringify(addresses[i])&&Array.isArray(r.epochs)&&r.epochs.length&&r.epochs[0][0]===from&&r.epochs.at(-1)[1]===to&&r.epochs.every((e,j)=>Array.isArray(e)&&e.length===3&&validDay(e[0])&&validDay(e[1])&&e[0]<=e[1]&&hex(e[2])&&(!j||next(r.epochs[j-1][1])===e[0])));
}
export async function getHistoricRolePlan({reuse,key,addresses,from,to,compute,progress=()=>{}}){
 if(!hex(key))throw Error('Invalid historical role plan cache key');
 const cached=reuse?.get('historical-role-plan-v1',key);
 if(cached&&validPlan(cached,addresses,from,to)){progress('reused historical role epoch plan');return cached;}
 if(cached&&from===to&&Array.isArray(cached.roots)&&cached.roots.length===addresses.length){const prior=cached.roots[0]?.epochs?.[0]?.[0];if(prior&&validPlan(cached,addresses,prior,prior)){progress('reused historical single-edition role plan');return{...cached,events:[from],roots:cached.roots.map(r=>({address:r.address,epochs:[[from,to,r.epochs[0][2]]]}))};}}
 const plan=await compute();if(!validPlan(plan,addresses,from,to))throw Error('Invalid computed historical role plan');
 reuse?.put('historical-role-plan-v1',key,plan);return plan;
}
