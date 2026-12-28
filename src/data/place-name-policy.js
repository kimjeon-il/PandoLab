import { parseTemporal, sharedCalculationCore } from '../document/temporal.js';
import { placeMonthEnd } from './place-lifetime-policy.js';
import { DEFAULT_PLACE_LANGUAGES, placeNamePeriodBoundary } from '../document/place-contract.js';

// Adapt the reviewed period to the Core interface, which consumes active name evidence.
function placeWithActiveNames(place, date) {
  if (!date || !place.nameTimeline?.some(row => row.fromMonth || placeNamePeriodBoundary(row, true))) return place;
  const active = { fromDate: date };
  for (const period of place.nameTimeline) {
    if (placeNamePeriodBoundary(period) > date) break;
    const end = placeNamePeriodBoundary(period, true);
    for (const key of ['ko', 'en', 'native']) {
      if (!Object.hasOwn(period, key)) continue;
      if (!end || date < end) active[key] = period[key];
      else delete active[key];
      if (key === 'native') active.nativeExtras = active.native ? period.nativeExtras ?? [] : [];
    }
  }
  return { ...place, nameTimeline: [active] };
}

/** Shared period projection. No evidence exists here for builtin places in BCE. */
export function placeLabelRowsAtMonth(place, month, languages = DEFAULT_PLACE_LANGUAGES) {
  if (String(month || '').startsWith('-')) return [];
  const date = typeof month === 'string' && /^\d{4}-\d{2}$/.test(month) ? placeMonthEnd(month) : null;
  return resolvePlaceLabelRows(place, languages, date);
}

let latestReference;
function referenceCutoff(date) {
  if (typeof date==='string' && latestReference?.date===date) return latestReference.cutoff;
  const reference = parseTemporal(date, { nullable:false });
  if (reference.precision !== 'date') throw new TypeError('Invalid place name reference date');
  const cutoff = reference.canonical.replace(/-\d{2}-\d{2}$/u, '-01-01');
  latestReference = {date, cutoff};
  return cutoff;
}

/** Select period-appropriate names, then suppress duplicate visual text across all languages. */
export function resolvePlaceLabelRows(place, languages = DEFAULT_PLACE_LANGUAGES, mapDate = null,
  sourceReferenceDate = new Date().toISOString().slice(0, 10)) {
  if (mapDate != null && !/^\d{4}-\d{2}-\d{2}$/u.test(mapDate)) throw new TypeError('Invalid map label date');
  if (typeof sharedCalculationCore.placeNameRows !== 'function') throw new Error('Required place naming capability is unavailable');
  // The current year uses the published current names, including earlier months.
  const historicalCutoff = mapDate == null ? '' : referenceCutoff(sourceReferenceDate);
  const rows = [], seen = new Set();
  const add = (language, value, modernName) => {
    const name = String(value || '').trim(), key = name.normalize('NFKC').toLocaleLowerCase();
    if (name && !seen.has(key)) { seen.add(key); rows.push(Object.freeze({ language,
      text: (modernName ? '(현)' : '') + name, modernName })); }
  };
  for (const row of sharedCalculationCore.placeNameRows(placeWithActiveNames(place, mapDate), languages || {}, mapDate || '', historicalCutoff)) {
    add(row.language, row.text, row.modernName);
  }
  return rows;
}

// Normalized place records and their timelines are immutable. Cache the
// effective naming interval, not every calendar month. Core still resolves
// the exact spelling and historical-prefix policy on interval changes.
const mapNameCache = new WeakMap();
function mapNamingInterval(place, month, showNativeNames) {
 if (!place||!Object.isFrozen(place)||!Array.isArray(place.nameTimeline)||!Object.isFrozen(place.nameTimeline)||
  place.nameTimeline.some(row => !Object.isFrozen(row)))return null;
 const value = String(month??'');
 if (value.startsWith('-'))return 'bce:'+Number(showNativeNames);
 if (!/^\d{4}-\d{2}$/.test(value))return 'reference:'+Number(showNativeNames);
 if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(value)||value.startsWith('0000'))return null;
 const cutoff = String(new Date().getUTCFullYear()).padStart(4,'0')+'-01';
 let reached = 0, expired = 0;
 for (const row of place.nameTimeline) {
  const boundary = placeNamePeriodBoundary(row).slice(0, 7);
  if (value<boundary)break; reached++;
  const end = placeNamePeriodBoundary(row, true);
  if (end && value >= end.slice(0, 7)) expired++;
 }
 return cutoff+':'+Number(value<cutoff)+':'+reached+':'+expired+':'+Number(showNativeNames);
}

/** Rows of a single map symbol, starting with the mandatory Korean name. */
export function mapPlaceLabelRowsAtMonth(place, month, { showNativeNames = false } = {}) {
  const key = mapNamingInterval(place, month, showNativeNames);
  const cached = key!==null?mapNameCache.get(place):null;
  if (cached?.key===key)return cached.rows;
  const rows = placeLabelRowsAtMonth(place, month, { ko: true });
  if (rows.length&&showNativeNames) {
    // Query native-only so identical Korean/native names do not promote a
    // second co-official name to the primary native position.
    const primaryNative = placeLabelRowsAtMonth(place, month, {native:true})[0];
    const normalized = text => String(text||'').replace(/^\(현\)/u,'').normalize('NFKC').toLocaleLowerCase();
    if (primaryNative&&!rows.some(row => normalized(row.text)===normalized(primaryNative.text)))rows.push(primaryNative);
  }
  if (key!==null) {Object.freeze(rows); mapNameCache.set(place, {key, rows});}
  return rows;
}
