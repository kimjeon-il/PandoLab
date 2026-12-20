import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { encodePolygonBlock } from '../../src/data/polygon-coordinate-block.js';
import { buildJointDisplayEdition, applyHistoricalLsibDisplay, applyLsibDisplay, buildArchivedTerritorialRestoration, buildHistoricalModernReuseAlignment, buildHistoricalViewerIntegration, buildLsibDisplayEdition, coordinateDigest, verifyNeAlignmentChanges } from '../../tools/build/reviewed-border-edition.mjs';
import { encodeBuiltinCountries, finalizeBuiltinWorldFiles } from '../../tools/data/builtin-country-bytes.mjs';
import { assertHistoricalCompiledChanges, historicalLsibDisplayEvidencePath, lsibDisplayEvidencePath, worldPolygonsDisplayEvidencePath } from '../../tools/gis/historical-display-review.mjs';

const polygon = size => ({ type: 'Polygon', coordinates: [[[0, 0], [size, 0], [0, size], [0, 0]]] });
const objectRef = { id: 'ROU', domain: 'territorial' };
const geometryRef = { id: 'old', version: 1 };
const original = { objectRef, geometryRef, validFrom: '1950-01-01', validTo: null, sourceVersionId: 'test:version' };
const originalCountry = {
  entityId: 'ROU',
  sourceBindings: [original],
  geometries: [{ ...geometryRef, geojson: polygon(1) }],
  timelineRecords: { geometryBindings: [{ ...original, id: 'display' }] },
  identity: { properties: { metadata: { historicalTimeline: {
    entityId: 'state:ROU', geometryVersions: [{
      versionId: original.sourceVersionId, validFrom: original.validFrom, validTo: null,
      historicalProvenance: { worldPolygonsDisplay: [{
        validFrom: original.validFrom, validTo: null, featureId: '2c6696e3-17b7-4dec-b599-50901cccf1ed',
      }] },
    }],
  } } } },
};
const feature = {
  type: 'Feature',
  id: 'ROU',
  properties: { sourceEntityId: 'state:ROU', before: geometryRef, wpIds: ['2c6696e3-17b7-4dec-b599-50901cccf1ed'] },
  geometry: polygon(2),
};
const cutoff = { displayValidFrom: '2026-11-26', previousDisplayThrough: '2026-11-25' };

test('NE alignment closes a reviewed gap only with reciprocal edges and a complete partition', () => {
  const rectangle = (west, east) => ({ type: 'Polygon', coordinates: [[
    [west, 0], [east, 0], [east, 1], [west, 1], [west, 0],
  ]] });
  const before = new Map([['south', rectangle(0, 0.9)], ['north', rectangle(1.1, 2)]]);
  const candidate = {
    target: 'south', sections: [],
    changes: [{ id: 'south', geometry: rectangle(0, 1) }, { id: 'north', geometry: rectangle(1, 2) }],
    partition: {
      outer: [[0, 0], [1, 0], [2, 0], [2, 1], [1, 1], [0, 1], [0, 0]],
      connected: ['south', 'north'],
      shared: [{ owners: ['south', 'north'], coordinates: [[1, 0], [1, 1]] }],
    },
  };
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  candidate.changes[1].geometry = rectangle(1.0001, 2);
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /must be reciprocal/);
});

test('NE alignment carries the same moved vertices to the reciprocal border', () => {
  const target = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [2, 0], [2, 1], [0, 1], [0, 0]]] };
  const peer = { type: 'Polygon', coordinates: [[[2, 0], [1, 0], [0, 0], [0, -1], [2, -1], [2, 0]]] };
  const section = { owner: 'BGR', indices: [0, 2], status: 'corrected', beforeMetres: [[20, 30], [20, 30]], afterMetres: [[10, 20], [10, 20]] };
  const before = new Map([['ROU', target], ['BGR', peer]]);
  const candidate = { target: 'ROU', sections: [section, { owner: 'COAST', indices: [2, 5], status: 'held' }],
    changes: [{ id: 'ROU', geometry: structuredClone(target) }, { id: 'BGR', geometry: structuredClone(peer) }] };
  candidate.changes.forEach(row => { row.geometry.coordinates[0][1][1] = .01; });
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  section.afterMetres = [[20, 20], [20, 20]];
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  candidate.changes[1].geometry.coordinates[0][3][1] -= .01;
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /shared boundary/);
});

test('NE alignment moves a shared boundary at the ring seam', () => {
  const ring = coordinates => ({ type: 'Polygon', coordinates: [coordinates] });
  const target = ring([[1, 0], [2, 0], [2, 1], [0, 1], [0, 0], [1, 0]]);
  const peer = ring([[2, 0], [1, 0], [0, 0], [0, -1], [2, -1], [2, 0]]);
  const before = new Map([['FRA', target], ['BEL', peer]]);
  const distances = { beforeMetres: [[1600, 1700], [1400, 1800]], afterMetres: [[400, 500], [400, 500]] };
  const candidate = {
    target: 'FRA',
    sections: [
      { owner: 'BEL', indices: [0, 1], status: 'corrected', ...distances },
      { owner: 'COAST', indices: [1, 4], status: 'held' },
      { owner: 'BEL', indices: [4, 5], status: 'corrected', ...distances },
    ],
    changes: [
      { id: 'FRA', geometry: ring([[1, .1], [2, 0], [2, 1], [0, 1], [0, 0], [1, .1]]) },
      { id: 'BEL', geometry: ring([[2, 0], [1, .1], [0, 0], [0, -1], [2, -1], [2, 0]]) },
    ],
  };
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  candidate.changes[1].geometry = peer;
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /shared boundary/);
  candidate.changes[1].geometry = ring([[2, 0], [1, .1], [0, 0], [0, -1], [2, -1], [2, 0]]);
  candidate.sections[2].status = 'held';
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /verified endpoints/);
});

