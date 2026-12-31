import { runInNewContext } from 'node:vm';

export function countryAreaCalculator(d3Source){
 const vm={};runInNewContext(String(d3Source),vm);
 return geometry=>geometry.coordinates.reduce((sum,polygon)=>sum+polygon.reduce((v,ring,i)=>{
  const area=vm.d3.geo.area({type:'Polygon',coordinates:[ring]}),small=Math.min(area,4*Math.PI-area);
  return v+(i?-small:small);
 },0),0);
}

// Use the same vendored spherical area function as the pinned build inputs.
export function createCountryLabelAnchorComputer(d3Source) {
  const context = {};
  runInNewContext(String(d3Source), context);
  const polygonArea = context.d3.geo.area;
  const cache=new WeakMap();
  return ({geometry})=>{
    if(!cache.has(geometry))cache.set(geometry,labelGroup(geometry,polygonArea));
    return cache.get(geometry);
  };
}

const normalizeLongitude = value => {
  let lon = Number(value || 0);
  while (lon > 180) lon -= 360;
  while (lon < -180) lon += 360;
  return lon;
};

function polygonComponents(geometry) {
  if (geometry?.type === 'Polygon') return [geometry.coordinates || []];
  if (geometry?.type === 'MultiPolygon') return geometry.coordinates || [];
  return [];
}

function cleanRing(rawRing) {
  const ring = (rawRing || []).filter(point => Array.isArray(point) && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1])))
    .map(point => [Number(point[0]), Number(point[1])]);
  if (ring.length > 1) {
    const first = ring[0], last = ring[ring.length - 1];
    if (Math.abs(first[0] - last[0]) <= 1e-12 && Math.abs(first[1] - last[1]) <= 1e-12) ring.pop();
  }
  return ring;
}

function unwrapRing(rawRing, reference = null) {
  const ring = cleanRing(rawRing);
  if (!ring.length) return [];
  let firstLon = normalizeLongitude(ring[0][0]);
  if (Number.isFinite(reference)) {
    while (firstLon - reference > 180) firstLon -= 360;
    while (firstLon - reference < -180) firstLon += 360;
  }
  const output = [[firstLon, ring[0][1]]];
  let previous = firstLon;
  for (let index = 1; index < ring.length; index += 1) {
    let lon = normalizeLongitude(ring[index][0]);
    while (lon - previous > 180) lon -= 360;
    while (lon - previous < -180) lon += 360;
    output.push([lon, ring[index][1]]);
    previous = lon;
  }
  return output;
}

function getSegDistSq(px, py, a, b) {
  let x = a[0], y = a[1];
  let dx = b[0] - x, dy = b[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) { x = b[0]; y = b[1]; }
    else if (t > 0) { x += dx * t; y += dy * t; }
  }
  dx = px - x;
  dy = py - y;
  return dx * dx + dy * dy;
}

function pointToPolygonDist(x, y, polygon) {
  let inside = false;
  let minDistSq = Infinity;
  for (const ring of polygon) {
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
      const a = ring[index], b = ring[previous];
      if (((a[1] > y) !== (b[1] > y)) && (x < (b[0] - a[0]) * (y - a[1]) / ((b[1] - a[1]) || 1e-30) + a[0])) inside = !inside;
      minDistSq = Math.min(minDistSq, getSegDistSq(x, y, a, b));
    }
  }
  const distance = Math.sqrt(minDistSq);
  return inside ? distance : -distance;
}

class Cell {
  constructor(x, y, h, polygon) {
    this.x = x;
    this.y = y;
    this.h = h;
    this.d = pointToPolygonDist(x, y, polygon);
    this.max = this.d + this.h * Math.SQRT2;
  }
}

class MaxHeap {
  constructor() { this.items = []; }
  push(value) {
    const items = this.items;
    items.push(value);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (items[parent].max >= value.max) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = value;
  }
  pop() {
    const items = this.items;
    const top = items[0];
    const end = items.pop();
    if (items.length && end) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        if (left >= items.length) break;
        const child = right < items.length && items[right].max > items[left].max ? right : left;
        if (items[child].max <= end.max) break;
        items[index] = items[child];
        index = child;
      }
      items[index] = end;
    }
    return top;
  }
  get length() { return this.items.length; }
}

function centroidCell(polygon) {
  const ring = polygon[0];
  let area = 0, x = 0, y = 0;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const a = ring[index], b = ring[previous];
    const cross = a[0] * b[1] - b[0] * a[1];
    x += (a[0] + b[0]) * cross;
    y += (a[1] + b[1]) * cross;
    area += cross * 3;
  }
  if (Math.abs(area) < 1e-18) return new Cell(ring[0][0], ring[0][1], 0, polygon);
  return new Cell(x / area, y / area, 0, polygon);
}

