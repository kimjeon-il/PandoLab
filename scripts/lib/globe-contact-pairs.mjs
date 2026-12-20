import {computeCountrySharedContacts} from '../../src/geometry/country-contact-core.js';
// Two face-backed features refer to the same signed arc table. Only
// opposite traversals are political contacts, never parent/child overlaps.
function sharedArcs(left,right){
  const result=[];
  const ref=(row,startT)=>({...row,featureId:row.featureId,polygonIndex:row.polygonIndex,
    ringIndex:row.ringIndex,interiorSide:row.interiorSide,startT,endT:1-startT});
  for(const [arc,{offset,count}] of left.feature.outline.offsets){
    const other=right.feature.outline.offsets.get(-arc);
    if(!other)continue;
    for(let i=0;i<count;i++){
      const a=left.segments[offset+i],b=right.segments[other.offset+count-1-i];
      if(a.a[0]!==b.b[0]||a.a[1]!==b.b[1]||a.b[0]!==b.a[0]||a.b[1]!==b.a[1])
        throw Error('Mismatched territorial arc '+arc);
      if(a.a[0]===a.b[0]&&a.a[1]===a.b[1])continue;
      result.push({start:a.a,end:a.b,ownerIds:[left.id,right.id],refs:[ref(a,0),ref(b,1)]});
    }
  }
  return result;
}
// Native contact ordering and reference orientation depend on both operands.
// Keep their order in the key and batch only the missing pairs.
export function cachedContacts(reuse) {
  return pairs => {
    const missing = [], result = [];
    for (const [index, pair] of pairs.entries()) {
      if(pair.every(row=>row.feature?.outline&&!row.feature.outline.world)){
        result[index]=sharedArcs(...pair);
        continue;
      }
      const key = pair.map(row => [row.id, row.geometryKey]);
      const hit = reuse?.get('border-contact', key);
      if (hit !== undefined) result[index] = hit;
      else missing.push({ index, key, pair });
    }
    const calculated = computeCountrySharedContacts(missing.map(row => row.pair));
    for (const [index, row] of missing.entries()) {
      result[row.index] = reuse?reuse.put('border-contact', row.key, calculated[index]):calculated[index];
    }
    return result;
  };
}
