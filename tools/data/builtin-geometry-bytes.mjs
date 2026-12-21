import {readGlobeFaces,worldFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';
import {createFaceOutlines} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods} from '../../scripts/lib/globe-face-periods.mjs';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';

export function readBuiltinGeometryTransport(read,spec) {
  const bytes = read(spec.file);
  if (!Buffer.isBuffer(bytes)||bytes.length!==spec.compressedBytes||digest(bytes)!==spec.sha256)
    throw Error('Invalid builtin geometry stored bytes: '+spec.file);
  const decoded = gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});
  if (decoded.length!==spec.decodedBytes)throw Error('Invalid builtin geometry decoded bytes: '+spec.file);
  return decoded;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Coordinates remain exact. Only ring origin, winding, hole order and
// component order are ignored. Keep every vertex, including collinear ones.
function leastRotation(points) {
  const n = points.length;
  let left = 0, right = 1, offset = 0;
  while (left < n && right < n && offset < n) {
    const a = points[(left + offset) % n], b = points[(right + offset) % n];
    if (a === b) { offset++; continue; }
    if (a > b) { left += offset + 1; if (left === right) left++; }
    else { right += offset + 1; if (right === left) right++; }
    offset = 0;
  }
  const start = Math.min(left, right);
  return JSON.stringify([...points.slice(start), ...points.slice(0, start)]);
}

function canonicalRing(ring) {
  if (!Array.isArray(ring) || ring.length < 4 || JSON.stringify(ring[0]) !== JSON.stringify(ring.at(-1)))
    throw Error('Expected a closed polygon ring');
  const points = ring.slice(0, -1).map(point => {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))
      throw Error('Expected finite WGS84 coordinates');
    return JSON.stringify(point);
  });
  const forward = leastRotation(points), reverse = leastRotation([...points].reverse());
  return forward < reverse ? forward : reverse;
}

export function builtinGeometryCoordinateKey(geometry) {
  if (!['Polygon','MultiPolygon'].includes(geometry?.type)) throw Error('Expected polygon geometry');
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return JSON.stringify(polygons.map(([shell,...holes]) =>
    JSON.stringify([canonicalRing(shell),...holes.map(canonicalRing).sort()])).sort());
}

export function sameBuiltinGeometryCoordinates(left, right) {
  return left === right || builtinGeometryCoordinateKey(left) === builtinGeometryCoordinateKey(right);
}

export function createBuiltinGeometryReader(read) {
  let project;
  return asset=>{
    if(!asset.topology)throw Error('World face reference required');
    if(!project){
      const data=readGlobeFaces(path=>read(path.slice(worldFaceRoot.length-'faces/world/'.length)));
      const {outline}=createFaceOutlines(data,new Map(data.shared.links));
      const rows=new Map();
      for(const periods of facePeriods(data).values())for(const {ref,faces,from} of periods)
        rows.set(ref.id,{faces,day:from});
      project=id=>outline(rows.get(id)).geometry;
    }
    const bytes=Buffer.from(JSON.stringify(project(asset.id)));
    if(bytes.length!==asset.decodedBytes||digest(bytes)!==asset.contentSha256)throw Error('Invalid face projection '+asset.id);
    return bytes;
  };
}
