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
const GLOBE_ARCBALL_POLICY=Object.freeze({limbStart:.9,maxDegreesPerPixel:1,relativeGain:2.5,
  maxZoomDegreesPerLevel:35});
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
// Rotate the camera basis from the new pointer ray back to the grabbed
// point. Transporting the horizontal axis keeps the pose continuous at poles.
function arcRotation(from,to,limit=Math.PI){
  const normal=cross(from,to),sine=length(normal);
  if(sine<1e-14)return vector=>vector;
  const axis=scale(normal,1/sine),angle=Math.min(limit,Math.atan2(sine,dot(from,to)));
  const c=Math.cos(angle),s=Math.sin(angle);
  return vector=>add(scale(vector,c),add(scale(cross(axis,vector),s),scale(axis,dot(axis,vector)*(1-c))));
}
function bearingAt(center,horizontal){
  const {east,north}=globeTangentBasis(center);
  return wrap(Math.atan2(-dot(horizontal,north),dot(horizontal,east))/radians);
}
function freeCenter(view,anchor,target,limit){
  const {radial,horizontal}=globeOrientation(view);
  const rotate=arcRotation(target,anchor,limit*radians);
  const axis=rotate(radial),center=mapCoordinate(axis);
  if(Math.hypot(axis[0],axis[1])<1e-12)center[0]=view.center[0];
  return {...view,center,bearing:bearingAt(center,rotate(horizontal))};
}

// Constrained arcball: the camera is rotated about the geographic polar
// axis and the local east axis, never about its viewing direction. With
// bearing/pitch/roll fixed, a destination surface vector expressed in the
// old radial/east/north basis must have the same components in the new one.
// Solve the resulting two trigonometric equations analytically, including
// the second latitude branch. No longitude Jacobian or Newton iteration.
function constrainedCenter(view,anchor,target,maxCenterDegrees,maxAxisDegrees){
  const {radial,east,north}=globeTangentBasis(view.center);
  const r=dot(target,radial),e=dot(target,east),n=dot(target,north);
  const [longitude,latitude]=view.center;
  const horizontal=Math.hypot(anchor[0],anchor[1]);
  const phase=Math.atan2(n,r);
  // sqrt(horizontal^2-e^2) is more stable than subtracting two values
  // near one when the grabbed point is close to a geographic pole.
  const meridian=Math.sqrt(Math.max(0,(horizontal-Math.abs(e))*(horizontal+Math.abs(e))));
  const azimuth=horizontal>1e-14?Math.atan2(anchor[1],anchor[0])/radians:null;
  let best=view,bestError=length(subtract(anchor,target)),bestTravel=0;
  function consider(lon,lat){
    let dl=wrap(lon-longitude),dp=clamp(lat,-90,90)-latitude;
    // Bound meridian rotation independently: a small center displacement
    // at the pole must not permit an arbitrarily large longitude spin.
    const axisTravel=Math.hypot(dl,dp);
    const f=axisTravel>maxAxisDegrees?maxAxisDegrees/axisTravel:1;
    dl*=f;dp*=f;
    const closestLatitude=Math.max(0,Math.min(Math.abs(latitude),Math.abs(latitude+dp))-
      (latitude*(latitude+dp)<=0?90:0));
    const centerTravel=Math.hypot(dp,dl*Math.cos(closestLatitude*radians));
    const g=centerTravel>maxCenterDegrees?maxCenterDegrees/centerTravel:1;
    dl*=g;dp*=g;
    const center=[wrap(longitude+dl),clamp(latitude+dp,-90,90)];
    const basis=globeTangentBasis(center);
    const mapped=add(add(scale(basis.radial,r),scale(basis.east,e)),scale(basis.north,n));
    const error=length(subtract(mapped,anchor)),travel=Math.hypot(dl,dp);
    if(error<bestError-1e-15||Math.abs(error-bestError)<=1e-15&&travel<bestTravel){
      best={...view,center};bestError=error;bestTravel=travel;
    }
  }
  function atLatitude(lat){
    lat=clamp(lat,-90,90);
    const p=lat*radians,x=r*Math.cos(p)-n*Math.sin(p);
    // At the exact pole the anchor's longitude has no meaning.
    const lon=azimuth===null||Math.hypot(x,e)<1e-14?longitude:azimuth-Math.atan2(e,x)/radians;
    consider(lon,lat);
    // When a pole crossing is not feasible under the fixed-axis contract,
    // prefer a bounded approximation, including the old meridian.
    consider(longitude,lat);
  }
  atLatitude(wrap((Math.atan2(anchor[2],meridian)-phase)/radians));
  atLatitude(wrap((Math.atan2(anchor[2],-meridian)-phase)/radians));
  atLatitude(latitude);
  return best;
}

