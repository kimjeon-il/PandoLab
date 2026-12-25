import { createGlobeDataTexture, createGlobeMesh, gpuResourceFootprint, createGlobeGpuResidency, disposeGlobeGpuResources, createGlobeTextureCopier } from './globe-gpu-resources.js';
import { touchLruEntry, trimLruCount } from '../runtime/lru-cache.js';
import { referenceZoomPixelsPerDegree } from '../map/map-display-zoom.js';
import { globeVector } from './globe-camera.js';
import { comparePlaceLabels, territorialLabelMetrics, fitTerritorialLabel, COUNTRY_LABEL_MIN_ZOOM, COUNTRY_ENTRY_DIAMETER, PLACE_SCALE_ZOOM, placeLabelPixelSize } from './label-layout.js';
import { renderCacheBudget } from './render-cache-budget.js';
import { createGlobePacketIndex } from './globe-picking.js';
import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { fitGlobeLabelInk } from './globe-label-fit.js';
import { createGlobeDistanceWorkspace } from './globe-label-sdf.js';
import { createGlobeLabelRaster, globeLabelFont, globeLabelLineMetrics, globeLabelRasterRow, GLOBE_LABEL_FONT_PATH, GLOBE_LABEL_FONT_SIZE, GLOBE_LABEL_OUTLINE_RANGE, GLOBE_LABEL_PADDING } from './globe-label-raster.js';
import { createGlobeLabelSdfTasks } from './globe-label-sdf-tasks.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';

const fontSize = GLOBE_LABEL_FONT_SIZE, outlineRange = GLOBE_LABEL_OUTLINE_RANGE, padding = GLOBE_LABEL_PADDING, atlasSize = 2048;

// One Worker failure switches to local calculation; two consecutive local
// failures stop automatic attempts until an explicit retry or project reset.
export function createGlobeLabelSdfRecovery() {
  let fallback = false, localFailures = 0, error = null;
  return Object.freeze({
    get fallback() {return fallback;},
    get localFailures() {return localFailures;},
    get error() {return error;},
    fail(cause) {
      if (error)return 'terminal';
      if (!fallback) {fallback = true; return 'fallback';}
      if (++localFailures<2)return 'retry';
      error = cause instanceof Error?cause:new Error('Label SDF calculation failed', {cause});
      return 'terminal';
    },
    succeed() {localFailures = 0;},
    reset() {fallback = false; localFailures = 0; error = null;},
  });
}

// Each interval is a band of ink. The contrast disk behind both bands
// includes the centre, even for the hollow secondary-capital ring.
const markerHalo=1, markerGap=3, markerReferencePixels=placeLabelPixelSize(PLACE_SCALE_ZOOM);
function markerRadii(marker, scale) {
  if(marker==='capital'){
    const r=7*scale;
    return [r,.7*r,.4*r,-r];
  }
  if(marker==='temporary'){
    const r=6*scale;
    return [r,r-1.25*scale,.24*r,-r];
  }
  if(marker==='secondary'){
    const r=5.5*scale;
    return [r,.75*r,.5*r,.25*r];
  }
  const r=3*scale;
  return [r,-r,0,0];
}

function markerDistance(row,x,y){
  return row.radii ? row.radii[0]+row.markerHalo-Math.hypot(x-row.markerX,y-row.markerY) : -Infinity;
}

function markerTouchesText(icon,other,gap){
  if(!icon.radii)return false;
  const x=Math.max(other.textStart,Math.min(icon.markerX,other.right));
  const y=Math.max(other.top,Math.min(icon.markerY,other.bottom));
  return markerDistance(icon,x,y)>-gap;
}

// Query the same bilinear distance field used by the shader. The broad
// phase is the existing screen grid. No viewport-sized masks are allocated.
function inkDistance(row,x,y,run=row.inkRun){
  if(!run)return Infinity; // preflight for runs still waiting for an atlas slot
  const rasterScale=run.rasterScale??1;
  const dx=(x-row.textLeft)/row.unit,dy=(y-row.top)/row.unit;
  const u=dx*rasterScale-.5,v=dy*rasterScale-.5;
  if(u<0||v<0||u>=run.width-1||v>=run.height-1)return markerDistance(row,x,y);
  const ix=Math.floor(u),iy=Math.floor(v),s=u-ix,t=v-iy;
  const {pixels,stride}=run.page,offset=run.start+iy*stride+ix;
  const top=pixels[offset]*(1-s)+pixels[offset+1]*s;
  const bottom=pixels[offset+stride]*(1-s)+pixels[offset+stride+1]*s;
  const distance=((top*(1-t)+bottom*t)/255-.5)*(2*outlineRange);
  return Math.max((distance+row.haloTexels)*row.unit,markerDistance(row,x,y));
}

function inkOverlaps(a,b,gap,width,height,worldRay){
  if(a.place&&b.place){
    if(a.textStart<b.right+gap&&b.textStart<a.right+gap)return true;
    if(markerTouchesText(a,b,gap)||markerTouchesText(b,a,gap))return true;
    return a.radii&&b.radii&&markerDistance(a,b.markerX,b.markerY)>-gap-b.radii[0]-b.markerHalo;
  }
  // A missing glyph cannot be rejected by a rectangle during preflight.
  // Exact admission is done only for pairs with both distance fields available.
  if(a.inkRun===null||b.inkRun===null)return false;
  if(!a.inkRun&&!b.inkRun)return true;
  const left=Math.max(0,a.left-gap,b.left-gap),right=Math.min(width,a.right+gap,b.right+gap);
  const top=Math.max(0,a.top-gap,b.top-gap),bottom=Math.min(height,a.bottom+gap,b.bottom+gap);
  if(left>=right||top>=bottom)return false;
  // Limit the number of samples by both screen and atlas resolution.
  // Skip empty spans using the signed distance to the farther glyph.
  const step=Math.max(.5,Math.min(a.unit,b.unit)*.5);
  const dy=Math.min(step,bottom-top);
  for(let y=top+dy/2;y<bottom;y+=dy){
    for(let x=left+Math.min(step,right-left)/2;x<right;){
      const distance=Math.min(inkDistance(a,x,y),inkDistance(b,x,y));
      if(distance>=-gap/2&&(!worldRay||worldRay([x,y])))return true;
      x+=Number.isFinite(distance)?Math.max(step,(-distance-gap/2)*.75):step;
    }
  }
  return false;
}

// Use the widest drawn line, including letter spacing but excluding atlas padding.
function countryInkEm({width,lineMetrics}) {
  const available=width-2*padding;
  let longest=0;
  for(const [advance,left,right] of lineMetrics){
    const ink=left!==null&&right!==null&&left+right>0?left+right:advance;
    longest=Math.max(longest,advance>available?ink*available/advance:ink);
  }
  return longest/fontSize;
}

function labelSizes(row,measured,zoom) {
  if(row.place){
    const pixelSize=placeLabelPixelSize(zoom);
    return {pixelSize,haloTexels:fontSize/placeLabelPixelSize(Math.min(zoom,PLACE_SCALE_ZOOM))};
  }
  const scale=row.typeScale??territorialLabelMetrics(row);
  scale.fitted??=fitTerritorialLabel(scale,countryInkEm(measured));
  const {firstZoom,firstPixels,widthZoom,haloRatio}=measured.inkRun?.fit??scale.fitted;
  if(zoom<widthZoom)return null;
  return {pixelSize:firstPixels*2**Math.max(0,zoom-firstZoom),haloTexels:haloRatio*fontSize};
}

