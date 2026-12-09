export function createSelectionUiController({
  window,
  document,
  selectionDomain,
  elements = {},
  resolveRef = value => value,
  refExists = () => true,
  displayInfo = () => ({ name: '', type: '' }),
  presenters = {},
  uiActions = {},
  metrics = {},
} = {}) {
  for (const method of ['snapshot', 'replace', 'toggle', 'selectRange', 'setMany', 'clear', 'has']) {
    if (typeof selectionDomain?.[method] !== 'function') throw new TypeError('The accepted selection domain is required: ' + method);
  }
  let disposed = false;
  let pendingSnapshot = null;
  let syncFrame = 0;
  let lastRevision = -1;

  const requestFrame = window?.requestAnimationFrame?.bind(window)
    || (callback => window?.setTimeout?.(callback, 0));
  const cancelFrame = window?.cancelAnimationFrame?.bind(window)
    || (handle => window?.clearTimeout?.(handle));

  const selection = () => selectionDomain.snapshot().selection;
  const generation = () => selectionDomain.snapshot().projectGeneration;

  const primary = snapshot => {
    const current = snapshot?.selection || snapshot || selection();
    return current.items?.find(item => item.key === current.primaryKey)
      || current.items?.at?.(-1)
      || null;
  };

  const renderMultiple = current => {
    if ((current.items?.length || 0) <= 1) return false;
    const types = [...new Set(current.items.map(item => displayInfo(item).type).filter(Boolean))];
    presenters.multiple?.(current, {
      typeLabel: types.length === 1 ? types[0] : '여러 유형',
    });
    return true;
  };

  const presentSelectionState = (current, { refreshOnly = true } = {}) => {
    const count = current.items.length;
    if (!count) {
      uiActions.clearPresenter?.({ refreshOnly: false });
      return null;
    }
    const ref = primary(current);
    if (count > 1) renderMultiple(current);
    else {
      const presenter = presenters.resolve?.(ref) || presenters[ref.domain] || presenters.default;
      presenter?.(ref, { refreshOnly });
    }
    return ref;
  };

  const presentPrimary = (options = {}) => {
    if (disposed) return false;
    return !!presentSelectionState(selection(), { refreshOnly: false, ...options });
  };

  const syncNow = (snapshot, { force = false } = {}) => {
    if (disposed) return false;
    const currentSnapshot = snapshot || selectionDomain.snapshot();
    if (!currentSnapshot || (!force && currentSnapshot.revision === lastRevision)) return false;
    lastRevision = currentSnapshot.revision;
    const startedAt = globalThis.performance?.now?.() || Date.now();
    const current = currentSnapshot.selection;
    const multiple = current.items.length > 1;
    document?.body?.classList?.toggle('multi-selection-active', multiple);
    if (multiple) {
      // Keep the status bar reserved for single-object context information.
      if (elements.selectionStatus) elements.selectionStatus.textContent = '';
    }
    presentSelectionState(current);
    uiActions.syncBatchActions?.(current);
    uiActions.syncMapSurfaces?.(current);
    uiActions.syncLayerRows?.(current);
    metrics.selectionUiSyncCount = Number(metrics.selectionUiSyncCount || 0) + 1;
    metrics.summaryMs = (globalThis.performance?.now?.() || Date.now()) - startedAt;
    return true;
  };

  const sync = (snapshot = selectionDomain.snapshot()) => {
    if (disposed) return false;
    pendingSnapshot = snapshot;
    if (syncFrame) {
      metrics.selectionUiCoalescedCount = Number(metrics.selectionUiCoalescedCount || 0) + 1;
      return false;
    }
    syncFrame = requestFrame?.(() => {
      syncFrame = 0;
      const next = pendingSnapshot || selectionDomain.snapshot();
      pendingSnapshot = null;
      syncNow(next);
    }) || 0;
    return true;
  };

  const applyIntent = async (value, {
    mode = 'replace',
    orderedRefs = [],
    scope = 'map',
    refreshOnly = false,
  } = {}) => {
    if (disposed) return false;
    const ref = resolveRef(value);
    if (!ref || !refExists(ref)) return false;
    const origin = generation();
    const startedAt = globalThis.performance?.now?.() || Date.now();
    if (mode === 'toggle') await selectionDomain.toggle(ref, { scope, reason: 'object-selection-toggle' });
    else if (mode === 'range') await selectionDomain.selectRange(ref, orderedRefs, { scope, reason: 'object-selection-range' });
    else await selectionDomain.replace(ref, { scope, reason: 'object-selection-replace' });
    if (disposed || origin !== generation()) return false;
    metrics.controllerMs = (globalThis.performance?.now?.() || Date.now()) - startedAt;
    const selected = selectionDomain.has(ref);
    const current = selection();
    const clickedPrimary = selected && primary(current)?.key === ref.key;
    presentSelectionState(current, { refreshOnly: clickedPrimary ? refreshOnly : true });
    uiActions.closeChooser?.();
    if (clickedPrimary&&current.items.length===1&&!refreshOnly&&scope==='map')
      uiActions.onMapSelectionIntent?.(selectionDomain.snapshot());
    return selected;
  };

  const replaceMany = async (refs, {
    primary: preferred = null,
    scope = 'map',
    reason = 'selection-replace-many',
    present = true,
  } = {}) => {
    if (disposed) return [];
    const origin = generation();
    const normalized = [...new Map((refs || []).map(resolveRef).filter(ref => ref && refExists(ref)).map(ref => [ref.key, ref])).values()];
    const preferredRef = resolveRef(preferred);
    const nextPrimary = normalized.find(ref => ref.key === preferredRef?.key) || normalized.at(-1) || null;
    await selectionDomain.setMany(normalized, { primary: nextPrimary, scope, reason });
    if (disposed || origin !== generation()) return [];
    if (present) presentSelectionState(selection());
    return selection().items;
  };

  const restore = snapshot => replaceMany(snapshot?.items || [], {
    primary: snapshot?.items?.find?.(item => item.key === snapshot.primaryKey) || null,
    reason: 'restore-selection',
  });

  const clear = async (options = {}) => {
    if (disposed) return false;
    const origin = generation();
    const changed = await selectionDomain.clear({ scope: options.scope || 'ui', reason: options.reason || 'selection-clear' });
    if (disposed || origin !== generation()) return false;
    uiActions.clearPresenter?.(options);
    return changed;
  };

  const resetProject = () => {
    lastRevision = -1;
    pendingSnapshot = null;
    if (syncFrame) cancelFrame?.(syncFrame);
    syncFrame = 0;
    return syncNow(selectionDomain.snapshot(), { force: true });
  };

  const dispose = () => {
    disposed = true;
    if (syncFrame) cancelFrame?.(syncFrame);
    syncFrame = 0;
    pendingSnapshot = null;
  };

  const api = Object.freeze({ applyIntent, replaceMany, restore, sync, syncNow, presentPrimary, clear, resetProject, dispose });
  return api;
}
