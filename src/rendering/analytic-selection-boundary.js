// One outline rule for all territorial objects: an original face edge is
// selected iff a directly selected object's own membership changes across it.
// Equal-priority objects remain distinct even when both sides are selected.
const ROLE_COUNT=4;
export function selectionMembership(atlas,histories,selected){
 const out=new Float32Array(atlas.territory.length*ROLE_COUNT);
 if(!selected?.size)return out;
 const sets=Array.from({length:ROLE_COUNT},()=>new Map());
 for(let slot=0;slot<atlas.territory.length;slot++){
  const byRole=Array.from({length:ROLE_COUNT},()=>new Set());
  // Histories list exact source ownership, not inferred parents or children.
  for(const face of atlas.territory[slot].faces)for(const id of histories.get(face)??[]){
   const role=selected.get(id);
   if(role>0&&role<=ROLE_COUNT)byRole[role-1].add(id);
  }
  for(let k=0;k<ROLE_COUNT;k++){
   if(!byRole[k].size)continue;
   const key=JSON.stringify([...byRole[k]].sort()),dict=sets[k];
   let code=dict.get(key);
   if(code===undefined){code=dict.size+1;if(code>=2**24)throw Error('Selection membership overflow');dict.set(key,code);}
   // Small exact integer tokens, not coordinates. Zero is the empty set.
   out[slot*ROLE_COUNT+k]=code;
  }
 }
 return out;
}

export function selectionBoundaryRole(left,right,selected,enabled){
 let role=0;
 for(const id of new Set([...left,...right])){
  const candidate=selected.get(id)??0;
  if(candidate>role&&enabled(candidate)&&left.includes(id)!==right.includes(id))role=candidate;
 }
 return role;
}

export function activeSelectionRoleMask(roles){
 let mask=0;
 for(let i=0;i<roles.length;i++)if(roles[i])mask|=1<<(i%ROLE_COUNT+1);
 return mask;
}

export function selectionMembershipChanges(roles,a,b,mask){
 if(!roles||!mask)return false;
 for(let k=0;k<ROLE_COUNT;k++)if((mask&(1<<(k+1)))&&roles[a*ROLE_COUNT+k]!==roles[b*ROLE_COUNT+k])return true;
 return false;
}

// Both GPU paths use identical per-role exact set equality, not max of
// visible-owner/root priorities. Ordinary boundary classification is separate.
export const SELECTION_BOUNDARY_GLSL=`
int selectedBoundaryRole(vec4 a,vec4 b,int enabled){
 if((enabled&16)!=0&&a.w!=b.w)return 4;
 if((enabled&8)!=0&&a.z!=b.z)return 3;
 if((enabled&4)!=0&&a.y!=b.y)return 2;
 if((enabled&2)!=0&&a.x!=b.x)return 1;
 return 0;
}
`;