export function placeGlobeLabels(candidates, camera, viewport, previous, onGrid = null, measureLabel = null, stats = null, pixelBudget = Infinity, collisionHints=null, canPlace=null) {
  const placed = [], cells = new Map(), checked = new Uint32Array(candidates.length),placedByKey=collisionHints?new Map():null;
  collisionHints?.next.clear();
  let stamp = 0,usedPixels=0,usedCountryPixels=0;
  // Both groups share the budget, with space reserved for visible places.
  const countryBudget=candidates.some(row=>row.place)?Math.floor(pixelBudget/2):pixelBudget;
  // Preserve greedy priority and hysteresis. Each pair is compared at most
  // once, even when both labels cross several screen cells.
  const cellSize = 64, columns = Math.floor(viewport.width/cellSize)+1;
  function cellRange(left, top, right, bottom, visit) {
    const x0 = Math.max(0, Math.floor(left/cellSize)),y0=Math.max(0,Math.floor(top/cellSize));
    const x1 = Math.min(columns-1, Math.floor(right/cellSize));
    const y1 = Math.min(Math.floor(viewport.height/cellSize),Math.floor(bottom/cellSize));
    for (let y = y0; y<=y1; y++)for (let x = x0; x<=x1; x++)if (visit(y*columns+x))return true;
    return false;
  }
  const scale = referenceZoomPixelsPerDegree(camera.view.zoom)*180/Math.PI;
  const markerScale = placeLabelPixelSize(camera.view.zoom)/markerReferencePixels;
  const markerHaloCss = markerHalo*markerScale, markerGapCss = markerGap*markerScale;
  const symbols=Object.create(null);
  const eye = camera.frame.eye;
  for (const label of candidates) {
    if (label.visible===false||camera.view.zoom<(label.minZoom??-Infinity)||camera.view.zoom>(label.maxZoom??Infinity))continue;
    const prepared=label.fitProfile?(measureLabel?measureLabel(label):label):null;
    const normal = prepared?.inkRun?.fit?.vector??label.vector??globeVector(label.coordinate);
    const clip= !label.place||camera.view.zoom>=PLACE_SCALE_ZOOM;
    const options=clip?{allowOutsideViewport:true}:undefined;
    const point = camera.projectVisibleVector?camera.projectVisibleVector(normal,options):camera.projectVisibleCoordinate(label.coordinate,options);
    if (stats)stats.projectedCandidates++;
    if (!point)continue;
    const facing = (-1+normal[0]*eye[0]+normal[1]*eye[1]+normal[2]*eye[2])
      /Math.hypot(eye[0]-normal[0],eye[1]-normal[1],eye[2]-normal[2]);
    const retained = previous.has(label.key);
    if (facing<(retained ? .14 : .20))continue;
    const diameter = label.place?0:Math.sqrt(label.area)*scale;
    if (!label.place&&diameter<(retained?5:COUNTRY_ENTRY_DIAMETER))continue;
    // Font measurement is cheap and cached independently of SDF pixels.
    // Never rasterize a rejected, hidden or off-screen candidate.
    const measured = prepared??(measureLabel?measureLabel(label):label);
    const sizes=labelSizes(label,measured,camera.view.zoom);
    if(!sizes)continue;
    const {pixelSize,haloTexels}=sizes;
    const size = pixelSize/fontSize;
    const [x, y] = point, top=y-(measured.anchorY??measured.height/2)*size;
    const radii=label.marker?(symbols[label.marker]??=markerRadii(label.marker,markerScale)):null;
    const extent=radii?radii[0]+markerHaloCss:0;
    // The projected anchor stays fixed while the marker and text scale together.
    const textStart=radii?x+extent+markerGapCss:x-(measured.anchorX??measured.width/2)*size;
    const textLeft=radii?textStart+(haloTexels-(measured.anchorX??padding))*size:textStart;
    const left=radii?Math.min(textLeft,x-extent-1):textLeft;
    const right = textLeft+measured.width*size, bottom = top+measured.height*size;
    if(clip ? right<=0||bottom<=0||left>=viewport.width||top>=viewport.height :
      left<0||top<0||right>viewport.width||bottom>viewport.height)continue;
    const row={...label,...measured,left,right,top,bottom,textLeft,textStart,radii,markerX:x,markerY:y,markerHalo:markerHaloCss,
      unit:size,haloTexels,collisionIndex:placed.length};
    const gap=retained?0:3;
    const overlaps=other=>Boolean(other.place)===Boolean(row.place)&&other.left<right+gap&&other.right>left-gap&&other.top<bottom+gap&&other.bottom>top-gap&&
      inkOverlaps(row,other,gap,viewport.width,viewport.height,camera.worldRay);
    const hinted=placedByKey?.get(collisionHints?.previous.get(label.key));
    if(hinted&&overlaps(hinted)){
      collisionHints.next.set(label.key,hinted.key);
      if(stats)stats.collisionHintHits=(stats.collisionHintHits??0)+1;
      continue;
    }
    let blocker=null;
    stamp++;
    if (cellRange(left-gap, top-gap, right+gap, bottom+gap, key => {
      for (const row of cells.get(key)??[]) {
        if (checked[row.collisionIndex]===stamp) {if (stats)stats.duplicateCollisionSkips++; continue;}
        checked[row.collisionIndex] = stamp; if (stats)stats.collisionComparisons++;
        if(overlaps(row)){blocker=row;return true;}
      }
      return false;
    })){if(blocker)collisionHints?.next.set(label.key,blocker.key);continue;}
    const pixels=measured.width*measured.height;
    if (usedPixels+pixels>pixelBudget||(!row.place&&usedCountryPixels+pixels>countryBudget)) {if (stats)stats.pixelBudgetOmitted=(stats.pixelBudgetOmitted??0)+1;continue;}
    if (canPlace&&!canPlace(row))continue;
    usedPixels+=pixels;
    if(!row.place)usedCountryPixels+=pixels;
    placed.push(row);placedByKey?.set(row.key,row);
    cellRange(left, top, right, bottom, key => {
      let bucket = cells.get(key);
      if (!bucket) {bucket = []; cells.set(key, bucket);}
      bucket.push(row); return false;
    });
  }
  if (stats)stats.layoutPixels=usedPixels;
  onGrid?.(cells, columns, cellSize);
  return placed;
}

// Keep the exact greedy placement as the single layout algorithm. During
// navigation, run the expensive full candidate scan at a bounded cadence.
// Between scans, reproject only the preceding complete placement, using
// its already measured metrics and the current camera/collision grid.
export const GLOBE_MOTION_LABEL_LAYOUT_MS=40;
const GLOBE_MOTION_LABEL_ZOOM_STEP=.25;
function motionLabelSeedDisplacement(seed,camera){
 const a=seed.center,b=camera.view.center;
 if(!a||!b)return 0;
 const va=globeVector(a),vb=globeVector(b),dot=va.reduce((sum,x,i)=>sum+x*vb[i],0);
 const angle=Math.acos(Math.max(-1,Math.min(1,dot))),scale=camera.frame.focal/Math.max(1e-6,camera.frame.distance);
 return angle*scale;
}
function limitLabelGroups(rows,limit){
  if(rows.length<=limit||limit<2)return rows.slice(0,limit);
  const countries=[],places=[];
  for(const row of rows){
    const group=row.place?places:countries;
    if(group.length<limit)group.push(row);
    if(countries.length>=limit&&places.length>=limit)break;
  }
  const countryCount=Math.min(countries.length,Math.max(Math.floor(limit/2),limit-places.length));
  return [...countries.slice(0,countryCount),...places.slice(0,limit-countryCount)];
}
export function createGlobeLabelLayoutCadence({now=()=>performance.now()}={}){
  let seed=null,collisionHints=new Map(),nextCollisionHints=new Map();
  function reset(){seed=null;collisionHints.clear();nextCollisionHints.clear();}
  function update({camera,width,height,revision,candidateLimit=Infinity,moving=false,requireComplete=false,
    totalCandidates,readVisible,ready,measureLabel,previous,pixelBudget=Infinity}){
    const time=now(),zoom=camera.view.zoom,motion=moving&&!requireComplete;
    const reproject=Boolean(motion&&seed&&seed.revision===revision&&seed.width===width&&seed.height===height&&
      seed.candidateLimit===candidateLimit&&time>=seed.time&&seed.reprojects<3&&
      (time-seed.time<GLOBE_MOTION_LABEL_LAYOUT_MS||seed.reprojects<2)&&
      motionLabelSeedDisplacement(seed,camera)<Math.min(48,width*.15,height*.15)&&
      Math.abs(zoom-seed.zoom)<GLOBE_MOTION_LABEL_ZOOM_STEP&&
      (zoom>=COUNTRY_LABEL_MIN_ZOOM)===(seed.zoom>=COUNTRY_LABEL_MIN_ZOOM));
    let candidates,available,spatialCandidates,budgetOmitted,fullBudgetCandidates,unprepared=null;
    if(reproject){
      seed.reprojects++;
      // Do not keep an atlas page alive just because a label was visible at
      // the last full layout. Evicted runs never block a ready label.
      candidates=seed.rows.filter(row=>ready(row.atlasKey));
      spatialCandidates=seed.spatialCandidates;budgetOmitted=seed.budgetOmitted;
      fullBudgetCandidates=seed.fullBudgetCandidates;
    }else{
      const visible=readVisible();
      spatialCandidates=visible.length;
      const pending=motion?null:new Set();
      available=visible.filter(row=>{
        const prepared=ready(row.atlasKey);
        if(!prepared&&pending)pending.add(row);
        return prepared;
      });
      if(pending?.size){
        const limited=limitLabelGroups(visible,candidateLimit);
        if(limited.some(row=>pending.has(row)))unprepared=limited;
      }
      candidates=limitLabelGroups(available,candidateLimit);
      fullBudgetCandidates=candidates.length;budgetOmitted=spatialCandidates-fullBudgetCandidates;
    }
    const stats={candidates:totalCandidates,spatialCandidates,projectedCandidates:0,collisionComparisons:0,
      duplicateCollisionSkips:0,budgetCandidates:candidates.length,budgetOmitted,fullBudgetCandidates,
      layoutMode:reproject?'reproject':'full',candidateScanSkipped:reproject,
      candidateChecksSaved:reproject?Math.max(0,fullBudgetCandidates-candidates.length):0};
    let hitGrid=null;
    const layout=placeGlobeLabels(candidates,camera,{width,height},previous,
      (cells,columns,cellSize)=>{hitGrid={cells,columns,cellSize};},
      reproject?null:measureLabel,stats,pixelBudget,
      reproject?null:{previous:collisionHints,next:nextCollisionHints});
    if(!reproject){
      [collisionHints,nextCollisionHints]=[nextCollisionHints,collisionHints];
      // Retain the full result, not the latest reduced result: a label
      // that temporarily crosses the horizon or overlaps can reappear.
      seed=motion?{rows:layout,width,height,revision,candidateLimit,zoom,time,center:camera.view.center?.slice(),reprojects:0,
        spatialCandidates,budgetOmitted,fullBudgetCandidates}:null;
    }
    const demand=unprepared?placeGlobeLabels(unprepared,camera,{width,height},previous,null,measureLabel,null,pixelBudget):layout;
    return {layout,hitGrid,stats,demand,candidates,available:available??candidates};
  }
  function retainPublished(rows){if(seed)seed.rows=rows;}
  return Object.freeze({update,reset,retainPublished,retainedCount:()=>seed?.rows.length??0});
}

