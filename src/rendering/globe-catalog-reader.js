import { createRenderPacketCache, GLOBE_NAVIGATION_CACHE_REUSE } from './render-cache-budget.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { globeTerritoryKey } from './globe-mesh.js';
import { createGlobeHistoryIndex } from './globe-history-index.js';
import { collectGlobeHistoryPages, validateGlobeHistoryDirectory } from './globe-history-catalog.js';
import { collectGlobeSpatialPages } from './globe-spatial-catalog.js';
import { collectGlobePhysicalPages } from './globe-physical-catalog.js';
import { catalogCovers } from './globe-view-planner.js';

const emptySelection=Object.freeze({key:null,pages:[],territorialSource:null,physicalSource:null,bytes:0});

/** Own the active descriptor set and its single supersedable viewport read. */
export function createGlobeCatalogReader({spec,cacheBudget,residency,load,territorialAssets,physicalAssets,planner,
  readHistory,readScene,onChanged,onRequiredError,onOptionalError,invalidate}){
  const activeKey={};
  const pages=createRenderPacketCache({byteBudget:cacheBudget.neighborBytes,entryLimit:64,residency,
    ...GLOBE_NAVIGATION_CACHE_REUSE,estimateExtraBytes:value=>value.estimatedBytes});
  let active=emptySelection,pending=null,failedKey=null;
  const {catalogRequest,navigationMargins}=planner;
  async function readCatalogPage(page,signal,priority) {
    const row=page.spec,key=page.kind+':'+row.sha256;
    return pages.read(key,async(readSignal,readPriority)=>({
      value:await load(row,page.kind,{signal:readSignal,priority:readPriority}),estimatedBytes:row.decodedBytes*3,
    }),signal,{priority});
  }
  const catalogBytes=pages=>pages.reduce((sum,page)=>sum+page.spec.decodedBytes*3,0);
  async function readCatalogSelection(request,signal,priority=20,claim=null) {
    if(catalogCovers(active,request))return active;
    const bytes=catalogBytes(request.pages);
    if(claim&&bytes>cacheBudget.totalRenderBytes/4)return null;
    // Required pages may exceed a heuristic allowance, but the load gate
    // still bounds real in-flight allocations.
    if (claim)for (const page of request.pages)
      if (!pages.has(page.kind+':'+page.spec.sha256)&&!claim(page.spec,page.kind))return null;
    const results=await Promise.all(request.pages.map(page=>readCatalogPage(page,signal,priority)));
    signal?.throwIfAborted();
    const n=request.historical.length,m=n+request.territorial.length;
    const historical=n?collectGlobeHistoryPages(readHistory(),request.historical,results.slice(0,n).map(row=>row.value)):null;
    const territorial=collectGlobeSpatialPages(spec.territorialCatalog,request.territorial,results.slice(n,m).map(row=>row.value));
    const physical=collectGlobePhysicalPages(request.context,request.physical,results.slice(m).map(row=>row.value));
    return {...request,territorialSource:territorialAssets.createSelection(territorial,historical),
      physicalSource:physicalAssets.createDescriptor(request.context,physical),bytes};
  }
  async function prepareCatalogSelection(prepared,identity,signal,priority=20,claim=null,visibility=null) {
    for (;;) {
      const {padded:request}=navigationCatalogRequests(prepared,identity,visibility);
      const selection=await readCatalogSelection(request,signal,priority,claim);
      signal.throwIfAborted();
      if (!selection||catalogCovers(selection,navigationCatalogRequests(prepared,identity,visibility).needed))return selection;
      if (claim)return null;
    }
  }
  function activate(selection){
    if(selection===active)return;
    active=selection;
    if(selection.bytes)residency.set(activeKey,{protected:true,extraBytes:selection.bytes});
    else residency.remove(activeKey);
    onChanged();
  }
  function cancel(){
    const previous=pending;pending=null;failedKey=null;
    previous?.controller.abort();
  }
  function navigationCatalogRequests(prepared,identity,visibility=null) {
    const needed=catalogRequest(prepared,identity,visibility,0);
    for(const padding of readScene().recovering?[]:navigationMargins()){
      const padded=catalogRequest(prepared,identity,visibility,padding);
      if(catalogBytes(padded.pages)<=cacheBudget.totalRenderBytes/4)
        return {needed,guard:catalogRequest(prepared,identity,visibility,padding/2),padded};
    }
    return {needed,guard:needed,padded:needed};
  }
  function ensure(prepared,identity){
    const {needed,guard,padded}=navigationCatalogRequests(prepared,identity);
    const covered=catalogCovers(active,needed);
    if(catalogCovers(active,guard))return active;
    if(pending&&(covered||catalogCovers(pending.request,needed)))return covered?active:null;
    if(catalogCovers(active,padded)||covered&&failedKey===padded.key)return active;
    const previous=pending,controller=new AbortController(),job={controller,request:padded,generation:readScene().generation};
    pending=job;
    // Join the new consumers before detaching the superseded request.
    readCatalogSelection(padded,controller.signal).then(selection=>{
      if(pending!==job||controller.signal.aborted)return;
      const scene=readScene();
      if(scene.generation!==job.generation||!scene.identity)return;
      const {needed:current,guard:inner}=navigationCatalogRequests(scene.territories,scene.identity);
      if(catalogCovers(selection,current)&&(!catalogCovers(active,current)||!catalogCovers(active,inner)&&catalogCovers(selection,inner)))activate(selection);
      failedKey=null;
    }).catch(cause=>{
      if(pending!==job||controller.signal.aborted)return;
      controller.abort();
      const scene=readScene();
      if(scene.identity&&scene.generation===job.generation){
        const current=catalogRequest(scene.territories,scene.identity,null,0);
        if(!catalogCovers(active,current)&&catalogCovers(padded,current)){onRequiredError(cause);return;}
      }
      failedKey=padded.key;
      if(!cause?.memoryPressure)onOptionalError(cause);
    }).finally(()=>{
      if(pending===job){pending=null;invalidate('three-catalog-pages-ready');}
    });
    previous?.controller.abort();
    return covered?active:null;
  }
  return {prepare:prepareCatalogSelection,prefetch:readCatalogSelection,ensure,activate,cancel,
    reset(){cancel();activate(emptySelection);},clearFailure(){failedKey=null;},
    get active(){return active;},get pending(){return pending?.request??null;},
    cancelUnused:pages.cancelUnused,stats:()=>({cache:pages.stats(),activePages:active.pages.length,activeBytes:active.bytes}),
    dispose(){cancel();pages.dispose();residency.remove(activeKey);active=emptySelection;}};
}

