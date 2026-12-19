import { requireProjectMonth } from './project-setup.js';
import { createProjectAdmission } from './project-admission.js';
import { createProjectReplacement } from './project-replacement.js';

const cloneValue = value => {
  if (value === undefined || value === null) return value;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(value); } catch (_) { /* fall through */ }
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneValue);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneValue(entry)]));
};

/**
 * Owns the canonical project boundary without exposing the mutable object
 * returned by the host application.
 */
export function createProjectDomain({
  replaceSnapshot = () => false,
  restoreReplacement = null,
  invalidateProject = () => {},
  reportDiagnostic = () => {},
  onProjectChanged = () => {},
  onProjectReset = () => {},
  onReplacementState = () => {},
  onReplacementCommitted = () => {},
  onReplacementError = () => {},
  documentClient = null,
  documentModel = null,
  publishCommand = null,
  readBuiltinSelectionCatalogs,
  readPresentationCatalog = null,
} = {}) {
  let generation = 0, disposed = false;
  let commandQueue = Promise.resolve();
  const readGeneration = () => generation;
  const isDisposed = () => disposed;
  const enqueueCommand = run => {
    const operation = commandQueue.then(run);
    commandQueue = operation.catch(() => {});
    return operation;
  };
  const timelineNavigation = () => Object.freeze({
    ...replacement.activeProject(),
    month:documentClient?.state?.()?.timelineCursor||null,
    range:snapshot().projectSetup?.timelineRange||null,
    scope:replacement.activeProjectScope(),
  });

  const snapshot = () => {
    if (typeof documentModel?.snapshot!=='function') throw new TypeError('The accepted C++ document read model is required.');
    return documentModel.snapshot();
  };
  const emitChanged = (reason, detail = null) => {
    const event = Object.freeze({ generation, reason: String(reason || 'project-changed'), detail: cloneValue(detail) });
    onProjectChanged(event);
    return event;
  };
  const bumpGeneration = async (reason, detail = null) => {
    generation += 1;
    admission.clearSelectionCatalogs();
    const event = { generation, reason: String(reason || 'project-reset') };
    if (detail && typeof detail === 'object') Object.assign(event, detail);
    await onProjectReset(Object.freeze(event));
    return generation;
  };
  const assertActive = () => {
    if (disposed) throw Object.assign(new Error('Project domain is disposed.'),
      { code: 'PL-CORE-CANCELLED', name: 'AbortError', cancelled: true });
  };

  const notify = (reason, detail, invalidate) => {
    for (const [stage, action] of [
      ['event', () => emitChanged(reason, detail)],
      ['render', () => { if (invalidate)invalidate(reason); }],
    ]) {
      try { action(); } catch (error) {
        try { reportDiagnostic({ stage, reason, error }); } catch (_) { /* A diagnostic cannot undo a commit. */ }
      }
    }
  };
  const admission = createProjectAdmission({
    documentClient, publishCommand, readBuiltinSelectionCatalogs,
    readGeneration, isReplacing:() => replacement.isReplacing(), isDisposed, assertActive,
    enqueueCommand, reportDiagnostic,
  });
  const replacement = createProjectReplacement({
    documentClient, documentModel, enqueueCommand, assertActive, isDisposed, readGeneration,
    bumpGeneration, readmitBuiltinSelectionCatalogs:admission.readmitBuiltinSelectionCatalogs,
    discardTemporalBuiltin:admission.discardTemporalBuiltin, readPresentationCatalog,
    publishCommand, replaceSnapshot, restoreReplacement, notify, invalidateProject,
    onReplacementState, onReplacementCommitted, onReplacementError,
  });
  const resetRenderGeneration = reason => bumpGeneration(reason || 'render-reset');
  const dispose = () => {
    if (disposed)return;
    disposed = true; replacement.invalidateOpenRequests();
  };

  const resolveWorld = async (month, options) => {
    assertActive();
    if (typeof documentClient?.resolveWorld!=='function' || typeof documentModel?.projectWorldProgressive!=='function')
      throw new TypeError('Project timeline requires the same C++ document query and accepted read model.');
    const result=await documentClient.resolveWorld(month,options);
    const epoch=documentClient.state()?.epoch,source=documentModel.snapshot(),generation=readGeneration();
    return documentModel.projectWorldProgressive(result,epoch,{
      isCurrent:()=>!disposed&&readGeneration()===generation&&documentClient.state()?.epoch===epoch&&
        documentModel.snapshot()===source&&options?.isCurrent?.()!==false&&!options?.signal?.aborted,
    });
  };

  return Object.freeze({
    snapshot,
    state: () => documentClient.state(),
    activeProject:replacement.activeProject,
    activeProjectScope:replacement.activeProjectScope,
    timelineNavigation,
    requireTimelineMonth:month => requireProjectMonth(snapshot().projectSetup, month),
    resolveWorld,
    getGeneration: () => generation,
    isReplacing:replacement.isReplacing,
    admitPresentationCatalog:admission.admitPresentationCatalog,
    admitSelectionCatalog:admission.admitSelectionCatalog,
    prepareTemporalBuiltin:admission.prepareTemporalBuiltin,
    discardTemporalBuiltin:admission.discardTemporalBuiltin,
    open:replacement.open,
    getOpenRevision:replacement.getOpenRevision,
    isOpening:replacement.isOpening,
    resetRenderGeneration,
    dispose,
  });
}
