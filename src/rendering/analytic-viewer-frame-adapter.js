import {queryVectorWorld} from './analytic-vector-world.js';
import {atlasSupportsDay} from './analytic-display-atlas.js';
import {selectionMembership} from './analytic-selection-boundary.js';
// Exact sample renderer bridge: production shell supplies camera/input, source
// metadata, labels and the same map presentation session. No triangle packets.
import {resourceUpdate} from '../runtime/resource-dependency-policy.js';
const fail=m=>{throw Error('Analytic viewer: '+m)};
const abort=()=>new DOMException('Analytic frame superseded','AbortError');
const rgba=v=>{if(!Array.isArray(v)||v.length!==4||v.some(n=>!Number.isInteger(n)||n<0||n>255))fail('invalid paint');return v;};
const hex=/^[a-f0-9]{64}$/;
const asDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d);
const map=v=>v instanceof Map?new Map(v):new Map(Object.entries(v??{}));
const copy=v=>Object.freeze({...v,rgba:v.rgba&&Object.freeze([...v.rgba]),stripeRGBA:v.stripeRGBA&&Object.freeze([...v.stripeRGBA])});
const clamp=n=>Math.max(0,Math.min(255,Math.round(n)));
const toLinear=n=>{n/=255;return n<=.04045?n/12.92:((n+.055)/1.055)**2.4};
const toSRGB=n=>clamp(255*(n<=.0031308?12.92*n:1.055*n**(1/2.4)-.055));
const blend=(a,b,t)=>[...a.slice(0,3).map((n,i)=>toSRGB(toLinear(n)*(1-t)+toLinear(b[i])*t)),255];
const smooth=(a,b,x)=>{const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t)};
const sameArray=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>v===b[i]);
const insets=v=>Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(v?.[k]??0)]));
function frameKey(c){const {view}=c.camera;return JSON.stringify([c.sourceDigest,c.day,c.generation,c.contextRevision,c.width,c.height,c.viewportWidth,c.viewportHeight,insets(c.safeInsets),view.center,view.zoom,view.bearing??0,view.pitch??0,view.roll??0]);}
function validContext(c){if(!hex.test(c?.sourceDigest)||!asDate(c.day)||!Number.isSafeInteger(c.generation)||!Number.isSafeInteger(c.contextRevision)||!c.camera?.view||typeof c.camera.screenToGeo!=='function'||![c.width,c.height].every(n=>Number.isSafeInteger(n)&&n>0)||![c.viewportWidth,c.viewportHeight,c.dpr].every(n=>Number.isFinite(n)&&n>0)||!Number.isSafeInteger(c.style?.revision))fail('invalid frame context');}
const immutableStyles=new WeakSet();
function frozenStyle(s){
 if(immutableStyles.has(s))return s;
 const country=new Map([...map(s.country)].map(([k,v])=>[k,copy(v)])),water=new Map([...map(s.water)].map(([k,v])=>[k,copy(v)]));
 const result=Object.freeze({...s,country,water,...s.borderOwnerRoles instanceof Map?{borderOwnerRoles:new Map(s.borderOwnerRoles)}:{},backgroundRGBA:Object.freeze([...rgba(s.backgroundRGBA)]),oceanRGBA:Object.freeze([...rgba(s.oceanRGBA)]),landRGBA:Object.freeze([...rgba(s.landRGBA)]),borderRGBA:Object.freeze([...rgba(s.borderRGBA??s.landRGBA)])});immutableStyles.add(result);return result;
}
// Role maps contain primitive identity/code pairs. Stroke rows contain
// explicit paint/shape fields, including the source-stroke dash array; do
// not treat an outline-width-only comparison as full visual equivalence.
function samePaintRoleMap(a,b){if(!(b instanceof Map)||a.size!==b.size)return false;for(const [k,v]of a)if((v!==null&&typeof v==='object')||!b.has(k)||!Object.is(v,b.get(k)))return false;return true;}
function samePaintRoleStyles(a,b){
 if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;
 for(let i=0;i<a.length;i++){
  if(Object.hasOwn(a,i)!==Object.hasOwn(b,i))return false;
  if(!Object.hasOwn(a,i))continue;
  const x=a[i],y=b[i];if(x==null||y==null){if(x!==y)return false;continue;}
  const keys=Object.keys(x);if(keys.length!==Object.keys(y).length)return false;
  for(const k of keys){
   if(!Object.hasOwn(y,k))return false;
   if(k==='dash'&&Array.isArray(x[k])&&Array.isArray(y[k])){if(!sameArray(x[k],y[k]))return false;}
   else if((x[k]!==null&&typeof x[k]==='object')||(y[k]!==null&&typeof y[k]==='object')||!Object.is(x[k],y[k]))return false;
  }
 }
 return true;
}
function copyPaintRoleStyles(rows){
 return Array.isArray(rows)?Object.freeze(rows.map(row=>row==null?row:Object.freeze({...row,...Array.isArray(row.dash)?{dash:Object.freeze([...row.dash])}:{}}))):rows;
}
// Map palette has a small explicit value contract. Compare every known
// field, including label colors, the full stroke shape, and border RGB.
// Unknown nested objects fail closed rather than becoming cache aliases.
function samePaletteRecord(a,b,compare){if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&compare(a[k],b[k],k));}
const samePaletteScalar=(a,b)=>(a===null||typeof a!=='object')&&(b===null||typeof b!=='object')&&Object.is(a,b);
function samePaintPalette(a,b){return samePaletteRecord(a,b,(x,y,k)=>{
 if(k==='labels')return samePaletteRecord(x,y,samePaletteScalar);
 if(k==='strokes')return samePaletteRecord(x,y,(row,other)=>samePaintRoleStyles([row],[other]));
 if(k==='borderGpu')return sameArray(x,y);
 return samePaletteScalar(x,y);
});}
function copyPaintPalette(p){return Object.freeze({...p,
 ...Array.isArray(p.borderGpu)?{borderGpu:Object.freeze([...p.borderGpu])}:{},
 ...p.labels&&typeof p.labels==='object'?{labels:Object.freeze({...p.labels})}:{},
 ...p.strokes&&typeof p.strokes==='object'?{strokes:Object.freeze(Object.fromEntries(Object.entries(p.strokes).map(([key,row])=>[key,copyPaintRoleStyles([row])[0]])))}:{}
});}
// The real globe paint state remains authoritative. THREE.Color's exact
// color parser and linear/sRGB conversion reproduce old fill/highlights.
export function createAnalyticPaintPort(THREE,{refs,readPalette}){
 const country=new Map();let palette=copyPaintPalette(readPalette()),borderRoles=new Map(),roleStyles={},waterRoles=new Map(),hydroRoles=new Map(),layers={lakes:true,borders:true},revision=0,snapshotCache=null;
 const convert=(color,highlight,tint)=>{const c=new THREE.Color(color??palette.defaultLand);if(tint&&color)c.convertLinearToSRGB().lerp(new THREE.Color(palette.defaultLand).convertLinearToSRGB(),.25).convertSRGBToLinear();if(highlight?.alpha>0)c.lerp(new THREE.Color(highlight.color),highlight.alpha);c.convertLinearToSRGB();return [clamp(c.r*255),clamp(c.g*255),clamp(c.b*255),255]};
 const css=color=>convert(color,null,false);
 return Object.freeze({
  setCountryPaint(rows){for(const [slot,p]of rows){const id=refs[slot]?.id;if(id===undefined)fail('unknown country paint slot');country.set(id,copy({visible:p.visible===true,rgba:convert(p.color,p.highlight,true),stripeRGBA:p.stripeColor?convert(p.stripeColor,p.highlight,false):null,ownerId:p.ownerId,regionIds:p.regionIds&&Object.freeze([...p.regionIds])}));}revision++;},
  setPalette(p){if(samePaintPalette(palette,p))return false;palette=copyPaintPalette(p);revision++;return true;},
  setBorderRoles(r,s){const sameRoles=samePaintRoleMap(borderRoles,r),sameStyles=samePaintRoleStyles(roleStyles,s);if(sameRoles&&sameStyles)return;if(!sameRoles)borderRoles=new Map(r);if(!sameStyles)roleStyles=copyPaintRoleStyles(s);revision++;},
  setHydroPaint(h,w,s){const sameHydro=samePaintRoleMap(hydroRoles,h),sameWater=samePaintRoleMap(waterRoles,w),sameStyles=samePaintRoleStyles(roleStyles,s);if(sameHydro&&sameWater&&sameStyles)return;if(!sameHydro)hydroRoles=new Map(h);if(!sameWater)waterRoles=new Map(w);if(!sameStyles)roleStyles=copyPaintRoleStyles(s);revision++;},
  setLayerVisibility(k,v){const visible=Boolean(v);if(layers[k]===visible)return;layers={...layers,[k]:visible};revision++;},
  snapshot({waterPaint=new Map(),borderRGBA=css(palette.border??palette.defaultLand),stableWaterPaint=false}={}){if(stableWaterPaint&&snapshotCache?.revision===revision&&snapshotCache.waterPaint===waterPaint&&sameArray(snapshotCache.borderRGBA,borderRGBA))return snapshotCache.value;const value=frozenStyle({revision,country,water:waterPaint,backgroundRGBA:css(palette.background),oceanRGBA:css(palette.ocean),landRGBA:css(palette.defaultLand),borderRGBA,borders:layers.borders,lakes:layers.lakes,borderRoles:new Map(borderRoles),waterRoles:new Map(waterRoles),hydroRoles:new Map(hydroRoles),roleStyles,strokeStyles:Object.fromEntries(Object.entries(palette.strokes??{}).map(([key,value])=>[key,{...value,rgba:css(value.color??palette.border)}])),strokeRoleStyles:roleStyles.map?.(value=>value?{...value,rgba:css(value.color??palette.border)}:null)??[],borderOwnerRoles:new Map([...borderRoles].map(([slot,code])=>[refs[slot]?.id,code]))});if(stableWaterPaint)snapshotCache={revision,waterPaint,borderRGBA,value};return value;},
  reset(){country.clear();borderRoles.clear();waterRoles.clear();hydroRoles.clear();revision++},
 });
}
function validateTerritory(frame,c){if(frame.status!=='ready')return false;if(frame.day!==c.day||frame.sourceDigest!==c.sourceDigest||frame.width!==c.width||frame.height!==c.height||frame.viewportWidth!==c.viewportWidth||frame.viewportHeight!==c.viewportHeight||JSON.stringify(insets(frame.safeInsets))!==JSON.stringify(insets(c.safeInsets))||!(frame.slots instanceof Uint32Array)||frame.slots.length!==c.width*c.height||!Array.isArray(frame.samples)||!Array.isArray(frame.histories)||frame.rootDepth!==undefined&&(!Number.isInteger(frame.rootDepth)||frame.rootDepth< -4||frame.rootDepth>0))fail('territorial frame identity mismatch');const histories=new Map();for(const [id,rows]of frame.histories){if(histories.has(id)||!Number.isSafeInteger(id)||rows.length!==1||rows[0].from!==c.day||rows[0].to!==c.day||!Array.isArray(rows[0].ids)||new Set(rows[0].ids).size!==rows[0].ids.length||rows[0].ids.some(i=>typeof i!=='string'))fail('invalid exact ownership');histories.set(id,rows[0].ids);}
 for(const s of frame.samples){if(!['outside','face','boundary'].includes(s.kind)||!Array.isArray(s.faces)||new Set(s.faces).size!==s.faces.length||s.faces.some(f=>!histories.has(f))||s.kind==='face'&&s.face!==0&&!s.faces.includes(s.face))fail('invalid territorial sample');}
 for(const slot of frame.slots)if(slot>=frame.samples.length)fail('territorial sample slot out of range');return histories;}