test('NE alignment updates all three copies of a surveyed junction and its third arm', () => {
  const ring=coordinates=>({type:'Polygon',coordinates:[coordinates]});
  const target=ring([[0,0],[1,0],[2,0],[2,1],[0,1],[0,0]]);
  const west=ring([[1,0],[0,0],[0,-1],[1,-1],[1,-.5],[1,0]]);
  const east=ring([[2,0],[1,0],[1,-.5],[1,-1],[2,-1],[2,0]]);
  const before=new Map([['ROU',target],['HUN',west],['SRB',east]]);
  const distances={beforeMetres:[[1600,1700],[1400,1800]],afterMetres:[[400,500],[400,500]]};
  const junction={index:1,before:[1,0],after:[1.1,.05],peers:['HUN','SRB'],
    source:{url:'https://example.org/survey',datum:'ETRS89'},
    third:{sourceId:'fixture-line',before:[[1,0],[1,-.5],[1,-1]],after:[[1.1,.05],[1.05,-.5],[1,-1]],...distances}};
  const candidate={target:'ROU',junctions:[junction],sections:[
    {owner:'HUN',indices:[0,1],status:'corrected',...distances},
    {owner:'SRB',indices:[1,2],status:'corrected',...distances},
    {owner:'COAST',indices:[2,5],status:'held'},
  ],changes:[...before].map(([id,geometry])=>({id,geometry:structuredClone(geometry)}))};
  for (const {geometry} of candidate.changes) {
    geometry.coordinates[0]=geometry.coordinates[0].map(([x,y]) => x===1&&y===0 ? junction.after : x===1&&y===-.5 ? [1.05,-.5] : [x,y]);
  }
  assert.doesNotThrow(()=>verifyNeAlignmentChanges(candidate,before));
  junction.third.before[1]=[0,-.5];
  assert.throws(()=>verifyNeAlignmentChanges(candidate,before),/third arm/);
});

test('NE alignment moves the closing vertex of an enclave and its reciprocal hole', () => {
  const enclave = { type: 'Polygon', coordinates: [[[1, 1], [2, 1], [1, 2], [1, 1]]] };
  const host = { type: 'Polygon', coordinates: [polygon(5).coordinates[0], [[1, 1], [1, 2], [2, 1], [1, 1]]] };
  const before = new Map([['SMR', enclave], ['ITA', host]]);
  const candidate = { target: 'SMR', sections: [
    { owner: 'ITA', indices: [0, 3], status: 'corrected', beforeMetres: [[20, 30], [20, 30]], afterMetres: [[10, 20], [10, 20]] },
  ], changes: [...before].map(([id, geometry]) => ({ id, geometry: structuredClone(geometry) })) };
  const surveyed = [1.01, 1.02];
  for (const [change, ring] of [[candidate.changes[0], 0], [candidate.changes[1], 1]]) {
    change.geometry.coordinates[ring][0] = surveyed;
    change.geometry.coordinates[ring][3] = surveyed;
  }
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  candidate.changes[1].geometry.coordinates[1][3] = [1, 1];
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /shared boundary/);
});

test('NE alignment keeps both countries joined at a reviewed coastal outlet', () => {
  const target = { type: 'Polygon', coordinates: [[[0, 0], [2, 0], [2, 1], [0, 1], [0, 0]]] };
  const peer = { type: 'Polygon', coordinates: [[[2, 0], [0, 0], [0, -1], [2, -1], [2, -.5], [2, 0]]] };
  const before = new Map([['BGR', target], ['TUR', peer]]);
  const metrics = { beforeMetres: [[1400, 1600], [1300, 1500]], afterMetres: [[300, 500], [400, 500]] };
  const junction = {
    kind: 'coast', index: 1, before: [2, 0], after: [2.075, .025], peers: ['TUR'],
    source: { url: 'https://example.org/river-outlet', datum: 'WGS84' },
    third: { sourceId: 'shoreline', before: [[2, 0], [2, -.5], [2, -1]], after: [[2.075, .025], [2.04, -.5], [2, -1]], ...metrics },
  };
  const candidate = {
    target: 'BGR', junctions: [junction],
    sections: [
      { owner: 'TUR', indices: [0, 1], status: 'corrected', ...metrics },
      { owner: 'COAST', indices: [1, 4], status: 'corrected', ...metrics },
    ],
    changes: [...before].map(([id, geometry]) => ({ id, geometry: structuredClone(geometry) })),
  };
  candidate.changes[0].geometry.coordinates[0][1] = junction.after;
  candidate.changes[1].geometry.coordinates[0][0] = junction.after;
  candidate.changes[1].geometry.coordinates[0][4] = junction.third.after[1];
  candidate.changes[1].geometry.coordinates[0][5] = junction.after;
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  junction.third.before = [[2, 0], [0, 0], [2, -1]];
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /third arm/);
});

