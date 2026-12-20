import { VIEWER_RESOURCE_CAPABILITIES } from '../runtime/resource-capabilities.js';
import { createWorkspaceSurfaces } from '../ui/workspace-surfaces.js';
import { createProjectSession } from '../document/project-session.js';
import { createRenderQuality } from '../rendering/render-quality.js';
import { createPointerTargets } from '../map/pointer-targets.js';
import { createCameraNavigation } from '../map/camera-navigation.js';
import { createSpatialIndex } from '../geometry/spatial-index.js';
import { createMapProjection } from '../map/map-projection.js';
import { createObjectPresentation } from '../ui/object-presentation.js';
import { createHydroSettings } from '../ui/physical-settings.js';
import { createObjectCatalog } from '../document/object-catalog.js';
import { createTerritorialLabels } from '../rendering/territorial-labels.js';
import { createPhysicalResources } from '../rendering/physical-map-controller.js';
import { createMapHost } from '../ui/map-workspace-host.js';
import { createObjectPicking } from '../map/object-picking.js';
import { mapProjectResourcePath } from '../data/map-project-manifest.js';

/** One read-only map owner graph for the Web Viewer. */
export function createMapOwners({buildMeta, isObjectVisible, resolveVisibilityGroup, closeActiveOverlay = null, onViewingChange = null, onHydroManifest}) {
  const capabilities = VIEWER_RESOURCE_CAPABILITIES;
  const workspaceSurfaces = createWorkspaceSurfaces();
  const projectSession = createProjectSession({resolveVisibilityGroup, onViewingChange});
  const renderQuality = createRenderQuality();
  const pointerTargets = createPointerTargets();
  const cameraNavigation = createCameraNavigation();
  const spatialIndex = createSpatialIndex();
  const mapProjection = createMapProjection();
  const objectPresentation = createObjectPresentation();
  const hydroSettings = createHydroSettings();
  const objectCatalog = createObjectCatalog({isObjectVisible});
  const territorialLabels = createTerritorialLabels({capabilities,
    placeCatalog:buildMeta?.mapProject?mapProjectResourcePath(buildMeta.mapProject,'places'):null,
    placeLifetimesCatalog:buildMeta?.mapProject?mapProjectResourcePath(buildMeta.mapProject,'placeLifetimes'):null});
  const physicalResources = createPhysicalResources({capabilities, buildMeta, onHydroManifest});
  const mapHost = createMapHost();
  const objectPicking = createObjectPicking({closeActiveOverlay});
  return Object.freeze({capabilities, workspaceSurfaces, projectSession, renderQuality, pointerTargets, cameraNavigation, spatialIndex, mapProjection, objectPresentation, hydroSettings, objectCatalog, territorialLabels, physicalResources, mapHost, objectPicking});
}
