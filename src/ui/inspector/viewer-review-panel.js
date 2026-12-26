import {
  reviewChangeTypeLabels, reviewValueText, reviewChangeKey, reviewObjectMapRef,
  reviewEvidenceUrl, reviewEvidenceForObject, correctionRequest,
} from "../../document/review-inspection.js";
import { readReviewEvidenceFiles } from '../../data/review-evidence-files.js';
import { collectViewerInspection } from './viewer-inspector-state.js';
import { viewerPolicy } from '../../app/viewer-policy.js';
import { renderCacheBudget } from '../../rendering/render-cache-budget.js';
import { setLruEntry, touchLruEntry, trimLruEntries } from '../../runtime/lru-cache.js';
import { createStoredAssetLoader } from '../../data/stored-asset-loader.js';
import { territorialSourceLayout, validateTerritorialSourceGeometry } from '../../data/territorial-source-format.js';

const SHA = /^[0-9a-f]{64}$/;
const safeName = id => id.replace(/[^A-Za-z0-9_.-]/g,'-').slice(0,100);
const hex = bytes => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2,'0')).join('');
const no = message => {throw Object.assign(new Error(message), {code:'PL-REVIEW-PREVIEW'});};
function text(node, value) {node.textContent = String(value??'');}
function element(document, name, className, value) {
  const node = document.createElement(name);
  if (className)node.className = className;
  if (value!==undefined)text(node, value);
  return node;
}
/** Only consume the immutable source objects recorded by E3, after checking both raw and geometry SHA. */
async function readReviewGeometry(inspection, sourceEntityId, change, {
  fetchFn = globalThis.fetch, subtle = globalThis.crypto?.subtle, signal,
  sourceBytes = null, decodedResources, byteBudget,
} = {}) {
  if (!inspection||change?.kind!=='geometry'||change.sourceEntityId!==sourceEntityId)
    no('선택된 항목이 원본 형상 변경이 아닙니다.');
  if (!subtle)no('원본 SHA 검증에는 보안 연결이 필요합니다.');
  const dataset = inspection.diff.dataset, output = [];
  if (sourceBytes)decodedResources = new Map();
  async function readResource(revision, resource, sha256, side) {
    signal.throwIfAborted();
    if (!resource||typeof resource.url!=='string'||!/^[-A-Za-z0-9_./]+$/.test(resource.url)
      ||resource.url.startsWith('/')||resource.url.split('/').some(p => !p||p==='.'||p==='..')
      ||![resource.compressedBytes, resource.decodedBytes].every(n => Number.isSafeInteger(n)&&n>0&&n<=16*1024*1024))
      no('원본 자료의 전송 정보가 올바르지 않습니다.');
    const cached = touchLruEntry(decodedResources, sha256);
    if (cached?.byteLength===resource.decodedBytes)return cached;
    const url = 'https://raw.githubusercontent.com/kimjeon-il/PandoLab-Data/'+revision+'/'+resource.url;
    let raw = sourceBytes?.get(sha256);
    if (!raw) {
      if (sourceBytes)no('원본 descriptor와 선택된 좌표 JSON 파일이 모두 필요합니다.');
      if (typeof fetchFn!=='function')no('원본 자료를 가져올 연결이 없습니다.');
      const response = await fetchFn(url, {credentials:'omit', mode:'cors', signal});
      if (!response?.ok)no('원본 Git 객체를 가져오지 못했습니다 ('+side+').');
      const header = Number(response.headers?.get('content-length'));
      if (header>16*1024*1024)no('원본 파일이 허용된 용량을 초과합니다.');
      raw = new Uint8Array(await response.arrayBuffer());
      if (raw.byteLength>16*1024*1024)no('원본 파일이 허용된 용량을 초과합니다.');
      const loader = createStoredAssetLoader({dataRevision:revision, resolveUrl:() => url, cacheStorage:null});
      const decoded = await loader.decodeStoredAsset(raw.buffer, {...resource, maxDecodedBytes:16*1024*1024},
        'review','source-'+side,'검수 원본', buffer => new Uint8Array(buffer));
      raw = decoded.value;
    }
    if (!ArrayBuffer.isView(raw)||raw.byteLength!==resource.decodedBytes||raw.byteLength>16*1024*1024||raw.byteLength===0)
      no('원본 파일의 형식 또는 크기가 올바르지 않습니다.');
    if (hex(await subtle.digest('SHA-256', raw))!==sha256)no('원본 Git 객체 SHA-256 불일치: '+side);
    signal.throwIfAborted();
    setLruEntry(decodedResources, sha256, raw);
    trimLruEntries(decodedResources, null, byteBudget, bytes => bytes.byteLength, null, {entryLimit:64});
    return raw;
  }
  for (const [revision, expected, side] of [
    [dataset.baseRevision, change.before,'before'],
    [dataset.candidateRevision, change.after,'after'],
  ]) {
    if (expected===null) {output.push(null); continue;}
    const row = inspection.diff.readObjects.find(x => x.revision===revision
      &&x.sourceEntityId===sourceEntityId);
    if (!row||!SHA.test(row.sha256))no('해당 리비전의 원본 객체 해시가 없습니다.');
    const raw = await readResource(revision, row.resource, row.sha256, side);
    let entity;
    try {entity = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(raw));}
    catch{no('원본 객체 JSON을 읽을 수 없습니다.');}
    if (entity.storageLayout!==territorialSourceLayout||entity.entityId!==sourceEntityId||!Array.isArray(entity.geometryVersions))
      no('원본 객체 ID가 검수 대상과 일치하지 않습니다.');
    const versions = entity.geometryVersions.filter(x => x.versionId===expected.versionId);
    if (versions.length!==1)
      no('대상 형상 버전을 원본에서 찾을 수 없습니다.');
    const ref = validateTerritorialSourceGeometry(versions[0], entity.entityId), receipts = row.geometryResources?.filter(x => x.versionId===expected.versionId);
    if (receipts?.length!==1||receipts[0].sha256!==ref.sha256||receipts[0].resource.decodedBytes!==ref.bytes)
      no('좌표 자원의 해시 또는 전송 정보가 검수 기록과 다릅니다.');
    let geometry;
    try {geometry = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(await readResource(revision, receipts[0].resource, ref.sha256, side+'-geometry')));}
    catch (error) {no('원본 좌표를 읽을 수 없습니다: '+error.message);}
    if (geometry.type!==ref.type||!['Polygon','MultiPolygon'].includes(geometry.type))no('대상 좌표 형식이 일치하지 않습니다.');
    const body = new TextEncoder().encode(JSON.stringify(geometry));
    if (hex(await subtle.digest('SHA-256', body))!==expected.sha256)
      no('형상 좌표 SHA-256이 검수 기록과 다릅니다: '+side);
    output.push(structuredClone(geometry));
  }
  return Object.freeze({before:output[0], after:output[1]});
}
/** Bounded UI-only lon/lat sketch: common frame, wrapped longitude seam, no runtime map owner. */
function buildReviewPreviewPaths(geometries) {
  const frames = [geometries?.before??null, geometries?.after??null];
  const allRings = [], separate = [], longitudes = [], latitudes = [];
  let total = 0;
  for (const geometry of frames) {
    if (geometry===null) {separate.push(null); continue;}
    if (!['Polygon','MultiPolygon'].includes(geometry?.type))
      no('원본 형상 미리보기는 Polygon/MultiPolygon만 지원합니다.');
    const polygons = geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates;
    if (!Array.isArray(polygons)||!polygons.length)no('원본 형상 좌표가 비어 있습니다.');
    const own = [];
    for (const polygon of polygons) {
      if (!Array.isArray(polygon)||!polygon.length)no('원본 다각형 링이 없습니다.');
      for (const ring of polygon) {
        if (!Array.isArray(ring)||ring.length<4)no('다각형 링의 좌표가 부족합니다.');
        if (++total>100000)no('한 번에 표시할 원본 링의 수가 너무 많습니다.');
        const points = [];
        for (const pos of ring) {
          if (!Array.isArray(pos)||pos.length<2||!Number.isFinite(pos[0])
            ||!Number.isFinite(pos[1])||pos[0]<-180||pos[0]>180||pos[1]<-90||pos[1]>90)
            no('경위도 좌표 값이 올바르지 않습니다.');
          points.push(pos);
          longitudes.push((pos[0]+360)%360);
          latitudes.push(pos[1]);
          if (longitudes.length>250000)no('원본 정점 수가 안전한 화면 비교 한도를 초과했습니다.');
        }
        own.push(points); allRings.push(points);
      }
    }
    separate.push(own);
  }
  if (!allRings.length)no('표시할 원본 형상이 없습니다.');
  // Pick the longest empty longitude gap as the common seam. This avoids
  // drawing a line across the entire map for a feature near the dateline.
  const sortedLon = [...longitudes].sort((a, b) => a-b);
  let seam = sortedLon[0], largestGap = -1;
  for (let i = 0; i<sortedLon.length; i++) {
    const after = i+1<sortedLon.length?sortedLon[i+1]:sortedLon[0]+360;
    const gap = after-sortedLon[i];
    if (gap>largestGap) {largestGap = gap; seam = after%360;}
  }
  const unwrap = lon => {
    const normalized = (lon+360)%360;
    return normalized<seam?normalized+360:normalized;
  };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i<longitudes.length; i++) {
    const x = longitudes[i]<seam?longitudes[i]+360:longitudes[i], y = latitudes[i];
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const availableWidth = 296, availableHeight = 166;
  const scale = Math.min(availableWidth/Math.max(maxX-minX,0.00001),
    availableHeight/Math.max(maxY-minY,0.00001));
  if (!Number.isFinite(scale)||scale<=0)no('형상 표시 축척을 계산하지 못했습니다.');
  const offsetX = 160-(maxX-minX)*scale/2;
  const offsetY = 95-(maxY-minY)*scale/2;
  const point = p => (offsetX+(unwrap(p[0])-minX)*scale).toFixed(2)
    +' '+(offsetY+(maxY-p[1])*scale).toFixed(2);
  return Object.freeze({
    before:separate[0]===null?null:separate[0].map(ring =>
      'M'+ring.map(point).join('L')+'Z').join(''),
    after:separate[1]===null?null:separate[1].map(ring =>
      'M'+ring.map(point).join('L')+'Z').join(''),
  });
}
function renderGeometryPair(document, geometries) {
  const paths = buildReviewPreviewPaths(geometries);
  for (const [id, key] of [['reviewBeforeMap','before'], ['reviewAfterMap','after']]) {
    const svg = document.getElementById(id);
    svg.replaceChildren();
    if (paths[key]!==null) {
      const node = document.createElementNS('http://www.w3.org/2000/svg','path');
      node.setAttribute('d', paths[key]);
      svg.appendChild(node);
    }else {
      const node = document.createElementNS('http://www.w3.org/2000/svg','text');
      node.setAttribute('x','160'); node.setAttribute('y','100'); node.setAttribute('text-anchor','middle');
      text(node,'해당 기간 없음'); svg.appendChild(node);
    }
  }
}

