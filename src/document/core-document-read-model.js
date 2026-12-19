import { createCanonicalGeometryVersionStore as createGeometryVersionStore } from '../geometry/geometry-version-store.js';
import { fields, invalid, freeze } from './core-read-contract.js';
import { loadAcceptedStorage, candidateForGeometryAdmission } from './core-document-storage.js';
import { CORE_METADATA_PAGE_ROWS, finishCoreMetadataSteps, prepareCoreMetadataSteps } from './core-metadata-pages.js';
import { createCoreWorldProjection } from './core-world-projection.js';

/** Publishes immutable storage and world projections from the same accepted Core responses. */
export function createCoreDocumentReadModel(initialProject) {
  const {geometries:initialGeometries, ...initialProperties} = initialProject;
  const initial = structuredClone(initialProperties);
  let geometries = createGeometryVersionStore(initialGeometries);
  let project = freeze({...initial, geometries:geometries.snapshot()});
  const projection = createCoreWorldProjection({readProject:() => project, readGeometries:() => geometries});

  function acceptLoadedProject(value) {
    const next = loadAcceptedStorage(value, geometries);
    project = next.project;
    geometries = next.geometries;
    projection.reset();
    return project;
  }
  function list(domain) {
    const field = fields[domain];
    if (!field) invalid(`Unsupported C++ document domain: ${String(domain)}`);
    if (domain==='hydro' && projection.world())return projection.hydroViews();
    return project[field];
  }
  function get(ref) {
    if (!ref || typeof ref.id !== 'string') invalid('An explicit C++ document object reference is required.');
    return projection.getIdentity(list(ref.domain), ref.id);
  }
  function applyGeometryAdmission(delta, verified) {
    const next = candidateForGeometryAdmission(project, geometries, delta, verified);
    if (!next)return;
    const previousProject = project;
    project = next.project;
    geometries = next.geometries;
    projection.rebaseGeometrySource(previousProject);
  }
  const fullOperations=new Set(['core.document-load',
    'core.document-replacement-rollback','core.document-temporal-candidate-adopt']);

  function* transitionSteps(result,operation,verifiedResources) {
    if(fullOperations.has(operation)) {
      if(result?.worldDelta!=null)invalid('A complete Core snapshot cannot contain a temporal delta.');
      const next=loadAcceptedStorage(result.project,geometries);
      const prepared=result.world
        ?yield* projection.prepareWorldSteps(result.world,result.state.epoch,next.project,next.geometries,true)
        :null;
      return ()=>{
        project=next.project;geometries=next.geometries;
        if(prepared)projection.publishPreparedWorld(prepared);else projection.reset();
        return project;
      };
    }

    const delta=result?.worldDelta;
    if(operation==='core.document-timeline-cursor'&&delta&&(
      [delta.upserts,delta.removed].some(rows=>Array.isArray(rows)&&rows.length>CORE_METADATA_PAGE_ROWS)||
      (delta.entityCount>CORE_METADATA_PAGE_ROWS&&(
        delta.entityCount!==projection.world()?.entities.length||delta.removed?.length)))) {
      if(!result.geometryDelta)invalid('Core resource transition requires a geometry receipt.');
      const next=candidateForGeometryAdmission(project,geometries,result.geometryDelta,verifiedResources)??{project,geometries};
      const prepared=yield* projection.prepareWorldDeltaSteps(delta,result.state,next.project,next.geometries);
      return ()=>{
        project=next.project;geometries=next.geometries;
        projection.publishPreparedWorld(prepared);
        return project;
      };
    }
    return ()=>acceptOtherTransition(result,operation,verifiedResources);
  }
  const acceptTransition=(result,operation,verifiedResources)=>
    finishCoreMetadataSteps(transitionSteps(result,operation,verifiedResources))();
  const prepareTransition=(result,operation,verifiedResources,options)=>
    prepareCoreMetadataSteps(transitionSteps(result,operation,verifiedResources),options);

  function acceptOtherTransition(result,operation,verifiedResources) {
    if(operation==='core.document-geometry-admit'||operation==='core.document-timeline-cursor'){
      if(!result?.geometryDelta)invalid('Core resource transition requires a geometry receipt.');
      applyGeometryAdmission(result.geometryDelta,verifiedResources);
    }
    if(operation==='core.document-timeline-cursor') {
      if(!result?.worldDelta)invalid('A temporal transition requires a Core world delta.');
      projection.acceptWorldDelta(result.worldDelta,result.state);
    }
    else if (result?.world) projection.acceptWorld(result.world,result.state.epoch);
    else if (result?.state && projection.world() && result.state.epoch!==projection.world().sourceEpoch) {
      projection.rebaseWorld(result.state.epoch);
    }
    return project;
  }
  return Object.freeze({
    snapshot:() => project, get, list, geometry:ref => geometries.get(ref),
    acceptLoadedProject, projectWorld:projection.projectWorld, acceptWorld:projection.acceptWorld,
    acceptTransition, prepareTransition, projectWorldProgressive:projection.projectWorldProgressive,
    world:projection.world, territorialViews:projection.territorialViews,
  });
}
