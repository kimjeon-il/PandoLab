import {atlasSupportsDay,DISPLAY_ATLAS_MAX_ZOOM} from './analytic-display-atlas.js';
// Exact sample renderer bridge: production shell supplies camera/input, source
// metadata, labels and the same map presentation session. No triangle packets.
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
function frozenStyle(s){
 const country=new Map([...map(s.country)].map(([k,v])=>[k,copy(v)])),water=new Map([...map(s.water)].map(([k,v])=>[k,copy(v)]));
 return Object.freeze({...s,country,water,backgroundRGBA:Object.freeze([...rgba(s.backgroundRGBA)]),oceanRGBA:Object.freeze([...rgba(s.oceanRGBA)]),landRGBA:Object.freeze([...rgba(s.landRGBA)]),borderRGBA:Object.freeze([...rgba(s.borderRGBA??s.landRGBA)])});
}
// The real globe paint state remains authoritative. THREE.Color's exact
// color parser and linear/sRGB conversion reproduce old fill/highlights.
export function createAnalyticPaintPort(THREE,{refs,readPalette}){
 const country=new Map();let palette=readPalette(),borderRoles=new Map(),roleStyles={},waterRoles=new Map(),hydroRoles=new Map(),layers={lakes:true,borders:true},revision=0;
 const convert=(color,highlight,tint)=>{const c=new THREE.Color(color??palette.defaultLand);if(tint&&color)c.convertLinearToSRGB().lerp(new THREE.Color(palette.defaultLand).convertLinearToSRGB(),.25).convertSRGBToLinear();if(highlight?.alpha>0)c.lerp(new THREE.Color(highlight.color),highlight.alpha);c.convertLinearToSRGB();return [clamp(c.r*255),clamp(c.g*255),clamp(c.b*255),255]};
 const css=color=>convert(color,null,false);
 return Object.freeze({
  setCountryPaint(rows){for(const [slot,p]of rows){const id=refs[slot]?.id;if(id===undefined)fail('unknown country paint slot');country.set(id,copy({visible:p.visible===true,rgba:convert(p.color,p.highlight,true),stripeRGBA:p.stripeColor?convert(p.stripeColor,p.highlight,false):null,ownerId:p.ownerId}));}revision++;},
  setPalette(p){palette=p;revision++},setBorderRoles(r,s){borderRoles=new Map(r);roleStyles=s;revision++},
  setHydroPaint(h,w,s){hydroRoles=new Map(h);waterRoles=new Map(w);roleStyles=s;revision++},setLayerVisibility(k,v){layers={...layers,[k]:Boolean(v)};revision++},
  snapshot({waterPaint=new Map(),borderRGBA=css(palette.border??palette.defaultLand)}={}){return frozenStyle({revision,country,water:waterPaint,backgroundRGBA:css(palette.background),oceanRGBA:css(palette.ocean),landRGBA:css(palette.defaultLand),borderRGBA,borders:layers.borders,lakes:layers.lakes,borderRoles:new Map(borderRoles),waterRoles:new Map(waterRoles),hydroRoles:new Map(hydroRoles),roleStyles,strokeStyles:Object.fromEntries(Object.entries(palette.strokes??{}).map(([key,value])=>[key,{...value,rgba:css(value.color??palette.border)}])),strokeRoleStyles:roleStyles.map?.(value=>value?{...value,rgba:css(value.color??palette.border)}:null)??[],borderOwnerRoles:new Map([...borderRoles].map(([slot,code])=>[refs[slot]?.id,code]))});},
  reset(){country.clear();borderRoles.clear();waterRoles.clear();hydroRoles.clear();revision++},
 });
}
function validateTerritory(frame,c){if(frame.status!=='ready')return false;if(frame.day!==c.day||frame.sourceDigest!==c.sourceDigest||frame.width!==c.width||frame.height!==c.height||frame.viewportWidth!==c.viewportWidth||frame.viewportHeight!==c.viewportHeight||JSON.stringify(insets(frame.safeInsets))!==JSON.stringify(insets(c.safeInsets))||!(frame.slots instanceof Uint32Array)||frame.slots.length!==c.width*c.height||!Array.isArray(frame.samples)||!Array.isArray(frame.histories)||frame.rootDepth!==undefined&&(!Number.isInteger(frame.rootDepth)||frame.rootDepth< -4||frame.rootDepth>0))fail('territorial frame identity mismatch');const histories=new Map();for(const [id,rows]of frame.histories){if(histories.has(id)||!Number.isSafeInteger(id)||rows.length!==1||rows[0].from!==c.day||rows[0].to!==c.day||!Array.isArray(rows[0].ids)||new Set(rows[0].ids).size!==rows[0].ids.length||rows[0].ids.some(i=>typeof i!=='string'))fail('invalid exact ownership');histories.set(id,rows[0].ids);}
 for(const s of frame.samples){if(!['outside','face','boundary'].includes(s.kind)||!Array.isArray(s.faces)||new Set(s.faces).size!==s.faces.length||s.faces.some(f=>!histories.has(f))||s.kind==='face'&&s.face!==0&&!s.faces.includes(s.face))fail('invalid territorial sample');}
 for(const slot of frame.slots)if(slot>=frame.samples.length)fail('territorial sample slot out of range');return histories;}
