import {resolveGlobeFacePaint} from './globe-face-ownership.js';
import {globeHistoryMonthKey} from './globe-history-index.js';

function applyChanges(active,changes){
 for(const [slot,ids] of changes){
  if(ids.length)active.set(slot,ids);else active.delete(slot);
 }
}
function resolveActiveGroups(catalog,day,active,paintById,previous){
 return catalog.groups.map((g,i)=>{
  const chains=g.keys.map((_,j)=>active.get(g.offset+j)??[]);
  const state=resolveGlobeFacePaint(chains.map(ids=>ids.length?[{from:day,to:day,ids}]:[]),day,paintById,previous?.[i]);
  // The legacy chooser offers all overlapping visible owners, not just
  // the fill winner. Keep those identities independent of palette changes.
  return {...state,pickOwners:chains.map(ids=>ids.filter(id=>paintById.get(id)?.visible))};
 });
}
export function resolveSharedFaceExperimentFrame(catalog,day,paintById,previous){
 const end=catalog.frames.findIndex(f=>f.date===day);if(end<0)throw Error('Unknown sampled date');
 const active=new Map();for(let i=0;i<=end;i++)applyChanges(active,catalog.frames[i].changes);
 return resolveActiveGroups(catalog,day,active,paintById,previous);
}

// The player retains only the current ownership state and paint state. Moving
// forward does not replay history. Direct backwards seeks reconstruct ownership
// but still emit palette changes against the last drawn frame.
function createSharedFaceCursor(catalog){
 const active=new Map();let cursor=-1,previous;
 return (end,day,paintById)=>{
  if(end<cursor){active.clear();cursor=-1;}
  let processedChanges=0;
  while(cursor<end){const {changes}=catalog.frames[++cursor];applyChanges(active,changes);processedChanges+=changes.length;}
  const groups=resolveActiveGroups(catalog,day,active,paintById,previous);
  previous=groups;return {groups,processedChanges};
 };
}
export function createSharedFaceExperimentPlayer(catalog){
 const indexes=new Map(catalog.frames.map((f,i)=>[f.date,i])),seek=createSharedFaceCursor(catalog);
 return Object.freeze({seek(day,paintById){
  const end=indexes.get(day);if(end===undefined)throw Error('Unknown sampled date');
  return seek(end,day,paintById);
 }});
}
// Viewer dates use the established month-end semantics. A month without
// a geometry event reuses the immediately preceding frame; before the
// first event all shared slots are inactive, not the modern geometry.
export function createSharedFaceMonthPlayer(catalog){
 const dates=catalog.frames.map(f=>globeHistoryMonthKey(f.date.slice(0,-3))),seek=createSharedFaceCursor(catalog);
 if(dates.some((d,i)=>i>0&&d<=dates[i-1]))throw Error('Invalid shared monthly frame order');
 return Object.freeze({seek(month,paintById){
  const key=globeHistoryMonthKey(month);let lo=0,hi=dates.length;
  while(lo<hi){const mid=(lo+hi)>>1;if(dates[mid]<=key)lo=mid+1;else hi=mid;}
  return seek(lo-1,month,paintById);
 }});
}

// An indirection texture maps immutable face slots to the existing country
// palette. Color, selection and occupation remain in the country palette.
// Zero means hidden; store slot+1 in 24 RGB bits. A group offset is not
// encoded in vertex packets, so their uint16 local slots remain unchanged.
export function createSharedFaceOwnerLookup(groups,totalSlots){
 if(!Number.isSafeInteger(totalSlots)||totalSlots<0||totalSlots>0xffffff)throw Error('Invalid shared slot count');
 let end=0;
 for(const {offset,keys} of groups){
  if(!Number.isInteger(offset)||offset<end||offset+keys.length>totalSlots)throw Error('Invalid shared group range');
  end=offset+keys.length;
 }
 const bytes=new Uint8Array(totalSlots*4);
 const encoded=index=>bytes[index*4]+256*bytes[index*4+1]+65536*bytes[index*4+2];
 const countrySlot=(groupIndex,local)=>{
  const group=groups[groupIndex];
  if(!group||!Number.isInteger(local)||local<0||local>=group.keys.length)throw Error('Invalid shared local slot');
  const n=encoded(group.offset+local);return n===0?undefined:n-1;
 };
 function update(frames,countrySlots){
  if(frames.length!==groups.length)throw Error('Invalid shared owner frame');
  const writes=[];
  for(let i=0;i<groups.length;i++){
   const {offset,keys}=groups[i],{owners}=frames[i];
   if(owners.length!==keys.length)throw Error('Invalid shared owner frame size');
   for(let j=0;j<owners.length;j++){
    const owner=owners[j],slot=owner==null?undefined:countrySlots.get(owner);
    if(owner!=null&&(!Number.isInteger(slot)||slot<0||slot>=0xffffff))throw Error('Invalid shared country slot '+owner);
    const index=offset+j,next=slot===undefined?0:slot+1;
    if(encoded(index)!==next)writes.push([index,next]);
   }
  }
  for(const [index,n] of writes)bytes.set([n&255,(n>>>8)&255,(n>>>16)&255,n?255:0],index*4);
  return {changed:writes.map(([index])=>index)};
 }
 return Object.freeze({bytes,countrySlot,update});
}

