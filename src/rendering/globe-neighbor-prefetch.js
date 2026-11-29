import { createGlobeNeighborPrefetchKey } from './globe-history-index.js';
import { estimateGlobeWorkingBytes } from './globe-work-scheduler.js';

export function createGlobeNeighborPrefetch({spec,history,catalog,planner,territorialAssets,physicalAssets,cacheBudget,residency,requests,readScene,readMonth}){
  const {startRequest,requestCurrent,finishRequest,cancelRequest}=requests;
  const {basePlanKey,admitView}=planner;
  const {prepare:prepareCatalogSelection}=catalog;
  const {ensure:ensureHistoryCatalog,hasPhysical:hasPhysicalSource}=history;
  let neighborTimer=null;
  const neighborKey=createGlobeNeighborPrefetchKey();
  const neighborStats={runs:0,completed:0,cancelled:0,claimedBytes:0,pressureSkips:0};
  function cancel() {
    if (neighborTimer!==null) {clearTimeout(neighborTimer); neighborTimer = null; neighborKey.clear();}
    if (requests.has('neighbor-prefetch')) {cancelRequest('neighbor-prefetch'); neighborKey.clear(); neighborStats.cancelled++;}
  }
  // Warm only verified neighboring geometry/physical states after a
  // committed stable frame. No speculative result changes the active scene.
  function schedule(month) {
    const {disposed,lost,moving,framePreserved,temporalPending,ready,pendingView,physical,recovering,lastAdmission,publishedPhysical,monthDirection,basePrepared,generation}=readScene();
    if (disposed||lost||moving||framePreserved||temporalPending||!ready||pendingView||catalog.pending||!physical||recovering||lastAdmission?.memoryOverBudget||lastAdmission?.lod!==publishedPhysical?.plan.lod||residency.pressure().protectedBytes>cacheBudget.totalRenderBytes*.75)return;
    const interval = history.loaded?history.index.intervalKey(month):'catalog';
    const key = interval+'|'+Math.sign(monthDirection)+'|'+basePlanKey(basePrepared?.plan??[])+'|'+physical.plan.key;
    if (neighborKey.has(key)||neighborTimer!==null||requests.has('neighbor-prefetch'))return;
    const keyClaim = neighborKey.claim(key);
    const epoch = generation;
    const valid = () => {
      const scene=readScene();
      return !scene.disposed&&!scene.lost&&!scene.moving&&!scene.framePreserved&&!scene.temporalPending&&scene.generation===epoch&&scene.ready&&
        (!history.loaded||history.index.intervalKey(readMonth())===interval||interval==='catalog');
    };
    const begin = () => {
      neighborTimer = null;
      if (!valid()) {neighborKey.clear(keyClaim); return;}
      const controller = startRequest('neighbor-prefetch'), signal = controller.signal;
      let remaining = Math.min(24*1024*1024, Math.floor(cacheBudget.pendingBytes/2));
      const holdBytes = cacheBudget.neighborBytes;
      const claim = (row, kind = 'mesh') => {
        if (!requestCurrent('neighbor-prefetch', controller)||!valid())return false;
        const bytes = estimateGlobeWorkingBytes(row, kind);
        if (bytes>remaining)return false;
        remaining-=bytes; neighborStats.claimedBytes+=bytes; return true;
      };
      neighborStats.runs++;
      let completed = false;
      (async() => {
        if (!history.loaded) {
          const catalogEstimate = estimateGlobeWorkingBytes(spec.historyCatalog,'catalog');
          // Catalog acquisition is independently bounded; a large one is
          // deliberately left to a required history request.
          if (catalogEstimate>cacheBudget.pendingBytes/2) {completed = true; return;}
          neighborStats.claimedBytes+=catalogEstimate;
          await ensureHistoryCatalog(signal, -15);
        }
        const targets = history.index.neighbors(readMonth(), readScene().monthDirection);
        // Hold a bounded portion of each cache against ordinary local LRU,
        // but leave speculative results reclaimable by the global budget.
        const territorialHold = Math.floor(holdBytes*.65), physicalHold = holdBytes-territorialHold;
        for (const target of targets) {
          signal.throwIfAborted(); if (!valid())break;
          // The nearest state in the travel direction receives most of the
          // available transfer/work budget; cached hits require no reservation.
          if (!hasPhysicalSource(target.physicalIdentity))continue;
          let admitted;
          try {
            const selection=await prepareCatalogSelection(target.territories,target.physicalIdentity,signal,-20,claim);
            if (!selection||!valid())continue;
            admitted=admitView(target.territories,target.physicalIdentity,null,selection);
          }
          catch (cause) {if (cause.code==='PL-THREE-ACTIVE-BUDGET')continue;throw cause;}
          await territorialAssets.warm(admitted.base,{signal,priority:-20,claim,holdBytes:territorialHold});
          await physicalAssets.warm(admitted.physical,{signal,priority:-20,claim,holdBytes:physicalHold});
          if (remaining<=0)break;
        }
        if (requestCurrent('neighbor-prefetch', controller)&&valid()) {residency.reclaim(); neighborStats.completed++; completed = true;}
      })().catch (cause => {if (cause?.memoryPressure)neighborStats.pressureSkips++;})
        .finally(() => {
          const current = requestCurrent('neighbor-prefetch', controller)&&valid();
          finishRequest('neighbor-prefetch', controller);
          // Failed or superseded preparation must not certify an interval,
          // including when the catalog was loaded before a later failure.
          if (!current||!completed)neighborKey.clear(keyClaim);
          else if (history.loaded&&interval==='catalog') {
            neighborKey.complete(keyClaim, history.index.intervalKey(readMonth())+'|'+Math.sign(readScene().monthDirection)+'|'+basePlanKey(readScene().basePrepared?.plan??[])+'|'+readScene().physical.plan.key);
          }else neighborKey.complete(keyClaim);
        });
    };
    neighborTimer = setTimeout(begin, 180);
  }
  return {schedule,cancel,reset:()=>{cancel();neighborKey.clear();},stats:()=>({...neighborStats})};
}