function validatePhysical(p,c){if(p?.status!=='ready'||p.day!==c.day||p.sourceDigest!==c.sourceDigest||p.poseKey!==frameKey(c)||!(p.slots instanceof Uint32Array)||p.slots.length!==c.width*c.height||!Array.isArray(p.samples)||typeof p.pick!=='function')fail('physical layer not admitted');for(const s of p.samples){if(typeof s.land!=='boolean'||!Array.isArray(s.waters)||s.waters.some(x=>typeof x!=='string')||new Set(s.waters).size!==s.waters.length)fail('invalid physical sample');}for(const k of p.slots)if(k>=p.samples.length)fail('physical sample slot out of range');}
function ownerRows(sample,histories,style){const rows=sample.faces.map(face=>({face,ids:(histories.get(face)??[]).filter(id=>{if(!style.country.has(id))fail('unadmitted territorial paint identity '+id);return style.country.get(id).visible===true;})})).filter(r=>r.ids.length);rows.sort((a,b)=>b.ids.length-a.ids.length||a.face-b.face);const prefer=rows.find(r=>r.face===sample.face),chosen=prefer??rows[0];if(sample.kind!=='boundary'&&!prefer&&chosen&&rows.some(r=>!r.ids.every((id,i)=>id===chosen.ids[i])))fail('ambiguous active territorial ownership');return{owner:chosen?.ids.at(-1)??null,owners:[...new Set(rows.flatMap(r=>[...r.ids].reverse()))]};}
function waterPaint(physical,style){for(const id of [...physical.waters].reverse()){const p=style.water.get(id);if(p?.visible&&(!p.builtin||style.lakes!==false))return p;}return null;}
// Source-sample palettes are indexed by the immutable geographic atlas, not
// by screen pixels. Preserve the same hierarchy and lake/occupation paint.
export function composeAtlasPalette(atlas,histories,style){
 const t=atlas.territory.length,p=atlas.physical.length,out=new Uint8Array((t*2+p*2)*4);
 const put=(i,value)=>{if(value)out.set(rgba(value),i*4);};
 for(let i=0;i<t;i++){const own=ownerRows(atlas.territory[i],histories,style),paint=style.country.get(own.owner);if(paint){put(i,paint.rgba);put(t+i,paint.stripeRGBA);}}
 for(let i=0;i<p;i++){const sample=atlas.physical[i];put(2*t+i,sample.land?style.landRGBA:style.oceanRGBA);put(2*t+p+i,waterPaint(sample,style)?.rgba);}
 return out;
}
function validateGpuAtlas(g,physical,c){const a=g?.atlas;if(!a||!atlasSupportsDay(a,c.day)||a.sourceDigest!==c.sourceDigest||!(a.ti instanceof Uint16Array)||!(a.pi instanceof Uint16Array)||a.ti.length!==a.w*a.h||a.pi.length!==a.ti.length||!(g.histories instanceof Map)||!Array.isArray(a.territory)||!Array.isArray(a.physical)||physical?.status!=='ready'||physical.day!==c.day||physical.sourceDigest!==c.sourceDigest||physical.poseKey!==frameKey(c)||typeof physical.pick!=='function')fail('GPU atlas frame identity mismatch');}
export function composeAnalyticFrame(territory,physical,histories,c,stroke){validatePhysical(physical,c);const style=c.style,colors=territory.samples.map(s=>ownerRows(s,histories,style)),out=new Uint8Array(c.width*c.height*4);if(stroke!==null&&(!(stroke instanceof Uint8Array)||stroke.length!==out.length))fail('invalid aligned source strokes');
 for(let i=0;i<territory.slots.length;i++){const s=territory.samples[territory.slots[i]],p=physical.samples[physical.slots[i]],own=colors[territory.slots[i]],paint=style.country.get(own.owner);let color=s.kind==='outside'?style.backgroundRGBA:p.land?style.landRGBA:style.oceanRGBA;
  if(s.kind!=='outside'&&paint){color=rgba(paint.rgba);if(paint.stripeRGBA){const x=(i%c.width+.5)*c.viewportWidth/c.width,y=c.viewportHeight-(Math.floor(i/c.width)+.5)*c.viewportHeight/c.height,u=(x-y)*.70710678,d=Math.abs(((u%9)+9)%9-4.5),aa=.5/c.dpr;color=blend(rgba(paint.stripeRGBA),color,smooth(1.3-aa,1.3+aa,d));}}
  const water=s.kind==='outside'?null:waterPaint(p,style);if(water)color=rgba(water.rgba);
  if(s.kind!=='outside'&&stroke&&stroke[i*4+3])color=blend(color,stroke.subarray(i*4,i*4+4),stroke[i*4+3]/255);
  out.set(color,i*4);
 }return out;}