function polylabel(polygon) {
  const outer = polygon[0];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const point of outer) {
    minX = Math.min(minX, point[0]); minY = Math.min(minY, point[1]);
    maxX = Math.max(maxX, point[0]); maxY = Math.max(maxY, point[1]);
  }
  const width = maxX - minX, height = maxY - minY;
  const cellSize = Math.min(width, height);
  if (!(cellSize > 0)) return outer[0];
  const heap = new MaxHeap();
  const h = cellSize / 2;
  for (let x = minX; x < maxX; x += cellSize) {
    for (let y = minY; y < maxY; y += cellSize) heap.push(new Cell(x + h, y + h, h, polygon));
  }
  let best = centroidCell(polygon);
  const bbox = new Cell(minX + width / 2, minY + height / 2, 0, polygon);
  if (bbox.d > best.d) best = bbox;
  const precision = Math.max(0.0015, cellSize / 512);
  while (heap.length) {
    const cell = heap.pop();
    if (cell.d > best.d) best = cell;
    if (cell.max - best.d <= precision) continue;
    const nextH = cell.h / 2;
    heap.push(new Cell(cell.x - nextH, cell.y - nextH, nextH, polygon));
    heap.push(new Cell(cell.x + nextH, cell.y - nextH, nextH, polygon));
    heap.push(new Cell(cell.x - nextH, cell.y + nextH, nextH, polygon));
    heap.push(new Cell(cell.x + nextH, cell.y + nextH, nextH, polygon));
  }
  return [best.x, best.y];
}

