import { presentViewerLoadStatus } from './viewer-load-status.js';
import { viewerPolicy } from './viewer-policy.js';
import { createRuntimeContext } from '../runtime/runtime-context.js';
import { createMapProjectRuntime, selectMapProject } from '../data/map-project-runtime.js';
import { createBrowserProjectStorage, createViewerViewStorage } from '../data/browser-project-storage.js';
import { getViewerNotifications } from '../ui/notification-presentation.js';
import { createApplicationLifecycle } from './application-lifecycle.js';
import { createPreferencePresentation } from '../ui/preference-presentation.js';
import { presentReviewedHydroCredit } from '../ui/hydro-credit.js';
import { createMapOwners } from './map-owner-composition.js';
import { createDiagnosticLog, isRecoverableLoadError } from '../runtime/reliability-core.js';
import { createNavigationBindings } from '../ui/navigation-bindings.js';
import { createSelectController } from '../ui/select-controller.js';
import { createSelectionUiController } from '../ui/selection-ui-controller.js';
import { createObjectDetailsPanel } from '../ui/object-details-panel.js';
import { affiliationTypeAt, occupationAt } from '../document/territorial-affiliation.js';
import { createTooltipController } from '../ui/tooltip-controller.js';
import { createAppObjectSearchController } from '../ui/object-search-controller.js';
import { createObjectSearchRuntime } from '../document/object-search-runtime.js';
import { createSemanticIcon } from '../ui/icon-utils.js';
import { createEmptyState } from '../ui/empty-state.js';
import { createSelectionDomain } from '../document/selection-domain.js';
import { coreSelectionRefToWeb, webSelectionRefToCore } from '../document/core-object-ref.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { createDocumentSession } from '../document/document-session.js';
import { createProjectDomain } from '../document/project-domain.js';
import { createInitialDocument } from '../document/initial-document.js';
import { createViewerMap } from './viewer-map.js';
import { createViewerInitialPresentation } from './viewer-initial-presentation.js';
import { createViewerPostPresentation } from './viewer-post-presentation.js';
import { createViewerTimelineComposition } from './viewer-timeline-composition.js';
import { createMapSettings } from '../ui/app-map-settings.js';
import { layerStyle } from '../ui/layer-presentation.js';
import { DISTRIBUTION_RENDER_MODES } from '../document/distribution-model.js';
import { createSurfaceController } from '../ui/surface-controller.js';
import { createPreferencesDialog } from '../ui/preferences-dialog.js';
import { installDialogAccessibilityController } from '../ui/dialog-accessibility-controller.js';

