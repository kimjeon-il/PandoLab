/**
 * Reproducible publisher for all reviewed place batches.
 * The review JSONs remain the only source of historical name decisions.
 * Outputs: a portable catalog, urban lifetimes, bounded PLAC v4 spatial shards, and a hashed viewport/search manifest.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import {withLibraryOutputs} from "../data/library-runtime.mjs";
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { capitalPeriodStart, normalizeCapitalPeriods, normalizePlace, PLACE_LIMITS, placeNamePeriodBoundary } from "../../src/document/place-contract.js";
import { buildPlaceSpatialPartition } from './place-spatial-partition.mjs';
import { reportPath } from "../data/report-paths.mjs";
import { libraryReportEditRoot, readLibraryDataFile } from '../data/library-context.mjs';
import { reportContext } from '../data/library-reports.mjs';
import { fileHash, parseRow } from '../lib/geonames-policy.mjs';
import { zipTextLines } from '../lib/geonames-zip.mjs';
import { generateApprovedPlaceDisplayRanks } from "./place-display-rank.mjs";
import { validatePlaceUrbanLifetimes } from '../../src/data/place-lifetime-policy.js';

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const OUTPUT_PREFIX = 'assets/data/places/';
const CATALOG_FILE = 'reviewed-records-v1.json', LIFETIMES_FILE = 'urban-lifetimes-v1.json', MANIFEST_FILE = 'manifest.json';
const APPROVAL_NAME = 'runtime-release-approvals-v1.json';
const CAPITAL_REVIEW = OUTPUT_PREFIX + 'territorial-capitals-reviewed-v1.json';
const REVIEW_FILE = /^tier1-major-cities-batch\d{2}[-a-z0-9]*\.json$/u;

const hash = (name, bytes) => createHash(name).update(bytes).digest('hex');
const sortedJson = value => JSON.stringify(value, null, 2) + '\n';
const title = record => record.defaultDisplayNameKo || '(unnamed)';
const isWikidataId = id => typeof id === 'string' && /^Q[1-9]\d*$/u.test(id);
const isGeonamesId = id => Number.isSafeInteger(id) && id > 0;
const reviewId = record => record?.source === 'wikidata' ? record.sourceId : record?.geonameId;
const compareReviewIds = (a, b) => typeof a === typeof b
  ? (typeof a === 'number' ? a - b : a.length - b.length || a.localeCompare(b, 'en'))
  : (typeof a === 'number' ? -1 : 1);

/** Git stores these text files with LF even when a Windows checkout has CRLF. */
function canonicalPlaceTextBytes(bytes) {
  return Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'), 'utf8');
}

function approvedSourceIds(approvalBytes) {
  const approvals = JSON.parse(approvalBytes.toString('utf8'));
  const ids = approvals?.approvedSourceIds;
  if (approvals?.schema !== 'pando-place-runtime-approval-v1'
    || !Array.isArray(ids) || !ids.length
    || ids.some((id, i) => !(isGeonamesId(id) || isWikidataId(id))
      || (i && compareReviewIds(ids[i - 1], id) >= 0)))
    throw new Error('Invalid or unsorted explicit runtime approvals');
  const approved = new Set(ids);
  if (approvals.hardExclusionIds?.some(id => approved.has(id)))
    throw new Error('Approved ID conflicts with explicit hard exclusion');
  return approved;
}

export function verifyPlaceReleaseApproval(catalog, manifest, source) {
  const approvalBytes = canonicalPlaceTextBytes(source);
  const approved = new Set([...approvedSourceIds(approvalBytes)].map(String));
  const ranking = manifest.displayRanking;
  const sameIds = ids => ids.length === approved.size && new Set(ids).size === approved.size && ids.every(id => approved.has(id));
  if (catalog.approval?.sha256 !== hash('sha256', approvalBytes) || catalog.approval.approvedIds !== approved.size
    || !sameIds(catalog.records.map(record => String(record.sourceId))) || ranking?.approvedCount !== approved.size
    || !sameIds(Object.keys(ranking.entries ?? {})) || manifest.spatialPartition?.sourceRecordCount !== approved.size)
    throw new Error('City release records and spatial ranking differ from the exact runtime approvals');
}