// The country color and occupation texture remain in their original slot
// space. Only immutable shared-face vertices need this extra lookup.
export const sharedFacePaletteDeclarations = `
 #ifdef SHARED_FACE_PALETTE
  uniform sampler2D sharedFaceOwners;
  uniform vec2 sharedFaceSize;
  uniform float sharedFaceBase;
 #endif
`;
export const sharedFacePaletteSlot = `
 float paletteSlot = objectSlot;
 #ifdef SHARED_FACE_PALETTE
  float faceSlot = objectSlot + sharedFaceBase;
  vec2 facePixel = vec2(mod(faceSlot,sharedFaceSize.x),floor(faceSlot/sharedFaceSize.x));
  vec3 ownerBytes = floor(texture2D(sharedFaceOwners,(facePixel+0.5)/sharedFaceSize).rgb * 255.0 + 0.5);
  float encodedOwner = dot(ownerBytes,vec3(1.0,256.0,65536.0));
  if (encodedOwner < 0.5) {
   gl_Position = vec4(2.0,2.0,0.0,1.0);
   return;
  }
  paletteSlot = encodedOwner - 1.0;
 #endif
`;

// Descriptor identity includes the immutable local-slot namespace. The same
// compressed packet bytes can be reused by two groups without confusing
// their owner lookup or GPU draw resources.
export function describeSharedFaceChunks(catalog){
 return catalog.groups.flatMap((group,sharedFaceGroup)=>group.chunks.map((row,index)=>{
  if(!Array.isArray(row.slots)||row.slots.some(slot=>!Number.isInteger(slot)||slot<0||slot>=group.keys.length))
   throw Error('Invalid shared face chunk slots');
  return {...row,role:'country',kind:'mesh',sharedFaceGroup,sharedFaceBase:group.offset,
   key:'shared-face:'+sharedFaceGroup+':'+row.lod+':'+index+':'+row.spec.sha256};
 }));
}

// Legacy fill order uses lower encoded alpha as the closer depth, then
// the later country slot at equal depth. Keep full pickCandidates intact.
export function resolveSharedFaceDrawOwners(groups,countrySlots,alphaAt){
 return groups.map(group=>({...group,owners:group.pickOwners.map(ids=>{
  let winner,rank=Infinity,last=-1;
  for(const id of ids){
   const slot=countrySlots.get(id);
   if(slot===undefined)throw Error('Missing active shared country slot '+id);
   const alpha=alphaAt(slot);
   if(!alpha)continue;
   if(alpha<rank||alpha===rank&&slot>last){winner=id;rank=alpha;last=slot;}
  }
  return winner;
 })}));
}

// The lookup used by the next draw is mutable; a submitted frame's chooser
// instead captures its own immutable chain array and country-slot map.
export function createSharedFaceFrameState(catalog){
 const {groups}=catalog,totalSlots=groups.reduce((n,g)=>Math.max(n,g.offset+g.keys.length),0);
 const lookup=createSharedFaceOwnerLookup(groups,totalSlots),player=createSharedFaceMonthPlayer(catalog);
 const revisions=new Float64Array(totalSlots);let revision=0,previousKey=null,snapshot=null;
 const visibility=groups.map((group,i)=>Object.freeze({
  revision:()=>revision,slotRevision:local=>revisions[group.offset+local]??0,
  visible:local=>local<0||local>=group.keys.length?false:lookup.countrySlot(i,local)!==undefined
 }));
 function sync(month,countrySlots,alphaAt){
  const alpha=new Map([...countrySlots.values()].map(slot=>[slot,alphaAt(slot)]));
  const key=JSON.stringify([month,[...countrySlots].map(([id,slot])=>[id,slot,alpha.get(slot)])]);
  if(previousKey===key)return {changed:[]};
  const mapping=new Map(countrySlots),paints=new Map([...mapping].map(([id,slot])=>[id,{visible:!!alpha.get(slot)}]));
  const frame=resolveSharedFaceDrawOwners(player.seek(month,paints).groups,mapping,slot=>alpha.get(slot));
  const {changed}=lookup.update(frame,mapping);
  for(const slot of changed)revisions[slot]=++revision;
  const chains=frame.map(group=>group.pickOwners);
  snapshot=Object.freeze({month,candidates:(group,local)=>(chains[group]?.[local]??[]).map(id=>mapping.get(id))});
  previousKey=key;
  return {changed};
 }
 return Object.freeze({lookup,sync,pickSnapshot:()=>snapshot,visibility:group=>visibility[group]});
}
