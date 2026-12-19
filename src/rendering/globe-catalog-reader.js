import { createRenderPacketCache, GLOBE_NAVIGATION_CACHE_REUSE } from './render-cache-budget.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { globeTerritoryKey } from './globe-mesh.js';
import { globeHistoryMonthKey, createGlobeHistoryIndex, encodeGlobeHistoricalViews } from './globe-history-index.js';
import { collectGlobeHistoryPages, validateGlobeHistoryDirectory } from './globe-history-catalog.js';
import { collectGlobeSpatialPages } from './globe-spatial-catalog.js';
import { collectGlobePhysicalPages } from './globe-physical-catalog.js';
import { catalogCovers } from './globe-view-planner.js';
import { createGlobePlanFailures } from './globe-view-mesh-assets.js';

const emptySelection=Object.freeze({key:null,pages:[],territorialSource:null,physicalSource:null,bytes:0});

/** Own the active descriptor set and its single supersedable viewport read. */
export function createGlobeCatalogReader({spec,cacheBudget,residency,load,territorialAssets,physicalAssets,planner,
  readHistory,readScene,onChanged,onRequiredError,onOptionalError,invalidate,onRequiredReady=()=>{}}){
  const worldKey={},activeKey={},preparedKey={},standby=new Map(),speculativeStandby=new Set(),selectionBuilds=new Map();
  const speculativeCatalogLimit=Math.min(cacheBudget.neighborBytes,Math.floor(cacheBudget.totalRenderBytes*.04));
  const pages=createRenderPacketCache({byteBudget:cacheBudget.neighborBytes,entryLimit:64,residency,
    ...GLOBE_NAVIGATION_CACHE_REUSE,speculativeByteBudget:Math.floor(speculativeCatalogLimit/2),speculativeEntryLimit:96,estimateExtraBytes:value=>value.estimatedBytes});
  let speculativeSelectionBytes=0;
  let active=emptySelection,pending=null,preparedSelection=null,prepareRevision=0;
  const marginFailures=createGlobePlanFailures({residency,onRetry:()=>invalidate('three-catalog-memory-recovered')});
  const counters={selectionsBuilt:0,preparedHits:0,requiredReads:0,marginReads:0,promotions:0,standbyHits:0,prefetchSelections:0,synchronousStandbyHits:0,joinedSelections:0,retainedViewportReads:0,supersededViewportReads:0,unusedSelectionsCached:0,synchronousPageSelections:0,reusedTerritorialSources:0,reusedPhysicalSources:0,territorialSourceBuilds:0,physicalSourceBuilds:0,requiredOnlyRequests:0,synchronousPageReads:0,normalizedPageHits:0,normalizedPagesBuilt:0,cachedMarginHits:0,revisitMarginSkips:0,cacheOnlyPrefetchHits:0,cacheOnlyPrefetchMisses:0};
  const {catalogRequest,navigationMargins}=planner;
  // Each verified immutable page can retain at most one normalized
  // directory/id variant. The weak key follows the decoded page lifetime;
  // a different historical/physical directory is validated independently.
  const normalizedPages=new WeakMap();
  function pageMemo(directory,id,value,prepare){
    const prior=normalizedPages.get(value);
    if(prior?.directory===directory&&prior.id===id){counters.normalizedPageHits++;return prior.rows;}
    const rows=prepare();normalizedPages.set(value,{directory,id,rows});counters.normalizedPagesBuilt++;return rows;
  }
  function readCatalogPage(page,signal,priority) {
    signal?.throwIfAborted();
    const row=page.spec,key=page.kind+':'+row.sha256;
    const ready=priority>=0?pages.peek(key):undefined;
    if(ready){pages.claimReady(key);counters.synchronousPageReads++;return ready;}
    return pages.read(key,async(readSignal,readPriority)=>{
      const value=await load(row,page.kind,{signal:readSignal,priority:readPriority});
      // Charge the bounded normalized row wrappers to the same page cache.
      // Existing selection estimates still cover assembled indexes.
      return {value,estimatedBytes:row.decodedBytes*3+(Array.isArray(value?.entries)?value.entries.length*128:0)};
    },signal,{priority});
  }
  const catalogBytes=pages=>pages.reduce((sum,page)=>sum+page.spec.decodedBytes*3,0);
  function dropStandby(selection){
    if(standby.get(selection.key)!==selection)return;
    standby.delete(selection.key);
    if(speculativeStandby.delete(selection))speculativeSelectionBytes-=selection.bytes;
    residency.remove(selection);
  }
  function keepStandby(selection,{speculative=false}={}){
    if(!selection.key||!selection.bytes||selection===active||selection===preparedSelection||worldSelections.has(selection))return false;
    const prior=standby.get(selection.key);
    // Speculation must not replace a catalog already used by the viewer.
    if(prior===selection||speculative&&prior&&!speculativeStandby.has(prior))return false;
    if(speculative&&selection.bytes>speculativeCatalogLimit)return false;
    if(prior)dropStandby(prior);
    standby.set(selection.key,selection);
    if(speculative){speculativeStandby.add(selection);speculativeSelectionBytes+=selection.bytes;}
    residency.set(selection,{extraBytes:selection.bytes,protected:false,lastUsed:performance.now(),evictionPriority:speculative?0:1,evict:()=>dropStandby(selection)});
    // The two optional entries are separate from the four visited entries.
    // Global pressure reclaims speculative descriptors before foreground ones.
    while(speculativeStandby.size>2||speculativeSelectionBytes>speculativeCatalogLimit)dropStandby(speculativeStandby.values().next().value);
    while(standby.size-speculativeStandby.size>4){
      const oldest=[...standby.values()].find(row=>!speculativeStandby.has(row));
      dropStandby(oldest);
    }
    return true;
  }
  function clearStandby(){for(const row of [...standby.values()])dropStandby(row);}
  function findStandby(request){
    let cached=standby.get(request.key);
    if(!cached)for(const candidate of standby.values()){
      if(catalogCovers(candidate,request)&&(!cached||candidate.bytes<cached.bytes))cached=candidate;
    }
    return cached&&catalogCovers(cached,request)?cached:null;
  }
  const samePages=(a,b)=>a.length===b.length&&a.every((id,i)=>id===b[i]);
  // Reuse the two immutable descriptor sources independently. Only inspect
  // already accounted active/prepared/standby selections; this adds no
  // independent resident cache or hidden reference across asynchronous work.
  function reusableSources(request){
    let territory=null,physical=null;
    for(const candidate of [active,preparedSelection,...standby.values()]){
      if(!candidate?.key)continue;
      if(!territory&&candidate.datedDirectory===request.datedDirectory&&candidate.territorialSource&&samePages(candidate.historical,request.historical)&&
        samePages(candidate.territorial,request.territorial))territory=candidate.territorialSource;
      if(!physical&&candidate.physicalSource&&candidate.context===request.context&&
        samePages(candidate.physical,request.physical))physical=candidate.physicalSource;
      if(territory&&physical)break;
    }
    return {territory,physical};
  }
  function assembleSelection(request,results,sources=reusableSources(request)){
    const n=request.historical.length,m=n+request.territorial.length;
    let territorialSource=sources.territory,physicalSource=sources.physical;
    if(territorialSource)counters.reusedTerritorialSources++;
    else{
      const historical=n?collectGlobeHistoryPages(request.datedDirectory??readHistory(),request.historical,results.slice(0,n).map(row=>row.value),{pageMemo}):null;
      const territorial=collectGlobeSpatialPages(spec.territorialCatalog,request.territorial,results.slice(n,m).map(row=>row.value),{pageMemo});
      territorialSource=territorialAssets.createSelection(territorial,historical);counters.territorialSourceBuilds++;
    }
    if(physicalSource)counters.reusedPhysicalSources++;
    else{
      const physical=collectGlobePhysicalPages(request.context,request.physical,results.slice(m).map(row=>row.value),{pageMemo});
      physicalSource=physicalAssets.createDescriptor(request.context,physical);counters.physicalSourceBuilds++;
    }
    counters.selectionsBuilt++;
    // Retain the original conservative full selection estimate even when
    // sources are shared. Admission and eviction remain budgeted.
    return {...request,territorialSource,physicalSource,bytes:catalogBytes(request.pages)};
  }
  function assembleReadySelection(request,priority=25){
    const sources=reusableSources(request);
    const m=request.historical.length+request.territorial.length,results=[];
    for(let i=0;i<request.pages.length;i++){
      // A complete matching retained source is already validated. Its raw
      // pages may have been evicted; never fetch them again just to assemble.
      if(i<m?sources.territory:sources.physical){results.push(null);continue;}
      const page=request.pages[i],entry=pages.peek(page.kind+':'+page.spec.sha256);
      if(!entry)return null;
      results.push(entry);
    }
    const selection=assembleSelection(request,results,sources);
    if(priority>=0)for(let i=0;i<results.length;i++){
      if(!results[i])continue;
      const page=request.pages[i];pages.claimReady(page.kind+':'+page.spec.sha256);
    }
    counters.synchronousPageSelections++;
    return selection;
  }
  async function readCatalogSelection(request,signal,priority=20,claim=null) {
    signal?.throwIfAborted();
    if(catalogCovers(active,request))return active;
    // A previous padded selection is also a valid hit for a smaller
    // required request, provided every page and physical identity match.
    const cached=findStandby(request);
    if(cached){
      standby.delete(cached.key);standby.set(cached.key,cached);
      counters.standbyHits++;return cached;
    }
    const bytes=catalogBytes(request.pages);
    if(claim&&bytes>cacheBudget.totalRenderBytes/4)return null;
    if(!selectionBuilds.has(request.key)){
      const synchronous=assembleReadySelection(request,priority);
      if(synchronous)return synchronous;
    }
    // Each caller leases the same packet reads independently. Share the
    // expensive descriptor assembly too, without tying its lifetime to
    // whichever caller happened to start first.
    const buildKey=request.key;
    let build=selectionBuilds.get(buildKey);
    if(!build){build={users:0,selection:null};selectionBuilds.set(buildKey,build);}
    else counters.joinedSelections++;
    build.users++;
    try{
      const results=new Array(request.pages.length),physicalStart=request.historical.length+request.territorial.length;
      for(;;){
        signal?.throwIfAborted();
        if(build.selection)return build.selection;
        if(catalogCovers(active,request))return build.selection=active;
        const ready=findStandby(request);
        if(ready)return build.selection=ready;
        const needed=[];
        {
          // Borrow only currently resident sources at assembly. If their
          // owner retires during I/O, the next pass reads the missing half.
          const sources=reusableSources(request);
          for(let i=0;i<results.length;i++){
            if(!results[i]&&!(i<physicalStart?sources.territory:sources.physical))needed.push(i);
          }
          if(!needed.length)return build.selection=assembleSelection(request,results,sources);
        }
        if(claim){
          const missing=needed.map(i=>request.pages[i]).filter(page=>pages.packetState(page.kind+':'+page.spec.sha256)==='missing');
          if(!pages.canSpeculate(catalogBytes(missing),missing.length))return null;
          for(const page of missing)if(!claim(page.spec,page.kind))return null;
        }
        await Promise.all(needed.map(async i=>{results[i]=await readCatalogPage(request.pages[i],signal,priority);}));
      }
    }finally{
      if(--build.users===0&&selectionBuilds.get(buildKey)===build)selectionBuilds.delete(buildKey);
    }
  }
  async function warmSelection(request,signal,priority,claim){
    if(!catalogCovers(active,request)&&!findStandby(request)&&catalogBytes(request.pages)>speculativeCatalogLimit)return null;
    const selection=await readCatalogSelection(request,signal,priority,claim);
    signal.throwIfAborted();
    if(selection&&keepStandby(selection,{speculative:true}))counters.prefetchSelections++;
    return selection;
  }
  let worldSelections=new Set();
  function syncWorldLease(){
    let bytes=0;
    for(const selection of worldSelections)if(selection!==active&&selection!==preparedSelection)bytes+=selection.bytes;
    if(bytes)residency.set(worldKey,{protected:true,extraBytes:bytes});
    else residency.remove(worldKey);
  }
  function retainWorld(candidate,displayed){
    worldSelections=new Set([candidate,displayed].filter(Boolean));
    for(const selection of worldSelections)dropStandby(selection);
    syncWorldLease();
  }
  function clearPrepared(){prepareRevision++;preparedSelection=null;residency.remove(preparedKey);syncWorldLease();}
  async function prepareCatalogSelection(prepared,identity,signal,priority=20,claim=null,visibility=null){
    const required=!claim&&priority>=10,revision=required?++prepareRevision:prepareRevision;
    for(;;){
      signal.throwIfAborted();
      // Startup and date changes must not wait for guard-region downloads.
      const request=required?catalogRequest(prepared,identity,visibility,0):navigationCatalogRequests(prepared,identity,visibility).padded;
      let selection;
      if(required&&catalogCovers(preparedSelection,request)){
        selection=preparedSelection;counters.preparedHits++;
      }else{
        if(required)counters.requiredReads++;
        selection=await readCatalogSelection(request,signal,priority,claim);
      }
      signal.throwIfAborted();
      if(!selection)return null;
      if(catalogCovers(selection,catalogRequest(prepared,identity,visibility,0))){
        if(required&&revision===prepareRevision&&selection!==active&&selection!==preparedSelection){
          dropStandby(selection);preparedSelection=selection;residency.set(preparedKey,{protected:true,extraBytes:selection.bytes});syncWorldLease();
        }
        return selection;
      }
      if(claim)return null;
    }
  }
  function activate(selection){
    clearPrepared();
    if(selection===active)return;
    const previous=active;dropStandby(selection);active=selection;
    if(selection.bytes)residency.set(activeKey,{protected:true,extraBytes:selection.bytes});
    else residency.remove(activeKey);
    syncWorldLease();keepStandby(previous);onChanged();
  }
  function cancel(){
    const previous=pending;pending=null;marginFailures.clear();clearPrepared();
    previous?.controller.abort();
  }
  function navigationCatalogRequests(prepared,identity,visibility=null,needed=catalogRequest(prepared,identity,visibility,0),scene=readScene(),requiredFirst=false) {
    // An uncovered viewport needs exactly the mandatory pages first.
    // Margin probes cannot improve the current frame and must not be
    // repeated on every retry while the mandatory selection is absent.
    if(requiredFirst&&!catalogCovers(active,needed))return {needed,guard:needed,padded:needed};
    const requiredKeys=new Set(needed.pages.map(page=>page.kind+':'+page.spec.sha256));
    const marginLimit=Math.min(cacheBudget.neighborBytes,cacheBudget.totalRenderBytes/4);
    for(const padding of scene.recovering||scene.ready===false||scene.temporalPending?[]:navigationMargins()){
      const padded=catalogRequest(prepared,identity,visibility,padding);
      // Do not count pages already admitted in the active catalog as
      // incremental margin I/O. The exact required request is never capped.
      const extra=padded.pages.filter(page=>!requiredKeys.has(page.kind+':'+page.spec.sha256)&&
        !pages.has(page.kind+':'+page.spec.sha256));
      if(catalogCovers(active,padded)||catalogBytes(extra)<=marginLimit&&catalogBytes(padded.pages)<=Math.max(catalogBytes(needed.pages),cacheBudget.totalRenderBytes/4))
        return {needed,guard:catalogRequest(prepared,identity,visibility,Math.ceil(padding*2/3)),padded};
    }
    return {needed,guard:needed,padded:needed};
  }
  function ensure(prepared,identity,{requiredOnly=false,cacheOnlyMargin=()=>false}={}){
    const needed=catalogRequest(prepared,identity,null,0);
    const covered=catalogCovers(active,needed),scene=readScene();
    const sameContext=job=>job.generation===scene.generation&&job.territoryKey===prepared.key&&job.request.context.identity===identity;
    if(pending&&!sameContext(pending)){pending.controller.abort();pending=null;counters.supersededViewportReads++;}
    if(!covered){
      const cached=findStandby(needed);
      if(cached){
        // The descriptor set is already decoded and complete. Avoid an
        // additional deferred visual frame just to resolve a cache promise.
        // Keep a compatible in-flight read useful for the next movement.
        // Its completion is revalidated against the then-current viewport.
        activate(cached);
        if(pending)counters.retainedViewportReads++;
        counters.standbyHits++;counters.synchronousStandbyHits++;return active;
      }
      if(!pending||pending.request.key!==needed.key){
        try{
          const synchronous=assembleReadySelection(needed);
          if(synchronous){activate(synchronous);return active;}
        }catch(cause){onRequiredError(cause);return null;}
      }
      counters.requiredOnlyRequests++;
    }
    if(covered&&(scene.ready===false||requiredOnly))return active;
    const {guard,padded}=navigationCatalogRequests(prepared,identity,null,needed,scene,true);
    if(catalogCovers(active,guard))return active;
    // A warmed subset of the requested margin can unlock nearby geometry
    // immediately. Only promote a strict superset of the entire active view.
    if(covered&&speculativeStandby.size){
      let wider=active;
      for(const candidate of speculativeStandby){
        if(candidate.pages.length>wider.pages.length&&catalogCovers(candidate,active)&&catalogCovers(padded,candidate))wider=candidate;
      }
      if(wider!==active){
        activate(wider);counters.cachedMarginHits++;
        if(catalogCovers(active,guard))return active;
      }
    }
    // A covered viewport has no deadline for its optional margin. Do not
    // restart an already admitted read just because the guard moved.
    if(covered&&pending&&sameContext(pending)&&!scene.recovering&&!scene.temporalPending){
      counters.retainedViewportReads++;return active;
    }
    if(pending&&catalogCovers(pending.request,needed)){
      if(!covered&&pending.request.key===needed.key){
        for(const page of needed.pages)if(pages.promote(page.kind+':'+page.spec.sha256,25))counters.promotions++;
        return null;
      }
      // Never await a padded Promise.all after leaving published coverage.
      // The new exact request joins shared page reads before cancelling the
      // old consumer; unrelated margin failures cannot block the viewport.
      if(covered&&catalogCovers(pending.request,guard))return active;
    }
    if(covered&&(catalogCovers(active,padded)||!marginFailures.allow(padded.key,false)))return active;
    if(covered&&cacheOnlyMargin(active)){
      // Prefer a complete previously assembled wider selection. If it is
      // absent, compose only from ready pages; neither path starts I/O.
      for(const desired of [...new Set([padded,guard])]){
        if(catalogCovers(active,desired))continue;
        try{
          const cached=findStandby(desired)??(!selectionBuilds.has(desired.key)?assembleReadySelection(desired):null);
          if(cached){activate(cached);counters.cachedMarginHits++;return active;}
        }catch(cause){
          if(marginFailures.fail(desired.key,false,cause)==='permanent')onOptionalError(cause);
          break;
        }
      }
      counters.revisitMarginSkips++;return active;
    }
    const request=covered?padded:needed,priority=covered?5:25;
    const previous=pending,controller=new AbortController(),job={controller,request,generation:scene.generation,territoryKey:prepared.key,optional:covered};
    pending=job;
    if(covered)counters.marginReads++;else counters.requiredReads++;
    // Required pages join and promote margin reads without waiting for
    // pages outside the current viewport.
    if(previous&&!covered)for(const page of request.pages)if(pages.promote(page.kind+':'+page.spec.sha256,priority))counters.promotions++;
    readCatalogSelection(request,controller.signal,priority).then(selection=>{
      if(pending!==job||controller.signal.aborted)return;
      const scene=readScene();
      if(scene.generation!==job.generation||scene.identity!==job.request.context.identity||scene.territories?.key!==job.territoryKey)return;
      const {needed:current,guard:inner}=navigationCatalogRequests(scene.territories,scene.identity,null,undefined,scene,true);
      const requiredMissing=!catalogCovers(active,current);
      if(catalogCovers(selection,current)&&(requiredMissing||!catalogCovers(active,inner)&&catalogCovers(selection,inner))){
        activate(selection);
        // The accepted catalog can release mandatory geometry preparation
        // immediately. This callback cannot certify pixels or activate GPU
        // resources; it is not used for startup, dated or optional margins.
        if(requiredMissing&&!job.optional)onRequiredReady(selection,scene);
      }else if(keepStandby(selection,{speculative:job.optional}))counters.unusedSelectionsCached++;
      marginFailures.clear();
    }).catch(cause=>{
      if(pending!==job||controller.signal.aborted)return;
      controller.abort();
      const scene=readScene();
      if(scene.identity!==job.request.context.identity||scene.generation!==job.generation||scene.territories?.key!==job.territoryKey)return;
      const {needed:current,padded:latest}=navigationCatalogRequests(scene.territories,scene.identity,null,undefined,scene,true);
      if(!peekSelection(current)&&request.key===current.key){onRequiredError(cause);return;}
      if(request.key!==latest.key)return; // obsolete optional failure is not a current viewport error
      const result=marginFailures.fail(request.key,false,cause);
      if(result==='permanent')onOptionalError(cause);
    }).finally(()=>{
      if(pending===job){pending=null;invalidate('three-catalog-pages-ready');}
    });
    if(previous){counters.supersededViewportReads++;previous.controller.abort();}
    return covered?active:null;
  }
  // Read-only coverage query for an already displayed tier. No activation,
  // packet request, cache promotion, or modification of the target plan.
  const peekSelection=request=>catalogCovers(active,request)?active:findStandby(request);
  function warmCachedSelection(request){
    const existing=peekSelection(request);
    if(existing){counters.cacheOnlyPrefetchHits++;return existing;}
    if(catalogBytes(request.pages)>speculativeCatalogLimit||selectionBuilds.has(request.key)){
      counters.cacheOnlyPrefetchMisses++;return null;
    }
    const selection=assembleReadySelection(request,-8);
    if(!selection){counters.cacheOnlyPrefetchMisses++;return null;}
    if(keepStandby(selection,{speculative:true}))counters.prefetchSelections++;
    counters.cacheOnlyPrefetchHits++;return selection;
  }
  return {prepare:prepareCatalogSelection,prefetch:readCatalogSelection,retainWorld,warmSelection,warmCachedSelection,peekSelection,ensure,activate,cancel,clearPrepared,
    reset(){cancel();activate(emptySelection);clearStandby();},clearFailure:marginFailures.clear,
    get active(){return active;},get pending(){return pending?.request??null;},get requiredPending(){return !!pending&&!pending.optional;},
    cancelUnused:pages.cancelUnused,stats:()=>({cache:pages.stats(),activePages:active.pages.length,activeBytes:active.bytes,preparedBytes:preparedSelection?.bytes??0,standbySelections:standby.size,speculativeSelections:speculativeStandby.size,speculativeSelectionBytes,speculativeCatalogLimit,pendingSelectionBuilds:selectionBuilds.size,...counters}),
    dispose(){cancel();retainWorld(null);clearStandby();pages.dispose();residency.remove(activeKey);active=emptySelection;}};
}

