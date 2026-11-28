import { createCanonicalGeometryVersionStore as createGeometryVersionStore } from '../geometry/geometry-version-store.js';
import { fields, invalid, freeze } from './core-read-contract.js';
import { loadAcceptedStorage, candidateForDelta, candidateForGeometryAdmission } from './core-document-storage.js';
import { CORE_METADATA_PAGE_ROWS, finishCoreMetadataSteps, prepareCoreMetadataSteps } from './core-metadata-pages.js';
import { createCoreWorldProjection } from './core-world-projection.js';

/** Publishes immutable storage and world projections from the same accepted Core responses. */
export function createCoreDocumentReadModel(initialProject) {
  const {geometries:initialGeometries, ...initialProperties} = initialProject;
  const initial = structuredClone(initialProperties);
  let geometries = createGeometryVersionStore(initialGeometries);
  let project = freeze({...initial, geometries:geometries.snapshot()});
  let provenance = null;
  const projection = createCoreWorldProjection({readProject:() => project, readGeometries:() => geometries});

  function acceptLoadedProject(value) {
    const next = loadAcceptedStorage(value, geometries);
    project = next.project;
    geometries = next.geometries;
    provenance = null;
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
  const fullOperations=new Set(['core.document-load','core.document-load-baseline',
    'core.document-initialize','core.document-replacement-rollback']);

  function* transitionSteps(result,operation,verifiedResources) {
    let complete=fullOperations.has(operation);
    if(operation==='core.document-temporal-candidate-adopt') {
      complete=Object.hasOwn(result||{},'project');
      const delta=result?.delta!=null;
      if(complete===delta)invalid('Core adoption requires exactly one complete project or temporal delta.');
      if(delta&&(!result.worldDelta||result.world))invalid('Core delta adoption requires its authoritative world delta.');
    }
    if(complete) {
      if(result?.delta!=null||result?.worldDelta!=null)
        invalid('A complete Core snapshot cannot contain a temporal delta.');
      const next=loadAcceptedStorage(result.project,geometries);
      const prepared=result.world
        ?yield* projection.prepareWorldSteps(result.world,result.state.epoch,next.project,next.geometries,true)
        :null;
      return ()=>{
        project=next.project;geometries=next.geometries;provenance=null;
        if(prepared)projection.publishPreparedWorld(prepared);else projection.reset();
        return project;
      };
    }

    const temporal=operation==='core.document-timeline-cursor'||
      (operation==='core.document-temporal-candidate-adopt'&&result?.delta!=null);
    const delta=result?.worldDelta;
    const large=temporal&&delta&&(
      [delta.upserts,delta.removed,delta.retainedOrder].some(rows=>Array.isArray(rows)&&rows.length>CORE_METADATA_PAGE_ROWS)||
      (delta.entityCount>CORE_METADATA_PAGE_ROWS&&(
        delta.entityCount!==projection.world()?.entities.length||delta.removed?.length||
        Object.hasOwn(delta,'retainedOrder'))));
    if(large) {
      let next={project,geometries,provenance};
      if(operation==='core.document-timeline-cursor') {
        if(!result?.geometryDelta)invalid('Core resource transition requires a geometry receipt.');
        const admitted=candidateForGeometryAdmission(next.project,next.geometries,result.geometryDelta,verifiedResources);
        if(admitted)next={...next,...admitted};
      }
      if(result.delta)next=candidateForDelta(next.project,next.geometries,next.provenance,result.delta,verifiedResources);
      const prepared=yield* projection.prepareWorldDeltaSteps(delta,result.state,next.project,next.geometries);
      return ()=>{
        project=next.project;geometries=next.geometries;provenance=next.provenance;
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
    if (result?.delta) apply(result.delta,verifiedResources);
    if(operation==='core.document-timeline-cursor'||(operation==='core.document-temporal-candidate-adopt'&&result.delta!=null)) {
      if(!result?.worldDelta)invalid('A temporal transition requires a Core world delta.');
      projection.acceptWorldDelta(result.worldDelta,result.state);
    }
    else if (result?.world) projection.acceptWorld(result.world,result.state.epoch);
    else if (result?.state && projection.world() && result.state.epoch!==projection.world().sourceEpoch) {
      if (result.delta && result.delta.timelineRecords!==null)
        invalid('A changed C++ timeline requires its authoritative resolved world acknowledgement.');
      projection.rebaseWorld(result.state.epoch);
    }
    return project;
  }
  function apply(delta, verifiedResources) {
    const next = candidateForDelta(project, geometries, provenance, delta, verifiedResources);
    project = next.project;
    geometries = next.geometries;
    provenance = next.provenance;
    return project;
  }
  return Object.freeze({
    snapshot:() => project, get, list, geometry:ref => geometries.get(ref), provenance:() => provenance,
    acceptLoadedProject, apply, projectWorld:projection.projectWorld, acceptWorld:projection.acceptWorld,
    acceptTransition, prepareTransition, projectWorldProgressive:projection.projectWorldProgressive,
    world:projection.world, territorialViews:projection.territorialViews,
  });
}
