import { projectResourceIndex } from '../document/project-resource-index.js';
/** HydroSettings: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createHydroSettings() {
  let dependencies;
  function projectHydroResources() {
    return projectResourceIndex('hydro',dependencies.projectState.state.hydroFeatures||[]);
  }

  function connect(ports) {
    if (dependencies) throw new Error('hydro-settings already connected');
    dependencies = ports;
  }

  function currentMapDevicePixelRatio() {
    const devicePixelRatio = dependencies.mapLayout.mapLayoutMetricsSnapshot?.dpr ?? Math.max(1, Number(window.devicePixelRatio || 1));
    return Math.min((0, dependencies.surfaces.isMobile)() ? 2 : 3, devicePixelRatio);
  }


  function syncRangeProgress(input) {
    if (!input) return;
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const value = Number(input.value || min);
    const progress = max > min ? (0, dependencies.platform.clamp)(((value - min) / (max - min)) * 100, 0, 100) : 0;
    input.style.setProperty('--ui-range-progress', `${progress}%`);
  }

  function hydroDisplayColor() {
    const palette = dependencies.preferences.mapPalette();
    return palette.ocean;
  }

  function projectHydroById(id) {
    return projectHydroResources().findById(id);
  }

  function isStoredHydroFeature(feature) {
    return !!feature && (feature.properties?.pandolab_domain === 'hydro'
      || projectHydroResources().findById(feature.id) === feature);
  }

  function hydroLayerVisible(layerId) {
    const category = dependencies.hydroPresentation.HYDRO_LAYER_META[layerId]?.category;
    return category === 'lake' && dependencies.projectState.state.layerVisibility.lakes !== false
      && dependencies.projectState.state.physicalSettings.hydroLayers?.[layerId] !== false;
  }

  function isHydroFeatureVisible(feature) {
    const id = String(feature?.properties?.pandolab_id || feature?.id || '');
    if (!dependencies.physicalResources.isHydroObjectActive(feature))return false;
    if (isStoredHydroFeature(feature)) {
      const category = feature.properties?.category;
      return category === 'lake' && dependencies.projectState.state.layerVisibility.lakes !== false && (0, dependencies.layerPresentation.isLayerItemVisible)('hydro', id);
    }
    const state = dependencies.projectState.state;
    if (projectHydroResources().isSourceReplaced(id) || state.itemVisibility.hydro?.[id] === false) return false;
    // Dated water has its own physical scene, independent of the optional lake catalog.
    if (feature?.properties?.physical_water === true)
      return feature.properties.category === 'lake' && state.layerVisibility.lakes !== false;
    return hydroLayerVisible(feature?.properties?.layer_id);
  }

  function hydroFeatureById(id) {
    const resources = projectHydroResources(), stored = resources.findById(id);
    if (stored)return stored;
    // Retain the source via builtInHydroFeatureById; only the effective
    // presentation/selection is replaced, including raw fragment-key aliases.
    const builtin = dependencies.physicalResources.builtInHydroFeatureById(id);
    const logicalId = String(builtin?.properties?.pandolab_id||builtin?.id||id);
    return resources.isSourceReplaced(logicalId)?null:builtin;
  }



  return Object.freeze({
    connect,

    get currentMapDevicePixelRatio() { return currentMapDevicePixelRatio; },
    get hydroDisplayColor() { return hydroDisplayColor; },
    get projectHydroById() { return projectHydroById; },
    get hydroFeatureById() { return hydroFeatureById; },
    get hydroLayerVisible() { return hydroLayerVisible; },
    get isHydroFeatureVisible() { return isHydroFeatureVisible; },
    get syncRangeProgress() { return syncRangeProgress; },
  });
}
