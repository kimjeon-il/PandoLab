// Runs in Chromium. Actual production source, Worker RPC, raster, Three surface,
// camera, labels, palette and presentation session; only host data are synthetic.
import {createAnalyticViewerRenderer} from '/assets/js/rendering/analytic-viewer-shell.js';
import {createAnalyticViewerSource} from '/assets/js/rendering/analytic-viewer-source.js';
import {resolveMapPalette} from '/assets/js/ui/map-palette.js';
import {workerAssetUrl} from '/assets/js/runtime/worker-asset-url.js';
import {createRuntimeContext} from '/assets/js/runtime/runtime-context.js';
const cfg=await fetch('/fixture/config.json').then(r=>r.json());
const {meta,seam,lake,lakePoint,labelPoint,old,next,rows}=cfg;
globalThis.PANDOLAB_BUILD_META=meta;
const state={timelineCursor:old,layerVisibility:{objects:true,objectNames:false,labels:false,lakes:true},layerPresentation:{},labelSettings:{},resourceCapabilities:{},physicalSettings:{},itemVisibility:{},hydroFeatures:[]};
const projectDomain={getGeneration:()=>0},documentModel={snapshot:()=>({mapProjectIdentity:{projectId:meta.mapProject.projectId,manifestSha256:meta.mapProjectManifest.sha256,dataRevision:meta.dataRevision}})};
const hydroFeature={id:lake,properties:{category:'lake',pandolab_id:lake,layer_id:'lakes'}};
let hydroAdmissions=0,queued=false,disposed=false,sequence=0,errors=[],statuses=[],renderer;
const physicalResources={loadHydroData:async()=>true,admitHydroFeatures:async rows=>{hydroAdmissions+=rows.length;return true}};
const physicalServices={isHydroFeatureVisible:()=>true},hydroModel={hydroFeatureById:id=>id===lake?hydroFeature:null},runtimeContext=createRuntimeContext({meta:{...meta,appVersion:'fixture',buildId:'fixture'},assetBaseUrl:new URL('assets/js/',location.href)}),runtimeAssetUrl=path=>workerAssetUrl(runtimeContext.assetUrl(path),meta),dataAssetUrl=path=>new URL(path,new URL('../../',runtimeContext.assetBaseUrl));
const sourceArgs={meta,state,projectDomain,documentModel,runtimeAssetUrl,dataAssetUrl,physicalResources,physicalServices,hydroModel,objectRefVisible:()=>true};const source=createAnalyticViewerSource(sourceArgs);
function requestFrame(){if(queued||disposed)return;queued=true;requestAnimationFrame(()=>{queued=false;if(!renderer?.loaded)return;try{renderer.prepareNavigationFrame();const host=document.querySelector('#map'),id=++sequence,frame={frameId:id,viewRevision:id,projectionRevision:1,projectGeneration:0,size:{width:host.clientWidth,height:host.clientHeight},dpr:renderer.getRenderPixelRatio()};const result=renderer.renderFrame(frame);if(result.succeeded&&renderer.canPresentVisualFrame(frame,result))renderer.commitVisualFrame(frame);}catch(e){errors.push(e.message);}})}
const deps={projectState:{state},preferences:{mapPalette:()=>resolveMapPalette({state}),userPreferences:{labels:{place:{showNativeNames:false}}}},colorModel:{territorialEntityColor:row=>row.id==='FIXL'?'#ff0000':'#0000ff',territorialReferenceColor:()=> '#444444'},objectRefVisible:()=>true,highlightCandidates:()=>[],objectPresentation:{territorialEntityName:row=>row?.properties?.name??''},layerPresentation:{isLayerItemVisible:()=>true},countryLabelModel:{placeLabelCandidates:()=>({rows:[{source:{id:'fixture-city',kind:'city'},coordinate:labelPoint,marker:'city',priority:100,minZoom:3,maxZoom:22,rows:[{text:'FIXTURE CITY'}]}]})},domains:{renderingDomain:{invalidateView:requestFrame,invalidateViewport:requestFrame,beginInteraction(){},endInteraction:requestFrame}},feedback:{reportOperationError:(e)=>errors.push(String(e?.message??e))}};
renderer=createAnalyticViewerRenderer(deps,{meta,initialCamera:Promise.resolve({center:[seam,0],zoom:10,bearing:0,pitch:0,roll:0}),readSafeInsets:()=>({left:8,right:0,top:2,bottom:0}),source,presentMapPreparation:p=>statuses.push(p)});
renderer.attach(document.querySelector('#map'));await renderer.initialize();await renderer.setTerritorialFeatures(rows[old]);requestFrame();
window.fixture={cfg,stats:()=>({...renderer.getStats(),canPick:renderer.canPickFrame(),month:state.timelineCursor,acceptedCamera:renderer.inputElement().__pandoDrawCamera,errors:[...errors],lastStatus:statuses.at(-1),hydroAdmissions}),
 project:coordinate=>renderer.projection.projectCoordinate(coordinate),
 pick:async coordinate=>renderer.queryObjectRefs(renderer.projection.projectCoordinate(coordinate)),
 zoom:zoom=>{renderer.syncCameraFromState({center:[seam,0],zoom});requestFrame()},
 labels:visible=>{state.layerVisibility.labels=visible;renderer.invalidateLabelContent();requestFrame()},
 changeMonth:async month=>{const prior={displayedRevision:renderer.getPickingRevision(),month:state.timelineCursor,canPick:renderer.canPickFrame()};const t=renderer.beginTemporalViewTransition(()=>true);state.timelineCursor=month;const country=renderer.setTerritorialFeatures(rows[month],{ticket:t});renderer.admitTemporalViewTransition(t,{country});await country;requestFrame();return prior;},
 staleCertifiedProbe:async kind=>{const stale=structuredClone(meta);if(kind==='catalog')stale.globeAnalytic.certifiedRaster.catalogSha256='f'.repeat(64);else stale.globeAnalytic.certifiedRaster.rendererContract.implementationSha256='f'.repeat(64);let bad,worker;try{bad=createAnalyticViewerSource({...sourceArgs,meta:stale});await bad.initialize();const day=cfg.certifiedControl.day;await bad.admitCountry(rows[old],{day,generation:0});worker=await bad.openTerritory({day,generation:0,sourceDigest:meta.globeAnalytic.sourceDigest});return 'admitted'}catch(e){return e.message}finally{worker?.dispose();bad?.dispose()}},
 dispose:()=>{disposed=true;renderer.dispose()}};
