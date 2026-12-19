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
    const current=get('currentMapChoice');
    const {projectId,choices,select}=dependencies.projectPicker;
    for(const choice of choices){
      if(choice.projectId===projectId)continue;
      const button=document.createElement('button');
      button.type='button';
      button.className=current.className;
      const label=document.createElement('bdi');
      label.textContent=choice.name;
      button.append(label);
      current.parentElement.append(button);
      listen(button,'click',()=>select(choice.projectId));
      subscriptions.push(()=>button.remove());
    }
    trigger.disabled = false;
    listen(trigger, 'click', () => {
      positionPicker();
      picker.showModal();
      trigger.setAttribute('aria-expanded', 'true');
    });
    listen(window, 'resize', () => {
      if (picker.open) positionPicker();
    });
    listen(current, 'click', () => {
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
    listen((0, dependencies.platform.$)('resetViewBtn'), 'click', () => {
      if (!isMobileWorkspaceLayout(dependencies.surfaces.layoutMode)) (0, dependencies.workspaceUi.closeSurface)('search');
      (0, dependencies.navigation.resetView)();
    });
    const searchPanel = (0, dependencies.platform.$)('objectSearchSurface');
    listen(searchPanel, 'keydown', event => {
      if (dependencies.projectState.state.projectReplacing) { event.preventDefault(); event.stopPropagation(); return; }
      if (event.isComposing || event.key !== 'Escape') event.stopPropagation();
      // Escape is handled after dialogs, but before map navigation commands, globally.
    });
    listen(searchPanel, 'focusout', event => {
      if (isMobileWorkspaceLayout(dependencies.surfaces.layoutMode) || searchToolbarPointer) return;
      const next = event.relatedTarget;
      if (!next || next.closest('#objectSearchSurface, .ui-modal, [role="dialog"]')) return;
      queueMicrotask(() => {
        if (!disposed && !isMobileWorkspaceLayout(dependencies.surfaces.layoutMode) && !searchPanel.contains(document.activeElement)) {
          (0, dependencies.workspaceUi.closeSurface)('search');
        }
      });
    });
    listen(document, 'pointerup', () => { searchToolbarPointer = false; });
    listen(document, 'pointercancel', () => { searchToolbarPointer = false; });
    Object.values(dependencies.workspaceUi.MOBILE_SHEET_IDS).forEach(id => (0, dependencies.workspaceUi.bindMobileSheetSurface)((0, dependencies.platform.$)(id)));
    listen(document, 'pointerdown', event => {
      if (dependencies.workspaceUi.surfaceController.isOpen('search')
        && !event.target.closest('#objectSearchSurface, .ui-modal, [role="dialog"]')) {
        (0, dependencies.workspaceUi.closeSurface)('search');
      }
    }, true);

  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    bound = false;
  }

  return Object.freeze({
    connect, dispose,

    get bindNavigationUI() { return bindNavigationUI; },
  });
}
