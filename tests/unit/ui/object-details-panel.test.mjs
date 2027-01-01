import test from 'node:test';
import assert from 'node:assert/strict';
import {detailRelations} from '../../../src/document/territorial-affiliation.js';
import {createObjectDetailsPanel,groupObjectDetailChildren} from '../../../src/ui/object-details-panel.js';
import {capitalPresentation} from '../../../src/ui/capital-presentation.js';
import {createSurfaceController} from '../../../src/ui/surface-controller.js';
import {createWorkspaceSurfaces} from '../../../src/ui/workspace-surfaces.js';

function fakeElement(id='') {
  const listeners=new Map(),attrs=new Map(),classes=new Set();
  return {id,inert:true,hidden:false,tabIndex:-1,textContent:'',className:'',children:[],dataset:{},
    classList:{toggle(name,enabled){if(enabled)classes.add(name);else classes.delete(name);},
      add(...names){names.forEach(name=>classes.add(name));},
      remove(...names){names.forEach(name=>classes.delete(name));},
      contains:name=>classes.has(name)},
    append(...values){this.children.push(...values);},
    appendChild(value){this.append(value);},
    replaceChildren(...values){this.children=[...values];},
    get firstElementChild(){return this.children[0]??null;},
    contains(node){return this===node||this.children.some(child=>child.contains(node));},
    setAttribute:(key,value)=>attrs.set(key,String(value)),removeAttribute:key=>attrs.delete(key),
    getAttribute:key=>attrs.get(key)??null,
    addEventListener:(event,fn)=>listeners.set(event,fn),
    removeEventListener:(event,fn)=>{if(listeners.get(event)===fn)listeners.delete(event);},
    focus(){this.focused=true;},
    fire(type,event={}){listeners.get(type)?.({preventDefault(){this.prevented=true;},...event});},
  };
}
const ref=(id)=>({domain:'territorial',type:'entity',key:'territorial:entity:'+id,id});

