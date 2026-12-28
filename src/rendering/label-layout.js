import { PLACE_LIMITS } from '../document/place-limits.js';
import { capitalActiveAtDate, isBuiltinPlaceId } from '../document/place-contract.js';
import { referenceZoomPixelsPerDegree } from '../map/map-display-zoom.js';

export const LABEL_PRIORITIES = Object.freeze({ country: 100, capital: 90, majorCity: 70, administrative: 60, place: 40 });

export const COUNTRY_LABEL_MIN_ZOOM = 3;
export const COUNTRY_ENTRY_DIAMETER = 7;
export const COUNTRY_MIN_PIXELS=9.45, COUNTRY_HALO=.53;
const countryWidthFraction=.5;
export const PLACE_SCALE_ZOOM = 8;
const zoomZeroScale=referenceZoomPixelsPerDegree(0)*180/Math.PI;

// Use the geometric admission threshold, never the frame in which a label
// happened to win a collision or its glyphs first reached the GPU.
export function territorialLabelMetrics({area,groupAreaKm2,groupWidthKm,minZoom=COUNTRY_LABEL_MIN_ZOOM}) {
  const weight=Math.max(0,Math.min(1,(Math.sqrt(groupAreaKm2)-150)/350));
  const extra=Math.max(0,Math.min(6,2*Math.log2(groupAreaKm2/250000)));
  const firstPixels=COUNTRY_MIN_PIXELS+5.85*(weight+extra/14.5);
  const firstZoom=Math.max(COUNTRY_LABEL_MIN_ZOOM,minZoom,Math.log2(COUNTRY_ENTRY_DIAMETER/(Math.sqrt(area)*zoomZeroScale)));
  // Conservative size for spatial culling before any text has been measured.
  return {firstPixels,firstZoom,widthAtZero:countryWidthFraction*groupWidthKm/6371*zoomZeroScale};
}

export function fitTerritorialLabel({firstPixels,firstZoom,widthAtZero}, inkEm) {
  const widthZoom=Math.log2((inkEm*COUNTRY_MIN_PIXELS+2*COUNTRY_HALO)/widthAtZero);
  const zoom=Math.max(firstZoom,widthZoom);
  const available=(widthAtZero*2**zoom-2*COUNTRY_HALO)/inkEm;
  const pixels=Math.max(COUNTRY_MIN_PIXELS,Math.min(firstPixels,available));
  return {firstZoom:zoom,firstPixels:pixels,widthZoom,haloRatio:COUNTRY_HALO/pixels};
}

export function placeLabelPixelSize(zoom) {
  const base=12+Math.max(0,Math.min(zoom,PLACE_SCALE_ZOOM)-4)*1.25;
  return base*2**Math.max(0,zoom-PLACE_SCALE_ZOOM);
}

export function bufferedPlaceBounds(bounds, currentBounds) {
  const [west, south, east, north] = bounds;
  if (currentBounds) {
    const [left, bottom, right, top] = currentBounds;
    const turns = Math.round(((left + right) - (west + east)) / 720);
    // A continent-sized window can exhaust the worker's candidate limit
    // on distant cities after a zoom. Keep pan reuse at comparable scales.
    const comparable = right - left <= 2 * (east - west) && top - bottom <= 2 * (north - south);
    if (comparable && south >= bottom && north <= top && (right - left >= 360 ||
        (west + turns * 360 >= left && east + turns * 360 <= right))) return currentBounds;
  }
  // Keep a modest margin so a small pan and its return share the same query.
  const longitudeMargin = Math.min(180 - (east - west) / 2, (east - west) * .15);
  const latitudeMargin = (north - south) * .15;
  return [west - longitudeMargin, Math.max(-90, south - latitudeMargin),
    east + longitudeMargin, Math.min(90, north + latitudeMargin)];
}

/** Conservative camera-bound check shared by the place Worker and Viewer.
 * The globe renderer owns exact occlusion and label collision decisions.
 */
export function coordinateInGeographicBounds(coordinate, bounds) {
  const lon = Number(coordinate?.[0]), lat = Number(coordinate?.[1]);
  if (!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lat)>90)return false;
  if (!Array.isArray(bounds)||bounds.length!==4||!bounds.every(Number.isFinite))return true;
  const [west, south, east, north] = bounds;
  if (lat<south||lat>north)return false;
  const span = east-west>=360?360:((east-west)%360+360)%360||360;
  return ((lon-west)%360+360)%360<=span;
}

const markerRank = {capital:3, temporary:2, secondary:1};

