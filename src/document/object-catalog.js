import { effectiveTerritorialFlagUrl } from '../ui/country-flags.js';
import { builtinSubunitSourceId } from './territorial-display-identity.js';

/** ObjectCatalog: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createObjectCatalog({ isObjectVisible } = {}) {
  let dependencies;
  let objectPresentationRevision = 1;

  function connect(ports) {
    if (dependencies) throw new Error('layer-list already connected');
    dependencies = ports;
  }

  function invalidateObjectPresentation() {
    objectPresentationRevision += 1;
  }

  function isLayerItemVisible(group, id) {
    if (group === 'hydro' && dependencies.hydroPresentation.HYDRO_LAYER_META[String(id)]) {
      return dependencies.projectState.state.physicalSettings.hydroLayers?.[String(id)] !== false;
    }
    return dependencies.projectState.state.itemVisibility?.[group]?.[String(id)] !== false;
  }

  function isCountryVisibleById(id) {
    return !!dependencies.projectState.state.layerVisibility.objects && isLayerItemVisible('objects', id);
  }


  function isObjectCatalogItemVisible(group, id) {
    if (typeof isObjectVisible!=='function')throw new TypeError('Search requires the common object visibility query.');
    return isObjectVisible(group, id);
  }

  function listObjectCatalogItems(group) {
    if (group === 'objects' || group === 'objectLabels') {
      return dependencies.territorialModel.entityRepository.list().map(feature => {
        const id = String(feature.id), root = dependencies.territorialModel.entityRepository.root(id);
        const identity=feature.properties.metadata||{}, normalizedId=identity.normalizedObjectId||id, countryObjectId=identity.countryObjectId||normalizedId;
        return {id, ...(identity.normalizedObjectId?{normalizedId,countryObjectId}:{}), name:dependencies.objectPresentation.territorialEntityName(feature),
          color:dependencies.colorModel.territorialEntityColor(feature),
          flagUrl:effectiveTerritorialFlagUrl(feature, {assetRevision:dependencies.layerPresentation.ASSET_REVISION}),
          searchText:[...(identity.normalizedObjectId?[normalizedId,countryObjectId,identity.legacyRuntimeId||id]:[]),dependencies.objectPresentation.territorialEntitySearchText(feature),
            root?.id !== feature.id && root?.properties.entityKind === 'general' ? dependencies.objectPresentation.territorialEntitySearchText(root) : ''].join(' '),
          meta:'', unmapped:feature.geometryRef===null,
          folderName:'객체', countryId:String(root?.id||''), parentId:String(feature.properties.parentId||''),
          selected:dependencies.projectState.state.selected?.domain==='territorial'&&dependencies.projectState.state.selected.id===id};
      });
    }
    if (group === 'distributions') {
      return dependencies.projectState.state.distributionLayers.map(layer => ({
        id: layer.id,
        name: layer.name,
        color: (0, dependencies.distributionPresentation.distributionColor)(layer),
        folderName: dependencies.layerPresentation.layerGroupNames[group],
        selected: dependencies.projectState.state.selected?.domain === 'distribution' && dependencies.projectState.state.selected.id === layer.id,
      }));
    }
    if (group === 'hydro') {
      const builtIns = Object.entries(dependencies.hydroPresentation.HYDRO_LAYER_META).map(([id, meta]) => ({
          id,
          name: meta.sourceLabel,
          searchText: `${meta.label} ${meta.sourceLabel}`,
          title: `${meta.sourceLabel} 상태 보기`,
          color: (0, dependencies.hydroPresentation.hydroDisplayColor)(),
          folderName: meta.label,
          layerGroup: 'hydro',
          isBuiltin: true,
          selected: false,
        }));
      const userItems = dependencies.projectState.state.hydroFeatures.filter(feature=>feature.properties?.category==='lake').map(feature => ({
        id: String(feature.id),
        name: (0, dependencies.hydroPresentation.hydroDisplayName)(feature.properties?.name, '이름 없는 호수'),
        color: feature.properties?.displayColor || dependencies.hydroPresentation.HYDRO_CATEGORY_STYLES.lake.color,
        meta: '호수 · 사용자',
        folderName: '호수',
        layerGroup: 'hydro',
        isBuiltin: false,
        selected: dependencies.projectState.state.selected?.domain === 'hydro' && dependencies.projectState.state.selected.id === String(feature.id),
      }));
      return [...builtIns, ...userItems];
    }
    return dependencies.projectState.state.labels.map(label => ({
      id: String(label.id),
      name: label.name || '이름 없는 도시',
      icon: 'place',
      meta: label.kind || '도시',
      selected: dependencies.projectState.state.selected?.domain === 'label' && dependencies.projectState.state.selected.id === String(label.id),
    }));
  }

  function listObjectSearchItems(group) {
    return listObjectCatalogItems(group).filter(item => isObjectCatalogItemVisible(group, item.id));
  }

  function presentationCatalog() {
    const hydroLayers = Object.fromEntries(Object.entries(dependencies.hydroPresentation.HYDRO_LAYER_META)
      .map(([id, meta]) => [id, meta.category]));
    const builtinSubunitSources = Object.fromEntries(
      dependencies.territorialModel.entityRepository.list().flatMap(feature => {
        const sourceId = builtinSubunitSourceId(feature);
        return sourceId?[[String(feature.id), sourceId]]:[];
      }));
    return { hydroLayers, builtinSubunitSources,
      countryLabelIds:[...dependencies.territorialObjectModel.territorialScope.labelReferences().keys()] };
  }

  async function pruneLayerItemVisibility({ catalogAlreadyAdmitted = false } = {}) {
    if (typeof dependencies.domains.projectDomain?.admitPresentationCatalog !== 'function')
      throw new TypeError('Layer visibility pruning requires the canonical C++ presentation catalog.');
    if (typeof dependencies.domains.selectionDomain?.prune !== 'function')
      throw new TypeError('Layer visibility pruning requires the canonical C++ selection owner.');
    if (!catalogAlreadyAdmitted) await dependencies.domains.projectDomain.admitPresentationCatalog(presentationCatalog());
    dependencies.projectSession.pruneViewingItems(presentationCatalog());
    await dependencies.domains.selectionDomain.prune(null, { reason:'prune-invalid-selection' });
  }

  return Object.freeze({
    connect,

    get isCountryVisibleById() { return isCountryVisibleById; },
    get isLayerItemVisible() { return isLayerItemVisible; },
    get isObjectCatalogItemVisible() { return isObjectCatalogItemVisible; },
    get listObjectSearchItems() {return listObjectSearchItems;},
    get listObjectCatalogItems() { return listObjectCatalogItems; },
    get objectPresentationRevision() {return objectPresentationRevision;},
    get invalidateObjectPresentation() { return invalidateObjectPresentation; },
    get pruneLayerItemVisibility() { return pruneLayerItemVisibility; },
    get presentationCatalog() { return presentationCatalog; },
  });
}