/** Immutable historical identity and directory owner; arrays remain stable for paint and labels. */
export function createGlobeHistorySource({spec,load,residency,onChanged}){
  const baseSlots=spec.countrySlots;
  const slots = [...baseSlots];
  const slotByKey = new Map(slots.map(({id, geometry}, slot) => [globeTerritoryKey(id, geometry), slot]));
  const labelsBySlot = baseSlots.map(row => spec.countryLabels[row.id]);
  const refs = slots.map(({id}) => normalizeObjectRef({domain:'territorial', type:'entity', id}));
  let historyIndex = createGlobeHistoryIndex({version:1, stride:32, rows:[]}, baseSlots.length);
  let historyLoaded = false, historyCatalogBytes = 0, historyDirectory=null;
  const historyCatalogKey = {};
  if (!Number.isSafeInteger(spec.historySlotCount)||spec.historySlotCount<0||!spec.historyCatalog)throw Error('Missing Three.js history catalog');
  const countryCount = baseSlots.length+spec.historySlotCount;
  const baseTerritories = historyIndex.base;
  const historyCatalogCache=createRenderPacketCache({byteBudget:Infinity,entryLimit:1});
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
    if (!hasPhysicalSource(identity))await ensureHistoryCatalog(signal);
    if (!hasPhysicalSource(identity))
      throw Object.assign(Error(`${month}에 준비된 Three.js 물리 지도가 없습니다.`), {code:'PL-THREE-MONTH'});
    return identity;
  }
  async function requireTerritorialGeometry(month, references, signal) {
    const find = () => {
      const active = [];
      for (const [id, reference] of references) {
        const slot = slotByKey.get(globeTerritoryKey(id, reference));
        if (slot===undefined||!reference||(reference.contentSha256!==undefined&&reference.contentSha256!==slots[slot].geometry.contentSha256))return null;
        active.push(slot);
      }
      return historyIndex.find(active.sort((a, b) => a-b));
    };
    let match = find();
    if (!match&&!historyLoaded) {await ensureHistoryCatalog(signal); match = find();}
    if (!match)throw Object.assign(Error(`${month}에 준비된 Three.js 영토 형상이 없습니다.`), {code:'PL-THREE-IDENTITY'});
    return match;
  }
  return {baseSlots,baseTerritories,countryCount,slots,refs,labelsBySlot,
    get index(){return historyIndex;},get loaded(){return historyLoaded;},get directory(){return historyDirectory;},get bytes(){return historyCatalogBytes;},
    ensure:ensureHistoryCatalog,requireTerritorial:requireTerritorialGeometry,requirePhysical:requirePhysicalSource,hasPhysical:hasPhysicalSource,
    stats:()=>({loaded:historyLoaded,estimatedBytes:historyCatalogBytes,totalPages:historyDirectory?.pages.length??0}),
    dispose(){historyCatalogCache.dispose();residency.remove(historyCatalogKey);historyDirectory=null;}};
}