// All geometry work is offline. Group by the distance between coastlines,
// never by the position of the label, the camera or the polygon's bounds.
const radius=6371, rad=Math.PI/180;
const reach=2*radius*Math.sin(200/(2*radius));
function globePoint(lon,lat){
  const r=radius*Math.cos(lat*rad);
  return [r*Math.cos(lon*rad),r*Math.sin(lon*rad),radius*Math.sin(lat*rad)];
}
function coastPoints(outer){
  const points=[];
  for(let i=0,j=outer.length-1;i<outer.length;j=i++){
    const [x,y]=outer[i],[a,b]=outer[j],dx=normalizeLongitude(x-a);
    const steps=Math.max(1,Math.ceil(Math.hypot(dx,y-b)*radius*rad/10));
    for(let k=0;k<steps;k++)points.push(globePoint(a+dx*k/steps,b+(y-b)*k/steps));
  }
  return points;
}
const offsets=[];
for(let i=-1;i<=1;i++)for(let j=-1;j<=1;j++)for(let k=-1;k<=1;k++)offsets.push(i*65536+j*256+k);
const cellKey=([x,y,z])=>Math.floor(x/reach)*65536+Math.floor(y/reach)*256+Math.floor(z/reach);
function mainGroup(parts){
  if(parts.length<2)return parts;
  const grid=new Map(),members=new Set();
  function add(part){
    members.add(part);
    if(part.area<100&&part!==parts[0])return;
    for(const p of part.points){
      const key=cellKey(p);
      let bucket=grid.get(key);
      if(!bucket)grid.set(key,bucket=[]);
      bucket.push(p);
    }
  }
  function close(p){
    const key=cellKey(p);
    for(const offset of offsets){
      const bucket=grid.get(key+offset);
      if(bucket)for(const q of bucket)if((p[0]-q[0])**2+(p[1]-q[1])**2+(p[2]-q[2])**2<=reach**2)return true;
    }
    return false;
  }
  for(const part of parts)part.points=coastPoints(part.rings[0]);
  add(parts[0]);
  let before;
  do{
    before=members.size;
    for(const part of parts)if(!members.has(part)&&part.points.some(close))add(part);
  }while(before!==members.size);
  return [...members];
}
function component(rings,reference,polygonArea){
  const outer=unwrapRing(rings[0],reference);
  if(outer.length<3)return null;
  const pivot=outer.reduce((s,p)=>s+p[0],0)/outer.length;
  const local=[outer,...rings.slice(1).map(r=>unwrapRing(r,pivot)).filter(r=>r.length>=3)];
  let left=Infinity,right=-Infinity,area=0,mx=0,my=0;
  for(const ring of local){
    const raw=polygonArea({type:'Polygon',coordinates:[[...ring,ring[0]]]});
    const weight=Math.min(raw,4*Math.PI-raw)*radius**2*(ring===outer?1:-1);
    let sum=0,sx=0,sy=0;
    for(let i=0,j=ring.length-1;i<ring.length;j=i++){
      const [x,y]=ring[i],[a,b]=ring[j],cross=(x-pivot)*b-(a-pivot)*y;
      if(ring===outer){left=Math.min(left,x);right=Math.max(right,x);}
      sum+=cross;sx+=(x+a-2*pivot)*cross;sy+=(y+b)*cross;
    }
    area+=weight;
    mx+=weight*(sum?pivot+sx/(3*sum):pivot);
    my+=weight*(sum?sy/(3*sum):ring[0][1]);
  }
  return area>0?{area,mx,my,left,right,rings:local}:null;
}
// Compact kilometre-space scanlines of just the connected label group.
// Scan before partitioning so holes and nearby islands survive tile cuts.
function territoryProfile(group,area){
  const lon=group.reduce((s,p)=>s+p.mx,0)/area,lat=group.reduce((s,p)=>s+p.my,0)/area;
  const km=radius*rad,scale=km*Math.max(.08,Math.cos(lat*rad));
  let top=-Infinity,btm=Infinity,left=Infinity,right=-Infinity;
  for(const part of group){
    left=Math.min(left,part.left);right=Math.max(right,part.right);
    for(const [,y] of part.rings[0]){top=Math.max(top,y);btm=Math.min(btm,y);}
  }
  const w=(right-left)*scale,h=(top-btm)*km,dy=(top-btm)/180;
  if(!(w>0&&h>0))throw Error('Invalid label footprint');
  const scan=Array.from({length:180},()=>[]);
  let minX=Infinity;
  for(const {rings} of group){
    const rows=new Map();
    for(const ring of rings)for(let i=0,j=ring.length-1;i<ring.length;j=i++){
      let [x0,y0]=ring[j],[x1,y1]=ring[i];
      if(y0===y1)continue;
      if(y0>y1){[x0,x1]=[x1,x0];[y0,y1]=[y1,y0];}
      for(let r=Math.max(0,Math.ceil((y0-btm)/dy-.5));r<scan.length;r++){
        const y=btm+(r+.5)*dy;
        if(y>=y1)break;
        if(!rows.has(r))rows.set(r,[]);
        rows.get(r).push((x0-lon+(x1-x0)*(y-y0)/(y1-y0))*scale);
      }
    }
    for(const [r,xs] of rows){
      xs.sort((a,b)=>a-b);
      for(let i=1;i<xs.length;i+=2){
        minX=Math.min(minX,xs[i-1]);scan[r].push([xs[i-1],xs[i]]);
      }
    }
  }
  // Store spans as pairs of little-endian grid indices, not polygon coordinates.
  const step=Math.max(h/180,w/340),width=Math.ceil(w/step)+7,height=Math.ceil(h/step)+7;
  const L=(Number.isFinite(minX)?minX:(left-lon)*scale)-3*step,B=(btm-lat)*km-3*step;
  const bytes=[];
  for(let r=3;r<height-3;r++){
    const row=scan[Math.floor((r-2.5)*step/(h/180))]??[];
    for(const [a,b] of row){
      const x=Math.ceil((a-L)/step-.5),end=Math.ceil((b-L)/step-.5);
      if(end<=x)continue;
      bytes.push(x&255,x>>8,end&255,end>>8);
    }
    bytes.push(0,0);
  }
  return {lon,lat,w,h,step,L,B,width,height,frac:1-group[0].area/area,spans:Buffer.from(bytes).toString('base64')};
}