/** Immutable historical identity and directory owner; arrays remain stable for paint and labels. */
export function createGlobeHistorySource({spec,load,residency,onChanged}){
  const baseSlots=spec.countrySlots;
  const slots = [...baseSlots];
  const slotByKey = new Map(slots.map(({id, geometry}, slot) => [globeTerritoryKey(id, geometry), slot]));
  const labelsBySlot = baseSlots.map(row => spec.countryLabels[row.id]);
  const refs = slots.map(({id}) => normalizeObjectRef({domain:'territorial', type:'entity', id}));
  let historyIndex = createGlobeHistoryIndex(encodeGlobeHistoricalViews([]), baseSlots.length);
  let historyLoaded = false, historyCatalogBytes = 0, historyDirectory=null;
  const historyCatalogKey = {};
  if (!Number.isSafeInteger(spec.historySlotCount)||spec.historySlotCount<0||!spec.historyCatalog)throw Error('Missing Three.js history catalog');
  const countryCount = baseSlots.length+spec.historySlotCount;
  const baseTerritories = historyIndex.base;
  const historyCatalogCache=createRenderPacketCache({byteBudget:Infinity,entryLimit:1});
  const dev=spec.developmentHistory;
  const intervals=dev?.intervals.map(globeHistoryMonthKey);
  const interval=month=>{
    const point=globeHistoryMonthKey(month);
    return intervals.findLastIndex(start=>start<=point);
  };
  async function developmentView(month,signal){
    const i=interval(month);
    if(i===interval(spec.physicalMonth))return baseTerritories;
    const target=dev.intervals[i];
    return historyCatalogCache.read(target,async readSignal=>{
      const query=new URLSearchParams({month:target,project:dev.project,identity:dev.identity});
      const response=await fetch('/__frontend/history?'+query,{signal:readSignal,cache:'no-store'});
      if(!response.ok)throw Error(await response.text());
      const receipt=await response.json();
      const catalog=await load(receipt,'catalog',{signal:readSignal,priority:20});
      readSignal.throwIfAborted();
      validateGlobeHistoryDirectory(catalog,{lodVersion:spec.lodVersion});
      const index=createGlobeHistoryIndex(catalog.history,baseSlots.length,{timeline:catalog.historyTimeline,
        physicalIdentities:[spec.physical,...catalog.physicalContexts].map(row=>row.identity)});
      const prepared=index.territoriesAt(target);
      if(catalog.historyTimeline[0]?.[0]!==target||!prepared.view||!Array.isArray(catalog.owners)||catalog.owners.length>65536)
        throw Error('Invalid development view');
      const positions=new Map();
      catalog.historicalCountries.forEach((row,j)=>{
        const key=globeTerritoryKey(row.id,row.geometry);
        if(dev.keys[row.slot-baseSlots.length]!==key||positions.has(row.slot))throw Error('Unexpected historical slot');
        positions.set(row.slot,j);
      });
      if(prepared.slots.some(slot=>slot>=baseSlots.length&&!positions.has(slot)))throw Error('Incomplete historical slots');
      for(const row of catalog.historicalCountries){
        slots[row.slot]=row;labelsBySlot[row.slot]=row.label;
        refs[row.slot]=normalizeObjectRef({domain:'territorial',type:'entity',id:row.id});
      }
      catalog.positions=positions;catalog.baseCount=baseSlots.length;
      historyDirectory=catalog;
      historyCatalogBytes=receipt.decodedBytes*3;
      residency.set(historyCatalogKey,{protected:true,extraBytes:historyCatalogBytes});onChanged();
      return {...prepared,key:'development:'+target,directory:catalog,view:{...prepared.view,owners:catalog.owners}};
    },signal,{priority:20});
  }
  function installHistoryCatalog(catalog) {
    if (historyLoaded)return;
    validateGlobeHistoryDirectory(catalog,{lodVersion:spec.lodVersion,slotCount:countryCount-baseSlots.length});
    if (catalog.physicalContexts.some(row=>row.identity===spec.physical.identity))throw Error('Duplicate base physical context');
    const index = createGlobeHistoryIndex(catalog.history, baseSlots.length, {timeline:catalog.historyTimeline,
      physicalIdentities:[spec.physical, ...catalog.physicalContexts].map(row => row.identity)});
    const keys = new Set(slotByKey.keys()), identities = catalog.historicalCountries.map(row => {
      const key = globeTerritoryKey(row.id, row.geometry), ref = normalizeObjectRef({domain:'territorial', type:'entity', id:row.id});
      if (keys.has(key)||!ref)throw Error('Invalid or duplicate historical territory identity');
      keys.add(key); return {row, key, ref};
    });
    historyDirectory=catalog;
    for (const {row, key, ref} of identities) {
      const slot = slots.length; slots.push(row); slotByKey.set(key, slot);
      labelsBySlot.push(row.label); refs.push(ref);
    }
    historyIndex = index; historyLoaded = true;
    historyCatalogBytes = spec.historyCatalog.decodedBytes*3;
    residency.set(historyCatalogKey, {protected:true, extraBytes:historyCatalogBytes}); onChanged();
  }
  async function ensureHistoryCatalog(signal, priority = 20) {
    if (historyLoaded)return true;
    await historyCatalogCache.read('history-catalog', async(readSignal, readPriority) => {
      const catalog = await load(spec.historyCatalog,'catalog', {signal:readSignal, priority:readPriority});
      readSignal.throwIfAborted(); installHistoryCatalog(catalog); return true;
    }, signal, {priority});
    signal?.throwIfAborted(); return historyLoaded;
  }
  const physicalDirectoryFor=identity=>identity===spec.physical.identity?spec.physical:
    historyDirectory?.physicalContexts.find(row=>row.identity===identity);
  const hasPhysicalSource=identity=>Boolean(physicalDirectoryFor(identity));
  async function requirePhysicalSource(month, identity, signal) {
    if(dev){
      const prepared=await developmentView(month,signal);
      if(identity!==spec.physical.identity&&!prepared.directory?.physicalContexts.some(row=>row.identity===identity))
        throw Error('Mismatched development physical context');
      return identity;
    }
    if (!hasPhysicalSource(identity))await ensureHistoryCatalog(signal);
    if (!hasPhysicalSource(identity))
      throw Object.assign(Error(`${month}에 준비된 Three.js 물리 지도가 없습니다.`), {code:'PL-THREE-MONTH'});
    return identity;
  }
  // The packed timeline already contains Core's geometry selection for each
  // interval. Use it only for prefetch. Publication still checks Core's live
  // membership, versions and content identities in the scene owner.
  async function previewTerritories(month, signal) {
    if(dev)return developmentView(month,signal);
    if (!historyLoaded&&month===spec.physicalMonth)return baseTerritories;
    await ensureHistoryCatalog(signal);
    return historyIndex.territoriesAt(month);
  }
  async function requireTerritorialGeometry(month, references, signal) {
    if(dev){
      const prepared=await developmentView(month,signal);
      if(references.size!==prepared.slots.length||prepared.slots.some(i=>{
        const {id,geometry}=slots[i],ref=references.get(id);
        return !ref||globeTerritoryKey(id,ref)!==globeTerritoryKey(id,geometry)||
          ref.contentSha256!==undefined&&ref.contentSha256!==geometry.contentSha256;
      }))throw Error('Development territory references disagree with Core');
      return prepared;
    }
    const find = () => {
      const active = [];
      for (const [id, reference] of references) {
        const slot = slotByKey.get(globeTerritoryKey(id, reference));
        if (slot===undefined||!reference||(reference.contentSha256!==undefined&&reference.contentSha256!==slots[slot].geometry.contentSha256))return null;
        active.push(slot);
      }
      if(!historyLoaded&&spec.hasAlternateBaseBorders&&month!==spec.physicalMonth)return null;
      return historyIndex.find(active.sort((a, b) => a-b),month);
    };
    let match = find();
    if (!match&&!historyLoaded) {await ensureHistoryCatalog(signal); match = find();}
    if (!match)throw Object.assign(Error(`${month}에 준비된 Three.js 영토 형상이 없습니다.`), {code:'PL-THREE-IDENTITY'});
    return match;
  }
  return {baseSlots,baseTerritories,countryCount,slots,refs,labelsBySlot,
    get index(){return historyIndex;},get loaded(){return historyLoaded;},get directory(){return historyDirectory;},get bytes(){return historyCatalogBytes;},
    ensure:ensureHistoryCatalog,previewTerritories,requireTerritorial:requireTerritorialGeometry,requirePhysical:requirePhysicalSource,hasPhysical:hasPhysicalSource,
    stats:()=>({loaded:historyLoaded,estimatedBytes:historyCatalogBytes,totalPages:historyDirectory?.pages.length??0}),
    dispose(){historyCatalogCache.dispose();residency.remove(historyCatalogKey);historyDirectory=null;}};
}
