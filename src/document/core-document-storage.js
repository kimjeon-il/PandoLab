import { createCanonicalGeometryVersionStore as createGeometryVersionStore } from '../geometry/geometry-version-store.js';
import { fields, refKey, invalid, freeze } from './core-read-contract.js';
import { copyCoreMetadataRecord } from './core-metadata-pages.js';

export function loadAcceptedStorage(value, reuse) {
  if (!value || !Array.isArray(value.geometries)) invalid('A complete accepted C++ storage snapshot is required after document load.');
  for (const field of Object.values(fields)) if (!Array.isArray(value[field]))
    invalid(`Required accepted C++ loaded domain is missing: ${field}`);
  const {geometries:geometryRows, ...properties} = value;
  const candidate = copyCoreMetadataRecord(properties);
  if (Object.hasOwn(candidate,'geometryResources')) {
    const rows = candidate.geometryResources;
    if (!Array.isArray(rows))invalid('Invalid Core geometry resource catalog.');
    const keys = new Set();
    for (const row of rows) {
      if (!row||typeof row.id!=='string'||!row.id||!Number.isSafeInteger(row.version)||row.version<1
        ||!['Polygon','MultiPolygon','LineString','MultiLineString'].includes(row.type)
        ||!/^[a-f0-9]{64}$/.test(row.contentSha256)||!Number.isSafeInteger(row.decodedBytes)
        ||row.decodedBytes<=0)invalid('Invalid Core geometry resource declaration.');
      const key = refKey(row);
      if(keys.has(key))invalid('Duplicate Core geometry resource declaration.');
      keys.add(key);
    }
  }
  const geometries = createGeometryVersionStore(geometryRows, {reuse});
  return {project:freeze({...candidate, geometries:geometries.snapshot()}), geometries};
}

export function candidateForGeometryAdmission(project, geometries, delta, verified) {
  if(!Array.isArray(delta.admitted)||!Array.isArray(delta.removed))
    invalid('A Core geometry resource receipt is required.');
  if(!delta.admitted.length&&!delta.removed.length)return null;
  const incoming=new Map((verified?.resources||[]).map(row=>[refKey(row),row]));
  const hashes=new Map((verified?.descriptors||[]).map(row=>[refKey(row),row.contentSha256]));
  const removed=new Set(delta.removed.map(refKey)),admitted=new Set();
  const rows=delta.admitted.map(ref=>{
    const key=refKey(ref),payload=incoming.get(key);
    if(!payload||admitted.has(key)||removed.has(key)||geometries.get(ref))
      invalid('Core geometry receipt does not match the submitted immutable resource.');
    admitted.add(key);
    return {id:ref.id,version:ref.version,geojson:JSON.parse(payload.source)};
  });
  for(const ref of delta.removed)if(!geometries.get(ref))invalid('Unknown evicted geometry resource.');
  const entries=project.geometries.filter(row=>!removed.has(refKey(row))).concat(rows);
  const next=createGeometryVersionStore(entries,{reuse:geometries,verifiedContentHashes:hashes});
  return {project:freeze({...project,geometries:next.snapshot()}), geometries:next};
}
