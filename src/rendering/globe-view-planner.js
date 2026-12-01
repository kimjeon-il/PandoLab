import { createGlobeRangeCuller } from './globe-spatial-partition.js';
import { globeChunkPlanKey } from './globe-view-mesh-assets.js';
import { selectGlobeHistoryPages } from './globe-history-catalog.js';
import { selectGlobeSpatialPages } from './globe-spatial-catalog.js';
import { globeLodEnabled, selectGlobeLod } from './globe-lod.js';
import { estimateGlobeFramebufferBytes } from './globe-frame-preservation.js';
import { sumGlobeCosts, estimateGlobePlanCost, estimateGlobeTransitionBytes, globeMemoryLimits, measureGlobePlanMemory } from './globe-memory-plan.js';

const pageSets=new WeakMap();
export function catalogCovers(have,needed){
  if(!have?.context||have.context.identity!==needed.context.identity)return false;
  if(have.key===needed.key)return true;
  let sets=pageSets.get(have);
  if(!sets){sets=['historical','territorial','physical'].map(kind=>new Set(have[kind]));pageSets.set(have,sets);}
  return ['historical','territorial','physical'].every((kind,i)=>needed[kind].every(id=>sets[i].has(id)));
}

// Only optional coverage changes with capacity. Required viewport
// geometry and zoom-selected LOD remain independent of memory pressure.
export function globeNavigationMargins(viewport,cacheBudget){
  const factor=Math.max(.375,Math.min(1,cacheBudget.totalRenderBytes/(320*1024*1024)));
  const shortSide=Math.min(viewport.width,viewport.height);
  const outer=Math.max(64,Math.min(512,Math.round(shortSide*.55*Math.sqrt(factor)/32)*32));
  return [...new Set([outer,Math.ceil(outer/2),Math.ceil(outer/4)])];
}
export function globeNavigationMarginAllowance(cacheBudget){
  const neighbor=cacheBudget.neighborBytes??cacheBudget.totalRenderBytes*.0375;
  return Math.min(24*1024*1024,neighbor*2,cacheBudget.totalRenderBytes*.075);
}

/** Pure viewport selection and bounded memoization of immutable plans.
 * Loading, publication and error recovery are owned by the renderer. */