test('capital details follow the selected month and ignore late responses from another territory',async()=>{
  const nodes=new Map(),get=id=>{
    if(!nodes.has(id))nodes.set(id,fakeElement(id));
    return nodes.get(id);
  };
  let month='1940-08',finish;
  const pending=new Promise(resolve=>{finish=resolve;});
  const periods=[
    {role:'capital',name:'난징',functions:[],fromDate:'1927-04-18'},
    {role:'secondary',name:'충칭',functions:[],fromDate:'1940-09-06',untilDateExclusive:'1946-05-05'},
  ];
  const panel=createObjectDetailsPanel({
    document:{getElementById:get,createElement:fakeElement},
    surfaces:{openSurface(){return true;},closeSurface(){return true;}},
    displayInfo:row=>({name:row.id}),relations:()=>({capitalMonth:month}),
    loadCapitals:async id=>id==='previous'?pending:{status:'documented',periods},
  });
  const select=id=>panel.syncSelection({projectGeneration:1,selection:{items:[ref(id)]}});
  select('previous');
  select('current');
  await new Promise(resolve=>setImmediate(resolve));
  const rows=()=>get('objectDetailCapitals').children.map(row=>row.children.map(item=>item.textContent));
  assert.deepEqual(rows(),[['수도','난징']]);
  month='1940-09';
  select('current');
  finish({status:'none',periods:[]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rows(),[['수도','난징'],['부수도','충칭']]);
  assert.equal(get('objectDetailCapitalHistory').children[1].textContent,'기록된 천도 없음');
  month='1946-05';
  select('current');
  assert.deepEqual(rows(),[['수도','난징']]);
  panel.dispose();
});

test('child-authored types group under their parent, child buttons navigate, and roots have an empty subtitle',()=>{
  const ids=['objectDetailCloseBtn','objectDetailObjectName','objectDetailAffiliation','objectDetailFlag','objectDetailGroups','objectDetailInfoEmpty','objectDetailDescription',
    'objectDetailTabs','objectDetailTabInfo','objectDetailInfoPane',
    'objectDetailTabHistory','objectDetailHistoryPane','objectDetailCapitals','objectDetailCapitalHistory'];
  const nodes=new Map(ids.map(id=>[id,fakeElement(id)])),operations=[],selected=[],hovered=[];
  const document={getElementById:id=>nodes.get(id),createElement:tag=>fakeElement(tag),createElementNS:(_ns,tag)=>fakeElement(tag)};
  const surfaces={openSurface:name=>{operations.push('open:'+name);return true;},
    closeSurface:name=>{operations.push('close:'+name);return true;}};
  let view={parentName:'',affiliationType:'',children:[
    {id:'RUS',name:'러시아',affiliationType:'구성국',flagUrl:'flags/shared.svg'},
    {id:'UKR',name:'우크라이나',affiliationType:'구성국',flagUrl:'flags/shared.svg'},
    {id:'OTHER',name:'미등록 속령',affiliationType:''},
  ]};
  const ui=createObjectDetailsPanel({document,surfaces,displayInfo:row=>({name:'Selected '+row.id,type:'객체',flagUrl:'flags/'+row.id+'.svg'}),
    relations:()=>view,selectObject:id=>selected.push(id),hoverObject:(id,entered)=>hovered.push([id,entered])});
  const first=ref('USSR'),snapshot={projectGeneration:1,selection:{items:[first]}};
  assert.equal(ui.syncSelection(snapshot),true);
  assert.equal(nodes.get('objectDetailObjectName').textContent,'Selected USSR');
  assert.equal(nodes.get('objectDetailFlag').getAttribute('src'),'flags/USSR.svg');
  assert.equal(nodes.get('objectDetailAffiliation').textContent,'');
  assert.equal(nodes.get('objectDetailAffiliation').hidden,true);
  assert.equal(nodes.get('objectDetailInfoEmpty').hidden,true);
  const groups=nodes.get('objectDetailGroups').children;
  assert.deepEqual(groups.map(group=>[group.id,group.children[0].id,group.children[0].textContent]),
    [['section','h3','구성국'],['section','h3','미분류']]);
  assert.ok(groups.every(group=>group.children.length===2&&group.children[0].children.length===0));
  const [russia,ukraine]=groups[0].children[1].children;
  const other=groups[1].children[1].firstElementChild;
  assert.equal(russia.getAttribute('aria-label'),'러시아');
  assert.equal(ukraine.dataset.tooltip,'우크라이나');
  assert.equal(ukraine.children.length,1);
  assert.equal(russia.firstElementChild.getAttribute('src'),'flags/shared.svg');
  assert.equal(ukraine.firstElementChild.getAttribute('src'),'flags/shared.svg');
  assert.equal(other.firstElementChild.children[0].getAttribute('href'),'#icon-flag-outline');
  russia.fire('click');
  ukraine.fire('click');
  assert.deepEqual(selected,['RUS','UKR']);

  russia.fire('pointerenter',{pointerType:'mouse'});
  ukraine.fire('pointerenter',{pointerType:'mouse'});
  russia.fire('pointerleave',{pointerType:'mouse'});
  ukraine.fire('pointerleave',{pointerType:'mouse'});
  assert.deepEqual(hovered,[['RUS',true],['UKR',true],['UKR',false]]);

  const oldImage=ukraine.firstElementChild;
  view.children[1]={...view.children[1],flagUrl:'flags/dated.svg'};
  ui.syncSelection(snapshot);
  assert.strictEqual(groups[0].children[1].children[1],ukraine);
  oldImage.fire('error');
  assert.equal(ukraine.firstElementChild.getAttribute('src'),'flags/dated.svg');
  ukraine.firstElementChild.fire('error');
  assert.equal(ukraine.firstElementChild.children[0].getAttribute('href'),'#icon-flag-outline');

  const territory = Object.freeze([{id:'A'},{id:'Z'}]);
  const occupied = {id:'W',properties:{metadata:{occupationHistory:[
    {validFrom:'1916-11-05',validTo:'1918-10-30',occupierId:'DEU'},
  ]}}};
  const repository = {children:()=>territory,list:()=>[...territory,occupied]};
  const relationsAt = month => detailRelations(repository,'DEU',month,
    id=>({name:{A:'가',Z:'하',W:'바르샤바'}[id]}));
  view.children=relationsAt('1917-01');
  ui.syncSelection(snapshot);
  const host=nodes.get('objectDetailGroups');
  assert.equal(host.children.length,1);
  for(const tile of host.firstElementChild.children[1].children)tile.fire('click');
  assert.deepEqual(selected.slice(-3),['A','W','Z']);
  assert.deepEqual(relationsAt('1918-11').map(row=>row.id),['A','Z']);
  assert.deepEqual(repository.children(),[{id:'A'},{id:'Z'}]);

  // Re-read the active dated parent; no second parent/child registry is kept by the UI.
  view={parentName:'소련',affiliationType:'구성국',children:[]};
  ui.syncSelection(snapshot);
  assert.equal(nodes.get('objectDetailAffiliation').textContent,'소련의 구성국');
  assert.equal(nodes.get('objectDetailAffiliation').hidden,false);
  assert.equal(nodes.get('objectDetailGroups').children.length,0);
  assert.equal(nodes.get('objectDetailInfoEmpty').hidden,false);

  view={parentName:'',affiliationType:'구성국',children:[]};
  ui.syncSelection(snapshot);
  assert.equal(nodes.get('objectDetailAffiliation').textContent,'');
  assert.equal(nodes.get('objectDetailAffiliation').hidden,true);
  view={parentName:'소련',affiliationType:'',children:[]};
  ui.syncSelection(snapshot);
  assert.equal(nodes.get('objectDetailAffiliation').textContent,'소련 소속');
  view={parentName:'쿠바',affiliationSubjectName:'미국',affiliationType:'조차지',children:[]};
  ui.syncSelection(snapshot);
  assert.equal(nodes.get('objectDetailAffiliation').textContent,'미국의 조차지');

  nodes.get('objectDetailTabHistory').fire('click');
  assert.equal(nodes.get('objectDetailTabHistory').getAttribute('aria-selected'),'true');
  assert.equal(nodes.get('objectDetailTabInfo').getAttribute('aria-selected'),'false');
  assert.equal(nodes.get('objectDetailInfoPane').hidden,true);
  assert.equal(nodes.get('objectDetailHistoryPane').hidden,false);
  nodes.get('objectDetailTabs').fire('keydown',{key:'Home'});
  assert.equal(nodes.get('objectDetailTabInfo').getAttribute('aria-selected'),'true');
  assert.equal(nodes.get('objectDetailTabHistory').getAttribute('aria-selected'),'false');
  assert.equal(nodes.get('objectDetailInfoPane').hidden,false);
  assert.equal(nodes.get('objectDetailTabInfo').focused,true);
  nodes.get('objectDetailCloseBtn').fire('click');
  assert.equal(operations.at(-1),'close:details');
  assert.equal(ui.reveal(first),true);
  assert.equal(operations.at(-1),'open:details');
  assert.equal(ui.syncSelection({projectGeneration:1,selection:{items:[]}}),false);
  assert.equal(operations.at(-1),'close:details');
  ui.dispose();
});
test('groups are deterministic and omit invalid source rows',()=>{
  assert.deepEqual(groupObjectDetailChildren([
    {id:'B',name:'Z',affiliationType:'총독부'},
    {id:'A',name:'A',affiliationType:'총독부'},
    {id:'',name:'Invalid',affiliationType:'총독부'},
  ]),[{label:'총독부',items:[{id:'A',name:'A',flagUrl:''},{id:'B',name:'Z',flagUrl:''}]}]);
});
test('details and search share one mutually exclusive responsive surface owner',()=>{
  const nodes=new Map(['objectSearchSurface','objectDetailSurface','timelineControls']
    .map(id=>[id,{...fakeElement(id),inert:false}]));
  const workspace=fakeElement('workspace'),document={querySelector:key=>key==='.workspace'?workspace:null,
    body:{classList:fakeElement().classList}};
  let layout='mobile';
  const surfaces=createSurfaceController({getElement:id=>nodes.get(id),getLayout:()=>layout,document});
  surfaces.render();
  assert.equal(nodes.get('objectSearchSurface').inert,false);
  assert.equal(surfaces.isOpen('search'),false);
  assert.equal(surfaces.open('details'),true);
  surfaces.render();
  assert.equal(nodes.get('objectDetailSurface').inert,false);
  assert.equal(nodes.get('timelineControls').inert,true);
  assert.equal(nodes.get('objectSearchSurface').inert,false);
  assert.equal(nodes.get('objectSearchSurface').classList.contains('surface-open'),false);
  assert.equal(surfaces.activeMobileSheet,'details');
  surfaces.close('details');surfaces.render();
  assert.equal(nodes.get('timelineControls').inert,false);
  assert.equal(nodes.get('objectSearchSurface').inert,false);
  surfaces.open('search');surfaces.render();
  assert.equal(nodes.get('objectDetailSurface').inert,true);
  assert.equal(nodes.get('objectSearchSurface').inert,false);
  assert.equal(surfaces.close('details'),false);
  layout='wide';surfaces.syncLayout('mobile');surfaces.render();
  assert.equal(surfaces.activeMobileSheet,null);
  assert.equal(nodes.get('objectSearchSurface').getAttribute('role'),null);
});

test('a mobile sheet close consumes one history entry and defers a reopen until traversal', t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const nodes=new Map(['app','map','timelineControls','objectDetailSurface','objectSearchSurface',
    'objectSearchInput','handle'].map(id=>[id,Object.assign(fakeElement(id),{
    style:{setProperty(){},removeProperty(){}},getClientRects:()=>[],getBoundingClientRect:()=>({height:48})})]));
  const getElement=id=>nodes.get(id), panel=getElement('objectDetailSurface'),handle=getElement('handle');
  panel.querySelector=selector=>selector==='[data-sheet-handle]'?handle:null;
  handle.dataset.sheetHandle=panel.id;
  const traversals=[],entries=[{page:'before-viewer'},{page:'viewer'}];
  let index=1, pending=0;
  const browser=Object.assign(fakeElement(),{innerHeight:800,innerWidth:500,location:{href:'https://viewer.test/'},
    matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),
    ResizeObserver:class {observe(){} disconnect(){}},
    history:{get state(){return entries[index];},
      back(){pending++;},
      pushState(state){entries.splice(++index,entries.length,state);},
      replaceState(state){entries[index]=state;}},
  });
  const document={body:fakeElement(),activeElement:null,documentElement:{clientWidth:500,clientHeight:800},
    defaultView:browser,getElementById:getElement,
    querySelector:()=>null};
  const globals={window:browser,document,HTMLElement:class {},getComputedStyle:()=>({height:'300px',minHeight:'68px',maxHeight:'700px'}),
    requestAnimationFrame:()=>1,cancelAnimationFrame(){}};
  const prior=Object.fromEntries(Object.keys(globals).map(key=>[key,globalThis[key]]));
  Object.assign(globalThis,globals);
  const surfaces=createWorkspaceSurfaces();
  t.after(()=>{surfaces.dispose();Object.assign(globalThis,prior);});
  surfaces.connect({platform:{$:getElement},surfaceFactories:{createSurfaceController},projectState:{state:{}},
    domains:{},mapHostView:{queueMapResize(){}},uiControlServices:{}});
  surfaces.initializeWorkspaceSurfaces();
  surfaces.bindMobileSheetSurface(panel);
  const traverse=()=>{
    while(pending){
      pending--;
      const state=entries[--index];traversals.push(state.page);browser.fire('popstate',{state});
    }
  };
  const resize=width=>{document.documentElement.clientWidth=width;browser.fire('resize');};
  surfaces.openSurface('details');
  handle.fire('pointerdown',{clientY:40,pointerId:1,button:0});
  handle.fire('pointermove',{clientY:220,pointerId:1});
  resize(1400);
  assert.equal(surfaces.layoutMode,'mobile');
  handle.fire('pointerup',{clientY:220,pointerId:1});
  t.mock.timers.tick(280);
  assert.equal(surfaces.layoutMode,'wide');
  traverse();
  assert.deepEqual(traversals,['viewer']);
  assert.equal(browser.history.state.__pandolabMobileSheet,undefined);

  resize(500);
  surfaces.openSurface('details');
  surfaces.closeSurface('details');
  surfaces.openSurface('search');
  assert.equal(browser.history.state.__pandolabMobileSheet,'details','Reopen waits for the in-flight popstate');
  traverse();
  assert.equal(surfaces.surfaceController.activeMobileSheet,'search');
  assert.equal(browser.history.state.__pandolabMobileSheet,'search');
  assert.equal(entries.length,3,'The reopened sheet replaces the forward entry');
  browser.history.back();
  traverse();
  assert.deepEqual(traversals,['viewer','viewer','viewer']);
  assert.equal(surfaces.surfaceController.activeMobileSheet,null);
});

