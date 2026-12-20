import test from 'node:test';
import assert from 'node:assert/strict';
import {buildGlobeSpatialIndex,prepareGlobeSpatialPacket} from '../../../src/rendering/globe-spatial-partition.js';
import { combineGlobeCountryMeshes } from '../../../scripts/lib/globe-packet-geometry.mjs';
import { createGlobeCamera } from '../../../src/rendering/globe-camera.js';
import { decodeGlobeMesh } from '../../../src/rendering/globe-mesh.js';
import {globeRayIntersectsBounds,createGlobePacketIndex,pickGlobeSlotsCooperative} from '../../../src/rendering/globe-picking.js';
import { createObjectPicking } from '../../../src/map/object-picking.js';
import { normalizeObjectRef } from '../../../src/document/object-ref-identity.js';

test('country and subunit label keys resolve to canonical entities across document changes',async()=>{
 const {createTerritorialScopeResolver}=await import('../../../src/document/territorial-scope.js');
 const {builtinSubunitId}=await import('../../../src/document/territorial-display-identity.js');
 const childId=builtinSubunitId('GUF');
 const general=id=>({id,properties:{entityKind:'general'}});
 const child={id:childId,properties:{entityKind:'general',parentId:'FRA',metadata:{builtinSubunit:{sourceCountryId:'GUF'}}}};
 let entities=[general('FRA'),child];
 const scope=createTerritorialScopeResolver({entityRepository:{list:()=>entities,get:id=>entities.find(row=>row.id===id)}});
 assert.equal(scope.labelReferences().get('GUF').id,childId);
 entities=[...entities,general('GUF')];
 const refs=scope.labelReferences();
 assert.equal(refs.get('GUF').id,'GUF');
 assert.equal(refs.get('territorial:entity:'+childId).id,childId);
});

test('picking returns overlapping visible slots, excludes the far side and skips a hidden slot', async () => {
  const row = (id, lon) => ({ id, geometry: { id, version: 1 },
    vertices: Float64Array.of(lon - 1, -1, lon + 1, -1, lon, 1), indices: Uint32Array.of(0, 1, 2) });
  const { buffer } = combineGlobeCountryMeshes([row('first', 179.9), row('second', 179.9), row('far', 0)]);
  const mesh = decodeGlobeMesh(buffer);
  const grid=buildGlobeSpatialIndex(mesh);
  const camera = createGlobeCamera({ center: [179.9, 0], zoom: 3 }, { width: 800, height: 600 });
  assert.deepEqual(await pickGlobeSlotsCooperative(mesh, grid, camera.worldRay([400, 300])), [1, 0]);
  assert.deepEqual(await pickGlobeSlotsCooperative(mesh, grid, camera.worldRay([400, 300]), slot => slot !== 1), [0]);
  assert.deepEqual(await pickGlobeSlotsCooperative(mesh, grid, camera.worldRay([0, 0])), []);
});

test('wartime administration takes its owner hit only during the recorded interval',async()=>{
  const state={timelineCursor:'1917-03'};
  const hits=['owner','admin'].map(id=>normalizeObjectRef({domain:'territorial',type:'entity',id}));
  const metadata={occupationHistory:[{phase:'wartime',territorialOwnerId:'owner',validFrom:'1917-03-01',validTo:'1917-03-31'}]};
  const picking=createObjectPicking();
  picking.connect({projectState:{state},selectionServices:{normalizeObjectRef},objectOperations:{objectRefVisible:Boolean},
    rendering:{mapRenderer:{queryObjectRefs:async()=>hits}},renderScene:{OVERLAY_GROUPS:['objects']},
    territorialModel:{entityRepository:{get:id=>({id,properties:{entityKind:'general',metadata:id==='admin'?metadata:{}}}),ancestors:()=>[]}}});
  assert.deepEqual((await picking.selectableObjectsAt()).map(ref=>ref.id),['admin']);
  state.timelineCursor='1917-04';
  assert.equal((await picking.selectableObjectsAt()).length,2);
});