test('NE alignment limits a multipart country edit to the reviewed exterior', () => {
  const asia = [[[10, 0], [11, 0], [10, 1], [10, 0]]];
  const thrace = [[[0, 0], [1, 0], [2, 0], [2, 1], [0, 1], [0, 0]]];
  const islands = [[[5, 0], [6, 0], [5, 1], [5, 0]]];
  const target = { type: 'MultiPolygon', coordinates: [asia, thrace, islands] };
  const before = new Map([['TUR', target]]);
  const geometry = structuredClone(target);
  geometry.coordinates[1][0][1] = [1, .05];
  const candidate = {
    target: 'TUR', partIndex: 1, changes: [{ id: 'TUR', geometry }],
    sections: [{ owner: 'COAST', indices: [0, 5], status: 'corrected',
      beforeMetres: [[250, 480], [210, 410]], afterMetres: [[150, 280], [130, 270]] }],
  };
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  geometry.coordinates[2][0][1] = [6, .1];
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /unreviewed|unchanged/);
  candidate.sections.push({ ...candidate.sections[0], partIndex: 2, indices: [0, 3] });
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  candidate.sections[1].indices = [0, 2];
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /complete exterior/);
  candidate.sections[1].indices = [0, 3];
  geometry.coordinates[2][0][0] = geometry.coordinates[2][0][3] = [5, .05];
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  geometry.coordinates[2][0][3] = [5, .1];
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /verified endpoints/);
});

test('NE alignment merges a reviewed coastal component into its corrected exterior', () => {
  const sliver = [[[1, -.2], [1.2, -.2], [1.2, -.3], [1, -.2]]];
  const mainland = [[[0, 0], [1, 0], [2, 0], [2, 1], [0, 1], [0, 0]]];
  const island = [[[4, 0], [5, 0], [4, 1], [4, 0]]];
  const geo = { type: 'MultiPolygon', coordinates: [sliver, mainland, island] };
  const nextMainland = [[[0, 0], [1, -.3], [2, 0], [2, 1], [0, 1], [0, 0]]];
  const geometry = { type: 'MultiPolygon', coordinates: [nextMainland, island] };
  const before = new Map([['FRA', geo]]);
  const candidate = {
    target: 'FRA',
    partIndex: 1,
    changes: [{ id: 'FRA', geometry }],
    sections: [{ owner: 'COAST', indices: [0, 5], status: 'corrected',
      beforeMetres: [[500, 600], [400, 500]], afterMetres: [[200, 300], [200, 300]] }],
    coastalMerges: [{ partIndex: 0, intoPartIndex: 1, source: { url: 'https://example.org/shore', datum: 'WGS84' } }],
  };
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  assert.throws(() => verifyNeAlignmentChanges({ ...candidate, coastalMerges: [] }, before), /ring structure/);
  assert.throws(() => verifyNeAlignmentChanges({
    ...candidate,
    coastalMerges: [{ ...candidate.coastalMerges[0], intoPartIndex: 2 }],
  }, before), /coastal component merge/);
  before.set('NEIGHBOR', { type: 'Polygon', coordinates: [[[1.2, -.2], [1, -.2], [.8, -.6], [1.2, -.2]]] });
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /merge changes a shared boundary/);
});

test('NE alignment separates a reviewed coastal island without moving unrelated geometry', () => {
  const oldMainland = [[[0, 0], [3, 0], [3, .6], [4, .6], [4, 0], [5, 0], [5, 1.4],
    [4, 1.4], [4, .8], [3, .8], [3, 2], [0, 2], [0, 0]]];
  const mainland = [[[0, 0], [3, 0], [3, .3], [3, .8], [3, 1.2], [3, 1.6], [3, 2], [0, 2], [0, 0]]];
  const island = [[[4, 0], [5, 0], [5, 1.4], [4, 1.4], [4, 0]]];
  const unchanged = [[[7, 0], [8, 0], [8, 1], [7, 0]]];
  const before = new Map([['AZE', { type: 'MultiPolygon', coordinates: [oldMainland, unchanged] }]]);
  const candidate = {
    target: 'AZE',
    sections: [],
    changes: [{ id: 'AZE', geometry: { type: 'MultiPolygon', coordinates: [mainland, unchanged, island] } }],
    coastalSplit: {
      partIndex: 0, indices: [1, 10],
      source: { url: 'https://example.org/shore', datum: 'WGS84' },
      beforeMetres: [[600, 800], [450, 600]], afterMetres: [[300, 400], [200, 300]],
    },
  };
  assert.doesNotThrow(() => verifyNeAlignmentChanges(candidate, before));
  const displaced = structuredClone(candidate);
  displaced.changes[0].geometry.coordinates[1][0][1] = [8.1, 0];
  assert.throws(() => verifyNeAlignmentChanges(displaced, before), /unreviewed polygon/);
  const overlapping = structuredClone(candidate);
  overlapping.changes[0].geometry.coordinates[2] = [[[2.8, 0], [5, 0], [5, 1.4], [2.8, 1.4], [2.8, 0]]];
  assert.throws(() => verifyNeAlignmentChanges(overlapping, before), /separated/);
  before.set('NEIGHBOR', { type: 'Polygon', coordinates: [[[4, .6], [3, .6], [3.2, .5], [4, .5], [4, .6]]] });
  assert.throws(() => verifyNeAlignmentChanges(candidate, before), /shared boundary/);
});

