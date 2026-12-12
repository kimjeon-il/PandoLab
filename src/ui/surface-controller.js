import { isMobileWorkspaceLayout } from './workspace-layout.js';

/** Single active Viewer drawer; no duplicate selection/document state. */
export function createSurfaceController({getElement, getLayout, document}) {
  const panels = {search:'objectSearchSurface', details:'objectDetailSurface'};
  let activeSurface = null, activeMobileSheet = null;
  function open(surface) {
    if (!Object.hasOwn(panels, surface))return false;
    activeSurface = surface;
    activeMobileSheet = isMobileWorkspaceLayout(getLayout())?surface:null;
    return true;
  }
  function close(surface) {
    if (!Object.hasOwn(panels, surface)||activeSurface!==surface)return false;
    activeSurface = null;
    activeMobileSheet = null;
    return true;
  }
  const isOpen = surface => activeSurface===surface;
  function render() {
    const layout = getLayout();
    const mobile = isMobileWorkspaceLayout(layout);
    for (const [surface, id] of Object.entries(panels)) {
      const panel = getElement(id), opened = isOpen(surface);
      if (!panel)throw new TypeError('Missing workspace surface: '+id);
      panel.classList.toggle('surface-open', opened);
      if (surface==='details') {
        panel.inert = !opened;
        panel.setAttribute('aria-hidden', String(!opened));
      }
    }
    getElement('timelineControls').inert = layout==='mobile' && isOpen('details');
    document.body.classList.toggle('map-sheet-open', mobile&&!!activeMobileSheet);
    return {searchOpen:isOpen('search'), detailsOpen:isOpen('details'), activeMobileSheet};
  }
  function syncLayout(previousLayout) {
    if (getLayout()===previousLayout)return;
    activeMobileSheet = isMobileWorkspaceLayout(getLayout())?activeSurface:null;
  }
  return Object.freeze({open, close, isOpen, render, syncLayout, get activeMobileSheet() {return activeMobileSheet;}});
}