export function createGlobeLabelSpatialIndex(rows) {
  function spatialRows(rows){return rows.filter(row=>row.visible!==false&&Array.isArray(row.coordinate)&&row.coordinate.length===2&&
    row.coordinate.every(Number.isFinite)&&Math.abs(row.coordinate[1])<=90).map(row=>{
      const vector = row.vector??globeVector(row.coordinate);
      return row.vector===vector&&row.bounds?row:{...row, vector, bounds:[...vector, ...vector]};
    });
  }
  let indexed=spatialRows(rows),aliases=null,priorCull=null,tracker=null,visible=null;
  const index=createGlobePacketIndex(indexed,row=>row.bounds);
  function query(cull){
    if(visible&&(cull.sameFrameAs?.(priorCull)||tracker?.stableAgainst(cull)))return visible;
    tracker=(!cull.shouldTrack||cull.shouldTrack(priorCull))?cull.track?.()??null:null;
    priorCull=cull;
    const found=index.query(tracker??cull);
    visible=aliases?found.map(row=>aliases.get(row.key)):found;
    return visible;
  }
  function rebind(rows){
    const next=spatialRows(rows);
    if(next.length!==indexed.length||next.some((row,i)=>row.key!==indexed[i].key||row.coordinate[0]!==indexed[i].coordinate[0]||row.coordinate[1]!==indexed[i].coordinate[1]))return false;
    aliases=new Map(next.map(row=>[row.key,row]));indexed=next;
    visible=visible?.map(row=>aliases.get(row.key))??null;
    return true;
  }
  return {get rows(){return indexed;},query,rebind};
}

const vertexShader=`
  attribute float instanceRow;
  attribute vec4 labelStyle;
  attribute vec4 symbolRadii;
  varying vec4 bands;
  varying vec3 marker;
  varying float rasterScale;
  varying float haloWidth;
  varying vec2 screenPosition;
  uniform sampler2D boxes;
  uniform vec2 viewport;
  uniform float capacity, atlasSize;
  varying vec2 texCoord;
  varying float texelsPerCssPixel;
  void main(){
    float row = (instanceRow + 0.5) / capacity;
    vec4 box = texture2D(boxes, vec2(0.25, row));
    vec4 uvRect = texture2D(boxes, vec2(0.75, row));
    vec2 pixel = mix(box.xy, box.zw, position.xy);
    texCoord = mix(uvRect.xy, uvRect.zw, position.xy);
    haloWidth = labelStyle.x;
    rasterScale = labelStyle.w;
    bands = symbolRadii;
    // The left wing of the quad belongs to the analytic marker. The atlas
    // stores only text, so its scale comes from the unchanged quad height.
    texelsPerCssPixel = (uvRect.w - uvRect.y) * atlasSize / (rasterScale * (box.w - box.y));
    float texelsPerPixel = texelsPerCssPixel * rasterScale;
    float textOffset = (uvRect.z - uvRect.x) * atlasSize + (pixel.x - box.z) * texelsPerPixel;
    if (bands.x > 0.0) texCoord.x = uvRect.x + textOffset / atlasSize;
    marker = vec3(pixel - box.xy - labelStyle.yz, textOffset);
    screenPosition = pixel;
    gl_Position = vec4(2.0 * pixel.x / viewport.x - 1.0, 1.0 - 2.0 * pixel.y / viewport.y, 0.0, 1.0);
  }
`;
const fragmentShader=`
  uniform sampler2D atlas;
  varying vec4 bands;
  varying vec3 marker;
  varying float rasterScale;
  uniform vec3 textColor, haloColor;
  uniform vec3 screenCamera, cameraEye;
  uniform vec2 opacityPair;
  varying float haloWidth;
  varying vec2 screenPosition;
  uniform float atlasSize;
  varying vec2 texCoord;
  varying float texelsPerCssPixel;
  void main(){
    float distanceCss = marker.z < 0.5 ? -10000.0 :
      (texture2D(atlas,texCoord).r - 0.5) * ${(2*outlineRange).toFixed(1)} / texelsPerCssPixel;
    // The quad supplies a stable footprint independent of the glyph gradient.
    float pixelWidth = max(abs(dFdx(texCoord.x)), abs(dFdy(texCoord.y))) * atlasSize / (rasterScale * texelsPerCssPixel);
    float fillEdge = 0.5 * pixelWidth;
    // Leave the outer texel transparent so linear filtering stays inside this atlas entry.
    float radius = haloWidth / texelsPerCssPixel;
    float haloEdge = min(fillEdge + 0.35, (${(padding - 0.5).toFixed(1)} - haloWidth) / texelsPerCssPixel);
    vec3 ray = vec3((screenPosition - screenCamera.xy) * vec2(1.0,-1.0) / screenCamera.z, 1.0);
    float along = dot(cameraEye, ray);
    if (along >= 0.0 || along*along < (dot(cameraEye,cameraEye)-1.0)*dot(ray,ray)) discard;
    float ink = smoothstep(-fillEdge, fillEdge, distanceCss);
    float halo = smoothstep(-haloEdge, haloEdge, distanceCss + radius);
    if (bands.x > 0.0) {
      float r = length(marker.xy);
      float outer = min(bands.x-r, r-bands.y);
      float inner = min(bands.z-r, r-bands.w);
      ink = max(ink,smoothstep(-fillEdge,fillEdge,max(outer,inner)));
      float symbolHalo = ${(markerHalo*fontSize/markerReferencePixels).toFixed(8)} / texelsPerCssPixel;
      halo = max(halo,smoothstep(-fillEdge,fillEdge,bands.x+symbolHalo-r));
    }
    float coverage = ink * opacityPair.x + (1.0-ink)*halo*opacityPair.y;
    ink *= opacityPair.x;
    if (coverage <= 0.0) discard;
    gl_FragColor = vec4(mix(haloColor,textColor,ink/coverage),coverage);
    #include <colorspace_fragment>
  }
`;

export function orderGlobeLabels(rows) {
  return [...rows].sort((a, b) => Number(Boolean(a.place))-Number(Boolean(b.place))||
    (a.place?comparePlaceLabels(a,b):b.area-a.area||a.key.localeCompare(b.key)));
}

// Shelf-pack current cached runs without changing their SDF bitmap or metrics.
export function planGlobeAtlasPages(runs, size = atlasSize) {
 const pages = [];
 for (const place of [false, true]) {
  const ordered = runs.filter(run => run.page.place===place).sort((a, b) => b.height-a.height||b.width-a.width);
  let page = null;
  for (const run of ordered) {
   if (run.width>size||run.height>size)return null;
   if (page&&page.x+run.width>size) {page.y+=page.rowHeight; page.x = 0; page.rowHeight = 0;}
   if (!page||page.y+run.height>size) {
    page = {place, x:0, y:0, rowHeight:0, placements:[]}; pages.push(page);
   }
   page.placements.push({run, x:page.x, y:page.y});
   page.x+=run.width; page.rowHeight = Math.max(page.rowHeight, run.height);
  }
 }
 return pages;
}

// Rectangles refer to texels, not RGBA components. The renderer's
// copyTextureToTexture CPU path supports both RedFormat and FloatType.
export function mergeLabelTextureRects(rects) {
  const ordered = rects.map(row => ({...row})).sort((a, b) => a.y-b.y||a.x-b.x);
  const merged = [];
  for (const rect of ordered) {
    const previous = merged.at(-1);
    if (previous) {
      const left = Math.min(previous.x, rect.x), top = Math.min(previous.y, rect.y);
      const right = Math.max(previous.x+previous.width, rect.x+rect.width), bottom = Math.max(previous.y+previous.height, rect.y+rect.height);
      const near = rect.y<=previous.y+previous.height+1&&rect.x<=previous.x+previous.width+1&&rect.x+rect.width>=previous.x-1;
      const area = (right-left)*(bottom-top);
      if (near&&area<=1.25*(previous.width*previous.height+rect.width*rect.height)) {
        Object.assign(previous, {x:left, y:top, width:right-left, height:bottom-top}); continue;
      }
    }
    merged.push(rect);
  }
  return merged;
}

// Positions and immutable atlas coordinates occupy separate texels.
// Camera-only motion must not retransmit an unchanged UV column.
export function writeGlobeLabelBatchRows(values,keys,rows,first,count,onDirty){
  const starts=[-1,-1];
  for(let i=0;i<count;i++){
    const row=rows[first+i];
    keys[i]=row.key;
    for(let column=0;column<2;column++){
      const offset=i*8+column*4;
      let changed=false;
      for(let component=0;component<4;component++){
        const value=Math.fround(column===1?row.uv[component]:
          component===0?row.left:component===1?row.top:component===2?row.right:row.bottom);
        if(values[offset+component]!==value){values[offset+component]=value;changed=true;}
      }
      if(changed&&starts[column]<0)starts[column]=i;
      if(!changed&&starts[column]>=0){onDirty(column,starts[column],1,i-starts[column]);starts[column]=-1;}
    }
  }
  for(let column=0;column<2;column++)if(starts[column]>=0)onDirty(column,starts[column],1,count-starts[column]);
  keys.length=count;
}

export function labelInstanceCapacity(current, needed, limit) {
  if (needed>limit)throw Error('Label batch exceeds texture capacity');
  if (!needed)return 0;
  if(current>=needed&&needed>current/4)return current;
  return Math.min(limit,Math.max(16,2**Math.ceil(Math.log2(needed))));
}
const labelFields = ['key','fitKey','area','groupAreaKm2','groupWidthKm','place','selected','priority','marker','minZoom','maxZoom','visible'];
const equalCoordinate = (a, b) => a?.[0]===b?.[0]&&a?.[1]===b?.[1];
const sameLabel = (a, b) => a&&b&&Boolean(a.fitProfile)===Boolean(b.fitProfile)&&labelFields.every(key => a[key]===b[key])&&a.ref?.key===b.ref?.key&&
  equalCoordinate(a.coordinate, b.coordinate)&&a.lines.length===b.lines.length&&a.lines.every((line, i) => line===b.lines[i]);

