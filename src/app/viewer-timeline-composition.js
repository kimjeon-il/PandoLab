import { presentViewerLoadStatus } from './viewer-load-status.js';
import { createProjectMonthClock } from '../document/project-month-clock.js';
import { territorialMembershipDelta } from '../document/territorial-entity-store.js';
import { installTimelineControls } from '../ui/timeline-controls.js';

/** Owns the Viewer date-control, C++ cursor transition, and temporal recovery flow. */
export function createViewerTimelineComposition({
  document, window, map, projectDomain, activeSession, status, preferencePresentation,
  postPresentation, openBuiltinProject, report, notify, getPresentedMonth, setPresentedMonth,
}) {
  const deferredMembershipPrune = applied => applied.membershipMayHaveChanged?[() => {
    if (territorialMembershipDelta(applied.before, applied.after).changed)
      return map.objectCatalog.pruneLayerItemVisibility();
  }]:[];
  const applyDocumentMonth = async(month, {
    isCurrent, ticket, geometryPreparation,
  }) => {
    projectDomain.requireTimelineMonth(month);
    const before = map.features(), generation = projectDomain.getGeneration();
    const previousMonth = activeSession.commandOwner.state().timelineCursor;
    await map.renderer.measureWork('core.timeline-cursor',
      () => activeSession.commandOwner.setTimelineCursor(month, {isCurrent, geometryPreparation}));
    if (!isCurrent()||projectDomain.getGeneration()!==generation)return false;
    const after = map.features();
    // Place data and its SDF atlas are refreshed in the background by the
    // rendering domain; they must not delay the certified dated map frame.
    const update = await map.update({previousMonth, ticket});
    if (!isCurrent()||projectDomain.getGeneration()!==generation)return false;
    if (!update)throw new Error('The dated map scene could not be applied.');
    if (!map.renderer.admitTemporalViewTransition(ticket))return false;
    if (!await map.renderer.waitForTemporalPresentation(ticket))return false;
    if (!isCurrent()||projectDomain.getGeneration()!==generation)return false;
    return {membershipMayHaveChanged:update.membershipMayHaveChanged, before, after};
  };

  const changeProjectCursor = async(month, {isCurrent, commit}) => {
    projectDomain.requireTimelineMonth(month);
    const scope = projectDomain.activeProjectScope(), accepted = getPresentedMonth();
    const previous = accepted?.scope===scope?accepted.month:activeSession.commandOwner.state().timelineCursor;
    const current = () => isCurrent()&&scope===projectDomain.activeProjectScope()&&!projectDomain.isOpening();
    const previouslyReady = accepted?.scope===scope||status.dataset.ready==='true';
    let committed = false;
    const temporalTicket = map.renderer.beginTemporalViewTransition(current, () => {committed = commit();});
    status.dataset.loadingKind = 'temporal';
    status.dataset.ready = 'false';
    presentViewerLoadStatus(status,'다음 시점 준비 중…', {loading:true});
    try {
      let preparing = true, geometryPreparation;
      const preparationCurrent = () => preparing&&current();
      try {
        geometryPreparation = await map.prepareTimelineView(month, {
          isCurrent:preparationCurrent, activeProject:projectDomain.activeProject(),
        });
      } finally {preparing = false;}
      if (!current())return false;
      map.renderer.preserveTemporalFrame();
      const applied = await applyDocumentMonth(month, {
        isCurrent:current, ticket:temporalTicket, geometryPreparation,
      });
      if (!applied)return false;
      if (!current()||!committed)return false;
      status.dataset.ready = 'true';
      presentViewerLoadStatus(status,'지도 준비 완료.');
      postPresentation.schedule(current, {
        beforeRefresh:deferredMembershipPrune(applied),
      });
      return true;
    } catch (error) {
      if (current()) {
        if (previous&&(activeSession.commandOwner.state().timelineCursor!==previous||map.renderer.isFramePreserved())) {
          const restoreTicket = map.renderer.beginTemporalViewTransition(current);
          try {
            map.renderer.preserveTemporalFrame();
            map.renderer.retryMapPreparation();
            await map.preparePhysicalContext(previous, {
              isCurrent:current, activeProject:projectDomain.activeProject(),
            });
            if (!current())return false;
            const restored = await applyDocumentMonth(previous, {
              isCurrent:current, ticket:restoreTicket,
            });
            if (!restored)throw new Error('Previous dated map was not restored.');
            postPresentation.schedule(current, {
              beforeRefresh:deferredMembershipPrune(restored),
            });
          } catch (restoreError) {error.restoreError = restoreError;}
          finally {map.renderer.finishTemporalViewTransition(restoreTicket);}
        }
        status.dataset.ready = String(previouslyReady&&!error.restoreError);
      }
      throw error;
    } finally {
      map.renderer.finishTemporalViewTransition(temporalTicket);
      if (current())status.hidden = true;
    }
  };

  let clock;
  const disposeControls = installTimelineControls({
    document, window, notify,
    getMonth:() => {
      const accepted = getPresentedMonth();
      return accepted&&(projectDomain.isOpening()||accepted.scope===projectDomain.activeProjectScope())
        ?accepted.month:activeSession?.commandOwner.state().timelineCursor||null;
    },
    getRange:() => projectDomain.timelineNavigation().range,
    isPending:() => clock?.isPending()===true,
    setMonth:async month => {
      if (projectDomain.isOpening())throw new Error('지도를 여는 중입니다.');
      return clock.selectMonth(month);
    },
  });
  clock = createProjectMonthClock({
    coalesceRequests:true, window, document,
    onPendingChange:() => window.dispatchEvent(new CustomEvent('pandolab:timeline-pending')),
    initialAutomatic:preferencePresentation.current.timeline.defaultWorldFollowCurrentMonth,
    canFollow:() => !projectDomain.isOpening()
      &&(!projectDomain.activeProject()||projectDomain.activeProject().source==='builtin'),
    onFollowChange:(automatic, {mode}) => {
      if (mode==='follow'||projectDomain.activeProject()?.source==='builtin') {
        const current = preferencePresentation.current;
        preferencePresentation.apply({...current,
          timeline:{...current.timeline, defaultWorldFollowCurrentMonth:automatic}},
          {rerender:false, reason:'default-world-follow'});
      }
    },
    applyMonth:async(month, {isCurrent, commit, mode}) => {
      const active = projectDomain.activeProject();
      if (mode==='startup'||(mode==='follow'&&active?.source!=='builtin')) {
        const opened = await openBuiltinProject(month, isCurrent);
        return opened&&commit();
      }
      if (!active)return false;
      return changeProjectCursor(month, {isCurrent, commit});
    },
    onCommitted:() => {
      setPresentedMonth({scope:projectDomain.activeProjectScope(),
        month:activeSession.commandOwner.state().timelineCursor});
      window.dispatchEvent(new CustomEvent('pandolab:project-changed'));
    },
    onError:report,
  });
  return Object.freeze({clock, disposeControls});
}