test('archived display restoration preserves the current roster and binding dates', () => {
  function country(id, size, date, historical = false) {
    const result = structuredClone(originalCountry);
    const sourceId = 'state:' + id;
    const geometryRef = { id: id + ':' + size, version: 1 };
    const binding = { ...original, objectRef: { domain: 'territorial', id }, geometryRef, validFrom: date };
    result.schemaVersion = 2;
    result.entityId = result.identity.id = id;
    result.sourceBindings = [binding];
    result.geometries = [{ ...geometryRef, geojson: polygon(size) }];
    result.timelineRecords = { schemaVersion: 3, lifetimes: [], parentRelations: [], propertyBindings: [],
      geometryBindings: [{ ...binding, id: id + ':display' }] };
    const timeline = result.identity.properties.metadata.historicalTimeline;
    timeline.entityId = sourceId;
    if (historical) {
      const past = { ...binding, validFrom: '1950-01-01', validTo: '2026-11-25' };
      result.sourceBindings.unshift(past);
      result.timelineRecords.geometryBindings.unshift({ ...past, id: id + ':past' });
      timeline.geometryVersions[0].historicalProvenance.historicalLsibDisplay = [past];
    }
    return result;
  }
  const indexPath = 'builtin/index.json';
  function edition(countries) {
    const index = { schema: 'pandolab-builtin-world', schemaVersion: 2, entities: countries.map(({entityId}) => ({entityId})) };
    const files = finalizeBuiltinWorldFiles(index, encodeBuiltinCountries(index, countries, new Map()));
    const read = path => files.get(path.slice('builtin/'.length));
    return { index, read, readFiles: paths => new Map(paths.map(path => [path, read(path)])) };
  }
  const archived = edition([country('ROU', 1, '1950-01-01'), country('DEL', 1, '1950-01-01')]);
  const current = edition([country('ROU', 2, '2026-11-26', true), country('NEW', 2, '2026-11-26')]);
  const result = buildArchivedTerritorialRestoration({
    baseline: 'a'.repeat(40), donorRevision: 'b'.repeat(40), indexPath,
    readBaseline: current.read, readDonor: archived.read,
    readBaselineFiles: current.readFiles, readDonorFiles: archived.readFiles,
  });
  const next = JSON.parse(result.files.get(indexPath));
  assert.deepEqual(next.entities.map(row => row.entityId), ['ROU', 'NEW']);
  assert.deepEqual(next.entities[1], current.index.entities[1]);
  const dates = index => index.readIndex.records.geometryBindings.map(({geometryRef, ...row}) => row);
  assert.deepEqual(dates(next), dates(current.index));
  assert.deepEqual(next.readIndex.records.geometryBindings.filter(row => row.objectRef.id === 'ROU')
    .map(row => row.geometryRef.id), ['ROU:1', 'ROU:1']);
});

test('historical modern reuse changes only dated geometry and checks the donor pin', () => {
  const country = structuredClone(originalCountry);
  country.schemaVersion = 2;
  country.identity.id = country.entityId;
  Object.assign(country.timelineRecords, { schemaVersion: 3, lifetimes: [], parentRelations: [], propertyBindings: [] });
  const current = country.sourceBindings[0];
  current.validFrom = '2026-11-26';
  const historical = { ...current, validFrom: '1950-01-01', validTo: '2026-11-25' };
  const periods = [{ ...historical, validTo: '1999-12-31' }, { ...historical, validFrom: '2000-01-01' }];
  country.sourceBindings.unshift(...periods);
  country.timelineRecords.geometryBindings = [{ ...historical, id: 'historical' }, { ...current, id: 'current' }];
  const donor = structuredClone(country);
  const corrected = { id: 'corrected', version: 1, geojson: polygon(1.001) };
  const nextRef = { id: corrected.id, version: corrected.version };
  donor.geometries.push(corrected);
  donor.sourceBindings[2].geometryRef = nextRef;
  donor.timelineRecords.geometryBindings[1].geometryRef = nextRef;
  const coordinateCorrection = [{ validFrom: current.validFrom, validTo: null, source: { reference: 'reviewed-current' } }];
  donor.identity.properties.metadata.historicalTimeline.geometryVersions[0].historicalProvenance.coordinateCorrection = coordinateCorrection;
  const indexPath = 'builtin/index.json';
  const edition = input => {
    const index = { schema: 'pandolab-builtin-world', schemaVersion: 2, entities: [{ entityId: input.entityId }] };
    const files = finalizeBuiltinWorldFiles(index, encodeBuiltinCountries(index, [input], new Map()));
    const read = path => files.get(path.slice('builtin/'.length));
    return { index, read, readFiles: paths => new Map(paths.map(path => [path, read(path)])) };
  };
  const before = edition(country), after = edition(donor);
  const baseline = 'a'.repeat(40), donorRevision = 'b'.repeat(40);
  const candidate = { baseline, donorRevision, rows: periods.map(period => ({ entityId: country.entityId,
    sourceVersionId: period.sourceVersionId, validFrom: period.validFrom, validTo: period.validTo,
    before: historical.geometryRef, geometry: corrected.geojson, method: 'exact outline', reviewedChanges: 1,
    donors: [[country.entityId, geometryRef.id, corrected.id]],
  })) };
  const options = { baseline, donorRevision, indexPath, readBaseline: before.read,
    readBaselineFiles: before.readFiles, readDonor: after.read, readDonorFiles: after.readFiles, candidate };
  const result = buildHistoricalModernReuseAlignment(options);
  const bindings = raw => raw.readIndex.records.geometryBindings;
  const next = bindings(JSON.parse(result.files.get(indexPath)));
  assert.deepEqual(next[1], bindings(before.index)[1]);
  assert.deepEqual(next[0], { ...bindings(before.index)[0], geometryRef: next[0].geometryRef });
  assert.notDeepEqual(next[0].geometryRef, historical.geometryRef);
  const wrongDonor = structuredClone(candidate);
  wrongDonor.rows[0].donors[0][2] = 'stale';
  assert.throws(() => buildHistoricalModernReuseAlignment({ ...options, candidate: wrongDonor }), /donor binding/);

  const historicalRead = path => result.files.get(path) ?? before.read(path);
  const publication = buildHistoricalViewerIntegration({
    baseline: donorRevision, commonRevision: baseline, historyRevision: 'c'.repeat(40), indexPath,
    readBaseline: after.read, readBaselineFiles: after.readFiles, readCommon: before.read,
    readHistory: historicalRead, readHistoryFiles: paths => new Map(paths.map(path => [path, historicalRead(path)])),
  });
  const published = JSON.parse(publication.files.get(indexPath));
  assert.deepEqual(bindings(published), [next[0], bindings(after.index)[1]]);
  const provenance = published.readIndex.identities[0].properties.metadata.historicalTimeline.geometryVersions[0].historicalProvenance;
  assert.deepEqual(provenance.coordinateCorrection, coordinateCorrection);
  assert.equal(provenance.historicalLsibDisplay.length, 2);
});