// Exact placement is already complete. Keep all consumers of that placement
// in one pass rather than repeatedly filtering/looking up identical runs.
export function globeLabelDetailTiers(row,size){
  const limit=Math.max(1,Math.min(16,Math.floor(size/Math.max(row.width,row.height))));
  const tiers=[1];
  while(tiers.at(-1)<limit)tiers.push(Math.min(limit,tiers.at(-1)*2));
  return tiers;
}
export function globeLabelTargetTier(tiers,scale){
  return tiers.find(tier=>tier>=scale)??tiers.at(-1);
}
export function globeLabelRunOrder(tiers,target){
  return [...tiers.filter(tier=>tier>=target),...tiers.filter(tier=>tier<target).reverse()];
}
export function collectGlobeLabelRuns(layout,lookup){
  const placed=[],readyRows=[],missing=new Map(),desired=new Set();let missingCount=0;
  for(const row of layout){
    desired.add(row.atlasKey);
    const run=lookup(row.atlasKey);
    if(run){placed.push(row);readyRows.push({...row,...run});}
    else{missing.set(row.atlasKey,row);missingCount++;}
  }
  return {placed,readyRows,missing,desired,missingCount};
}

export function createThreeGlobeLabels(THREE,{scene,renderer,palette,capacity,viewport,maxTextureSize=2048,byteBudget=renderCacheBudget().labelAtlasBytes,onReady=()=>{},onError=()=>{},createSdfTasks=createGlobeLabelSdfTasks,residency=null,workScheduler=null,gpuFrameBudget=null,gpuPreparation=null}) {
  const rasterOwner = createGlobeLabelRaster(), {canvas:raster, context} = rasterOwner;
  const fontUrl = new URL(GLOBE_LABEL_FONT_PATH, document.baseURI).href;
  let probes = null, workerRasterRetryAt = 0;
  const maskOnlyKeys = new Set();
  const size = Math.min(atlasSize, maxTextureSize), maxRows = Math.max(1, Math.min(maxTextureSize, capacity));
  const pages = [], cache = new Map(), metricsCache = new Map();
  const pageLedger = createGlobeGpuResidency(residency), dirtyBatchPages = new Set(), retiredPages = new Set();
  let protectedPages = new Set(), metadataBytes = -1, ledgerChanged = false;
  const metricsLimit = 4096;
  const screenCamera=new THREE.Vector3(),cameraEye=new THREE.Vector3();
  const textColor = new THREE.Color(palette.text), haloColor = new THREE.Color(0xffffff);
  // This source is never uploaded itself. It borrows the existing CPU data
  // for the rectangular copy and releases that reference immediately.
  const textureCopier = createGlobeTextureCopier(THREE, renderer);
  const candidateGroups = [{source:null, rows:[], index:createGlobeLabelSpatialIndex([])}, {source:null, rows:[], index:createGlobeLabelSpatialIndex([])}];
  const sdfTasks = createSdfTasks({scheduler:workScheduler});
  let placed = [], previous = new Set(), lastCamera = null, cacheDirty = true, lastComplete = true, lastStrict = false, lastCandidateLimit=Infinity,disposed = false;
  let layoutCache=null,candidateRevision=0,lastMoving=false,motionLayoutRevision=0;
  const layoutCadence=createGlobeLabelLayoutCadence();
  let pendingSdf = null, desiredKeys = new Set(), pendingMaskBytes = 0;
  const sdfRecovery = createGlobeLabelSdfRecovery();
  const sdfMemory=residency&&createGlobePlanFailures({residency,onRetry:()=>{lastCamera=null;onReady();}});
  let activePages = new Set(),hitSnapshot=()=>null,layoutStats={},visibleKeys=new Map();
  let layoutUploadRevision=0,flushedRevision=-1,flushedComplete=false;
  const counters = {rasterizedRuns:0, textMeasurements:0, fullUploadBytes:0, partialUploadBytes:0, partialUploads:0, fullUploads:0, evictedPages:0, compactedPages:0, shrunkBatches:0, workerRasterRuns:0, documentRasterRuns:0, rasterFallbacks:0, reusedRects:0, reclaimedRuns:0, compactionDeferrals:0, motionLayouts:0,motionFullLayouts:0,motionReprojections:0,motionCandidateChecksSaved:0};

  function textureState(texture) {
    const state={texture,uploaded:false,pendingFull:true,rects:[]};
    texture.onUpdate=()=>{state.uploaded=true;state.pendingFull=false;counters.fullUploads++;counters.fullUploadBytes+=texture.image.data.byteLength;};
    return state;
  }
  function restoreTexture(state) {
    state.uploaded=false;state.pendingFull=true;state.rects.length=0;state.texture.clearUpdateRanges();
  }
  function uploadFull(state) {
    if (state.uploaded)return true;
    if (!state.pendingFull)return false;
    const bytes=state.texture.image?.data?.byteLength??0;
    if (gpuFrameBudget&&!gpuFrameBudget.admitUpload(bytes,1))return false;
    state.texture.needsUpdate=true;renderer.initTexture(state.texture);
    return state.uploaded;
  }
  function dirty(state, x, y, width, height) {
    if (state.uploaded&&width>0&&height>0)state.rects.push({x, y, width, height});
  }
  function flush(state) {
    if (!state.rects.length)return true;
    const texture=state.texture,{width,height,data}=texture.image,rects=mergeLabelTextureRects(state.rects);
    if (!state.uploaded)return false;
    const area=rects.reduce((sum,row)=>sum+row.width*row.height,0);
    if (!renderer?.copyTextureToTexture||area>=width*height*.6||rects.length>32) {
      state.rects.length=0;state.pendingFull=true;state.texture.needsUpdate=true;renderer.initTexture(state.texture);return state.uploaded;
    }
    const bytesPerTexel=data.byteLength/(width*height);
    state.rects.length=0;
    textureCopier.copy(texture,rects,pixels=>{counters.partialUploads++;counters.partialUploadBytes+=pixels*bytesPerTexel;});
    return true;
  }
  function addPage(place) {
    const pixels = new Uint8Array(size*size);
    const atlas = createGlobeDataTexture(THREE, pixels, size, size, {format:THREE.RedFormat, filter:THREE.LinearFilter});
    const page = {pixels, stride:size, atlas, upload:textureState(atlas), batches:[], pendingBatch:null, place, x:0, y:0, rowHeight:0, keys:new Set(), freeRects:[], lastUsed:performance.now(), retired:false};
    pages.push(page); pageLedger.track(page, () => pageFootprint(page), {evict:() => evictPage(page)}); cacheDirty = true; return page;
  }
  function measureLabel(label) {
    const key = label.atlasKey, run = cache.get(key);
    if (run&&!run.page.retired)return {...run.metrics,inkRun:run};
    let measured = touchLruEntry(metricsCache, key);
    if (measured)return measured;
    const place = Boolean(label.place), marker = label.marker??'';
    const font = globeLabelFont(place,marker), lineMetrics = globeLabelLineMetrics(context, label.lines, font, place);
    const width = Math.min(size, Math.ceil(Math.max(...lineMetrics.map(row => row[0])))+padding*2);
    const lineHeight = Math.ceil(fontSize*1.26), height = lineHeight*label.lines.length+padding*2;
    if (height>size)throw Error('Label exceeds SDF atlas height');
    const overhang=place?Math.max(0,...lineMetrics.map(line=>line[1]??0)):0;
    measured = {inkRun:null,width, height, font, lineHeight, lineMetrics, textX:place?padding:width/2,
      anchorX:place?padding-overhang:width/2,anchorY:place?padding+lineHeight/2:height/2};
    metricsCache.set(key, measured); counters.textMeasurements++;
    trimLruCount(metricsCache, metricsLimit);
    return measured;
  }
  function cachedRun(key) {
    const run = cache.get(key); return run&&!run.page.retired?run:null;
  }
  function rasterMask(label) {
    const row = globeLabelRasterRow(label);
    counters.documentRasterRuns++; return {...row, mask:rasterOwner.mask(row)};
  }
  function fontProbes() {
    if (probes)return probes;
    probes = ['', 'city', 'secondary', 'capital'].map(marker => {
      const place=Boolean(marker);
      const label = {atlasKey:'font-probe:'+marker, place, marker, lines:['대한민국 Aa 123']};
      return rasterMask({...label, ...measureLabel(label)});
    });
    rasterOwner.reset(); return probes;
  }
  function takeFreeRect(page, width, height) {
    let best = -1, area = Infinity;
    for (let i = 0; i<page.freeRects.length; i++) {
      const row = page.freeRects[i], size = row.width*row.height;
      if (row.width>=width&&row.height>=height&&size<area) {best = i; area = size;}
    }
    if (best<0)return null;
    const [row] = page.freeRects.splice(best, 1);
    if (row.width>width)page.freeRects.push({x:row.x+width, y:row.y, width:row.width-width, height});
    if (row.height>height)page.freeRects.push({x:row.x, y:row.y+height, width:row.width, height:row.height-height});
    if (page.freeRects.length>128)page.freeRects.sort((a, b) => b.width*b.height-a.width*a.height).length = 128;
    counters.reusedRects++; return {page, x:row.x, y:row.y};
  }
  function takeShelf(page, width, height) {
    let x = page.x, y = page.y, rowHeight = page.rowHeight;
    if (x+width>size) {x = 0; y+=rowHeight; rowHeight = 0;}
    if (y+height>size)return null;
    page.x = x+width; page.y = y; page.rowHeight = Math.max(rowHeight, height);
    return {page, x, y};
  }
  function allocateRun(place, width, height) {
    const compatible = pages.filter(page => page.place===place&&!page.retired);
    for (let i = compatible.length-1; i>=0; i--) {
      const page = compatible[i], hole = takeFreeRect(page, width, height);
      if (hole)return hole;
      const shelf = takeShelf(page, width, height); if (shelf)return shelf;
    }
    // Never recycle a rectangle referenced by the approved or preparing
    // label placement. Only inspect a bounded number of stale runs.
    let examined = 0;
    for (const page of compatible) {
      if (protectedPages.has(page))continue;
      for (const key of page.keys) {
        if (++examined>256)break;
        const run = cache.get(key);
        if (!run||run.page!==page||desiredKeys.has(key)||run.width<width||run.height<height)continue;
        cache.delete(key); page.keys.delete(key);
        page.freeRects.push({x:Math.round(run.uv[0]*size), y:Math.round(run.uv[1]*size), width:run.width, height:run.height});
        counters.reclaimedRuns++; return takeFreeRect(page, width, height);
      }
      if (examined>256)break;
    }
    return takeShelf(addPage(place), width, height);
  }
  function installText(label, field, fit) {
    const key = label.atlasKey, existing = cachedRun(key);
    if (existing)return existing;
    const {width, height, font, lineHeight, textX, anchorX, anchorY, lineMetrics} = label;
    const metrics = {width, height, font, lineHeight, textX, anchorX, anchorY, lineMetrics};
    if (!(field instanceof Uint8Array)||field.length!==width*height)throw Error('Invalid SDF worker result');
    const {page, x, y} = allocateRun(Boolean(label.place), width, height);
    for (let row = 0; row<height; row++)page.pixels.set(field.subarray(row*width, (row+1)*width), (y+row)*size+x);
    const uv = [x/size,y/size,(x+width)/size,(y+height)/size];
    if(fit)fit.vector=globeVector(fit.coordinate);
    const run = {page, start:y*size+x, width, height, uv, metrics, atlasKey:key, rasterScale:label.rasterScale??1,fit};
    cache.set(key, run); page.keys.add(key); dirty(page.upload, x, y, width, height);
    counters.rasterizedRuns++; cacheDirty = true;
    return run;
  }
  function cancelSdf() {
    if (!pendingSdf)return;
    const old = pendingSdf; pendingSdf = null; pendingMaskBytes = 0;
    old.controller.abort(); cacheDirty = true;
  }
  function prepareMissing(desired,missing,{moving=false}={}) {
    desiredKeys = desired;
    // A moving viewport can briefly leave and re-enter a glyph's range.
    // Finish already admitted bounded SDF work instead of restarting it.
    if (pendingSdf&&moving)for(const key of pendingSdf.labels.keys())desiredKeys.add(key);
    if (pendingSdf&&![...pendingSdf.labels.keys()].some(key => desiredKeys.has(key)))cancelSdf();
    // A newly visible base run takes priority over optional detail on settling.
    if(pendingSdf&&!moving&&[...missing.values()].some(label=>!(label.rasterScale>1))&&
      [...pendingSdf.labels.values()].every(label=>label.rasterScale>1))cancelSdf();
    if (!missing.size){sdfMemory?.clear();return true;}
    if (pendingSdf||sdfRecovery.error)return false;
    const workerOnly=moving;
    if(workerOnly&&(sdfRecovery.fallback||sdfTasks.fontRasterState(fontUrl)!==true||performance.now()<workerRasterRetryAt))return false;
    const hasBase=!workerOnly&&[...missing.values()].some(label=>!(label.rasterScale>1));
    const strictJob=lastStrict&&hasBase;
    const labels = new Map(); let bytes = 0;
    for (const label of missing.values()) {
      const estimate = label.width*label.height;
      if(hasBase&&label.rasterScale>1)continue;
      if(workerOnly&&(!(label.rasterScale>1)||maskOnlyKeys.has(label.atlasKey)))continue;
      if (labels.size&&(labels.size>=(workerOnly?4:24)||bytes+estimate>(workerOnly?256:512)*1024))break;
      labels.set(label.atlasKey, label); bytes+=estimate;
    }
    if(!labels.size)return false;
    const controller = new AbortController(), job = {controller, labels};
    // Reserve before rasterization; include RGBA readback, alpha mask,
    // two distance arrays, result and possible atlas page allocation.
    const requestedBytes=bytes*14+2*size*size;
    if(sdfMemory&&!sdfMemory.allow(requestedBytes,strictJob))return false;
    const pressure=residency?.pressure();
    const trimFirst=Boolean(!strictJob&&pressure&&pressure.totalBytes+requestedBytes>pressure.byteBudget);
    // Reclaim standby only after protecting the current placement's atlas pages.
    if(trimFirst)syncLabelMemory();
    const release=residency?residency.reserve(requestedBytes,{kind:'label-sdf',optional:!strictJob,trimFirst}):()=>{};
    if(!release){sdfMemory.fail(requestedBytes,false,{memoryPressure:true,requestedBytes});return false;}
    sdfMemory?.clear();
    pendingSdf=job;pendingMaskBytes=bytes;cacheDirty=true;
    const yieldTask = () => new Promise(resolve => setTimeout(resolve, 0));
    async function masksFor(list) {
      const rows = [];
      for (const label of list) {controller.signal.throwIfAborted(); rows.push(rasterMask(label)); await yieldTask();}
      rasterOwner.reset(); return rows;
    }
    const execute = async() => {
      const priority = strictJob?25:workerOnly?-2:8;
      if (sdfRecovery.fallback) {
        const workspace = createGlobeDistanceWorkspace(), result = [];
        // Bound local fallback to one label at a time and yield to input.
        for (const label of labels.values()) {
          controller.signal.throwIfAborted(); const row = rasterMask(label);
          result.push({key:row.key, width:row.width, height:row.height, fit:fitGlobeLabelInk(row,row.mask), pixels:workspace.transform(row.mask, row.width, row.height, row.outlineRange)});
          await yieldTask();
        }
        rasterOwner.reset(); return result;
      }
      const rows = [], local = [];
      const tryWorkerRaster=sdfTasks.fontRasterState(fontUrl)!==false&&performance.now()>=workerRasterRetryAt;
      for (const label of labels.values()) {
        if (tryWorkerRaster&&!maskOnlyKeys.has(label.atlasKey))rows.push(globeLabelRasterRow(label));
        else local.push(label);
      }
      const results = [];
      if (rows.length) {
        const response = await sdfTasks.run(rows, controller.signal, {priority, fontUrl, probes:fontProbes()});
        if (!Array.isArray(response)||response.length!==rows.length)throw Error('Incomplete worker raster response');
        for (const row of response) {
          if (row.needMask) {
            if(row.workerRasterCompatible===true){maskOnlyKeys.add(row.key); while (maskOnlyKeys.size>256)maskOnlyKeys.delete(maskOnlyKeys.values().next().value);}
            else if(row.workerRasterCompatible===null)workerRasterRetryAt=performance.now()+row.retryAfterMs;
            const label = labels.get(row.key); if (!label)throw Error('Unknown label raster response');
            if(!workerOnly)local.push(label);
            counters.rasterFallbacks++;
          }else {results.push(row); counters.workerRasterRuns++;}
        }
      }
      if (local.length) {
        const masks = await masksFor(local);
        results.push(...await sdfTasks.run(masks, controller.signal, {priority}));
      }
      return results;
    };
    Promise.resolve().then(execute).then(result => {
      if (disposed||pendingSdf!==job||controller.signal.aborted)return;
      if (!Array.isArray(result)||(!workerOnly&&result.length!==labels.size)||new Set(result.map(row => row.key)).size!==result.length)
        throw Error('Incomplete label SDF response');
      for (const row of result) {
        const label = labels.get(row.key);
        if (!label||label.width!==row.width||label.height!==row.height)throw Error('Unexpected SDF response');
        if (desiredKeys.has(row.key))installText(label, row.pixels, row.fit);
      }
      sdfRecovery.succeed();
    }).catch (error => {
      if (disposed||pendingSdf!==job||controller.signal.aborted)return;
      const outcome = sdfRecovery.fail(error);
      if (outcome==='fallback'||outcome==='terminal')onError(error, {terminal:outcome==='terminal'});
    }).finally(() => {
      try {rasterOwner.reset(); if (!disposed)syncLabelMemory();}
      finally {
        release();
        if (!disposed&&pendingSdf===job) {
          pendingSdf = null; pendingMaskBytes = 0; lastCamera = null; cacheDirty = true;
          // A sharper tier only replaces texels. Placement, collision and
          // picking still use the original glyphs at reference resolution.
          for(const label of labels.values())if(!(label.rasterScale>1)){
            layoutCache=null; layoutCadence.reset(); break;
          }
          onReady();
        }
      }
    });
    return false;
  }
  function disposeBatch(batch) {
    disposeGlobeGpuResources(scene, [batch.mesh], {textures:[batch.boxes]});
  }
  function prepareBatch(page,rows,first,needed,index){
    const old=page.batches[index];
    if(old?.capacity>=needed)return warmBatch(old);
    const allocated=labelInstanceCapacity(old?.capacity??0,needed,maxRows);
    const pending=page.pendingBatch;
    if(pending&&(pending.index!==index||pending.batch.capacity<needed))releasePendingBatch(page);
    const batch=page.pendingBatch?.batch??createBatch(page,allocated);
    if(!batch)return false;
    if(!page.pendingBatch){
      page.pendingBatch={index,batch};
      cacheDirty=true;dirtyBatchPages.add(page);pageLedger.mark(page);pageLedger.flush();
    }
    // Seed the first upload with the intended rows. A denied preparation
    // leaves the published batch and its texture untouched.
    if(!batch.upload.uploaded)writeBatchRows(batch,rows,first,needed);
    if(!warmBatch(batch))return false;
    page.batches[index]=batch;
    page.pendingBatch=null;
    if(old)disposeBatch(old);
    cacheDirty=true;dirtyBatchPages.add(page);pageLedger.mark(page);pageLedger.flush();
    return true;
  }
  function warmBatch(batch){
    if(batch.ready)return true;
    batch.ready=uploadFull(batch.upload)&&(!gpuPreparation||gpuPreparation.prepare(batch.mesh,[],false));
    return batch.ready;
  }
  function releasePendingBatch(page){
    if(!page.pendingBatch)return;
    disposeBatch(page.pendingBatch.batch);
    page.pendingBatch=null;
    pageLedger.mark(page);
  }
  function createBatch(page,allocated){
    const bytes=allocated*68+4096;
    if(gpuFrameBudget&&!gpuFrameBudget.admitCreate(bytes,1))return null;
    const release=residency?residency.reserve(bytes*2,{kind:'label-batch',optional:true}):()=>{};
    if(!release)return null;
    try{
    const values = new Float32Array(allocated*8), boxes = createGlobeDataTexture(THREE, values, 2, allocated, {format:THREE.RGBAFormat, type:THREE.FloatType});
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0), 3));
    geometry.setAttribute('instanceRow', new THREE.InstancedBufferAttribute(Float32Array.from({length:allocated}, (_, i) => i), 1));
    const outlines=new THREE.InstancedBufferAttribute(new Float32Array(allocated*4),4);
    geometry.setAttribute('labelStyle',outlines);
    const symbols=new THREE.InstancedBufferAttribute(new Float32Array(allocated*4),4);
    geometry.setAttribute('symbolRadii',symbols);
    geometry.setIndex([0, 2, 1, 2, 3, 1]);
    const material = new THREE.ShaderMaterial({vertexShader, fragmentShader, depthTest:false, depthWrite:false, transparent:true,
      uniforms:{screenCamera:{value:screenCamera},cameraEye:{value:cameraEye},
        opacityPair:{value:page.place?new THREE.Vector2(1,.94):new THREE.Vector2(.92,.6)},atlas:{value:page.atlas}, atlasSize:{value:size}, boxes:{value:boxes}, capacity:{value:allocated}, viewport, textColor:{value:textColor}, haloColor:{value:haloColor}}});
    const mesh = createGlobeMesh(THREE, geometry, material, page.place?8:7);
    geometry.instanceCount=0;mesh.visible=false;
    return {values,boxes,outlines,symbols,upload:textureState(boxes),mesh,capacity:allocated,count:0,ready:false};
    }finally{release();}
  }
  function writeBatchRows(batch,rows,first,count){
    const keys=batch.keys??(batch.keys=[]);
    let changed=false,symbolsChanged=false;
    for(let i=0;i<count;i++){
      const row=rows[first+i],a=batch.outlines.array,k=i*4;
      const halo=Math.fround(row.haloTexels),tier=row.rasterScale??1;
      const x=row.radii?Math.fround(row.markerX-row.left):0,y=row.radii?Math.fround(row.markerY-row.top):0;
      if(a[k]!==halo||a[k+1]!==x||a[k+2]!==y||a[k+3]!==tier){
        a[k]=halo;a[k+1]=x;a[k+2]=y;a[k+3]=tier;changed=true;
      }
      for(let j=0;j<4;j++){
        const value=Math.fround(row.radii?.[j]??0);
        if(batch.symbols.array[k+j]!==value){batch.symbols.array[k+j]=value;symbolsChanged=true;}
      }
    }
    if(changed)batch.outlines.needsUpdate=true;
    if(symbolsChanged)batch.symbols.needsUpdate=true;
    writeGlobeLabelBatchRows(batch.values,keys,rows,first,count,(x,y,width,height)=>dirty(batch.upload,x,y,width,height));
  }
  function updateBatch(batch, rows, first, count) {
    writeBatchRows(batch,rows,first,count);
    if (batch.count!==count)cacheDirty = true;
    batch.count=count;batch.mesh.geometry.instanceCount=count;
  }
  function setBatchVisible(batch,visible){
    batch.mesh.visible=visible;
    if(visible){if(batch.mesh.parent!==scene)scene.add(batch.mesh);}
    else if(batch.mesh.parent===scene)scene.remove(batch.mesh);
  }
  function hideBatches(page, first = 0) {
    for (let i = first; i<page.batches.length; i++) {
      const batch = page.batches[i];
      if (batch.count) {batch.count = 0; batch.mesh.geometry.instanceCount = 0; setBatchVisible(batch,false); cacheDirty = true; dirtyBatchPages.add(page);}
    }
  }
  function pageFootprint(page) {
    const batches=page.pendingBatch?[...page.batches,page.pendingBatch.batch]:page.batches;
    return gpuResourceFootprint(batches.map(batch => batch.mesh.geometry), [page.atlas, ...batches.map(batch => batch.boxes)]);
  }
  function disposePage(page) {
    releasePendingBatch(page);
    pageLedger.remove(page); dirtyBatchPages.delete(page); retiredPages.delete(page); protectedPages.delete(page);
    for (const batch of page.batches)disposeBatch(batch);
    page.batches.length = 0; page.atlas.dispose();
    for (const key of page.keys)if (cache.get(key)?.page===page)cache.delete(key);
    page.keys.clear(); page.upload.rects.length = 0;
  }
  function evictPage(page) {
    const i = pages.indexOf(page);
    if (i<0)return;
    disposePage(page); pages.splice(i, 1); counters.evictedPages++;
  }
  function compactActivePages(renderRows) {
    const current = new Set(renderRows.map(row => row.page)), keys = new Set(renderRows.map(row => row.atlasKey));
    if (current.size<2||current.size*size*size*2<=byteBudget)return renderRows;
    // Compact one compatible pair per pass, not the complete active atlas.
    // If the temporary overlap cannot be reserved, keep the existing pages.
    for(const key of desiredKeys)keys.add(key);
    const liveByPage = new Map();
    for (const key of keys) {
      const run = cachedRun(key); if (!run)continue;
      let rows = liveByPage.get(run.page); if (!rows) {rows = []; liveByPage.set(run.page, rows);}rows.push(run);
    }
    for (const place of [false, true]) {
      const candidates = [...current].filter(page => page.place===place).map(page => ({page, runs:liveByPage.get(page)??[]}));
      candidates.sort((a, b) => a.runs.reduce((n, r) => n+r.width*r.height, 0)-b.runs.reduce((n, r) => n+r.width*r.height, 0));
      if (candidates.length<2)continue;
      const pair = candidates.slice(0, 2), plan = planGlobeAtlasPages(pair.flatMap(row => row.runs), size);
      if (!plan||plan.length!==1)continue;
      if (gpuFrameBudget&&!gpuFrameBudget.admitCreate(size*size,1))return renderRows;
      const release = residency?residency.reserve(size*size*2, {kind:'atlas-compaction', optional:true, trimFirst:false}):() => {};
      if (!release) {counters.compactionDeferrals++; return renderRows;}
      try {
        const layout = plan[0], page = addPage(layout.place);
        for (const {run, x, y} of layout.placements) {
          const sourceX = Math.round(run.uv[0]*size), sourceY = Math.round(run.uv[1]*size);
          for (let row = 0; row<run.height; row++) {
            const offset = (sourceY+row)*size+sourceX;
            page.pixels.set(run.page.pixels.subarray(offset, offset+run.width), (y+row)*size+x);
          }
          const uv = [x/size,y/size,(x+run.width)/size,(y+run.height)/size];
          cache.set(run.atlasKey, {...run, page, uv, start:y*size+x}); page.keys.add(run.atlasKey);
        }
        page.x = layout.x; page.y = layout.y; page.rowHeight = layout.rowHeight;
        for (const row of pair) {row.page.retired = true; retiredPages.add(row.page);}
        counters.compactedPages++; cacheDirty = true;
        return renderRows.map(row => ({...row, ...cache.get(row.atlasKey)}));
      }finally {release();}
    }
    return renderRows;
  }
  function setGroup(group, rows) {
    if (rows===group.source)return false;
    const ordered = orderGlobeLabels(rows);
    group.source = rows;
    if (ordered.length===group.rows.length&&ordered.every((row, index) => sameLabel(row, group.rows[index])))return false;
    const prior = new Map(group.rows.map(row => [row.key, row]));
    group.rows = ordered.map(row => {
      const old = prior.get(row.key);
      if (sameLabel(row, old))return old;
      const vector = equalCoordinate(old?.coordinate, row.coordinate)?old?.vector:undefined;
      const valid = Array.isArray(row.coordinate)&&row.coordinate.length===2&&row.coordinate.every(Number.isFinite)&&Math.abs(row.coordinate[1])<=90;
      const point = valid?(vector??globeVector(row.coordinate)):null;
      // Symbols are separate from the glyph mask. Share runs for equal fonts.
      const atlasKey=JSON.stringify([globeLabelFont(row.place,row.marker),row.lines,row.fitProfile?row.fitKey:null]);
      return {...row,typeScale:row.place?null:territorialLabelMetrics(row),vector:point,bounds:point?[...point,...point]:null,atlasKey};
    });
    // Bounds grow with print size. Only the candidate frustum expands, never the horizon.
    group.radius=0;
    for(const row of group.rows){
      const width=Math.max(...row.lines.map(line=>line.length))*1.3+2;
      const em=Math.max(width,row.lines.length*1.3+1);
      const unit=row.place?placeLabelPixelSize(PLACE_SCALE_ZOOM)/2**PLACE_SCALE_ZOOM:
        row.typeScale.firstPixels/2**row.typeScale.firstZoom;
      group.radius=Math.max(group.radius,unit*em*(row.place?1:.7));
    }
    if(!group.index.rebind(group.rows))group.index=createGlobeLabelSpatialIndex(group.rows);candidateRevision++; layoutCache = null; layoutCadence.reset(); lastCamera = null; cacheDirty = true; return true;
  }
  function setCandidateGroups(countries, places) {
    const changedCountries = setGroup(candidateGroups[0], countries), changedPlaces = setGroup(candidateGroups[1], places);
    return changedCountries||changedPlaces;
  }
  function trimNeeded(){return cacheDirty||ledgerChanged||pageLedger.stats().bytes>byteBudget||!!residency?.isUnderPressure();}
  function trim() {
    if(!trimNeeded())return false;
    cacheDirty=false;ledgerChanged=false;
    const pressure=pageLedger.stats().bytes>byteBudget||residency?.isUnderPressure();
    if(pressure)for(const page of dirtyBatchPages){
      const before = page.batches.length;
      while (page.batches.length&&page.batches.at(-1).count===0)disposeBatch(page.batches.pop());
      if (before!==page.batches.length)pageLedger.mark(page);
    }
    if(pressure)dirtyBatchPages.clear();
    // The layout/SDF owner already reconciled protection and metadata.
    // Trimming only changes GPU buffers on the affected pages.
    pageLedger.flush();
    if (pageLedger.stats().bytes>byteBudget||retiredPages.size) {
      const inactive = pages.filter(page => !protectedPages.has(page)).sort((a, b) => Number(b.retired)-Number(a.retired)||a.lastUsed-b.lastUsed);
      for (const page of inactive) {
        if (!page.retired&&pageLedger.stats().bytes<=byteBudget)break;
        evictPage(page);
      }
    }
    return true;
  }
  // Admission and collision boxes stay in 56px reference units. Never evict
  // the base run to make room for optional detail, or block a camera frame.
  function refineText(rows,desired,missing,dpr){
    let remaining=Math.floor(byteBudget/4);
    const prepared=new Set(),admitted=new Set(),requests=[];
    for(let i=0;i<rows.length;i++){
      const row=rows[i],base=row.atlasKey;
      const tiers=globeLabelDetailTiers(row,size);
      const target=globeLabelTargetTier(tiers,row.unit*dpr);
      const ahead=globeLabelTargetTier(tiers,row.unit*dpr*1.5);
      const choices=globeLabelRunOrder(tiers,target);
      let selectedTier=1;
      for(const tier of choices){
        const run=cachedRun(tier===1?base:base+'@'+tier);
        if(!run)continue;
        if(tier>1){
          const bytes=run.width*run.height;
          if(!admitted.has(run.atlasKey)){
            if(bytes>remaining)continue;
            remaining-=bytes;admitted.add(run.atlasKey);
          }
          desired.add(run.atlasKey);
          rows[i]={...row,...run,inkRun:run};
        }
        selectedTier=tier;
        break;
      }
      const tier=selectedTier<target?target:ahead;
      if(tier<=selectedTier)continue;
      const key=base+'@'+tier;
      if(cachedRun(key)||prepared.has(key))continue;
      prepared.add(key);
      requests.push({key,row,tier,urgent:selectedTier<target});
    }
    // Visible missing reference runs remain first. Prepare visible detail before headroom.
    requests.sort((a,b)=>Number(b.urgent)-Number(a.urgent)||Number(b.row.place)-Number(a.row.place));
    for(const {key,row,tier} of requests){
      const width=row.width*tier,height=row.height*tier,bytes=width*height;
      if(bytes>remaining)continue;
      remaining-=bytes;
      desired.add(key);
      missing.set(key,{...row,width,height,rasterScale:tier,atlasKey:key});
    }
  }
  function update(camera, width, height, cull = createGlobeRangeCuller(camera.frame, width, height), requireComplete = false, candidateLimit = Infinity,{moving=false}={}) {
    const dpr=renderer?.getPixelRatio?.()??1;
    if (layoutCache?.dpr===dpr&&camera===lastCamera&&lastStrict===requireComplete&&lastCandidateLimit===candidateLimit&&lastMoving===moving&&layoutCache?.width===width&&layoutCache.height===height)return lastComplete;
    lastCamera = camera; lastStrict = requireComplete;lastCandidateLimit=candidateLimit;lastMoving=moving;
    if (!layoutCache||layoutCache.camera!==camera||layoutCache.width!==width||layoutCache.height!==height||layoutCache.revision!==candidateRevision||layoutCache.candidateLimit!==candidateLimit||layoutCache.moving!==moving||layoutCache.strict!==requireComplete) {
      const result=layoutCadence.update({camera,width,height,revision:candidateRevision,candidateLimit,moving,requireComplete,previous,
        totalCandidates:candidateGroups.reduce((sum,group)=>sum+group.rows.length,0),
        readVisible:()=>camera.view.zoom>=COUNTRY_LABEL_MIN_ZOOM?
          candidateGroups.flatMap((group,i)=>{
            if(!group.rows.length)return [];
            const margin=group.radius*2**camera.view.zoom;
            const expanded=(i===0||camera.view.zoom>=PLACE_SCALE_ZOOM)&&camera.frame.focal;
            return group.index.query(expanded?createGlobeRangeCuller(camera.frame,width,height,margin):cull);
          }).filter(row=>camera.view.zoom>=(row.minZoom??-Infinity)&&camera.view.zoom<=(row.maxZoom??Infinity)):[],
        ready:key=>!!cachedRun(key),measureLabel,pixelBudget:Math.floor(byteBudget/4)});
      if(moving){
        counters.motionLayouts++;motionLayoutRevision++;
        if(result.stats.layoutMode==='reproject'){
          counters.motionReprojections++;
          counters.motionCandidateChecksSaved+=result.stats.candidateChecksSaved;
        }else counters.motionFullLayouts++;
      }
      layoutCache={camera,width,height,revision:candidateRevision,candidateLimit,moving,strict:requireComplete,...result};
    }
    const {layout,demand,stats}=layoutCache;layoutStats={...stats,moving,motionLayoutRevision};
    const {readyRows,missing,desired,missingCount}=collectGlobeLabelRuns(demand,cachedRun);
    layoutCache.dpr=dpr;
    const renderRows=demand===layout?readyRows:[];
    if(demand!==layout)for(const row of layout){
      const run=cachedRun(row.atlasKey);
      if(run){renderRows.push({...row,...run});desired.add(row.atlasKey);}
    }
    refineText(renderRows,desired,missing,dpr);
    lastComplete=prepareMissing(desired,missing,{moving:moving&&!requireComplete})||missingCount===0;
    layoutStats.pending = missingCount;
    if (requireComplete&&!lastComplete) {syncLabelMemory(); return false;}
    layoutCache.renderRows=renderRows;
    if(!moving&&lastComplete){
      if(layoutCache.renderRows.some(row=>!protectedPages.has(row.page)))syncLabelMemory();
      layoutCache.renderRows=compactActivePages(layoutCache.renderRows);
    }
    layoutUploadRevision++;
    syncLabelMemory();
    return lastComplete;
  }
  function groupByPage(renderRows){
    const byPage = new Map();
    for (const row of renderRows) {
      let rows = byPage.get(row.page); if (!rows) {rows = []; byPage.set(row.page, rows);}rows.push(row);
    }
    return byPage;
  }
  function preparePage(page,rows,{moving=false}={}){
    if(moving){
      // Keep already drawable label pages/batches during navigation.
      // Large atlas writes and first-use GPU allocation compete with the
      // map frame; the existing fallback reprojects resident glyphs and
      // the same pending work is admitted on the settled frame.
      if(!page.upload.uploaded||page.upload.rects.length||page.upload.pendingFull)return false;
      for(let first=0,index=0;first<rows.length;first+=maxRows,index++){
        const batch=page.batches[index],needed=Math.min(maxRows,rows.length-first);
        if(!batch?.ready||batch.capacity<needed)return false;
      }
      return true;
    }
    if(!uploadFull(page.upload)||!flush(page.upload))return false;
    for(let first=0,index=0;first<rows.length;first+=maxRows,index++){
      if(!prepareBatch(page,rows,first,Math.min(maxRows,rows.length-first),index))return false;
    }
    return true;
  }
  function publishBatches(byPage){
    let pagesChanged=activePages.size!==byPage.size;
    for (const page of activePages)if (!byPage.has(page)) {hideBatches(page); cacheDirty = true;}
    for (const [page, rows] of byPage) {
      if (!activePages.has(page)) {
        cacheDirty=true;
        pagesChanged=true;
      }
      page.lastUsed = performance.now();
      let batchIndex = 0;
      for (let first = 0; first<rows.length; first+=maxRows) {
        const count = Math.min(maxRows, rows.length-first);
        const batch=page.batches[batchIndex++];
        updateBatch(batch,rows,first,count);
        if(!flush(batch.upload))throw Error('Prepared label batch upload failed');
        setBatchVisible(batch,true);
      }
      hideBatches(page,batchIndex);
    }
    if(pagesChanged)activePages = new Set(byPage.keys());
    return pagesChanged;
  }
  function cancelPending() {layoutCadence.reset();desiredKeys.clear(); cancelSdf(); sdfRecovery.reset(); sdfMemory?.clear(); layoutCache = null; lastCamera = null; cacheDirty = true; syncLabelMemory();}
  // The optional label owner can withdraw its own GPU draws and picking
  // without running another layout, allocating a batch, or clearing the map.
  // Screen-space boxes cannot be reused at another camera, but their
  // backing buffers, atlas runs and already executing SDF job can be.
  function pause(){
    for(const page of activePages)for(const batch of page.batches)setBatchVisible(batch,false);
    visibleKeys.clear();hitSnapshot=()=>null;lastCamera=null;layoutCache=null;layoutCadence.reset();flushedRevision=-1;
  }
  function suppress() {
    if (!activePages.size&&!desiredKeys.size&&!pendingSdf&&!layoutCache)return;
    for (const page of activePages)hideBatches(page);
    activePages.clear();placed=[];visibleKeys.clear();previous.clear();hitSnapshot=()=>null;
    cacheDirty=true;flushedRevision=-1;cancelPending();
  }
  function setPalette(next) {
    if (next.text)textColor.set(next.text);
    if (next.halo) {const color = String(next.halo).replace(/^rgba\(([^,]+,[^,]+,[^,]+),[^)]+\)$/,'rgb($1)');haloColor.set(color);}
  }
  function restoreTextures() {
    lastCamera=null;layoutCache=null;layoutCadence.reset();flushedRevision=-1;
    for (const page of pages) {
      restoreTexture(page.upload);releasePendingBatch(page);
      for (const batch of page.batches){batch.ready=false;restoreTexture(batch.upload);setBatchVisible(batch,false);}
    }
  }
  function flushUploads() {
    if(!layoutCache?.renderRows)return lastComplete;
    if(flushedComplete&&flushedRevision===layoutUploadRevision)return true;
    let {renderRows,hitGrid}=layoutCache;
    const {camera,width,height,candidates,available,strict,candidateLimit}=layoutCache;
    let complete=true,byPage=groupByPage(renderRows);
    for(const [page,rows] of byPage)if(!preparePage(page,rows,{moving:layoutCache.moving&&!strict}))complete=false;
    if(!complete){
      if(strict)return false;
      // A deferred page or batch may not claim space from a drawable label.
      // Reproject the fallback with the same camera, including unchanged
      // runs still resident on a page that is being compacted.
      const oldRuns=new Map(placed.map(row=>[row.key,row])),runs=new Map(),capacity=new Map();
      const remaining=page=>{
        if(!page.upload.uploaded)return 0;
        if(!capacity.has(page)){
          let count=0;
          for(const batch of page.batches){
            if(!batch.ready)break;
            count+=batch.capacity;
          }
          capacity.set(page,count);
        }
        return capacity.get(page);
      };
      const candidateKeys=new Set(candidates.map(row=>row.key));
      const fallbackCandidates=available.length===candidates.length?candidates:
        available.filter(row=>candidateKeys.has(row.key)||previous.has(row.key));
      const fallback=placeGlobeLabels(fallbackCandidates,camera,{width,height},previous,
        (cells,columns,cellSize)=>{hitGrid={cells,columns,cellSize};},
        measureLabel,null,Math.floor(byteBudget/4),null,label=>{
          const base=label.atlasKey;
          const measured=measureLabel(label),tiers=globeLabelDetailTiers(measured,size);
          const target=globeLabelTargetTier(tiers,label.unit*layoutCache.dpr);
          let run=null;
          const old=oldRuns.get(label.key);
          for(const tier of globeLabelRunOrder(tiers,target)){
            const key=tier===1?base:base+'@'+tier;
            const next=cachedRun(key);
            if(next&&!next.page.upload.rects.length&&remaining(next.page)){run=next;break;}
            if(old?.atlasKey===key&&remaining(old.page)){run=old;break;}
          }
          if(!run||runs.size>=candidateLimit)return false;
          capacity.set(run.page,remaining(run.page)-1);
          runs.set(label.key,run);
          return true;
        });
      renderRows=fallback.map(row=>{
        const {page,start,width,height,uv,metrics,atlasKey,rasterScale,fit}=runs.get(row.key);
        return {...row,page,start,width,height,uv,metrics,atlasKey,rasterScale,fit};
      });
      byPage=groupByPage(renderRows);
      if(layoutCache.moving&&layoutCache.stats.layoutMode==='full')layoutCadence.retainPublished(fallback);
    }
    const {frame}=camera;
    if(frame.focal){
      const along=axis=>frame.eye[0]*axis[0]+frame.eye[1]*axis[1]+frame.eye[2]*axis[2];
      screenCamera.set(frame.center[0],frame.center[1],frame.focal);
      cameraEye.set(along(frame.right),along(frame.up),along(frame.forward));
    }
    const pagesChanged=publishBatches(byPage),countChanged=placed.length!==renderRows.length;
    placed=renderRows;
    const keys=new Map(renderRows.map(row=>[row.key,row]));
    visibleKeys=keys;previous=new Set(keys.keys());layoutStats.placed=keys.size;
    if (hitGrid) {
      const {cells,columns,cellSize}=hitGrid;
      // Snapshot closes over immutable layout cells and this frame's
      // uploaded keys. No per-frame clone of the collision grid.
      hitSnapshot=([x,y])=>{
        if(x<0||y<0||x>width||y>height||(camera.worldRay&&!camera.worldRay([x,y])))return null;
        const rows=cells.get(Math.floor(y/cellSize)*columns+Math.floor(x/cellSize))??[];
        const hit=row=>keys.has(row.key)&&x>=row.left&&x<=row.right&&y>=row.top&&y<=row.bottom&&inkDistance(row,x,y,keys.get(row.key))>=0;
        return (rows.find(row=>row.place&&hit(row))??rows.find(row=>!row.place&&hit(row)))?.ref??null;
      };
    }else hitSnapshot=()=>null;
    flushedRevision=layoutUploadRevision;flushedComplete=complete;
    if(pagesChanged||countChanged)syncLabelMemory();
    return complete;
  }
  function syncLabelMemory() {
    const next = new Set(activePages);
    for(const row of layoutCache?.renderRows??[])next.add(row.page);
    for (const key of desiredKeys) {const page = cachedRun(key)?.page; if (page)next.add(page);}
    for (const page of protectedPages)if (!next.has(page)){
      releasePendingBatch(page);
      pageLedger.protect(page, false);
    }
    for (const page of next)if (!protectedPages.has(page))pageLedger.protect(page, true);
    protectedPages = next;
    if (pageLedger.flush())ledgerChanged = true;
    const bytes = raster.width*raster.height*4+(probes?.reduce((sum, row) => sum+row.mask.byteLength, 0)??0)+metricsCache.size*224+
      candidateGroups.reduce((sum, group) => sum+group.rows.length*192+group.index.rows.length*160, 0)+placed.length*128+layoutCadence.retainedCount()*128;
    if (bytes!==metadataBytes) {metadataBytes = bytes; ledgerChanged = true; residency?.set(raster, {protected:true, extraBytes:bytes});}
  }
  function dispose() {
    disposed = true; cancelSdf(); sdfMemory?.clear(); sdfTasks.dispose(); desiredKeys.clear();
    for (const page of pages)disposePage(page);
    residency?.remove(raster); textureCopier.dispose(); pages.length = 0; cache.clear(); metricsCache.clear(); probes = null; maskOnlyKeys.clear();
    for (const group of candidateGroups) {group.source = null; group.rows = []; group.index = createGlobeLabelSpatialIndex([]);}
    placed = []; previous.clear(); activePages.clear(); lastCamera = null; layoutCache = null; layoutCadence.reset(); hitSnapshot = () => null;
    rasterOwner.reset();
  }
  function cacheStats() {
    return {detailScale:placed.reduce((n,row)=>Math.max(n,row.rasterScale??1),1),pages:pages.length, visiblePages:activePages.size, residentBytes:pageLedger.stats().bytes, pageLedger:pageLedger.stats(),
      batchCapacity:pages.reduce((sum, page) => sum+page.batches.reduce((n, batch) => n+batch.capacity, 0), 0),
      measuredTexts:metricsCache.size, ...counters, sdfWorker:{...sdfTasks.stats(), workerRaster:sdfTasks.fontRasterState(fontUrl)!==false, fallback:sdfRecovery.fallback, localFailures:sdfRecovery.localFailures, failed:!!sdfRecovery.error, pendingMaskBytes}, layout:{...layoutStats}};
  }
  return Object.freeze({setCandidateGroups,update,trim,trimNeeded,flushUploads,dispose,cancelPending,pause,suppress,restoreTextures,setPalette, sdfError:() => sdfRecovery.error, hitSnapshot:() => hitSnapshot, cacheStats,
    visibleCount:place=>placed.filter(row=>Boolean(row.place)===place&&visibleKeys.has(row.key)).length,
    drawCalls:() => [...activePages].reduce((count,page)=>count+page.batches.filter(batch=>batch.mesh.visible&&batch.count>0).length,0),atlasEntryCount:() => cache.size, hitTest:point => hitSnapshot(point)});
}
