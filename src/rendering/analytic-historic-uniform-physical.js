import {sha256String} from './globe-analytic-sha256.js';

const ROLES=['land','water','lake'],ROOTS=4050,COLS=90,ROWS=45;
const uniform=faces=>({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face:faces[0]??0,faces}],maxSlabs:0,maxRuns:0,maxDepth:0});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// The modern coarse display compiler changes only kind-2 slab knots, never
// a kind-0 uniform source program. Keep just these exact per-role samples,
// not the (possibly huge) modern world, and reuse them only when the pinned
// physical source band is identical. No network prefetch is required.
export function createHistoricUniformPhysicalCache({manifest,manifestSha256,sourceDigest,archiveSha256,modernDay}){
 if(sha256String(JSON.stringify(manifest))!==manifestSha256)throw Error('Physical uniform history manifest mismatch');
 const frames=manifest.frames,at=day=>frames.find(f=>f.from<=day&&day<=f.to),modern=at(modernDay);
 if(!modern)throw Error('Physical uniform history modern day unavailable');
 let seenWorlds=new WeakSet();
 const cached=new Map(),geometry=(f,role)=>manifest.geometry[f.geometry[role]];
 const identities=g=>{const byId=new Map();for(const [face,key]of g.identities){const [role,id]=JSON.parse(key);if(role!==g.role||byId.has(id))return null;byId.set(id,{face,key});}return byId;};
 const sourceBand=(g,y)=>{
  if(!Array.isArray(g.bands)||g.bands.length!==36)return null;
  const min=y*4-90,max=min+4,selected=[];
  // Every intersecting 5-degree archive band must actually be present.
  // Empty authenticated chunk lists are valid ocean/no-water source; a
  // missing band or malformed receipt is not an empty physical certificate.
  for(let i=Math.floor((min+90)/5);i<Math.ceil((max+90)/5);i++){
   const band=g.bands[i],bounds=[-90+i*5,-85+i*5];
   if(!band||!same(band.bounds,bounds)||!Array.isArray(band.chunks)||band.chunks.some(s=>!s||!(/^[a-f0-9]{64}$/).test(s.sha256)||!(/^[a-f0-9]{64}$/).test(s.contentSha256)||![s.decodedBytes,s.compressedBytes,s.rowCount].every(v=>Number.isSafeInteger(v)&&v>0)))return null;
   selected.push([bounds,band.chunks]);
  }
  return selected.length?selected:null;
 };
 const modernIds=Object.fromEntries(ROLES.map(role=>[role,identities(geometry(modern,role))]));
 let previousDay=null,proof=null;
 function forDay(day){
  if(day===previousDay)return proof;
  const frame=at(day);if(!frame)return null;
  proof=Object.fromEntries(ROLES.map(role=>{
   const a=geometry(modern,role),b=geometry(frame,role),now=identities(b),sameBands=new Uint8Array(ROWS);
   if(a.role===role&&b.role===role&&a.closedPlanarVerified===true&&b.closedPlanarVerified===true&&now&&modernIds[role])
    for(let y=0;y<ROWS;y++){const first=sourceBand(a,y),second=sourceBand(b,y);sameBands[y]=Number(!!first&&!!second&&same(first,second));}
   return [role,{now,sameBands}];
  }));previousDay=day;return proof;
 }
 function remember(world){
  const paged=world?.pagedRows,rootTable=paged?.roots??world?.rows;
  if(world?.sourceDigest!==sourceDigest||world?.physicalSha256!==manifestSha256||world?.archiveSha256!==archiveSha256||world?.day!==modernDay||world?.rootCount!==ROOTS||world?.rootCols!==COLS||world?.rootRows!==ROWS||!(rootTable instanceof Float32Array)||rootTable.length<ROOTS*4||paged&&typeof paged.rowAt!=='function'||!Array.isArray(world.physical))throw Error('Physical uniform history vector source mismatch');
  if(seenWorlds.has(rootTable))return;
  const rowAt=paged?paged.rowAt:i=>world.rows.subarray(i*4,i*4+4),extent=paged?.usedRows??world.rows.length/4;
  for(let root=0;root<ROOTS;root++){
   const r=root*4;if(rootTable[r]<ROOTS)continue;
   for(let role=0;role<ROLES.length;role++){
    const i=rootTable[r+role+1];if(!Number.isInteger(i)||i<ROOTS||i>=extent)continue;const node=rowAt(i);if(node[0]!==0)continue;
    const slot=node[1],v=world.physical[slot];if(!Number.isInteger(slot)||typeof v?.land!=='boolean'||!Array.isArray(v.waters)||v.waters.some(id=>typeof id!=='string'))continue;
    if(role===0?v.waters.length>0:v.land)continue;
    cached.set(root*3+role,{land:v.land,waters:[...v.waters]});
   }
  }
  seenWorlds.add(rootTable);
 }
 function materialize(day,address){
  if(address.depth!==-4||!Number.isInteger(address.x)||!Number.isInteger(address.y)||address.x<0||address.x>=COLS||address.y<0||address.y>=ROWS)return {};
  const p=forDay(day);if(!p)return {};
  const result={},root=address.y*COLS+address.x;
  for(let i=0;i<ROLES.length;i++){
   const role=ROLES[i],v=cached.get(root*3+i),pr=p[role],old=modernIds[role],now=pr.now;
   if(!v||!pr.sameBands[address.y]||!now||!old)continue;
   let ids=v.waters;
   if(role==='land'){
    if(v.land){if(old.size!==1||now.size!==1)continue;ids=[old.keys().next().value];}else ids=[];
   }
   const faces=[];let ok=true;
   for(const id of ids){const a=old.get(id),b=now.get(id);if(!a||!b||a.face!==b.face||a.key!==b.key){ok=false;break;}faces.push(a.face);}
   if(ok)result[role]=uniform(faces);
  }
  return result;
 }
 return Object.freeze({remember,materialize,stats:()=>({residentUniformRoles:cached.size}),clear(){cached.clear();seenWorlds=new WeakSet();}});
}

// A physical RPC contains only actually missing roles. All-reused roots
// require no source call merely to return three empty role dictionaries.
export function historicPhysicalDemand(addresses,rolesByAddress){
 if(addresses.length!==rolesByAddress.length)throw Error('Physical demand coverage mismatch');
 const indices=[],wanted=[],roles=[];for(const [i,a]of addresses.entries())if(rolesByAddress[i].length){indices.push(i);wanted.push(a);roles.push(rolesByAddress[i]);}
 return {indices,addresses:wanted,rolesByAddress:roles};
}
export function validateHistoricPhysicalDemand(demand,result,{day,sourceDigest,count}){
 const out=Array.from({length:count},()=>({}));
 if(!demand.addresses.length){if(result!==null)throw Error('Unexpected physical result');return out;}
 if(result?.day!==day||result.sourceDigest!==sourceDigest||result.rows?.length!==demand.addresses.length)throw Error('Historical physical source mismatch');
 for(const [i,a]of demand.addresses.entries()){const row=result.rows[i],roles=row?.roles,needed=demand.rolesByAddress[i];if(!same(a,row?.address)||!roles||Object.keys(roles).length!==needed.length||needed.some(role=>!Object.hasOwn(roles,role)))throw Error('Historical vector physical role coverage mismatch');out[demand.indices[i]]=roles;}
 return out;
}