test('LSIB switches the current display on the selected date and requires exact evidence', () => {
  const evidence = gzipSync(JSON.stringify({
    type: 'FeatureCollection', ...cutoff, features: [feature], method: 'geos-coverage-visvalingam-whyatt',
  }));
  const sha256 = createHash('sha256').update(evidence).digest('hex');
  const source = { sha256, reference: lsibDisplayEvidencePath(sha256) };
  const next = applyLsibDisplay(originalCountry, feature, source, cutoff);

  assert.deepEqual(next.sourceBindings[0], { ...original, validTo: cutoff.previousDisplayThrough });
  assert.equal(next.sourceBindings[1].validFrom, cutoff.displayValidFrom);
  assert.deepEqual(next.geometries[0], originalCountry.geometries[0]);
  assert.deepEqual(next.geometries[1].geojson, feature.geometry);
  assert.deepEqual(next.timelineRecords.geometryBindings[1].geometryRef, next.sourceBindings[1].geometryRef);
  assert.equal(assertHistoricalCompiledChanges(next, originalCountry, { readDisplayEvidence: () => evidence }), 1);
  assert.throws(
    () => assertHistoricalCompiledChanges(next, originalCountry, { readDisplayEvidence: () => gzipSync('{}') }),
    /LSIB display evidence/,
  );
  const missingPrior = structuredClone(next);
  missingPrior.sourceBindings.shift();
  assert.throws(
    () => assertHistoricalCompiledChanges(missingPrior, originalCountry, { readDisplayEvidence: () => evidence }),
    /retained and current timeline bindings/,
  );
});

test('LSIB admission requires the approved World Polygons ownership mapping', () => {
  const differentDonor = structuredClone(feature);
  differentDonor.properties.wpIds = ['9c54a3b9-0413-4169-a3ae-e09f2f2668e5'];
  assert.throws(
    () => applyLsibDisplay(originalCountry, differentDonor, {}, cutoff),
    /approved World Polygons source/,
  );
});

test('LSIB compiles a one-sided correction without rewriting the retained division member', () => {
  const featureId = feature.properties.wpIds[0];
  const division = gzipSync(JSON.stringify({ partitions: [{
    featureId, ownerEntityId: 'state:ROU', memberEntityId: 'state:MEM',
  }] }));
  const sha256 = createHash('sha256').update(division).digest('hex');
  const divisionSource = { reference: worldPolygonsDisplayEvidencePath(sha256, 'partitions'), sha256 };
  const countries = ['ROU', 'MEM'].map(id => {
    const country = structuredClone(originalCountry);
    country.schemaVersion = 2;
    country.entityId = country.identity.id = id;
    country.sourceBindings[0].objectRef.id = id;
    Object.assign(country.timelineRecords, { schemaVersion: 3, lifetimes: [], parentRelations: [], propertyBindings: [] });
    Object.assign(country.timelineRecords.geometryBindings[0], { id: id + ':display', objectRef: { domain: 'territorial', id } });
    const timeline = country.identity.properties.metadata.historicalTimeline;
    timeline.entityId = 'state:' + id;
    timeline.geometryVersions[0].historicalProvenance.worldPolygonsDisplay[0].source = divisionSource;
    return country;
  });
  const index = { schema: 'pandolab-builtin-world', schemaVersion: 2, entities: countries.map(({ entityId }) => ({ entityId })) };
  const indexPath = 'builtin/index.json';
  const initial = finalizeBuiltinWorldFiles(index, encodeBuiltinCountries(index, countries, new Map()));
  const read = path => {
    if (path === divisionSource.reference) return division;
    if (path === worldPolygonsDisplayEvidencePath()) return gzipSync(JSON.stringify({ sourcePackageSha256: 'world' }));
    if (path === 'tools/historical-library/sources/lsib-11.4/provenance.json') return Buffer.from(JSON.stringify({ masterSha256: 'lines' }));
    return initial.get(path.slice('builtin/'.length));
  };
  const selected = countries.map(({ entityId }) => ({
    ...feature, id: entityId, geometry: entityId === 'ROU' ? feature.geometry : polygon(1),
    properties: { ...feature.properties, divisionSource, sourceEntityId: 'state:' + entityId },
  }));
  const build = features => buildLsibDisplayEdition({
    baseline: 'fixture', readBaseline: read, indexPath, expectedDisplayValidFrom: cutoff.displayValidFrom,
    sourceBytes: gzipSync(JSON.stringify({
      type: 'FeatureCollection', baseline: 'fixture', ...cutoff, features, method: 'geos-coverage-visvalingam-whyatt',
      toleranceDegrees: .0075, held: {}, source: { lsibVersion: '11.4', boundarySha256: 'lines',
        worldPolygonsSha256: 'world', polygonLayer: 'DoS_WP_11_4_G65', shorelineLayer: 'DoS_WP_Shoreline_G65' },
    })),
  });

  assert.throws(() => build(selected.slice(0, 1)), /both sides of the approved division/);
  const edition = build(selected);
  assert.deepEqual(edition.plan.changed, ['ROU']);
  assert.deepEqual(JSON.parse(edition.files.get(indexPath)).entities[1], index.entities[1]);
});

