import { referenceZoomPixelsPerDegree } from '../map/map-display-zoom.js';

const radians = Math.PI / 180;
export const GLOBE_FIELD_OF_VIEW = 2 * Math.atan(1 / 3) / radians;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const scale = (vector, amount) => vector.map(value => value * amount);
const add = (a, b) => a.map((value, index) => value + b[index]);
const subtract = (a, b) => a.map((value, index) => value - b[index]);
const length = vector => Math.hypot(...vector);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const normalized=v=>scale(v,1/length(v));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const wrap = longitude => longitude >= -180 && longitude < 180 ? longitude : ((longitude + 180) % 360 + 360) % 360 - 180;

export function globeVector([longitude, latitude]) {
  const lon = longitude * radians, lat = latitude * radians;
  const cosLat = Math.cos(lat);
  return [cosLat * Math.cos(lon), cosLat * Math.sin(lon), Math.sin(lat)];
}

function mapCoordinate(vector) {
  return [wrap(Math.atan2(vector[1], vector[0]) / radians),
    Math.atan2(vector[2], Math.hypot(vector[0], vector[1])) / radians];
}

// A radial/tangent basis has no longitude derivative singularity. The
// saved view remains the existing center/bearing/pitch/roll representation.
function globeTangentBasis(center){
  const [lon,lat]=center.map(value=>value*radians);
  return {radial:globeVector(center),east:[-Math.sin(lon),Math.cos(lon),0],
    north:[-Math.sin(lat)*Math.cos(lon),-Math.sin(lat)*Math.sin(lon),Math.cos(lat)]};
}
function globeOrientation(view){
  const {radial,east,north}=globeTangentBasis(view.center),bearing=(view.bearing??0)*radians;
  return {radial,horizontal:add(scale(east,Math.cos(bearing)),scale(north,-Math.sin(bearing))),
    vertical:add(scale(east,Math.sin(bearing)),scale(north,Math.cos(bearing)))};
}
function orientationView(view,radial,horizontal){
  const center=mapCoordinate(radial);
  // Longitude at the exact pole is a coordinate convention, not motion.
  // Preserve the old longitude there; the tangent basis carries orientation.
  if(Math.hypot(radial[0],radial[1])<1e-14)center[0]=view.center[0];
  const {east,north}=globeTangentBasis(center);
  return {...view,center,bearing:wrap(Math.atan2(-dot(horizontal,north),dot(horizontal,east))/radians)};
}
function createFrame(view, viewport) {
  const pitch = view.pitch * radians, roll = view.roll * radians;
  const {radial,horizontal,vertical}=globeOrientation(view);
  const tilt = add(scale(radial, Math.cos(pitch)), scale(vertical, -Math.sin(pitch)));
  const tiltedUp = add(scale(vertical, Math.cos(pitch)), scale(radial, Math.sin(pitch)));
  const right = add(scale(horizontal, Math.cos(roll)), scale(tiltedUp, -Math.sin(roll)));
  const up = add(scale(horizontal, Math.sin(roll)), scale(tiltedUp, Math.cos(roll)));
  const focal = viewport.height * 1.5;
  const distance = focal * radians / referenceZoomPixelsPerDegree(view.zoom);
  const eye = add(radial, scale(tilt, distance));
  const center = [
    (viewport.width + (viewport.left || 0) - (viewport.right || 0)) / 2,
    (viewport.height + (viewport.top || 0) - (viewport.bottom || 0)) / 2,
  ];
  return { right, up, forward: scale(tilt, -1), eye, focal, distance, center };
}

function projectVector(vector, frame) {
  const ray = subtract(vector, frame.eye);
  const depth = dot(ray, frame.forward);
  if (depth <= 0) return null;
  return [frame.center[0] + frame.focal * dot(ray, frame.right) / depth,
    frame.center[1] - frame.focal * dot(ray, frame.up) / depth];
}

// Use an actual spherical grab inside the globe and a continuously
// softened virtual sphere near/outside the limb. The tangent derivative
// of an exact ray hit diverges at the horizon; never feed it to a
// longitude/latitude Newton solve.
export const GLOBE_ARCBALL_POLICY=Object.freeze({limbStart:.9,maxDegreesPerPixel:1,relativeGain:2.5,
  maxZoomDegreesPerLevel:35,anchorTolerancePx:.25});
