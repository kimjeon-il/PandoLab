/** Schedule and publish the next drawn Viewer frame. */
export function createViewerRenderingDomain(options) {
  const {mapRenderer:renderer, selectionDomain, prepareView, labelResources,setTimer=setTimeout,clearTimer=clearTimeout} = options;
  const measure=(name,work)=>renderer.measureSyncWork?renderer.measureSyncWork(name,work):work();
  let disposed = false, queued = false, frameId = 0, contentDirty = true, selectionDirty = true,gpuRetryTimer=null,consecutiveGpuBusy=0;
  let pendingPlaceViewport = null, previousMovingFrameAt=null, blockedSince=null,previousContinuousPaintAt=null;
  const movingQueryInterval=600;
  let nextPlaceQueryAt=0,placeTimer=null;
  function cancelPlaceTimer(){
    if(placeTimer!==null)clearTimer(placeTimer);
    placeTimer=null;
  }
  const stats = {invalidations:0, visualFrameCommittedCount:0};
  function invalidate(reason = 'map-change', content = false) {
    if (disposed)return false;
    contentDirty||=content;
    selectionDirty||=content;
    stats.invalidations++; stats.lastReason = reason;
    if (!queued) {queued = true; requestAnimationFrame(render);}
    return true;
  }
  function preparePlacesForPublication() {
    cancelPlaceTimer();
    // Startup navigation needs only the camera and mandatory globe geometry.
    if (renderer.getRuntimeState().initialViewInteractive)return;
    let task;
    try {task=Promise.resolve(labelResources.preparePlaces());}
    catch (error) {renderer.reportAncillaryError(error,'지명 데이터를 불러오지 못했습니다.','PL-THREE-PLACE-001');return;}
    if (pendingPlaceViewport===task)return;
    pendingPlaceViewport = task;
    task.then(changed => {
      if (pendingPlaceViewport!==task||disposed)return;
      pendingPlaceViewport = null;
      try {
        // Publication of new place rows already invalidates labels through
        // the place owner's onSnapshot callback.
        if (changed&&renderer.isFramePreserved())invalidate('settled-place-viewport');
      }catch(error){renderer.reportAncillaryError(error,'지명 데이터를 표시하지 못했습니다.','PL-THREE-PLACE-001');}
    },error => {
      if (pendingPlaceViewport!==task||disposed)return;
      pendingPlaceViewport=null;
      renderer.reportAncillaryError(error,'지명 데이터를 불러오지 못했습니다.','PL-THREE-PLACE-001');
    });
  }
  function sampleQuality(duration,details) {
    try {options.onFrameSample?.(duration,details);}
    catch (error) {renderer.reportAncillaryError(error,'렌더링 품질을 갱신하지 못했습니다.','PL-THREE-QUALITY');}
  }
  function noteNavigationSample(sample,started,painted){
    // Only successive paints already scheduled by the preceding rAF can
    // supply cadence feedback. Idle gaps and resource-wait wakeups are
    // still measured for navigation diagnostics, not as GPU frame time.
    const continuous=painted&&sample.moving&&!sample.suspended;
    const cadenceMs=continuous&&previousContinuousPaintAt!==null?
      Math.max(0,started-previousContinuousPaintAt):0;
    previousContinuousPaintAt=continuous&&queued?started:null;
    renderer.noteNavigationFrameSample?.({...sample,painted,cadenceMs});
  }
  function render() {
    queued = false;
    if (disposed)return;
    if (!renderer.loaded||renderer.getRuntimeState().webglContextLost) {
      previousMovingFrameAt=blockedSince=previousContinuousPaintAt=null;sampleQuality(0,{suspended:true});return;
    }
    try {
      const started=globalThis.performance.now();
      // Never prepare a new view while the previous GPU publication is
      // still in flight. Coalesce pointer input at its owner, and keep just
      // one retry wake; don't build labels, palettes or old poses behind it.
      if(renderer.canBeginNavigationFrame?.()===false){
       stats.gpuBusyDeferrals=(stats.gpuBusyDeferrals??0)+1;consecutiveGpuBusy++;
       // A headless/fast compositor can otherwise issue several hundred
       // cross-process fence polls per second while nothing can be drawn.
       // Preserve immediate normal-frame pacing; back off only prolonged
       // waits, and coalesce all new input into the single pending wake.
       if(consecutiveGpuBusy<3)invalidate('gpu-frame-pacing');
       else if(!queued){queued=true;gpuRetryTimer=setTimer(()=>{gpuRetryTimer=null;if(!disposed)requestAnimationFrame(render);},8);}
       return;
      }
      consecutiveGpuBusy=0;
      measure('viewer.input',()=>{renderer.flushInput?.();renderer.prepareNavigationFrame?.();});
      const runtime=renderer.getRuntimeState(),moving=runtime.moving===true;
      const frame=measure('viewer.prepare-view',()=>prepareView({frameId:++frameId}));
      // Sample long gestures without querying on every frame. The place
      // owner coalesces in-flight queries and reuses its buffered window.
      if (contentDirty || (moving && runtime.mapReady && started>=nextPlaceQueryAt)) {
        contentDirty=false;
        nextPlaceQueryAt=started+movingQueryInterval;
        preparePlacesForPublication();
      }
      if (selectionDirty) {selectionDirty = false; renderer.setSelection(selectionDomain.snapshot());}
      const result=measure('viewer.render-frame',()=>renderer.renderFrame(frame,{startedAt:started}));
      const suspended=globalThis.document?.hidden===true;
      if (result.deferred||!renderer.canPresentVisualFrame(frame, result)||!measure('viewer.commit-frame',()=>renderer.commitVisualFrame(frame))) {
        const finished=globalThis.performance.now();
        const activeMotion=runtime.mapReady&&!suspended&&(moving||blockedSince!==null);
        if(activeMotion)blockedSince??=previousMovingFrameAt??started;
        const interval=activeMotion?Math.max(0,finished-blockedSince):0;
        // A resident preview actually repainted the viewport. It ends a
        // visible stall, but never commits a canonical/picking frame.
        if(result.previewRendered){blockedSince=null;previousMovingFrameAt=moving&&!suspended?started:null;}
        else if(!activeMotion){blockedSince=null;previousMovingFrameAt=null;}
        sampleQuality(finished-started,{waiting:!result.previewRendered,suspended,moving:activeMotion,
          frameIntervalMs:interval,memoryPressure:renderer.getRuntimeState().memoryPressure===true});
        noteNavigationSample({frameId:frame.frameId,accepted:false,moving:activeMotion,
          durationMs:globalThis.performance.now()-started,intervalMs:interval,suspended},started,!!result.previewRendered);
        return;
      }
      stats.visualFrameCommittedCount++;
      stats.lastCommittedVisualFrameId = frame.frameId;
      if (runtime.initialViewInteractive)preparePlacesForPublication();
      // A motion frame delayed by preparation is visible latency too.
      // Keep independent idle paints and initial/temporal loading separate.
      const duration=globalThis.performance.now()-started;
      const interval=!suspended&&(moving||blockedSince!==null)?Math.max(0,
        previousMovingFrameAt===null?0:started-previousMovingFrameAt,
        blockedSince===null?0:globalThis.performance.now()-blockedSince):0;
      blockedSince=null;previousMovingFrameAt=moving&&!suspended?started:null;
      sampleQuality(duration,{frameIntervalMs:interval,suspended,
        memoryPressure:renderer.getRuntimeState().memoryPressure===true});
      noteNavigationSample({frameId:frame.frameId,accepted:true,moving,
        durationMs:globalThis.performance.now()-started,intervalMs:interval,suspended},started,true);
    }catch (error) {previousContinuousPaintAt=null;renderer.failMapPreparation(error);}
  }
  const methods = {
    invalidateView:reason => invalidate(reason, reason==='map-retry'),
    invalidateViewport:reason => {renderer.verifyLayout(); return invalidate(reason, true);},
    invalidateProject:reason => invalidate(reason, true),
    invalidateSelection:reason => {selectionDirty = true; return invalidate(reason);},
    invalidateLabels:reason => {
      renderer.invalidateLabelContent({countries:reason!=='document-month-labels'&&reason!=='builtin-places-ready', places:reason!=='formal-country-name-display'});
      if (reason==='document-month-labels'&&renderer.labelZoomVisibility().places)preparePlacesForPublication();
      return invalidate(reason);
    },
    invalidateQuality:reason => invalidate(reason),
    invalidateOverlayStyle:reason => invalidate(reason, renderer.invalidatePresentationStyle?.()===true),
    beginInteraction() {
      previousMovingFrameAt=blockedSince=previousContinuousPaintAt=null;
      cancelPlaceTimer();
      nextPlaceQueryAt=performance.now()+movingQueryInterval;
      labelResources.beginPlaceInteraction();
    },
    endInteraction(reason,delay=0) {
      previousMovingFrameAt=previousContinuousPaintAt=null;
      cancelPlaceTimer();
      if(delay>0){
        // Release search immediately. Only the new viewport query waits.
        labelResources.endPlaceInteraction();
        placeTimer=setTimer(()=>{
          placeTimer=null;
          if(!disposed)preparePlacesForPublication();
        },delay);
      }else preparePlacesForPublication();
      return invalidate(reason);
    },
    resetProjectGeneration(generation, presentation) {cancelPlaceTimer();previousMovingFrameAt=blockedSince=previousContinuousPaintAt=null;renderer.resetProjectRenderState({generation, ...presentation}); return invalidate('project-generation', true);},
    getStats:() => ({...stats, lastFrameId:frameId}), getDistributionRenderRows:options.getDistributionRenderRows,
    dispose() {disposed = true;cancelPlaceTimer();if(gpuRetryTimer!==null)clearTimer(gpuRetryTimer);gpuRetryTimer=null; labelResources.disposePlaces();},
  };
  return Object.freeze(methods);
}