test('historical LSIB replacement preserves its exact date and current binding', () => {
  const country = structuredClone(originalCountry);
  const past = { ...original, validFrom: '1900-01-01', validTo: '1949-12-31' };
  const modern = polygon(2);
  const modernRef = { id: 'historical-world:' + coordinateDigest(modern), version: 1 };
  country.sourceBindings[0].geometryRef = modernRef;
  country.timelineRecords.geometryBindings[0].geometryRef = modernRef;
  country.geometries.push({ ...modernRef, geojson: modern });
  country.sourceBindings.unshift(past);
  country.timelineRecords.geometryBindings.unshift({ ...past, id: 'past' });
  const candidate = {
    entityId: 'ROU', sourceEntityId: 'state:ROU', sourceVersionId: past.sourceVersionId,
    validFrom: past.validFrom, validTo: past.validTo, before: geometryRef,
    geometry: modern, donor: 'ROU', donorGeometryRef: modernRef,
  };
  const evidence = gzipSync(JSON.stringify({ schemaVersion: 1, method: 'lsib-historical-common-display', rows: [candidate] }));
  const sha256 = createHash('sha256').update(evidence).digest('hex');
  const result = applyHistoricalLsibDisplay(country, candidate, { sha256, reference: historicalLsibDisplayEvidencePath(sha256) });
  assert.deepEqual(result.sourceBindings[1], country.sourceBindings[1]);
  assert.deepEqual(result.timelineRecords.geometryBindings[1], country.timelineRecords.geometryBindings[1]);
  assert.deepEqual(result.sourceBindings[0], { ...past, geometryRef: modernRef });
  assert.deepEqual(result.geometries.find(g => g.id === result.sourceBindings[0].geometryRef.id).geojson, candidate.geometry);
  assert.equal(assertHistoricalCompiledChanges(result, country, { readDisplayEvidence: () => evidence }), 1);
  const disconnected = structuredClone(result);
  disconnected.timelineRecords.geometryBindings[0].geometryRef = geometryRef;
  assert.throws(
    () => assertHistoricalCompiledChanges(disconnected, country, { readDisplayEvidence: () => evidence }),
    /selected object, dates or shape/,
  );
  assert.throws(() => applyHistoricalLsibDisplay(country, { ...candidate, validTo: '1949-12-30' }, {}), /historical display binding/);
});

test('spline edition replays a variable-vertex shared reach atomically', async () => {
  const { verifySplineAlignmentChanges } = await import('../../tools/build/reviewed-border-edition.mjs');
  const a=[0,0], b=[1,0], c=[1,1], d=[0,1], e=[2,0], f=[2,1], p=[1.1,.5];
  const polygon = coordinates => ({type:'Polygon',coordinates:[coordinates]});
  const before=new Map([['ROU',polygon([a,b,c,d,a])],['BGR',polygon([b,e,f,c,b])]]);
  const metricsBefore=Array.from({length:2},()=>({p95:600,maximum:900,above1km:0,longestAbove1km:0}));
  const metricsAfter=Array.from({length:2},()=>({p95:100,maximum:200,above1km:0,longestAbove1km:0}));
  const receipt={target:'ROU',edits:[{owners:['ROU','BGR'],before:[b,c],after:[b,p,c],
    reference:{layer:'DoS_LSIB_11_4',featureIds:[12],interval:[10,25]},metricsBefore,metricsAfter}],
    changes:[{id:'ROU',geometry:polygon([a,b,p,c,d,a])},{id:'BGR',geometry:polygon([b,e,f,c,p,b])}]};
  assert.doesNotThrow(()=>verifySplineAlignmentChanges(receipt,before));
  const official=structuredClone(receipt);
  official.edits[0].reference={layer:'Published national boundary',kind:'border',featureIds:[12],interval:[10,25],
    source:{url:'https://example.org/boundaries',edition:'2026',license:'CC BY 4.0',sha256:'a'.repeat(64)}};
  assert.doesNotThrow(()=>verifySplineAlignmentChanges(official,before));
  assert.throws(()=>verifySplineAlignmentChanges({...official,edits:[{...official.edits[0],
    reference:{...official.edits[0].reference,kind:'coast'}}]},before),/Invalid verified spline reach/);
  delete official.edits[0].reference.source.sha256;
  assert.throws(()=>verifySplineAlignmentChanges(official,before),/Invalid verified spline reach/);
  const incomplete=structuredClone(receipt);
  incomplete.sections=[{ring:[0,0],peer:'BGR',from:b,to:c,status:'corrected'}];
  assert.throws(()=>verifySplineAlignmentChanges(incomplete,before),/entire country boundary/);
  const held={...receipt,sections:[
    {ring:[0,0],from:b,to:c,status:'held',reason:'Source ownership unresolved'},
    {ring:[0,0],from:c,to:b,status:'corrected'}
  ]};
  assert.throws(()=>verifySplineAlignmentChanges(held,before),/held/);
  assert.throws(()=>verifySplineAlignmentChanges({...receipt,changes:receipt.changes.slice(0,1)},before),/reciprocal/);
  const claimedCoast=structuredClone(receipt);
  claimedCoast.edits[0].owners=['ROU'];
  claimedCoast.edits[0].reference.layer='DoS_WP_Shoreline';
  claimedCoast.edits[0].reference.featureIds=[-216,160101];
  claimedCoast.changes.pop();
  assert.throws(()=>verifySplineAlignmentChanges(claimedCoast,before),/ownership/);
});

