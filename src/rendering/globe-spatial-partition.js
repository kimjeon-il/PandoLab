import { compactGlobeStrokeRange } from './globe-mesh.js';
// Shared display and picking hierarchy: preserve original primitive and owner order. Bounds are
// in the same Cartesian coordinates as the high/low shader attributes, so
// neither longitude wrapping nor pole-specific clipping is necessary.
const emptyBounds = () => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
const dot = (a, b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
function include(bounds, high, low, offset) {
  for (let axis = 0; axis<3; axis++) {
    const value = high[offset+axis]+low[offset+axis];
    if (value<bounds[axis])bounds[axis] = value;
    if (value>bounds[axis+3])bounds[axis+3] = value;
  }
}
function extend(bounds, other) {
  for (let axis = 0; axis<3; axis++) {
    bounds[axis] = Math.min(bounds[axis], other[axis]);
    bounds[axis+3] = Math.max(bounds[axis+3], other[axis+3]);
  }
}
function globeStrokeRange(packet, first, end) {
  return {count:end-first, points:packet.points, endpointIndices:packet.endpointIndices.subarray(first*2, end*2),
    ownerGroups:packet.ownerGroups.subarray(first, end),
    ...(packet.dashDistances?{dashDistances:packet.dashDistances.subarray(first*2,end*2)}:{})};
}

// The supporting corners depend only on the camera plane, not the box.
function support(vector){
  const [x,y,z]=vector;
  return {x,y,z,a:x>=0?3:0,b:y>=0?4:1,c:z>=0?5:2};
}
function maxDot(bounds,p,at){
  return p.x*bounds[at+p.a]+p.y*bounds[at+p.b]+p.z*bounds[at+p.c];
}
function minDot(bounds,p,at){
  return p.x*bounds[at+3-p.a]+p.y*bounds[at+5-p.b]+p.z*bounds[at+7-p.c];
}
function maxNormSquared(bounds,at=0){
  let sum=0;for(let axis=0;axis<3;axis++){const a=bounds[at+axis],b=bounds[at+axis+3];sum+=Math.max(a*a,b*b);}
  return sum;
}
function minNormSquared(bounds, at = 0) {
  const x=bounds[at]>0?bounds[at]:bounds[at+3]<0?bounds[at+3]:0;
  const y=bounds[at+1]>0?bounds[at+1]:bounds[at+4]<0?bounds[at+4]:0;
  const z=bounds[at+2]>0?bounds[at+2]:bounds[at+5]<0?bounds[at+5]:0;
  return x*x+y*y+z*z;
}

/** Conservative frustum and horizon planes for the actual shader camera.
  * Chord interiors and stroke-expanded endpoints are included. Never cull
  * simply because all individual vertices lie outside the viewport.
  */
function globeCullPlanes(frame,width,height,padding,horizonPadding) {
  const {eye,right,up,forward,focal,center}=frame,planes=[];
  const add=(axis,sign,slope)=>{
    const vector=axis.map((value,i)=>sign*value+slope*forward[i]);
    planes.push([vector,dot(vector,eye)]);
  };
  add(right,1,(center[0]+padding)/focal);
  add(right,-1,(width-center[0]+padding)/focal);
  add(up,1,(height-center[1]+padding)/focal);
  add(up,-1,(center[1]+padding)/focal);
  planes.push([forward,dot(forward,eye)]);
  const radius=Math.hypot(...eye),epsilon=2e-6*(1+radius);
  for(const plane of planes)plane[1]-=epsilon*Math.max(1,Math.hypot(...plane[0]));
  // For navigation reserves only, bound the change in eye · point as the
  // globe rotates. A rotation through angle a displaces the eye by the chord
  // 2|eye|sin(a/2); surface points have unit radius. Draw/pick queries and
  // required data always use the exact horizon.
  const angle=horizonPadding?Math.min(Math.PI/2,horizonPadding*(frame.distance??radius-1)/focal):0;
  return {eye,eyeSupport:support(eye),epsilon:epsilon+2*radius*Math.sin(angle/2),planes:planes.map(([normal,offset])=>({normal,offset,...support(normal)}))};
}
// Shared immutable camera planes; resource-local proofs never mutate the
// surface's culler or make a camera-dependent buffer. Compare against the
// current planes once they already exist, without reconstructing them.
const cullStates=new WeakMap(),frameCullStates=new WeakMap();
// Share immutable plane construction and pairwise deltas across the
// viewport planner, catalog proofs, labels and actual draw selections.
// Frame identity is immutable. The weak key owns a bounded padding cache.
function globeCullState(frame,width,height,padding,horizonPadding){
  let states=frameCullStates.get(frame);
  if(!states){states=new Map();frameCullStates.set(frame,states);}
  const key=width+'|'+height+'|'+padding+'|'+horizonPadding;
  let state=states.get(key);
  if(!state){
    state={frame,width,height,padding,horizonPadding,...globeCullPlanes(frame,width,height,padding,horizonPadding)};
    if(states.size>=24)states.delete(states.keys().next().value);
    states.set(key,state);
  }
  return state;
}
const l1=(a,b)=>Math.abs(a[0]-b[0])+Math.abs(a[1]-b[1])+Math.abs(a[2]-b[2]);
function sameCullFrame(a,b){
  return !!b&&a.frame===b.frame&&a.width===b.width&&a.height===b.height&&a.padding===b.padding&&a.horizonPadding===b.horizonPadding;
}
function cullDelta(from,to){
  const cached=to.deltas?.get(from);if(cached)return cached;
  let normal=0,offset=0;
  const normals=new Float64Array(from.planes.length),offsets=new Float64Array(from.planes.length);
  for(let i=0;i<from.planes.length;i++){
    normals[i]=l1(from.planes[i].normal,to.planes[i].normal);
    offsets[i]=Math.abs(from.planes[i].offset-to.planes[i].offset);
    normal=Math.max(normal,normals[i]);offset=Math.max(offset,offsets[i]);
  }
  const result={normal,offset,normals,offsets,eye:l1(from.eye,to.eye),epsilon:Math.abs(from.epsilon-to.epsilon)};
  (to.deltas??=new WeakMap()).set(from,result);return result;
}
function trackGlobeCuller(state,rootBounds=null){
  const {frame,width,height,padding,horizonPadding,eyeSupport,epsilon,planes}=state;
  // A small clearance at one viewport edge must not be compared to
  // unrelated motion of another plane. Keep separate rejecting witnesses
  // and successful containment/admission margins for every plane.
  const clearance=new Float64Array(planes.length+1).fill(Infinity);
  const margins=new Float64Array(clearance.length);
  let extent=0;
  const fixed=Boolean(rootBounds);
  if(fixed)for(const value of rootBounds)extent=Math.max(extent,Math.abs(value));
  function recordBounds(bounds,at){
    if(!fixed)for(let i=0;i<6;i++)extent=Math.max(extent,Math.abs(bounds[at+i]));
  }
  function acceptMargins(){
    for(let i=0;i<clearance.length;i++)clearance[i]=Math.min(clearance[i],margins[i]);
  }
  function test(bounds,at=0,horizon=minNormSquared(bounds,at)){
    recordBounds(bounds,at);
    let margin=maxDot(bounds,eyeSupport,at)-horizon+epsilon;
    if(margin<0){clearance[0]=Math.min(clearance[0],-margin);return false;}
    margins[0]=margin;
    for(let i=0;i<planes.length;i++){
      const plane=planes[i];
      margin=maxDot(bounds,plane,at)-plane.offset;
      if(margin<0){clearance[i+1]=Math.min(clearance[i+1],-margin);return false;}
      margins[i+1]=margin;
    }
    acceptMargins();return true;
  }
  test.contains=(bounds,at=0)=>{
    recordBounds(bounds,at);
    // Failed containment did not skip descendants; only a successful
    // containment needs a witness for each plane.
    let margin=minDot(bounds,eyeSupport,at)-maxNormSquared(bounds,at)+epsilon;
    if(margin<0)return false;
    margins[0]=margin;
    for(let i=0;i<planes.length;i++){
      const plane=planes[i];
      margin=minDot(bounds,plane,at)-plane.offset;
      if(margin<0)return false;
      margins[i+1]=margin;
    }
    acceptMargins();return true;
  };
  function stable(next){
    if(!next||next.padding!==padding||next.horizonPadding!==horizonPadding)return false;
    if(sameCullFrame(state,next))return true;
    const change=cullDelta(state,next);
    const valid=(delta,margin)=>Number.isFinite(delta)&&delta+1e-12<margin;
    if(!valid(extent*change.eye+change.epsilon,clearance[0]))return false;
    for(let i=0;i<planes.length;i++)if(!valid(extent*change.normals[i]+change.offsets[i],clearance[i+1]))return false;
    return true;
  }
  test.stableAgainst=next=>stable(cullStates.get(next));
  test.stableFor=(nextFrame,nextWidth,nextHeight)=>{
    if(nextFrame===frame&&nextWidth===width&&nextHeight===height)return true;
    return stable(globeCullState(nextFrame,nextWidth,nextHeight,padding,horizonPadding));
  };
  cullStates.set(test,state);return test;
}
export function createGlobeRangeCuller(frame,width,height,padding=0,{track=false,horizonPadding=0}={}){
  const state=globeCullState(frame,width,height,padding,horizonPadding);
  if(track)return trackGlobeCuller(state);
  const {eyeSupport,epsilon,planes}=state;
  const test=(bounds,at=0,horizon=minNormSquared(bounds,at))=>{
    if(maxDot(bounds,eyeSupport,at)<horizon-epsilon)return false;
    for(const plane of planes)if(maxDot(bounds,plane,at)<plane.offset)return false;
    return true;
  };
  test.contains=(bounds,at=0)=>{
    if(minDot(bounds,eyeSupport,at)<maxNormSquared(bounds,at)-epsilon)return false;
    for(const plane of planes)if(minDot(bounds,plane,at)<plane.offset)return false;
    return true;
  };
  test.track=rootBounds=>trackGlobeCuller(state,rootBounds);
  test.sameFrameAs=prior=>sameCullFrame(state,cullStates.get(prior));
  // Collect a new whole-batch proof only when the recent camera change is
  // small enough to make reuse likely. This affects CPU work only, never
  // the selected geometry, precision, padding or layer visibility.
  test.shouldTrack=prior=>{
    const from=cullStates.get(prior);if(!from)return true;
    if(from.padding!==padding||from.width!==width||from.height!==height)return false;
    const delta=cullDelta(from,state);
    const distance=frame.distance??Math.max(1e-6,Math.hypot(...state.eye)-1);
    return Math.max(delta.eye+delta.epsilon,delta.normal+delta.offset)*frame.focal/Math.max(1e-6,distance)<=1.5;
  };
  cullStates.set(test,state);return test;
}

// Sparse Morton octree. Leaf membership depends on exact Cartesian primitive
// centres, not their source order. Each node stores the union of the original
// vertex/endpoint bounds. The Morton permutation serves picking; the separate
// source-order hierarchy serves immutable GPU draw ranges.
const MORTON_DEPTH = 7, LEAF_SIZE = 128, STROKE_BATCH_SIZE = 250_000;
export function globePrimitiveBounds(packet, i, out) {
  for (let axis = 0; axis<3; axis++) {out[axis] = Infinity; out[axis+3] = -Infinity;}
  if (packet.indices) {
    for (let j = i*3; j<i*3+3; j++)include(out, packet.positions, packet.residuals, packet.indices[j]*3);
  }else {
    const points = packet.points;
    for (let side = 0; side<2; side++) {
      const offset = packet.endpointIndices[i*2+side]*6;
      for (let axis = 0; axis<3; axis++) {
        const value = points[offset+axis]+points[offset+axis+3];
        if (value<out[axis])out[axis] = value; if (value>out[axis+3])out[axis+3] = value;
      }
    }
  }
}
export function globePrimitiveOwner(packet, i) {
  return packet.indices?(packet.slots[packet.indices[i*3]]??-1):(packet.ownerGroups[i]??-1);
}
function mortonCode(bounds) {
  let x = 0, y = 0, z = 0;
  const scale = 2**MORTON_DEPTH/4;
  x = Math.max(0, Math.min(127, Math.floor((bounds[0]+bounds[3]+2)*scale)));
  y = Math.max(0, Math.min(127, Math.floor((bounds[1]+bounds[4]+2)*scale)));
  z = Math.max(0, Math.min(127, Math.floor((bounds[2]+bounds[5]+2)*scale)));
  let code = 0;
  for (let bit = MORTON_DEPTH-1; bit>=0; bit--)code = (code<<3)|(((x>>bit)&1)<<2)|(((y>>bit)&1)<<1)|((z>>bit)&1);
  return code;
}
// Shared offline and Worker spatial sort. Every primitive retains its
// source ID. Preserve painter order between distinct owner runs when
// rendering colors may differ (territories and lakes).
const GLOBE_DRAW_RANGE_POLICY=Object.freeze({maxPrimitives:512,minPrimitives:32,maxSpan:.025});
export const GLOBE_DRAW_GAP_POLICY=Object.freeze({mesh:1024,stroke:512,maxExtraRatio:1/4});

// Variable-length, source-contiguous leaves from the same bounds pass as
// Morton sorting. A small lower bound prevents fragmented/long primitives
// from creating one GPU view per primitive. Never split or reorder geometry.
function createDrawRangeBuilder({maxPrimitives=512,minPrimitives=32,maxSpan=.025}){
  const starts=[0],leafBounds=[],ownerOffsets=[0],ownerIds=[],owners=new Set();
  let first=0,bounds=emptyBounds();
  function close(end){
    leafBounds.push(bounds);starts.push(end);
    for(const owner of owners)ownerIds.push(owner);
    ownerOffsets.push(ownerIds.length);owners.clear();
    first=end;bounds=emptyBounds();
  }
  function add(id,primitive,packet){
    let span=0;
    for(let axis=0;axis<3;axis++)span=Math.max(span,Math.max(bounds[axis+3],primitive[axis+3])-Math.min(bounds[axis],primitive[axis]));
    if(id>first&&(id-first>=maxPrimitives||id-first>=minPrimitives&&span>maxSpan))close(id);
    extend(bounds,primitive);
    if(packet.indices){
      // A mixed-owner triangle can interpolate visible alpha. Include all
      // three vertex slots, not merely the first vertex's picking owner.
      for(let at=id*3;at<id*3+3;at++)owners.add(packet.slots[packet.indices[at]]??-1);
    }else owners.add(packet.ownerGroups[id]??-1);
  }
  function finish(count){
    close(count);
    const nodes=[],boxes=[];
    function node(first,end){
      const id=nodes.length/3,box=emptyBounds();nodes.push(first,end,0);boxes.push(0,0,0,0,0,0);
      if(end-first===1)extend(box,leafBounds[first]);
      else{
        const step=Math.ceil((end-first)/8);
        for(let at=first;at<end;at+=step)extend(box,node(at,Math.min(end,at+step)));
      }
      nodes[id*3+2]=nodes.length/3;
      for(let axis=0;axis<6;axis++)boxes[id*6+axis]=box[axis];
      return box;
    }
    node(0,leafBounds.length);
    return {starts:Uint32Array.from(starts),nodes:Uint32Array.from(nodes),bounds:Float64Array.from(boxes),
      ownerOffsets:Uint32Array.from(ownerOffsets),ownerIds:Int32Array.from(ownerIds)};
  }
  return {add,finish};
}
function sortGlobePrimitives(packet,count,drawPolicy=null) {
  const codes=new Uint32Array(count),scratch=emptyBounds();
  let order=new Uint32Array(count),temp=new Uint32Array(count);
  const draw=drawPolicy?createDrawRangeBuilder(drawPolicy):null;
  for(let i=0;i<count;i++){
    globePrimitiveBounds(packet,i,scratch);codes[i]=mortonCode(scratch);order[i]=i;
    draw?.add(i,scratch,packet);
  }
  // Stable linear-time radix sort of the spatial keys. Ties retain source order.
  for (let shift = 0; shift<21; shift+=7) {
    const offsets = new Uint32Array(128);
    for (const id of order)offsets[(codes[id]>>shift)&127]++;
    let sum = 0; for (let i = 0; i<128; i++) {const n = offsets[i]; offsets[i] = sum; sum+=n;}
    for (const id of order)temp[offsets[(codes[id]>>shift)&127]++] = id;
    [order, temp] = [temp, order];
  }

  return {codes,order,drawRanges:draw?.finish(count)??null};
}
export function globeSpatialPrimitiveOrder(packet, {preserveOwnerOrder = true, stableCells = false} = {}) {
  const count = packet.indices?packet.indices.length/3:packet.count;
  if (!count)return new Uint32Array();
  const {order,codes} = sortGlobePrimitives(packet, count);
  // Independent island and ring ordering must not change the transfer of
  // unchanged cells. The owner pass below still preserves painter order.
  if(stableCells){
    const xyz=packet.indices?packet.positions:packet.points;
    const key=i=>packet.indices?packet.indices[i*3]*3:packet.endpointIndices[i*2]*6;
    const compare=(a,b)=>{
      const u=key(a),v=key(b);
      return xyz[u]-xyz[v] || xyz[u+1]-xyz[v+1] || xyz[u+2]-xyz[v+2];
    };
    for(let first=0;first<count;){
      let end=first+1;
      while(end<count&&codes[order[first]]===codes[order[end]])end++;
      if(end-first>1)order.subarray(first,end).sort(compare);
      first=end;
    }
  }
  if (!preserveOwnerOrder)return order;
  const rank = new Uint32Array(count), result = new Uint32Array(count);
  for (let i = 0; i<count; i++) {rank[order[i]] = i; result[i] = i;}
  for (let first = 0; first<count;) {
    const owner = globePrimitiveOwner(packet, first); let end = first+1;
    while (end<count&&globePrimitiveOwner(packet, end)===owner)end++;
    if (end-first>1)result.subarray(first, end).sort((a, b) => rank[a]-rank[b]);
    first = end;
  }
  return result;
}
export function buildGlobeSpatialIndex(packet,{leafSize=LEAF_SIZE,drawPolicy=null}={}) {
  const count = packet.indices?packet.indices.length/3:packet.count;
  if (!count)return {count:0, leafCount:0, order:new Uint32Array(), bounds:new Float64Array(), nodes:new Uint32Array(), owners:new Int32Array(), rootBounds:null};
  const {codes,order,drawRanges}=sortGlobePrimitives(packet,count,drawPolicy),scratch=emptyBounds();
  const rows = [], boxes = [], owners = []; let leafCount = 0;
  function node(first, end, depth) {
    const index = owners.length;
    rows.push(first, end, 0); owners.push(-1); boxes.push(0, 0, 0, 0, 0, 0);
    const bounds = emptyBounds(); let owner = -2;
    const take = (childBounds, childOwner) => {extend(bounds, childBounds); owner = owner===-2?childOwner:owner===childOwner?owner:-1;};
    if ((depth>=3&&end-first<=leafSize)||end-first===1) {
      leafCount++;
      for (let i = first; i<end; i++) {const id = order[i]; globePrimitiveBounds(packet, id, scratch); take(scratch, globePrimitiveOwner(packet, id));}
    }else if (depth<MORTON_DEPTH) {
      const shift = (MORTON_DEPTH-depth-1)*3;
      for (let at = first; at<end;) {
        const octant = (codes[order[at]]>>shift)&7;
        let next = at+1; while (next<end&&((codes[order[next]]>>shift)&7)===octant)next++;
        const child = node(at, next, depth+1); take(child.bounds, child.owner); at = next;
      }
    }else {
      const middle = first+Math.floor((end-first)/2);
      const a = node(first, middle, depth+1), b = node(middle, end, depth+1);
      take(a.bounds, a.owner); take(b.bounds, b.owner);
    }
    rows[index*3+2] = owners.length; owners[index] = owner;
    for (let axis = 0; axis<6; axis++)boxes[index*6+axis] = bounds[axis];
    return {bounds, owner};
  }
  const root = node(0, count, 0);
  return {count, leafCount, order, bounds:Float64Array.from(boxes), nodes:Uint32Array.from(rows), owners:Int32Array.from(owners),rootBounds:root.bounds,drawRanges};
}

export function walkGlobeSpatialLeaves(index, admit, visit, ownerVisible = null) {
  const {nodes, bounds, owners} = index;
  for (let i = 0; i<owners.length;) {
    const at = i*3, escape = nodes[at+2], owner = owners[i];
    if ((ownerVisible&&owner>=0&&!ownerVisible(owner))||!admit(bounds, i*6)) {i = escape; continue;}
    if (escape===i+1&&visit(nodes[at], nodes[at+1], owner, i))return true;
    i++;
  }
  return false;
}
export function globeSpatialUnion(boundsList) {
  const bounds = emptyBounds(); let any = false;
  for (const row of boundsList)if (row) {extend(bounds, row); any = true;}
  return any?bounds:null;
}

/** Run in the packet Worker; GPU slices share the immutable point dictionary
  * unless it exceeds the portable texture cap. No separate pick-grid packet.
  */
export function prepareGlobeSpatialPacket(packet) {
  if (packet.indices) {
    const spatial=buildGlobeSpatialIndex(packet,{drawPolicy:GLOBE_DRAW_RANGE_POLICY});
    return {...packet, spatial, spatialBounds:spatial.rootBounds};
  }
  const parts = [], share = packet.points.length/6<=1_000_000,batchSize=STROKE_BATCH_SIZE;
  for (let first = 0; first<packet.count; first+=batchSize) {
    const end = Math.min(packet.count, first+batchSize);
    const part = share?globeStrokeRange(packet, first, end):compactGlobeStrokeRange(packet, first, end);
    parts.push({first, end, packet:part, index:buildGlobeSpatialIndex(part,{drawPolicy:GLOBE_DRAW_RANGE_POLICY})});
  }
  return {...packet, spatialParts:parts, spatialBounds:globeSpatialUnion(parts.map(row => row.index.rootBounds))};
}

// Starts include a sentinel at count. Each drawable view is anchored to
// one immutable leaf start; merged runs may extend across later leaves.
export const globeDrawRangeCount=index=>index.drawRanges?index.drawRanges.starts.length-1:Number(index.count>0);
export function globeDrawRangeStarts(index){return index.drawRanges?.starts??(index.count?Uint32Array.of(0,index.count):Uint32Array.of(0));}

// Reject entire invisible subtrees, then examine every intersecting leaf,
// including holes inside previously admitted coarse ranges. Output is in
// original source order, never a new primitive buffer.
export function appendGlobeVisibleDrawRanges(index,cull,out,offset=0,mask=null,firstNode=0,endNode=null){
  if(!index?.count||!index.rootBounds)return 0;
  const tree=index.drawRanges;
  let selected=0;
  function append(first,end){
    selected+=end-first;first+=offset;end+=offset;
    if(out.length&&out[out.length-1]===first)out[out.length-1]=end;else out.push(first,end);
  }
  if(!tree){
    if(cull(index.rootBounds)&&(!mask||(typeof mask==='function'?mask(0):mask[1]>mask[0])))append(0,index.count);
    return selected;
  }
  const {starts,nodes,bounds}=tree,callback=typeof mask==='function';
  for(let id=firstNode,stop=endNode??nodes.length/3;id<stop;){
    const at=id*3,first=nodes[at],end=nodes[at+1],escape=nodes[at+2];
    const allowed=mask&&!callback?mask[end]-mask[first]:end-first;
    if(!allowed||!cull(bounds,id*6)){id=escape;continue;}
    if(escape===id+1){if(!callback||mask(first))append(starts[first],starts[end]);}
    else if(!callback&&allowed===end-first&&cull.contains?.(bounds,id*6)){append(starts[first],starts[end]);id=escape;continue;}
    id++;
  }
  return selected;
}

// Merge short rejected gaps only when the estimated saved draw overhead
// justifies their primitive cost. A per-batch extra-work budget prevents
// a sparse view from turning into a large offscreen submission. Prefer the
// cheapest gaps if there is not enough allowance to merge all candidates.
export function mergeGlobeDrawGaps(ranges,maxGap,maxExtraRatio=GLOBE_DRAW_GAP_POLICY.maxExtraRatio,canMerge=null){
  let selected=0,eligiblePrimitives=0;
  for(let i=0;i<ranges.length;i+=2){
    selected+=ranges[i+1]-ranges[i];
    if(i){const gap=ranges[i]-ranges[i-1];if(gap<=maxGap&&(!canMerge||canMerge(ranges[i-1],ranges[i])))eligiblePrimitives+=gap;}
  }
  if(ranges.length<=2)return {submitted:selected,extra:0,savedDraws:0};
  let allowance=Math.max(0,Math.floor(selected*maxExtraRatio)),merge=null;
  if(eligiblePrimitives>allowance){
    const candidates=[];
    for(let i=2;i<ranges.length;i+=2){const gap=ranges[i]-ranges[i-1];if(gap<=maxGap&&(!canMerge||canMerge(ranges[i-1],ranges[i])))candidates.push({at:i,gap});}
    merge=new Set();candidates.sort((a,b)=>a.gap-b.gap||a.at-b.at);
    for(const row of candidates){if(row.gap>allowance)break;allowance-=row.gap;merge.add(row.at);}
  }
  let at=0,extra=0,savedDraws=0;
  for(let i=0;i<ranges.length;i+=2){
    const first=ranges[i],end=ranges[i+1],gap=at?first-ranges[at-1]:Infinity;
    if(at&&gap<=maxGap&&(!canMerge||canMerge(ranges[at-1],first))&&(!merge||merge.has(i))){ranges[at-1]=end;extra+=gap;savedDraws++;}
    else{ranges[at++]=first;ranges[at++]=end;}
  }
  ranges.length=at;return {submitted:selected+extra,extra,savedDraws};
}

// Prefix counts allow entire owner-hidden subtrees to be skipped, including
// at the horizon, without scanning owners or primitives on camera movement.
function globeDrawOwnerMask(index,visible){
  const tree=index.drawRanges;
  if(!tree?.ownerOffsets||!tree.ownerIds)return null; // unknown is visible
  const {starts,ownerOffsets,ownerIds}=tree,prefix=new Uint32Array(starts.length);
  for(let i=0;i<starts.length-1;i++){
    let allowed=0;
    for(let at=ownerOffsets[i];at<ownerOffsets[i+1];at++){
      const owner=ownerIds[at];
      if(owner<0||visible(owner)){allowed=1;break;}
    }
    prefix[i+1]=prefix[i]+allowed;
  }
  return prefix.at(-1)===starts.length-1?null:prefix;
}

// The owner-filter identity changes only if this resource's actual block
// membership changes, even if an unrelated owner's visibility was edited.
export function createGlobeDrawOwnerFilter(parts,visibility){
  let revision=-1,localRevision=-1,filter=null;
  const relevant=visibility?.slotRevision?new Set():null;
  if(relevant)for(const {index} of parts)for(const owner of index.drawRanges?.ownerIds??[])if(owner>=0)relevant.add(owner);
  return ()=>{
    if(!visibility)return null;
    const nextRevision=visibility.revision();
    if(nextRevision===revision)return filter;
    revision=nextRevision;
    if(relevant){
      let local=0;for(const owner of relevant)local=Math.max(local,visibility.slotRevision(owner));
      if(local===localRevision)return filter;
      localRevision=local;
    }
    const masks=parts.map(({index})=>globeDrawOwnerMask(index,visibility.visible));
    if(!masks.some(Boolean)){filter=null;return null;}
    const blocked=[];
    for(let p=0;p<parts.length;p++){
      const mask=masks[p];if(!mask)continue;
      const {index,offset=0}=parts[p],starts=globeDrawRangeStarts(index);
      for(let i=0;i<starts.length-1;i++)if(mask[i+1]===mask[i]){
        const first=starts[i]+offset,end=starts[i+1]+offset;
        if(blocked[blocked.length-1]===first)blocked[blocked.length-1]=end;else blocked.push(first,end);
      }
    }
    if(filter&&blocked.length===filter.blocked.length&&blocked.every((value,i)=>value===filter.blocked[i]))return filter;
    // Never bridge a completely hidden owner block, even when it is small.
    function canMerge(first,end){
      let lo=0,hi=blocked.length/2;
      while(lo<hi){const mid=(lo+hi)>>1;if(blocked[mid*2+1]<=first)lo=mid+1;else hi=mid;}
      return lo===blocked.length/2||blocked[lo*2]>=end;
    }
    filter={masks,blocked,canMerge};return filter;
  };
}

// Partition large immutable batches into at most eight source-contiguous
// proof regions. A single large hierarchy uses its existing root children;
// combined meshes group their existing parts without creating new geometry.
const DRAW_PROOF_MIN_RANGES=32,DRAW_PROOF_MAX_REGIONS=8;
function createDrawProofRegions(parts){
  const count=parts.reduce((n,{index})=>n+globeDrawRangeCount(index),0);
  if(count<DRAW_PROOF_MIN_RANGES)return [];
  const regions=[];
  const add=(segments,bounds)=>regions.push({segments,bounds,ranges:[],cull:null,tracker:null,filter:null,valid:false});
  if(parts.length===1){
    const tree=parts[0].index.drawRanges;
    if(!tree||tree.nodes[2]<=1)return [];
    // Root children are source ordered and cover all leaves. Do not split
    // further or retain a separate proof for every primitive/leaf.
    for(let id=1;id<tree.nodes[2];){
      const end=tree.nodes[id*3+2];
      add([{part:0,firstNode:id,endNode:end}],tree.bounds.subarray(id*6,id*6+6));
      id=end;
    }
    if(regions.length>DRAW_PROOF_MAX_REGIONS)return [];
  }else{
    const step=Math.ceil(parts.length/DRAW_PROOF_MAX_REGIONS);
    for(let first=0;first<parts.length;first+=step){
      const end=Math.min(parts.length,first+step),segments=[];
      for(let part=first;part<end;part++)segments.push({part});
      add(segments,globeSpatialUnion(parts.slice(first,end).map(row=>row.index.rootBounds)));
    }
  }
  return regions.length>1?regions:[];
}

// Cache the merged submission and independent unmerged regional proofs.
// On a boundary crossing, revisit only failed regions, then merge the
// complete source-ordered result using the existing hidden-owner policy.
export function createGlobeDrawSelection(parts,{visibility=null,maxGap=0,bounds=globeSpatialUnion(parts.map(row=>row.index.rootBounds))}={}){
  const ranges=[],scratch=[],readFilter=createGlobeDrawOwnerFilter(parts,visibility);
  const regions=createDrawProofRegions(parts);
  // Conservative bounded extra CPU metadata (region proof/camera references
  // and two JS number entries per original source range). No GPU copies.
  const cacheBytes=regions.length?regions.length*1024+parts.reduce((n,{index})=>n+16*globeDrawRangeCount(index),0):0;
  let priorFilter=null,priorEnabled=null,priorCull=null,tracker=null,result=null,gate=null;
  function reuse(activeRegions=0){
    result.reused=true;result.changed=false;
    result.reusedRegions=activeRegions;result.recomputedRegions=0;return result;
  }
  function appendRanges(source){
    for(let i=0;i<source.length;i+=2){
      if(scratch.length&&scratch[scratch.length-1]===source[i])scratch[scratch.length-1]=source[i+1];
      else scratch.push(source[i],source[i+1]);
    }
  }
  function rebuildRegion(region,cull,filter,track){
    region.tracker=track?cull.track?.(region.bounds)??null:null;
    const admit=region.tracker??cull;
    region.ranges.length=0;
    for(const {part,firstNode=0,endNode=null} of region.segments){
      const {index,offset=0}=parts[part];
      appendGlobeVisibleDrawRanges(index,admit,region.ranges,offset,filter?.masks[part]??null,firstNode,endNode);
    }
    region.cull=cull;region.filter=filter;region.valid=true;
  }
  function select(cull,enabled=true,externalFilter=null){
    const filter=externalFilter??readFilter();
    const sameInput=result&&enabled===priorEnabled&&filter===priorFilter;
    if(sameInput&&(!enabled||cull.sameFrameAs?.(priorCull)||!regions.length&&tracker?.stableAgainst(cull)))
      return reuse(result.activeRegions);
    const track=enabled&&(!cull.shouldTrack||cull.shouldTrack(priorCull));
    let reusedRegions=0,recomputedRegions=0,activeRegions=0;
    scratch.length=0;
    if(regions.length){
      // Keep the original batch/root rejection as a cheap independent
      // gate. If it fails, no child can be submitted.
      const priorGate=gate?.accepted;
      if(enabled&&bounds){
        if(!gate||!(cull.sameFrameAs?.(gate.cull)||gate.tracker?.stableAgainst(cull))){
          const proof=track?cull.track?.(bounds)??null:null;
          gate={cull,tracker:proof,accepted:(proof??cull)(bounds)};
        }
        if(gate.accepted){
          activeRegions=regions.length;
          for(const region of regions){
            if(region.valid&&region.filter===filter&&
              (cull.sameFrameAs?.(region.cull)||region.tracker?.stableAgainst(cull)))reusedRegions++;
            else{rebuildRegion(region,cull,filter,track);recomputedRegions++;}
          }
          if(sameInput&&priorGate===true&&!recomputedRegions){priorCull=cull;return reuse(activeRegions);}
          for(const region of regions)appendRanges(region.ranges);
        }else if(sameInput&&priorGate===false){priorCull=cull;return reuse();}
      }
    }else{
      tracker=track?cull.track?.(bounds)??null:null;
      const admit=tracker??cull;
      if(enabled&&bounds&&(parts.length===1||admit(bounds))){
        for(let i=0;i<parts.length;i++){
          const {index,offset=0}=parts[i];
          appendGlobeVisibleDrawRanges(index,admit,scratch,offset,filter?.masks[i]??null);
        }
      }
    }
    const merged=mergeGlobeDrawGaps(scratch,maxGap,GLOBE_DRAW_GAP_POLICY.maxExtraRatio,filter?.canMerge);
    const changed=!result||ranges.length!==scratch.length||scratch.some((value,i)=>ranges[i]!==value);
    if(changed){ranges.length=0;for(const value of scratch)ranges.push(value);}
    priorFilter=filter;priorEnabled=enabled;priorCull=cull;
    result={ranges,...merged,reused:false,changed,reusedRegions,recomputedRegions,activeRegions};
    return result;
  }
  return {select,cacheBytes};
}