function validatePhysical(p,c){if(p?.status!=='ready'||p.day!==c.day||p.sourceDigest!==c.sourceDigest||p.poseKey!==frameKey(c)||!(p.slots instanceof Uint32Array)||p.slots.length!==c.width*c.height||!Array.isArray(p.samples)||typeof p.pick!=='function')fail('physical layer not admitted');for(const s of p.samples){if(typeof s.land!=='boolean'||!Array.isArray(s.waters)||s.waters.some(x=>typeof x!=='string')||new Set(s.waters).size!==s.waters.length)fail('invalid physical sample');}for(const k of p.slots)if(k>=p.samples.length)fail('physical sample slot out of range');}
function ownerRows(sample,histories,style){const rows=sample.faces.map(face=>({face,ids:(histories.get(face)??[]).filter(id=>{if(!style.country.has(id))fail('unadmitted territorial paint identity '+id);return style.country.get(id).visible===true;})})).filter(r=>r.ids.length);rows.sort((a,b)=>b.ids.length-a.ids.length||a.face-b.face);const prefer=rows.find(r=>r.face===sample.face),chosen=prefer??rows[0];if(sample.kind!=='boundary'&&!prefer&&chosen&&rows.some(r=>!r.ids.every((id,i)=>id===chosen.ids[i])))fail('ambiguous active territorial ownership');const owner=chosen?.ids.at(-1)??null,chain=chosen?histories.get(chosen.face):null;
 const matches=style.country.get(owner)?.regionIds?.filter(id=>chain.includes(id));
 if(matches?.length>1)fail('conflicting regional owners on the same face');
 return{owner,region:matches?.[0],root:chosen?.ids[0],owners:[...new Set(rows.flatMap(r=>[...r.ids].reverse()))]};}