test('the overlapping-object chooser publishes temporary candidates and clears them on close', async t => {
  const originalDocument=globalThis.document;
  const node=tag=>({tag,dataset:{},attributes:{},children:[],setAttribute(k,v){this.attributes[k]=v;},
    append(...children){this.children.push(...children);},appendChild(child){this.append(child);},addEventListener(){}});
  globalThis.document={createElement:node,createElementNS:(_,tag)=>node(tag)};
  t.after(()=>{globalThis.document=originalDocument;});
  const chooser={classList:{add(){},remove(){}},removeAttribute(){}};
  let buttons;
  const elements={objectChooser:chooser,objectChooserList:{replaceChildren(...rows){buttons=rows;}}};
  const refs=['child','other','parent','grandchild'].map(id=>normalizeObjectRef({domain:'territorial',type:'entity',id}));
  const chains={child:['parent'],grandchild:['child','parent'],parent:[],other:[]};
  const entity=id=>({id,properties:{parentId:chains[id]?.[0]}});
  const picking=createObjectPicking();
  let invalidations=0;
  picking.connect({
    selectionServices:{normalizeObjectRef},platform:{$:id=>elements[id]},surfaces:{isMobile:()=>false},
    objectOperations:{objectRefVisible:Boolean,objectDisplayInfo:ref=>({name:ref.id,type:'객체',detail:'보조 설명',flagUrl:ref.id==='parent'?'/flag.svg':''})},
    mapView:{screenToGeo:()=>[0,0]},mapLayout:{viewRevision:0},
    renderScene:{OVERLAY_GROUPS:[]},projectState:{state:{}},
    territorialModel:{entityRepository:{ancestors:id=>chains[id].map(entity),get:entity}},
    domains:{projectDomain:{getGeneration:()=>0},selectionDomain:{has:()=>false}},
    rendering:{mapRenderer:{queryObjectRefs:()=>refs},selectionPerformanceMetrics:{},invalidateChooserHighlight:()=>invalidations++},
  });
  assert.deepEqual((await picking.selectableObjectsAt([20,20],[0,0])).map(ref=>ref.id),['grandchild','child','other','parent']);
  assert.equal(await picking.handleObjectSelectionAt([20,20],{sourceEvent:{}}),true);
  assert.deepEqual(picking.highlightCandidates().map(ref=>ref.id),['parent','child','grandchild','other']);
  assert.deepEqual(buttons.map(button=>button.children.map(child=>child.tag)),[['img','span'],['svg','span'],['svg','span'],['svg','span']]);
  assert.equal(buttons[0].children[0].src,'/flag.svg');
  assert.deepEqual(buttons.map(button=>button.children[1].textContent),['parent','child','grandchild','other']);
  assert.equal(invalidations,1);
  picking.closeObjectChooser();
  assert.deepEqual(picking.highlightCandidates(),[]);
  assert.equal(invalidations,2);
});

test('packet hierarchy excludes disjoint packet bounds and preserves exact ray hits', async () => {
  const row=(id,lon)=>({id,geometry:{id,version:1},
    vertices:Float64Array.of(lon-1,-1,lon+1,-1,lon,1),indices:Uint32Array.of(0,1,2)});
  const near=decodeGlobeMesh(combineGlobeCountryMeshes([row('near',179.9)]).buffer);
  const far=decodeGlobeMesh(combineGlobeCountryMeshes([row('far',0)]).buffer);
  const camera=createGlobeCamera({center:[179.9,0],zoom:5},{width:800,height:600});
  const ray=camera.worldRay([400,300]);
  const nearIndex=buildGlobeSpatialIndex(near),farIndex=buildGlobeSpatialIndex(far);
  const index=createGlobePacketIndex([{mesh:near,index:nearIndex},{mesh:far,index:farIndex}],row=>row.index.rootBounds);
  const matches=index.query(bounds=>globeRayIntersectsBounds(ray,bounds));
  assert.equal(matches.length,1);assert.equal(matches[0].mesh,near);
  assert.deepEqual(await pickGlobeSlotsCooperative(near,nearIndex,ray),[0]);
});


test('cooperative picking yields to input and cancels a superseded query',async()=>{
 const {createGlobePickBudget,pickGlobeSlotsCooperative}=await import('../../../src/rendering/globe-picking.js');
 const row={id:'near',geometry:{id:'near',version:1},vertices:Float64Array.of(-1,-1,1,-1,0,1),indices:Uint32Array.of(0,1,2)};
 const mesh=decodeGlobeMesh(combineGlobeCountryMeshes([row]).buffer),index=buildGlobeSpatialIndex(mesh);
 const camera=createGlobeCamera({center:[0,0],zoom:5},{width:800,height:600}),ray=camera.worldRay([400,300]);
 const controller=new AbortController();
 const budget=createGlobePickBudget({signal:controller.signal,sliceMs:0,quantum:1,yieldTask:()=>{controller.abort();return Promise.resolve();}});
 await assert.rejects(pickGlobeSlotsCooperative(mesh,index,ray,undefined,{budget}),{name:'AbortError'});
});

