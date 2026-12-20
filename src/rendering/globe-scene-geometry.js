import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { featureGeometryReference } from '../geometry/geometry-version-store.js';
import { createGlobeTemporalPresentation } from './globe-temporal-presentation.js';
import { globeChunkSetContains, reuseGlobeTerritorialCoverage, reuseGlobePhysicalCoverage } from './globe-view-mesh-assets.js';
import { catalogCovers } from './globe-view-planner.js';

function indexFeatures(rows){
  const byId=new Map();
  for(const row of rows)byId.set(String(row.id),row);
  return byId;
}

// A prefetch proves the dated border mask, but Core still owns membership.
// Compare its projection to the certified slots directly, without a second
// geometry map, serialized slot lookup and sort of the whole projection.
function matchesDatedSlots(features, slots, history){
  if(features.size!==slots.length)return false;
  for(const slot of slots){
    const {id,geometry}=history.slots[slot];
    const ref=featureGeometryReference(features.get(id));
    if(!ref||ref.id!==geometry.id||ref.version!==geometry.version||
        ref.contentSha256!==undefined&&ref.contentSha256!==geometry.contentSha256)return false;
  }
  return true;
}

// Own the CPU geometry pair from prefetch through accepted publication.
export function createGlobeSceneGeometry({state,history,physicalResources,territorialAssets,physicalAssets,planner,catalog,requests,viewFailures,paint,labelContent,
  initialize,readGeneration,isDisposed,readFrame,cancelNeighborPrefetch,recoverGeometryPressure,failMapPreparation,reportOptionalError,invalidate,
  onPickingChanged,onRetentionChanged,acceptTemporalCountrySource,readVisitEpoch=()=>0}){
  const {baseTerritories,refs,requireTerritorial:requireTerritorialGeometry,requirePhysical:requirePhysicalSource}=history;
  const {startRequest,requestCurrent,finishRequest,cancelRequest}=requests;
  const {currentGeometryLod,basePlanKey,physicalPlan,territorialPlan,territorialContext,activeCost,admitView}=planner;
  const {prepare:prepareCatalogSelection,activate:activateCatalogSelection}=catalog;
  const temporalInputs=createGlobeTemporalPresentation();
  let temporalStats={};
  const temporalReuse={countryPreparationsSkipped:0,physicalPreparationsSkipped:0,unchangedGeometryTransitions:0,preparedPairReuses:0};
  let preparedDate=null,prefetchTerritoryPlan=null,prefetchPhysical=null,publishedPhysical=null,publishedBase=null,basePrepared=null,pendingView=null,physical=null;
  let publishedPlanRevision=0,features=null,territories=baseTerritories,activeSlots=new Set(baseTerritories.slots);
  let pendingViewOptional=false,viewportDemand='unknown',coveredSelection=null,publishedLodContext=null,publishedLods=0;
  const sameVisit=()=>publishedLodContext?.generation===readGeneration()&&
    publishedLodContext.territory===territories.key&&publishedLodContext.physical===physical?.spec.identity;
  const navigationRequests={starts:0,requiredStarts:0,marginStarts:0,retained:0,superseded:0,completed:0,cachedOnly:0,synchronousLodPairs:0,synchronousRevisitPairs:0,cachedMarginPairs:0,revisitMarginSkips:0};
  let activeSlotByKey=new Map(baseTerritories.slots.map(slot=>[refs[slot].key,slot]));
  const baseWithinAdmission=(candidate,admission)=>candidate?.context===admission.context&&globeChunkSetContains(candidate.plan,admission.base);
  const physicalWithinAdmission=(candidate,admission)=>candidate&&physicalAssets.covers(candidate.plan,admission.physical);
  const coversPreparedPair=(admission,base=basePrepared,water=physical)=>Boolean(baseWithinAdmission(base,admission)&&physicalWithinAdmission(water,admission));
  // A pending view/LOD plan may reuse only a complete, coherent pair from
  // the last published frame. Re-evaluate coverage at its actual LOD and
  // current viewport; never mix land/water tiers or historical contexts.
  function publishedCoverage(admission,{padding=0,current=false}={}) {
    const {ready,framePreserved,temporalPending,publishedMonth,acceptedTerritories}=readFrame();
    if (!ready||framePreserved||temporalPending||publishedMonth!==state.timelineCursor||
        acceptedTerritories!==territories||!publishedBase||!publishedPhysical||
        publishedPhysical.spec.identity!==physical?.spec.identity)return null;
    const lod=publishedPhysical.plan.lod;
    if(lod!==currentGeometryLod())return null;
    const context=territorialContext(territories,null,lod);
    // Only a synchronous admission contains this pose's exact plan. Guard
    // and async probes pass a selection and re-evaluate the current camera.
    const exact=current&&!padding&&admission.lod===lod&&admission.context===context;
    const base=exact?admission.base:territorialPlan(territories,padding,null,lod,admission.selection);
    const water=exact?admission.physical:physicalPlan(publishedPhysical.spec.identity,padding,null,lod,admission.selection);
    if (publishedBase.context!==context||!globeChunkSetContains(publishedBase.plan,base)||
        !physicalAssets.covers(publishedPhysical.plan,water))return null;
    // The already published coherent pair has paid its admission cost.
    // Its use is a coverage/identity decision, not a second budget decision.
    return {...admission,lod,context,base,physical:water,cost:activeCost(publishedBase.plan,publishedPhysical.plan)};
  }
  // Keep the published resources preferred over an unpublished margin plan
  // so an unchanged date does not replace GPU groups or repeat packet reads.
  function reusePair(admission,dated=null){
    return {base:reuseGlobeTerritorialCoverage(admission.context,admission.base,publishedBase,basePrepared,dated?.base),
      physical:reuseGlobePhysicalCoverage(admission.physical,physicalAssets.covers,publishedPhysical,physical,dated?.physical)};
  }
  function preparePair(admission,reused,{signal,priority=20}){
    return Promise.all([
      reused.base??territorialAssets.prepare(admission.base,{signal,priority}).then(parts=>({plan:admission.base,parts,context:admission.context})),
      reused.physical??physicalAssets.prepare(admission.physical,{signal,priority}),
    ]);
  }
  // Resolve the physical source independently of Core/territorial references.
  // Actual packet downloads wait for the joint active-plan admission below.
  async function preparePhysicalContext(month, {isCurrent = () => true} = {}) {
    const controller=startRequest('physical-prefetch');
    try {
      if (!requestCurrent('physical-prefetch',controller)||!isCurrent())throw new DOMException('Physical preparation superseded','AbortError');
      const [identity]=await Promise.all([requirePhysicalSource(month,physicalResources.physicalSourceIdentityAtMonth(month),controller.signal),initialize()]);
      if (!requestCurrent('physical-prefetch',controller)||!isCurrent())throw new DOMException('Physical preparation superseded','AbortError');
      return identity;
    }finally {controller.abort();finishRequest('physical-prefetch',controller);}
  }

  let retainedTerritoryPlans=[],retainedPhysicalPlans=[];
  let world=null,heldWorld=null,initialBackground=null;
  function holdWorld(pair){
    heldWorld=pair;
    catalog.retainWorld?.(world?.plan?.selection,heldWorld?.admission.selection);
    retainCpuResources();
  }
  // The world lease follows the dated geometry, independently of the viewport.
  // Its packets use the same verified caches as a foreground selection.
  function clearWorld(){
    cancelRequest('navigation-world');
    world=null;
    catalog.retainWorld?.(null,heldWorld?.admission.selection);
    retainCpuResources();
  }
  function failWorld(cause){
    if(!world)return;
    world.plan=null;world.pair=null;world.error=cause;
    catalog.retainWorld?.(null,heldWorld?.admission.selection);retainCpuResources();
    if(!readFrame().initial)reportOptionalError(cause,'전 세계 저해상도 지도를 준비하지 못했습니다.','PL-THREE-NAVIGATION-WORLD');
    // A newly requested date may be waiting for this read with no input or animation.
    invalidate('three-navigation-world-failed');
  }
  function prepareWorld(){
    if(!physical||!features)return null;
    const identity=physical.spec.identity,source=territories,epoch=readGeneration();
    if(world?.source===source&&world.identity===identity&&world.epoch===epoch)return world.pair;
    clearWorld();
    if(heldWorld?.territories===source&&heldWorld.physical.spec.identity===identity){
      world={source,identity,epoch,plan:heldWorld.admission,pair:heldWorld,error:null};
      retainCpuResources();return heldWorld;
    }
    const controller=startRequest('navigation-world');
    const owner=world={source,identity,epoch,plan:null,pair:null,error:null};
    const current=()=>world===owner&&requestCurrent('navigation-world',controller)&&
      readGeneration()===epoch&&territories===source&&physical?.spec.identity===identity;
    // Navigation is optional after startup, but a dated frame cannot be
    // published until this pair is ready. Use the bounded foreground reserve.
    const frame=readFrame(),priority=frame.initial||frame.temporalPending?20:8;
    (async()=>{
      const request=planner.worldCatalogRequest(source,identity);
      const selection=await catalog.prefetch(request,controller.signal,priority);
      if(!current())return;
      const plan=planner.worldPlan(source,selection);
      catalog.retainWorld?.(selection,heldWorld?.admission.selection);
      owner.plan=plan;retainCpuResources();
      const [base,water]=await preparePair(plan,{}, {signal:controller.signal,priority});
      if(!current())return;
      owner.pair={base,physical:water,territories:source,admission:plan};
      invalidate('three-navigation-world-ready');
    })().catch(cause=>{
      if(!current())return;
      failWorld(cause);
    }).finally(()=>{controller.abort();finishRequest('navigation-world',controller);});
    return null;
  }
  function retainCpuResources() {
    if(isDisposed())return;
    const territorial=[prefetchTerritoryPlan,preparedDate?.base.plan,basePrepared?.plan,pendingView?.base,publishedBase?.plan,world?.plan?.base,heldWorld?.base.plan].filter(Boolean);
    const water=[initialBackground?.physical.plan,prefetchPhysical,preparedDate?.physical.plan,pendingView?.physical,physical?.plan,publishedPhysical?.plan,world?.plan?.physical,heldWorld?.physical.plan].filter(Boolean);
    const same=(a,b)=>a.length===b.length&&a.every((row,i)=>row===b[i]);
    if(!same(retainedTerritoryPlans,territorial)){retainedTerritoryPlans=territorial;territorialAssets.retain(territorial);onRetentionChanged();}
    if(!same(retainedPhysicalPlans,water)){retainedPhysicalPlans=water;physicalAssets.retain(water);onRetentionChanged();}
  }
  function releasePreparedStartupResources() {
    for (const name of ['country-prefetch','physical-prefetch'])cancelRequest(name);
    initialBackground=null;preparedDate=null;prefetchTerritoryPlan = null; prefetchPhysical = null;catalog.clearPrepared?.();
    retainCpuResources();
  }
  // The physical shell uses the navigation world's own packets. It can
  // rotate independently while the complete country and lake set arrives.
  async function prepareInitialWorld(month,epoch,prepared,identity,controller,isCurrent){
    const signal=controller.signal;
    const current=()=>requestCurrent('country-prefetch',controller)&&isCurrent()&&epoch===readGeneration();
    const background=async()=>{
      const request=planner.worldCatalogRequest(prepared,identity,{backgroundOnly:true});
      const selection=await catalog.prefetch(request,signal,30);
      if(!current())return;
      const target=physicalAssets.plan(selection.physicalSource,{lod:0,lakesVisible:false});
      if(!target.lands.length)return;
      const shell=await physicalAssets.prepare(target,{signal,priority:30});
      if(!current())return;
      initialBackground={month,generation:epoch,base:{parts:[]},territories:prepared,physical:shell};
      retainCpuResources();invalidate('three-startup-background-ready');
    };
    const full=async()=>{
      const selection=await catalog.prefetch(planner.worldCatalogRequest(prepared,identity),signal,20);
      if(!current())return;
      const admission=planner.worldPlan(prepared,selection);
      prefetchTerritoryPlan=admission.base;prefetchPhysical=admission.physical;retainCpuResources();
      const [base,water]=await preparePair(admission,{},{signal});
      return {base,physical:water,territories:prepared,admission};
    };
    const [,pair]=await Promise.all([background(),full()]);
    return pair;
  }
  async function prepareDatedTerritories(month,options={}) {
    const epoch=readGeneration();
    try {return await prepareDatedTerritoriesOnce(month,options);}
    catch (cause) {
      if (epoch!==readGeneration()||options.isCurrent?.()===false||!recoverGeometryPressure(cause))throw cause;
      return prepareDatedTerritoriesOnce(month,options);
    }
  }
  async function prepareDatedTerritoriesOnce(month, {isCurrent = () => true, includeAllObjects = false} = {}) {
    const controller = startRequest('country-prefetch'),epoch=readGeneration();
    initialBackground=null;preparedDate=null;prefetchTerritoryPlan=prefetchPhysical=null;retainCpuResources();
    let plan, physicalTarget;
    try {
      // Resolve immutable source identities while renderer and camera initialize.
      // Spatial selection still waits for the actual viewport.
      if (!requestCurrent('country-prefetch', controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const index=history.index;
      const [prepared,identity]=await Promise.all([
        history.previewTerritories(month,controller.signal),
        requirePhysicalSource(month,physicalResources.physicalSourceIdentityAtMonth(month),controller.signal),
        initialize(),
      ]);
      if (!requestCurrent('country-prefetch', controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const visibility=includeAllObjects?{objectsVisible:true,bordersVisible:true,lakesVisible:true}:null;
      if(readFrame().initial){
        const pair=await prepareInitialWorld(month,epoch,prepared,identity,controller,isCurrent);
        if(!pair||!requestCurrent('country-prefetch',controller)||!isCurrent()||epoch!==readGeneration())throw new DOMException('Initial globe superseded','AbortError');
        preparedDate={month,generation:epoch,base:pair.base,physical:pair.physical,territories:prepared,
          selection:pair.admission.selection,visibility,index,world:pair};
        retainCpuResources();invalidate('three-startup-geometry-ready');
        return true;
      }
      const selection=await prepareCatalogSelection(prepared,identity,controller.signal,20,null,visibility);
      if (!requestCurrent('country-prefetch',controller)||!isCurrent())throw new DOMException('Territorial preparation superseded','AbortError');
      const admission=admitView(prepared,identity,visibility,selection);
      plan=admission.base;physicalTarget=admission.physical;
      const reused=reusePair(admission);
      if(reused.base)temporalReuse.countryPreparationsSkipped++;
      if(reused.physical)temporalReuse.physicalPreparationsSkipped++;
      prefetchTerritoryPlan=plan;prefetchPhysical=physicalTarget;retainCpuResources();
      const [base,physical]=await preparePair(admission,reused,{signal:controller.signal});
      if (!requestCurrent('country-prefetch', controller)||!isCurrent()||epoch!==readGeneration())throw new DOMException('Territorial preparation superseded','AbortError');
      preparedDate={month,generation:epoch,base,physical,territories:prepared,selection,visibility,index};retainCpuResources();
      invalidate('three-startup-geometry-ready');
      return true;
    }catch (error) {
      if (requestCurrent('country-prefetch',controller)) {
        initialBackground=null;
        if (readFrame().initial||prefetchTerritoryPlan===plan)prefetchTerritoryPlan=null;
        if (readFrame().initial||prefetchPhysical===physicalTarget)prefetchPhysical=null;
        catalog.clearPrepared?.();retainCpuResources();
      }
      throw error;
    }finally {controller.abort(); finishRequest('country-prefetch', controller);}
  }
  // Only an admitted pair covering the current camera and historical date
  // can be used for the startup presentation. It never certifies readiness.
  function initialWorld(){
    return preparedDate&&preparedDate.generation===readGeneration()&&preparedDate.month===state.timelineCursor
      ?preparedDate.world??null:null;
  }
  function initialPreviewPair(){
    if(initialBackground?.generation===readGeneration()&&initialBackground.month===state.timelineCursor)return initialBackground;
    const row=preparedDate;
    if(!row||row.generation!==readGeneration()||row.month!==state.timelineCursor)return null;
    const identity=row.physical.spec.identity;
    if(!catalogCovers(row.selection,planner.catalogRequest(row.territories,identity,row.visibility,0)))return null;
    const required=admitView(row.territories,identity,row.visibility,row.selection);
    return baseWithinAdmission(row.base,required)&&physicalWithinAdmission(row.physical,required)?row:null;
  }
  let territorialRequest = 0;
  async function setTerritorialFeatures(rows,options={}) {
    const epoch=readGeneration(),month=state.timelineCursor;
    try {return await setTerritorialFeaturesOnce(rows,options);}
    catch (cause) {
      if (epoch!==readGeneration()||month!==state.timelineCursor||!recoverGeometryPressure(cause))throw cause;
      return setTerritorialFeaturesOnce(rows,options);
    }
  }
  async function setTerritorialFeaturesOnce(rows, {sourceRows = rows, previousSourceRows, ticket,
    propertiesOnly = null, hydroChanged = false} = {}) {
    cancelNeighborPrefetch();
    const request = ++territorialRequest, requestGeneration = readGeneration();
    const month = state.timelineCursor;
    const controller = startRequest('territory-apply');
    try {
      const dated=preparedDate?.month===month&&preparedDate.generation===requestGeneration?preparedDate:null;
      const waterIdentity=physicalResources.physicalSourceIdentity;
      const sameSource=features&&(temporalInputs.matchesSource(sourceRows)||
        propertiesOnly!==null&&temporalInputs.matchesSource(previousSourceRows));
      const indexed=sameSource?features:dated?indexFeatures(rows):null;
      const sameWater=dated&&dated.physical.spec.identity===waterIdentity;
      // The first historical catalog may have arrived during prefetch.
      // Recheck the date against that directory only when it changed.
      const sameTerritory=dated&&matchesDatedSlots(indexed,dated.territories.slots,history)&&
        (dated.index===history.index||history.index.find(dated.territories.slots,month)?.key===dated.territories.key);
      let territorial=dated?.territories;
      if(!sameTerritory){
        const references=new Map();
        for(const row of rows)references.set(String(row.id),featureGeometryReference(row));
        territorial=requireTerritorialGeometry(month,references,controller.signal);
      }
      const [identity,prepared]=await Promise.all([
        sameWater?waterIdentity:requirePhysicalSource(month,waterIdentity,controller.signal),territorial,
      ]);
      if (!requestCurrent('territory-apply', controller)||requestGeneration!==readGeneration()||month!==state.timelineCursor)return false;
      const selection=sameTerritory&&sameWater&&catalogCovers(dated.selection,planner.catalogRequest(prepared,identity,null,0))
        ?dated.selection:await prepareCatalogSelection(prepared,identity,controller.signal);
      if (!requestCurrent('territory-apply',controller)||requestGeneration!==readGeneration()||month!==state.timelineCursor)return false;
      const admission=admitView(prepared,identity,null,selection);
      const oldView=requests.get('view-geometry');
      const reused=reusePair(admission,dated),reusedBase=reused.base,reusedPhysical=reused.physical;
      if(dated&&(reusedBase===dated.base||reusedPhysical===dated.physical))temporalReuse.preparedPairReuses++;
      const {ready,acceptedTerritories}=readFrame();
      const unchangedGeometry = Boolean(ready&&features&&prepared.key===acceptedTerritories.key&&
        reusedBase===publishedBase&&reusedPhysical===publishedPhysical&&reusedBase&&reusedPhysical);
      viewFailures.clear();
      prefetchTerritoryPlan=reusedBase?.plan??admission.base;prefetchPhysical=reusedPhysical?.plan??admission.physical;
      retainCpuResources();
      const pair=preparePair(admission,reused,{signal:controller.signal});
      if(oldView&&oldView===requests.get('view-geometry')){cancelRequest('view-geometry');pendingView=null;retainCpuResources();}
      const [nextBase,nextPhysical]=await pair;
      if (!requestCurrent('territory-apply', controller)||request!==territorialRequest||requestGeneration!==readGeneration()||month!==state.timelineCursor)return false;
      if (ticket!==undefined&&!acceptTemporalCountrySource(ticket,prepared.key))return false;
      if(initialBackground&&(!sameWater||!sameTerritory))initialBackground=null;
      if(sameTerritory&&sameWater&&dated.world){
        const pair=dated.world;
        world={source:prepared,identity,epoch:requestGeneration,plan:pair.admission,pair,error:null};
        catalog.retainWorld(pair.admission.selection,heldWorld?.admission.selection);
      }
      activateCatalogSelection(selection);
      if (unchangedGeometry)temporalReuse.unchangedGeometryTransitions++;
      // Even the reuse path must apply the accepted Core property changes,
      // including dated names, territorial visibility and paint.
      // A superseded application can reach this owner before the Viewer records it.
      const propertyChange = temporalInputs.matchesSource(previousSourceRows)?propertiesOnly:null;
      const delta = temporalInputs.advance(sourceRows, month, propertyChange);
      const previousSlots = activeSlots, geometryChanged = prepared.key!==territories.key||!features;
      if (geometryChanged) {
        paint.markCountryRoles();
        territories = prepared; activeSlots = new Set(prepared.slots);
        activeSlotByKey = new Map(prepared.slots.map(slot => [refs[slot].key, slot])); onPickingChanged();
        for (const slot of previousSlots)if (!activeSlots.has(slot)) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
        for (const slot of activeSlots)if (!previousSlots.has(slot)) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
      }
      if (basePrepared!==nextBase) {basePrepared = nextBase; onPickingChanged();}
      if (physical!==nextPhysical) {physical = nextPhysical; paint.markHydroInputs();}
      if (!geometryChanged&&delta.hierarchyChanged)paint.markCountryRoles();
      if (geometryChanged)features = indexed&&!sameSource?indexed:indexFeatures(rows);
      else for (const id of delta.changedIds) {
        const row = temporalInputs.get(id);
        if (row?.properties?.entityKind==='general')features.set(id, row); else features.delete(id);
      }
      const labelChanges = new Set(propertyChange?.labelChangedIds);
      for (const id of delta.dirtyIds) {
        const key = normalizeObjectRef({domain:'territorial', type:'entity', id}).key, slot = activeSlotByKey.get(key);
        if (slot===undefined)continue;
        const broad = !propertyChange||geometryChanged||delta.dated.has(id);
        if (broad||delta.colorDirty.has(id))paint.markCountrySlot(slot);
        if (broad||labelChanges.has(id))labelContent.markCountrySlot(slot);
      }
      if (delta.first) {paint.markCountryBase(); labelContent.invalidate({places:false});}
      if (hydroChanged)paint.markHydroRoles();
      temporalStats = {unchangedGeometry, reusedTerritories:!!reusedBase, reusedPhysical:!!reusedPhysical,
        examinedRows:delta.examined, receipt:delta.receipt, changedRows:delta.changedIds.size, dirtyPaintSlots:paint.pendingCountrySlots(), dirtyCountryLabels:labelContent.pendingCountrySlots()};
      if(delta.monthChanged)labelContent.invalidate({countries:false});
      return true;
    }catch (error) {
      if (controller.signal.aborted)return false;
      throw error;
    }finally {
      if (requests.get('territory-apply')===controller) {
        preparedDate=null;prefetchTerritoryPlan=prefetchPhysical=null;catalog.clearPrepared?.();retainCpuResources();
      }
      controller.abort(); finishRequest('territory-apply', controller);
    }
  }
  // Prepare a coherent pair from one request. Independent downloads still
  // run concurrently, and common packet consumers share their in-flight read.
  function coversViewport(target,required){
    return target.context===required.context&&globeChunkSetContains(target.base,required.base)&&physicalAssets.covers(target.physical,required.physical);
  }
  const sameViewportContext=(a,b)=>a.context===b.context&&a.physical.spec.identity===b.physical.spec.identity&&a.physical.lod===b.physical.lod;
  // Two poses can differ only by chunks already decoded. Keep the original
  // job if both poses are waiting for exactly the same remaining resources.
  function sameOutstandingRows(first,next,assets){
    if(first===next)return true;
    const outstanding=rows=>rows.filter(row=>assets.packetState(row)!=='ready');
    return globeChunkSetContains(first,outstanding(next))&&globeChunkSetContains(next,outstanding(first));
  }
  function discardObsoleteViewportPreparation(coverage,selection=coverage.selection){
    viewportDemand='covered';
    coveredSelection=pendingViewOptional?selection:null;
    if(!pendingView)return false;
    if(coversViewport(pendingView,coverage)||pendingViewOptional&&sameViewportContext(pendingView,coverage)){
      navigationRequests.retained++;return false;
    }
    // A truly obsolete required pose must not block or replace the current
    // resident view. Its shared packets remain in the existing cache.
    cancelRequest('view-geometry');pendingView=null;pendingViewOptional=false;
    navigationRequests.superseded++;retainCpuResources();return true;
  }
  function noteViewportUnplanned(){viewportDemand='unknown';coveredSelection=null;}
  function usefulCoveredExtension(target,base,water){
    if(!pendingViewOptional||!coveredSelection||!publishedCoverage({selection:coveredSelection}))return false;
    const current=admitView(territories,water.spec.identity,null,coveredSelection);
    const resident={context:publishedBase.context,base:publishedBase.plan,physical:publishedPhysical.plan};
    return coversPreparedPair(resident,base,water)&&!coversPreparedPair(target,publishedBase,publishedPhysical)&&
      coversPreparedPair(current,base,water)&&coversViewport(current.margin,target);
  }
  function isRevisitCoverage(admission){
    const {ready,framePreserved,temporalPending,publishedMonth,acceptedTerritories}=readFrame();
    const epoch=readVisitEpoch();
    return !!admission&&epoch>0&&ready&&!framePreserved&&!temporalPending&&
      publishedMonth===state.timelineCursor&&acceptedTerritories===territories&&
      admission.physical?.spec.identity===physical?.spec.identity&&
      territorialAssets.wasPublishedBefore?.(admission.base,epoch)===true&&
      physicalAssets.wasPublishedBefore?.(admission.physical,epoch)===true;
  }
  // Borrow only a complete cached pair. Lease both halves before releasing
  // a pending request; never use partial results or retain a second CPU copy.
  function adoptCachedPair(target){
    if(!territorialAssets.prepareCached||!physicalAssets.prepareCached)return false;
    const reused=reusePair(target);
    const parts=reused.base?.parts??territorialAssets.prepareCached(target.base);
    const water=parts&&(reused.physical??physicalAssets.prepareCached(target.physical));
    if(!parts||!water)return false;
    const nextBase=reused.base??{plan:target.base,parts,context:target.context};
    const changed=basePrepared!==nextBase||physical!==water;
    basePrepared=nextBase;physical=water;
    if(changed)onPickingChanged();
    viewFailures.clear();
    const obsolete=!!pendingView;
    pendingView=null;pendingViewOptional=false;retainCpuResources();
    if(!reused.base)territorialAssets.claimCached?.(target.base);
    if(!reused.physical)physicalAssets.claimCached?.(water);
    if(obsolete){cancelRequest('view-geometry');navigationRequests.superseded++;}
    return true;
  }
  function ensureViewportGeometry(admission,retained,{cacheOnlyMargins=false}={}){
    viewportDemand='needed';coveredSelection=null;
    const covered=coversPreparedPair(admission);
    const {ready,framePreserved,temporalPending}=readFrame();
    if(covered&&(!ready||framePreserved||temporalPending))return true;
    const guard=admission.guard,hasGuard=covered&&(guard.base===admission.base&&guard.physical===admission.physical||
      globeChunkSetContains(basePrepared.plan,guard.base)&&physicalAssets.covers(physical.plan,guard.physical));
    if(hasGuard){discardObsoleteViewportPreparation(guard,admission.selection);viewFailures.clear();return true;}
    const planKey=plan=>plan.context+'|'+basePlanKey(plan.base)+'|'+plan.physical.key;
    const hasCoverage=covered||Boolean(retained);
    let target=hasCoverage?admission.margin:admission;
    if(hasCoverage&&!cacheOnlyMargins&&admission.inner&&!admission.inner.memoryOverBudget&&
        !coversPreparedPair(admission.inner)&&!pendingViewOptional)target=admission.inner;
    const key=planKey(target);
    const lodTransition=ready&&!framePreserved&&!temporalPending&&publishedPhysical&&publishedPhysical.plan.lod!==admission.lod;
    // The same cache-only adoption works for same-tier revisits as well
    // as LOD handovers. Never wait for a speculative margin to publish the
    // exact required viewport, even when only that exact plan is cached.
    if(ready&&!framePreserved&&!temporalPending&&!hasCoverage&&
        (!pendingView||planKey(pendingView)!==key)&&adoptCachedPair(admission)){
      if(lodTransition)navigationRequests.synchronousLodPairs++;
      else navigationRequests.synchronousRevisitPairs++;
      return true;
    }
    if(cacheOnlyMargins&&hasCoverage){
      // A covered revisit may extend its guard using existing packets,
      // but may not request fresh data just to extend an optional margin.
      for(const cachedTarget of [...new Set([admission.margin,admission.guard])]){
        if(cachedTarget!==admission&&cachedTarget?.base&&
            !cachedTarget.memoryOverBudget&&adoptCachedPair(cachedTarget)){
          navigationRequests.cachedMarginPairs++;
          return true;
        }
      }
      discardObsoleteViewportPreparation(admission);
      navigationRequests.revisitMarginSkips++;
      return covered;
    }
    // Keep one bounded compatible optional plan until it finishes, while
    // the current view is covered. Required coverage can still supersede
    // it immediately with an exact consumer of the same packet reads.
    if(hasCoverage&&pendingView&&pendingViewOptional&&sameViewportContext(pendingView,target)){
      navigationRequests.retained++;return covered;
    }
    if(pendingView&&coversViewport(pendingView,admission)){
      if(!hasCoverage&&planKey(pendingView)===key){
        territorialAssets.promote(admission.base,25);physicalAssets.promote(admission.physical,25);
        navigationRequests.retained++;return covered;
      }
      if(hasCoverage&&coversViewport(pendingView,guard)){navigationRequests.retained++;return covered;}
    }
    if(!hasCoverage&&pendingView&&!pendingViewOptional&&sameViewportContext(pendingView,target)&&
        sameOutstandingRows(pendingView.base,target.base,territorialAssets)&&
        sameOutstandingRows(pendingView.physical.rows,target.physical.rows,physicalAssets)){
      navigationRequests.retained++;return false;
    }
    // Start a required-only consumer immediately on coverage loss. Shared
    // packet loads are joined before the previous request is aborted.

    if(!viewFailures.allow(key,!covered&&!retained))return covered;
    if(pendingView)navigationRequests.superseded++;
    const controller=startRequest('view-geometry'),epoch=readGeneration(),source=territories;
    pendingView=target;pendingViewOptional=hasCoverage;retainCpuResources();
    navigationRequests.starts++;
    if(hasCoverage)navigationRequests.marginStarts++;else navigationRequests.requiredStarts++;
    const priority=hasCoverage?5:20;
    let wakeup=null;
    preparePair(target,reusePair(target),{signal:controller.signal,priority}).then(([nextBase,nextWater])=>{
      if(!requestCurrent('view-geometry',controller)||readGeneration()!==epoch||territories!==source)return;
      // Never replace a complete prepared pair with an obsolete viewport
      // result. The next frame will plan against the current catalog.
      const latest=readFrame().lastAdmission;
      navigationRequests.completed++;
      // Resident draws can bypass lastAdmission. Recheck their current
      // margin once at completion before scheduling an optional GPU upload.
      const useful=viewportDemand==='covered'?usefulCoveredExtension(target,nextBase,nextWater):
        viewportDemand==='needed'&&latest&&coversPreparedPair(latest,nextBase,nextWater);
      if(!useful){
        navigationRequests.cachedOnly++;return;
      }
      basePrepared=nextBase;physical=nextWater;onPickingChanged();viewFailures.clear();
      wakeup='three-geometry-ready';
    }).catch(cause=>{
      if(!requestCurrent('view-geometry',controller))return;
      controller.abort();
      const required=readFrame().lastAdmission;
      if(!required||viewportDemand!=='needed')return;
      const fatal=planKey(target)===planKey(required)&&!publishedCoverage(required)&&
        !coversPreparedPair(required);
      if(!fatal&&key!==planKey(required.margin??required)&&(!required.inner||key!==planKey(required.inner)))return;
      const result=viewFailures.fail(key,fatal,cause);
      if(fatal){if(!recoverGeometryPressure(cause))failMapPreparation(cause);}
      else if(result==='permanent')reportOptionalError(cause,'주변 지도 형상을 불러오지 못했습니다.','PL-THREE-GEOMETRY');
      wakeup='three-geometry-recheck';
    }).finally(()=>{
      if(requests.get('view-geometry')===controller){
        pendingView=null;pendingViewOptional=false;coveredSelection=null;retainCpuResources();
        // Reconsider the latest demand once, even when only the shared
        // decoded cache was warmed. Never spin a blocked animation frame.
        if(wakeup||viewportDemand!=='covered')invalidate(wakeup??'three-geometry-settled');
      }
      finishRequest('view-geometry',controller);
    });
    return covered;
  }
  function publish(draw,first){
    if(first)initialBackground=null;
    if(publishedPhysical===draw.physical&&publishedBase===draw.basePrepared&&!first)return false;
    publishedPhysical=draw.physical;publishedBase=draw.basePrepared;publishedPlanRevision++;
    const epoch=readVisitEpoch();
    if(!sameVisit()){
      publishedLodContext={generation:readGeneration(),territory:territories.key,physical:physical?.spec.identity};
      publishedLods=0;
    }
    if(Number.isInteger(publishedPhysical.plan.lod))publishedLods|=1<<publishedPhysical.plan.lod;
    territorialAssets.markPublished?.(publishedBase.plan,epoch);
    physicalAssets.markPublished?.(publishedPhysical.plan,epoch);
    prefetchTerritoryPlan=null;
    if(prefetchPhysical?.key===publishedPhysical?.plan.key)prefetchPhysical=null;
    return true;
  }
  function clearPendingView(){pendingView=null;pendingViewOptional=false;noteViewportUnplanned();}
  function clearPending({adoptInitialFrom}={}){
    // Opening the first Core candidate advances the generation. Only transfer
    // finished immutable inputs. setTerritorialFeatures still verifies slots,
    // source hashes and the physical identity before adopting the world.
    if(adoptInitialFrom!==undefined&&preparedDate?.generation===adoptInitialFrom&&
        preparedDate.world&&preparedDate.month===state.timelineCursor){
      preparedDate.generation=readGeneration();
      if(initialBackground)initialBackground.generation=readGeneration();
    }else{
      initialBackground=null;preparedDate=null;
    }
    prefetchTerritoryPlan=prefetchPhysical=null;clearPendingView();
  }
  function restorePublished(){basePrepared=publishedBase;physical=publishedPhysical;paint.markHydroStyle();retainCpuResources();}
  function dispose(){heldWorld=null;clearWorld();clearPending();features=basePrepared=publishedBase=physical=publishedPhysical=null;temporalInputs.reset();}
  return Object.freeze({get territories(){return territories;},get activeSlots(){return activeSlots;},get activeSlotByKey(){return activeSlotByKey;},
    descendantsOf:temporalInputs.descendantsOf,get features(){return features;},get basePrepared(){return basePrepared;},get physical(){return physical;},get pendingView(){return pendingView;},get requiredPending(){return !!pendingView&&!pendingViewOptional;},
    get publishedBase(){return publishedBase;},get publishedPhysical(){return publishedPhysical;},get publishedPlanRevision(){return publishedPlanRevision;},
    preparePhysicalContext,prepareDatedTerritories,initialWorld,initialPreviewPair,setTerritorialFeatures,releasePreparedStartupResources,ensureViewportGeometry,publishedCoverage,isRevisitCoverage,coversPreparedPair,
    hasPublishedLod:lod=>sameVisit()&&Boolean(publishedLods&(1<<lod)),discardObsoleteViewportPreparation,noteViewportUnplanned,
    retainCpuResources,prepareWorld,clearWorld,holdWorld,failWorld,worldError:()=>world?.error,worldStatus:()=>world?.error?'failed':world?.pair?'decoded':world?'loading':'idle',publish,clearPending,clearPendingView,restorePublished,clearFeatures:()=>{features=null;},
    resetTemporal:()=>temporalInputs.reset(),temporalStats:()=>({...temporalStats,...temporalReuse}),navigationRequestStats:()=>({...navigationRequests,pendingOptional:!!pendingView&&pendingViewOptional}),dispose});
}
