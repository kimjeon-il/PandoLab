import { PLACE_LIMITS } from '../document/place-limits.js';
import { referenceZoomPixelsPerDegree } from '../map/map-display-zoom.js';

export const LABEL_PRIORITIES = Object.freeze({ country: 100, capital: 90, majorCity: 70, administrative: 60, place: 40 });

const territorialSizeStops = [{zoom:4, size:28}, {zoom:6, size:38}, {zoom:9, size:50}];
const fraction = (value, start, end) => Math.max(0, Math.min(1, (value-start)/(end-start)));

function territorialSizeAtZoom(shortSide, zoom) {
  const index = zoom <= 6 ? 0 : 1;
  const lower = territorialSizeStops[index], upper = territorialSizeStops[index + 1];
  const cap = lower.size + (upper.size - lower.size) * fraction(zoom, lower.zoom, upper.zoom);
  const pixels = shortSide * referenceZoomPixelsPerDegree(zoom);
  const smallTerritory = Math.round(60 * fraction(pixels, 22, 147));
  const largeTerritory = Math.round((cap - 19) * 10 * fraction(pixels, 147, 440));
  return 13 + (smallTerritory + largeTerritory) / 10;
}

export function territorialLabelPixelSize(shortSide, zoom) {
  const lowerZoom = Math.floor(zoom), t = zoom - lowerZoom;
  const base = territorialSizeAtZoom(shortSide, lowerZoom);
  return t === 0 ? base : base + (territorialSizeAtZoom(shortSide, lowerZoom + 1) - base) * t;
}

export function territorialLabelShortSide(componentBounds, [longitude, latitude]) {
  let nearest, distance = Infinity, area = 0;
  for (const bounds of componentBounds) {
    const [west, south, east, north] = bounds;
    const midpoint = (west + east) / 2;
    const localLongitude = longitude + 360 * Math.round((midpoint - longitude) / 360);
    const dx = Math.max(west - localLongitude, localLongitude - east, 0);
    const dy = Math.max(south - latitude, latitude - north, 0);
    const nextDistance = Math.hypot(dx, dy);
    const nextArea = (east - west) * (north - south);
    if (nextDistance < distance || (nextDistance === distance && nextArea > area)) {
      nearest = bounds;
      distance = nextDistance;
      area = nextArea;
    }
  }

  if (!nearest) return 0;
  const [west, south, east, north] = nearest;
  // Measure at the anchor's latitude, independently of the viewport and camera.
  const latitudeScale = Math.cos(Math.min(Math.abs(latitude), 85) * Math.PI / 180);
  return Math.min(east - west, (north - south) / latitudeScale);
}

export function bufferedPlaceBounds(bounds, currentBounds) {
  const [west, south, east, north] = bounds;
  if (currentBounds) {
    const [left, bottom, right, top] = currentBounds;
    const turns = Math.round(((left + right) - (west + east)) / 720);
    if (south >= bottom && north <= top && (right - left >= 360 ||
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

export function selectPlaceLabelCandidates(candidates, limit) {
  const ranked = [...candidates].sort((a, b) => Number(!!b.selected)-Number(!!a.selected)||b.priority-a.priority||a.key.localeCompare(b.key));
  const inView = candidate => candidate.selected||candidate.cameraVisible;
  return [...ranked.filter(inView).slice(0, limit),
    ...ranked.filter(candidate => !inView(candidate)&&candidate.viewportVisible)
      .slice(0, Math.min(limit, PLACE_LIMITS.retainedRecords))];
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

export function normalizeLabelSettings(raw = {}) {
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
