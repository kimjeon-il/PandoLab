export { PLACE_LIMITS } from './place-limits.js';

/** Builtin places share label identity but not project storage. */
export const PLACE_KINDS = Object.freeze(['capital', 'city', 'region', 'town', 'mountain', 'water', 'custom']);
const PLACE_LANGUAGES = Object.freeze(['ko', 'en', 'native']);
export const DEFAULT_PLACE_LANGUAGES = Object.freeze({ ko: true, en: false, native: false });
const PLACE_NAME_TRANSITION_LIMIT = 16;
/** Canonical platform-neutral PLAC binary format; frozen bytes are tested separately. */
export const PLACE_TILE_FORMAT = Object.freeze({
  magic: 0x43414c50,
  version: 4,
  headerBytes: 32,
  recordBytes: 76,
  stringOffsetBase: 36,
  stringOffsetStride: 4,
  stringFields: Object.freeze(['sourceId', 'name', 'countryCode', 'source', 'featureCode', 'nameEn', 'nameNative', 'nameNativeExtrasText', 'nameTimelineText', 'capitalPeriodsText']),
  maxStringBytes: 16 * 1024,
});
export function normalizePlaceLanguages(value) {
  const flags = Object.fromEntries(PLACE_LANGUAGES.map(language => [language, value?.[language] === true]));
  return PLACE_LANGUAGES.some(language => flags[language]) ? flags : { ...DEFAULT_PLACE_LANGUAGES };
}
export const isBuiltinPlaceId = id => /^builtin:place:[a-z0-9-]+:.+$/u.test(String(id || ''));
export const normalizePlaceQuery = value => String(value || '').normalize('NFKC').trim().toLocaleLowerCase('ko').replace(/\s+/gu, ' ');
const EMPTY_TIMELINE = Object.freeze([]);
const EMPTY_NATIVE_EXTRAS = Object.freeze([]);
const EMPTY_CAPITAL_PERIODS = Object.freeze([]);

function text(value, name, maximum, required = false) {
  const result = String(value ?? '').trim();
  if ((required && !result) || [...result].length > maximum || result.includes('\0')) throw new TypeError('Invalid place ' + name);
  return result;
}


function isExactPlaceDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function placeNamePeriodBoundary(period, end = false) {
  const date = end ? period.untilDateExclusive : period.fromDate;
  const month = end ? period.untilMonthExclusive : period.fromMonth;
  const year = end ? period.untilYear : period.fromYear;
  if (date !== undefined) return date;
  if (month !== undefined) return month + '-01';
  return year === undefined ? null : String(year).padStart(4, '0') + '-01-01';
}

export const CAPITAL_ROLES = Object.freeze(['capital', 'joint', 'secondary', 'temporary']);
export const CAPITAL_FUNCTIONS = Object.freeze(['administrative', 'legislative', 'judicial', 'royal', 'constitutional']);

// For an imprecise handover the incoming city is certain only at the
// end of that month/year. Do not show it on an invented January 1.
export function capitalPeriodStart(period) {
  return period.fromYear != null ? String(period.fromYear).padStart(4, '0') + '-12-31'
    : placeNamePeriodBoundary(period);
}

export function capitalActiveAtDate(period, date) {
  const end = placeNamePeriodBoundary(period, true);
  return date >= capitalPeriodStart(period) && (!end || date < end);
}

export function normalizeCapitalPeriods(value) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return EMPTY_CAPITAL_PERIODS;
  if (!Array.isArray(value)) throw new TypeError('Invalid place capital periods');
  return Object.freeze(value.map(period => {
    const {countryId, role, functions = [], source} = period ?? {};
    if (typeof countryId !== 'string' || typeof source !== 'string' || !CAPITAL_ROLES.includes(role)
        || !Array.isArray(functions) || functions.some(key => !CAPITAL_FUNCTIONS.includes(key))
        || new Set(functions).size !== functions.length)
      throw new TypeError('Invalid place capital period');
    return Object.freeze({countryId:text(countryId, 'capital country ID', 128, true), role,
      functions:Object.freeze([...functions]), ...periodBoundaries(period, 'capital'),
      source:text(source, 'capital source', 512, true)});
  }));
}

function nativeNameKey(value) {
  return value.normalize('NFKC').toLocaleLowerCase();
}
/** Primary name has one owner (nameNative); extras contain only other distinct official forms. */
function normalizeNativeExtras(value, primary, field) {
  if (value == null) return EMPTY_NATIVE_EXTRAS;
  if (!Array.isArray(value) || value.length > 2 || (value.length > 0 && !primary)) throw new TypeError('Invalid place ' + field);
  const seen = new Set(primary ? [nativeNameKey(primary)] : []);
  return Object.freeze(value.map(item => {
    if (typeof item !== 'string') throw new TypeError('Invalid place ' + field);
    const name = text(item, field, 256, true), key = nativeNameKey(name);
    if (seen.has(key)) throw new TypeError('Duplicate place ' + field);
    seen.add(key);
    return name;
  }));
}

