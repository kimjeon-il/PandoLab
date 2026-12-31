const validId = value => typeof value==='string'&&value.length>0&&value.trim()===value;
export function builtinIdentityRegistry(index) {
  const entries=index.entities.map(row=>row.entityId), known=new Set(entries);
  const registry=index.countryObjects;
  if (!registry) return null;
  if (registry.schemaVersion!==1||!Array.isArray(registry.objects)||
    !validId(registry.sourcePath)||!/^([a-f0-9]{64})$/.test(registry.sourceSha256))
    throw Error('Invalid builtin country identity registry');
  const byRegime=new Map(),byCountry=new Map();
  for (const country of registry.objects) {
    const {countryId,regimes}=country;
    if (!validId(countryId)||byCountry.has(countryId)||!Array.isArray(regimes)||!regimes.length)
      throw Error('Invalid canonical country object: '+countryId);
    const members=[];
    for (const {regimeId} of regimes) {
      if (!validId(regimeId)||!known.has(regimeId)||byRegime.has(regimeId))
        throw Error('Invalid duplicate or unknown regime ID: '+regimeId);
      const member=Object.freeze({countryId,regimeId});
      byRegime.set(regimeId,member);members.push(member);
    }
    byCountry.set(countryId,Object.freeze({countryId,regimes:Object.freeze(members)}));
  }
  if (byRegime.size!==entries.length)throw Error('Incomplete builtin country identity registry');
  return Object.freeze({objects:Object.freeze([...byCountry.values()]),
    resolveObject:id=>byRegime.get(id)??null,
    resolveCountry:id=>byCountry.get(id)??null});
}
export function projectBuiltinIdentityRegistry(index,owners) {
  if(!index.countryObjects)return undefined;
  builtinIdentityRegistry(index);
  return {...index.countryObjects,objects:index.countryObjects.objects.flatMap(country=>{
    const regimes=country.regimes.filter(row=>owners.has(row.regimeId));
    return regimes.length?[{...country,regimes}]:[];
  })};
}
export function builtinIdentityMetadata(identities,index) {
  const registry=builtinIdentityRegistry(index);
  if(!registry)return identities;
  return identities.map(row=>{
    const member=registry.resolveObject(row.id);
    if(!member)throw Error('Unregistered territorial object: '+row.id);
    return {...row,properties:{...row.properties,metadata:{...row.properties.metadata,
      countryObjectId:member.countryId,normalizedObjectId:member.regimeId}}};
  });
}
export function builtinCountryRead(index,read) {
  return {...read,identities:builtinIdentityMetadata(read.identities,index)};
}

export function createBuiltinCountryObjectCatalog(index) {
  const registry=builtinIdentityRegistry(index);
  const read=builtinCountryRead(index,index.readIndex);
  const byId=new Map(read.identities.map(row=>[row.id,row]));
  const recordsById=new Map();
  for(const [kind,rows] of Object.entries(read.records))if(Array.isArray(rows))for(const row of rows){
    const id=row.objectRef.id;
    if(!recordsById.has(id))recordsById.set(id,{});
    const tables=recordsById.get(id);(tables[kind]??=[]).push(row);
  }
  const countryGroups=registry?.objects??index.entities.map(row=>({countryId:row.entityId,regimes:[{countryId:row.entityId,regimeId:row.entityId}]}));
  const rowIds=new Map(index.entities.map(row=>[row.entityId,row]));
  const byCountry=new Map(),byRegime=new Map();
  for(const {countryId,regimes} of countryGroups){
    const members=regimes.map(member=>{
      const identity=byId.get(member.regimeId),entry=rowIds.get(member.regimeId);
      if(!identity||!entry)throw Error('Incomplete country regime history: '+member.regimeId);
      const data=recordsById.get(member.regimeId)??{};
      return Object.freeze({countryId,regimeId:member.regimeId,identity,
        geometryRefs:entry.geometryRefs,coverage:entry.coverage,records:Object.freeze(Object.fromEntries(['lifetimes','geometryBindings','parentRelations','propertyBindings'].map(key=>[key,Object.freeze(data[key]??[])])))});
    });
    const object=Object.freeze({id:countryId,regimes:Object.freeze(members)});byCountry.set(countryId,object);
    for(const member of members)byRegime.set(member.regimeId,member);
  }
  return Object.freeze({objects:Object.freeze([...byCountry.values()]),get:id=>byCountry.get(id)??null,regime:id=>byRegime.get(id)??null});
}