// openTerritory creates one admitted day/source RPC session. Keep the displayed
// session alive while a different day's work is pending, so an accepted click
// cannot be redirected to a newer worker epoch. At most 2 admitted sessions.
export function createAnalyticViewerFrameAdapter({openTerritory,preparePhysical,prepareStrokes,prepareLabels,prepareAtlas=async()=>null,preferGpuAtlas=false,submit,preserve,onHold=()=>{},onAccepted=()=>{},invalidate=()=>{},refForId,admitHydro=async ids=>ids.map(id=>({id,domain:'hydro',type:'lake'})),readContext,presentation}){
 for(const f of [openTerritory,preparePhysical,prepareStrokes,prepareLabels,submit,preserve,refForId,readContext])if(typeof f!=='function')fail('required production port unavailable');
 let accepted=null,pending=null,ready=null,staged=null,desired=null,sequence=0,revision=0,disposed=false,held=false;const sessions=new Map();
 function stopUnused(){for(const [k,s]of sessions)if(s!==accepted?.session&&s!==ready?.session&&s!==staged?.session&&s!==pending?.session){sessions.delete(k);s.dispose?.();}}
 function cancel(){sequence++;pending?.controller.abort();pending=null;ready=null;staged=null;stopUnused();}
 function retry(){held=false;cancel();invalidate('analytic-retry');}
 function renderFrame(frame){if(disposed)return{deferred:true};const context=readContext(frame);if(!context)return{deferred:true};validContext(context);const c={...context,style:frozenStyle(context.style)},poseKey=frameKey(c),key=JSON.stringify([poseKey,c.style.revision,c.labelRevision??0,c.physicalRevision??0,c.strokeRevision??0]);desired=c;const done=()=>{presentation?.markTemporalFrame(frame);return {succeeded:true,deferred:false,presentationReady:true,frameId:frame.frameId,viewRevision:frame.viewRevision,projectionRevision:frame.projectionRevision}};
  if(staged?.key===key||ready?.key===key){staged=ready??staged;ready=null;staged.frame=frame;return done();}
  if(accepted?.key===key){staged={...accepted,frame,reused:true};return done();}
  // Once the date-pinned atlas is resident, moving the globe changes only
  // uniforms and tiny lookup palettes. Publish within this animation frame,
  // never wait for an obsolete asynchronous screen raster.
  const resident=accepted?.gpuAtlas,prior=accepted?.context;
  if(preferGpuAtlas&&resident&&prior.generation===c.generation&&prior.contextRevision===c.contextRevision&&prior.day===c.day&&prior.sourceDigest===c.sourceDigest&&c.camera.view.zoom<=DISPLAY_ATLAS_MAX_ZOOM&&atlasSupportsDay(resident.atlas,c.day)){
   const labels=prepareLabels(c,{poseKey});
   if(labels?.status==='ready'&&labels.poseKey===poseKey&&typeof labels.hit==='function'){cancel();const physical={...accepted.physical,poseKey};staged={...accepted,key,poseKey,context:c,physical,labels,frame,gpuAtlas:{atlas:resident.atlas,histories:resident.histories,palette:composeAtlasPalette(resident.atlas,resident.histories,c.style)}};return done();}
  }
  if(!pending||pending.key!==key){cancel();const token=++sequence,controller=new AbortController(),job={key,poseKey,controller,session:null};pending=job;const live=()=>!disposed&&token===sequence&&pending===job&&!controller.signal.aborted;const signal=controller.signal;
   (async()=>{try{globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('territory open: '+c.day+' zoom '+c.camera.view.zoom);const sessionKey=JSON.stringify([c.sourceDigest,c.day,c.generation]);let session=sessions.get(sessionKey);if(!session){session=await openTerritory(c,{signal});if(!live()){session.dispose?.();return;}if(session?.day!==c.day||session?.sourceDigest!==c.sourceDigest||typeof session.prepare!=='function'||typeof session.pick!=='function')fail('unverified territory session');sessions.set(sessionKey,session);}job.session=session;stopUnused();
     const previous=accepted?.poseKey===poseKey&&accepted.session===session?accepted:null;
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('atlas check');const atlas=await prepareAtlas(c,{poseKey,signal,session,preferGpu:preferGpuAtlas});if(!live())return;globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.(atlas?'atlas sample ready':'exact territory and physical sampling');
     if(atlas?.gpuAtlas){if(!preferGpuAtlas)fail('GPU atlas without surface support');validateGpuAtlas(atlas.gpuAtlas,atlas.physical,c);const labels=await prepareLabels(c,{poseKey,signal});if(!live())return;if(labels?.status!=='ready'||labels.poseKey!==poseKey||typeof labels.hit!=='function')fail('labels not admitted');const {atlas:sourceAtlas,histories}=atlas.gpuAtlas;const palette=composeAtlasPalette(sourceAtlas,histories,c.style);ready={key,poseKey,context:c,territory:{status:'ready',day:c.day,sourceDigest:c.sourceDigest},physical:atlas.physical,labels,session,gpuAtlas:{atlas:sourceAtlas,histories,palette},atlas:true};pending=null;invalidate('analytic-frame-ready');return;}
     const [tf,pf,lf]=await Promise.all([atlas?.territory??previous?.territory??session.prepare({view:c.camera.view,width:c.width,height:c.height,viewportWidth:c.viewportWidth,viewportHeight:c.viewportHeight,safeInsets:insets(c.safeInsets)},{signal}),atlas?.physical??preparePhysical(c,{poseKey,signal}),prepareLabels(c,{poseKey,signal})]);if(!live())return;
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('validate raster and labels');const histories=validateTerritory(tf,c);if(!histories)fail(tf.reason??'unready territory');validatePhysical(pf,c);if(lf?.status!=='ready'||lf.poseKey!==poseKey||typeof lf.hit!=='function')fail('labels not admitted');
     const needsStrokes=c.style.borders||c.style.borderRoles?.size>0;let stroke=null;if(needsStrokes&&!atlas){globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('exact border strokes');const sf=await prepareStrokes(c,{poseKey,signal,territory:tf,physical:pf,session});if(!live())return;if(sf?.status!=='ready'||sf.poseKey!==poseKey)fail('source strokes not admitted');stroke=sf.rgba;}
     globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('compose raster');const bytes=composeAnalyticFrame(tf,pf,histories,c,stroke);if(!live())return;ready={key,poseKey,context:c,territory:tf,physical:pf,labels:lf,session,rgba:bytes,atlas:!!atlas};pending=null;globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('raster ready; await publication');invalidate('analytic-frame-ready');
    }catch(e){if(!live())return;pending=null;held=true;stopUnused();onHold(e);}})();
  }return{deferred:true};
 }
 function canPresentVisualFrame(frame,result=null){return !disposed&&!!staged&&staged.frame===frame&&(!result||result.succeeded===true)&&(!presentation||presentation.canPresentVisualFrame(frame,result));}
 function commitVisualFrame(frame){if(!canPresentVisualFrame(frame))return false;const next=staged;staged=null;const before=accepted;try{globalThis.__PANDOLAB_STARTUP_TRACE__?.frame?.('GPU submit');const result=submit(next,before);if(result?.status!=='presented'||typeof result.labelHit!=='function')throw Error('Analytic submit did not publish matching pixels and labels');const publish=()=>{accepted=Object.freeze({...next,labelHit:result.labelHit});revision++;held=false;stopUnused();onAccepted(accepted);};if(presentation){if(!presentation.commitVisualFrame(frame,publish))throw Error('Temporal publication refused');}else publish();return true;}catch(e){held=true;try{preserve(before,e)}catch{}onHold(e);return false;}}
 function canPickFrame(){return !disposed&&!held&&!!accepted&&(!desired||accepted.context.generation===desired.generation&&accepted.context.contextRevision===desired.contextRevision&&accepted.context.day===desired.day&&accepted.context.sourceDigest===desired.sourceDigest);}
 async function queryObjectRefs(point,{includeHydro=true,includeLabels=true,signal}={}){const scene=accepted;if(!canPickFrame())throw abort();const current=()=>!disposed&&!held&&scene===accepted&&!signal?.aborted;const check=()=>{if(!current())throw abort()};check();const label=scene.labelHit(point);if(label&&(includeLabels||label.domain==='territorial'))return[label];const coord=scene.context.camera.screenToGeo(point);if(!coord)return[];const [water,territory]=await Promise.all([scene.physical.pick(coord,{signal}),scene.session.pick({coordinate:coord,...(scene.territory.rootDepth===undefined?{}:{rootDepth:scene.territory.rootDepth})},{signal})]);check();if(water?.status!=='ready'||territory?.kind==='hold'||!Array.isArray(territory?.owners)||!Array.isArray(water.ids))throw Error('Exact displayed source pick unavailable');const visible=water.ids.filter(id=>{const p=scene.context.style.water.get(id);return p?.visible&&(!p.builtin||scene.context.style.lakes!==false)});if(visible.length){if(!includeHydro)return[];const selectable=visible.filter(id=>scene.context.style.water.get(id).selectable!==false);if(!selectable.length)return[];const refs=await admitHydro(selectable,{signal,isCurrent:current});check();return refs;}
   const histories=new Map(territory.owners),own=ownerRows(territory,histories,scene.context.style);return own.owners.map(refForId).filter(Boolean);}
 return Object.freeze({renderFrame,commitVisualFrame,canPresentVisualFrame,queryObjectRefs,canPickFrame,getPickingRevision:()=>revision,accepted:()=>accepted,preserveTemporalFrame(){cancel();held=true;preserve(accepted)},isFramePreserved:()=>held,resetProjectRenderState(){cancel();accepted=null;desired=null;held=false;revision++;stopUnused()},retryMapPreparation:retry,dispose(){disposed=true;cancel();accepted=null;stopUnused();}});
}
