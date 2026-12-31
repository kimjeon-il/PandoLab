// Pure map-entity display identity shared by GIS generation and Viewer.
// No Core/WASM or timeline dependency is permitted here.

export function builtinSubunitSourceId(feature) {
  const sourceId = feature?.properties?.metadata?.builtinSubunit?.sourceCountryId;
  return typeof sourceId==='string'&&sourceId
    &&feature?.properties?.entityKind==='general'
    &&!!feature.properties.parentId
    ?sourceId:'';
}
export function territorialSceneDisplayId(feature, countryIds) {
  if (feature.properties?.entityKind==='general'&&!feature.properties.parentId) return String(feature.id);
  const sourceId = builtinSubunitSourceId(feature);
  return sourceId&&!countryIds.has(sourceId)?sourceId:`territorial:entity:${feature.id}`;
}
