// The public object ID is independent of the content-addressed, legacy
// territorial descriptor. Keep source locators and render IDs reversible.
const validId = value => typeof value==='string'&&value.length>0&&value.trim()===value;
export function builtinIdentityRegistry(index) {
  const entries=index.entities.map(row=>row.entityId), known=new Set(entries);
  const registry=index.countryObjects;
  if (!registry) return null;
  if (registry.schemaVersion!==1||!Array.isArray(registry.objects)||
    !validId(registry.sourcePath)||!/^([a-f0-9]{64})$/.test(registry.sourceSha256))
    throw Error('Invalid builtin country identity registry');
  const byRuntime=new Map(),byNormalized=new Map(),byCountry=new Map();
  for (const country of registry.objects) {
    const {countryId,regimes}=country;
    if (!validId(countryId)||byCountry.has(countryId)||!Array.isArray(regimes)||!regimes.length)
      throw Error('Invalid canonical country object: '+countryId);
    const members=[];
    for (const {regimeId,legacyRuntimeId} of regimes) {
      if (!validId(regimeId)||!known.has(legacyRuntimeId)||byRuntime.has(legacyRuntimeId)||byNormalized.has(regimeId))
        throw Error('Invalid duplicate or unknown normalized object ID: '+regimeId);
      // A normalized code cannot shadow another legacy object reference.
      if (known.has(regimeId)&&regimeId!==legacyRuntimeId)throw Error('Conflicting legacy object alias: '+regimeId);
      const member=Object.freeze({countryId,regimeId,legacyRuntimeId});
      byRuntime.set(legacyRuntimeId,member);byNormalized.set(regimeId,member);members.push(member);
    }
    byCountry.set(countryId,Object.freeze({countryId,regimes:Object.freeze(members)}));
  }
  if (byRuntime.size!==known.size)throw Error('Incomplete builtin country identity registry');
  return Object.freeze({objects:Object.freeze([...byCountry.values()]),
    resolveObject:id=>byNormalized.get(id)??byRuntime.get(id)??null,
    resolveCountry:id=>byCountry.get(id)??null});
}
export function projectBuiltinIdentityRegistry(index,owners) {
  if(!index.countryObjects)return undefined;
  builtinIdentityRegistry(index);
  return {...index.countryObjects,objects:index.countryObjects.objects.flatMap(country=>{
    const regimes=country.regimes.filter(row=>owners.has(row.legacyRuntimeId));
    return regimes.length?[{...country,regimes}]:[];
  })};
}
export function builtinIdentityMetadata(identities,index) {
  const registry=builtinIdentityRegistry(index);
  if(!registry)return identities;
  return identities.map(row=>{
    const member=registry.resolveObject(row.id);
    if(!member||member.legacyRuntimeId!==row.id)throw Error('Unregistered territorial object: '+row.id);
    return {...row,properties:{...row.properties,metadata:{...row.properties.metadata,
      countryObjectId:member.countryId,normalizedObjectId:member.regimeId,legacyRuntimeId:member.legacyRuntimeId}}};
  });
}
// Canonical runtime IDs are projected only for an explicitly admitted edition.
// Archived descriptor names and historical source locators stay reversible.
export function builtinRuntimeId(index,id) {
  if(index.countryObjects?.runtimeIdentity!=='normalized-v1')return id;
  return builtinIdentityRegistry(index).resolveObject(id)?.regimeId??id;
}
export function builtinNormalizedRead(index,read) {
  const identities=builtinIdentityMetadata(read.identities,index);
  if(index.countryObjects?.runtimeIdentity!=='normalized-v1')return {...read,identities};
  const registry=builtinIdentityRegistry(index),map=id=>registry.resolveObject(id)?.regimeId??id;
  const row=x=>({...x,objectRef:x.objectRef?.domain==='territorial'?{...x.objectRef,id:map(x.objectRef.id)}:x.objectRef,
    ...(Object.hasOwn(x,'parentId')?{parentId:map(x.parentId)}:{})});
  const normalized=identities.map(x=>{
    const metadata={...x.properties.metadata};
    if(metadata.historicalTimeline?.geometryBindings)metadata.historicalTimeline={...metadata.historicalTimeline,geometryBindings:metadata.historicalTimeline.geometryBindings.map(row)};
    if(Array.isArray(metadata.occupationHistory))metadata.occupationHistory=metadata.occupationHistory.map(o=>({...o,
      ...(Object.hasOwn(o,'territorialOwnerId')?{territorialOwnerId:map(o.territorialOwnerId)}:{}),
      ...(Object.hasOwn(o,'occupierId')?{occupierId:map(o.occupierId)}:{})}));
    if(Array.isArray(metadata.territorialReviews))metadata.territorialReviews=metadata.territorialReviews.map(review=>({...review,...Array.isArray(review.claims)&&{claims:review.claims.map(map)},...Array.isArray(review.ids)&&{ids:review.ids.map(map)}}));
    if(Object.hasOwn(metadata,'administeringEntityId'))metadata.administeringEntityId=map(metadata.administeringEntityId);
    return {...x,id:map(x.id),properties:{...x.properties,metadata}};
  });
  const records=Object.fromEntries(Object.entries(read.records).map(([key,value])=>[key,Array.isArray(value)?value.map(row):value]));
  return {...read,identities:normalized,records};
}
export function builtinRuntimeOwnerMapper(index) {
  if(index.countryObjects?.runtimeIdentity!=='normalized-v1')return null;
  const registry=builtinIdentityRegistry(index);
  return id=>registry.resolveObject(id)?.regimeId??id;
}
