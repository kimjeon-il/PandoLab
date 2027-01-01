import { sharedCalculationCore } from '../document/temporal.js';
import { timelineObjectKey } from '../document/timeline-records.js';

export function resolvePhysicalWaterObjects(catalog, date) {
  if (!catalog || !Array.isArray(catalog.identities) || !Array.isArray(catalog.geometries))throw new Error('Missing common physical-water catalog.');
  if (!date)return [];
  const assets = new Map(catalog.geometries.map(row => [JSON.stringify(row.geometryRef), row]));
  const identities = new Map(catalog.identities.map(row => [timelineObjectKey(row.objectRef), row]));
  return sharedCalculationCore.timelineResolveWorld(catalog.timelineRecords, {
    entities:catalog.identities.map(({objectRef, entityKind}) => ({objectRef, entityKind})),
    // The physical water catalog contains only lake polygons, so temporal
    // resolution can check the polygon family before loading coordinates.
    geometryType:ref => assets.has(JSON.stringify(ref)) ? 'Polygon' : '',
  }, date).entities.map(row => ({...row, identity:identities.get(timelineObjectKey(row.objectRef)), assets:assets.get(JSON.stringify(row.geometryRef))}));
}

// After the first native resolution an immutable catalog can omit permanently
// active, unchanged pack entries from subsequent queries. Keep all relations
// together and still apply dated replacements to the complete pack.
const selectionInputs = new WeakMap();
function varyingInputs(catalog, selected) {
  const tr = catalog.timelineRecords;
  if (!catalog.lakeCache || tr.parentRelations?.length || tr.propertyBindings?.length) return catalog;
  const fixed = new Set(selected.filter(row =>
    row.assets?.asset?.sha256 && !row.assets.replaces?.length &&
    catalog.lakeCache.byId[row.objectRef.id] === row.assets.asset.sha256
  ).map(row => row.objectRef.id));
  for (const rows of [tr.lifetimes, tr.geometryBindings]) {
    const seen = new Set();
    for (const {objectRef:{id}, validFrom, validTo} of rows) {
      if (validFrom || validTo || seen.has(id)) fixed.delete(id);
      seen.add(id);
    }
  }
  if (!fixed.size) return catalog;
  const varies = row => !fixed.has(row.objectRef.id);
  const geometryBindings = tr.geometryBindings.filter(varies);
  const refs = new Set(geometryBindings.map(row => JSON.stringify(row.geometryRef)));
  return {
    identities:catalog.identities.filter(varies),
    geometries:catalog.geometries.filter(row => refs.has(JSON.stringify(row.geometryRef))),
    timelineRecords:{...tr, geometryBindings, lifetimes:tr.lifetimes.filter(varies)},
    lakeCache:{byId:Object.fromEntries(Object.entries(catalog.lakeCache.byId).filter(([id]) => !fixed.has(id)))},
  };
}

// A hydro pack is only a rendering cache. The timeline chooses the geometry
// first, including when a lake switches between a cached and a new outline.
export function selectPhysicalWater(catalog, date) {
  const inputs = date && selectionInputs.get(catalog) || catalog;
  const selected = resolvePhysicalWaterObjects(inputs, date);
  if (date && !selectionInputs.has(catalog)) selectionInputs.set(catalog, varyingInputs(catalog, selected));
  const packed = inputs.lakeCache?.byId ?? {};
  const hidden = new Set(Object.keys(packed));
  const rows = [], replaced = new Set();
  for (const row of selected) {
    const id = row.objectRef.id;
    if (!row.assets?.asset?.sha256 || !row.identity) throw new Error('Unresolved lake geometry '+id);
    if (packed[id] === row.assets.asset.sha256) hidden.delete(id);
    else rows.push(row);
  }
  for (const row of selected)for (const ref of row.assets.replaces ?? []) {
    if (ref.domain !== 'hydroBuiltin' || !ref.id) throw new TypeError('Invalid water replacement');
    hidden.add(ref.id);
    replaced.add(ref.id);
  }
  const visible = rows.filter(row => !replaced.has(row.objectRef.id));
  visible.sort((a,b) => timelineObjectKey(a.objectRef).localeCompare(timelineObjectKey(b.objectRef)));
  return {rows:visible, hidden:[...hidden].sort()};
}

export function physicalWaterReferenceView(hidden) {
  const excluded = new Set(hidden);
  return Object.freeze({isActive:id => !excluded.has(String(id))});
}
// Runtime and prepared-mesh generation must concatenate the same selected
// waters in the canonical selection order, including islands and holes.
export function composePhysicalWaterGeometry(waters) {
  return waters.length===1?waters[0]:waters.length?{type:'MultiPolygon', coordinates:waters.flatMap(value => value.type==='Polygon'?[value.coordinates]:value.coordinates)}:null;
}
// Water, its source land derivative and its authoritative catalog identity
// each affect a physical scene. Reuse a prepared context only when all match;
// unrelated territorial/label changes never appear in this key.
export function physicalWaterContextKey(rows, hidden = []) {
  if (!Array.isArray(rows))throw new TypeError('Selected physical water rows are required.');
  const versions = rows.map(row => {
    const land = row?.assets?.land?.sha256, water = row?.assets?.asset?.sha256;
    if (typeof land!=='string'||!land||typeof water!=='string'||!water
      ||!row.objectRef||!row.geometryRef||!row.identity)
      throw new TypeError('Physical water context requires complete source identities and fingerprints.');
    return [row.objectRef, row.geometryRef, land, water, row.identity];
  });
  return JSON.stringify(hidden.length ? [versions, hidden] : versions);
}
