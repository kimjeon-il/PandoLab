import { resourceKey, resourceUpdate } from '../runtime/resource-dependency-policy.js';
import { geometryReferenceFor, featureGeometryKey } from '../geometry/geometry-version-store.js';
import { worldViewChange } from './world-view-change.js';
// A fast path is allowed only for *verified* presentation-only differences.
// The full Core and renderer path stays authoritative for any uncertainty.
function sameValue(left, right, budget) {
  if (Object.is(left, right))return true;
  if (--budget.remaining<0)return false;
  if (!left||!right||typeof left!=='object'||typeof right!=='object'
    ||Array.isArray(left)!==Array.isArray(right))return false;
  const keys = Object.keys(left), other = Object.keys(right);
  if (keys.length!==other.length||keys.some(key => !Object.hasOwn(right, key)))return false;
  return keys.every(key => sameValue(left[key], right[key], budget));
}
function sameGeometry(left, right) {
  // Only the canonical geometry registry proves deep immutability when both
  // features retain the exact same object. A shallow Object.freeze is unsafe.
  if (left===right)return left==null||!!geometryReferenceFor(left);
  if (!left||!right||typeof left!=='object'||typeof right!=='object')return false;
  const a = geometryReferenceFor(left), b = geometryReferenceFor(right);
  return !!a&&!!b&&a.id===b.id&&a.version===b.version;
}
const presentationField = (owner, key) => owner===''&&key==='name'
  ||owner==='style'&&key==='color'
  ||owner==='metadata'&&['nameDetails','nameSource','flagDataUrl'].includes(key);
function sameOtherProperties(left, right, owner = '', budget) {
  if (Object.is(left, right))return true;
  if (--budget.remaining<0)return false;
  if (!left||!right||typeof left!=='object'||typeof right!=='object'
    ||Array.isArray(left)!==Array.isArray(right))return false;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (presentationField(owner, key))continue;
    if (owner===''&&(key==='metadata'||key==='style')) {
      if (!sameOtherProperties(left[key]??{}, right[key]??{}, key, budget))return false;
      continue;
    }
    if (!Object.hasOwn(left, key)||!Object.hasOwn(right, key)
      ||!sameOtherProperties(left[key], right[key], owner?owner+'.'+key:key, budget))return false;
  }
  return true;
}

/**
 * No ID, order, hierarchy, geometry content, geometry version or unrelated
 * property may change. The returned IDs affect paint/labels only; both
 * queries and Core admission retain their existing authoritative contracts.
 */
export function classifyTerritorialPropertyOnly(previous, next, knownIndices = null) {
  if (!Array.isArray(previous)||!Array.isArray(next)||previous.length!==next.length)return null;
  const paintChangedIds = [], labelChangedIds = [];
  // Bound comparisons of unrelated metadata. Geometry uses its registered identity.
  const budget = {remaining:50000};
  const indices = knownIndices??previous.keys();
  for (const index of indices) {
    const before = previous[index], after = next[index];
    if (!before||!after||before.id!==after.id||before.id==null)return null;
    if (before===after)continue;
    const beforeKeys = Object.keys(before).filter(key => key!=='geometry'&&key!=='properties');
    const afterKeys = Object.keys(after).filter(key => key!=='geometry'&&key!=='properties');
    if (beforeKeys.length!==afterKeys.length
      ||beforeKeys.some(key => !Object.hasOwn(after, key)||!sameValue(before[key], after[key], budget))
      ||!sameGeometry(before.geometry, after.geometry)
      ||!sameOtherProperties(before.properties, after.properties,'', budget))return null;
    const left = before.properties||{}, right = after.properties||{};
    if (!Object.is(left.style?.color, right.style?.color))paintChangedIds.push(String(after.id));
    // Flags belong to the detail panel. They do not change globe text.
    if (!Object.is(left.name, right.name)
      ||!sameValue(left.metadata?.nameDetails, right.metadata?.nameDetails, budget))
      labelChangedIds.push(String(after.id));
  }
  return Object.freeze({paintChangedIds:Object.freeze(paintChangedIds),
    labelChangedIds:Object.freeze(labelChangedIds)});
}

