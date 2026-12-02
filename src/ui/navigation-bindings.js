import { isMobileWorkspaceLayout } from './workspace-layout.js';

/** NavigationBindings: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createNavigationBindings() {
  let dependencies, bound = false, disposed = false;
  const subscriptions = [];
  const listen = (node, event, handler, options) => {
    if (!node) return;
    node.addEventListener(event, handler, options);
    subscriptions.push(() => node.removeEventListener(event, handler, options));
  };

  function connect(ports) {
    if (dependencies) throw new Error('navigation-bindings already connected');
    dependencies = ports;
  }

  function toggleWorkspaceSurface(surface, trigger) {
    (0, dependencies.workspaceUi.toggleSurface)(surface, trigger);
  }

  function bindNavigationUI() {
    if (bound || disposed) return;
    bound = true;
    const get = dependencies.platform.$;
    const picker = get('mapPicker');
    const trigger = get('mapPickerBtn');
    const positionPicker = () => {
      const {left, bottom} = trigger.getBoundingClientRect();
      picker.style.setProperty('--map-picker-left', left + 'px');
      picker.style.setProperty('--map-picker-anchor-bottom', bottom + 'px');
    };
    for (const label of document.querySelectorAll('.map-picker-name')) label.textContent = dependencies.projectPicker.name;
    trigger.disabled = false;
    listen(trigger, 'click', () => {
      positionPicker();
      picker.showModal();
      trigger.setAttribute('aria-expanded', 'true');
    });
    listen(window, 'resize', () => {
      if (picker.open) positionPicker();
    });
    listen(get('currentMapChoice'), 'click', () => {
      picker.close();
      dependencies.projectPicker.followCurrentMonth();
    });
    listen(picker, 'close', () => {
      if (picker.open) return;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.focus({preventScroll: true});
    });
    listen(picker, 'click', event => {
      if (event.target !== picker) return;
      const {left, right, top, bottom} = picker.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) picker.close();
    });
    let searchToolbarPointer = false;
    listen(document, 'keydown', event => {
      if (event.key!=='Escape'||event.defaultPrevented||picker.open||document.querySelector('.ui-modal:not(.hidden),[aria-modal="true"]:not(.hidden):not([hidden])'))return;
      for (const surface of ['search','details'])if (dependencies.workspaceUi.surfaceController.isOpen(surface)) {dependencies.workspaceUi.closeSurface(surface, {restoreFocus:true}); event.preventDefault(); event.stopImmediatePropagation(); return;}
    });
    listen(document, 'pointerdown', event => {
      searchToolbarPointer = !!event.target.closest('#resetViewBtn');
    }, true);
    listen((0, dependencies.platform.$)('objectSearchBtn'), 'click', event => toggleWorkspaceSurface('search', event.currentTarget));
    listen((0, dependencies.platform.$)('resetViewBtn'), 'click', () => {
      if (!isMobileWorkspaceLayout(dependencies.surfaces.layoutMode)) (0, dependencies.workspaceUi.closeSurface)('search');
      (0, dependencies.navigation.resetView)();
    });
    const searchPanel = (0, dependencies.platform.$)('objectSearchSurface');
    listen(searchPanel, 'keydown', event => {
      if (dependencies.projectState.state.projectReplacing) { event.preventDefault(); event.stopPropagation(); return; }
      if (event.isComposing || event.key !== 'Escape') event.stopPropagation();
      // Escape is handled after dialogs, but before map-edit commands, globally.
    });
    listen(searchPanel, 'focusout', event => {
      if (isMobileWorkspaceLayout(dependencies.surfaces.layoutMode) || searchToolbarPointer) return;
      const next = event.relatedTarget;
      if (!next || next.closest('#objectSearchSurface, #objectSearchBtn, .ui-modal, [role="dialog"], .ui-overlay-scrollbar[aria-controls="objectSearchResults"]')) return;
      queueMicrotask(() => {
        if (!disposed && !isMobileWorkspaceLayout(dependencies.surfaces.layoutMode) && !searchPanel.contains(document.activeElement)) {
          (0, dependencies.workspaceUi.closeSurface)('search');
        }
      });
    });
    listen(document, 'pointerup', () => { searchToolbarPointer = false; });
    listen(document, 'pointercancel', () => { searchToolbarPointer = false; });
    listen((0, dependencies.platform.$)('objectLockBtn'), 'click', async () => {
      try { await dependencies.objectOperations.batchToggleLocked(); }
      catch (error) { dependencies.feedback.reportOperationError(error, '객체 잠금을 변경하지 못했습니다.', 'PL-OBJECT-LOCK-001', 4200); }
    });
    listen((0, dependencies.platform.$)('objectVisibilityBtn'), 'click', async () => {
      try { await dependencies.objectOperations.batchSetVisibility(); }
      catch (error) { dependencies.feedback.reportOperationError(error,'객체 표시를 변경하지 못했습니다.','PL-VIEW-COMMAND-001', 4200); }
    });
    listen((0, dependencies.platform.$)('objectDeleteBtn'), 'click', () => dependencies.objectOperations.deleteSelectedFromObjectMenu());
    Object.values(dependencies.workspaceUi.MOBILE_SHEET_IDS).forEach(id => (0, dependencies.workspaceUi.bindMobileSheetSurface)((0, dependencies.platform.$)(id)));
    listen((0, dependencies.platform.$)('mobileSearchBtn'), 'click', event => toggleWorkspaceSurface('search', event.currentTarget));
    listen((0, dependencies.platform.$)('objectSearchCloseBtn'), 'click', () => (0, dependencies.workspaceUi.closeSurface)('search', { restoreFocus: true }));
    listen(document, 'pointerdown', event => {
      const scrollbarOwner = event.target.closest('.ui-overlay-scrollbar')?.getAttribute('aria-controls');
      if (dependencies.workspaceUi.surfaceController.isOpen('search')
        && scrollbarOwner !== 'objectSearchResults'
        && !event.target.closest('#objectSearchSurface, #objectSearchBtn, #mobileSearchBtn, .map-command-toolbar, .mobile-bottom-bar, .ui-modal, [role="dialog"]')) {
        (0, dependencies.workspaceUi.closeSurface)('search');
      }
    }, true);

  }

  function bindLayerUI() {
    if (disposed) return;
    dependencies.uiRegistryCommands.installObjectSearchController((0, dependencies.mapFactories.createAppObjectSearchController)({
      window, document, getElement: dependencies.platform.$, state: dependencies.projectState.state, objectSearchGroupKeys: dependencies.mapDisplayModel.LAYER_SEARCH_GROUP_KEYS,
      layerGroupNames: dependencies.layerPresentation.layerGroupNames, createIcon: (name, className) => (0, dependencies.applicationFactories.createSemanticIcon)(document, name, className),
      createEmptyState: dependencies.uiControlServices.createEmptyState, listObjectSearchItems: dependencies.objectCatalogView.listObjectSearchItems, layerItemObjectRef: dependencies.objectLookup.layerItemObjectRef, normalizeObjectRef: dependencies.selectionServices.normalizeObjectRef, selectionDomain: dependencies.domains.selectionDomain,
      hydroCategoryKey: dependencies.hydroPresentation.hydroCategoryKey,
      isSearchOpen: () => dependencies.workspaceUi.surfaceController.isOpen('search') && dependencies.labelPresentation.builtinPlaces.isSearchOpen(),
      isSearchSurfaceOpen: () => dependencies.workspaceUi.surfaceController.isOpen('search'),
      builtinSearch: query => dependencies.labelPresentation.builtinPlaces.search(query),
      cancelBuiltinSearch: () => dependencies.labelPresentation.builtinPlaces.cancelSearch(),
      onSearchError: error => dependencies.feedback.reportOperationError(error, '내장 도시 검색에 실패했습니다.', 'PL-PLACE-SEARCH-001'),
      syncCanonicalControls: dependencies.readinessUi.syncCanonicalControls,
      selectObjectSearchItem: dependencies.navigation.selectObjectSearchItem,
      focusObjectRef: dependencies.objectOperations.focusObjectRef,
      closeSearchAfterSingleSelection: () => (0, dependencies.workspaceUi.closeSurface)('search'),
    }));
    dependencies.domains.objectSearchController.bind();
  }



  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    bound = false;
  }

  return Object.freeze({
    connect, dispose,

    get bindLayerUI() { return bindLayerUI; },
    get bindNavigationUI() { return bindNavigationUI; },
  });
}