function labelGroup(geometry,polygonArea){
  const polygons=polygonComponents(geometry);
  const parts=polygons.map(rings=>component(rings,null,polygonArea)).filter(Boolean).sort((a,b)=>b.area-a.area);
  if(!parts.length)return null;
  const primary=parts[0],reference=(primary.left+primary.right)/2;
  for(const part of parts){
    const shift=360*Math.round((reference-(part.left+part.right)/2)/360);
    if(!shift)continue;
    part.mx+=shift*part.area;part.left+=shift;part.right+=shift;
    for(const ring of part.rings)for(const p of ring)p[0]+=shift;
  }
  const group=mainGroup(parts);
  const groupAreaKm2=group.reduce((sum,p)=>sum+p.area,0);
  const fitProfile=territoryProfile(group,groupAreaKm2);
  function edge(field,sign){
    const rows=group.slice().sort((a,b)=>sign*(a[field]-b[field]));
    let sum=0;
    for(const row of rows)if((sum+=row.area)>=groupAreaKm2*.001)return row[field];
  }
  // Project each included shore onto the east axis at the label. The
  // sin of the longitude difference is continuous across the date line.
  function measure(coordinate){
    const origin=coordinate[0];
    for(const part of group){
      let west=Infinity,east=-Infinity;
      for(const [lon,lat] of part.rings[0]){
        const offset=radius*Math.cos(lat*rad)*Math.sin((lon-origin)*rad);
        west=Math.min(west,offset);
        east=Math.max(east,offset);
      }
      part.west=west;part.east=east;
    }
    const groupWidthKm=edge('east',-1)-edge('west',1);
    if(!(groupWidthKm>0))throw Error('Invalid country label width');
    return {coordinate,groupAreaKm2,groupWidthKm,fitProfile};
  }
  const inland=()=>measure(interiorAnchor(primary.rings));
  if(group.length===1||primary.right-primary.left>180)return inland();
  const spanMiddle=(edge('left',1)+edge('right',-1))/2;
  const x=(group.reduce((s,o)=>s+o.mx,0)/groupAreaKm2+spanMiddle)/2;
  const y=group.reduce((s,o)=>s+o.my,0)/groupAreaKm2;
  const coordinate=[normalizeLongitude(x),y];
  if(!Number.isFinite(x+y)||Math.abs(y)>90)return inland();
  let water=false;
  if(!group.some(p=>pointToPolygonDist(x,y,p.rings)>=0)){
    if(group.some(p=>pointToPolygonDist(x,y,[p.rings[0]])>=0))return inland();
    // A sea anchor must be between the coasts of at least two islands.
    // An angular gap >= pi puts it outside the local coastal hull.
    const [a,b,c]=globePoint(x,y),angles=[];
    let shores=0;
    for(const part of group){
      const start=angles.length;
      for(let i=0;i<part.points.length;i++){
        const [u,v,w]=part.points[i];
        if((a-u)**2+(b-v)**2+(c-w)**2>reach**2)continue;
        const east=-u*Math.sin(x*rad)+v*Math.cos(x*rad);
        const north=w*Math.cos(y*rad)-(u*Math.cos(x*rad)+v*Math.sin(x*rad))*Math.sin(y*rad);
        angles.push(Math.atan2(north,east));
      }
      if(angles.length>start)shores++;
    }
    angles.sort((a,b)=>a-b);
    water=shores>=2&&angles.every((angle,i)=>angle-(i?angles[i-1]:angles.at(-1)-2*Math.PI)<Math.PI);
    if(!water)return inland();
  }
  return water?{...measure(coordinate),water,interior:inland()}:measure(coordinate);
}

function interiorAnchor(rings) {
  const outer=rings[0];
  const reference=outer.reduce((s,p)=>s+p[0],0)/outer.length;
  const meanLat = outer.reduce((sum, point) => sum + point[1], 0) / outer.length;
  const xScale = Math.max(0.08, Math.cos(meanLat * Math.PI / 180));
  const projected = rings.map(ring => ring.map(point => [(point[0] - reference) * xScale, point[1]]));
  const best = polylabel(projected);
  if (!best) return null;
  return [normalizeLongitude(best[0] / xScale + reference), Math.max(-90, Math.min(90, best[1]))];
}

// One slot can be used in several dated views. Keep a sea anchor only
// if none of the other territories visible alongside it occupies that point.
export function resolveCountryLabelPositions(features,worldSlots,compute,{mayContain=null,containsCandidate=null}={}){
  const labels=features.map(compute);
  const boxes=new WeakMap();
  function contains(geometry,[x,y]){
    let rows=boxes.get(geometry);
    if(!rows){
      rows=polygonComponents(geometry).map(rings=>{
        let l=Infinity,r=-Infinity,b=Infinity,t=-Infinity;
        for(const [u,v] of rings[0]){l=Math.min(l,u);r=Math.max(r,u);b=Math.min(b,v);t=Math.max(t,v);}
        return {l,r,b,t,rings};
      });
      boxes.set(geometry,rows);
    }
    return rows.some(({l,r,b,t,rings})=>y>=b&&y<=t&&(r-l>180||x>=l&&x<=r)&&
      pointToPolygonDist(x,y,rings.map(ring=>unwrapRing(ring,x)))>=0);
  }
  const checked=new Map();
  for(const slots of worldSlots)for(const slot of slots){
    const label=labels[slot];
    if(!label?.water)continue;
    let seen=checked.get(slot);
    if(!seen)checked.set(slot,seen=new Set());
    for(const other of slots){
      if(other===slot||seen.has(other))continue;
      seen.add(other);
      if(mayContain&&!mayContain(features[other],label.coordinate))continue;
      const test=()=>contains(features[other].geometry,label.coordinate);
      if(containsCandidate?containsCandidate(features[other],label.coordinate,test):test()){
        labels[slot]=label.interior;
        break;
      }
    }
  }
  return labels;
}
