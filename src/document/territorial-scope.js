import { normalizeClippedPolygonGeometry } from '../geometry/polygon-geometry-utils.js';
import { admittedGeometryKey } from '../geometry/geometry-version-store.js';
import { territorialSceneDisplayId } from './territorial-display-identity.js';
import { worldViewChange } from './world-view-change.js';

const polygons = geometry => geometry?.type === 'Polygon' ? [geometry.coordinates]
  : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
const featureFor = (coordinates, entity, onPrecisionDiscard) => {
  if (!coordinates?.length) return null;
  const geometry = normalizeClippedPolygonGeometry({ type: 'MultiPolygon', coordinates }, { onPrecisionDiscard });
  return geometry ? { ...entity, geometry } : null;
};

/** Read model only. Its geometry never replaces canonical entity geometry.
 * parentId here is strictly the administrative/spatial hierarchy. Political
 * dependency relations must not participate in scope geometry.
 */
export function createTerritorialScopeResolver({ entityRepository, clipper }) {
  if (!entityRepository?.list || !entityRepository?.get) {
    throw new TypeError('영역 범위 계산에는 TerritorialEntityRepository가 필요합니다.');
  }
  let sourceEntities = null;
  const scopes = new Map();
  let displayValues = null, displayById = new Map(), labelRefs = null;
  function refresh() {
    const entities = entityRepository.list();
    if (sourceEntities === entities) return;
    const changes = sourceEntities&&worldViewChange(sourceEntities, entities);
    sourceEntities = entities;
    if (changes)return; // stable membership certificate
    const ids = new Set(entities.map(entity => String(entity.id)));
    for (const id of scopes.keys()) if (!ids.has(id)) scopes.delete(id);
  }
  function members(entityId) {
    return entityRepository.descendants(entityId, { kind: 'general' });
  }

  function scope(entityId) {
    refresh();
    const id = String(entityId);
    const entity = entityRepository.get(id);
    const descendants = entity?.properties.entityKind === 'general' ? members(id) : [];
    const signature = [admittedGeometryKey(entity?.geometry), ...descendants.map(unit => `${unit.id}:${admittedGeometryKey(unit.geometry)}`)].join('|');
    const previous = scopes.get(id);
    if (previous?.signature === signature) {
      if (previous.result.entity === entity && descendants.every((unit, index) => unit === previous.result.members[index])) return previous.result;
      const rebind = feature => feature ? { ...entity, geometry: feature.geometry } : null;
      const result = Object.freeze({ entity, members: descendants,
        extent: previous.result.extent === previous.result.entity ? entity : rebind(previous.result.extent), extra: rebind(previous.result.extra),
        precisionDiscards: previous.result.precisionDiscards });
      scopes.set(id, { signature, result });
      return result;
    }
    const base = polygons(entity?.geometry);
    let extent = entity, extra = null;
    const precisionDiscards = [];
    if (descendants.length && base.length) {
      const engine = clipper();
      if (!engine?.union || !engine?.difference) throw new Error('객체 표시 범위 계산에 polygonClipping이 필요합니다.');
      const combined = engine.union(base, ...descendants.map(unit => polygons(unit.geometry)).filter(value => value.length));
      extent = featureFor(combined, entity, item => precisionDiscards.push(Object.freeze({ operation: 'union', ...item }))) || entity;
      extra = featureFor(engine.difference(combined, base), entity, item => precisionDiscards.push(Object.freeze({ operation: 'difference', ...item })));
    }
    const result = Object.freeze({ entity, members: descendants, extent, extra, precisionDiscards: Object.freeze(precisionDiscards) });
    scopes.set(id, { signature, result });
    return result;
  }

  // All presentation consumers share the canonical repository snapshot.
  function displayEntities() {
    const entities = entityRepository.list();
    if (entities !== displayValues) {
      const changed = displayValues&&worldViewChange(displayValues, entities);
      if (changed)for (const i of changed)displayById.set(String(entities[i].id), entities[i]);
      else displayById = new Map(entities.map(entity => [String(entity.id), entity]));
      displayValues = entities;
      labelRefs = null;
    }
    return displayValues;
  }
  function displayFeature(value) {
    displayEntities();
    return displayById.get(String(typeof value === 'object' ? value?.id : value)) || null;
  }
  function labelReferences() {
    const entities = displayEntities();
    if (labelRefs)return labelRefs;
    const roots = new Set(), refs = new Map();
    for (const entity of entities) {
      if (entity.geometryRef===null || entity.properties.entityKind !== 'general' || entity.properties.parentId)continue;
      const id = String(entity.id);
      roots.add(id);
      refs.set(id, {domain:'territorial', type:'entity', id});
    }
    for (const unit of entities) {
      if (unit.geometryRef===null || !unit.properties.parentId)continue;
      refs.set(territorialSceneDisplayId(unit, roots), {domain:'territorial', type:'entity', id:unit.id});
    }
    // Mutable inputs have no stable label identity across calls.
    if (Object.isFrozen(entities) && entities.every(row => Object.isFrozen(row) && Object.isFrozen(row.properties)
      && Object.isFrozen(row.properties.metadata) && Object.isFrozen(row.properties.metadata?.builtinSubunit)))labelRefs = refs;
    return refs;
  }
  return Object.freeze({ members, scope, displayEntities, displayFeature, labelReferences });
}
