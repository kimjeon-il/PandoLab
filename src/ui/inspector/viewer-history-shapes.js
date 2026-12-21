import { createStoredAssetLoader } from '../../data/stored-asset-loader.js';
import {outlineCoordinates} from '../../geometry/face-outline.js';
import { createHistoryShapeInspection } from '../../document/history-shape-inspection.js';
import { parseTemporal, temporalContains, temporalMonthEnd } from '../../document/temporal.js';
import { historyGeometryBounds, historyPreviewFrame, rankHistoryNeighbors, traceHistoryPolygon } from '../../geometry/history-preview-geometry.js';

const width=384, height=216;
const shapeKey=shape=>shape?.outline??shape?.contentSha256;

export function createViewerHistoryShapes({document,window,scroller,source,meta,
  isBuiltinMap,readMonth,readMapBounds,goToMonth,onError}) {
  const get=id=>document.getElementById(id);
  const list=get('reviewHistoryCards'), status=get('reviewHistoryStatus');
  const detail=get('reviewHistoryDetail'), dateInput=get('reviewHistoryDate');
  const connect=get('reviewHistoryMapBtn'), scope=get('reviewHistoryScope');
  const asset=meta.historyBounds;
  const loader=asset?createStoredAssetLoader({dataRevision:meta.dataRevision,cachePolicy:'immutable',
    resolveUrl:spec=>new URL(spec.url,document.baseURI).href}):null;
  let modelPromise, selection, selected, name='', revision=0, visible=false, disposed=false, catalog;
  let observer, cards=[], frame, model, bounds, running=false;
  let localWindow=false;

  function element(tag,className,text) {
    const node=document.createElement(tag);
    if(className)node.className=className;
    if(text!==undefined)node.textContent=text;
    return node;
  }
  function setStatus(message,error=false) {
    status.textContent=message;
    status.classList.toggle('ui-field-error',error);
  }
  function handle(error) {
    if(error?.name==='AbortError')return;
    setStatus('역사 형상을 읽지 못했습니다. '+error.message,true);
    onError(error);
  }
  function current(ticket) {return !disposed&&visible&&revision===ticket&&isBuiltinMap();}
  function restart() {
    revision++;
    observer?.disconnect();
    observer=undefined;
    cards=[];
    list.replaceChildren();
    detail.hidden=true;
    selected=undefined;
  }
  function readModel() {
    if(!modelPromise){
      const request=Promise.all([source.readIndex(),asset.development?{value:{schemaVersion:1,bounds:{}}}:loader.loadAsset(asset,'history-inspection',
        'geometry-bounds','역사 형상 범위',bytes=>JSON.parse(new TextDecoder().decode(bytes)))])
        .then(([index,{value}])=>{
          if(![1,2].includes(value?.schemaVersion)||!value.bounds||
            (value.schemaVersion===2&&(!value.bindings||!value.outlines||!Array.isArray(value.arcs))))
            throw Error('역사 형상 범위가 올바르지 않습니다.');
          catalog=value;
          return {model:createHistoryShapeInspection(index,value.bindings),bounds:value.bounds};
        }).catch(error=>{if(modelPromise===request)modelPromise=null;throw error;});
      modelPromise=request;
    }
    return modelPromise;
  }
  function updateDetail() {
    if(!selected)return;
    dateInput.value=selected.date;
    const month=selected.date.slice(0,-3), monthEnd=temporalMonthEnd(month);
    const point=parseTemporal(month,{nullable:false});
    const yearLabel=point.year<0?'기원전 '+Math.abs(point.year):String(point.year);
    const monthLabel=yearLabel+'년 '+point.month+'월 말';
    const monthShape=cards.find(card=>temporalContains(card.period,monthEnd));
    connect.disabled=!monthShape;
    get('reviewHistoryMapNote').textContent=!monthShape
      ?monthLabel+' · 객체 없음'
      :monthShape===selected
      ?monthLabel
      :monthLabel+' · 다른 형상';
  }
  function choose(card) {
    if(selected)selected.button.setAttribute('aria-pressed','false');
    selected=card;
    selected.button.setAttribute('aria-pressed','true');
    detail.hidden=false;
    updateDetail();
  }
  function draw(card,geometries) {
    card.canvas.width=width;
    card.canvas.height=height;
    const context=card.canvas.getContext('2d');
    if(!context)throw Error('미리보기 캔버스를 사용할 수 없습니다.');
    context.clearRect(0,0,width,height);
    for(const [i,geometry] of geometries.entries()) {
      context.beginPath();
      traceHistoryPolygon(context,frame,geometry);
      context.fillStyle=i===geometries.length-1?'rgba(31,122,194,.51)':'rgba(102,121,136,.27)';
      context.strokeStyle=i===geometries.length-1?'#166199':'#65798b';
      context.lineWidth=i===geometries.length-1?1.6:.85;
      context.fill('evenodd');
      context.stroke();
    }
  }
  async function readBounds(rows,isCurrent){
    if(!asset.development&&!catalog.partial)return;
    const missing=new Map();
    for(const {asset:shape} of rows)if(shape&&!shape.outline&&!bounds[shape.contentSha256])missing.set(shape.contentSha256,shape);
    const shapes=[...missing.values()];
    for(let i=0;i<shapes.length&&isCurrent();i+=16){
      const batch=shapes.slice(i,i+16);
      const data=await source.loadGeometry(batch,{isCurrent});
      if(!isCurrent())return;
      data.forEach(({source},j)=>{bounds[batch[j].contentSha256]=historyGeometryBounds(JSON.parse(source));});
    }
  }
  async function renderCard(card,ticket) {
    const attempt=card.attempt,date=card.date, subject=selection.id, selectedAsset=card.period.asset;
    const active=()=>current(ticket)&&card.attempt===attempt&&card.visible;
    const adjacent=model.candidates(subject,date);
    await readBounds(adjacent,active);
    if(!active())return;
    const candidates=adjacent.flatMap(row=>{
      const boxes=bounds[shapeKey(row.asset)];
      return boxes?[{...row,boxes}]:[];
    });
    const neighbors=rankHistoryNeighbors(frame,bounds[shapeKey(selectedAsset)],candidates);
    const assets=[...neighbors.map(row=>row.asset),selectedAsset];
    const ordinary=assets.filter(shape=>!shape.outline);
    const data=ordinary.length?await source.loadGeometry(ordinary,{isCurrent:active}):[];
    if(!active())return;
    let i=0;
    draw(card,assets.map(shape=>shape.outline?
      {type:'MultiPolygon',coordinates:outlineCoordinates(catalog.outlines[shape.outline],catalog.arcs)}
      :JSON.parse(data[i++].source)));
    card.label.textContent=neighbors.map(row=>row.name).join(' · ')||'이 범위에 주변 영토 없음';
    card.canvas.setAttribute('aria-label',name+' · '+date+' · '+card.label.textContent);
    card.loaded=true;
  }
  function releaseCanvas(card) {
    card.loaded=false;
    card.canvas.width=1;
    card.canvas.height=1;
    card.label.textContent='형상 대기 중';
  }
  async function drain() {
    if(running)return;
    running=true;
    try {
      for(let card=cards.find(row=>row.visible&&!row.loaded);visible&&card;card=cards.find(row=>row.visible&&!row.loaded)){
        const ticket=revision,attempt=card.attempt;
        try {await renderCard(card,ticket);}
        catch(error) {
          if(current(ticket)&&card.attempt===attempt&&card.visible){
            card.loaded=true;
            card.label.textContent='형상 불러오기 실패';
            handle(error);
          }
        }
      }
    } finally {running=false;}
  }
  async function refresh() {
    restart();
    if(!visible||disposed)return;
    if(!isBuiltinMap()||!selection){setStatus('세계지도에서 영토를 선택하세요');return;}
    if(!asset){setStatus('역사 형상 자료 없음',true);return;}
    setStatus('역사 형상 불러오는 중…');
    const ticket=revision;
    try {
      const result=await readModel();
      if(!current(ticket))return;
      ({model,bounds}=result);
      const rows=model.periods(selection.id);
      if(!rows.length){setStatus('형상 없음');return;}
      await readBounds(rows,()=>current(ticket));
      if(!current(ticket))return;
      const boxes=rows.flatMap(row=>bounds[shapeKey(row.asset)]??[]);
      if(rows.some(row=>!bounds[shapeKey(row.asset)]))throw Error('선택한 역사 형상 범위가 누락되었습니다.');
      const geographic=localWindow?readMapBounds():null;
      frame=historyPreviewFrame(geographic?[geographic.flat()]:boxes,width,height);
      scope.textContent=localWindow?'전체 형상 보기':'현재 지도 범위로 비교';
      if(!frame)throw Error('미리보기 범위를 정할 수 없습니다.');
      setStatus(name+' · '+rows.length+'개 형상 기간');
      const now=temporalMonthEnd(readMonth());
      cards=rows.map(period=>{
        const card={period,date:period.validFrom??(temporalContains(period,now)?now.canonical:period.validTo),
          visible:false,loaded:false,attempt:0};
        const section=element('section','viewer-history-card');
        const label=(period.validFrom??'시작 미정')+' ~ '+(period.validTo??'현재');
        card.button=element('button','ui-button viewer-history-period',label);
        card.button.type='button';
        card.button.setAttribute('aria-pressed','false');
        card.canvas=element('canvas','viewer-history-canvas');
        card.canvas.width=1;
        card.canvas.height=1;
        card.canvas.setAttribute('role','img');
        card.canvas.setAttribute('aria-label',label+' 형상 준비 중');
        card.label=element('p','ui-status viewer-history-neighbors','형상 대기 중');
        card.button.addEventListener('click',()=>choose(card));
        section.append(card.button,card.canvas,card.label);
          if(period.reviews?.length){
            const notes=element('details','viewer-history-reviews');
            const pending=period.reviews.some(r=>!r.controller);
            notes.append(element('summary','',pending?'귀속 미확정 구간 포함':'공유 경계 판정 기록'));
            for(const r of period.reviews){
              const reason={'shared-precision':'공유 경계 정밀도 보정','precision-tie':'경계 좌표 판정 보류',
                occupation:'군정청 실효 지배 · 폴란드 귀속 기록 유지',unresolved:'귀속 근거 부족'}[r.reason];
              const range=(period.validFrom&&period.validFrom>r.from?period.validFrom:r.from)+' ~ '+
                (period.validTo&&period.validTo<r.to?period.validTo:r.to);
              notes.append(element('p','ui-status',range+' · '+r.parties.join(' / ')+' · '+reason+
                ' · '+(r.controller??'미확정')+' · '+r.count+'개 조각'));
            }
            section.append(notes);
          }
        list.append(section);
        card.section=section;
        return card;
      });
      choose(cards[0]);
      const bySection=new Map(cards.map(card=>[card.section,card]));
      observer=new window.IntersectionObserver(entries=>{
        if(!current(ticket))return;
        for(const entry of entries){
          const card=bySection.get(entry.target);
          if(card.visible&&!entry.isIntersecting){
            card.attempt++;
            releaseCanvas(card);
          }
          card.visible=entry.isIntersecting;
        }
        void drain();
      },{root:scroller});
      for(const card of cards)observer.observe(card.section);
    } catch(error) {if(current(ticket))handle(error);}
  }
  function updateDate() {
    if(!selected)return;
    try {
      const day=parseTemporal(dateInput.value,{nullable:false});
      if(day.precision!=='day'||!temporalContains(selected.period,day))throw Error('선택한 기간 안의 날짜를 YYYY-MM-DD로 입력하세요.');
      dateInput.setCustomValidity('');
      if(day.canonical===selected.date)return;
      selected.date=day.canonical;
      selected.attempt++;
      releaseCanvas(selected);
      selected.label.textContent='형상 불러오는 중…';
      updateDetail();
      void drain();
    } catch(error) {
      dateInput.setCustomValidity(error.message);
      dateInput.reportValidity();
    }
  }
  function toggleScope() {
    localWindow=!localWindow;
    void refresh();
  }
  async function showOnMap() {
    if(!selected||!selection)return;
    const ticket=revision, ref=selection, month=selected.date.slice(0,-3);
    try {await goToMonth(ref,month,()=>current(ticket));}
    catch(error) {if(current(ticket))handle(error);}
  }
  dateInput.addEventListener('change',updateDate);
  dateInput.addEventListener('input',clearDateError);
  scope.addEventListener('click',toggleScope);
  connect.addEventListener('click',showOnMap);
  function clearDateError() {dateInput.setCustomValidity('');}
  return {
    setVisible(value) {
      if(visible===value)return;
      visible=value;
      if(value)void refresh(); else restart();
    },
    setSelection(ref,displayName) {
      if(selection?.key===ref?.key)return;
      selection=ref;
      name=displayName;
      localWindow=false;
      if(visible)void refresh();
    },
    resetProject() {
      modelPromise=null;
      selection=null;
      if(visible)void refresh(); else restart();
    },
    refresh,
    dispose() {
      disposed=true;
      restart();
      dateInput.removeEventListener('change',updateDate);
      dateInput.removeEventListener('input',clearDateError);
      scope.removeEventListener('click',toggleScope);
      connect.removeEventListener('click',showOnMap);
    }
  };
}