export function placeReleasePaths(manifest) {
  const shards = Object.values(manifest.shards ?? {}).map(shard => shard.url);
  if (!shards.length || shards.length !== manifest.spatialPartition?.shards || new Set(shards).size !== shards.length
    || shards.some(name => !/^places-v1(?:-\d{3})?\.bin$/u.test(name)))
    throw new Error('Invalid place release shard inventory');
  return [CATALOG_FILE, LIFETIMES_FILE, ...shards, MANIFEST_FILE].map(name => OUTPUT_PREFIX + name);
}

export function projectReviewedPlace(record, reviewFile, batchStatus) {
  const id = reviewId(record);
  if (!(record?.source === 'wikidata' ? isWikidataId(id) : isGeonamesId(id)) || typeof record.defaultDisplayNameKo !== 'string'
    || !record.defaultDisplayNameKo.trim() || !Number.isFinite(record.longitude)
    || !Number.isFinite(record.latitude) || Math.abs(record.latitude) > 90 || Math.abs(record.longitude) > 180)
    throw new Error('Invalid reviewed place identity: ' + reviewFile + ' ' + id);
  const timeline = (record.displayTimeline || []).map(entry => {
    const converted = {};
    for (const field of ['fromDate', 'fromMonth', 'fromYear', 'untilDateExclusive', 'untilMonthExclusive', 'untilYear'])
      if (entry[field] !== undefined) converted[field] = entry[field];
    if (entry.nameKo) converted.ko = entry.nameKo;
    if (entry.nameEn) converted.en = entry.nameEn;
    if (entry.nameNative || entry.nativeNames?.length) {
      converted.native = entry.nameNative || entry.nativeNames[0].text;
      converted.nativeExtras = (entry.nativeNames || []).slice(1).map(name => name.text);
    }
    if (!['ko', 'en', 'native'].some(key => Object.hasOwn(converted, key)))
      throw new Error('Historical name period has no selected names: ' + title(record));
    return converted;
  });
  // PLAC serializes names, not temporalEligibility. Shift the first name
  // coverage boundary forward for a source-verified modern city foundation;
  // otherwise the historic map falsely displays a city before it existed.
  // The original staged name-era decision remains unchanged in the review JSON.
  const eligibility = record.temporalEligibility;
  if (eligibility?.beforeCityEstablished === 'suppress-city-label' && timeline.length) {
    const first = timeline[0], start = eligibility.cityEstablishedFromDate
      || (eligibility.cityEstablishedFromYear != null
        ? String(eligibility.cityEstablishedFromYear).padStart(4, '0') + '-01-01' : null);
    const firstDate = placeNamePeriodBoundary(first);
    if (start && firstDate < start) {
      delete first.fromMonth;
      if (eligibility.cityEstablishedFromDate) {
        delete first.fromYear;
        first.fromDate = eligibility.cityEstablishedFromDate;
      } else {
        delete first.fromDate;
        first.fromYear = eligibility.cityEstablishedFromYear;
      }
    }
  }
  if (timeline.length > PLACE_LIMITS.tileRecords)
    throw new Error('Invalid name timeline size for ' + id);
  const kind = record.urbanIdentityReview?.autoTierApproved === false
    || record.candidatePolicyException?.autoPromoted === false ? 'town' : 'city';
  const raw = {
    source: isWikidataId(id) ? 'wikidata' : 'geonames', sourceId: String(id),
    name: record.defaultDisplayNameKo, nameEn: record.defaultDisplayNameEn || '',
    nameNative: record.defaultDisplayNameNative || '',
    nameNativeExtras: (record.defaultNativeNames || []).slice(1).map(name => name.text),
    nameTimeline: timeline, capitalPeriods: [],
    coordinates: [record.longitude, record.latitude],
    countryCode: record.sourceCountryCode || '', featureCode: record.featureCode || '',
    population: 0, kind, priority: kind === 'town' ? 40 : 70,
    minZoom: kind === 'town' ? 2.5 : 1.25,
    reviewFile, historicalDisplayCoverage: record.historicalDisplayCoverage || 'unknown',
    reviewStatus: record.reviewStatus || batchStatus || 'unknown',
    ...(record.modernCoverage ? { modernCoverage: record.modernCoverage } : {}),
    ...(record.populationUnavailable ? { populationUnavailable: record.populationUnavailable } : {}),
    ...(record.reviewedPopulation ? { reviewedPopulation: record.reviewedPopulation } : {}),
    ...(record.gradePeriods ? { gradePeriods: record.gradePeriods } : {}),
    ...(record.temporalEligibility ? { temporalEligibility: record.temporalEligibility } : {}),
    ...(record.urbanIdentityReview ? { urbanIdentityReview: record.urbanIdentityReview } : {}),
  };
  // The codec is the canonical runtime validator. Never invent a substitute name.
  normalizePlace(raw);
  return raw;
}