function facePaint(own,style){
 const paint=style.country.get(own.owner);
 return own.region?{...paint,rgba:style.country.get(own.region).rgba}:paint;
}
function waterPaint(physical,style){for(const id of [...physical.waters].reverse()){const p=style.water.get(id);if(p?.visible&&(!p.builtin||style.lakes!==false))return p;}return null;}
// Source-sample palettes are indexed by the immutable geographic atlas, not
// by screen pixels. Preserve the same hierarchy and lake/occupation paint.
export function composeAtlasPalette(atlas,histories,style,territoryPalette){
 const t=atlas.territory.length,p=atlas.physical.length,out=new Uint8Array((t*2+p*2)*4);
 const put=(i,value)=>{if(value)out.set(rgba(value),i*4);};
 // The accepted frame may still be displayed while this one is staged.
 if(territoryPalette)out.set(territoryPalette.subarray(0,t*8));
 else for(let i=0;i<t;i++){const own=ownerRows(atlas.territory[i],histories,style),paint=facePaint(own,style);if(paint){put(i,paint.rgba);put(t+i,paint.stripeRGBA);}}
 for(let i=0;i<p;i++){const sample=atlas.physical[i];put(2*t+i,sample.land?style.landRGBA:style.oceanRGBA);put(2*t+p+i,waterPaint(sample,style)?.rgba);}
 return out;
}
export function composeAtlasOwnerMeta(atlas,histories,style){
 const ids=new Map([...style.country.keys()].map((id,i)=>[id,i+1])),t=atlas.territory.length,meta=new Uint8Array(t*4),roles=selectionMembership(atlas,histories,style.borderOwnerRoles);
 // The border texture distinguishes adjacent regions of the same administration.
 // Picking and details retain the original object identities.
 const regions=new Map();
 let last=ids.size;
 for(let i=0;i<t;i++){
  const own=ownerRows(atlas.territory[i],histories,style),id=own.owner;
  if(!id)continue;
  let owner=ids.get(id);
  if(own.region){
   if(!regions.has(id))regions.set(id,new Map());
   const byRegion=regions.get(id);
   if(!byRegion.has(own.region))byRegion.set(own.region,++last);
   owner=byRegion.get(own.region);
  }
  const rootId=own.region??own.root,root=ids.get(rootId);
  if(owner>65535||root>65535)fail('atlas owner encoding overflow');
  meta.set([owner&255,owner>>8,root&255,root>>8],i*4);
 }
 return {meta,roles};
}
function validateGpuAtlas(g,physical,c){const a=g?.atlas;if(!a||!atlasSupportsDay(a,c.day)||a.sourceDigest!==c.sourceDigest||(g.vector?(!(a.rows instanceof Float32Array)&&!((a.pagedRows?.roots instanceof Float32Array||a.pagedRows?.roots instanceof Int32Array)&&typeof a.pagedRows.rowAt==='function'))||a.rootCount!==4050:!(a.ti instanceof Uint16Array)||!(a.pi instanceof Uint16Array)||a.ti.length!==a.w*a.h||a.pi.length!==a.ti.length)||!(g.histories instanceof Map)||!Array.isArray(a.territory)||!Array.isArray(a.physical)||physical?.status!=='ready'||physical.day!==c.day||physical.sourceDigest!==c.sourceDigest||physical.poseKey!==frameKey(c)||(!g.vector&&typeof physical.pick!=='function'))fail('GPU atlas frame identity mismatch');}
export function composeAnalyticFrame(territory,physical,histories,c,stroke){validatePhysical(physical,c);const style=c.style,colors=territory.samples.map(s=>ownerRows(s,histories,style)),out=new Uint8Array(c.width*c.height*4);if(stroke!==null&&(!(stroke instanceof Uint8Array)||stroke.length!==out.length))fail('invalid aligned source strokes');
 for(let i=0;i<territory.slots.length;i++){const s=territory.samples[territory.slots[i]],p=physical.samples[physical.slots[i]],own=colors[territory.slots[i]],paint=facePaint(own,style);let color=s.kind==='outside'?style.backgroundRGBA:p.land?style.landRGBA:style.oceanRGBA;
  if(s.kind!=='outside'&&paint){color=rgba(paint.rgba);if(paint.stripeRGBA){const x=(i%c.width+.5)*c.viewportWidth/c.width,y=c.viewportHeight-(Math.floor(i/c.width)+.5)*c.viewportHeight/c.height,u=(x-y)*.70710678,d=Math.abs(((u%9)+9)%9-4.5),aa=.5/c.dpr;color=blend(rgba(paint.stripeRGBA),color,smooth(1.3-aa,1.3+aa,d));}}
  const water=s.kind==='outside'?null:waterPaint(p,style);if(water)color=rgba(water.rgba);
  if(s.kind!=='outside'&&stroke&&stroke[i*4+3])color=blend(color,stroke.subarray(i*4,i*4+4),stroke[i*4+3]/255);
  out.set(color,i*4);
 }return out;}