function rayDirection(frame,point){
  const x=(point[0]-frame.center[0])/frame.focal,y=(frame.center[1]-point[1])/frame.focal;
  return normalized(add(frame.forward,add(scale(frame.right,x),scale(frame.up,y))));
}
function sphereRay(frame,unit){
  const d=length(frame.eye),radial=scale(frame.eye,1/d),along=-dot(radial,unit);
  const q=d*length(cross(radial,unit)),disc=1-q*q;
  if(along<=0||disc<0)return null;
  const b=-d*along,c=(d-1)*(d+1);
  return {origin:frame.eye,direction:unit,start:c/(-b+Math.sqrt(disc)),end:-b};
}
function arcballPoint(frame,point){
  const direction=rayDirection(frame,point),d=length(frame.eye),radial=scale(frame.eye,1/d);
  const along=-dot(radial,direction),tangent=add(direction,scale(radial,along));
  const sine=length(tangent);
  if(sine<1e-15)return {vector:radial,exact:along>0};
  const q=d*sine,edge=GLOBE_ARCBALL_POLICY.limbStart;
  if(along>0&&q<=edge){
    const hit=sphereRay(frame,direction);
    if(hit)return {vector:normalized(add(hit.origin,scale(hit.direction,hit.start))),exact:true};
  }
  const base=Math.asin(edge)-Math.asin(edge/d);
  const slope=1/Math.sqrt(1-edge*edge)-1/Math.sqrt(d*d-edge*edge);
  // Match the exact hit and derivative at the soft boundary. A bounded
  // rational continuation remains responsive to captured off-globe moves.
  const remaining=Math.PI*.49-base,extra=Math.max(0,q-edge)+(along<0?d*(-along):0);
  const extension=Math.max(0,slope)*extra;
  const angle=base+remaining*extension/(remaining+extension);
  return {vector:normalized(add(scale(radial,Math.cos(angle)),scale(tangent,Math.sin(angle)/sine))),exact:false};
}
function shortestRotation(from,to,maxAngle=Math.PI){
  let axis=cross(from,to);
  const sine=length(axis),cosine=clamp(dot(from,to),-1,1);
  const full=Math.atan2(sine,cosine),angle=Math.min(full,Math.max(0,maxAngle));
  if(angle<1e-15)return null;
  if(sine<1e-14){
    if(cosine>0)return null;
    axis=normalized(cross(from,Math.abs(from[2])<.8?[0,0,1]:[0,1,0]));
  }else axis=scale(axis,1/sine);
  const sin=Math.sin(angle),cos=Math.cos(angle);
  return {limited:angle+1e-12<full,apply:v=>add(add(scale(v,cos),scale(cross(axis,v),sin)),scale(axis,dot(axis,v)*(1-cos)))};
}
function rotateOrientation(view,rotation){
  if(!rotation)return view;
  const {radial,horizontal}=globeOrientation(view);
  return orientationView(view,normalized(rotation.apply(radial)),normalized(rotation.apply(horizontal)));
}
function orientationQuaternion(view){
  const {radial:a,horizontal:b,vertical:c}=globeOrientation(view);
  // Rotation matrix columns are the transported, right-handed basis.
  const trace=a[0]+b[1]+c[2];let q;
  if(trace>0){
    const s=2*Math.sqrt(trace+1);q=[(b[2]-c[1])/s,(c[0]-a[2])/s,(a[1]-b[0])/s,s/4];
  }else if(a[0]>=b[1]&&a[0]>=c[2]){
    const s=2*Math.sqrt(1+a[0]-b[1]-c[2]);q=[s/4,(b[0]+a[1])/s,(c[0]+a[2])/s,(b[2]-c[1])/s];
  }else if(b[1]>=c[2]){
    const s=2*Math.sqrt(1+b[1]-a[0]-c[2]);q=[(b[0]+a[1])/s,s/4,(c[1]+b[2])/s,(c[0]-a[2])/s];
  }else{
    const s=2*Math.sqrt(1+c[2]-a[0]-b[1]);q=[(c[0]+a[2])/s,(c[1]+b[2])/s,s/4,(a[1]-b[0])/s];
  }
  return normalized(q);
}
function quaternionVector(q,v){
  const axis=q.slice(0,3),twice=scale(cross(axis,v),2);
  return add(v,add(scale(twice,q[3]),cross(axis,twice)));
}
// Presentation catch-up must interpolate the same spherical orientation,
// not Euler longitude/bearing independently when crossing a pole.
export function interpolateGlobeOrientation(from,to,t){
  if(t<=0)return from;if(t>=1)return to;
  if(from.center[0]===to.center[0]&&from.center[1]===to.center[1]&&from.bearing===to.bearing)return from;
  if(from.center[1]===0&&to.center[1]===0&&from.bearing===to.bearing){
    const delta=wrap(to.center[0]-from.center[0]);
    return {...from,center:[wrap(from.center[0]+delta*t),0]};
  }
  const a=orientationQuaternion(from),raw=orientationQuaternion(to);
  let cosine=a.reduce((sum,value,j)=>sum+value*raw[j],0);
  const b=cosine<0?scale(raw,-1):raw;cosine=clamp(Math.abs(cosine),0,1);
  const theta=Math.acos(cosine),sin=Math.sin(theta);
  const q=normalized(a.map((value,j)=>sin<1e-8?value*(1-t)+b[j]*t:
    (value*Math.sin((1-t)*theta)+b[j]*Math.sin(t*theta))/sin));
  return orientationView(from,quaternionVector(q,[1,0,0]),quaternionVector(q,[0,1,0]));
}

