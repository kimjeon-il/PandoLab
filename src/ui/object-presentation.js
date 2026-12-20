export function hydroDisplayName(value, fallback) {
    const name = String(value || '').trim();
    if (/^미명명 수계(?:\s+\d+)?$/.test(name)) return fallback;
    return name || fallback;
  }
import { resolveTerritorialColor, territorialIntrinsicColor, distributionColor } from './color-adapter.js';
import { createTerritorialScopeResolver } from '../document/territorial-scope.js';
/** ObjectPresentation: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createObjectPresentation() {
  let dependencies;
  let territorialScope;
  let LAYER_GROUP_KEYS;
  let LAYER_SEARCH_GROUP_KEYS;
  let layerGroupNames;
  let layerNameCollator;
  let expandedMapDisplayGroups;
  function connect(ports) {
    if (dependencies) throw new Error('object-presentation already connected');
    dependencies = ports;
  }

  function territorialEntityNames(feature) {
    const entity = dependencies.territorialModel.entityRepository.get(feature?.id) || feature;
    const properties = entity?.properties || {};
    const names = properties.metadata?.nameDetails?.ko;
    return { common: names?.common?.trim() || properties.name || '', formal: names?.formal?.trim() || '' };
  }

  function territorialEntityName(feature, { fallback = '이름 없는 객체' } = {}) {
    const { common, formal } = territorialEntityNames(feature);
    return (dependencies.preferences.userPreferences.appearance.showFormalCountryNames && formal) || common || fallback;
  }

  function territorialEntitySearchText(feature) {
    const { common, formal } = territorialEntityNames(feature);
    return [common, formal === common ? '' : formal].filter(Boolean).join(' ');
  }

  function territorialEntityColor(feature) {
    const entityRepository=dependencies.territorialModel.entityRepository;
    return resolveTerritorialColor(entityRepository.get(feature?.id)||feature,{
      entityRepository, month:dependencies.projectState.state.timelineCursor,
      fallback:dependencies.preferences.mapPalette().defaultLand,
    });
  }

  function territorialReferenceColor(id) {
    const entity=dependencies.territorialModel.entityRepository.get(id);
    return entity?territorialEntityColor(entity):territorialIntrinsicColor(
      dependencies.territorialModel.entityIdentity(id),dependencies.preferences.mapPalette().defaultLand);
  }

  function initializeTerritorialScope() {
    if (territorialScope)throw new Error('Territorial read model already initialized');
    (territorialScope = createTerritorialScopeResolver({
      entityRepository: dependencies.territorialModel.entityRepository,
      clipper: () => dependencies.platform.polygonClipping,
    }));

  }

  function initializeObjectPresentationModel() {
    (LAYER_GROUP_KEYS = Object.freeze([...new Set([
      ...dependencies.objectDefinitions.MAP_OBJECT_CATEGORIES.territorial.layerGroups,
      ...dependencies.objectDefinitions.MAP_OBJECT_CATEGORIES.distribution.layerGroups,
      'hydro',
      ...dependencies.objectDefinitions.MAP_OBJECT_CATEGORIES.features.viewGroups,
    ])]));

    (LAYER_SEARCH_GROUP_KEYS = LAYER_GROUP_KEYS.filter(group => group !== 'objectLabels'));

    (layerGroupNames = Object.freeze({
      ...Object.fromEntries(Object.values(dependencies.objectDefinitions.MAP_OBJECT_TYPES)
        .filter(type => type.layerGroup)
        .map(type => [type.layerGroup, type.label])),
      distributions: '분포',
      hydro: '호수',
      objectLabels: '객체 이름',
    }));

    (layerNameCollator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' }));

    (expandedMapDisplayGroups = new Set());
  }

  return Object.freeze({
    connect,
    hydroDisplayName,
    initializeTerritorialScope,
    initializeObjectPresentationModel,
    get LAYER_GROUP_KEYS() { return LAYER_GROUP_KEYS; },
    get LAYER_SEARCH_GROUP_KEYS() { return LAYER_SEARCH_GROUP_KEYS; },
    get distributionColor() { return distributionColor; },
    get expandedMapDisplayGroups() { return expandedMapDisplayGroups; },
    get layerGroupNames() { return layerGroupNames; },
    get layerNameCollator() { return layerNameCollator; },

    get territorialScope() { return territorialScope; },

    get territorialEntityColor() { return territorialEntityColor; },
    get territorialReferenceColor() { return territorialReferenceColor; },
    get territorialEntitySearchText() { return territorialEntitySearchText; },
    get territorialEntityName() { return territorialEntityName; },
  });
}