test('repeated selection refresh reuses groups and buttons, preserving focus and live name changes',()=>{
  const ids=['objectDetailCloseBtn','objectDetailObjectName','objectDetailAffiliation','objectDetailFlag','objectDetailGroups','objectDetailInfoEmpty','objectDetailDescription',
    'objectDetailTabs','objectDetailTabInfo','objectDetailInfoPane',
    'objectDetailTabHistory','objectDetailHistoryPane','objectDetailCapitals','objectDetailCapitalHistory'];
  const nodes=new Map(ids.map(id=>[id,fakeElement(id)]));
  const selected=[],document={activeElement:null,getElementById:id=>nodes.get(id),createElement:tag=>fakeElement(tag),
    createElementNS:(_ns,tag)=>fakeElement(tag)};
  let view={parentName:'',affiliationType:'',children:[
    {id:'A',name:'가',affiliationType:'구성국'},{id:'B',name:'나',affiliationType:'구성국'},
  ]};
  const ui=createObjectDetailsPanel({document,surfaces:{openSurface:()=>true,closeSurface:()=>true},
    displayInfo:row=>({name:row.id}),relations:()=>view,selectObject:id=>selected.push(id)});
  const snapshot={projectGeneration:1,selection:{items:[ref('P')]}};
  try{
    ui.syncSelection(snapshot);
    const host=nodes.get('objectDetailGroups'),group=host.children[0],list=group.children[1];
    const first=list.children[0],second=list.children[1];
    document.activeElement=second;
    ui.syncSelection(snapshot);
    assert.equal(host.children[0],group,'Unchanged relation group preserves DOM identity');
    assert.equal(list.children[1],second,'Unchanged children preserve button identity');

    // Simulate focus being lost when a reordered DOM list detaches its children.
    const replace=list.replaceChildren;
    list.replaceChildren=function(...rows){if(this.children.includes(document.activeElement))document.activeElement=null;replace.call(this,...rows);};
    second.focus=()=>{document.activeElement=second;};
    view={...view,children:[
      {id:'B',name:'나 개명',affiliationType:'구성국'},
      {id:'A',name:'가',affiliationType:'구성국'},
      {id:'C',name:'다',affiliationType:'구성국'},
    ]};
    ui.syncSelection(snapshot);
    // Sorted display still reuses the original buttons, even after a name change.
    assert.equal(host.children[0],group);
    assert.equal(list.children[0],first);
    assert.equal(list.children[1],second);
    assert.equal(second.getAttribute('aria-label'),'나 개명');
    assert.equal(second.dataset.tooltip,'나 개명');
    assert.equal(document.activeElement,second);
    second.fire('click');assert.deepEqual(selected,['B']);

    ui.syncSelection({projectGeneration:1,selection:{items:[ref('Q')]}});
    const newGroup=host.children[0];
    assert.notEqual(newGroup,group);
    ui.syncSelection({projectGeneration:2,selection:{items:[ref('Q')]}});
    assert.notEqual(host.children[0],newGroup,'New project generations build a clean relation tree');
  }finally{ui.dispose();}
});

