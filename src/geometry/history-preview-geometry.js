import { globeFeatureBounds } from './coordinate-bounds.js';

const polygons = geometry => geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
const wrap = longitude => ((longitude + 180) % 360 + 360) % 360 - 180;
const span = (west, east) => east < west ? east - west + 360 : east - west;

export function historyGeometryBounds(geometry) {
  return polygons(geometry).map(([ring]) => globeFeatureBounds({type:'LineString', coordinates:ring}).flat());
}

export function historyPreviewFrame(boxes, width = 384, height = 216) {
  const segments = boxes.map(([west,south,east,north]) => {
    const length = span(west,east);
    const points = [west];
    for (let offset = 90; offset < length; offset += 90) points.push(wrap(west + offset));
    return {type:'LineString', coordinates:[...points.map(lon => [lon,south]),[east,north]]};
  });
  const bounds = globeFeatureBounds({type:'GeometryCollection', geometries:segments});
  if (!bounds) return null;
  const [[west,south],[east,north]] = bounds;
  const longitude = west + span(west,east)/2, latitude = (south+north)/2;
  const longitudeScale = Math.max(.2,Math.cos(latitude*Math.PI/180));
  const scale = Math.min((width-24)/Math.max(.2,span(west,east)*longitudeScale),
    (height-24)/Math.max(.2,north-south));
  return {longitude, latitude, longitudeScale, scale, width, height,
    extent:[longitude-width/(2*longitudeScale*scale),latitude-height/(2*scale),
      longitude+width/(2*longitudeScale*scale),latitude+height/(2*scale)]};
}

function nearBox([west,south,east,north],longitude) {
  const half = span(west,east)/2;
  const center = longitude + wrap(west+half-longitude);
  return [center-half,south,center+half,north];
}

function boxGap(a,b) {
  return Math.hypot(Math.max(0,a[0]-b[2],b[0]-a[2]),Math.max(0,a[1]-b[3],b[1]-a[3]));
}

// A small envelope tolerance deliberately keeps near misses as candidates.
// These are nearby geometries for visual inspection, rather than topological contacts.
export function rankHistoryNeighbors(frame, subjectBoxes, candidates, limit = 6) {
  const boxes = values => values.flatMap(box => {
    const center = nearBox(box,frame.longitude);
    return [0,-360,360].map(offset => [center[0]+offset,center[1],center[2]+offset,center[3]])
      .filter(placed => boxGap(placed,frame.extent)===0);
  });
  const subject = boxes(subjectBoxes);
  const margin = Math.min(1,Math.max(.12,12/frame.scale));
  const ranked = [];
  for (const candidate of candidates) {
    let proximity = Infinity, area = 0;
    for (const box of boxes(candidate.boxes)) {
      for (const edge of subject) proximity = Math.min(proximity,boxGap(edge,box));
      area += Math.max(0,Math.min(box[2],frame.extent[2])-Math.max(box[0],frame.extent[0]))
        *Math.max(0,Math.min(box[3],frame.extent[3])-Math.max(box[1],frame.extent[1]));
    }
    if (proximity<=margin) ranked.push({candidate,proximity,area});
  }
  return ranked.sort((a,b) => a.proximity-b.proximity || b.area-a.area ||
    a.candidate.id.localeCompare(b.candidate.id)).slice(0,limit).map(row => row.candidate);
}

export function traceHistoryPolygon(context, frame, geometry) {
  const { longitude,latitude,longitudeScale,scale,width,height } = frame;
  const project = (x,y) => [width/2+(x-longitude)*longitudeScale*scale,height/2-(y-latitude)*scale];
  for (const polygon of polygons(geometry)) {
    const [[west,south],[east,north]] = globeFeatureBounds({type:'LineString',coordinates:polygon[0]});
    const box = nearBox([west,south,east,north],longitude);
    for (const shift of [0,-360,360]) {
      const placed = [box[0]+shift,south,box[2]+shift,north];
      if (boxGap(placed,frame.extent)>0) continue;
      for (const ring of polygon) {
        let previous = (placed[0]+placed[2])/2;
        ring.forEach(([lon,lat],index) => {
          previous += wrap(lon-previous);
          const point = project(previous,lat);
          if (index===0) context.moveTo(...point);
          else context.lineTo(...point);
        });
        context.closePath();
      }
    }
  }
}