/** Canonical membership changes; derived metadata never substitutes for the C++ projection. */
export function territorialMembershipDelta(previous, next) {
  if (!Array.isArray(previous)||!Array.isArray(next))
    throw new TypeError('Accepted territorial projections are required.');
  const oldIds = new Set(previous.map(row => String(row.id)));
  const newIds = new Set(next.map(row => String(row.id)));
  const addedIds = Object.freeze([...newIds].filter(id => !oldIds.has(id)));
  const removedIds = Object.freeze([...oldIds].filter(id => !newIds.has(id)));
  return Object.freeze({addedIds, removedIds, changed:addedIds.length>0||removedIds.length>0});
}

/** Empty detached startup input; C++ admits it before editable data is loaded. */
export function createEmptyTerritorialState() {
  const geometries = Object.freeze([]);
  return { territorialEntities: [], timelineRecords: { schemaVersion: 3, lifetimes: [], geometryBindings: [], parentRelations: [], propertyBindings: [] },
    geometries: Object.freeze({ snapshot: () => geometries, get: () => null }) };
}

/** Read-only current-world projection of the sole C++ document session. */
export function createTerritorialEntityStore({ documentModel, documentClient, onEntitiesReplaced = () => {} } = {}) {
  for (const method of ['territorialViews','list'])
    if (typeof documentModel?.[method]!=='function') throw new TypeError(`The accepted C++ territorial projection is required: ${method}.`);
  for (const method of ['subscribeTransitions'])
    if (typeof documentClient?.[method]!=='function') throw new TypeError(`The same C++ document owner is required: ${method}.`);
  let previous = documentModel.territorialViews();
  let classification = null;
  function presentationChange(before, after) {
    if (classification?.before===before && classification.after===after)return classification.result;
    const result = classifyTerritorialPropertyOnly(before, after, worldViewChange(before, after));
    classification = {before, after, result};
    return result;
  }
  const dependencies = rows => ({ source: 'territorial-root-geometry',
    content: resourceKey(rows.filter(feature => feature.properties.entityKind === 'general' && !feature.properties.parentId)
      .map(feature => [feature.id, featureGeometryKey(feature)])), preparation: 'roots-v1', context: null, presentation: 'roots' });
  const unsubscribe = documentClient.subscribeTransitions(() => {
    const next = documentModel.territorialViews(), prior = previous;
    if (next===prior)return;
    const indices = worldViewChange(prior, next);
    let changedIds;
    if (indices)changedIds = new Set(indices.map(i => next[i].id));
    else {
      const before = new Map(prior.map(row => [row.id, row])), after = new Map(next.map(row => [row.id, row]));
      changedIds = new Set([...before.keys(), ...after.keys()].filter(id => before.get(id)!==after.get(id)));
    }
    previous = next;
    if (changedIds.size) {
      const presentationOnly = presentationChange(prior, next);
      const rootGeometry = row => row.properties.entityKind==='general'&&!row.properties.parentId?featureGeometryKey(row):null;
      const rootGeometryChanged = presentationOnly===null
        ?indices?indices.some(i => rootGeometry(prior[i])!==rootGeometry(next[i])):resourceUpdate(dependencies(prior), dependencies(next)).prepare:false;
      onEntitiesReplaced(next, {changedIds, previous:prior, rootGeometryChanged,
        propertyOnly:presentationOnly!==null,
        paintChangedIds:presentationOnly?.paintChangedIds||[],
        labelChangedIds:presentationOnly?.labelChangedIds||[]});
    }
  });
  return Object.freeze({ snapshot: documentModel.territorialViews, identities: () => documentModel.list('territorial'),
    presentationChange, dispose: unsubscribe });
}