// Fill colors and encoded ownership are separate GPU resources. They
// share the same admitted source histories and visible owner selection,
// but a color/water refresh cannot change owner IDs or border-role bytes.
const samePaintRGBA=(a,b)=>a===b||sameArray(a,b);
function samePaintRows(a,b,compare){if(a===b)return true;if(a.size!==b.size)return false;for(const [id,row]of a){if(!b.has(id)||!compare(row,b.get(id)))return false;}return true;}
function sameCountryVisibility(a,b){return samePaintRows(a,b,(x,y)=>Object.is(x.visible,y.visible)&&(x.regionIds===y.regionIds||sameArray(x.regionIds,y.regionIds)));}
function sameCountryOrder(a,b){if(a===b)return true;if(a.size!==b.size)return false;const keys=b.keys();for(const id of a.keys())if(!Object.is(id,keys.next().value))return false;return true;}
function sameOwnerRoles(a,b){return a===b||a instanceof Map&&b instanceof Map&&samePaintRoleMap(a,b);}
function sameCountryColors(a,b){return samePaintRows(a,b,(x,y)=>samePaintRGBA(x.rgba,y.rgba)&&samePaintRGBA(x.stripeRGBA,y.stripeRGBA));}
function sameWaterColors(a,b){return samePaintRows(a,b,(x,y)=>Object.is(x.visible,y.visible)&&Object.is(x.builtin,y.builtin)&&samePaintRGBA(x.rgba,y.rgba));}
// openTerritory creates one admitted day/source RPC session. Keep the displayed
// session alive while a different day's work is pending, so an accepted click
// cannot be redirected to a newer worker epoch. At most 2 admitted sessions.
export function createAnalyticViewerFrameAdapter({openTerritory,preparePhysical,prepareStrokes,prepareLabels,prepareAtlas=async()=>null,prepareDetailAtlas=async()=>null,preferGpuAtlas=false,submit,preserve,onHold=()=>{},onAccepted=()=>{},invalidate=()=>{},refForId,admitHydro=async ids=>ids.map(id=>({id,domain:'hydro',type:'lake'})),readContext,presentation}){
 for(const f of [openTerritory,preparePhysical,prepareStrokes,prepareLabels,submit,preserve,refForId,readContext])if(typeof f!=='function')fail('required production port unavailable');
 let accepted=null,pending=null,ready=null,staged=null,desired=null,sequence=0,revision=0,disposed=false,held=false;const sessions=new Map();let baseGpu=null,detailGpu=null,detailJob=null,detailRequested=null,detailRevision=0,exactRequested=null,detailRetryTimer=null,detailFailures=0,detailFailurePose=null;
 const gpuPaintCache=new WeakMap();
 function gpuPaint(atlas,histories,style){
  const hit=gpuPaintCache.get(atlas),old=hit?.style,sameHistory=hit?.histories===histories;
  if(sameHistory&&old===style)return hit.paint;
  const sameVisibility=sameHistory&&sameCountryVisibility(old.country,style.country);
  const keepTerritory=sameVisibility&&sameCountryColors(old.country,style.country);
  const keepPalette=keepTerritory&&old.lakes===style.lakes&&sameWaterColors(old.water,style.water)&&samePaintRGBA(old.oceanRGBA,style.oceanRGBA)&&samePaintRGBA(old.landRGBA,style.landRGBA);
  // The ordered global country keys define owner encodings even for hidden
  // entries. Preserve that order and the exact border role values.
  const keepOwners=sameVisibility&&sameCountryOrder(old.country,style.country)&&sameOwnerRoles(old.borderOwnerRoles,style.borderOwnerRoles);
  const palette=keepPalette?hit.paint.palette:composeAtlasPalette(atlas,histories,style,keepTerritory?hit.paint.palette:null);
  const paint=keepPalette&&keepOwners?hit.paint:{palette,ownerMeta:keepOwners?hit.paint.ownerMeta:composeAtlasOwnerMeta(atlas,histories,style)};
  gpuPaintCache.set(atlas,{histories,style,paint});return paint;
 }
 function stopUnused(){for(const [k,s]of sessions)if(s!==accepted?.session&&s!==ready?.session&&s!==staged?.session&&s!==pending?.session){sessions.delete(k);s.dispose?.();}}
 function cancel(){sequence++;pending?.controller.abort();pending=null;ready=null;staged=null;stopUnused();}
 function covers(atlas,c){
  if(!atlas.coverage)return true;
  const [,south,,north]=c.camera.geographicBounds();
  return atlas.coverage[0]<=south&&north<=atlas.coverage[1];
 }
 function sameSource(a,b){return a&&b&&a.sourceDigest===b.sourceDigest&&a.day===b.day&&a.generation===b.generation&&a.contextRevision===b.contextRevision;}
 function resetDetailRetry(){if(detailRetryTimer!==null)clearTimeout(detailRetryTimer);detailRetryTimer=null;detailFailures=0;detailFailurePose=null;}
 function retry(){resetDetailRetry();held=false;cancel();exactRequested=null;detailRequested=null;detailJob?.controller.abort();detailJob=null;invalidate('analytic-retry');}
 function renderFrame(frame){if(disposed)return{deferred:true};const context=readContext(frame);if(!context)return{deferred:true};validContext(context);const c={...context,style:frozenStyle(context.style)},poseKey=frameKey(c),key=JSON.stringify([poseKey,c.style.revision,c.labelRevision??0,c.physicalRevision??0,c.strokeRevision??0,!!c.moving,!!c.fastPaint]);desired={...c,key};const done=()=>{presentation?.markTemporalFrame(frame);return {succeeded:true,deferred:false,presentationReady:true,frameId:frame.frameId,viewRevision:frame.viewRevision,projectionRevision:frame.projectionRevision}};
  if(staged?.key===key||ready?.key===key){staged=ready??staged;ready=null;staged.frame=frame;return done();}
  const matched=preferGpuAtlas&&baseGpu&&baseGpu.context.generation===c.generation&&baseGpu.context.contextRevision===c.contextRevision&&baseGpu.context.day===c.day&&baseGpu.context.sourceDigest===c.sourceDigest&&atlasSupportsDay(baseGpu.gpuAtlas.atlas,c.day)&&covers(baseGpu.gpuAtlas.atlas,c);
  if(!matched&&baseGpu){resetDetailRetry();baseGpu=null;detailGpu=null;detailJob?.controller.abort();detailJob=null;detailRequested=null;detailRevision=0;exactRequested=null;}
  if(matched){
    if(detailFailurePose!==null&&detailFailurePose!==poseKey)resetDetailRetry();
    if(!baseGpu.gpuAtlas.vector&&!c.moving&&detailRequested!==poseKey){detailRequested=poseKey;detailJob?.controller.abort();const controller=new AbortController(),job={controller,poseKey};detailJob=job;const retryDetail=()=>{if(disposed||detailJob!==job||controller.signal.aborted)return;if(detailFailurePose!==poseKey){resetDetailRetry();detailFailurePose=poseKey;}if(detailFailures>=3)return;const wait=500*2**detailFailures++;detailRetryTimer=setTimeout(()=>{detailRetryTimer=null;if(disposed||!desired||frameKey(desired)!==poseKey)return;detailRequested=null;invalidate('analytic-detail-retry');},wait);};Promise.resolve().then(()=>prepareDetailAtlas(c,{poseKey,signal:controller.signal,base:baseGpu.gpuAtlas})).then(d=>{if(disposed||detailJob!==job||controller.signal.aborted||!d)return;detailGpu=d;detailRevision++;resetDetailRetry();invalidate('analytic-detail-ready');}).catch(e=>{if(!controller.signal.aborted){globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('detail unavailable: '+e.message);retryDetail();}}).finally(()=>{if(detailJob===job)detailJob=null;});}
    const density=512*2**c.camera.view.zoom/360*c.dpr,exactNeeded=!baseGpu.gpuAtlas.vector&&!c.moving&&density>64*1.5&&c.width*c.height<=1048576;
    if(exactNeeded&&exactRequested!==key){exactRequested=key;startFrame(true);}else if(c.moving&&pending?.exact){cancel();exactRequested=null;}
    if(accepted?.key===key&&!accepted.gpuAtlas&&!c.moving){staged={...accepted,frame,reused:true};return done();}
    if(accepted?.key===key&&accepted.detailRevision===detailRevision){staged={...accepted,frame,reused:true};return done();}
    const labels=prepareLabels(c,{poseKey});if(labels?.status==='ready'&&labels.poseKey===poseKey&&typeof labels.hit==='function'){
      const g=detailGpu??baseGpu.gpuAtlas,physical={...baseGpu.physical,poseKey};const {atlas,histories}=g;staged={...baseGpu,key,poseKey,context:c,physical,labels,frame,detailRevision,gpuAtlas:{...g,atlas,histories,...gpuPaint(atlas,histories,c.style)}};return done();}
  }
  if(accepted?.key===key){staged={...accepted,frame,reused:true};return done();}
  const preserveNavigationFlight=preferGpuAtlas&&accepted?.gpuAtlas?.vector&&pending&&!pending.exact&&sameSource(pending.context,c);
  if(!pending||pending.key!==key&&!preserveNavigationFlight)startFrame(false);
  return{deferred:true};
  function startFrame(exact){if(pending?.key===key&&pending.exact===exact)return;cancel();const token=++sequence,controller=new AbortController(),job={key,poseKey,context:c,controller,session:null,exact};pending=job;const live=()=>!disposed&&token===sequence&&pending===job&&!controller.signal.aborted;const signal=controller.signal;
   (async()=>{try{globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('territory open: '+c.day+' zoom '+c.camera.view.zoom);const sessionKey=JSON.stringify([c.sourceDigest,c.day,c.generation]);let session=sessions.get(sessionKey);if(!session){session=await openTerritory(c,{signal});if(!live()){session.dispose?.();return;}if(session?.day!==c.day||session?.sourceDigest!==c.sourceDigest||typeof session.prepare!=='function'||typeof session.pick!=='function')fail('unverified territory session');sessions.set(sessionKey,session);}job.session=session;stopUnused();
     const previous=accepted?.poseKey===poseKey&&accepted.session===session&&!accepted.atlas?accepted:null;
     // Exact samples depend on the session and raster pose. Labels are composited separately.
     const dependencies=ctx=>({source:ctx.sourceDigest,content:ctx.day,context:null,
      preparation:JSON.stringify([poseKey,ctx.style.revision,ctx.physicalRevision??0,ctx.strokeRevision??0]),
      presentation:String(ctx.labelRevision??0)});
     if(previous&&!exact&&!resourceUpdate(dependencies(previous.context),dependencies(c)).prepare){
      const labels=await prepareLabels(c,{poseKey,signal});if(!live())return;
      if(labels?.status!=='ready'||labels.poseKey!==poseKey||typeof labels.hit!=='function')fail('labels not admitted');
      ready={...previous,key,context:c,frame,labels,reused:false};pending=null;invalidate('analytic-frame-ready');return;
     }
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('atlas check');const ticket=presentation?.ticket,atlas=exact?null:await prepareAtlas(c,{poseKey,signal,session,preferGpu:preferGpuAtlas,onProgress:(completed,total)=>{if(live()&&ticket)presentation.noteTemporalProgress?.(ticket,token,completed,total);}});if(!live())return;globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.(atlas?'atlas sample ready':'exact territory and physical sampling');
     if(atlas?.gpuAtlas){if(!preferGpuAtlas)fail('GPU atlas without surface support');validateGpuAtlas(atlas.gpuAtlas,atlas.physical,c);const {atlas:sourceAtlas,histories}=atlas.gpuAtlas;
      // A panned frame can reuse a pending upload within its guard strips.
      if(atlas.gpuAtlas.vector&&desired&&sameSource(desired,c)&&frameKey(desired)!==poseKey){
       pending=null;
        if(!covers(sourceAtlas,desired)){invalidate('analytic-vector-coverage');return;}
        if(baseGpu?.gpuAtlas?.atlas!==sourceAtlas)detailRevision++;
        baseGpu={key,poseKey,context:c,territory:{status:'ready',day:c.day,sourceDigest:c.sourceDigest},physical:atlas.physical,session,gpuAtlas:{...atlas.gpuAtlas,atlas:sourceAtlas,histories,...gpuPaint(sourceAtlas,histories,c.style)},atlas:true,detailRevision};
       invalidate('analytic-vector-navigation-ready');return;
      }
      const labels=await prepareLabels(c,{poseKey,signal});if(!live())return;if(labels?.status!=='ready'||labels.poseKey!==poseKey||typeof labels.hit!=='function')fail('labels not admitted');ready={key,poseKey,context:c,territory:{status:'ready',day:c.day,sourceDigest:c.sourceDigest},physical:atlas.physical,labels,session,gpuAtlas:{...atlas.gpuAtlas,atlas:sourceAtlas,histories,...gpuPaint(sourceAtlas,histories,c.style)},atlas:true,detailRevision};baseGpu=ready;pending=null;invalidate('analytic-frame-ready');return;}
     const [tf,pf,lf]=await Promise.all([atlas?.territory??previous?.territory??session.prepare({view:c.camera.view,width:c.width,height:c.height,viewportWidth:c.viewportWidth,viewportHeight:c.viewportHeight,safeInsets:insets(c.safeInsets)},{signal}),atlas?.physical??previous?.physical??preparePhysical(c,{poseKey,signal}),prepareLabels(c,{poseKey,signal})]);if(!live())return;
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('validate raster and labels');const histories=validateTerritory(tf,c);if(!histories)fail(tf.reason??'unready territory');validatePhysical(pf,c);if(lf?.status!=='ready'||lf.poseKey!==poseKey||typeof lf.hit!=='function')fail('labels not admitted');
     const needsStrokes=c.style.borders||c.style.borderRoles?.size>0;let stroke=null;if(needsStrokes){globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('exact border strokes');const sf=await prepareStrokes(c,{poseKey,signal,territory:tf,physical:pf,session});if(!live())return;if(sf?.status!=='ready'||sf.poseKey!==poseKey)fail('source strokes not admitted');stroke=sf.rgba;}
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('compose raster');const bytes=composeAnalyticFrame(tf,pf,histories,c,stroke);if(!live())return;ready={key,poseKey,context:c,territory:tf,physical:pf,labels:lf,session,rgba:bytes,atlas:!!atlas};pending=null;globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('raster ready; await publication');invalidate('analytic-frame-ready');
    }catch(e){if(!live())return;pending=null;stopUnused();if(exact&&baseGpu){globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('exact detail unavailable: '+e.message);return;}held=true;onHold(e);}})();
  }
 }
 function canPresentVisualFrame(frame,result=null){return !disposed&&!!staged&&staged.frame===frame&&(!result||result.succeeded===true)&&(!presentation||presentation.canPresentVisualFrame(frame,result));}
 function commitVisualFrame(frame){if(!canPresentVisualFrame(frame))return false;const next=staged;staged=null;const before=accepted;try{globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('GPU submit');const result=next.reused&&before&&!held?{status:'presented',labelHit:before.labelHit}:submit(next,before);if(result?.status!=='presented'||typeof result.labelHit!=='function')throw Error('Analytic submit did not publish matching pixels and labels');const publish=()=>{accepted=Object.freeze({...next,labelHit:result.labelHit});if(!next.reused||held)revision++;held=false;stopUnused();onAccepted(accepted);if(next.gpuAtlas&&!next.gpuAtlas.vector&&!detailRequested)queueMicrotask(()=>{if(!disposed)invalidate('analytic-detail-start')});};if(presentation){if(!presentation.commitVisualFrame(frame,publish))throw Error('Temporal publication refused');}else publish();return true;}catch(e){held=true;try{preserve(before,e)}catch{}onHold(e);return false;}}
 function canPickFrame(){return !disposed&&!held&&!!accepted&&(!desired||accepted.context.generation===desired.generation&&accepted.context.contextRevision===desired.contextRevision&&accepted.context.day===desired.day&&accepted.context.sourceDigest===desired.sourceDigest);}
 async function queryObjectRefs(point,{includeHydro=true,includeLabels=true,signal}={}){const scene=accepted;if(!canPickFrame())throw abort();const current=()=>!disposed&&!held&&scene.poseKey===accepted?.poseKey&&!signal?.aborted;const check=()=>{if(!current())throw abort()};check();const label=scene.labelHit(point);if(label&&(includeLabels||label.domain==='territorial'))return[label];const coord=scene.context.camera.screenToGeo(point);if(!coord)return[];let water,territory,histories;
   if(scene.gpuAtlas?.vector){
    // Use precisely the pages and dated bindings that produced these pixels.
    // The positive limits are excluded from the half-open world grid.
    const [lon,lat]=coord;
    const sample=queryVectorWorld(scene.gpuAtlas.atlas,lon===180?-180:lon,lat===90?90-1e-12:lat);
    if(!sample)fail('Published vector pick is outside the world');
    territory=sample.territory;histories=scene.gpuAtlas.histories;
    water={ids:[...new Set([...sample.lake.waters,...sample.water.waters])]};
   }else{
    [water,territory]=await Promise.all([scene.physical.pick(coord,{signal}),scene.session.pick({coordinate:coord,...(scene.territory.rootDepth===undefined?{}:{rootDepth:scene.territory.rootDepth})},{signal})]);check();if(water?.status!=='ready'||territory?.kind==='hold'||!Array.isArray(territory?.owners)||!Array.isArray(water.ids))throw Error('Exact displayed source pick unavailable');
    histories=new Map(territory.owners);
   }
   const visible=water.ids.filter(id=>{const p=scene.context.style.water.get(id);return p?.visible&&(!p.builtin||scene.context.style.lakes!==false)});if(visible.length){if(!includeHydro)return[];const selectable=visible.filter(id=>scene.context.style.water.get(id).selectable!==false);if(!selectable.length)return[];const refs=await admitHydro(selectable,{signal,isCurrent:current});check();return refs;}
   const own=ownerRows(territory,histories,scene.context.style);return own.owners.map(refForId).filter(Boolean);}
 return Object.freeze({renderFrame,commitVisualFrame,canPresentVisualFrame,queryObjectRefs,canPickFrame,getPickingRevision:()=>revision,isPublishedCurrent:()=>canPickFrame()&&accepted.key===desired?.key,accepted:()=>accepted,preserveTemporalFrame(){cancel();held=true;preserve(accepted)},isFramePreserved:()=>held,resetProjectRenderState(){resetDetailRetry();cancel();detailJob?.controller.abort();baseGpu=detailGpu=detailJob=null;detailRequested=exactRequested=null;detailRevision=0;accepted=null;desired=null;held=false;revision++;stopUnused()},retryMapPreparation:retry,dispose(){disposed=true;resetDetailRetry();cancel();detailJob?.controller.abort();baseGpu=detailGpu=detailJob=null;accepted=null;stopUnused();}});
}
