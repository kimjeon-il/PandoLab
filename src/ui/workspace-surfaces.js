import { createMobileSheetPresentation } from './mobile-sheet-presentation.js';
import { createWorkspaceLayoutDetector, isMobileWorkspaceLayout, readWorkspaceViewport, WORKSPACE_COARSE_POINTER } from './workspace-layout.js';

/** WorkspaceSurfaces: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createWorkspaceSurfaces() {
  const registeredSurfaces = ['search','details'];
  const MOBILE_SHEET_HISTORY_KEY = '__pandolabMobileSheet';
  const listeners = [];
  const listen = (target, type, listener) => {target.addEventListener(type, listener); listeners.push(() => target.removeEventListener(type, listener));};
  let dependencies, mobileSheets;
  let detectLayoutMode;
  let layoutMode;
  let isMobile;
  let lastOverlayTrigger;
  let pendingLayoutChange = false;
  let surfaceController;
  let MOBILE_SHEET_IDS;
  let mobileSheetHistoryBackPending = false;
  let mobileViewportHeight;
  let searchFocusFrame = 0;
  let searchComposing = false;
  function connect(ports) {
    if (dependencies) throw new Error('workspace-surfaces already connected');
    dependencies = ports;
  }

  function mobileSheetHistoryKind() {
    return window.history.state?.[MOBILE_SHEET_HISTORY_KEY] || null;
  }

  function trackMobileSheetHistory(kind) {
    if (mobileSheetHistoryBackPending || !isMobile() || !kind) return;
    const currentState = window.history.state && typeof window.history.state === 'object' ? window.history.state : {};
    const nextState = { ...currentState, [MOBILE_SHEET_HISTORY_KEY]: kind };
    if (mobileSheetHistoryKind()) window.history.replaceState(nextState, '', window.location.href);
    else window.history.pushState(nextState, '', window.location.href);
  }

  function releaseMobileSheetHistory() {
    if (mobileSheetHistoryBackPending || !mobileSheetHistoryKind()) return;
    mobileSheetHistoryBackPending = true;
    window.history.back();
  }

  function syncVisibleViewport() {
    const app = (0, dependencies.platform.$)('app');
    if (!app) return;
    app.style.setProperty('--workspace-visible-height', Math.round(mobileViewportHeight()) + 'px');
    app.style.setProperty('--workspace-visible-top', Math.round(window.visualViewport?.offsetTop || 0) + 'px');
    const bottom = Math.max(0, window.innerHeight-mobileViewportHeight()-(window.visualViewport?.offsetTop||0));
    app.style.setProperty('--workspace-bottom-offset', Math.round(bottom) + 'px');
  }

  function refreshMapSheetMetrics() {
    const panels = Object.values(MOBILE_SHEET_IDS).map(id => (0, dependencies.platform.$)(id)).filter(Boolean);
    syncVisibleViewport();
    if (!isMobile()) {
      panels.forEach(panel => {
        panel.style.removeProperty('--sheet-height');
        panel.removeAttribute('data-sheet-snap');
      });
      document.body.classList.remove('map-sheet-dragging');
      return;
    }
    panels.forEach(panel => {
      if (mobileSheets.activeDrag?.panel !== panel) mobileSheets.setMobileSheetHeight(panel, mobileSheets.snapIndex.get(panel.id));
    });
  }

  function applyLayoutMode({ initial = false } = {}) {
    const nextLayout = detectLayoutMode();
    if (nextLayout !== layoutMode && (mobileSheets.activeDrag || mobileSheets.settling || searchComposing)) {
      pendingLayoutChange = true;
      return false;
    }
    const previous = layoutMode;
    if (previous !== nextLayout) {
      cancelAnimationFrame(searchFocusFrame);
      searchFocusFrame = 0;
    }
    pendingLayoutChange = false;
    layoutMode = nextLayout;
    const app = (0, dependencies.platform.$)('app');
    surfaceController.syncLayout(previous);
    if (isMobileWorkspaceLayout(previous) && !isMobile()) releaseMobileSheetHistory();
    else if (isMobile() && !isMobileWorkspaceLayout(previous) && surfaceController.activeMobileSheet) {
      trackMobileSheetHistory(surfaceController.activeMobileSheet);
    }
    surfaceController.render();
    // Publish the layout only after its open-surface classes are in place.
    // A transient hidden sheet can blur an existing input in WebView2.
    if (app) app.dataset.layout = layoutMode;
    document.body.dataset.layout = layoutMode;
    refreshMapSheetMetrics();
    if (!initial && previous !== layoutMode) (0, dependencies.mapHostView.queueMapResize)('layout-mode-change');
    return previous !== layoutMode;
  }

  function syncOverlayState() {
    const view = surfaceController.render();
    if (!view.detailsOpen) dependencies.domains.objectDetailsPanel?.clearHover();
    if (!surfaceController.isOpen('search')) {
      dependencies.domains.objectSearchController?.cancelSearch();
      cancelAnimationFrame(searchFocusFrame);
      searchFocusFrame = 0;
    } else {
      dependencies.domains.objectSearchController?.render(true);
    }
    refreshMapSheetMetrics();
    if (layoutMode !== 'wide') (0, dependencies.mapHostView.queueMapResize)('panel-layout');
    return view;
  }

  function focusSurfaceTrigger() {
    (0, dependencies.platform.$)('map').focus({preventScroll:true});
  }

  function closeActiveMobileSheet({ restoreFocus = false, syncHistory = true, panel:expected = null } = {}) {
    if (!isMobile() || !surfaceController.activeMobileSheet) return;
    const kind = surfaceController.activeMobileSheet;
    const surface = kind;
    const panel = mobileSheets.mobileSheetPanel(kind);
    if (expected && panel!==expected)return;
    surfaceController.close(surface);
    mobileSheets.resetMobileSheetSession(panel);
    syncOverlayState();
    if (syncHistory) releaseMobileSheetHistory();
    if (pendingLayoutChange)applyLayoutMode();
    if (restoreFocus) focusSurfaceTrigger();
    if (restoreFocus) lastOverlayTrigger = null;
  }

  function closeMobileSheets(except = null, { restoreFocus = false } = {}) {
    if (isMobile()) {
      const exceptKind = registeredSurfaces.includes(except) ? except : null;
      if (surfaceController.activeMobileSheet && surfaceController.activeMobileSheet !== exceptKind) closeActiveMobileSheet({ restoreFocus });
      return;
    }
    for (const surface of registeredSurfaces) if (surface !== except) surfaceController.close(surface);
    syncOverlayState();
    if (restoreFocus && lastOverlayTrigger?.isConnected) lastOverlayTrigger.focus({ preventScroll: true });
    if (restoreFocus) lastOverlayTrigger = null;
  }

  function openSurface(surface, { trigger = null } = {}) {
    if (!registeredSurfaces.includes(surface))return false;
    if (dependencies.projectState.state.projectReplacing) return false;
    if (surfaceController.isOpen(surface))return true;
    const previous = surfaceController.activeMobileSheet;
    const activeTrigger = trigger instanceof HTMLElement ? trigger : document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!surfaceController.open(surface)) return false;
    if (activeTrigger) lastOverlayTrigger = activeTrigger;
    if (isMobile()) {
      if (previous)mobileSheets.resetMobileSheetSession(mobileSheets.mobileSheetPanel(previous));
      const kind = surface;
      const panel = mobileSheets.mobileSheetPanel(kind);
      mobileSheets.resetMobileSheetSession(panel);
      trackMobileSheetHistory(kind);
    }
    syncOverlayState();
    if (pendingLayoutChange)applyLayoutMode();
    if (surface === 'search') {
      cancelAnimationFrame(searchFocusFrame);
      searchFocusFrame = requestAnimationFrame(() => {
        searchFocusFrame = 0;
        if (surfaceController.isOpen('search') && !dependencies.projectState.state.projectReplacing
          && !document.activeElement?.closest('.ui-modal, [aria-modal="true"]')) {
          (0, dependencies.platform.$)('objectSearchInput')?.focus({ preventScroll: true });
        }
      });
    }
    return true;
  }

  function closeSurface(surface, { restoreFocus = false, syncHistory = true } = {}) {
    if (!registeredSurfaces.includes(surface))return false;
    const mobileKind = isMobile() ? surface : null;
    const mobilePanel = mobileKind ? mobileSheets.mobileSheetPanel(mobileKind) : null;
    if (!surfaceController.close(surface)) return;
    if (mobilePanel) mobileSheets.resetMobileSheetSession(mobilePanel);
    syncOverlayState();
    if (mobileKind && syncHistory) releaseMobileSheetHistory();
    if (pendingLayoutChange)applyLayoutMode();
    if (restoreFocus) focusSurfaceTrigger();
    if (restoreFocus) lastOverlayTrigger = null;
  }

  function toggleSurface(surface, trigger = null) {
    if (surfaceController.isOpen(surface)) {
      closeSurface(surface, { restoreFocus: true });
    } else {
      openSurface(surface, { trigger });
    }
  }

  function initializeWorkspaceSurfaces() {
    const detect = createWorkspaceLayoutDetector();
    const coarsePointer = window.matchMedia(WORKSPACE_COARSE_POINTER);
    detectLayoutMode = () => detect({
      ...readWorkspaceViewport(document, coarsePointer.matches),
      editingText: searchComposing || !!document.activeElement?.matches('input, textarea, select, [contenteditable="true"]'),
    });
    listen(coarsePointer,'change', () => applyLayoutMode());

    (layoutMode = detectLayoutMode());

    (isMobile = () => isMobileWorkspaceLayout(layoutMode));

    (lastOverlayTrigger = null);

    (surfaceController = (0, dependencies.surfaceFactories.createSurfaceController)({ getElement: dependencies.platform.$, getLayout: () => layoutMode, document }));

    (MOBILE_SHEET_IDS = Object.freeze({details:'objectDetailSurface'}));
    mobileSheets = createMobileSheetPresentation({document, window, getElement:dependencies.platform.$, getLayout:() => layoutMode, panelIds:MOBILE_SHEET_IDS,
      onSync:syncOverlayState, onClose:closeActiveMobileSheet,
      onResumeLayout:() => {if (pendingLayoutChange) {pendingLayoutChange = false; applyLayoutMode();}},
      onLayoutChange:() => dependencies.mapHostView.queueMapResize('panel-layout'),
    });

    (mobileViewportHeight = () => window.visualViewport?.height || window.innerHeight);

    // The shared loading and notification area sits above the active bottom
    // surface. Measure only the two controls that can change its clearance.
    const viewer = dependencies.platform.$('app');
    const popover = dependencies.platform.$('timelinePopover');
    const sheet = dependencies.platform.$('objectDetailSurface');
    if (window.ResizeObserver && viewer && popover && sheet) {
      const observer = new window.ResizeObserver(entries => {
        for (const entry of entries) {
          const key = entry.target === popover ? '--notice-popover' : '--notice-sheet';
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
          viewer.style.setProperty(key, Math.ceil(height) + 'px');
        }
      });
      observer.observe(popover, {box:'border-box'});
      observer.observe(sheet, {box:'border-box'});
      listeners.push(() => observer.disconnect());
    }

    listen(dependencies.platform.$('objectSearchInput'),'compositionstart', () => { searchComposing = true; });
    listen(dependencies.platform.$('objectSearchInput'),'compositionend', () => {
      searchComposing = false;
      if (pendingLayoutChange) applyLayoutMode();
    });
    const searchInput = dependencies.platform.$('objectSearchInput');
    const openSearch = () => {
      openSurface('search', {trigger:searchInput});
    };
    listen(searchInput,'focus', openSearch);
    listen(searchInput,'click', openSearch);
    listen(window,'resize', () => {if (!applyLayoutMode())refreshMapSheetMetrics();});
    listen(window,'orientationchange', () => {refreshMapSheetMetrics(); dependencies.mapHostView.queueMapResize('orientation-change');});
    listen(window,'popstate', event => {
      if (mobileSheetHistoryBackPending) {
        mobileSheetHistoryBackPending = false;
        // The old entry has just been popped. Record any sheet opened while it was in flight.
        trackMobileSheetHistory(surfaceController.activeMobileSheet);
        return;
      }
      if (isMobile()&&surfaceController.activeMobileSheet) {
        const select = document.querySelector('.ui-select-popover:not([hidden])');
        if (select)dependencies.uiControlServices.selectController.closeAll({restoreFocus:true});
        else {closeActiveMobileSheet({restoreFocus:true, syncHistory:false}); return;}
        trackMobileSheetHistory(surfaceController.activeMobileSheet); return;
      }
      if (event.state?.[MOBILE_SHEET_HISTORY_KEY]) {const next = {...event.state}; delete next[MOBILE_SHEET_HISTORY_KEY]; window.history.replaceState(next,'', window.location.href);}
    });
    if (window.visualViewport)listen(window.visualViewport,'resize', () => {
      refreshMapSheetMetrics();
    });
    if (window.visualViewport)listen(window.visualViewport,'scroll', () => { refreshMapSheetMetrics(); });
  }

  return Object.freeze({
    connect,
    initializeWorkspaceSurfaces,
    dispose() {listeners.forEach(remove => remove()); if (mobileSheets)mobileSheets.dispose(); cancelAnimationFrame(searchFocusFrame);},
    get MOBILE_SHEET_IDS() { return MOBILE_SHEET_IDS; },
    get applyLayoutMode() { return applyLayoutMode; },
    get bindMobileSheetSurface() { return mobileSheets.bindMobileSheetSurface; },
    get closeActiveMobileSheet() { return closeActiveMobileSheet; },
    get closeMobileSheets() { return closeMobileSheets; },
    get closeSurface() { return closeSurface; },
    get isMobile() { return isMobile; },
    get layoutMode() { return layoutMode; },
    get openSurface() { return openSurface; },
    get refreshMapSheetMetrics() { return refreshMapSheetMetrics; },
    get focusSurfaceTrigger() { return focusSurfaceTrigger; },
    get setMobileSheetHeight() { return mobileSheets.setMobileSheetHeight; },
    get surfaceController() { return surfaceController; },
    get syncOverlayState() { return syncOverlayState; },
    get toggleSurface() { return toggleSurface; },
    get trackMobileSheetHistory() { return trackMobileSheetHistory; },
  });
}