export function createGlobeViewPlanner({spec,state,territorialAssets,physicalAssets,cacheBudget,paint,
  readView,readHistory,readAdmissionState,bordersNeeded}){
  const lodEnabled=globeLodEnabled(spec.lodVersion),baseSlots=spec.countrySlots;
  function currentGeometryLod(){return selectGlobeLod({zoom:readView().view.zoom,enabled:lodEnabled});}
  const territoryPlans=new Map(),physicalPlans=new Map(),planKeys=new WeakMap();
  let admissionCache=null;
  const stableTerritoryPlans=new Map(),stablePhysicalPlans=new Map(),catalogRequests=new Map(),stableCatalogRequests=new Map();
  const zoomThresholds=new WeakMap();
  function zoomBand(source,rows,extra=null,otherRows=[]){
    const zoom=readView().view.zoom;
    let thresholds=zoomThresholds.get(source);
    if(!thresholds){thresholds=[...new Set([...rows.map(row=>row.minZoom),...otherRows.map(row=>row.minZoom),extra].filter(Number.isFinite))].sort((a,b)=>a-b);zoomThresholds.set(source,thresholds);}
    let lo=0,hi=thresholds.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(zoom>=thresholds[mid])lo=mid+1;else hi=mid;}
    return lo;
  }
  function stableViewQuery(cache,key,horizonPadding,build){
    const {camera,viewport}=readView();
    const prior=cache.get(key);
    if(prior&&prior.cullers.every(cull=>cull.stableFor(camera.frame,viewport.width,viewport.height)))return prior.value;
    const byPadding=new Map();
    const cullAt=padding=>{
      if(!byPadding.has(padding))byPadding.set(padding,createGlobeRangeCuller(camera.frame,viewport.width,viewport.height,padding,{track:true,horizonPadding}));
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
  function clearCatalogSelectionPlans(){
    territoryPlans.clear();physicalPlans.clear();admissionCache=null;
    stableTerritoryPlans.clear();stablePhysicalPlans.clear();
  }
  function clearViewPlans() {clearCatalogSelectionPlans();catalogRequests.clear();stableCatalogRequests.clear();}
  const strokePadding = () => {
    const palette=paint.currentPalette(),{viewport}=readView();
    let width = Math.max(1, Number(palette.strokes.country.width)||1, (Number(palette.strokes.river.width)||1)*3);
    for (const row of paint.roleStyles())width = Math.max(width, row?.width??0);
    return Math.max(5, Math.ceil(width+2*(0.5/(viewport?.dpr||1))+2));
  };
  function physicalPlan(identity,padding,visibility,lod,selection){
    const {view}=readView(); const extra=strokePadding(),lakesVisible=visibility?.lakesVisible??state.layerVisibility.lakes!==false,
      riversVisible=visibility?.riversVisible??state.layerVisibility.rivers!==false;
    const source=selection.physicalSource;
    const key=JSON.stringify([identity,lod,padding,extra,lakesVisible,riversVisible,zoomBand(source,source.meshes.rows,source.spec.riverMinZoom,source.strokes.rows),selection.key]);
    return stableViewQuery(physicalPlans,key,padding,cullAt=>{
      const plan=physicalAssets.plan(source,{zoom:view.zoom,lod,cull:cullAt(padding),strokeCull:cullAt(padding+extra),lakesVisible,riversVisible});
      return internPlan(stablePhysicalPlans,JSON.stringify([selection.key,plan.key]),plan);
    });
  }
  const territorialContext = (prepared, visibility = null, lod = currentGeometryLod()) => prepared.key+'|'+lod+'|'+Number(visibility?.objectsVisible??state.layerVisibility.objects!==false)+'|'+Number(visibility?.bordersVisible??bordersNeeded());
  function territorialPlan(prepared,padding,visibility,lod,selection){ const extra = strokePadding(), objectsVisible = visibility?.objectsVisible??state.layerVisibility.objects!==false,
      boundariesVisible = visibility?.bordersVisible??bordersNeeded(), key = territorialContext(prepared,visibility,lod)+'|'+padding+'|'+extra+'|'+selection.key;
    return stableViewQuery(territoryPlans,key,padding,cullAt=>{
      if (!objectsVisible)return internPlan(stableTerritoryPlans,key,[]);
      const rows=territoryRows(prepared,selection,lod,cullAt(padding),cullAt(padding+extra),boundariesVisible);
      return internPlan(stableTerritoryPlans,JSON.stringify([key,basePlanKey(rows)]),rows);
    });
  }
  function territoryRows(prepared,selection,lod,cull,strokeCull,boundariesVisible){
    const selectedSlots = new Set(prepared.slots), hidden = new Set(prepared.view?.hiddenBorders??[]);
    const rows = territorialAssets.plan(strokeCull, row => {
      if (row.role==='country')return (!row.bounds||cull(row.bounds))&&
        (row.historySlot!==undefined?selectedSlots.has(row.historySlot):!row.slots?.length||row.slots.some(slot => selectedSlots.has(slot)));
      if (!boundariesVisible)return false;
      return row.baseBorder&&(!row.slots?.length||row.slots.some(group => !hidden.has(group)));
    },lod,selection.territorialSource);
    if (boundariesVisible&&prepared.view)
      rows.push(...territorialAssets.planHistoryBorders(prepared.view,strokeCull,lod,selection.territorialSource));
    return rows;
  }
  const combinedCosts=new WeakMap();
  const activeCost=(base,physical)=>{
    let costs=combinedCosts.get(base);if(!costs){costs=new WeakMap();combinedCosts.set(base,costs);}
    let cost=costs.get(physical.rows);if(!cost){cost=sumGlobeCosts(estimateGlobePlanCost(base),estimateGlobePlanCost(physical.rows));costs.set(physical.rows,cost);}return cost;
  };
  // Retain a regional window rather than a tightly fitted viewport. The
  // inner two-thirds is the threshold for requesting a replacement window.
  function navigationMargins(){
    return globeNavigationMargins(readView().viewport,cacheBudget);
  }
  // Share the fixed overhead calculation with read-only resident proofs.
  // Those proofs do not admit a replacement or build an optional margin.
  function fixedViewBytes(selection,viewport,admissionState){
    return admissionState.historyCatalogBytes+selection.bytes+admissionState.hydroMetadataBytes
      +estimateGlobeFramebufferBytes(viewport?.width??0,viewport?.height??0,viewport?.dpr??1);
  }
  const limitsForSelection=selection=>globeMemoryLimits(cacheBudget,{
    otherBytes:fixedViewBytes(selection,readView().viewport,readAdmissionState())});
  function admitView(prepared,identity,visibility,selection,{requiredOnly=false}={}){
    const {camera,viewport}=readView();
    const admissionState=readAdmissionState();
    const {publishedBase,publishedPhysical,publishedPlanRevision,recovering,preparing}=admissionState;
    const lod=currentGeometryLod();
    // Browser/driver memory remains estimated, never presented as an exact
    // hardware allocation count.
    const fixedBytes=fixedViewBytes(selection,viewport,admissionState);
    const availableMargins=requiredOnly||preparing||recovering?[]:navigationMargins().filter(padding=>catalogCovers(selection,catalogRequest(prepared,identity,visibility,padding)));
    const key=JSON.stringify([territorialContext(prepared,visibility,lod),identity,availableMargins,
      visibility?.lakesVisible??state.layerVisibility.lakes!==false,visibility?.riversVisible??state.layerVisibility.rivers!==false,
      strokePadding(),fixedBytes,publishedPlanRevision,selection.key,recovering,preparing]);
    const cached=admissionCache?.key===key?admissionCache:null;
    if(cached?.camera===camera&&cached.viewport===viewport)return cached.result;
    const probe=padding=>({
      padding,
      base:territorialPlan(prepared,padding,visibility,lod,selection),
      physical:physicalPlan(identity,padding,visibility,lod,selection),
    });
    if(cached&&cached.probes.every(prior=>{
      const next=probe(prior.padding);
      return next.base===prior.base&&next.physical===prior.physical;
    })){cached.camera=camera;cached.viewport=viewport;return cached.result;}
    const probes=[];
    const limits=globeMemoryLimits(cacheBudget,{otherBytes:fixedBytes});
    // Every plan in this admission has the same zoom-selected LOD. Only
    // the optional surrounding coverage changes with available memory.
    const build=padding=>{
      const candidate=probe(padding),{base,physical}=candidate;
      probes.push(candidate);
      const transitionBytes=estimateGlobeTransitionBytes(publishedBase?.plan,publishedPhysical?.plan.rows,base,physical.rows);
      const cost=activeCost(base,physical);
      return {base,physical,lod,context:territorialContext(prepared,visibility,lod),cost,transitionBytes,
        memoryOverBudget:measureGlobePlanMemory(cost,limits,transitionBytes)};
    };
    const required=build(0);
    let margin=required,guard=required,guardPadding=0;
    if(!required.memoryOverBudget&&!recovering){
      for(const padding of availableMargins){
        const padded=build(padding);
        // Count only additional coverage beyond the required transition.
        // Already resident margin coverage remains eligible at zero
        // incremental cost. A large optional plan never consumes the
        // remaining allowance needed for a later required LOD transition.
        const added=Math.max(0,padded.transitionBytes-required.transitionBytes);
        if(!padded.memoryOverBudget&&added<=globeNavigationMarginAllowance(cacheBudget)){
          margin=padded;
          guardPadding=Math.ceil(padding*2/3);guard=build(guardPadding);
          break;
        }
      }
    }
    // Activate a small complete ring first. A distant missing packet in
    // the outer ring must not hold all useful nearby geometry off the GPU.
    const inner=guardPadding?build(Math.ceil(guardPadding/3)):required;
    const result={...required,limits,margin,guard,inner,guardPadding,selection};
    admissionCache={key,result,probes,camera,viewport};return result;
  }
  function catalogRequest(prepared,identity,visibility=null,margin=192) {
    const historyDirectory=readHistory(),{view}=readView();
    const context=identity===spec.physical.identity?spec.physical:historyDirectory?.physicalContexts.find(row=>row.identity===identity);
    if (!context||prepared.view&&!historyDirectory)throw Error('Missing globe catalog directory');
    const padding=margin+strokePadding()+32,lod=selectGlobeLod({zoom:view.zoom,enabled:lodEnabled});
    const objectsVisible=visibility?.objectsVisible??state.layerVisibility.objects!==false;
    const bordersVisible=objectsVisible&&(visibility?.bordersVisible??bordersNeeded());
    const territoryRoles=objectsVisible?['country','outline']:[];if (bordersVisible)territoryRoles.push('border');
    const roles=['water'];
    if(visibility?.lakesVisible??state.layerVisibility.lakes!==false)roles.push('lake');
    if(visibility?.riversVisible??state.layerVisibility.rivers!==false)roles.push('river','detail');
    const key=JSON.stringify([prepared.key,identity,!!historyDirectory,padding,margin,lod,territoryRoles,roles,zoomBand(context.catalog,context.catalog.pages)]);
    return stableViewQuery(catalogRequests,key,margin,cullAt=>{
      return collectPages(prepared,context,historyDirectory,cullAt(padding),lod,view.zoom,territoryRoles,roles);
    });
  }
  const everywhere=()=>true;
  function worldCatalogRequest(prepared,identity){
    const historyDirectory=readHistory();
    const context=identity===spec.physical.identity?spec.physical:historyDirectory?.physicalContexts.find(row=>row.identity===identity);
    if(!context)throw Error('Missing navigation world physical context');
    return collectPages(prepared,context,historyDirectory,everywhere,0,Infinity,['country','border','outline'],['water','lake']);
  }
  function worldPlan(prepared,selection){
    const base=territoryRows(prepared,selection,0,everywhere,everywhere,true);
    const physical=physicalAssets.plan(selection.physicalSource,{zoom:Infinity,lod:0,riversVisible:false});
    return {base,physical,lod:0,context:territorialContext(prepared,{objectsVisible:true,bordersVisible:true},0),
      selection,limits:limitsForSelection(selection),cost:activeCost(base,physical)};
  }
  function collectPages(prepared,context,historyDirectory,cull,lod,zoom,territoryRoles,roles){
    const historical=historyDirectory&&territoryRoles.length?selectGlobeHistoryPages(historyDirectory,prepared,{baseCount:baseSlots.length,cull}):[];
    const territorial=selectGlobeSpatialPages(spec.territorialCatalog,{cull,roles:territoryRoles,lod});
    const physical=selectGlobeSpatialPages(context.catalog,{cull,roles,zoom,lod});
    const pages=[...historical.map(id=>({kind:'catalog-page',id,spec:historyDirectory.pages[id].spec})),
      ...territorial.map(id=>({kind:'spatial-catalog-page',id,spec:spec.territorialCatalog.pages[id].spec})),
      ...physical.map(id=>({kind:'spatial-catalog-page',id,spec:context.catalog.pages[id].spec}))];
    const key=JSON.stringify([context.identity,historical,territorial,physical]);
    return internPlan(stableCatalogRequests,key,{key,historical,territorial,physical,context,pages});
  }
  const basePlanKey = rows => {let key = planKeys.get(rows); if (key===undefined) {key = globeChunkPlanKey(rows); planKeys.set(rows, key);}return key;};
  return {hasWorldLod:lodEnabled,currentGeometryLod,basePlanKey,strokePadding,physicalPlan,territorialPlan,territorialContext,activeCost,navigationMargins,
    admitView,catalogRequest,worldCatalogRequest,worldPlan,limitsForSelection,clear:clearViewPlans,clearCatalogSelectionPlans,clearAdmission:()=>{admissionCache=null;}};
}
