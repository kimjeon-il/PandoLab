import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { globeViewChunkCuller, globeChunkPlanKey } from './globe-view-mesh-assets.js';
import { selectGlobeHistoryPages } from './globe-history-catalog.js';
import { selectGlobeSpatialPages } from './globe-spatial-catalog.js';
import { globeLodEnabled, selectGlobeLod } from './globe-lod.js';
import { sumGlobeCosts, estimateGlobePlanCost, estimateGlobeTransitionBytes, globeActiveLimits, globePlanFits, chooseGlobeActivePlan } from './globe-active-budget.js';

const pageSets=new WeakMap();
export function catalogCovers(have,needed){
  if(!have?.context||have.context.identity!==needed.context.identity)return false;
  if(have.key===needed.key)return true;
  let sets=pageSets.get(have);
  if(!sets){sets=['historical','territorial','physical'].map(kind=>new Set(have[kind]));pageSets.set(have,sets);}
  return ['historical','territorial','physical'].every((kind,i)=>needed[kind].every(id=>sets[i].has(id)));
}

/** Pure viewport selection and bounded memoization of immutable plans.
 * Loading, publication and error recovery are owned by the renderer. */
export function createGlobeViewPlanner({spec,state,territorialAssets,physicalAssets,cacheBudget,paint,
  readView,readHistory,readAdmissionState,bordersNeeded}){
  const lodEnabled=globeLodEnabled(spec.lodVersion),baseSlots=spec.countrySlots;
  function currentGeometryLod(){return selectGlobeLod({zoom:readView().view.zoom,enabled:lodEnabled});}
  let planCamera = null, planViewport = null; const cullCache=new Map(),territoryPlans=new Map(),physicalPlans=new Map(),planKeys=new WeakMap();
  let admissionCache=null;
  const stableTerritoryPlans=new Map(),stablePhysicalPlans=new Map(),catalogRequests=new Map();
  const zoomThresholds=new WeakMap();
  function zoomBand(source,rows,extra=null,otherRows=[],zoom=readView().view.zoom){
    let thresholds=zoomThresholds.get(source);
    if(!thresholds){thresholds=[...new Set([...rows.map(row=>row.minZoom),...otherRows.map(row=>row.minZoom),extra].filter(Number.isFinite))].sort((a,b)=>a-b);zoomThresholds.set(source,thresholds);}
    let lo=0,hi=thresholds.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(zoom>=thresholds[mid])lo=mid+1;else hi=mid;}
    return lo;
  }
  function stableViewQuery(cache,key,build,context=readView()){
    const {camera,viewport}=context;
    const prior=cache.get(key);
    if(prior&&prior.cullers.every(cull=>cull.stableFor(camera.frame,viewport.width,viewport.height)))return prior.value;
    const byPadding=new Map();
    const cullAt=padding=>{
      if(!byPadding.has(padding))byPadding.set(padding,createGlobeRangeCuller(camera.frame,viewport.width,viewport.height,padding,{track:true}));
      return byPadding.get(padding);
    };
    const value=build(cullAt);
    if(cache.size>=24&&!cache.has(key))cache.delete(cache.keys().next().value);
    cache.set(key,{value,cullers:[...byPadding.values()]});return value;
  }
  function internPlan(cache,key,value) {
    if(cache.has(key))return cache.get(key);
    if(cache.size>=24)cache.delete(cache.keys().next().value);
    cache.set(key,value);return value;
  }
  function clearViewPlans() {planCamera = null; planViewport = null; cullCache.clear(); territoryPlans.clear(); physicalPlans.clear(); catalogRequests.clear();admissionCache=null;stableTerritoryPlans.clear();stablePhysicalPlans.clear();}
  function syncViewPlans() {
    const {camera,viewport}=readView();
    if (planCamera===camera&&planViewport===viewport)return;
    // Only visibility queries depend on the precise camera. Preserve the
    // identities and admission costs of unchanged chunk sets across motion.
    cullCache.clear();planCamera = camera; planViewport = viewport;
  }
  const viewCull = (padding = 0) => {
    syncViewPlans();const {camera,viewport}=readView();let cull=cullCache.get(padding);
    if (!cull) {cull = globeViewChunkCuller(camera, viewport, padding); cullCache.set(padding, cull);}return cull;
  };
  const strokePadding = () => {
    const palette=paint.currentPalette(),{viewport}=readView();
    let width = Math.max(1, Number(palette.strokes.country.width)||1, (Number(palette.strokes.river.width)||1)*3);
    for (const row of paint.roleStyles())width = Math.max(width, row?.width??0);
    return Math.max(5, Math.ceil(width+2*(0.5/(viewport?.dpr||1))+2));
  };
  function physicalPlan(identity,padding,visibility,lod,selection,context=readView()){
    const {view}=context; const extra=strokePadding(),lakesVisible=visibility?.lakesVisible??state.layerVisibility.lakes!==false,
      riversVisible=visibility?.riversVisible??state.layerVisibility.rivers!==false;
    const source=selection.physicalSource;
    const key=JSON.stringify([identity,lod,padding,extra,lakesVisible,riversVisible,zoomBand(source,source.meshes.rows,source.spec.riverMinZoom,source.strokes.rows,view.zoom),selection.key]);
    return stableViewQuery(physicalPlans,key,cullAt=>{
      const plan=physicalAssets.plan(source,{zoom:view.zoom,lod,cull:cullAt(padding),strokeCull:cullAt(padding+extra),lakesVisible,riversVisible});
      return internPlan(stablePhysicalPlans,JSON.stringify([selection.key,plan.key]),plan);
    },context);
  }
  const territorialContext = (prepared, visibility = null, lod = currentGeometryLod()) => prepared.key+'|'+lod+'|'+Number(visibility?.objectsVisible??state.layerVisibility.objects!==false)+'|'+Number(visibility?.bordersVisible??bordersNeeded());
  function territorialPlan(prepared,padding,visibility,lod,selection,context=readView()){ const extra = strokePadding(), objectsVisible = visibility?.objectsVisible??state.layerVisibility.objects!==false,
      boundariesVisible = visibility?.bordersVisible??bordersNeeded(), key = territorialContext(prepared,visibility,lod)+'|'+padding+'|'+extra+'|'+selection.key;
    return stableViewQuery(territoryPlans,key,cullAt=>{
    if (!objectsVisible)return internPlan(stableTerritoryPlans,key,[]);
    const selectedSlots = new Set(prepared.slots), hidden = new Set(prepared.view?.hiddenBorders??[]);
    const cull = cullAt(padding);
    const rows = territorialAssets.plan(cullAt(padding+extra), row => {
      if (row.role==='country')return (!row.bounds||cull(row.bounds))&&
        (row.historySlot!==undefined?selectedSlots.has(row.historySlot):!row.slots?.length||row.slots.some(slot => selectedSlots.has(slot)));
      if (!boundariesVisible)return false;
      return row.baseBorder&&(!row.slots?.length||row.slots.some(group => !hidden.has(group)));
    },lod,selection.territorialSource);
    if (boundariesVisible&&prepared.view)
      rows.push(...territorialAssets.planHistoryBorders(prepared.view, cullAt(padding+extra),lod,selection.territorialSource));
    return internPlan(stableTerritoryPlans,JSON.stringify([key,basePlanKey(rows)]),rows);
    },context);
  }
  const activeCost=(base,physical)=>sumGlobeCosts(estimateGlobePlanCost(base),estimateGlobePlanCost(physical.rows));
  // Retain a regional window rather than a tightly fitted viewport. The
  // inner half is the only threshold for requesting a replacement window.
  function navigationMargins(){
    const {viewport}=readView();
    const outer=Math.round(Math.max(256,Math.min(640,Math.min(viewport.width,viewport.height)*.75)));
    return [outer,Math.ceil(outer/2),Math.ceil(outer/4)];
  }
  function admitView(prepared,identity,visibility,selection){
    const {camera,viewport}=readView();
    const {historyCatalogBytes,hydroMetadataBytes,budgetTier,publishedBase,publishedPhysical,publishedPlanRevision,recovering,preparing}=readAdmissionState();
    const requestedLod=currentGeometryLod();
    // Include fixed framebuffers and pinned metadata in the common budget.
    // Browser/driver memory remains estimated, never presented as an exact
    // hardware allocation count.
    const fixedBytes=historyCatalogBytes+selection.bytes+hydroMetadataBytes
      +Math.ceil((viewport?.width??0)*(viewport?.height??0)*(viewport?.dpr??1)**2*12);
    const availableMargins=preparing||recovering?[]:navigationMargins().filter(padding=>catalogCovers(selection,catalogRequest(prepared,identity,visibility,padding)));
    const key=JSON.stringify([territorialContext(prepared,visibility,requestedLod),identity,availableMargins,
      visibility?.lakesVisible??state.layerVisibility.lakes!==false,visibility?.riversVisible??state.layerVisibility.rivers!==false,
      strokePadding(),budgetTier,fixedBytes,publishedPlanRevision,selection.key,recovering,preparing]);
    const cached=admissionCache?.key===key?admissionCache:null;
    if(cached?.camera===camera&&cached.viewport===viewport)return cached.result;
    const probe=(lod,padding)=>({
      lod,padding,
      base:territorialPlan(prepared,padding,visibility,lod,selection),
      physical:physicalPlan(identity,padding,visibility,lod,selection),
    });
    if(cached&&cached.probes.every(prior=>{
      const next=probe(prior.lod,prior.padding);
      return next.base===prior.base&&next.physical===prior.physical;
    })){cached.camera=camera;cached.viewport=viewport;return cached.result;}
    const probes=[];
    const ordinaryLimits=globeActiveLimits(cacheBudget,{tier:budgetTier,otherBytes:fixedBytes});
    const build=(lod,padding=0)=>{
      const candidate=probe(lod,padding),{base,physical}=candidate;
      probes.push(candidate);
      const transitionBytes=estimateGlobeTransitionBytes(publishedBase?.plan,publishedPhysical?.plan.rows,base,physical.rows);
      return {base,physical,context:territorialContext(prepared,visibility,lod),cost:activeCost(base,physical),transitionBytes};
    };
    const selected=chooseGlobeActivePlan({requestedLod,limits:ordinaryLimits,build});
    const limits=ordinaryLimits;
    // Prefer a useful guard band for smooth navigation; the actual culler
    // submits only visible primitives. The combined memory/hard admission
    // still bounds all resident resources.
    let margin=selected,guard=selected,guardPadding=0;
    if(!selected.memoryOverBudget&&!recovering){
      for(const padding of availableMargins){
        const padded=build(selected.lod,padding);
        if(globePlanFits(padded.cost,limits,padded.transitionBytes)){
          margin=padded;
          guardPadding=padding/2;guard=build(selected.lod,guardPadding);
          break;
        }
      }
    }
    const result={...selected,requestedLod,limits,margin,guard,guardPadding,selection};
    admissionCache={key,result,probes,camera,viewport};return result;
  }
  function catalogRequest(prepared,identity,visibility=null,margin=192,viewContext=readView()) {
    const historyDirectory=readHistory(),{view}=viewContext;
    const context=identity===spec.physical.identity?spec.physical:historyDirectory?.physicalContexts.find(row=>row.identity===identity);
    if (!context||prepared.view&&!historyDirectory)throw Error('Missing globe catalog directory');
    const padding=margin+strokePadding()+32,lod=selectGlobeLod({zoom:view.zoom,enabled:lodEnabled});
    const objectsVisible=visibility?.objectsVisible??state.layerVisibility.objects!==false;
    const bordersVisible=objectsVisible&&(visibility?.bordersVisible??bordersNeeded());
    const territoryRoles=objectsVisible?['country','outline']:[];if (bordersVisible)territoryRoles.push('border');
    const roles=['water'];
    if(visibility?.lakesVisible??state.layerVisibility.lakes!==false)roles.push('lake');
    if(visibility?.riversVisible??state.layerVisibility.rivers!==false)roles.push('river','detail');
    const key=JSON.stringify([prepared.key,identity,!!historyDirectory,padding,lod,territoryRoles,roles,zoomBand(context.catalog,context.catalog.pages,null,[],view.zoom)]);
    return stableViewQuery(catalogRequests,key,cullAt=>{
    const cull=cullAt(padding);
    const historical=historyDirectory&&objectsVisible?selectGlobeHistoryPages(historyDirectory,prepared,{baseCount:baseSlots.length,cull}):[];
    const territorial=selectGlobeSpatialPages(spec.territorialCatalog,{cull,roles:territoryRoles,lod});
    const physical=selectGlobeSpatialPages(context.catalog,{cull,roles,zoom:view.zoom,lod});
    const pages=[...historical.map(id=>({kind:'catalog-page',id,spec:historyDirectory.pages[id].spec})),
      ...territorial.map(id=>({kind:'spatial-catalog-page',id,spec:spec.territorialCatalog.pages[id].spec})),
      ...physical.map(id=>({kind:'spatial-catalog-page',id,spec:context.catalog.pages[id].spec}))];
    return {key:JSON.stringify([identity,historical,territorial,physical]),historical,territorial,physical,context,pages};
    },viewContext);
  }
  function speculativePlan(prepared,identity,selection,context){
    const lod=selectGlobeLod({zoom:context.view.zoom,enabled:lodEnabled});
    const base=territorialPlan(prepared,0,null,lod,selection,context),physical=physicalPlan(identity,0,null,lod,selection,context);
    return {base,physical,lod,cost:activeCost(base,physical)};
  }
  const basePlanKey = rows => {let key = planKeys.get(rows); if (key===undefined) {key = globeChunkPlanKey(rows); planKeys.set(rows, key);}return key;};
  return {currentGeometryLod,basePlanKey,viewCull,strokePadding,physicalPlan,territorialPlan,territorialContext,activeCost,navigationMargins,
    admitView,catalogRequest,speculativePlan,clear:clearViewPlans,clearAdmission:()=>{admissionCache=null;}};
}