test('virtual windows bound mounted rows and preserve the final partial grid row',async()=>{
  const {objectListWindow}=await import('../../../src/ui/virtual-object-list.js');
  const top=objectListWindow(100000,{height:320,stride:40});
  assert.deepEqual(top,{start:0,end:12,before:0,after:(100000-12)*40});
  const middle=objectListWindow(100000,{scroll:400000,height:320,stride:40,columns:4});
  assert.ok(middle.end-middle.start<=64);assert.equal(middle.start%4,0);
  const end=objectListWindow(100001,{scroll:1000000,height:320,stride:40,columns:4});
  assert.equal(end.end,100001);assert.equal(end.after,0);
});

test('occupation details show only the concise administration relationship and preserve ordinary descriptions',()=>{
  const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,fakeElement(id));return nodes.get(id);};
  const createdPanels=[];
  get('objectDetailCapitals').before=node=>{createdPanels.push(node);node.remove=()=>{createdPanels.splice(createdPanels.indexOf(node),1);};};
  let view={administration:{phase:'wartime',kind:'군사행정청',occupier:{name:'오스트리아-헝가리'},occupierId:'AHU',occupierActive:true,owner:{name:'폴란드'},territorialOwnerId:'POL',ownerActive:false,referenceDate:'1915-01-01',regionalOwners:[]}};
  let info={name:'폴란드 군정총독부',formalName:'폴란드 군정 총독부',description:'오스트리아-헝가리군의 관리 지역'};
  const panel=createObjectDetailsPanel({document:{getElementById:get,createElement:fakeElement},surfaces:{openSurface(){return true;},closeSurface(){return true;}},displayInfo:()=>info,relations:()=>view});
  const select=id=>panel.syncSelection({projectGeneration:1,selection:{items:[ref(id)]}});
  select('LMG');
  assert.equal(get('objectDetailAffiliation').textContent,'오스트리아-헝가리의 군정총독부');
  assert.equal(get('objectDetailDescription').textContent,'');
  assert.equal(get('objectDetailDescription').hidden,true);
  assert.deepEqual(createdPanels,[]);
  view={administration:{phase:'wartime',kind:'민정청',occupier:{name:'독일'}}}; select('KKA');
  assert.equal(get('objectDetailAffiliation').textContent,'독일의 민정청');
  view={administration:{phase:'transition',kind:'점령지 이관 과도기',owner:{name:'유고슬라비아'}}}; select('YOT');
  assert.equal(get('objectDetailAffiliation').textContent,'점령지 이관 과도기');
  view={parentName:'영국',affiliationType:'식민지'};
  info={name:'지역',formalName:'지역 정식명칭',description:'영국의 관리 지역'};select('ordinary');
  assert.equal(get('objectDetailAffiliation').textContent,'영국의 식민지');
  assert.equal(get('objectDetailDescription').textContent,'영국의 관리 지역');
  assert.equal(get('objectDetailDescription').hidden,false);
  assert.deepEqual(createdPanels,[]);
  panel.dispose();
});