test('active physical water is pickable independently of the optional lake catalog',async()=>{
 const {createHydroSettings}=await import('../../../src/ui/physical-settings.js');
 const {HYDRO_LAYER_META}=await import('../../../src/data/physical-source-configuration.js');
 const settings=createHydroSettings(),id='waterbody:caspian';
 const state={layerVisibility:{lakes:true},physicalSettings:{hydroLayers:{}},itemVisibility:{hydro:{}},hydroFeatures:[]};
 let active=true;
 settings.connect({projectState:{state},hydroPresentation:{HYDRO_LAYER_META},
  physicalResources:{isHydroObjectActive:()=>active}});
 const water={id,properties:{category:'lake',physical_water:true,pandolab_id:id}};
 assert.equal(settings.isHydroFeatureVisible(water),true);
 assert.equal(settings.isHydroFeatureVisible({id,properties:{category:'lake'}}),false);
 active=false;
 assert.equal(settings.isHydroFeatureVisible(water),false);
 active=true;
 state.itemVisibility.hydro[id]=false;
 assert.equal(settings.isHydroFeatureVisible(water),false);
});

test('accepted-frame picking admits lake identities and discards superseded asynchronous hits',async()=>{
 const {createGlobeObjectQuery,createGlobePickSnapshotBuilder}=await import('../../../src/rendering/globe-object-query.js');
 const camera=createGlobeCamera({center:[0,0],zoom:12},{width:800,height:600});
 const empty=createGlobePacketIndex([],()=>null);
 const polygon={id:'lake',geometry:{id:'lake',version:1},
  vertices:Float64Array.of(-0.1,-0.1,0.1,-0.1,0,0.1),indices:Uint32Array.of(0,1,2)};
 const mesh=prepareGlobeSpatialPacket(decodeGlobeMesh(combineGlobeCountryMeshes([polygon]).buffer));
 const fill={key:'fill',role:'country',mesh:{packet:mesh},minZoom:0};
 const lakes=[fill],waters=[];
 const physical={spec:{identity:'physical-fixture'},lakes,waters};
 const country=normalizeObjectRef({domain:'territorial',type:'entity',id:'country'});
 const build=createGlobePickSnapshotBuilder();
 const draw={camera,pickTerritoryPlan:[fill],basePrepared:{parts:[fill]},pickPhysicalPlan:{lakes,waters},physical,
  labelHit:()=>null,lakesVisible:true,visibleSlots:new Set([0]),
  generation:1,contextRevision:0,month:'2026-11',territories:{key:'base'},viewport:{width:800,height:600},hydroVisibilityKey:'all'};
 let sample=build(null,draw,false);
 const feature={id:'lake:fixture',properties:{category:'lake'},__awBounds:[-.1,-.1,.1,.1]};
 let hold=null,started=null,completed=0,published=[];
 const query=createGlobeObjectQuery({
  getAcceptedPick:()=>sample,canPickFrame:()=>true,cancelNeighborPrefetch(){},
  startRequest:()=>new AbortController(),finishRequest(){completed++;},refs:[country],
  async hydroFeaturesForSlots(slots,water){assert.deepEqual([...slots],[0]);assert.deepEqual(water,[]);return [feature];},
  isHydroFeatureVisible:()=>true,hydroFeatureById:()=>null,
  async admitHydroFeatures(rows,{isCurrent}){
   assert.deepEqual(rows,[feature]);
   if(hold){started.resolve();await hold.promise;}
   if(isCurrent())published.push(...rows.map(row=>row.id));
  },
 });
 const point=camera.projectVisibleCoordinate([0,0]);
 const refs=await query.queryObjectRefs(point,{includeLabels:false});
 assert.deepEqual(refs.map(row=>[row.domain,row.id]),[['hydro',feature.id]]);
 assert.deepEqual(published,[feature.id]);
 const lakeSample=sample;
 sample={...sample,lakeIndex:empty,lakesVisible:false};
 assert.deepEqual(await query.queryObjectRefs(point,{includeLabels:false}),[country]);
 assert.deepEqual(await query.queryObjectRefs(point,{includeHydro:false,includeLabels:false}),[country]);
 sample=lakeSample;
 hold=Promise.withResolvers();started=Promise.withResolvers();
 const refreshing=query.queryObjectRefs(point,{includeLabels:false});
 await started.promise;
 sample=build(sample,{...draw,labelHit:()=>null},false);
 hold.resolve();
 assert.deepEqual((await refreshing).map(row=>row.id),[feature.id]);
 assert.deepEqual(published,[feature.id,feature.id]);
 for(const change of [
  {month:'1923-11'}, {generation:2}, {hydroVisibilityKey:'hidden'},
  {camera:createGlobeCamera({center:[1,0],zoom:12},{width:800,height:600})},
 ]){
  const accepted=sample;
  hold=Promise.withResolvers();started=Promise.withResolvers();
  const stale=query.queryObjectRefs(point,{includeLabels:false});
  const rejected=assert.rejects(stale,{name:'AbortError'});
  await started.promise;sample={...sample,...change};hold.resolve();await rejected;
  sample=accepted;
 }
 assert.deepEqual(published,[feature.id,feature.id]);assert.equal(completed,8);
});


