/** MapProjection: extracted application responsibility.
 * Dependencies are explicitly wired once by the composition modules.
 * Mutable bindings stay local; exported accessors retain live identity.
 */
export function createMapProjection() {
  let dependencies;
  let mapLayoutMetricsSnapshot;
  let mapLayoutMetricsRefreshCount;
  let renderer = null;
  function connect(ports) {
    if (dependencies) throw new Error('map-projection already connected');
    dependencies = ports;
  }

  // A read adapter around the session's active globe camera.
  const mapProject = coordinate => projectVisibleCoordinate(coordinate);
  mapProject.invert = point => screenToGeo(point);
  mapProject.translate = () => [
    dependencies.projectState.state.size.width / 2,
    dependencies.projectState.state.size.height / 2,
  ];
  function activeProjection() { return mapProject; }

  function readMapSafeInsets() {
    const workspace = document.querySelector('.workspace');
    if (!workspace) return dependencies.mapLayout.DEFAULT_SAFE_INSETS;
    const styles = getComputedStyle(workspace);
    const read = name => Math.max(0, Number.parseFloat(styles.getPropertyValue(name)) || 0);
    return {
      left: read('--projection-safe-left'),
      right: read('--projection-safe-right'),
      top: read('--projection-safe-top'),
      bottom: Math.max(26, read('--projection-safe-bottom')),
    };
  }

  function refreshMapLayoutMetrics(reason = 'layout') {
    const mapElement = (0, dependencies.platform.$)('map');
    const bounds = mapElement?.getBoundingClientRect?.();
    // The globe renderer and its frame admission both use the integer CSS
    // client viewport. A fractional bounding rectangle (mobile browser bars,
    // display scaling) is not the same viewport identity, and can leave the
    // first accepted frame deferred forever. Use one measurement contract.
    const width = Math.max(1, mapElement?.clientWidth || bounds?.width || dependencies.projectState.state.size.width || 900);
    const height = Math.max(1, mapElement?.clientHeight || bounds?.height || dependencies.projectState.state.size.height || 650);
    const safe = readMapSafeInsets();
    mapLayoutMetricsRefreshCount += 1;
    mapLayoutMetricsSnapshot = (0, dependencies.mapLayout.createMapLayoutMetricsSnapshot)({
      width,
      height,
      dpr: Math.max(1, Number(window.devicePixelRatio || 1)),
      safeInsets: safe,
      mobile: (0, dependencies.surfaces.isMobile)(),
      revision: mapLayoutMetricsRefreshCount,
      reason,
      projectBounds: dependencies.projectState.state.projectSetup?.initialMapBounds || null,
    });
    return mapLayoutMetricsSnapshot;
  }

  function projectionLayoutMetrics() {
    const bounds = dependencies.projectState.state.projectSetup?.initialMapBounds || null;
    const boundsKey = JSON.stringify(bounds);
    if (mapLayoutMetricsSnapshot && mapLayoutMetricsSnapshot.projectBoundsKey !== boundsKey) {
      // A project reference change updates the fit without discarding measured
      // viewport insets. Date queries do not change the fixed reference bounds.
      const previous = mapLayoutMetricsSnapshot;
      mapLayoutMetricsSnapshot = dependencies.mapLayout.createMapLayoutMetricsSnapshot({
        ...previous, safeInsets: previous.safe, projectBounds: bounds,
        revision: ++mapLayoutMetricsRefreshCount, reason: 'project-reference',
      });
    }
    if (!mapLayoutMetricsSnapshot) {
      mapLayoutMetricsSnapshot = (0, dependencies.mapLayout.createMapLayoutMetricsSnapshot)({
        width: dependencies.projectState.state.size.width,
        height: dependencies.projectState.state.size.height,
        dpr: Math.max(1, Number(window.devicePixelRatio || 1)),
        safeInsets: dependencies.mapLayout.DEFAULT_SAFE_INSETS,
        mobile: (0, dependencies.surfaces.isMobile)(),
        projectBounds: bounds,
      });
    }
    return mapLayoutMetricsSnapshot;
  }

  function currentMapSafeInsets() {
    return projectionLayoutMetrics().safe;
  }

  function projectVisibleCoordinate(coord, frameContext = null) {
    if (!coord) return null;
    if (typeof frameContext?.projectVisibleCoordinate === 'function') return frameContext.projectVisibleCoordinate(coord);
    return renderer?.loaded ? renderer.projection.projectVisibleCoordinate(coord) : null;
  }

  function isCoordVisible(coord) {
    return !!projectVisibleCoordinate(coord);
  }

  function screenToGeo(screenPoint) {
    return renderer?.loaded ? renderer.projection.screenToGeo(screenPoint) : null;
  }

  function initializeMapLayoutMetricsSnapshot() {
    (mapLayoutMetricsSnapshot = null);

    (mapLayoutMetricsRefreshCount = 0);
  }

  return Object.freeze({
    connect,
    installRenderer(value) {renderer = value;},
    initializeMapLayoutMetricsSnapshot,
    activeProjection,
    currentMapSafeInsets,
    isCoordVisible,
    get mapLayoutMetricsRefreshCount() { return mapLayoutMetricsRefreshCount; },
    get mapLayoutMetricsSnapshot() { return mapLayoutMetricsSnapshot; },
    projectVisibleCoordinate,
    projectionLayoutMetrics,
    refreshMapLayoutMetrics,
    screenToGeo,
  });
}