function periodBoundaries(entry, kind) {
    const boundaries = {};
    for (const [end, fields] of [
      [false, ['fromDate', 'fromMonth', 'fromYear']],
      [true, ['untilDateExclusive', 'untilMonthExclusive', 'untilYear']],
    ]) {
      const selected = fields.filter(field => Object.hasOwn(entry, field));
      if (selected.length > 1 || (!end && !selected.length)) throw new TypeError('Invalid place ' + kind + ' period precision');
      if (!selected.length) continue;
      const [field] = selected;
      const value = entry[field];
      if ((field === fields[0] && (!isExactPlaceDate(value) || value.startsWith('0000')))
        || (field === fields[1] && (typeof value !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value) || value.startsWith('0000')))
        || (field === fields[2] && (!Number.isInteger(value) || value < 1 || value > 9999)))
        throw new TypeError('Invalid place ' + kind + ' period boundary');
      boundaries[field] = value;
    }
    const boundary = placeNamePeriodBoundary(boundaries);
    const until = placeNamePeriodBoundary(boundaries, true);
    if (until && until <= boundary) throw new TypeError('Invalid place ' + kind + ' period range');
    return boundaries;
}

function normalizeNameTimeline(value) {
  if (value == null) return EMPTY_TIMELINE;
  if (!Array.isArray(value) || value.length > PLACE_NAME_TRANSITION_LIMIT) throw new TypeError('Invalid place name timeline');
  let previous = '';
  return Object.freeze(value.map(entry => {
    if (!entry || typeof entry !== 'object') throw new TypeError('Invalid place name transition');
    const boundaries = periodBoundaries(entry, 'name');
    const boundary = placeNamePeriodBoundary(boundaries);
    if (boundary <= previous) throw new TypeError('Unordered place name timeline');
    previous = boundary;
    const names = {};
    for (const language of PLACE_LANGUAGES) if (entry[language] != null) names[language] = text(entry[language], 'historical ' + language, 256, true);
    if (entry.nativeExtras != null) {
      if (names.native == null) throw new TypeError('Historical nativeExtras requires a native primary');
      names.nativeExtras = normalizeNativeExtras(entry.nativeExtras, names.native, 'historical nativeExtras');
    }
    if (!Object.keys(names).length) throw new TypeError('Empty place name transition');
    return Object.freeze({ ...boundaries, ...names });
  }));
}

export function normalizePlace(raw) {
  const nameNative = text(raw?.nameNative, 'nameNative', 256);
  const nameNativeExtras = normalizeNativeExtras(raw?.nameNativeExtras, nameNative, 'nameNativeExtras');
  const source = text(raw?.source, 'source', 32, true);
  if (!/^[a-z0-9-]+$/u.test(source)) throw new TypeError('Invalid place source');
  const sourceId = text(raw.sourceId, 'sourceId', 128, true);
  const coordinates = [Number(raw.coordinates?.[0]), Number(raw.coordinates?.[1])];
  if (!coordinates.every(Number.isFinite) || Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) throw new TypeError('Invalid place coordinates');
  const population = Number(raw.population ?? 0), priority = Number(raw.priority ?? 40), minZoom = Number(raw.minZoom ?? 0);
  if (!Number.isFinite(population) || population < 0 || !Number.isFinite(Math.fround(priority)) || !Number.isFinite(Math.fround(minZoom)) || minZoom < 0) throw new TypeError('Invalid place ranking');
  const kind = text(raw.kind || 'custom', 'kind', 32);
  if (!PLACE_KINDS.includes(kind)) throw new TypeError('Invalid place kind');
  return Object.freeze({
    id: 'builtin:place:' + source + ':' + sourceId, source, sourceId,
    name: text(raw.name, 'name', 256, true),
    nameEn: text(raw.nameEn, 'nameEn', 256),
    nameNative, nameNativeExtras,
    nameTimeline: normalizeNameTimeline(raw.nameTimeline),
    capitalPeriods: normalizeCapitalPeriods(raw.capitalPeriods),
    kind, coordinates: Object.freeze(coordinates),
    countryCode: text(raw.countryCode, 'countryCode', 8), population,
    priority: Math.fround(priority), minZoom: Math.fround(minZoom),
    featureCode: text(raw.featureCode, 'featureCode', 32), notes: '',
  });
}

/** Search only selected names, including historically selected slots and native co-official forms. */
export function selectedPlaceNames(place) {
  return [place.name, place.nameEn, place.nameNative, ...(place.nameNativeExtras || []),
    ...(place.nameTimeline || []).flatMap(entry => [entry.ko, entry.en, entry.native,
      ...(entry.nativeExtras || [])])].filter(value => typeof value === 'string' && value.trim());
}
/** Candidate ordering consumes the population/spatial score emitted by the pinned place manifest. */
export function comparePlaces(a, b) {
  return b.priority - a.priority || b.population - a.population || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