/** Only explicitly approved city identities may enter either viewport tiles or search. */
const independentSource = source => typeof source === 'string' && /^https:\/\//u.test(source)
  && !/^https:\/\/(?:www\.)?geonames\.org\//u.test(source);

// Historical population and historical names are independent evidence lanes.
function reviewedPopulationEligibility(record) {
  const evidence = record.populationEvidence;
  const observed = evidence?.firstVerifiedObservation;
  const date = observed?.date ?? (Number.isInteger(observed?.year) ? String(observed.year) : observed?.month);
  const [interval] = record.temporalEligibility?.activeIntervals ?? [];
  if (!Number.isSafeInteger(observed?.people) || observed.people <= 50000
    || !independentSource(evidence?.sourceUrl)
    || record.temporalEligibility?.sourceUrl !== evidence.sourceUrl
    || record.temporalEligibility?.activeIntervals?.length !== 1
    || Object.keys(interval ?? {}).length !== 1 || typeof date !== 'string') return false;
  if (/^[1-9]\d{3}$/u.test(date)) return interval.fromYear === Number(date);
  if (/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(date)) return !date.startsWith("0000") && interval.fromMonth === date;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) ) return false;
  // The approved Thessaloniki observation predates its reviewed 1801 edition boundary.
  const editionClipped = record.geonameId === 734077 && date === '1777-04-24'
    && interval.fromDate === '1801-01-01';
  if (interval.fromDate !== date && !editionClipped) return false;
  const t = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === date && !date.startsWith('0000');
}

function urbanEligibilitySource(row) {
  const [first] = row.temporalEligibility?.activeIntervals ?? [];
  if (row.modernCoverage && row.temporalEligibility?.sourceUrl
    && !(first?.fromMonth === row.modernCoverage.observedMonth && Object.keys(first).length === 1))
    return row.temporalEligibility.sourceUrl;
  return row.modernCoverage?.identitySource ?? row.temporalEligibility?.sourceUrl;
}

