/** Schedule and publish the next drawn Viewer frame. */
export function createViewerRenderingDomain(options) {
  const {mapRenderer:renderer, selectionDomain, prepareView, labelResources} = options;
  const measure=(name,work)=>renderer.measureSyncWork?renderer.measureSyncWork(name,work):work();
  let disposed = false, queued = false, frameId = 0, contentDirty = true, selectionDirty = true;
  let pendingPlaceViewport = null, previousMovingFrameAt=null, blockedSince=null;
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
    // Startup navigation needs only the camera and mandatory globe geometry.
    if (renderer.getRuntimeState().initialViewInteractive)return;
    let task;
    try {task=Promise.resolve(labelResources.preparePlaces());}
    catch (error) {renderer.reportAncillaryError(error,'지명 데이터를 불러오지 못했습니다.','PL-THREE-PLACE-001');return;}
    pendingPlaceViewport = task;
    task.then(() => {
      if (pendingPlaceViewport!==task||disposed)return;
      pendingPlaceViewport = null;
      try {
        if (renderer.labelZoomVisibility().places) {
          renderer.invalidateLabelContent({countries:false});
          invalidate('settled-place-viewport');
        }else if (renderer.isFramePreserved())invalidate('settled-place-viewport');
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
  function render() {
    queued = false;
    if (disposed)return;
    if (!renderer.loaded||renderer.getRuntimeState().webglContextLost) {
      previousMovingFrameAt=blockedSince=null;sampleQuality(0,{suspended:true});return;
    }
    try {
      const started=globalThis.performance.now();
      measure('viewer.input',()=>{renderer.flushInput?.();renderer.prepareNavigationFrame?.();});
      const runtime=renderer.getRuntimeState(),moving=runtime.moving===true;
      const frame=measure('viewer.prepare-view',()=>prepareView({frameId:++frameId}));
      if (contentDirty) {contentDirty = false; preparePlacesForPublication();}
      if (selectionDirty) {selectionDirty = false; renderer.setSelection(selectionDomain.snapshot());}
      const result=measure('viewer.render-frame',()=>renderer.renderFrame(frame));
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
        renderer.noteNavigationFrameSample?.({frameId:frame.frameId,accepted:false,moving:activeMotion,
          durationMs:globalThis.performance.now()-started,intervalMs:interval,suspended});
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
      renderer.noteNavigationFrameSample?.({frameId:frame.frameId,accepted:true,moving,
        durationMs:globalThis.performance.now()-started,intervalMs:interval,suspended});
    }catch (error) {renderer.failMapPreparation(error);}
  }
  const methods = {
    isPreparingTemporalFrame:() => renderer.getRuntimeState().temporalPresentationPending,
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
    beginInteraction() {previousMovingFrameAt=blockedSince=null;labelResources.beginPlaceInteraction();},
    endInteraction(reason) {previousMovingFrameAt=null;preparePlacesForPublication(); return invalidate(reason);},
    resetProjectGeneration(generation, presentation) {previousMovingFrameAt=blockedSince=null;renderer.resetProjectRenderState({generation, ...presentation}); return invalidate('project-generation', true);},
    getStats:() => ({...stats, lastFrameId:frameId}), getDistributionRenderRows:options.getDistributionRenderRows,
    dispose() {disposed = true; labelResources.disposePlaces();},
  };
  return Object.freeze(methods);
}