// Keep locked pans on the same heading while allowing free pole crossings.
export function interpolateGlobeOrientation(from,to,t){
  if(t<=0)return from;if(t>=1)return to;
  // A pole crossing reverses the coordinate meridian and bearing together.
  // Interpolate the visible axes to avoid a half-turn in a recovery frame.
  if(from.bearing!==to.bearing){
    const a=globeOrientation(from),b=globeOrientation(to);
    const angle=Math.atan2(length(cross(a.radial,b.radial)),dot(a.radial,b.radial));
    if(angle>1e-12&&angle<Math.PI-1e-12){
      const rotate=arcRotation(a.radial,b.radial,angle*t),center=mapCoordinate(rotate(a.radial));
      const heading=bearingAt(center,rotate(a.horizontal));
      const transported=bearingAt(to.center,arcRotation(a.radial,b.radial)(a.horizontal));
      return {...from,center,bearing:wrap(heading+wrap(to.bearing-transported)*t)};
    }
  }
  return {...from,center:[wrap(from.center[0]+wrap(to.center[0]-from.center[0])*t),
    from.center[1]+(to.center[1]-from.center[1])*t],
    bearing:from.bearing===to.bearing?from.bearing:wrap(from.bearing+wrap(to.bearing-from.bearing)*t)};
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

  function drag(from,to,northUp=true){
    if(![...from,...to].every(Number.isFinite))return self;
    const pixels=Math.hypot(to[0]-from[0],to[1]-from[1]);
    if(!pixels)return self;
    const start=arcballPoint(frame,from),end=arcballPoint(frame,to);
    const rate=Math.min(GLOBE_ARCBALL_POLICY.maxDegreesPerPixel,
      GLOBE_ARCBALL_POLICY.relativeGain/referenceZoomPixelsPerDegree(snapshot.zoom));
    const pose=northUp?constrainedCenter(snapshot,start.vector,end.vector,pixels*rate,
      Math.min(180,pixels*GLOBE_ARCBALL_POLICY.maxDegreesPerPixel)):
      freeCenter(snapshot,start.vector,end.vector,pixels*rate);
    return pose===snapshot?self:createGlobeCamera(pose,viewport);
  }

  function zoomAt(point,delta,northUp=true){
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
    const limit=Math.min(90,Math.abs(zoom-snapshot.zoom)*GLOBE_ARCBALL_POLICY.maxZoomDegreesPerLevel);
    const pose=northUp?constrainedCenter(next,anchor,target,limit,limit):freeCenter(next,anchor,target,limit);
    return pose===next?plain:createGlobeCamera(pose,viewport);
  }

  const self=Object.freeze({ view: snapshot, frame: Object.freeze(frame),
    projectCoordinate: coordinate => projectVector(globeVector(coordinate), frame), projectVisibleCoordinate, projectVisibleVector,
    screenToGeo: point => { const ray = worldRay(point); return ray?mapCoordinate(add(ray.origin, scale(ray.direction, ray.start))):null; },
    worldRay, geographicBounds, drag, zoomAt,
    northAt:progress=>createGlobeCamera({...snapshot,
      bearing:progress===1?0:snapshot.bearing*(1-progress),
      roll:progress===1?0:snapshot.roll*(1-progress)},viewport) });
  return self;
}