test('a fully verified unchanged spline country needs no replacement geometry', async () => {
  const { verifySplineAlignmentChanges } = await import('../../tools/build/reviewed-border-edition.mjs');
  const geometry=polygon(1), before=new Map([['ROU',geometry]]);
  const base={target:'ROU',edits:[],changes:[],sections:[{
    ring:[0,0],peer:'COAST',from:[0,0],to:[0,0],status:'retained',
    reason:'The same coastal outline is supported.',checkedAgainst:'test reference',
  }]};
  assert.equal(verifySplineAlignmentChanges(base,before).size,0);
  const repeated=structuredClone(geometry);
  repeated.coordinates[0].push([0,0]);
  const four=base.sections[0];
  const partition=[{...four,from:[0,0],to:[0,1]},{...four,from:[0,1],to:[0,0]}];
  assert.equal(verifySplineAlignmentChanges({...base,sections:partition},new Map([['ROU',repeated]])).size,0);
  assert.throws(()=>verifySplineAlignmentChanges({...base,changes:[{id:'ROU',geometry:polygon(2)}]},before),/reciprocal/);
});

test('a closed coastal ring can change its start while an open reach keeps both endpoints', async () => {
  const { verifySplineAlignmentChanges } = await import('../../tools/build/reviewed-border-edition.mjs');
  const before = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
  const after = [[0.001, 0], [1, 0], [1, 1], [0, 1], [0.001, 0]];
  const shape = ring => ({type:'Polygon', coordinates:[ring]});
  const initial = new Map([['ROU', shape(before)]]);
  const metrics = Array.from({length:2}, () => ({p95:100,maximum:200,above1km:0,longestAbove1km:0}));
  const edit = {owners:['ROU'],before,after,reference:{layer:'DoS_WP_Shoreline',featureIds:[12],interval:[0,50]},
    metricsBefore:metrics,metricsAfter:metrics};
  const receipt = {target:'ROU',edits:[edit],changes:[{id:'ROU',geometry:shape(after)}]};
  assert.deepEqual(verifySplineAlignmentChanges(receipt,initial).get('ROU'),shape(after));
  const open = {...edit,before:before.slice(0,2),after:after.slice(0,2)};
  assert.throws(() => verifySplineAlignmentChanges({...receipt,edits:[open]},initial),/fixed endpoints/);
});

test('a reviewed mainland shoreline can absorb a formerly separate coastal component', async () => {
  const { verifySplineAlignmentChanges } = await import('../../tools/build/reviewed-border-edition.mjs');
  const a=[0,0], b=[1,0], c=[1,1], d=[0,1];
  const mainland=[a,b,c,d,a];
  const island=[[1.1,.3],[1.4,.3],[1.4,.7],[1.1,.7],[1.1,.3]];
  const geometry=coordinates=>({type:'MultiPolygon',coordinates:coordinates.map(ring=>[ring])});
  const initial=new Map([['FIN',geometry([mainland,island])]]);
  const via=[[1.5,.1],[1.5,.9]];
  const metrics=Array.from({length:2},()=>({p95:100,maximum:200,above1km:0,longestAbove1km:0}));
  const edit={owners:['FIN'],before:[b,c],after:[b,...via,c],absorbedCoasts:[island],
    reference:{layer:'Official marine shoreline',kind:'coast',featureIds:[12],interval:[0,50],
      source:{url:'https://example.org/coast',edition:'2025',license:'CC BY 4.0',sha256:'a'.repeat(64)}},
    metricsBefore:metrics,metricsAfter:metrics};
  const revised=geometry([[a,b,...via,c,d,a]]);
  const receipt={target:'FIN',edits:[edit],changes:[{id:'FIN',geometry:revised}]};
  assert.deepEqual(verifySplineAlignmentChanges(receipt,initial).get('FIN'),revised);
  const tooFar={...edit,after:[b,[1.15,.1],[1.15,.9],c]};
  assert.throws(()=>verifySplineAlignmentChanges({...receipt,edits:[tooFar]},initial),/must cover the absorbed/);
});

test('a reviewed spline coast can separate two islands divided by an observed channel', async () => {
  const { verifySplineAlignmentChanges } = await import('../../tools/build/reviewed-border-edition.mjs');
  const outline = (west, east) => [[west,0],[east,0],[east,1],[west,1],[west,0]];
  const geometry = coordinates => ({type:'MultiPolygon',coordinates:coordinates.map(ring=>[ring])});
  const before = outline(0,2), after = outline(0,.9), detached = outline(1.1,2);
  const initial = new Map([['SWE',geometry([before])],['FIN',geometry([outline(3,4)])]]);
  const metrics = Array.from({length:2},()=>({p95:100,maximum:200,above1km:0,longestAbove1km:0}));
  const reference = {layer:'Official marine shoreline',kind:'coast',featureIds:[12],interval:[0,50],
    source:{url:'https://example.org/coast',edition:'2025',license:'CC BY 4.0',sha256:'a'.repeat(64)}};
  const edit = {owners:['SWE'],before,after,reference,metricsBefore:metrics,metricsAfter:metrics,
    detachedCoast:{ring:detached,reference:{...reference,featureIds:[13]},metricsAfter:metrics}};
  const revised = geometry([after,detached]);
  const receipt = {target:'SWE',edits:[edit],changes:[{id:'SWE',geometry:revised}]};
  assert.deepEqual(verifySplineAlignmentChanges(receipt,initial).get('SWE'),revised);
  for (const ring of [outline(.8,2),outline(2.3,2.6),outline(1.1,3.1)]) {
    const invalid = {...edit,detachedCoast:{...edit.detachedCoast,ring}};
    assert.throws(()=>verifySplineAlignmentChanges({...receipt,edits:[invalid]},initial),/separated coastal component/);
  }

  // A coastal split can detach an island from a continental polygon with a shared border.
  const bordering = new Map([['SWE',geometry([before])],['FIN',geometry([outline(-1,0)])]]);
  const openCoast = {...edit,before:before.slice(0,-1),after:after.slice(0,-1)};
  const mainland = {...receipt,edits:[openCoast]};
  assert.deepEqual(verifySplineAlignmentChanges(mainland,bordering).get('SWE'),revised);
  assert.throws(()=>verifySplineAlignmentChanges(receipt,bordering),/ownership/);
});