test('capital presentation distinguishes a temporary legislative seat from the legal capital',()=>{
  const berlin={role:'capital',name:'베를린',functions:[],fromDate:'1990-10-03',untilDateExclusive:'1999-09-07'};
  const bonn={role:'temporary',name:'본',functions:['legislative'],fromDate:'1990-10-03',untilDateExclusive:'1999-09-07'};
  const berlinLater={...berlin,functions:['legislative'],fromDate:'1999-09-07',untilDateExclusive:null};
  const data={status:'documented',periods:[berlin,bonn,berlinLater]};
  const before=capitalPresentation(data,'1999-08'),after=capitalPresentation(data,'1999-09');
  assert.deepEqual(before.current,[{label:'수도',value:'베를린'},{label:'의회 소재지',value:'본'}]);
  assert.deepEqual(after.current,[{label:'수도',value:'베를린'}]);
  assert.deepEqual(after.history,[]);
  assert.deepEqual(capitalPresentation({...data,periods:[{...bonn,functions:[]}]},'1999-08').current,
    [{label:'임시수도',value:'본'}]);
});

test('capital history shows only continuous and unambiguous transfers between different cities',()=>{
  const capital=(name,dates,extra={})=>({role:'capital',name,functions:[],...dates,...extra});
  const show=periods=>capitalPresentation({status:'documented',periods},'2002-12').history;
  const first=capital('나플리오',{fromYear:1829,untilDateExclusive:'1834-12-13'});
  const second=capital('아테네',{fromDate:'1834-12-13'});
  assert.deepEqual(show([second,first]),[{label:'1834-12-13',value:'나플리오에서 아테네로 천도함'}]);
  const former=capital('본',{fromYear:1949,untilYear:1999});
  const latter=capital('베를린',{fromYear:1999});
  assert.deepEqual(show([former,latter]),[{label:'1999',value:'본에서 베를린으로 천도함'}]);
  assert.deepEqual(show([first,capital('아테네',{fromDate:'1834-12-14'})]),[]);
  assert.deepEqual(show([first,second,capital('다른 도시',{fromYear:1831},{role:'joint'})]),[]);
  assert.deepEqual(show([first,capital('나플리오',{fromDate:'1834-12-13'})]),[]);
  assert.deepEqual(show([first,{...second,role:'temporary'}]),[]);
  const monthly=[capital('본',{fromYear:1949,untilMonthExclusive:'1999-09'}),
    capital('서울',{fromMonth:'1999-09'})];
  assert.deepEqual(show(monthly),[{label:'1999-09',value:'본에서 서울로 천도함'}]);
});

test('object details shows only the concise reviewed object description and clears it on selection change',()=>{
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,fakeElement(id));return nodes.get(id);};
 const panel=createObjectDetailsPanel({document:{getElementById:get,createElement:fakeElement},surfaces:{openSurface(){return true;},closeSurface(){return true;}},displayInfo:row=>({name:row.id,description:row.id==='BAT'?'영국 관리구역.':''}),relations:()=>({children:[]})});
 panel.syncSelection({projectGeneration:1,selection:{items:[ref('BAT')]}});
 assert.equal(get('objectDetailDescription').textContent,'영국 관리구역.');assert.equal(get('objectDetailDescription').hidden,false);assert.equal(get('objectDetailInfoEmpty').hidden,true);
 panel.syncSelection({projectGeneration:1,selection:{items:[ref('OTHER')]}});
 assert.equal(get('objectDetailDescription').textContent,'');assert.equal(get('objectDetailDescription').hidden,true);assert.equal(get('objectDetailInfoEmpty').hidden,false);panel.dispose();
});
