/** SpatialIndex: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createSpatialIndex() {
  let dependencies;
  let geometryBoundsCache;
  let mapObjectSpatialIndex;
  let mapObjectDistributionRowCache;
  let mapObjectSpatialIndexSources;
  let mapObjectGeometryRevisions;
  function connect(ports) {
    if (dependencies) throw new Error('spatial-index already connected');
    dependencies = ports;
  }

  function geometryBounds(geometry) {
    if (!geometry || typeof geometry !== 'object') return [Infinity, Infinity, -Infinity, -Infinity];
    const cached = geometryBoundsCache.get(geometry);
    if (cached) return cached;
    const bounds = (0, dependencies.geometryBounds.coordinateBounds)(geometry.coordinates);
    geometryBoundsCache.set(geometry, bounds);
    return bounds;
  }

  function sameSourceParts(left = [], right = []) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }

  function replaceSpatialDomain(domain, sourceParts, buildRecords) {
    const previous = mapObjectSpatialIndexSources.get(domain);
    if (previous && sameSourceParts(previous, sourceParts)) return false;
    // Repository.list() can allocate a new array for each query. The accepted
    // territorial geometry revision, not that array allocation, invalidates
    // the spatial records. Property-only changes keep IDs/bounds unchanged.
    if (previous && domain === 'territorial' && previous[1] === sourceParts[1]) {
      mapObjectSpatialIndexSources.set(domain, sourceParts.slice());
      return false;
    }
    if (previous && domain === 'distribution' && previous[0]?.length === 0
      && sourceParts[0]?.length === 0) {
      mapObjectSpatialIndexSources.set(domain, sourceParts.slice());
      return false;
    }
    mapObjectSpatialIndex.clearDomain(domain);
    for (const record of buildRecords()) mapObjectSpatialIndex.upsert(record);
    mapObjectSpatialIndexSources.set(domain, sourceParts.slice());
    return true;
  }

  // Caller must first prove exact same IDs, ordering, geometry and hierarchy.
  // Spatial records contain IDs and bounds, not feature property snapshots.
  // Retargeting the source array prevents a pointless coordinate reindex while
  // queries keep using the current accepted C++ projection.
  function retainTerritorialSpatialIndex(entities) {
    const previous = mapObjectSpatialIndexSources?.get('territorial');
    if (!previous||!Array.isArray(entities)
      ||previous[1]!==mapObjectGeometryRevisions.territorial)return false;
    mapObjectSpatialIndexSources.set('territorial', [entities, previous[1]]);
    return true;
  }

  function noteTerritorialChange(entities, {propertyOnly = false} = {}) {
    if (!propertyOnly || !retainTerritorialSpatialIndex(entities)) mapObjectGeometryRevisions.territorial += 1;
  }

  function pointBounds(coordinate) {
    const longitude = Number(coordinate?.[0]);
    const latitude = Number(coordinate?.[1]);
    return Number.isFinite(longitude) && Number.isFinite(latitude)
      ? [longitude, latitude, longitude, latitude]
      : null;
  }

  function rebuildMapObjectSpatialIndex(force = false) {
    if (force) mapObjectSpatialIndexSources.clear();
    let changed = false;
    const territorialEntities = dependencies.territorialModel.entityRepository.list();
    changed = replaceSpatialDomain('label', [dependencies.projectState.state.labels, dependencies.projectState.state.labels?.length || 0, mapObjectGeometryRevisions.label], () => (dependencies.projectState.state.labels || []).flatMap(label => {
      const bounds = pointBounds(label.coordinates);
      return bounds ? [{
        key: `label:${label.id}`, domain: 'label', type: label.kind || 'label', id: label.id, bounds,
      }] : [];
    })) || changed;
    changed = replaceSpatialDomain('generic', [dependencies.projectState.state.genericFeatures, dependencies.projectState.state.genericFeatures?.length || 0, mapObjectGeometryRevisions.generic], () => (dependencies.projectState.state.genericFeatures || []).flatMap(feature => feature?.geometry ? [{
        key: `generic:${feature.id}`, domain: 'generic', type: 'feature', id: feature.id,
        bounds: geometryBounds(feature.geometry),
      }] : [])) || changed;
    changed = replaceSpatialDomain('territorial', [territorialEntities, mapObjectGeometryRevisions.territorial], () => territorialEntities.flatMap(feature => feature?.geometry ? [{
        key: `territorial:entity:${encodeURIComponent(feature.id)}`, domain: 'territorial', type: 'entity', id: feature.id,
        bounds: geometryBounds(feature.geometry),
      }] : [])) || changed;
    const distributionRows = dependencies.domains.renderingDomain?.getDistributionRenderRows?.() || [];
    const oldDistribution = mapObjectSpatialIndexSources.get('distribution')?.[0];
    if (force || (oldDistribution !== distributionRows
      && !(oldDistribution?.length === 0 && distributionRows.length === 0)))
      mapObjectDistributionRowCache.clear();
    changed = replaceSpatialDomain('distribution', [distributionRows], () => distributionRows.map(row => {
      mapObjectDistributionRowCache.set(String(row.id), row);
      return {
        key: `distribution:${row.id}`, domain: 'distribution', type: 'distribution', id: row.id,
        bounds: row.bounds,
      };
    })) || changed;
    changed = replaceSpatialDomain('hydro', [dependencies.projectState.state.hydroEdits, dependencies.projectState.state.hydroEdits?.length || 0, mapObjectGeometryRevisions.hydro], () => (dependencies.projectState.state.hydroEdits || []).flatMap(feature => feature?.geometry && feature.properties?.category === 'lake' ? [{
        key: `hydro:${feature.id}`, domain: 'hydro', type: 'lake', id: feature.id,
        bounds: geometryBounds(feature.geometry),
      }] : [])) || changed;
    return changed;
  }

  function scheduleMapObjectSpatialIndexRebuild() {
    dependencies.projectState.mapWorkScheduler.scheduleIdle('map-object-spatial-index', () => rebuildMapObjectSpatialIndex(), 40);
  }

  function selectionQueryBounds(screenPoint, tolerance = 8) {
    const center = (0, dependencies.mapView.screenToGeo)(screenPoint);
    if (!center) return null;
    const samples = [[0, 0], [-tolerance, 0], [tolerance, 0], [0, -tolerance], [0, tolerance],
      [-tolerance, -tolerance], [tolerance, -tolerance], [-tolerance, tolerance], [tolerance, tolerance]]
      .map(([dx, dy]) => (0, dependencies.mapView.screenToGeo)([screenPoint[0] + dx, screenPoint[1] + dy]))
      .filter(Boolean);
    if (!samples.length) return [center[0], center[1], center[0], center[1]];
    const longitudes = samples.map(coordinate => {
      let value = Number(coordinate[0]);
      while (value - center[0] > 180) value -= 360;
      while (value - center[0] < -180) value += 360;
      return value;
    });
    const latitudes = samples.map(coordinate => Number(coordinate[1]));
    return [Math.min(...longitudes), Math.min(...latitudes), Math.max(...longitudes), Math.max(...latitudes)];
  }

  function indexedMapObjectCandidates(screenPoint) {
    rebuildMapObjectSpatialIndex();
    const bounds = selectionQueryBounds(screenPoint, (0, dependencies.surfaces.isMobile)() ? 18 : 11);
    if (!bounds) return [];
    const startedAt = performance.now();
    const candidates = mapObjectSpatialIndex.query(bounds);
    dependencies.rendering.selectionPerformanceMetrics.indexQueryMs = performance.now() - startedAt;
    dependencies.rendering.selectionPerformanceMetrics.indexedCandidateCount = candidates.length;
    return candidates;
  }

  function indexedDistributionRow(id) {
    return mapObjectDistributionRowCache.get(String(id)) || null;
  }

  function initializeGeometryBoundsCache() {
    (geometryBoundsCache = new WeakMap());
  }

  function initializeMapObjectSpatialIndex() {
    (mapObjectSpatialIndex = (0, dependencies.spatialFactories.createMapObjectSpatialIndex)());

    (mapObjectDistributionRowCache = new Map());

    (mapObjectSpatialIndexSources = new Map());

    (mapObjectGeometryRevisions = { label: 0, generic: 0, territorial: 0, hydro: 0 });
  }

  return Object.freeze({
    connect,
    initializeGeometryBoundsCache,
    initializeMapObjectSpatialIndex,
    get geometryBounds() { return geometryBounds; },
    get indexedDistributionRow() { return indexedDistributionRow; },
    get indexedMapObjectCandidates() { return indexedMapObjectCandidates; },
    get rebuildMapObjectSpatialIndex() { return rebuildMapObjectSpatialIndex; },
    noteTerritorialChange,
    get scheduleMapObjectSpatialIndexRebuild() { return scheduleMapObjectSpatialIndexRebuild; },
  });
}