export function placeMarkerAtDate(place, date, capitalOwners) {
  if (!['capital','city','town'].includes(place.kind))return '';
  if (!isBuiltinPlaceId(place.id))return place.kind;
  let marker = place.kind==='capital'?'city':place.kind;
  if (date) for (const period of place.capitalPeriods) {
    if (!capitalOwners.has(period.countryId) || !capitalActiveAtDate(period, date)) continue;
    if (period.role==='capital'||period.role==='joint')return 'capital';
    if (comparePlaceMarkers(period.role,marker)<0) marker=period.role;
  }
  return marker;
}

export function comparePlaceMarkers(a, b) {
  return (markerRank[b]??0)-(markerRank[a]??0);
}

export function comparePlaceLabels(a, b) {
  return Number(!!b.selected)-Number(!!a.selected)||comparePlaceMarkers(a.marker,b.marker)
    ||b.priority-a.priority||a.key.localeCompare(b.key);
}

export function rankPlaceLabelCandidates(candidates) {
  return candidates.sort(comparePlaceLabels);
}

export function selectPlaceLabelCandidates(ranked, limit, cameraBounds, bufferedBounds) {
  const visible = [], nearby = [], nearbyLimit = Math.min(limit, PLACE_LIMITS.retainedRecords);
  for (const candidate of ranked) {
    if (visible.length >= limit && nearby.length >= nearbyLimit) break;
    if (candidate.selected || coordinateInGeographicBounds(candidate.coordinate, cameraBounds)) {
      if (visible.length < limit) visible.push(candidate);
    } else if (nearby.length < nearbyLimit && coordinateInGeographicBounds(candidate.coordinate, bufferedBounds)) {
      nearby.push(candidate);
    }
  }
  return [...visible, ...nearby];
}

const AUTOMATIC_LABEL_POLICIES = Object.freeze({
  country: Object.freeze({ priority: LABEL_PRIORITIES.country, minZoom: -2, maxZoom: Infinity, collisionGroup: 'country' }),
  capital: Object.freeze({ priority: LABEL_PRIORITIES.capital, minZoom: 0, maxZoom: Infinity, collisionGroup: 'place' }),
  city: Object.freeze({ priority: LABEL_PRIORITIES.majorCity, minZoom: 1.25, maxZoom: Infinity, collisionGroup: 'place' }),
  region: Object.freeze({ priority: LABEL_PRIORITIES.administrative, minZoom: 1, maxZoom: Infinity, collisionGroup: 'place' }),
  town: Object.freeze({ priority: LABEL_PRIORITIES.place, minZoom: 2.5, maxZoom: Infinity, collisionGroup: 'place' }),
  mountain: Object.freeze({ priority: LABEL_PRIORITIES.place, minZoom: 2, maxZoom: Infinity, collisionGroup: 'place' }),
  water: Object.freeze({ priority: LABEL_PRIORITIES.place, minZoom: 1.5, maxZoom: Infinity, collisionGroup: 'place' }),
  custom: Object.freeze({ priority: LABEL_PRIORITIES.place, minZoom: 1.5, maxZoom: Infinity, collisionGroup: 'place' }),
});

function normalizeLabelSettings(raw = {}) {
  const manualPosition = Array.isArray(raw.manualPosition) && raw.manualPosition.length >= 2
    ? [Number(raw.manualPosition[0]), Number(raw.manualPosition[1])]
    : null;
  return {
    priority: raw.priority != null && raw.priority !== '' && Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : null,
    minZoom: raw.minZoom != null && raw.minZoom !== '' && Number.isFinite(Number(raw.minZoom)) ? Number(raw.minZoom) : 0,
    maxZoom: raw.maxZoom != null && raw.maxZoom !== '' && Number.isFinite(Number(raw.maxZoom)) ? Number(raw.maxZoom) : Infinity,
    manualPosition,
    pinned: raw.pinned === true,
    collisionGroup: String(raw.collisionGroup || 'map'),
  };
}

export function automaticLabelSettings(kind, raw = {}) {
  const normalized = normalizeLabelSettings(raw);
  const policy = AUTOMATIC_LABEL_POLICIES[String(kind || 'custom')] || AUTOMATIC_LABEL_POLICIES.custom;
  return {
    ...normalized,
    priority: policy.priority,
    minZoom: policy.minZoom,
    maxZoom: policy.maxZoom,
    collisionGroup: policy.collisionGroup,
    pinned: normalized.pinned === true || !!normalized.manualPosition,
  };
}

export function labelKey(sourceType, sourceId) {
  return `${String(sourceType)}:${String(sourceId)}`;
}
