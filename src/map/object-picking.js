import {setFlagImage} from '../ui/country-flags.js';
import { geometryHitsScreenPoint as screenGeometryHit } from '../geometry/geometry-screen-hit.js';
import { occupationAt } from '../document/territorial-affiliation.js';
import { layerObjectRank, territorialPaintRole } from '../ui/layer-presentation.js';
import { createSemanticIcon } from '../ui/icon-utils.js';
/** ObjectPicking: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createObjectPicking({performanceRecorder = null, closeActiveOverlay = null} = {}) {
  let dependencies;
  let objectPickRevision = 0;
  let clickController = null;
  let objectChooserPresentationRevision = 0;
  let chooserCandidates = [];
  let objectChooserIntentMode = 'replace';

  function connect(ports) {
    if (dependencies) throw new Error('object-picking already connected');
    dependencies = ports;
  }

  function geometryHitsScreenPoint(geometry, coord, screenPoint, tolerance = 8) {
    return screenGeometryHit(geometry, coord, screenPoint, tolerance, {
      project: (0, dependencies.mapView.activeProjection)(),
      contains: dependencies.landRelations.pointInCountryFeature,
    });
  }

  function objectRefSelectable(value) {
    const ref = (0, dependencies.selectionServices.normalizeObjectRef)(value);
    if (!ref || !dependencies.objectOperations.objectRefVisible(ref)) return false;
    if (ref.domain === 'distribution') {
      const group = 'distributions';
      const state = dependencies.projectState.state;
      if (state.layerVisibility[group] === false || !(0, dependencies.layerPresentation.isLayerItemVisible)(group, ref.id)) return false;
      if (state.distributionSettings?.renderMode !== 'single') return true;
      const firstVisible = state.distributionLayers.find(layer => (0, dependencies.layerPresentation.isLayerItemVisible)(group, layer.id))?.id;
      const active = state.distributionLayers.some(layer => layer.id === state.distributionSettings.activeLayerId
        && (0, dependencies.layerPresentation.isLayerItemVisible)(group, layer.id))
        ? state.distributionSettings.activeLayerId : firstVisible;
      return ref.id === active;
    }
    return true;
  }

  function selectableVisualRank(ref) {
    const order = dependencies.projectState.state.layerPresentation?.overlayOrder || dependencies.renderScene.OVERLAY_GROUPS;
    let group = '';
    if (ref.domain === 'distribution') group = 'distributions';
    else if (ref.domain === 'territorial') group = 'objects';
    else if (ref.domain === 'label') group = 'labels';
    else if (ref.domain === 'hydro') group = 'hydro';
    const index = order.indexOf(group);
    // General hierarchy fills claim land before independent overlays are drawn.
    if (ref.domain==='territorial') {const role = territorialPaintRole(dependencies.territorialModel.entityRepository.get(ref.id)); if (role==='country-fill')return 500; if (role==='territorial-fill')return 600;}
    if (index >= 0) return 1000 + index;
    return { labels: 1300, hydro: 850, objects: 500 }[group] || 700;
  }

  function compareVisualOrder(left, right) {
    return selectableVisualRank(right) - selectableVisualRank(left)
      || (left.domain === 'territorial' && right.domain === 'territorial'
        ? dependencies.territorialModel.entityRepository.ancestors(right.id).length
          - dependencies.territorialModel.entityRepository.ancestors(left.id).length : 0)
      || layerObjectRank(dependencies.projectState.state.layerPresentation, right.key)
        - layerObjectRank(dependencies.projectState.state.layerPresentation, left.key);
  }

  async function selectableObjectsAt(screenPoint, coord, { seedRefs = [], includeLabels = true, includeHydro = true, signal } = {}) {
    signal?.throwIfAborted();
    const candidates = [], keys = new Set();
    const add = ref => {
      const normalized = (0, dependencies.selectionServices.normalizeObjectRef)(ref);
      if (objectRefSelectable(normalized) && !keys.has(normalized.key)) {keys.add(normalized.key); candidates.push(normalized);}
    };
    seedRefs.forEach(add);
    (await dependencies.rendering.mapRenderer.queryObjectRefs(screenPoint, {includeHydro, includeLabels, signal})).forEach(ref => {
      if ((includeHydro||ref.domain!=='hydro')&&(includeLabels||ref.domain!=='label'))add(ref);
    });
    signal?.throwIfAborted();
    // Only suppress the coincident underlying owner. Other hits retain the chooser.
    const covered=new Set();
    if(candidates.length>1)for(const ref of candidates){
      if(ref.domain!=='territorial')continue;
      const row=dependencies.territorialModel.entityRepository.get(ref.id);
      const admin=occupationAt(row?.properties?.metadata,dependencies.projectState.state.timelineCursor);
      if(admin?.phase==='wartime')covered.add(admin.territorialOwnerId);
    }
    return candidates.filter(ref=>ref.domain!=='territorial'||!covered.has(ref.id)).sort(compareVisualOrder);
  }

  function chooserOrder(candidates) {
    const territorial = new Map(candidates.filter(ref=>ref.domain==='territorial').map(ref=>[ref.id,ref]));
    const seen = new Set(), ordered = [];
    const append = ref => {
      if (!ref || seen.has(ref.key))return;
      seen.add(ref.key);
      ordered.push(ref);
    };
    for (const ref of candidates) {
      if (ref.domain==='territorial') {
        const ancestors = dependencies.territorialModel.entityRepository.ancestors(ref.id);
        for (const ancestor of ancestors.slice().reverse())append(territorial.get(String(ancestor.id)));
      }
      append(ref);
    }
    return ordered;
  }

  function chooserVisual(ref, info) {
    const iconName = ({territorial:'territory', hydro:'lake', label:'place', distribution:'distribution'})[ref.domain] || 'map';
    const icon = () => createSemanticIcon(document, iconName);
    if (!info.flagUrl)return icon();
    const flag = document.createElement('img');
    flag.className = 'object-chooser-flag';
    flag.alt = '';
    flag.decoding = 'async';
    flag.addEventListener('error',()=>{if(flag.isConnected)flag.replaceWith(icon());},{once:true});
    setFlagImage(flag,info.flagUrl);
    return flag;
  }

  function closeObjectChooser({ restoreFocus = false, cancelPending = true } = {}) {
    if (cancelPending) {objectPickRevision += 1; clickController?.abort(); clickController = null;}
    objectChooserPresentationRevision += 1;
    objectChooserIntentMode = 'replace';
    const hadCandidates = chooserCandidates.length>0;
    chooserCandidates = [];
    if (hadCandidates)dependencies.rendering.invalidateChooserHighlight?.();
    const chooser = (0, dependencies.platform.$)('objectChooser');
    if (!chooser) return;
    chooser.classList.add('hidden');
    chooser.removeAttribute('style');
    if (restoreFocus) (0, dependencies.platform.$)('map')?.focus();
  }

  function openObjectChooser(candidates, screenPoint, intentMode) {
    const chooser = (0, dependencies.platform.$)('objectChooser');
    const list = (0, dependencies.platform.$)('objectChooserList');
    if (!chooser || !list || candidates.length < 2) return closeObjectChooser();
    if (dependencies.surfaces.isMobile()&&closeActiveOverlay)closeActiveOverlay();
    objectChooserIntentMode = intentMode === 'toggle' ? 'toggle' : 'replace';
    chooserCandidates = chooserOrder(candidates);
    list.replaceChildren(...chooserCandidates.map((ref, index) => {
      const info = dependencies.objectOperations.objectDisplayInfo(ref);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ui-button ui-menu-item';
      button.dataset.objectChooserIndex = String(index);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(dependencies.domains.selectionDomain.has(ref)));
      const name = document.createElement('span');
      name.textContent = info.name;
      button.append(chooserVisual(ref,info),name);
      return button;
    }));
    chooser.classList.remove('hidden');
    dependencies.rendering.invalidateChooserHighlight?.();
    const presentationRevision = ++objectChooserPresentationRevision;
    if ((0, dependencies.surfaces.isMobile)()) {
      chooser.removeAttribute('style');
      requestAnimationFrame(() => {
        if (presentationRevision !== objectChooserPresentationRevision || chooser.classList.contains('hidden')) return;
        list.querySelector('[role="option"]')?.focus({ preventScroll: true });
      });
      return;
    }
    const bounds = (0, dependencies.platform.$)('map')?.getBoundingClientRect();
    if (!bounds) return;
    const edge = 8;
    requestAnimationFrame(() => {
      if (presentationRevision !== objectChooserPresentationRevision || chooser.classList.contains('hidden')) return;
      const width = chooser.offsetWidth || 300;
      const height = chooser.offsetHeight || 200;
      chooser.style.left = `${(0, dependencies.platform.clamp)(screenPoint[0] + 12, edge, Math.max(edge, bounds.width - width - edge))}px`;
      chooser.style.top = `${(0, dependencies.platform.clamp)(screenPoint[1] + 12, edge, Math.max(edge, bounds.height - height - edge))}px`;
      list.querySelector('[role="option"]')?.focus({preventScroll:true});
    });
  }

  async function chooseObjectCandidate(index, { toggle = false } = {}) {
    const ref = chooserCandidates[Number(index)];
    if (!objectRefSelectable(ref)) return false;
    const mode = toggle || objectChooserIntentMode === 'toggle' ? 'toggle' : 'replace';
    await dependencies.domains.selectionUiController.applyIntent(ref, { mode, scope: 'map' });
    return true;
  }

  async function handleObjectSelectionAt(screenPoint, { sourceEvent = dependencies.platform.d3.event, hitRef = null } = {}) {
    if (dependencies.rendering.mapRenderer.canPickFrame?.()===false)return false;
    const requestRevision = ++objectPickRevision;
    clickController?.abort(); const controller = new AbortController(); clickController = controller;
    const projectGeneration = dependencies.domains.projectDomain?.getGeneration?.() ?? 0;
    const pickViewRevision = dependencies.mapLayout.viewRevision;
    const source = sourceEvent?.sourceEvent || sourceEvent || {};
    const intentMode = source.ctrlKey || source.metaKey ? 'toggle' : 'replace';
    closeObjectChooser({ cancelPending: false });
    const inputStartedAt = performance.now();
    const performanceBefore = performanceRecorder ? performanceRecorder.snapshot() : null;
    Object.assign(dependencies.rendering.selectionPerformanceMetrics, {
      handlerMs: 0, indexQueryMs: 0, indexedCandidateCount: 0, exactHitTestCount: 0,
      gpuPickMs: 0, pickCacheHit: false, direct: false,
    });
    const normalizedHit = (0, dependencies.selectionServices.normalizeObjectRef)(hitRef);
    const coord = (0, dependencies.mapView.screenToGeo)(screenPoint);
    if (!coord) {
      closeObjectChooser();
      await dependencies.domains.selectionUiController.clear({ reason: 'map-background-selection-clear' });
      if (projectGeneration!==dependencies.domains.projectDomain.getGeneration())return false;
      return false;
    }
    let candidates;
    try {candidates = (await selectableObjectsAt(screenPoint, coord, {seedRefs:[normalizedHit], signal:controller.signal})).filter(objectRefSelectable);}
    catch (error) {if (controller.signal.aborted||error?.name==='AbortError'||error?.cancelled)return false; throw error;}
    finally {if (clickController===controller)clickController = null;}
    if (requestRevision !== objectPickRevision
      || projectGeneration !== (dependencies.domains.projectDomain?.getGeneration?.() ?? 0)
      || pickViewRevision !== dependencies.mapLayout.viewRevision) return false;
    if (!candidates.length) {
      closeObjectChooser({ cancelPending: false });
      await dependencies.domains.selectionUiController.clear({ reason: 'map-background-selection-clear' });
      if (projectGeneration!==dependencies.domains.projectDomain.getGeneration())return false;
      return false;
    }
    if (candidates.length > 1) {
      openObjectChooser(candidates, screenPoint, intentMode);
      return true;
    }
    const target = candidates[0];
    await dependencies.domains.selectionUiController.applyIntent(target, { mode: intentMode, scope: 'map' });
    if (projectGeneration!==dependencies.domains.projectDomain.getGeneration() || pickViewRevision!==dependencies.mapLayout.viewRevision)return false;
    dependencies.rendering.selectionPerformanceMetrics.handlerMs = performance.now() - inputStartedAt;
    if (performanceRecorder)requestAnimationFrame(() => performanceRecorder.publish(inputStartedAt, performanceBefore,`map:${target.key}`));
    return true;
  }

  function getTerritorialLabelRef(labelId) {
    const key = String(labelId);
    const ref = dependencies.territorialObjectModel.territorialScope.labelReferences().get(key);
    const entity = dependencies.territorialModel.entityRepository.get(key);
    return dependencies.selectionServices.normalizeObjectRef(ref || (entity
      ? { domain: 'territorial', type: 'entity', id: entity.id } : null));
  }

  async function handleMapClick(screenPoint, { territorialLabelId = '' } = {}) {
    try {
    if (dependencies.projectState.state.spacePanActive) return;
    // A label names an explicit object even when its text is over another
    // territory or outside the globe. Other tools retain coordinate dispatch.
    if (territorialLabelId) {
      if (dependencies.projectState.state.projectReplacing) return false;
      const ref = getTerritorialLabelRef(territorialLabelId);
      if (!objectRefSelectable(ref)) return false;
      closeObjectChooser();
      const event = dependencies.platform.d3.event;
      const source = event?.sourceEvent || event || {};
      return await dependencies.domains.selectionUiController.applyIntent(ref, {
        mode: source.ctrlKey || source.metaKey ? 'toggle' : 'replace', scope: 'map',
      });
    }
    return await handleObjectSelectionAt(screenPoint);
    } catch (error) {
      dependencies.feedback.reportOperationError(error, '지도 작업을 적용하지 못했습니다.', 'PL-MAP-CLICK-001', 4200);
      return false;
    }
  }

  function bindChooser() {
    (0, dependencies.platform.$)('objectChooserCloseBtn')?.addEventListener('click', () => (0, closeObjectChooser)({ restoreFocus: true }));
    (0, dependencies.platform.$)('objectChooserList')?.addEventListener('click', async event => {
      const button = event.target.closest('[data-object-chooser-index]');
      if (!button) return;
      try { await chooseObjectCandidate(button.dataset.objectChooserIndex, { toggle: event.ctrlKey || event.metaKey }); }
      catch (error) { dependencies.feedback.reportOperationError(error,'겹친 객체를 선택하지 못했습니다.','PL-SELECTION-CHOOSER-001', 4200); }
    });
    (0, dependencies.platform.$)('objectChooserList')?.addEventListener('keydown', event => {
      const items = [...event.currentTarget.querySelectorAll('[data-object-chooser-index]')];
      const current = items.indexOf(document.activeElement);
      const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        closeObjectChooser({ restoreFocus: true });
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        return;
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
        return;
      }
      if (delta) {
        event.preventDefault();
        items[(current + delta + items.length) % items.length]?.focus();
      }
    });

    document.addEventListener('keydown', event => {if (event.key==='Escape')closeObjectChooser({restoreFocus:true});});
    document.addEventListener('pointerdown', event => {if (!event.target.closest('#objectChooser,#map'))closeObjectChooser();});
  }
  return Object.freeze({
    connect,

    get closeObjectChooser() { return closeObjectChooser; },
    get chooseObjectCandidate() { return chooseObjectCandidate; },
    selectableObjectsAt,
    highlightCandidates:() => chooserCandidates.slice(),
    bindChooser,
    get geometryHitsScreenPoint() { return geometryHitsScreenPoint; },
    get handleMapClick() { return handleMapClick; },
    get getTerritorialLabelRef() { return getTerritorialLabelRef; },
    get handleObjectSelectionAt() { return handleObjectSelectionAt; },
  });
}