/** Overlay-only UI owner; does not own the map, Core document, or Git write access. */
export function createViewerReviewPanel({document, window, map, documentSession, isBuiltinMap, meta = {}, onError = () => {}, notify = () => {},
  readDiagnostics = () => [], readPerformance = () => null, readMonth = () =>'', createHistory, goToHistoryMonth} = {}) {
  if (!document||!window||!map||typeof documentSession?.documentModel?.snapshot!=='function'||typeof isBuiltinMap!=='function')
    throw new TypeError('Review presentation requires the current read-only map and document session.');
  const get = id => document.getElementById(id);
  const panel = get('reviewPanel'), button = get('reviewPanelBtn');
  if (!panel||!button)throw new TypeError('Review panel markup is missing.');
  const subscriptions = [];
  const listen = (node, type, fn) => {node?.addEventListener(type, fn); subscriptions.push(() => node?.removeEventListener(type, fn));};
  const feedback = (id, message, tone) => {
    const node = get(id);
    const transient=tone==='success';
    if (node) {
      text(node, message);
      node.dataset.tone = tone || '';
      node.classList.toggle('ui-visually-hidden', transient);
      node.classList.toggle('ui-field-error', tone==='error');
      if(transient){
        node.removeAttribute('aria-live');
        node.removeAttribute('role');
      }else{
        node.setAttribute('role','status');
        node.setAttribute('aria-live','polite');
      }
    }
    if (transient||!node&&tone) notify(message, tone);
  };
  const err = message => feedback('reviewLoadStatus', message, 'error');
  const decodedResources = new Map(), byteBudget = Math.floor(renderCacheBudget().historicalCpuBytes / 4);
  let current = null, chosenEntity = null, chosenChange = null, activeFetch = null, requestSerial = 0;
  let trigger = null, disposed = false, rawObjectBytes = new Map(), loadSerial = 0;
  // Verified change rows are indexed once; presenters only consume the index.
  let changesByEntity = new Map();
  const tabs = new Map([
    ['changes','reviewTabChanges','reviewChangePane'],
    ['history','reviewTabHistory','reviewHistoryPane'],
    ['map','reviewTabMap','reviewMapPane'],
    ['performance','reviewTabPerformance','reviewPerformancePane'],
    ['errors','reviewTabErrors','reviewErrorsPane'],
  ].map(([key,tab,pane])=>[key,{button:get(tab),pane:get(pane)}]));
  const tabKeys = [...tabs.keys()];
  const history = createHistory({document,window,scroller:get('reviewScrollBody'),
    source:map.historyGeometry,meta,isBuiltinMap,readMonth,
    readMapBounds:()=>map.renderer.projection.geographicBounds(),goToMonth:goToHistoryMonth,onError});
  let activeTab = 'changes';
  const metricText = value => value===null||value===undefined||value===''?'미수집':
    typeof value==='boolean'?(value?'예':'아니요'):String(value);
  function metrics(id, rows) {
    const list = get(id); list.replaceChildren();
    for (const [label, value, full = false] of rows) {
      list.append(element(document,'dt',full?'viewer-review-full':'',label), element(document,'dd','',metricText(value)));
    }
  }
  function inspection() {
    return collectViewerInspection({
      rendererStats:map.renderer.getStats(),
      documentSnapshot:documentSession.documentModel.snapshot(),
      month:readMonth(), meta, readOnly:viewerPolicy.readOnly,
      territorialCount:map.objectQuery.visibleTerritorialCount(),
      evidenceLoaded:!!current, performanceReport:readPerformance(),
      diagnosticEvents:readDiagnostics()
    });
  }
  function refreshInspection() {
    if (disposed||panel.hidden||activeTab==='changes'||activeTab==='history')return;
    const result = inspection();
    if (activeTab==='map') {
      metrics('reviewMapMetrics', [
        ['렌더러', result.map.renderer], ['지도 준비 상태', result.map.presentation],
        ['현재 프레임 반영', result.map.frameAcknowledged],
        ['표시 리비전', result.map.displayedRevision], ['요청 리비전', result.map.sourceRevision],
        ['프레임 확인 리비전', result.map.certifiedRevision], ['그래픽 컨텍스트 유실', result.map.contextLost],
        ['현재 프로젝트 세대', result.map.projectGeneration],
        ['렌더링 차단', result.map.projectRenderBlocked]
      ]);
      metrics('reviewDataMetrics', [
        ['지도 시점', result.data.month], ['표시 국가·영토 수', result.data.documentEntities],
        ['읽기 전용', result.data.readOnly], ['검수 자료', current?'불러옴':'미제공'],
        ['GIS 위상 검증', result.data.topologyValidation, true],
        ['자료 리비전', result.data.sourceRevision, true], ['프로젝트 ID', result.data.projectId, true]
      ]);
    }else if (activeTab==='performance') {
      const milliseconds = value => value==null ? null : `${value} ms`;
      metrics('reviewPerformanceMetrics', [
        ['성능 계측', result.performance.available?'활성':'비활성'],
        ['DOM 상호작용 가능', milliseconds(result.performance.domInteractiveMs)],
        ['첫 콘텐츠 표시', milliseconds(result.performance.contentfulPaintMs)],
        ['레이아웃 이동 점수', result.performance.layoutShiftScore]
      ]);
      metrics('reviewRuntimeMetrics', [
        ['긴 작업 수', result.performance.longTaskCount],
        ['긴 작업 합계', milliseconds(result.performance.longTaskTotalMs)],
        ['메모리 샘플 수', result.performance.memorySamples]
      ]);
    }else if (activeTab==='errors') {
      const list = get('reviewErrorList'); list.replaceChildren();
      if (!result.errors.length)list.append(element(document,'li','ui-status','오류 없음'));
      for (const row of result.errors) {
        const item = element(document,'li','viewer-review-error');
        item.append(element(document,'strong','',row.errorCode), element(document,'span','ui-status',row.category),
          element(document,'p','',row.message));
        list.append(item);
      }
    }
  }
  function selectTab(key, {focus = false} = {}) {
    if (!tabs.has(key))key = 'changes';
    activeTab = key;
    for (const [name, entry] of tabs) {
      entry.pane.hidden = name!==key;
      entry.button.setAttribute('aria-selected', String(name===key));
      entry.button.tabIndex = name===key?0:-1;
    }
    get('reviewRefreshBtn').disabled=key==='changes'&&!current;
    get('reviewScrollBody')?.scrollTo?.({top:0});
    history.setVisible(key==='history');
    if(key==='history')syncHistorySelection(documentSession.selectionDomain.snapshot());
    if (key!=='changes')refreshInspection();
    if (focus)tabs.get(key).button.focus();
  }
  function refresh() {
    if (activeTab==='history')void history.refresh();
    else if (activeTab!=='changes')refreshInspection();
    else if(current){updateMapRevision();updateFocus();}
  }
  function saveDiagnostics() {
    const payload = inspection();
    const blob = new Blob([JSON.stringify(payload, null, 2)+'\n'], {type:'application/json'});
    const url = window.URL.createObjectURL(blob);
    try {
      const link = element(document,'a'); link.href = url;
      link.download = 'pando-viewer-inspection-'+Date.now()+'.json';
      document.body.appendChild(link); link.click(); link.remove();
      feedback('reviewExportStatus','진단 JSON을 저장했습니다.','success');
    }finally {window.URL.revokeObjectURL(url);}
  }
  function open(sourceButton = button, {tab = 'changes'} = {}) {
    if (disposed)return;
    trigger = sourceButton; panel.hidden = false;
    button.setAttribute('aria-expanded','true');
    if (current) {updateMapRevision(); updateFocus();}
    selectTab(tab);
    if (tab==='changes') {
      if (current)get('reviewSearch').focus(); else get('reviewLoadBtn').focus();
    }else tabs.get(activeTab).button.focus();
  }
  function close() {
    if (disposed)return;
    loadSerial++; abortFetch(); panel.hidden = true; history.setVisible(false);
    button.setAttribute('aria-expanded','false');
    trigger?.focus({preventScroll:true});
  }
  function abortFetch() {activeFetch?.abort(); activeFetch = null; requestSerial++; get('reviewFetchGeometry').disabled = false;}
  function selectedChange() {
    if (!current||!chosenEntity)return null;
    return (changesByEntity.get(chosenEntity)||[]).find(c => reviewChangeKey(c)===chosenChange)||null;
  }
  function sourceMatch() {
    return current&&reviewObjectMapRef(documentSession.documentModel.snapshot(), chosenEntity);
  }
  function updateFocus() {
    if (!chosenEntity)return;
    const ref = sourceMatch(), valid = ref&&map.objectQuery.objectRefExists(ref);
    get('reviewFocusBtn').disabled = !valid;
    feedback('reviewFocusStatus', valid
      ?'현재 지도에 동일 객체 있음'
      :'현재 시점에 일치하는 객체 없음');
  }
  function renderReportLinks() {
    const list = get('reviewSourceLinks'); list.replaceChildren();
    const found = reviewEvidenceForObject(current, chosenEntity);
    if (!found.length) {list.appendChild(element(document,'li','','연결된 근거 보고서 없음')); return;}
    for (const row of found) {
      const li = element(document,'li'), link = element(document,'a','', row.reportPath);
      link.href = reviewEvidenceUrl(row); link.target = '_blank'; link.rel = 'noopener noreferrer';
      li.append(link); list.appendChild(li);
    }
  }
  function renderDetail() {
    if (!current||!chosenEntity) {get('reviewDetail').hidden = true; return;}
    get('reviewDetail').hidden = false;
    text(get('reviewSelectedObject'), chosenEntity);
    updateFocus();
    const container = get('reviewChangeList'); container.replaceChildren();
    const changes = changesByEntity.get(chosenEntity)||[];
    if (!changes.some(x => reviewChangeKey(x)===chosenChange))
      chosenChange = changes[0]?reviewChangeKey(changes[0]):null;
    for (const change of changes) {
      const selected=reviewChangeKey(change)===chosenChange;
      const item = element(document,'button','ui-button ui-selectable-row'+(selected?' is-selected is-primary-selected':''));
      item.type = 'button'; item.setAttribute('aria-pressed', String(selected));
      const title = element(document,'strong','', (reviewChangeTypeLabels[change.kind]||change.kind)+' · '+change.field);
      const dates = element(document,'span','ui-status', (change.validFrom??'시작 미정')+' ~ '+(change.validTo??'종료 없음'));
      const values = element(document,'div','viewer-review-diff-values');
      for (const [label,value] of [['변경 전',change.before],['변경 후',change.after]]) {
        const column = element(document,'span');
        column.append(element(document,'small','ui-status',label),element(document,'span','',reviewValueText(change.kind,value)));
        values.append(column);
      }
      item.append(title, dates, values);
      item.addEventListener('click', () => {
        abortFetch(); chosenChange = reviewChangeKey(change); renderDetail();
        container.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
      });
      container.appendChild(item);
    }
    const selected = selectedChange();
    get('reviewCompareSection').hidden = selected?.kind!=='geometry';
    get('reviewGeometryPreviews').hidden = true;
    feedback('reviewCompareStatus','');
    get('reviewIssueKind').value = selected?.kind==='geometry'?'geometry':selected?.kind==='name'||selected?.kind==='flag'||selected?.kind==='parent'?'attribute':selected?.kind==='lifetime'?'date':'other';
    renderReportLinks();
  }
  function selectEntity(id,{focus=false}={}) {
    if (!current||!changesByEntity.has(id))return;
    abortFetch(); rawObjectBytes = new Map(); chosenEntity = id; chosenChange = null;
    renderBrowse(); renderDetail();
    if(focus)get('reviewObjectList').querySelector('[aria-current="true"]')?.focus({preventScroll:true});
  }
  function renderBrowse() {
    if (!current)return;
    const search = get('reviewSearch').value.toLocaleLowerCase(), kind = get('reviewKindFilter').value;
    const list = get('reviewObjectList'); list.replaceChildren();
    let visible = 0;
    for (const row of current.entities) {
      if (!row.sourceEntityId.toLocaleLowerCase().includes(search)||(kind&&!row.kinds.includes(kind)))continue;
      visible++;
      const selected=row.sourceEntityId===chosenEntity;
      const item=element(document,'div');item.setAttribute('role','listitem');
      const button = element(document,'button','ui-button ui-selectable-row'+(selected?' is-selected is-primary-selected':''), row.sourceEntityId+' · '+row.count+'건');
      button.type = 'button'; button.setAttribute('aria-current', String(selected));
      button.addEventListener('click', () => selectEntity(row.sourceEntityId,{focus:true}));
      item.appendChild(button);list.appendChild(item);
    }
    if (!visible)list.appendChild(element(document,'p','ui-status','일치하는 변경 없음'));
  }
  function updateMapRevision() {
    if (!current)return;
    const data = current.diff.dataset, runtimeSha = isBuiltinMap()?meta.dataCommit:null;
    text(get('reviewMapRevision'), runtimeSha===data.baseRevision?'변경 전 (현재 지도 pin)'
      :runtimeSha===data.candidateRevision?'변경 후 (현재 지도 pin)'
        :'다른 리비전 / 파일 지도. 두 지도가 동시에 표시되는 것은 아닙니다.');
  }
  function renderSummary(checksumVerified) {
    const summary = get('reviewSummary'); summary.hidden = false;
    const data = current.diff.dataset, state = current.state;
    const recorded = {pending:'검수 대기',validated:'검증 통과',blocked:'검증 미통과',
      'needs-revision':'수정 요청',approved:'승인',rejected:'반려',applied:'반영'}[state.status];
    text(get('reviewState'), recorded);
    text(get('reviewCounts'), current.entities.length+'개 / '+current.diff.changes.length+'건');
    text(get('reviewBaseRevision'), data.baseRevision);
    text(get('reviewCandidateRevision'), data.candidateRevision);
    updateMapRevision();
    const scope = current.diff.scope;
    text(get('reviewTrustNotice'), (checksumVerified?'산출물 SHA-256 일치. ':'산출물 SHA 미검증. ')
      +(scope&&!scope.complete?'일부 배치 '+scope.batchIndex+'/'+scope.batchCount+'. ':'')
      +(current.proposal?'제안서 기록 · 원격 승인 미확인. ':'제안서 미첨부. ')
      +'역사 정확성 별도 검증.');
    const list = get('reviewChecks'); list.replaceChildren();
    const rows = current.verification?.checks??[];
    const labels = {'source-integrity':'원본 무결성',temporal:'기간',schema:'자료 구조',
      'geometry-topology':'형상 위상','parent-graph':'상위 객체 관계'};
    const outcomes = {passed:'통과',failed:'실패','not-run':'미실행'};
    for (const row of rows) {
      const item = element(document,'li','viewer-review-result',labels[row.name]);
      item.append(element(document,'strong',row.outcome==='failed'?'ui-field-error':'',outcomes[row.outcome]));
      list.append(item);
    }
    if (!rows.length)list.appendChild(element(document,'li','ui-status','검증 결과 없음'));
    for (const issue of current.diff.issues.slice(0, 15))
      list.appendChild(element(document,'li','', issue.sourceEntityId+' · '+issue.code+' · '+issue.detail));
    get('reviewBrowse').hidden = false;
    get('reviewRefreshBtn').disabled=false;
    feedback('reviewLoadStatus', current.proposal?.proposal.proposalId || '');
  }
  async function loadEvidence(inputFiles) {
    if (disposed)return;
    const ticket = ++loadSerial;
    feedback('reviewLoadStatus','검수 파일 검사 중…','working');
    try {
      const result = await readReviewEvidenceFiles(inputFiles, {subtle:window.crypto?.subtle});
      if (ticket!==loadSerial||disposed)return;
      abortFetch(); decodedResources.clear(); current = result.inspection;
      changesByEntity = new Map(current.entities.map(row => [row.sourceEntityId, []]));
      for (const change of current.diff.changes) changesByEntity.get(change.sourceEntityId)?.push(change);
      chosenEntity = null; chosenChange = null; rawObjectBytes = new Map();
      get('reviewSearch').value = ''; get('reviewKindFilter').value = '';
      renderSummary(result.checksumVerified);
      if (current.entities.length)selectEntity(current.entities[0].sourceEntityId);
      else {get('reviewDetail').hidden = true; renderBrowse();}
    }catch (error) {if (ticket===loadSerial&&!disposed) {err('검수 파일을 적용하지 않았습니다: '+error.message); onError(error);}
    }finally {if (!disposed)get('reviewEvidenceInput').value = '';}
  }
  async function focusOnMap() {
    const ref = sourceMatch();
    if (!ref||!map.objectQuery.objectRefExists(ref))return updateFocus();
    const entity = chosenEntity, ticket = loadSerial;
    const generation = documentSession.projectDomain?.getGeneration?.();
    await documentSession.selectionDomain.replace(ref, {scope:'review', reason:'review-map-focus'});
    if (disposed||panel.hidden||ticket!==loadSerial||entity!==chosenEntity
      ||(generation!==undefined&&generation!==documentSession.projectDomain.getGeneration()))return;
    const focused = await map.objectQuery.focusObjectRef(ref, {announce:false});
    if (disposed||panel.hidden||ticket!==loadSerial||entity!==chosenEntity)return;
    feedback('reviewFocusStatus', focused?'':'현재 지도에서 해당 형상을 표시할 수 없습니다.', focused?undefined:'warning');
  }
  function clearPreview() {get('reviewGeometryPreviews').hidden = true;}
  async function compare({useLocal = false} = {}) {
    const change = selectedChange();
    if (change?.kind!=='geometry')return;
    const entity = chosenEntity, changeKey = chosenChange, evidence = current;
    const generation = documentSession.projectDomain?.getGeneration?.();
    const ticket = ++requestSerial;
    const isCurrent = () => !disposed&&!panel.hidden&&ticket===requestSerial
      &&entity===chosenEntity&&changeKey===chosenChange&&current===evidence
      &&(generation===undefined||generation===documentSession.projectDomain.getGeneration());
    activeFetch?.abort(); activeFetch = new AbortController();
    get('reviewFetchGeometry').disabled = true;
    feedback('reviewCompareStatus','원본 형상 확인 중…','working'); clearPreview();
    try {
      const pair = await readReviewGeometry(current, entity, change, {
        fetchFn:window.fetch?.bind(window), subtle:window.crypto?.subtle,
        signal:activeFetch.signal, decodedResources, byteBudget, sourceBytes:useLocal?rawObjectBytes:null,
      });
      if (!isCurrent())return;
      renderGeometryPair(document, pair);
      get('reviewGeometryPreviews').hidden = false;
      feedback('reviewCompareStatus','원본 SHA-256 확인 · 국경 위상·역사 정확성 미검증');
    }catch (error) {
      if (isCurrent()) {
        feedback('reviewCompareStatus','형상 비교 불가: '+error.message+' (원본 JSON을 직접 선택할 수 있습니다.)','error');
      }
    }finally {
      if (ticket===requestSerial) {activeFetch = null; if (!disposed)get('reviewFetchGeometry').disabled = false;}
    }
  }
  async function loadSourceFiles(files) {
    if (disposed||panel.hidden||!current||selectedChange()?.kind!=='geometry')return;
    const subject = chosenEntity, changeKey = chosenChange, ticket = loadSerial, evidence = current;
    const generation = documentSession.projectDomain?.getGeneration?.();
    const choiceRevision = requestSerial;
    const isCurrent = () => !disposed&&!panel.hidden&&ticket===loadSerial
      &&subject===chosenEntity&&changeKey===chosenChange&&evidence===current
      &&choiceRevision===requestSerial
      &&(generation===undefined||generation===documentSession.projectDomain.getGeneration());
    try {
      const records = new Map();
      for (const file of files) {
        if (file.size<=0||file.size>16*1024*1024||!file.name.endsWith('.json'))no('원본 JSON 크기·파일명 확인');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!isCurrent())return;
        const digest = hex(await window.crypto.subtle.digest('SHA-256', bytes));
        if (!isCurrent())return;
        const item = current.diff.readObjects.find(x => x.sourceEntityId===subject&&(x.sha256===digest||x.geometryResources.some(g => g.sha256===digest)));
        if (!item)no('이 파일은 선택된 객체의 E3 Git SHA와 일치하지 않습니다.');
        records.set(digest, bytes);
      }
      if (!isCurrent())return;
      rawObjectBytes = records;
      await compare({useLocal:true});
    }catch (e) {if (isCurrent())feedback('reviewCompareStatus','원본 JSON 검사 실패: '+e.message,'error');}
    finally {if (!disposed)get('reviewSourceInput').value = '';}
  }
  async function downloadCorrection() {
    const change = selectedChange();
    if (!current||!change)return;
    try {
      const request = correctionRequest({inspection:current, sourceEntityId:chosenEntity, change,
        kind:get('reviewIssueKind').value, reason:get('reviewIssueReason').value,
        createdAt:new Date().toISOString()});
      const body = JSON.stringify(request, null, 2)+'\n';
      const blob = new Blob([body], {type:'application/json'});
      const url = window.URL.createObjectURL(blob);
      try {
        const a = element(document,'a'); a.href = url;
        a.download = 'pando-review-correction-'+safeName(chosenEntity)+'-'+Date.now()+'.json';
        document.body.appendChild(a); a.click(); a.remove();
        feedback('reviewCorrectionStatus','로컬 수정 요청서를 저장했습니다.','success');
      }finally {window.URL.revokeObjectURL(url);}
    }catch (error) {feedback('reviewCorrectionStatus', error.message,'error');}
  }
  function syncHistorySelection(snapshot) {
    if(disposed)return;
    const ref=snapshot?.selection?.items?.find(x=>x.key===snapshot.selection.primaryKey);
    if(ref?.domain==='territorial'&&ref.type==='entity')
      history.setSelection(ref,map.objectQuery.objectDisplayInfo(ref).name);
    else history.setSelection(null,'');
  }
  function syncMapSelection(snapshot) {
    syncHistorySelection(snapshot);
    if (disposed||panel.hidden||!current)return;
    const ref = snapshot?.selection?.items?.find(x => x.key===snapshot.selection.primaryKey);
    if (ref?.domain!=='territorial')return;
    const feature = documentSession.documentModel.snapshot()?.territorialEntities?.find(x => x.id===ref.id);
    const source = feature?.properties?.sourceEntityId||feature?.id;
    if (source&&source!==chosenEntity&&changesByEntity.has(source))selectEntity(source);
  }
  for (const [key, entry] of tabs) {
    listen(entry.button,'click', () => selectTab(key, {focus:true}));
  }
  listen(get('reviewInspectorTabs'),'keydown', event => {
    if (!['ArrowRight','ArrowLeft','Home','End'].includes(event.key))return;
    event.preventDefault();
    const index = tabKeys.indexOf(activeTab);
    const next = event.key==='Home'?0:event.key==='End'?tabKeys.length-1:
      (index+(event.key==='ArrowRight'?1:-1)+tabKeys.length)%tabKeys.length;
    selectTab(tabKeys[next], {focus:true});
  });
  listen(get('reviewRefreshBtn'),'click', refresh);
  listen(get('reviewExportDiagnostics'),'click', saveDiagnostics);
  listen(get('reviewCloseBtn'),'click', close);
  listen(get('reviewLoadBtn'),'click', () => get('reviewEvidenceInput').click());
  listen(get('reviewEvidenceInput'),'change', event => {if (event.target.files?.length)loadEvidence(event.target.files);});
  listen(get('reviewSearch'),'input', renderBrowse);
  listen(get('reviewKindFilter'),'change', renderBrowse);
  listen(get('reviewFocusBtn'),'click', () => focusOnMap().catch (e => {
    if (!disposed&&!panel.hidden)feedback('reviewFocusStatus', e.message,'error');
  }));
  listen(get('reviewFetchGeometry'),'click', () => compare());
  listen(get('reviewSourceBtn'),'click', () => get('reviewSourceInput').click());
  listen(get('reviewSourceInput'),'change', e => {if (e.target.files?.length)loadSourceFiles(e.target.files);});
  listen(get('reviewExportRequest'),'click', downloadCorrection);
  listen(window,'pandolab:project-changed', () => {if (current) {updateMapRevision(); updateFocus();}});
  listen(document,'keydown', e => {
    if (e.defaultPrevented||e.key!=='Escape'||panel.hidden)return;
    // A common select or settings dialog owns Escape while it is open.
    if(document.querySelector('dialog[open], .ui-dialog:not(.hidden):not([hidden]), .ui-select-popover:not([hidden])'))return;
    e.preventDefault();close();
  });
  return Object.freeze({
    open, close, syncMapSelection,
    get activeTab() {return activeTab;},
    resetHistoryProject() {history.resetProject();},
    get snapshot() {return current;},
    dispose() {if (disposed)return; close(); disposed = true; history.dispose(); abortFetch(); rawObjectBytes.clear(); decodedResources.clear(); changesByEntity.clear();
      for (const unsubscribe of subscriptions.splice(0))unsubscribe();},
  });
}