export function validateRuntimeApproval(record, batchNumber) {
  const wikidata = record.source === 'wikidata';
  if (!wikidata && (record.featureClass !== 'P' || !isGeonamesId(record.geonameId)))
    throw new Error('Approved record must be a stable P-class GeoNames settlement');
  if (record.urbanIdentityReview?.autoTierApproved === false
    || record.candidatePolicyException?.autoPromoted === false)
    throw new Error('Unresolved city identity/candidate review cannot enter runtime: ' + record.geonameId);
  if (wikidata && (!isWikidataId(record.sourceId) || record.geonameId !== undefined
    || ![record.settlementEvidence?.identitySource, record.settlementEvidence?.coordinateSource].every(
      url => independentSource(url) && !/^https:\/\/(?:www\.)?wikidata\.org\//u.test(url))))
    throw new Error('Wikidata settlement requires an independent identity and coordinate source');
  if (record.modernCoverage) {
    const { identitySource, nameSource, observedMonth } = record.modernCoverage;
    const active = record.temporalEligibility?.activeIntervals;
    if (record.reviewStatus !== 'modern-city-source-reviewed'
      || !independentSource(identitySource) || !independentSource(nameSource)
      || (!wikidata && !/^(?:PPLC|PPLG|PPLA[234]?|PPL)$/u.test(record.featureCode))
      || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(observedMonth) || observedMonth.startsWith('0000')
      || !record.defaultDisplayNameNative?.trim()
      || (!(active?.length === 1 && active[0]?.fromMonth === observedMonth && Object.keys(active[0]).length === 1)
        && !reviewedPopulationEligibility(record))
      || record.displayTimeline?.length)
      throw new Error('Invalid reviewed modern coverage: ' + record.geonameId);
    return;
  }
  if (record.temporalEligibility?.activeIntervals?.length && !independentSource(record.temporalEligibility.sourceUrl))
    throw new Error('Urban eligibility periods require independent evidence: ' + record.geonameId);
  const intervals = record.temporalEligibility?.activeIntervals;
  if (record.featureCode === 'PPLX' && (!intervals?.length || !intervals.every(
    interval => interval.untilDateExclusive || interval.untilMonthExclusive || interval.untilYear)))
    throw new Error('A modern subdivision requires closed historical city eligibility: ' + record.geonameId);
  // First 15 batches were individually researched before A/B/C triage was introduced.
  if (batchNumber <= 15) return;
  const periodWithIndependentEvidence = (record.displayTimeline || []).some(period => independentSource(period.sourceUrl));
  if (!['B', 'C'].includes(record.researchDifficulty)
    || /provisional|unverified/iu.test(record.reviewStatus || '')
    || !periodWithIndependentEvidence)
    throw new Error('Unverified historical city staging cannot enter runtime: ' + record.geonameId);
}

function deriveReleaseCatalog(directory, approvalsPath) {
  const prefix = 'reports/places/';
  const readPath = name => directory ? join(directory, name) : reportPath(prefix + name, { access: 'read' });
  const editDirectory = join(libraryReportEditRoot(ROOT), 'places');
  const files = (directory ? readdirSync(directory) : [...new Set([
    ...Object.keys(reportContext(ROOT).files).filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length)),
    ...(existsSync(editDirectory) ? readdirSync(editDirectory) : []),
  ])]);
  return buildReviewedPlaceCatalog(files, name => readFileSync(readPath(name)),
    readFileSync(approvalsPath ?? readPath(APPROVAL_NAME)));
}

// A pinned release can supply its immutable review blobs directly, without
// mixing them with another owner's mutable place drafts or materializing copies.
function buildReviewedPlaceCatalog(names, readBatch, approvals) {
  const prefix = 'reports/places/';
  const files = names.filter(name => REVIEW_FILE.test(name)).sort();
  if (!files.length) throw new Error('No reviewed place batches');
  const approvalBytes = canonicalPlaceTextBytes(approvals);
  const approved = approvedSourceIds(approvalBytes), published = new Set();
  const result = { schema: 'pando-builtin-place-release-v1',
    dataContract: 'PLAC-v4',
    generatedFrom: 'reports/places/tier1-major-cities-batch*.json',
    approval: { file: prefix + APPROVAL_NAME,
      sha256: hash('sha256', approvalBytes), approvedIds: approved.size },
    status: 'curated-verified-city-runtime-input', reviewBatches: [], records: [] };
  const seen = new Set();
  for (const name of files) {
    const reviewFile = 'reports/places/' + name;
    const content = canonicalPlaceTextBytes(readBatch(name));
    const data = JSON.parse(content.toString('utf8'));
    if (data.schema !== 'pando-places-tier1-review-v6' || !Array.isArray(data.records))
      throw new Error('Unexpected review format: ' + reviewFile);
    const sourceBlobSha = hash('sha1', Buffer.concat([
      Buffer.from('blob ' + content.byteLength + '\0'), content,
    ]));
    const batchNumber = Number(/^tier1-major-cities-batch(\d{2})/u.exec(name)?.[1]);
    if (!Number.isInteger(batchNumber)) throw new Error('Invalid batch name: ' + name);
    const reviewSummary = { batch: data.batch || name.replace(/^tier1-major-cities-/u, '').replace(/\.json$/u, ''), file: reviewFile,
      cityCount: data.records.length, publishedCount: 0, sourceBlobSha };
    result.reviewBatches.push(reviewSummary);
    for (const row of data.records) {
      const id = reviewId(row);
      if (seen.has(id)) throw new Error('Duplicate reviewed place ID ' + id);
      seen.add(id);
      if (!approved.has(id)) continue;
      validateRuntimeApproval(row, batchNumber);
      published.add(id);
      reviewSummary.publishedCount++;
      result.records.push(projectReviewedPlace(row, reviewFile, data.status));
    }
  }
  const missing = [...approved].filter(id => !published.has(id));
  if (missing.length) throw new Error('Approved place IDs missing from source batches: ' + missing.join(','));
  result.records.sort((a, b) => compareReviewIds(a.source === 'geonames' ? Number(a.sourceId) : a.sourceId,
    b.source === 'geonames' ? Number(b.sourceId) : b.sourceId));
  const timelineEntries = result.records.reduce((sum, place) => sum + place.nameTimeline.length, 0);
  result.stats = { cityCount: result.records.length, timelineEntries,
    stagedCount: seen.size, withheldCount: seen.size - result.records.length,
    sourceBatchCount: files.length, unrankedCount: result.records.length,
    urbanIdentityFlagged: result.records.filter(place => place.kind === 'town').length };
  return result;
}

export function buildReleaseLifetimes(catalog, baseline) {
  const entries = new Map(validatePlaceUrbanLifetimes(baseline).entries.map(row => [row.source + ':' + row.sourceId, row]));
  const sourceHashes = new Map(catalog.reviewBatches.map(row => [row.file, row.sourceBlobSha]));
  for (const row of catalog.records) {
    const intervals = row.temporalEligibility?.activeIntervals;
    if (!intervals?.length) continue;
    const sourceReviewBlobSha = sourceHashes.get(row.reviewFile);
    if (!/^[a-f0-9]{40}$/u.test(sourceReviewBlobSha)) throw new Error('Missing reviewed lifetime source: ' + row.sourceId);
    entries.set(row.source + ':' + row.sourceId, {
      source: row.source, sourceId: row.sourceId, sourceReviewFile: row.reviewFile, sourceReviewBlobSha,
      status: 'verified', scope: 'urban-city-label-not-settlement-existence', intervals,
      sourceUrl: urbanEligibilitySource(row),
    });
  }
  return validatePlaceUrbanLifetimes({ ...baseline, entries: [...entries.values()] });
}

async function loadArchivedDisplayPopulationSources(directory) {
  const prefix = 'reports/map-analysis/corpus/gazetteer-v1/sources/';
  const sourcePath = name => directory ? join(directory, name) : reportPath(prefix + name, { access: 'read' });
  const metadataPath = sourcePath('cities500.source.json');
  const zipPath = sourcePath('cities500.zip');
  const { member, sha256 } = JSON.parse(readFileSync(metadataPath, 'utf8'));
  if (await fileHash(zipPath) !== sha256) throw new Error('GeoNames population snapshot checksum mismatch');
  const records = [];
  let lineNumber = 0;
  for await (const line of zipTextLines(zipPath, member)) {
    const [row] = parseRow(line, 'cities500:' + ++lineNumber);
    if (row.featureClass !== 'P') continue;
    records.push({
      id: 'geonames:' + row.geonameId,
      coordinates: [row.longitude, row.latitude],
      featureCode: row.featureCode,
      population: row.population,
    });
  }
  return { records, sourceSha256: sha256 };
}

/** Project the reviewed relationships into both lookup directions in one pass.
 * A designated district or atoll need not be an approved urban settlement. */
export function applyCapitalReview(catalog, review) {
  if (review.schema !== 'pando-territorial-capitals-v1' || !Array.isArray(review.entities))
    throw new Error('Invalid territorial capital review');
  const cities = new Map();
  for (const record of catalog.records) {
    record.capitalPeriods = [];
    cities.set('builtin:place:' + record.source + ':' + record.sourceId, record);
  }
  const index = Object.create(null);
  for (const {countryId, status, periods} of review.entities) {
    if (typeof countryId !== 'string' || !/^(?:[A-Z]{3}|source:[A-Za-z0-9_-]+)$/.test(countryId)
        || Object.hasOwn(index, countryId) || !['documented','none','unknown'].includes(status)
        || !Array.isArray(periods) || (status === 'documented') !== (periods.length > 0))
      throw new Error('Invalid capital assignment for ' + countryId);
    const rows = [];
    for (const entry of periods) {
      const [period] = normalizeCapitalPeriods([{...entry, countryId}]);
      const city = cities.get(entry.placeId);
      if (entry.placeId ? !city || entry.seatName : !entry.seatName?.trim())
        throw new Error('Invalid capital place for ' + countryId + ': ' + entry.placeId);
      if (rows.some(row => (city ? row.placeId === entry.placeId : !row.placeId && row.name === entry.seatName)
        && (row.functions.some(key => period.functions.includes(key))
          || (!row.functions.length && !period.functions.length && row.role === period.role))
        && capitalPeriodStart(row) < (placeNamePeriodBoundary(period, true) ?? '9999-12-31')
        && capitalPeriodStart(period) < (placeNamePeriodBoundary(row, true) ?? '9999-12-31')))
        throw new Error('Overlapping capital periods for the same place in ' + countryId);
      if (city) city.capitalPeriods.push(period);
      rows.push({...period, placeId:entry.placeId, name:city?.name ?? entry.seatName,
        nameTimeline:city?.nameTimeline.filter(row => row.ko).map(({en, native, nativeExtras, ...row}) => row) ?? []});
    }
    rows.sort((a,b) => placeNamePeriodBoundary(a).localeCompare(placeNamePeriodBoundary(b)));
    index[countryId] = {status, periods:rows};
  }
  catalog.capitalReview = {file:CAPITAL_REVIEW, sha256:hash('sha256', sortedJson(review))};
  return index;
}

// Only separately reviewed urban evidence may extend an approved city's
// visibility. A capital designation alone never changes its rank or lifetime.
function applyUrbanEvidence(catalog, baseline, review) {
  const updates = new Map();
  const content = Buffer.from(sortedJson(review));
  const sourceReviewBlobSha = hash('sha1', Buffer.concat([Buffer.from('blob ' + content.length + '\0'),content]));
  const records = new Map(catalog.records.map(row=>['builtin:place:'+row.source+':'+row.sourceId,row]));
  for (const evidence of review.urbanReviews ?? []) {
    const city = records.get(evidence.placeId);
    if (!city?.capitalPeriods.length || !independentSource(evidence.sourceUrl)
        || !Number.isInteger(evidence.fromYear) || evidence.fromYear < 1
        || evidence.fromYear > 9999 || updates.has(evidence.placeId))
      throw new Error('Invalid supplementary city evidence: ' + evidence.placeId);
    updates.set(evidence.placeId, evidence);
  }
  const entries = baseline.entries.map(entry => {
    const id = 'builtin:place:'+entry.source+':'+entry.sourceId;
    const evidence = updates.get(id);
    if (!evidence) return entry;
    updates.delete(id);
    if (entry.intervals.length !== 1 || placeNamePeriodBoundary(entry.intervals[0], true))
      throw new Error('A general urban start cannot replace a restricted interval: ' + id);
    if (placeNamePeriodBoundary(entry.intervals[0]) < placeNamePeriodBoundary(evidence)) return entry;
    const intervals = [{fromYear:evidence.fromYear}];
    records.get(id).temporalEligibility = {activeIntervals:intervals,sourceUrl:evidence.sourceUrl};
    return {...entry, status:'verified', intervals, sourceUrl:evidence.sourceUrl,
      sourceReviewFile:CAPITAL_REVIEW, sourceReviewBlobSha};
  });
  if (updates.size) throw new Error('Missing reviewed urban baseline: ' + [...updates].join(', '));
  return {...baseline, entries};
}

// The reviewed catalog already owns the SHA for each source batch and the
// evidence URL for its intervals. Do not duplicate them in the startup index.
// Standalone lifetime reviews and capital overrides retain their provenance.
export function serializePlaceLifetimes(lifetimes, catalog) {
  const batches = new Map(catalog.reviewBatches.map(row => [row.file, row.sourceBlobSha]));
  const sources = new Map(catalog.records.map(row => [row.source + ':' + row.sourceId, row]));
  const entries = lifetimes.entries.map(entry => {
    const row = sources.get(entry.source + ':' + entry.sourceId);
    const {sourceUrl, sourceReviewBlobSha, ...runtime} = entry;
    return row && row.reviewFile === entry.sourceReviewFile && sourceReviewBlobSha
      && batches.get(entry.sourceReviewFile) === sourceReviewBlobSha
      && urbanEligibilitySource(row) === sourceUrl
      ? runtime : entry;
  });
  return JSON.stringify({...lifetimes, entries}) + '\n';
}

// Repacking the shards is necessary because their byte offsets change.
function buildPlaceEdition({catalog, displayRanking, lifetimeBase, capitalReview}) {
  const capitalIndex = applyCapitalReview(catalog, capitalReview);
  const lifetimes = applyUrbanEvidence(catalog, lifetimeBase, capitalReview);
  const catalogText = sortedJson(catalog);
  const records = catalog.records.map(row => {
    const { population, priority, minZoom } = displayRanking.entries[row.sourceId];
    return normalizePlace({ ...row, population, priority, minZoom });
  });
  const lifetimeText = serializePlaceLifetimes(lifetimes, catalog);
  if (Buffer.byteLength(lifetimeText) > PLACE_LIMITS.lifetimeBytes) throw new RangeError('Place lifetimes exceed the Viewer byte limit');
  const spatial = buildPlaceSpatialPartition(records);
  const spatialRevision = hash('sha256', sortedJson({partition:spatial.spatialPartition,shards:spatial.shards})).slice(0,12);
  const manifest = { version: 1,
    revision: 'approved-places-' + hash('sha256', catalogText).slice(0, 16)
      + '-spatial-' + hash('sha256', sortedJson(displayRanking)).slice(0, 12)
      + '-' + spatialRevision,
    displayRanking, capitalIndex,
    stages: spatial.stages,
    spatialPartition: spatial.spatialPartition,
    tiles: spatial.tiles,
    shards: spatial.shards,
    search: spatial.search,
  };
  const manifestText = JSON.stringify(manifest) + '\n';
  if (Buffer.byteLength(manifestText) > PLACE_LIMITS.manifestBytes) throw new RangeError('Place manifest exceeds the Worker byte limit');
  return {catalogText, lifetimeText, shardFiles:spatial.shardFiles, manifestText, manifest,
    recordCount:records.length, tileCount:spatial.spatialPartition.totalPages,
    bytes:spatial.shardFiles.reduce((sum,row)=>sum+row.bytes.length,0)};
}

async function generatePlaceRelease({ reviewDirectory, populationDirectory, lifetimeBase } = {}) {
  const catalog = deriveReleaseCatalog(reviewDirectory);
  const populationSources = await loadArchivedDisplayPopulationSources(populationDirectory);
  const displayRanking = generateApprovedPlaceDisplayRanks(catalog.records,
    populationSources.records, populationSources.sourceSha256);
  const baseline = lifetimeBase ?? JSON.parse(readLibraryDataFile(OUTPUT_PREFIX + LIFETIMES_FILE));
  const capitalReview = reviewDirectory
    ? readFileSync(join(reviewDirectory, 'territorial-capitals-reviewed-v1.json'))
    : readLibraryDataFile(CAPITAL_REVIEW, {fetch:true});
  return buildPlaceEdition({catalog, displayRanking, lifetimeBase:buildReleaseLifetimes(catalog, baseline),
    capitalReview:JSON.parse(capitalReview)});
}

async function publishPlaceRelease({ check = false } = {}) {
  const generated = await generatePlaceRelease();
  const catalog = JSON.parse(generated.catalogText);
  verifyPlaceReleaseApproval(catalog, generated.manifest, readFileSync(reportPath(catalog.approval.file, { access: 'read' })));
  const outputs = new Map([
    [CATALOG_FILE, Buffer.from(generated.catalogText)],
    [LIFETIMES_FILE, Buffer.from(generated.lifetimeText)],
    ...generated.shardFiles.map(row => [row.name,row.bytes]),
    [MANIFEST_FILE, Buffer.from(generated.manifestText)],
  ]);
  const paths = placeReleasePaths(generated.manifest);
  const publish = () => { for (const path of paths) {
    const name = path.slice(OUTPUT_PREFIX.length), bytes = outputs.get(name);
    if (!bytes) throw new Error('Missing generated release asset ' + path);
    const filename = join(ROOT, path);
    if (check) {
      let existing;
      try { existing = readFileSync(filename); }
      catch { throw new Error('Missing published asset ' + filename); }
      const checked = name.endsWith('.json') ? canonicalPlaceTextBytes(existing) : existing;
      if (!checked.equals(bytes)) throw new Error('Place release asset drift: ' + filename);
    } else writeFileSync(filename, bytes);
  } };
  if (check) publish();
  else withLibraryOutputs({ root: ROOT, paths: paths.map(path => join(ROOT, path)) }, publish);
  return { records: generated.recordCount, tiles:generated.tileCount, shards:generated.shardFiles.length,
    bytes:generated.bytes, searchPrefixes: Object.keys(generated.manifest.search).length, check };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  console.log(JSON.stringify(await publishPlaceRelease({ check: process.argv.includes('--check') })));
}
