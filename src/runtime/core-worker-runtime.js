import { createDocumentSessionRuntime } from '../document/core-document-runtime.js';
import { viewerPolicy } from '../app/viewer-policy.js';
import { streamCoreMetadataResponse } from '../document/core-metadata-pages.js';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const documentMethods = Object.freeze({
  'core.document-load': 'load','core.document-initialize': 'initialize',
  'core.document-baseline-coverage':'baselineCoverage',
  'core.document-load-baseline': 'loadBaseline',
  'core.document-state': 'state',
  'core.document-resolve-world': 'resolveWorld', 'core.document-timeline-cursor': 'setTimelineCursor',
  'core.document-geometry-requirements':'geometryRequirements','core.document-geometry-admit':'admitGeometryResources',
  'core.document-selection-catalog': 'selectionCatalogLoad', 'core.document-selection-apply': 'selectionApply',
  'core.document-selection-snapshot': 'selectionSnapshot',
  'core.storage-baseline-load': 'storageBaselineLoad',
  'core.document-presentation-catalog': 'presentationCatalogLoad',
  'core.document-replacement-capture': 'captureReplacement','core.document-replacement-rollback': 'rollbackReplacement',
  'core.document-replacement-release': 'releaseReplacement',
  'core.document-temporal-source-prepare':'temporalSourcePrepare',
  'core.document-temporal-source-stats':'temporalSourceStats',
  'core.document-temporal-source-release':'temporalSourceRelease',
  'core.document-temporal-candidate-prepare':'temporalCandidatePrepare',
  'core.document-temporal-candidate-inspect':'temporalCandidateInspect',
  'core.document-temporal-candidate-discard':'temporalCandidateDiscard',
  'core.document-temporal-candidate-adopt':'temporalCandidateAdopt',
});

/** The single persistent C++ Project owns document, queries and selection. */
export function createCoreWorkerRuntime({ loadModule, validateFlagDataUrl, referenceOnlyGeometry = false }) {
  let modulePromise = null;
  const loadOnce = () => {
    if (!modulePromise) modulePromise = Promise.resolve().then(loadModule).catch (error => {
      // A failed download is not a reusable module. Keep successful engines.
      modulePromise = null;
      throw error;
    });
    return modulePromise;
  };
  const document = createDocumentSessionRuntime({ loadModule: loadOnce, validateFlagDataUrl, referenceOnlyGeometry });
  let loaded = false;
  let queue = Promise.resolve();
  function dispatch(operation, payload, context) {
    const result = queue.then(async () => {
      viewerPolicy.assertOperation(operation);
      context.throwIfCancelled();
      const method = documentMethods[operation];
      if (!method) fail('PL-CORE-OPERATION', `Unknown core operation: ${operation}`);
      const admission = ['core.document-load','core.document-initialize'].includes(operation);
      if (!loaded && !admission) fail('PL-CORE-NOT-LOADED','The complete C++ document is not active.');
      const outcome = await document[method](payload, context);
      if (admission) loaded = true;
      return streamCoreMetadataResponse(outcome, context);
    });
    queue = result.catch (() => {});
    return result;
  }
  async function dispose() { await queue; loaded = false; await document.dispose(); }
  return Object.freeze({ dispatch, dispose, operations: Object.freeze(Object.keys(documentMethods)) });
}
