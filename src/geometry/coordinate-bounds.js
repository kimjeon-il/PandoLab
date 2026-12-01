/**
 * Scans raw nested coordinate arrays without applying projection or date-line
 * wrapping. Empty or wholly malformed input leaves the caller-owned sentinel
 * unchanged.
 */
export function coordinateBounds(value, bounds = [Infinity, Infinity, -Infinity, -Infinity]) {
  if (!Array.isArray(value)) return bounds;
  if (value.length >= 2 && !Array.isArray(value[0]) && !Array.isArray(value[1])
    && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
    return bounds;
  }
  value.forEach(item => coordinateBounds(item, bounds));
  return bounds;
}

// Keep each connected path together when choosing an empty longitude gap.
// A path crossing the date line has a small unwrapped span, while a ring
// around a pole may cover every longitude.
export function globeFeatureBounds(feature) {
  const intervals = [];
  let south = Infinity, north = -Infinity;
  function addPath(points) {
    let previous = null, unwrapped = 0, low = Infinity, high = -Infinity;
    for (const point of points ?? []) {
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1]))continue;
      const [lon, lat] = point;
      const delta = previous === null ? 0 : (lon - previous) % 360;
      unwrapped = previous === null ? lon : unwrapped + (delta > 180 ? delta - 360 : delta < -180 ? delta + 360 : delta);
      previous = lon;
      low = Math.min(low, unwrapped); high = Math.max(high, unwrapped);
      south = Math.min(south, lat); north = Math.max(north, lat);
    }
    if (previous === null)return;
    const start = ((low + 180) % 360 + 360) % 360, span = Math.min(360, high - low);
    intervals.push([start, Math.min(360, start + span)]);
    if (start + span >= 360)intervals.push([0, start + span - 360]);
  }
  function visit(row) {
    if (!row)return;
    switch (row.type) {
      case 'FeatureCollection': row.features.forEach(visit); break;
      case 'Feature': visit(row.geometry); break;
      case 'GeometryCollection': row.geometries.forEach(visit); break;
      case 'Point': addPath([row.coordinates]); break;
      case 'MultiPoint': row.coordinates.forEach(point => addPath([point])); break;
      case 'LineString': addPath(row.coordinates); break;
      case 'MultiLineString':
      case 'Polygon': row.coordinates.forEach(addPath); break;
      case 'MultiPolygon': row.coordinates.forEach(polygon => polygon.forEach(addPath)); break;
    }
  }
  visit(feature);
  if (!intervals.length)return null;
  intervals.sort((a, b) => a[0] - b[0]);
  let end = intervals[0][1], largestGap = 0, west = -180, east = 180;
  function considerGap(from, to) {
    if (to - from <= largestGap)return;
    largestGap = to - from; west = to % 360 - 180; east = from - 180;
  }
  for (const [nextStart, nextEnd] of intervals) {
    considerGap(end, nextStart);
    end = Math.max(end, nextEnd);
  }
  considerGap(end, intervals[0][0] + 360);
  return [[west, south], [east, north]];
}
