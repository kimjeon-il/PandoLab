import { createCoreDocumentClient } from './core-document-client.js';
import { createCoreDocumentReadModel } from './core-document-read-model.js';

/** One C++ owner and its accepted immutable projection for the read-only Viewer. */
export function createDocumentSession({ initialProject, onTransition = () => {}, createWorker, referenceOnlyGeometry = false } = {}) {
  const documentModel = createCoreDocumentReadModel(initialProject);
  const commandOwner = createCoreDocumentClient({ referenceOnlyGeometry, ...(createWorker ? { createWorker } : {}),
    prepareTransition:(result,operation,_payload,verifiedResources,options)=>
      documentModel.prepareTransition(result,operation,verifiedResources,options),
    onTransition:(result,operation,payload)=>onTransition(result,operation,payload),
  });
  return Object.freeze({ documentModel, commandOwner });
}