export function createGlobeCamera(view, viewport) {
  const { center, zoom, bearing = 0, pitch = 0, roll = 0 } = view;
  if (!Array.isArray(center) || center.length !== 2 || ![...center, zoom, bearing, pitch, roll, viewport.width,
    viewport.height].every(Number.isFinite) || viewport.width <= 0 || viewport.height <= 0) {
    throw new TypeError('The globe camera requires a finite view and CSS viewport.');
  }
  const snapshot = Object.freeze({ projection: 'globe', center: Object.freeze([wrap(center[0]), clamp(center[1], -90, 90)]),
    zoom: clamp(zoom, -2, 22), bearing: wrap(bearing), pitch: clamp(pitch, 0, 60), roll: wrap(roll) });
  const frame = createFrame(snapshot, viewport);
  const inside = ([x, y]) => x >= 0 && y >= 0 && x <= viewport.width && y <= viewport.height;

  const directionAt=point=>rayDirection(frame,point);

  function worldRay(point) {
    if(!inside(point))return null;
    // Near hit to tangent plane is the portion drawn by the shader.
    // The perpendicular distance avoids cancellation in b*b-c.
    return sphereRay(frame,directionAt(point));
  }

  let bounds = null;
  function geographicBounds() {
    if (bounds)return bounds;
    // Enclose the viewport cone in a circle about the eye-to-globe-center
    // ray. Its rim meets the near surface or the horizon, whichever is closer.
    const distance = length(frame.eye), radial = scale(frame.eye, 1/distance), axis=scale(radial,-1);
    const corners = [[0, 0], [viewport.width, 0], [0, viewport.height], [viewport.width, viewport.height]];
    const cone = Math.acos(clamp(Math.min(...corners.map(point => dot(axis, directionAt(point)))), -1, 1));
    const radius = Math.min(Math.acos(1/distance),cone>=Math.asin(1/distance)
      ?Math.PI/2:Math.asin(clamp(distance*Math.sin(cone),0,1))-cone)+1e-9;
    const [lon, lat] = mapCoordinate(radial), extent = radius/radians;
    const south = Math.max(-90, lat-extent), north = Math.min(90, lat+extent);
    const longExtent = Math.asin(clamp(Math.sin(radius)/Math.cos(lat*radians),0,1))/radians;
    bounds = Object.freeze(south<=-90||north>=90?[-180, south, 180, north]:[lon-longExtent, south, lon+longExtent, north]);
    return bounds;
  }

  function projectVisibleVector(vector, {allowOutsideViewport = false} = {}) {
    if (dot(vector, frame.eye)<1)return null;
    const point = projectVector(vector, frame);
    return point&&(allowOutsideViewport||inside(point))?point:null;
  }
  function projectVisibleCoordinate(coordinate, options) {
    return projectVisibleVector(globeVector(coordinate), options);
  }

  function projectStroke(start, end) {
    const a = dot(start, subtract(start, frame.eye)), b = dot(end, subtract(end, frame.eye));
    if (a>=0&&b>=0)return null;
    const left = projectVector(a>=0?add(start, scale(subtract(end, start), a/(a-b))):start,frame);
    const right = projectVector(b>=0?add(end, scale(subtract(start, end), b/(b-a))):end,frame);
    return left&&right?[left, right]:null;
  }

  function drag(from,to){
    if(![...from,...to].every(Number.isFinite))return self;
    const pixels=Math.hypot(to[0]-from[0],to[1]-from[1]);
    if(!pixels)return self;
    const start=arcballPoint(frame,from),end=arcballPoint(frame,to);
    const rate=Math.min(GLOBE_ARCBALL_POLICY.maxDegreesPerPixel,
      GLOBE_ARCBALL_POLICY.relativeGain/referenceZoomPixelsPerDegree(snapshot.zoom));
    // Rotate the camera's entire local basis around the globe origin. The
    // destination ray under the old camera becomes the grabbed surface
    // point under the new camera, independent of geographic coordinates.
    const rotation=shortestRotation(end.vector,start.vector,pixels*rate*radians);
    if(!rotation)return self;
    const next=createGlobeCamera(rotateOrientation(snapshot,rotation),viewport);
    if(start.exact&&end.exact&&!rotation.limited&&inside(to)){
      const projected=next.projectVisibleVector(start.vector);
      if(!projected||Math.hypot(projected[0]-to[0],projected[1]-to[1])>GLOBE_ARCBALL_POLICY.anchorTolerancePx)return self;
    }
    return next;
  }

  function zoomAt(point,delta){
    if(!Number.isFinite(delta)||!point.every(Number.isFinite))return self;
    const zoom=clamp(snapshot.zoom+delta,-2,22);
    if(zoom===snapshot.zoom)return self;
    const next={...snapshot,zoom},plain=createGlobeCamera(next,viewport),ray=worldRay(point);
    // Zooming over background retains the camera center. If zoom-out
    // moves the cursor beyond the limb, exact alignment is impossible:
    // use the softened virtual point and bounded rotation instead.
    if(!ray)return plain;
    const anchor=normalized(add(ray.origin,scale(ray.direction,ray.start)));
    const targetRay=plain.worldRay(point),target=targetRay?
      normalized(add(targetRay.origin,scale(targetRay.direction,targetRay.start))):arcballPoint(plain.frame,point).vector;
    const rotation=shortestRotation(target,anchor,Math.min(Math.PI/2,
      Math.abs(zoom-snapshot.zoom)*GLOBE_ARCBALL_POLICY.maxZoomDegreesPerLevel*radians));
    if(!rotation)return plain;
    const corrected=createGlobeCamera(rotateOrientation(next,rotation),viewport);
    if(targetRay&&!rotation.limited){
      const projected=corrected.projectVisibleVector(anchor,{allowOutsideViewport:true});
      if(!projected||Math.hypot(projected[0]-point[0],projected[1]-point[1])>GLOBE_ARCBALL_POLICY.anchorTolerancePx)return plain;
    }
    return corrected;
  }

  const self=Object.freeze({ view: snapshot, frame: Object.freeze(frame),
    projectCoordinate: coordinate => projectVector(globeVector(coordinate), frame), projectVisibleCoordinate, projectVisibleVector,
    screenToGeo: point => { const ray = worldRay(point); return ray?mapCoordinate(add(ray.origin, scale(ray.direction, ray.start))):null; },
    worldRay, geographicBounds, projectStroke, drag, zoomAt });
  return self;
}