test('joint review moves dated water, its shared dry mask and the territorial edition together', () => {
  const sha = b => createHash('sha256').update(b).digest('hex');
  const evidence = new Map(), put = (reference, data) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    evidence.set(reference, bytes);
    return {reference, sha256:sha(bytes)};
  };
  const input = structuredClone(originalCountry);
  input.schemaVersion = 2;
  input.identity.id = input.entityId;
  input.timelineRecords = {...input.timelineRecords, schemaVersion:3, lifetimes:[], propertyBindings:[], parentRelations:[]};
  const index = {schema:'pandolab-builtin-world',schemaVersion:2,entities:[{entityId:input.entityId}]};
  const initial = finalizeBuiltinWorldFiles(index, encodeBuiltinCountries(index,[input],new Map()));
  const next = structuredClone(input), shape = polygon(2);
  const ref = {id:'revised',version:1};
  next.geometries = [{...ref,geojson:shape}];
  next.timelineRecords.geometryBindings[0].geometryRef = next.sourceBindings[0].geometryRef = ref;
  const proof = put('review',{case:'joint'}), owner = input.entityId;
  const geometrySha256 = coordinateDigest([shape.type,shape.coordinates]);
  const version = next.identity.properties.metadata.historicalTimeline.geometryVersions[0];
  version.historicalProvenance = {displayDetailReview:{
    schemaVersion:1,entityId:owner,versionId:version.versionId,validFrom:original.validFrom,validTo:null,
    geometrySha256,status:'passed',master:proof,source:proof,visual:proof,reason:'shoreline',parameters:{},
    method:'reviewed-display-generalization',fixedAnchors:[],counterpartVersions:[],noSharedBoundaryReason:'fixture',
    comparison:{reference:proof,arcSha256:geometrySha256,extent:[0,0,2,2],scaleDenominator:10000000,
      projection:{definition:'EPSG:8857',units:'metre',evidence:proof}},
    topology:{status:'passed',evidence:proof,checks:['validity','shared-boundary','union','gaps-overlaps','connectivity','holes-islands','dates']},
  }};
  const base = {type:'MultiPolygon',coordinates:[polygon(3).coordinates]};
  const originalBytes = gzipSync(encodePolygonBlock(base)), baseSpec = {url:'base',sha256:sha(originalBytes)};
  const old = 'a'.repeat(64), land = {base:baseSpec,sha256:old,url:'land-'+old,replacement:{sha256:old,url:'patch-'+old}};
  const binding = {id:'period',objectRef:{id:'lake'},geometryRef:{id:'water',version:1},validFrom:original.validFrom,validTo:null};
  const manifest = {asset:baseSpec,waterObjects:{timelineRecords:{geometryBindings:[binding]},
    geometries:[{geometryRef:binding.geometryRef,asset:{sha256:old},land},{geometryRef:{id:'other',version:1},land}]},
    neutralLandPeriods:[{asset:land}]};
  const path = 'assets/data/physical-land/v1/manifest.json', source = Buffer.from(JSON.stringify(manifest));
  const patch = put('patch',gzipSync(JSON.stringify({schema:'pando-physical-land-replacements-v1',
    validFrom:original.validFrom,validTo:null,basePolygonCount:1,resultPolygonCount:1,
    baseContentSha256:coordinateDigest(base),resultContentSha256:coordinateDigest(base),replacements:[],ringReplacements:[]})));
  const change = {id:binding.id,from:binding.validFrom,to:null,previous:old,geometry:put('lake',gzipSync(encodePolygonBlock(shape))),
    provenance:{method:'shoreline'},land:{previous:old,patch}};
  const run = () => buildJointDisplayEdition({baseline:'sample',countries:[next],readEvidence:k=>evidence.get(k),
    readBaseline:k=>k===path?source:k==='base'?originalBytes:initial.get(k.slice('assets/data/builtin-world/generated/v1/'.length)),
    receipt:put('edition',{baseline:'sample',indexSha256:sha(initial.get('index.json')),master:proof,visual:proof,
      records:[{id:'display',owner,ordinal:0,from:original.validFrom,to:null,geometrySha256,wkbSha256:proof.sha256}],
      topology:put('topology',{sha256:proof.sha256,overlap:[],records:[['display',owner,0,0,proof.sha256,true]]}),
      scale:put('scale',{scaleDenominator:10000000,records:[['display']]}),
      regions:put('regions',{regionalUnionChecks:[{valid:true,holes:[]}]}),
      water:put('water',{objectId:'lake',manifestSha256:sha(source),bindings:[change]})})});
  const {files} = run(), published = JSON.parse(files.get(path)), [lake,other] = published.waterObjects.geometries;
  assert.ok(files.has('assets/data/builtin-world/generated/v1/index.json'));
  assert.equal(lake.geometryRef.version,2);
  assert.deepEqual(published.waterObjects.timelineRecords.geometryBindings[0].geometryRef,lake.geometryRef);
  assert.equal(sha(files.get(lake.asset.url)),change.geometry.sha256);
  assert.equal(sha(files.get(lake.land.replacement.url)),patch.sha256);
  assert.deepEqual(lake.land,other.land);
  assert.deepEqual(lake.land,published.neutralLandPeriods[0].asset);
  change.land.previous = 'b'.repeat(64);
  assert.throws(run,/land patch preimage/);
});