export async function composeViewer({ meta,startupAssets=null }) {
  const mark=phase=>globalThis.__PANDOLAB_STARTUP_TRACE__?.mark(phase);mark('PROJECT · 지도 자료 목록');
  meta=await selectMapProject(meta,window.location.href);
  globalThis.PANDOLAB_BUILD_META=meta;
  const {projectId,initialView}=meta.mapProject;
  const get = id => document.getElementById(id), status = get('viewerStatus');
  get('viewer').dataset.initialLoading = 'true';
  // Resolve the selected physical catalog once, using its published SHA.
  // Keep a visible startup status if the pinned source is missing or damaged.
  const assetBaseUrl = new URL('../', import.meta.url);
  const projectRuntime = createMapProjectRuntime({meta, assetBaseUrl});
  let physical;
  try {mark('PHYSICAL-META · 지형 자료 목록');physical = await projectRuntime.hydratePhysicalMetadata();}
  catch (error) {
    status.dataset.ready = 'false';
    presentViewerLoadStatus(status,'프로젝트 자료 카탈로그를 확인하지 못했습니다.', {error:true,cause:error});
    throw error;
  }
  const runtimeMeta = Object.freeze({...meta, mapProject:projectRuntime.project, ...physical});
  const runtimeContext = createRuntimeContext({meta:runtimeMeta, assetBaseUrl});
  let map, previousView, projectClock, syncStatus, preferencesDialog, presentedMonth = null;
  const inspectParams = new URLSearchParams(window.location.search);
  const debugEnabled = inspectParams.get('debug')==='1';
  let inspectorReady = Promise.resolve(), inspectorController = null, objectDetailsPanel = null;
  const initialPresentation = createViewerInitialPresentation({onPresented:() => {
    get('viewer').dataset.initialLoading = 'false';
    map.renderer.setInitialMapLoading(false);
  }});
  const preferencePresentation = createPreferencePresentation({document, window, onChange:change => {
    if (!map)return;
    map.refreshAppearance(change);
    if (change.countryNamesChanged)syncStatus({refreshHover:true});
  }});
  const diagnostics = createDiagnosticLog({limit:250});
  const tooltipController = createTooltipController({document, window, tooltip:get('uiTooltip'), clamp:(value, min, max) => Math.max(min, Math.min(max, value))});
  tooltipController.bind();
  const viewStorage = createViewerViewStorage({
    storage:createBrowserProjectStorage({indexedDB:window.indexedDB, databaseName:'pandolab-viewer', storeName:'views', viewKey:'active-view'}),
    projectId:runtimeContext.meta.mapProject.projectId, dataRevision:runtimeContext.meta.dataRevision,
  });
  const persistViewing = () => {
    if (!map||map.viewState.projectReplacing)return;
    viewStorage.writeView(map.capturePresentation())
      .catch (error => report(error,'보기 설정을 저장하지 못했습니다.','PL-WORKSPACE-WRITE-001'));
    syncStatus();
  };
  const owners = createMapOwners({buildMeta:runtimeContext.meta, onViewingChange:persistViewing,
    onHydroManifest:manifest => presentReviewedHydroCredit(get('viewerHydroCredit'),manifest,get('viewerHydroEsaCredit'),get('viewerHydroEsaLicense'),get('viewerHydroDenmarkCredit'),get('viewerHydroDenmarkLicense'),get('viewerHydroPrutCredit'),get('viewerHydroPrutPolicy'),get('viewerHydroGepatschCredit'),get('viewerHydroGepatschLicense')),
    resolveVisibilityGroup:ref => map.objectQuery.layerGroupForObjectRef(ref), isObjectVisible:(group, id) => map.objectQuery.objectRefVisible(map.objectQuery.layerItemObjectRef(group, id)), closeActiveOverlay:() => surfaces.closeMobileSheets()});
  const surfaces = owners.workspaceSurfaces;
  const selectController = createSelectController({document, window}); selectController.enhanceAll();
  const notifications = getViewerNotifications(document);
  const report = (error, message = '작업을 완료하지 못했습니다.', code = 'PL-MAP-OPERATION') => notifications.reportOperationError(error, message, code);
  let optionalCameraStorageFailed=false,lastCameraKey=null;
  const stopOptionalCameraStorage=(error,code)=>{if(!optionalCameraStorageFailed)console.warn('['+code+']',error);optionalCameraStorageFailed=true;};
  const readSavedCamera = () => {mark('SAVED-VIEW · 저장된 지도 위치');return optionalCameraStorageFailed?Promise.resolve(null):viewStorage.readCamera().then(camera=>
    camera&&preferencePresentation.current.appearance.northUp?{...camera,bearing:0,roll:0}:camera).catch(error=>{
    stopOptionalCameraStorage(error,'PL-WORKSPACE-READ-001');return null;
  });};
  const documentSession = createDocumentSession({initialProject:createInitialDocument({appVersion:meta.appVersion})});
  const disposables = [tooltipController, selectController, preferencePresentation, surfaces, documentSession.documentClient, initialPresentation];
  function composeMap() {
  mark('COMPOSE-MAP · 지도 화면 구성');
  let openingPreserved = null;
  const projectDomain = createProjectDomain({documentClient:documentSession.documentClient, documentModel:documentSession.documentModel,
    readBuiltinSelectionCatalogs:() => map?[{domain:'placeBuiltin', refs:map.placeSelectionReferences()}, {domain:'hydroBuiltin', refs:map.hydroSelectionReferences()}]:[], publishCommand:() => map.refreshSelection(),
    onProjectReset:async event => {postPresentation.invalidate(); searchController.cancelSearch(); previousView = map.capturePresentation(); inspectorController?.resetHistoryProject(); await selectionDomain.resetProject(event.generation); selectionUiController.resetProject(); map.renderingDomain.resetProjectGeneration(event.generation, {presentation:event.presentation, isCurrent:event.isCurrent, onPresented:event.onPresented});},
    replaceSnapshot:async(_project, {reason}) => {await map.setSession(activeSession, {source:reason==='builtin'?'builtin':'project', prepareView:async() => {
      const project = activeSession.documentModel.snapshot(), bounds = project.projectSetup.initialMapBounds; let restoredCamera = false;
      const startupWorld = reason==='builtin'&&!initialPresentation.hasPresented();
      if (openingPreserved)map.projectSession.restoreViewingPresentation({documentId:project.documentId, viewingPresentation:openingPreserved});
      else {
        let workspace = null;
        try {workspace = await viewStorage.readView();}catch (error) {report(error,'보기 설정을 복원하지 못했습니다.','PL-WORKSPACE-READ-001');}
        map.projectSession.restoreViewingPresentation(workspace?{...workspace, documentId:project.documentId}:null);
        if (!startupWorld) {
          const camera = await readSavedCamera();
          if (camera) {map.renderer.syncCameraFromState(camera); restoredCamera = true;}
        }
      }
      await map.ready;
      if (!startupWorld&&!openingPreserved&&!restoredCamera) {
        if (bounds)map.renderer.fitMapBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], map.mapProjection.currentMapSafeInsets());
        else map.navigation.resetView();
      }
    }}); await map.renderer.waitForTemporalPresentation(); return true;},
    restoreReplacement:async(_project,_generation,previousActive)=>{
      // The first open rolls back to an empty admission document. It has
      // no dated territory/physical scene and must not enter map preparation.
      if (!previousActive) {
        map.projectSession.setViewingPresentation(previousView||{},{reset:true});
        return;
      }
      await map.setSession(activeSession,{source:previousActive.source==='builtin'?'builtin':'project',view:previousView});
      await map.renderer.waitForTemporalPresentation();
    }});
  disposables.push(projectDomain);
  let selectionUiController;
  function presentMapHover({hover}) {
    tooltipController.setMapHover(hover?map.objectQuery.objectDisplayInfo(hover):null);
  }
  const selectionDomain = createSelectionDomain({documentClient:documentSession.documentClient, projectDomain,
    refAdapter:{fromCore:coreSelectionRefToWeb, toCore:ref => webSelectionRefToCore(ref, {isStoredHydro:id => documentSession.documentModel.get({domain:'hydro', id})!==null})},
    onSelectionChanged:snapshot => {
      selectionUiController.sync(snapshot);
      objectDetailsPanel?.syncSelection(snapshot);
      inspectorController?.syncMapSelection(snapshot);
    },
    onHoverChanged:presentMapHover,
    requestRender:reason => map.refreshSelection(reason)});
  disposables.push(selectionDomain);
  const selectionStatus = get('viewerSelectionStatus');
  selectionUiController = createSelectionUiController({window, document, selectionDomain, elements:{selectionStatus},
    resolveRef:value => value, refExists:ref => map.objectQuery.objectRefExists(ref), displayInfo:ref => map.objectQuery.objectDisplayInfo(ref),
    presenters:{default:(ref, {refreshOnly} = {}) => {
      selectionStatus.textContent = map.objectQuery.objectDisplayInfo(ref).name;
      if (refreshOnly===false)objectDetailsPanel?.reveal(ref);
    }},
    uiActions:{closeChooser:() => map.closeObjectChooser(), clearPresenter:() => {selectionStatus.textContent = '';}, syncLayerRows:() => searchController.syncSelection(),
      ...(debugEnabled?{onMapSelectionIntent:snapshot=>{
        const ref=snapshot.selection.items[0];
        if(ref?.domain==='territorial'&&ref.type==='entity'&&projectDomain.activeProject()?.source==='builtin')
          void inspectorReady.then(()=>!inspectorDisposed&&inspectorController?.openHistory(snapshot,()=>{
            const current=selectionDomain.snapshot();
            return current.projectGeneration===snapshot.projectGeneration&&current.selection.primaryKey===ref.key;
          })).catch(report);
      }}:{})}});
  disposables.push(selectionUiController);
  const activeSession = Object.freeze({...documentSession, projectDomain, selectionDomain, selectionUiController});
  surfaces.connect({platform:{$:id => get(id==='app'?'viewer':id)}, projectState:{get state() {return map.viewState;}},
    surfaceFactories:{createSurfaceController}, domains:{get objectSearchController() {return searchController;}, get objectDetailsPanel() {return objectDetailsPanel;}},
    mapHostView:{queueMapResize:() => {owners.mapHost.queueMapResize('panel-layout');}},
    uiControlServices:{selectController}});
  surfaces.initializeWorkspaceSurfaces();
  objectDetailsPanel = createObjectDetailsPanel({
    document, surfaces,
    displayInfo:ref => map.objectQuery.objectDisplayInfo(ref),
    loadCapitals:id => map.capitals(id),
    relations:ref => {
      const repository = map.entityRepository;
      const month = activeSession.documentClient.state().timelineCursor;
      const row = repository.get(ref.id), parent = repository.parent(ref.id);
      const objectInfo = id => map.objectQuery.objectDisplayInfo({domain:'territorial', type:'entity', id});
      const metadata = row?.properties?.metadata;
      const affiliationType = affiliationTypeAt(metadata, month);
      const administration=occupationAt(metadata,month);
      const lessee = affiliationType==='조차지'&&metadata?.builtinSubunit?.lesseeCountryId;
      return {
        administration:administration&&{...administration,
          occupierActive:!!administration.occupierId&&!!repository.get(administration.occupierId),
          ownerActive:!!administration.territorialOwnerId&&!!repository.get(administration.territorialOwnerId)},
        capitalMonth:projectDomain.activeProject()?.source==='builtin'?month:null,
        parentName:parent?objectInfo(parent.id).name:'',
        affiliationType,
        affiliationSubjectName:lessee?objectInfo(lessee).name:'',
        children:repository.children(ref.id).map(child => {
          const {name, flagUrl} = objectInfo(child.id);
          return {id:child.id, name, flagUrl, affiliationType:affiliationTypeAt(child.properties?.metadata, month)};
        }),
      };
    },
    selectObject:async id => {
      const ref = {domain:'territorial', type:'entity', id};
      if (await selectionUiController.applyIntent(ref))await map.objectQuery.focusObjectRef(ref, {announce:false});
    },
    hoverObject:(id, entered, isCurrent) => {
      const ref = normalizeObjectRef({domain:'territorial', type:'entity', id});
      return selectionDomain.setHover(entered?ref:null, {source:'details', expectedKey:entered?'':ref.key, isCurrent});
    },
    onError:(error, operation) => operation==='capitals'
      ?report(error,'수도 이력을 불러오지 못했습니다.','PL-PLACE-CAPITALS')
      :operation==='hover'
      ?report(error,'소속 객체를 강조하지 못했습니다.','PL-OBJECT-DETAIL-HOVER')
      :report(error,'소속 객체를 선택하지 못했습니다.','PL-OBJECT-DETAIL-SELECTION'),
  });
  disposables.push(objectDetailsPanel);
  const resetView = get('resetViewBtn');
  const syncResetView = () => resetView.classList.toggle('is-world-view', map.renderer.isAtWorldView());
  map = createViewerMap({owners, runtimeContext,startupAssets, projectDomain, documentSession:activeSession, diagnostics, getInteractionStyle:() => preferencePresentation.interactionStyle, onStatus:notifications.setActionStatus, getPreferences:() => preferencePresentation.current, refreshSearch:() => searchController.render(), onError:report,
    initialCamera:readSavedCamera().then(saved=>saved??(initialView?{center:initialView.center,zoom:initialView.zoom}:null)), onWorldFitChange:syncResetView,
    onSettledCamera:camera => {
      if(optionalCameraStorageFailed)return;
      const key=JSON.stringify([camera.projection,camera.center,camera.bearing,camera.pitch,camera.roll]);if(key===lastCameraKey)return;lastCameraKey=key;
      viewStorage.writeCamera(camera).catch(error=>stopOptionalCameraStorage(error,'PL-WORKSPACE-WRITE-001'));
    },
    onMapPreparationStatus:initialPresentation.observe});
  map.renderer.setInitialMapLoading(true);
  // Opt-in diagnostic only: compare producer and consumer viewport identities,
  // saved camera and scheduling while the first paint remains uncommitted.
  if(inspectParams.get('diagnose')==='1')globalThis.__PANDOLAB_STARTUP_TRACE__?.inspect(()=>{
    const r=map.renderer.getRuntimeState(),s=map.renderingDomain.getStats(),h=get('map'),v=map.viewState.size,c=map.renderer.cameraSnapshot();
    return {day:map.viewState.timelineCursor,zoom:c?.zoom,client:[h.clientWidth,h.clientHeight],frameSize:[v.width,v.height],dpr:map.renderer.getRenderPixelRatio(),generation:map.renderer.getProjectGeneration(),loaded:map.renderer.loaded,ready:r.mapReady,lost:r.webglContextLost,blocked:r.projectRenderBlocked,temporal:r.temporalPresentationPending,source:r.temporalSourceAdmitted,frames:s.lastFrameId,committed:s.visualFrameCommittedCount,invalidations:s.invalidations,last:s.lastReason};
  });
  map.ready.then(syncResetView)
    .catch (error => report(error,'지도 보기 설정을 연결하지 못했습니다.','PL-WORKSPACE-WRITE-001'));
  disposables.push(map);
  // Only a debug session binds inspector entry points. Load the review tools on first use.
  let inspectorDisposed = false;
  disposables.push({dispose(){inspectorDisposed=true;inspectorController?.dispose();}});
  inspectorReady = debugEnabled ? import('../ui/inspector/viewer-inspector-controller.js').then(inspector => {
    if (inspectorDisposed) return;
    inspectorController = inspector.createViewerInspectorController({
      document, window, readOnly:viewerPolicy.readOnly,
      inspectRequested:inspectParams.get('inspect')==='1',
      closeMobileSheets:() => { if (surfaces.isMobile()) surfaces.closeMobileSheets(); },
      createPanel:async() => {
        const [{createViewerReviewPanel}, {createViewerHistoryShapes}] = await Promise.all([
          import('../ui/inspector/viewer-review-panel.js'),
          import('../ui/inspector/viewer-history-shapes.js'),
        ]);
        return createViewerReviewPanel({document, window, map, documentSession:activeSession,
          isBuiltinMap:() => projectDomain.activeProject()?.source==='builtin', meta:runtimeContext.meta,
          createHistory:createViewerHistoryShapes,
          goToHistoryMonth:async(ref,month,isCurrent)=>{
            if (projectDomain.isOpening())throw Error('지도를 여는 중입니다.');
            const accepted=await projectClock.selectMonth(month);
            if (accepted&&isCurrent())await map.objectQuery.focusObjectRef(ref,{announce:false});
          },
          readMonth:() => activeSession.documentClient.state().timelineCursor,
          notify:notifications.setActionStatus,
          readDiagnostics:() => diagnostics.snapshot(),
          readPerformance:() => typeof window.__PANDOLAB_PERFORMANCE_REPORT__==='function'
            ?window.__PANDOLAB_PERFORMANCE_REPORT__():null,
          onError:error => diagnostics.push({category:'e4-review-data',
            errorCode:error?.code||'PL-E4-REVIEW', technicalMessage:error?.message||String(error)})});
      },
      onError:report,
    });
  }).catch(report) : Promise.resolve();
  // The catalog is indexed lazily on a dedicated Worker when search is first used.
  const objectSearchRuntime = createObjectSearchRuntime({
    assetUrl:path => runtimeContext.assetUrl(path),
    meta:runtimeContext.meta,
  });
  disposables.push(objectSearchRuntime);
  // One complete historical project needs no neighbouring-month prefetch.
  const searchController = createAppObjectSearchController({window, document, getElement:get, state:map.viewState,
    objectSearchGroupKeys:map.objectPresentation.LAYER_SEARCH_GROUP_KEYS, listObjectSearchItems:map.objectCatalog.listObjectSearchItems,
    layerItemObjectRef:map.objectQuery.layerItemObjectRef, selectionDomain,
    getProjectScope:() => projectDomain.activeProjectScope(),
    libraryAvailable:() => projectDomain.activeProject()?.source==='builtin',
    isSearchOpen:() => surfaces.surfaceController.isOpen('search')&&map.searchActive(), isSearchSurfaceOpen:() => surfaces.surfaceController.isOpen('search'),
    createIcon:(name, className) => createSemanticIcon(document, name, className), createEmptyState:createEmptyState.bind(null, document),
    onSearchError:report, searchRuntime:objectSearchRuntime,
    cancelBuiltinSearch:() => map.cancelSearch(), builtinSearch:value => map.searchPlaces(value),
    selectObjectSearchItem:map.navigation.selectObjectSearchItem, focusObjectRef:map.objectQuery.focusObjectRef,
    closeSearchAfterSingleSelection:() => surfaces.closeSurface('search')});
  disposables.push(searchController);
  searchController.bind(); surfaces.applyLayoutMode({initial:true});
  map.refreshAppearance({rerender:false});
  syncStatus = ({refreshHover = false} = {}) => {
    if (map&&!projectDomain.isOpening()) {
      selectionUiController.syncNow(null, {force:true});
      const snapshot = selectionDomain.snapshot();
      objectDetailsPanel.syncSelection(snapshot);
      if (refreshHover)presentMapHover(snapshot);
    }
  };
  // Scene updates own catalog revisions. Search rendering only filters
  // the current prepared catalog; it does not manufacture data changes.
  const search = () => searchController.render();
  // Accepted map frames are published independently of optional search/overlay
  // hydration. Each post task is generation-scoped and may never roll a map back.
  const postPresentation = createViewerPostPresentation({
    hydrate:async isCurrent => {await searchController.completeHydration({isCurrent});},
    refresh:search,
    // replaceSnapshot.prepareView already launched physical background loading.
    afterMap:[() => surfaces.syncOverlayState(), () => syncStatus(), () => {
      if (projectDomain.activeProject()?.source==='builtin')
        return map.loadHydroData();
    }],
    onError:(error, stage) => {
      diagnostics.push({category:'viewer-post-presentation', errorCode:'PL-VIEWER-POST-001',
        stage, technicalMessage:error?.message||String(error), stack:error?.stack||''});
      report(error, stage==='hydrate'?'검색 준비를 완료하지 못했습니다.':'지도 보조 정보를 갱신하지 못했습니다.','PL-VIEWER-POST-001');
    },
  });
  disposables.push(postPresentation);
  const open = async (reader, options) => {
    postPresentation.invalidate();
    const searchTicket = searchController.beginProjectTransition?.();
    const preserved = options?.preserveView?map.capturePresentation():null;
    openingPreserved = preserved;
    const request = projectDomain.getOpenRevision()+1;
    const previouslyReady = status.dataset.ready==='true';
    // The prior dated map remains visible, but the requested new frame is
    // not ready until its generation has actually been presented. Keep the
    // existing presentation-commit and benchmark ordering intact.
    const retainingDatedFrame = options?.presentation==='temporal' && !!activeSession.documentClient.state().timelineCursor;
    const firstMap = initialPresentation.track(() => request===projectDomain.getOpenRevision()&&(options?.isCurrent?.()??true));
    status.dataset.loadingKind = initialPresentation.hasPresented()?(options?.presentation==='temporal'?'temporal':'project'):'initial';
    presentViewerLoadStatus(status, options?.presentation==='temporal'?'다음 시점 준비 중…':'지도 불러오는 중…',
      {loading:!initialPresentation.hasPresented()});
    status.dataset.ready = 'false';
    try {
    if (!await projectDomain.open(reader, options)) {
      firstMap.cancel();
      if (request===projectDomain.getOpenRevision()&&options?.isCurrent?.()!==false)
        status.dataset.ready = String(previouslyReady);
      return false;
    }
    if (request!==projectDomain.getOpenRevision()) {firstMap.cancel(); return false;}
    const presentedGeneration = projectDomain.getGeneration();
    firstMap.accept(presentedGeneration);
    // setSession already built the scene with the pruned viewing state.
    // Admit remaining Core/selection catalogs after the replacement transaction.
    await map.objectCatalog.pruneLayerItemVisibility();
    if (request!==projectDomain.getOpenRevision()||(options?.isCurrent?.()===false)
      ||projectDomain.getGeneration()!==presentedGeneration)return false;
    // Completion belongs to the actual current-generation bitmap/frame, not
    // the decoded document, a queued repaint or optional DEM completion.
    mark('DISPLAY · 지도 첫 화면 대기');await map.renderer.waitForMapPresentation(presentedGeneration);
    if (request!==projectDomain.getOpenRevision()||(options?.isCurrent?.()===false)
      ||projectDomain.getGeneration()!==presentedGeneration)return false;
    presentedMonth = {scope:projectDomain.activeProjectScope(),
      month:activeSession.documentClient.state().timelineCursor};
    window.dispatchEvent(new CustomEvent('pandolab:project-changed'));
    status.dataset.ready = 'true';
    presentViewerLoadStatus(status,'지도 준비 완료.');
    postPresentation.schedule(() => request===projectDomain.getOpenRevision()
      &&projectDomain.getGeneration()===presentedGeneration&&(options?.isCurrent?.()??true));
    return true;
    } catch (error) {firstMap.cancel(); if (request===projectDomain.getOpenRevision()) {
      // A rejected source read or successfully rolled-back candidate still
      // leaves the previous dated map active. A failed restoration does not.
      status.dataset.ready = String(!error.restoreError
        &&(previouslyReady||retainingDatedFrame||initialPresentation.hasPresented()));
      if (error.code==='PL-GPU-UNAVAILABLE') {
        get('viewer').dataset.initialLoading = 'false';
        presentViewerLoadStatus(status,'WebGL2를 지원하는 브라우저와 GPU가 필요합니다.', {error:true,cause:error});
      }else presentViewerLoadStatus(status,'지도를 불러오지 못했습니다.');
      throw error;
    }return false;}
    finally {
      // Search never owns map readiness: a failed optional refresh cannot
      // roll back an accepted frame. Tickets prevent an older read from
      // releasing another request's disabled result rows.
      if (searchTicket!=null)try {searchController.endProjectTransition?.(searchTicket);}
      catch (error) {
        diagnostics.push({category:'viewer-membership-search', errorCode:'PL-VIEWER-MEMBERSHIP-001',
          technicalMessage:error?.message||String(error)});
      }
    }
  };
  const timeline = createViewerTimelineComposition({
    initialMonth:initialView?.month,
    document, window, map, projectDomain, activeSession, owners, status, preferencePresentation,
    postPresentation, report, notify:notifications.setActionStatus,
    getPresentedMonth:() => presentedMonth,
    setPresentedMonth:value => {presentedMonth = value;},
    openBuiltinProject:(month, isCurrent) => open(() => map.prepareBuiltinProject(month, {isCurrent}), {
      source:'builtin', isCurrent, presentation:'default',
    }),
  });
  projectClock = timeline.clock;
  disposables.push({dispose:timeline.disposeControls});
  disposables.push(projectClock);
  const display = createMapSettings({capabilities:owners.capabilities, viewPresentation:map});
  display.connect({
    layerResources:{loadHydroData:owners.physicalResources.loadHydroData, preparePlaces:owners.territorialLabels.preparePlaces},
    platform:{$:id => get(id==='app'?'viewer':id), clamp:(value, min, max) => Math.max(min, Math.min(max, value))},
    navigation:map.navigation, domains:{renderingDomain:map.renderingDomain, objectSearchController:searchController}, rendering:{mapRenderer:map.renderer}, objectDisplay:map.objectCatalog, feedback:{reportOperationError:report},
    projectState:{get state() {return map.displayState();}},
    mapDisplayModel:{expandedMapDisplayGroups:map.objectPresentation.expandedMapDisplayGroups}, territorialModel:{entityRepository:map.entityRepository},
    layerStyleServices:{layerStyle}, applicationConstants:{DISTRIBUTION_RENDER_MODES},
    preferences:{get userPreferences() {return preferencePresentation.current;}, apply:preferencePresentation.apply},
    hydroModel:owners.hydroSettings,
    workspaceUi:surfaces,
  });
  disposables.push(display);
  const navigationBindings = createNavigationBindings();
  navigationBindings.connect({platform:{$:get}, workspaceUi:surfaces, surfaces,
    navigation:map.navigation, projectState:{state:map.viewState},
    projectPicker:{projectId,name:projectRuntime.project.name,choices:meta.projectChoices,
      select:id=>{
        const url=new URL(window.location.href);
        if(id===meta.projectChoices[0].projectId)url.searchParams.delete('project');
        else url.searchParams.set('project',id);
        window.location.assign(url.href);
      },
      followCurrentMonth:() => projectClock.followNow().catch (report)}});
  navigationBindings.bindNavigationUI();
  disposables.push(navigationBindings);
  preferencesDialog = createPreferencesDialog({document, window,
    returnFocus:() => get('preferencesBtn'),
    getPreferences:() => preferencePresentation.current, getMapState:() => map.displayState(), mapSettings:display,
    applyPreferences:(value, options) => preferencePresentation.apply(value, options),
    onError:report});
  disposables.push(preferencesDialog);
  installDialogAccessibilityController(document);
  const onProjectPreferences = () => preferencesDialog.sync();
  window.addEventListener('pandolab:project-changed', onProjectPreferences);
  disposables.push({ dispose: () => window.removeEventListener('pandolab:project-changed', onProjectPreferences) });
  if (debugEnabled)globalThis.__PANDOLAB_VIEWER__ = Object.freeze({initialMapPresented:initialPresentation.hasPresented, documentState:() => activeSession?.documentClient.state(),
    documentSnapshot:() => activeSession?.documentModel.snapshot(), resolvedWorld:() => activeSession?.documentModel.world(), selectionSnapshot:() => activeSession?.selectionDomain.snapshot().selection,
    diagnostics:diagnostics.snapshot, rendererStats:() => map.renderer.getStats(),
    visibleTerritorialCount:() => map.objectQuery.visibleTerritorialCount(),
    mapProjection:() => map.viewState.projection, readOnly:viewerPolicy.readOnly,
    builtinMonth:() => ({
      month:activeSession.documentClient.state().timelineCursor,
      automatic:projectClock.isAutomatic()&&projectDomain.activeProject()?.source==='builtin'})});
  }
  const lifecycle = createApplicationLifecycle({window, document,
    // Only initial engine admission is safe to repeat. DOM/map composition is not.
    compose:[() => {mark('DOCUMENT · 지도 문서 엔진');return documentSession.documentClient.load(JSON.stringify(documentSession.documentModel.snapshot()));}, composeMap],
    startup:async() => {
      // Source admission can start immediately. The accepted scene still
      // waits for map.ready in the map owner before it can be submitted.
      const rendererReady = map.ready.catch (error => {
        projectClock.cancelPending();
        throw error;
      });
      const [, accepted] = await Promise.all([rendererReady, projectClock.initialize()]);
      return accepted;
    },
    onReady:({isActive}) => {
      preferencesDialog.sync();
      // The optional inspector must not hold the accepted Viewer ready event.
      void inspectorReady.then(() => isActive()&&inspectorController?.openAfterStartup()).catch (report);
    },
    shouldRetryCompose:(error, index) => index===0&&isRecoverableLoadError(error),
    // A composed WebGL viewer remains navigable even when mandatory data
    // admission fails. Only explicit retry is allowed for non-network errors.
    shouldRetryStartup:error=>isRecoverableLoadError(error)||
      (map?.renderer.loaded&&!error?.restoreError&&!error?.cleanupError?'manual':false),
    getDisposables:() => [...disposables].reverse(),
    onRecoverableError:(error,{retry,automatic})=>{
      console.warn('[PL-MAP-START-RETRY]',error);
      status.dataset.ready='false';
      if(!automatic&&map?.renderer.loaded)map.renderer.failMapPreparation(error);
      const message=automatic?'연결이 복구되면 지도를 다시 불러옵니다. ':
        '지도 상세 자료 불러오기 실패.'+(debugEnabled?' ('+(error?.code??'PL-MAP-START')+')':'');
      presentViewerLoadStatus(status,message,{error:true,cause:error,retry:()=>{
        if(map?.renderer.loaded)map.renderer.retryMapPreparation();
        retry().catch(report);
      }});
    },
    onError:error => {
      get('viewer').dataset.initialLoading = 'false';
      const unsupported = map?.renderer.getRuntimeState().renderer==='failed';
      presentViewerLoadStatus(status, unsupported?'WebGL2를 지원하는 브라우저와 GPU가 필요합니다.':'지도를 불러오지 못했습니다. 새로고침해 다시 시도하세요.', {error:true,cause:error});
      console.error('[PL-MAP-START]',error);
    }, reportDisposeError:error => console.error('[PL-DISPOSE]', error)});
  await lifecycle.start();
}
