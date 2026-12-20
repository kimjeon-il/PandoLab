import {createCountrySharedBoundaryState} from '../../src/rendering/country-shared-boundary-state.js';
import {createCountryBoundaryOutput} from '../../src/rendering/country-boundary-output.js';
import {filterOpposingBoundaryInteriors} from '../../src/geometry/territorial-internal-boundaries.js';
import {regionalBoundaryEdges,borderGroup} from './globe-border-geometry.mjs';
export function createHistoricalContacts({reuse,computeContacts,regional}) {
    const topology=createCountrySharedBoundaryState({computeContacts}),output=createCountryBoundaryOutput();
    const partitionInputs=new Map();
    let priorRegional=new Map();
    // Cache absolute contact lists, not deltas against the preceding month.
    // Skipped views never advance the incremental topology or its revision map.
    const contactGroups=new Map(),priorGroups=new Map();
    function contactsForView(partitions,world){
      const inputs=reuse&&[regional,partitions.map(f=>[f.id,f.boundaryGeometryRevision??f.asset.contentSha256,regional?world.roots.get(f.id):null])];
      const cached=reuse?.get('border-view',inputs);
      if(cached){
        const groups=[];
        for(const [id,hash] of cached){
          const group=contactGroups.get(hash)??reuse.get('border-lines',hash);
          if(!group)break;
          contactGroups.set(hash,group);
          groups.push({id,group});
        }
        if(groups.length===cached.length)return groups;
      }
      const start=performance.now();
      if(regional){
        const edges=regionalBoundaryEdges(partitions,world.roots);
        const removed=[...priorRegional.keys()].filter(key=>!edges.has(key)).map(key=>[key,null]);
        output.patch([...removed,...edges],world.month);
        priorRegional=edges;
      }else{
        topology.replace(partitions);
        const changes=topology.changedEdges();
        const landContacts=new Set(filterOpposingBoundaryInteriors(changes.flatMap(([,edge])=>edge?[edge]:[])));
        output.patch(changes.map(([key,edge])=>[key,landContacts.has(edge)?edge:null]),world.month);
      }
      // Allegiance only affects styling below. It cannot move a shared line.
      const {manifest,changed}=output.select(partitions.map(feature=>feature.id),partitionInputs);
      partitionInputs.clear();
      for(const {id,revision} of manifest)partitionInputs.set(id,revision);
      for(const {id,segments} of changed){
        const group=borderGroup(id,segments.map(({start,end})=>[start,end]));
        if(reuse&&!contactGroups.has(group.hash))reuse.put('border-lines',group.hash,group);
        contactGroups.set(group.hash,group);
        priorGroups.set(id,group);
      }
      const groups=manifest.map(({id})=>({id,group:priorGroups.get(id)}));
      if(reuse)reuse.put('border-view',inputs,groups.map(({id,group})=>[id,group.hash]),performance.now()-start);
      return groups;
    }
  return contactsForView;
}
