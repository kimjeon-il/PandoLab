// GIS-only identity and overlay planning.
// No Worker, DOM, editor state, or project mutation owner.

const text = value => String(value ?? '');

export function createCountryImportMergePlanner({
  clipper,
  clone,
  featureCountryId,
  countryName,
  geometryBounds,
  boundsOverlap,
  normalizeGeometry,
  geometryCoordinates,
  planarArea,
  areaKm2,
  validateCountryCollection,
}) {
  function mergeImportedCountryProperties(existing, imported, geometry) {
    const importedId = text(existing?.id || imported?.id);
    const existingProperties = existing?.properties || {};
    const importedProperties = imported?.properties || {};
    const properties = {
      name: text(existingProperties.name || importedProperties.name || importedId),
    };
    const validFrom = text(existingProperties.validFrom || importedProperties.validFrom);
    const validTo = text(existingProperties.validTo || importedProperties.validTo);
    if (validFrom) properties.validFrom = validFrom;
    if (validTo) properties.validTo = validTo;
    return {
      type: 'Feature',
      id: importedId,
      properties,
      geometry,
    };
  }

  return async function planMerge(currentCountries, importedCountries, strategy) {
    if (!clipper?.union || !clipper?.difference || !clipper?.intersection) throw new Error('국가 병합 연산 엔진을 불러오지 못했습니다.');
    // Only an affected wrapper is written; source geometries remain read-only.
    const current = (currentCountries?.features || []).map(feature => ({ ...feature }));
    const imported = (clone(importedCountries)?.features || []).map((feature, index) => {
      feature.id = featureCountryId(feature, index);
      return feature;
    });
    const incomingIds = imported.map(feature => text(feature?.id));
    const incomingSet = new Set(incomingIds);
    if (!incomingIds.length) throw new Error('병합할 국가 객체가 없습니다.');
    if (incomingSet.has('') || incomingSet.size !== incomingIds.length) {
      throw new Error('가져온 국가 ID 연결 결과가 비어 있거나 중복되었습니다.');
    }
    const affectedIds = incomingSet;
    const lookup = new Map(current.map((feature, index) => [text(feature.id), index]));
    const existingIndices = incomingIds.map(id => lookup.get(id) ?? -1);
    const unaffectedIndices = current.map((_, index) => index).filter(index => !incomingSet.has(text(current[index].id)));
    const matched = existingIndices.filter(index => index >= 0).length;
    const counts = {
      matched,
      added: imported.length - matched,
      replaced: 0,
      subtracted: 0,
      deleted: 0,
      overlapAreaKm2: 0,
      residualOverlapAreaKm2: 0,
    };
    let result;
    let importedRawUnion, importedBounds, overlap;
    const incomingBounds = [], remainders = new Map();
    const operations = { // Geometry callbacks use the imported union for index -1.
      prepare() {
        importedRawUnion = normalizeGeometry(clipper.union(...imported.map(feature => feature.geometry.coordinates)));
        if (!importedRawUnion) throw new Error('가져온 영토를 결합할 수 없습니다.');
      },
      bounds(index, currentIndex) {
        const existing = current[currentIndex];
        return index >= 0
          ? boundsOverlap(incomingBounds[index] ??= geometryBounds(imported[index].geometry), geometryBounds(existing.geometry))
          : boundsOverlap(geometryBounds(existing.geometry), importedBounds ??= geometryBounds(importedRawUnion));
      },
      intersection(index, currentIndex) {
        const existing = current[currentIndex];
        overlap = index >= 0
          ? normalizeGeometry(clipper.intersection(imported[index].geometry.coordinates, existing.geometry.coordinates))
          : normalizeGeometry(clipper.intersection(existing.geometry.coordinates, importedRawUnion.coordinates));
        return overlap ? planarArea(geometryCoordinates(overlap)) : null;
      },
      area() { return areaKm2(overlap); },
      subtract(index) {
        const remainder = normalizeGeometry(clipper.difference(current[index].geometry.coordinates, importedRawUnion.coordinates));
        remainders.set(index, remainder);
        return !!remainder;
      },
    };

    function visit(incoming, index) {
      if (!operations.bounds(incoming, index) || !(operations.intersection(incoming, index) > 1e-8)) return false;
      counts.overlapAreaKm2 += operations.area();
      return true;
    }
    if (strategy === 'id-replace') {
      counts.replaced = matched;
      const unaffected = unaffectedIndices.map(index => current[index]);
      result = [...unaffected];
      result.push(...imported.map((feature, index) => mergeImportedCountryProperties(
        existingIndices[index] < 0 ? undefined : current[existingIndices[index]],
        feature,
        clone(feature.geometry),
      )));
      for (let i = 0; i < imported.length; i++) for (const index of unaffectedIndices) visit(i, index);
      return {
        countriesData: { type: 'FeatureCollection', features: result },
        counts,
        affectedIds: [...affectedIds],
        canCommit: counts.overlapAreaKm2 <= 0.001,
      };
    }

    operations.prepare();
    const donorIds = [];
    result = [];
    for (const currentIndex of unaffectedIndices) {
      const existing = current[currentIndex];
      const id = text(existing?.id);
      if (!visit(-1, currentIndex)) {
        result.push(existing);
        continue;
      }
      affectedIds.add(id);
      donorIds.push(id);
      counts.subtracted += 1;
      if (!operations.subtract(currentIndex)) {
        counts.deleted += 1;
        continue;
      }
      existing.geometry = remainders.get(currentIndex);
      result.push(existing);
    }
    for (const [index, incoming] of imported.entries()) {
      const existing = existingIndices[index] < 0 ? undefined : current[existingIndices[index]];
      const geometry = clone(incoming.geometry);
      if (!geometry) throw new Error(`${countryName(incoming)} 영토를 결합할 수 없습니다.`);
      result.push(mergeImportedCountryProperties(existing, incoming, geometry));
    }
    const countriesData = { type: 'FeatureCollection', features: result };
    counts.residualOverlapAreaKm2 = (await validateCountryCollection(countriesData, affectedIds)).overlapAreaKm2;
    return {
      countriesData,
      counts,
      affectedIds: [...affectedIds],
      donorIds,
      transferredGeometry: clone(importedRawUnion),
      canCommit: counts.residualOverlapAreaKm2 <= 0.001,
    };
  };
}