test('hover fill coverage ignores optional margins and label refreshes', async () => {
  const {reconcileGlobeFillPickIndex, sameGlobeHoverScene, createGlobeObjectQuery} = await import('../../../src/rendering/globe-object-query.js');
  const {createGlobePacketIndex} = await import('../../../src/rendering/globe-picking.js');
  const row = key => ({key, mesh:{packet:{spatialBounds:[-1,-1,-1,1,1,1]}}});
  const country = row('country'), margin = row('margin');
  const required = [country], first = reconcileGlobeFillPickIndex(null, required, [country]);
  const refreshed = reconcileGlobeFillPickIndex(first, [country], [country,margin]);
  assert.equal(refreshed.index,first.index);
  const changed = reconcileGlobeFillPickIndex(first, [country,margin], [country,margin]);
  assert.notEqual(changed.index,first.index);
  const empty = createGlobePacketIndex([],()=>null), camera = createGlobeCamera({center:[0,0],zoom:5},{width:800,height:600});
  let gate = Promise.withResolvers(), started = Promise.withResolvers();
  const delayedIndex = {async queryCooperative(){started.resolve(); await gate.promise; return [];}};
  let sample = {generation:1,contextRevision:0,month:'2026-11',camera,viewport:{width:800,height:600},
    visibleSlots:new Set(),lakesVisible:true,countryIndex:empty,waterIndex:delayedIndex,lakeIndex:empty,
    labelHit:()=>null};
  const query = createGlobeObjectQuery({getAcceptedPick:()=>sample,canPickFrame:()=>true,cancelNeighborPrefetch(){},
    startRequest:()=>new AbortController(),finishRequest(){},refs:[]});
  const original = sample, point = [400,300];
  const pending = query.queryObjectRefs(point,{includeHydro:false,includeLabels:false});
  await started.promise;
  sample = {...sample,labelHit:()=>({id:'label'}),hydroVisibilityKey:'updated'};
  assert.equal(sameGlobeHoverScene(original,sample),true);
  gate.resolve(); assert.deepEqual(await pending,[]);
  gate = Promise.withResolvers(); started = Promise.withResolvers();
  const obsolete = query.queryObjectRefs(point,{includeHydro:false,includeLabels:false});
  const rejected = assert.rejects(obsolete,{name:'AbortError'});
  await started.promise;
  sample = {...sample,countryIndex:changed.index}; gate.resolve(); await rejected;
  const parent={domain:'territorial',type:'entity',id:'union'};
  sample={...sample,labelHit:()=>parent};
  assert.deepEqual(await query.queryObjectRefs(point,{includeHydro:false,includeLabels:false}),[parent]);
});


test('pick indexes build on demand and are not reused after backing packets change',async()=>{
  const {lazyGlobePickIndex,reconcileGlobeFillPickIndex}=await import('../../../src/rendering/globe-object-query.js');
  let builds=0;
  const lazy=lazyGlobePickIndex(()=>{builds++;return createGlobePacketIndex([],()=>null);});
  assert.equal(builds,0);assert.deepEqual(lazy.query(()=>true),[]);
  assert.deepEqual(lazy.query(()=>true),[]);assert.equal(builds,1);
  const row=()=>({key:'same',mesh:{packet:{spatialBounds:[-1,-1,-1,1,1,1]}}});
  const a=row(),b=row(),required=[a];
  const first=reconcileGlobeFillPickIndex(null,required,[a]);
  const next=reconcileGlobeFillPickIndex(first,required,[b]);
  assert.notEqual(next.index,first.index);
  assert.equal(next.index.query(()=>true)[0],b);
  const other={...b,historySlot:1};
  const scoped=reconcileGlobeFillPickIndex(next,required,[a,other]);
  assert.equal(scoped.index.query(()=>true)[0],a);
});
