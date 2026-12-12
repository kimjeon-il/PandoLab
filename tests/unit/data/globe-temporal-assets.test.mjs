import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGlobeMesh } from '../../../src/rendering/globe-mesh.js';
import { combineGlobeCountryMeshes } from '../../../scripts/lib/globe-preview-assets.mjs';
import { globeVector } from '../../../src/rendering/globe-camera.js';
import * as globeAssets from '../../../scripts/lib/globe-preview-assets.mjs';

test('historical country layers reserve slots for changed shapes and retain unchanged base ranges', () => {
  const vertices=Float64Array.of(1,1,2,1,1,2),indices=Uint32Array.of(0,1,2);
  const shape=(id,version)=>({id,geometry:{id,version},vertices,indices});
  const base=combineGlobeCountryMeshes([shape('same',1),shape('changed',2),shape('removed',1)]);
  const changed=combineGlobeCountryMeshes([shape('changed',1)],{slotOffset:base.countrySlots.length});
  const added=combineGlobeCountryMeshes([shape('added',1)],{slotOffset:base.countrySlots.length+1});
  assert.deepEqual([...decodeGlobeMesh(changed.buffer).slots],[3,3,3]);
  assert.deepEqual([...decodeGlobeMesh(added.buffer).slots],[4,4,4]);
  assert.deepEqual([...decodeGlobeMesh(base.buffer).slots],[0,0,0,1,1,1,2,2,2]);
});

test('historical globe enumerates month-end changes including calendar era and unbounded intervals', () => {
  const lifetimes=[{validFrom:null,validTo:'-0001-12-31'}, {validFrom:'1900-01-20',validTo:'1900-02-27'},
    {validFrom:'2000',validTo:'+999999-12-31'}];
  const geometryBindings=[{validFrom:'2020-02-29',validTo:'2020-03'}];
  const parentRelations=[{validFrom:'1950-03',validTo:'1950-04'}];
  assert.deepEqual(globeAssets.globeHistoryMonths('2026-11',{lifetimes,geometryBindings,parentRelations}),
    ['-999999-01','0001-01','1900-01','1900-02','1950-03','1950-05','2000-01','2020-02','2020-04','2026-11']);
});

test('dated physical contexts reuse unchanged lake meshes while changing water identity', async () => {
  const calls=[];
  const load=async spec=>{calls.push(spec.url);return {bytes:spec.url};};
  const asset=(url,sha256=url)=>({url,sha256});
  const chunk=spec=>({spec,bounds:[-1,-1,-1,1,1,1]});
  const context=(identity,water,lake=asset('lake'))=>({identity,
    waters:[{id:'waterbody:lake',chunks:[chunk(water)]}],lakes:[{minZoom:2,chunks:[chunk(lake)]}]});
  const modern=asset('modern-water'),datedWater=asset('dated-water');
  const indexedWater=asset('modern-water-alias',modern.sha256);
  const assets=await createPhysicalFixture([
    context('current',modern),
    context('dated',datedWater,asset('lake-alias','lake')),
    context('indexed',indexedWater),
  ],{
    loadMesh:load,
  });
  const [current,dated,indexed]=await Promise.all([
    assets.prepare(assets.plan('current')),assets.prepare(assets.plan('dated')),assets.prepare(assets.plan('indexed')),
  ]);
  assert.equal(current.lakes[0].mesh,dated.lakes[0].mesh);
  assert.notEqual(current.waters[0].mesh,dated.waters[0].mesh);
  assert.equal(current.waters[0].mesh,indexed.waters[0].mesh);
  assert.equal(dated.waters[0].id,'waterbody:lake');
  assert.deepEqual(calls.sort(),['dated-water','lake','modern-water']);
  assert.equal(await assets.prepare(assets.plan('dated')),dated);
  const full = assets.plan('current',{lakesVisible:true});
  const hidden = assets.plan('current',{lakesVisible:false});
  assert.equal(assets.covers(full,hidden),true);
  assert.equal(assets.covers(hidden,full),false);
});

test('dated physical cache drops inactive contexts without releasing a shared active lake', async () => {
  const reads=[];
  const load=async spec=>{reads.push(spec.sha256);return {positions:new Float32Array(2)};};
  const chunk=sha256=>({spec:{sha256},bounds:[-1,-1,-1,1,1,1]});
  const context=identity=>({identity,waters:[{id:'water',chunks:[chunk(identity)]}],lakes:[{minZoom:2,chunks:[chunk('lake')]}]});
  const assets=await createPhysicalFixture([context('old'),context('current')],{loadMesh:load,byteBudget:16});
  assets.retain([assets.plan('old')]);
  const old=await assets.prepare(assets.plan('old'));
  assets.retain([assets.plan('current')]);
  const current=await assets.prepare(assets.plan('current'));
  assert.equal(old.lakes[0].mesh,current.lakes[0].mesh);
  assert.equal(assets.stats().contexts,1);
  assets.retain([assets.plan('old')]);
  const restored=await assets.prepare(assets.plan('old'));
  assert.equal(restored.lakes[0].mesh,current.lakes[0].mesh);
  assert.notEqual(restored.waters[0].mesh,old.waters[0].mesh);
  assert.deepEqual(reads,['old','lake','current','old']);
  assets.dispose();
});

test('physical plans defer hidden and higher-zoom lake packets',async()=>{
  const reads=[],load=async spec=>{reads.push(spec.sha256);return {positions:new Float32Array(2)};};
  const chunk=sha256=>({spec:{sha256},bounds:[-1,-1,-1,1,1,1]});
  const assets=await createPhysicalFixture([{identity:'world',
    waters:[{id:'sea',chunks:[chunk('sea')]}],
    lakes:[{minZoom:2,chunks:[chunk('large')]},{minZoom:5,chunks:[chunk('small')]}],
  }],{loadMesh:load});
  const low=assets.plan('world',{zoom:1});
  assets.retain([low]);
  const first=await assets.prepare(low);
  assert.deepEqual(reads,['sea']);assert.equal(first.lakes.length,0);
  const high=assets.plan('world',{zoom:4});
  assets.retain([low,high]);
  const next=await assets.prepare(high);
  assert.equal(next.waters[0].mesh,first.waters[0].mesh);
  assert.deepEqual(reads,['sea','large']);assert.equal(next.lakes.length,1);
  const hidden=assets.plan('world',{zoom:8,lakesVisible:false});
  assert.equal(hidden.key,low.key);assets.dispose();
});

test('historical view metadata restores exact ordered lists from bounded checkpoints',async()=>{
  const {encodeGlobeHistoricalViews,createGlobeHistoryIndex,encodeGlobeHistoryList,decodeGlobeHistoryList}=await import('../../../src/rendering/globe-history-index.js');
  const baseCount=80;
  const views=Array.from({length:70},(_,index)=>({
    slots:[...Array.from({length:79},(_,i)=>i),80+index],
    hiddenBorders:[index,index+1],borders:[100+index,5,8],
  }));
  const history=encodeGlobeHistoricalViews(views);
  assert.equal(history.stride,32);
  assert.equal(history.rows[0][1][0],0);
  assert.equal(history.rows[1][1][0],1);
  assert.equal(history.rows[32][1][0],0);
  assert.ok(JSON.stringify(history).length<JSON.stringify(views).length);
  const index=createGlobeHistoryIndex(history,baseCount);
  assert.equal(index.find(Array.from({length:80},(_,i)=>i)).view,null);
  for(const i of [69,32,1,60,33,0,48,22,51,41,5]){
    const found=index.find(views[i].slots);
    assert.deepEqual(found.slots,views[i].slots);
    assert.deepEqual(found.view.hiddenBorders,views[i].hiddenBorders);
    assert.deepEqual(found.view.borders,views[i].borders);
    assert.equal(found.key,'history:'+i);
  }
  assert.equal(index.find([999]),null);
  assert.ok(index.stats().decodedViews<=8);
  assert.deepEqual(decodeGlobeHistoryList([1,2,3],encodeGlobeHistoryList([1,2,3],[3,1,2])),[3,1,2]);
});

test('accepted temporal receipts resolve changed objects and dated labels without comparing unchanged rows',async()=>{
 const {createGlobeTemporalPresentation}=await import('../../../src/rendering/globe-temporal-presentation.js');
 const {rememberWorldViewChange}=await import('../../../src/document/world-view-change.js');
 const row=(id,properties)=>({id,properties:{entityKind:'general',...properties}});
 const parent=row('parent',{style:{color:'#123456'}});
 const child=row('child',{parentId:'parent',metadata:{nativeNames:[{text:'new',validFrom:'1901-02'}]}});
 const other=row('other',{}),first=[parent,child,other];
 const index=createGlobeTemporalPresentation();index.advance(first,'1901-01');
 const second=[row('parent',{style:{color:'#654321'}}),child,other];
 rememberWorldViewChange(first,second,[0]);
 assert.equal(index.matchesSource(first),true);
 const changed=index.advance(second,'1901-01',true);
 assert.equal(index.matchesSource(first),false);
 assert.equal(index.get('parent'),second[0]);
 assert.equal(changed.examined,1);
 assert.deepEqual([...changed.colorDirty].sort(),['child','parent']);
 assert.equal(changed.dated.size,0);
 const dated=index.advance(second,'1901-02');
 assert.equal(dated.examined,0);
 assert.equal(dated.colorDirty.size,0);
 assert.deepEqual([...dated.dated],['child']);
});

test('dated coast masks can change with the same territorial slots',async()=>{
 const {encodeGlobeHistoricalViews,createGlobeHistoryIndex}=await import('../../../src/rendering/globe-history-index.js');
 const history=encodeGlobeHistoricalViews([{slots:[0],hiddenBorders:[2],borders:[1]}]);
 const index=createGlobeHistoryIndex(history,1,{timeline:[['1900-01',0,'old'],['2000-01',-1,'current']]});
 assert.deepEqual(index.find([0],'1922-12').view.hiddenBorders,[2]);
 assert.equal(index.find([0],'2026-12').view,null);
 assert.equal(index.find([1],'1922-12'),null);
});

test('history prefetch neighbors use ordered transition dates rather than unique view ordering',async()=>{
 const {encodeGlobeHistoricalViews,createGlobeHistoryIndex,globeHistoryMonthKey}=await import('../../../src/rendering/globe-history-index.js');
 const history=encodeGlobeHistoricalViews([{slots:[1],hiddenBorders:[],borders:[]},{slots:[2],hiddenBorders:[],borders:[]}]);
 const index=createGlobeHistoryIndex(history,1,{physicalIdentities:['modern','old'],timeline:[
  ['-0001-12',0,1],['0001-01',1,1],['1801-01',0,0],['2026-11',-1,0],
 ]});
 assert.equal(globeHistoryMonthKey('0001-01')-globeHistoryMonthKey('-0001-12'),1);
 const neighbors=index.neighbors('1900-01',-1);
 assert.deepEqual(neighbors.map(row=>[row.month,row.territories.key,row.physicalIdentity]),[
  ['0001-01','history:1','old'],['2026-11','base','modern'],
 ]);
});

test('physical view plans only read visible exact water chunks',async()=>{
 const reads=[],load=async row=>{reads.push(row.sha256);return {positions:new Float32Array(1)};};
 const assets=await createPhysicalFixture([{identity:'world',waters:[{id:'sea',chunks:[
  {spec:{sha256:'near'},bounds:[.8,0,0,1,.1,.1]},{spec:{sha256:'far'},bounds:[-1,0,0,-.8,.1,.1]},
 ]}],lakes:[]}],{loadMesh:load});
 const near=assets.plan('world',{zoom:2,cull:box=>box[3]>0});
 assets.retain([near]);const prepared=await assets.prepare(near);
 assert.deepEqual(reads,['near']);assert.equal(prepared.waters[0].id,'sea');
 const far=assets.plan('world',{zoom:2,cull:box=>box[0]<0});
 assert.equal(assets.covers(near,far),false);
 assets.dispose();
});

test('physical catalog selects lake chunks through Cartesian coverage',async()=>{
 const near=[.8,0,0,1,.1,.1],far=[-1,0,0,-.8,.1,.1],chunk=(id,bounds)=>({spec:{sha256:id},bounds});
 const reads=[],load=async spec=>{reads.push(spec.sha256);return {points:new Float32Array(6)};};
 const assets=await createPhysicalFixture([{identity:'world',waters:[],lakes:[{minZoom:3,chunks:[chunk('lake-near',near),chunk('lake-far',far)]} ]}],{loadMesh:load});
 const cull=box=>box[3]>0,plan=assets.plan('world',{zoom:5,cull});
 assets.retain([plan]);const prepared=await assets.prepare(plan);
 assert.equal(prepared.lakes.length,1);
 assert.deepEqual(reads.sort(),['lake-near']);
 assets.dispose();
});


test('failed neighbor prefetch releases the same interval without overwriting a newer claim', async () => {
  const {createGlobeNeighborPrefetchKey} = await import('../../../src/rendering/globe-history-index.js');
  const key = createGlobeNeighborPrefetchKey(), first = key.claim('catalog');
  key.clear(first);
  assert.equal(key.has('catalog'),false);
  const second = key.claim('catalog');
  key.clear(first);
  key.complete(first,'wrong');
  assert.equal(key.has('catalog'),true);
  assert.equal(key.has('wrong'),false);
  key.complete(second,'interval-42');
  assert.equal(key.has('interval-42'),true);
  const next = key.claim('interval-43');
  key.clear(next);
  assert.equal(key.has('interval-43'),false);
  key.claim('interval-43');
  assert.equal(key.has('interval-43'),true);
});


test('unchanged dated shapes reuse the published padded coverage but reject changed identity and missing chunks', async () => {
  const {reuseGlobeTerritorialCoverage,reuseGlobePhysicalCoverage,globeChunkSetContains} = await import('../../../src/rendering/globe-view-mesh-assets.js');
  const row = key => ({key});
  const required = [row('country-a'),row('border-a')];
  const published = {context:'base|1|1',plan:[...required,row('margin')],parts:[{}]};
  const prepared = {context:published.context,plan:required,parts:[{}]};
  assert.equal(reuseGlobeTerritorialCoverage(published.context,required,published,prepared),published);
  assert.equal(reuseGlobeTerritorialCoverage('history:1|1|1',required,published),null);
  assert.equal(reuseGlobeTerritorialCoverage('base|1|0',required,published),null);
  assert.equal(reuseGlobeTerritorialCoverage(published.context,[row('new-border')],published),null);
  const target = {spec:{identity:'water-a'},waters:[row('water-a')],lakes:[row('lake-a')]};
  const physical = {plan:{...target,waters:[...target.waters,row('margin-water')]}};
  const covers = (have,need) => have.spec.identity===need.spec.identity&&
    ['waters','lakes'].every(key=>globeChunkSetContains(have[key],need[key]));
  assert.equal(reuseGlobePhysicalCoverage(target,covers,physical),physical);
  assert.equal(reuseGlobePhysicalCoverage({...target,spec:{identity:'water-b'}},covers,physical),null);
  assert.equal(reuseGlobePhysicalCoverage({...target,lakes:[row('new-lake')]},covers,physical),null);
});


test('base border chunks combine by cell and style while retaining owner slots and identity',async()=>{
 const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const border=(id,cell,slots,bounds)=>({cell,slots,bounds,spec:{sha256:id,compressedBytes:10,decodedBytes:24}});
 const borderChunks=[
  border('border-a','cell-a',[0],[-1,-1,-1,0,0,0]),
  border('border-b','cell-a',[1],[-.5,-1,-1,.2,0,0]),
  {...border('border-dash','cell-a',[2],[-.5,-1,-1,.2,0,0]),dashed:true},
  border('border-c','cell-b',[3],[0,-1,-1,1,0,0]),
 ];
 const assets=createGlobeTerritorialAssets({
  countryChunks:[],outlineChunks:[],borderGroupCount:4,
  borderChunks,
 },{
  baseSlots:[],cacheBudget:{historicalCpuBytes:1024*1024,borderBatchBytes:1024*1024},
  loadMesh:async()=>({}),loadStroke:async()=>({}),load:async()=>({}),slotCount:()=>4,
 });
 const {describeGlobeTerritorialChunks}=await import('../../../src/rendering/globe-spatial-catalog.js');
 const selection=assets.createSelection(Object.values(describeGlobeTerritorialChunks({countryChunks:[],outlineChunks:[],borderChunks},undefined)).flat());
 const rows=assets.plan(()=>true,()=>true,undefined,selection);
 assert.equal(rows.length,3);
 assert.deepEqual(rows.find(row=>row.dashed).slots,[2]);
 const grouped=rows.find(row=>row.sources);
 assert.equal(grouped.baseBorder,true);
 assert.deepEqual(grouped.slots,[0,1]);
 assert.equal(grouped.sources.length,2);
 assert.deepEqual(grouped.bounds,[-1,-1,-1,.2,0,0]);
 assets.dispose();
});


test('physical LOD plans retain zoom thresholds and never admit other geometry tiers', async () => {
  const reads=[];
  const variants=(id,extra={})=>[0,1,2].map(lod=>({lod,bounds:[-1,-1,-1,1,1,1],cell:'0:0:0',
    spec:{sha256:id+'-'+lod,decodedBytes:24},...extra}));
  const assets=await createPhysicalFixture([{identity:'world',waters:[{id:'sea',chunks:variants('sea')}],
    lakes:[{minZoom:4,chunks:variants('lake')}]}],{
    lodVersion:1,loadMesh:async spec=>{reads.push(spec.sha256);return {};},
  });
  const coarse=assets.plan('world',{zoom:3,lod:0}),fine=assets.plan('world',{zoom:6,lod:2});
  assert.ok(coarse.rows.every(row=>row.lod===0));
  assert.equal(coarse.lakes.length,0);
  assert.equal(fine.lakes.length,1);
  assert.equal(assets.covers(coarse,fine),false);
  assert.equal(assets.covers(fine,coarse),false);
  await assets.prepare(coarse);
  assert.deepEqual(reads.sort(),['sea-0']);
  assert.deepEqual(assets.plan('world',{zoom:6,lod:1}).lakes.map(row=>row.spec.sha256),['lake-1']);
  assets.dispose();
});

test('historical border and outline selections do not mix LODs or lose owner membership',async()=>{
  const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const variants=(id,slots=[])=>[0,1,2].map(lod=>({lod,slots,ownerSlots:slots,bounds:[-1,-1,-1,1,1,1],cell:'0:0:0',spec:{sha256:id+'-'+lod,decodedBytes:24}}));
  const assets=createGlobeTerritorialAssets({lodVersion:1,countryChunks:variants('base',[0]),borderChunks:variants('border',[0]),outlineChunks:variants('outline',[0])},{
    baseSlots:[{}],cacheBudget:{historicalCpuBytes:1024,borderBatchBytes:1024},loadMesh:async()=>({}),loadStroke:async()=>({}),load:async()=>({}),slotCount:()=>2,
  });
  const {describeGlobeTerritorialChunks}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const base=Object.values(describeGlobeTerritorialChunks({countryChunks:variants('base',[0]),borderChunks:variants('border',[0]),outlineChunks:variants('outline',[0])},1)).flat();
  const history=assets.createSelection(base,{lodVersion:1,historicalCountries:[{countryChunks:variants('historical',[1]),outlineChunks:variants('historical-outline',[1])}],
    historicalBorders:[{chunks:variants('historical-border')}]});
  const view={borders:[0]};
  for (const lod of [0,1,2]) {
    assert.ok(assets.plan(()=>true,()=>true,lod,history).every(row=>row.lod===lod));
    assert.deepEqual(assets.planHistoryBorders(view,()=>true,lod,history).map(row=>row.spec.sha256),['historical-border-'+lod]);
    assert.deepEqual(assets.outlineDescriptors(1,lod,history).map(row=>row.spec.sha256),['historical-outline-'+lod]);
  }
  assert.throws(()=>assets.createSelection(base,{historicalCountries:[],historicalBorders:[]}),/LOD version mismatch/);
  assets.dispose();
});

async function createPhysicalFixture(specs,options) {
 const {createGlobePhysicalAssets}=await import('../../../src/rendering/three-globe-physical.js');
 const {describeGlobePhysicalChunks}=await import('../../../src/rendering/globe-physical-catalog.js');
 const assets=createGlobePhysicalAssets(options),contexts=new Map();
 for(const spec of specs) {
  const roles=describeGlobePhysicalChunks(spec,options.lodVersion);
  contexts.set(spec.identity,assets.createDescriptor(spec,[...roles.water,...roles.lake]));
 }
 return {...assets,plan:(identity,options)=>assets.plan(contexts.get(identity),options)};
}


test('lossless stroke batches preserve cell and painter order and do not read remote cells',async()=>{
 const {batchGlobeStrokeDescriptors}=await import('../../../src/rendering/globe-stroke-batches.js');
 const {createGlobeChunkCatalog}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const row=(key,cell,bounds)=>({role:'border',kind:'stroke',lod:0,minZoom:2,cell,key,bounds,slots:[0],
   spec:{sha256:key,decodedBytes:100,compressedBytes:20}});
 const rows=[row('a','0:0:0',[-1,-.1,0,-.8,.1,.1]),row('b','0:0:0',[-.9,-.1,0,-.7,.1,.1]),
   row('c','3:0:0',[.7,-.1,0,1,.1,.1]),row('d','3:0:0',[.8,-.1,0,1,.1,.1]),
   row('unknown',undefined,[-.2,-.1,0,.2,.1,.1])];
 const batches=batchGlobeStrokeDescriptors(rows,{prefix:'border',byteBudget:1000,maxSources:32});
 assert.deepEqual(batches.map(row=>(row.sources??[row]).map(source=>source.key)),[['a','b'],['c','d'],['unknown']]);
 const catalog=createGlobeChunkCatalog(batches);
 assert.deepEqual(catalog.select(bounds=>bounds[3]>.5,()=>true,0).flatMap(row=>row.sources??[row]).map(row=>row.key),['c','d']);
 const ungrouped=batchGlobeStrokeDescriptors(rows,{byteBudget:150});
 assert.deepEqual(ungrouped.map(row=>row.key),rows.map(row=>row.key));
});

test('historical border batches retain each historical owner and do not merge distant cells',async()=>{
 const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const {renderCacheBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const assets=createGlobeTerritorialAssets({lodVersion:1},{baseSlots:[],cacheBudget:renderCacheBudget(8),
  loadMesh:async()=>({}),loadStroke:async()=>({})});
 const historicalBorders=[0,1].map(owner=>({chunks:[0,1,2].flatMap(lod=>[0,1,2].map(part=>({
  role:'border',kind:'stroke',lod,cell:part===2?'3:0:0':'0:0:0',bounds:part===2?[.7,0,0,1,.2,.2]:[-1,0,0,-.7,.2,.2],first:part*10,end:(part+1)*10,
  spec:{sha256:'border-'+owner+'-'+lod+'-'+part,decodedBytes:240,compressedBytes:80},
 })))}));
 const selection=assets.createSelection([],{lodVersion:1,historicalCountries:[],historicalBorders});
 const view={borders:[0,1]},plan=assets.planHistoryBorders(view,()=>true,0,selection);
 assert.equal(plan.length,4);
 assert.ok(plan.every(row=>!row.sources||row.sources.every(source=>source.historyBorder===row.historyBorder&&source.cell===row.cell)));
 assert.deepEqual(plan.flatMap(row=>row.sources??[row]).map(row=>row.historyBorder),[0,0,0,1,1,1]);
 const local=assets.planHistoryBorders(view,bounds=>bounds[3]>.5,0,selection);
 assert.deepEqual(local.map(row=>row.historyBorder),[0,1]);
 assets.dispose();
});

test('base borders retain all owner groups without runtime coordinate aggregation',async()=>{
 const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
 const {renderCacheBudget}=await import('../../../src/rendering/render-cache-budget.js');
 const rows=Array.from({length:70},(_,i)=>({role:'border',kind:'stroke',baseBorder:true,lod:0,
  key:'border-'+i,cell:'0:0:0',slots:[i%4],bounds:[-.8,-.1,-.1,-.6,.1,.1],first:0,end:320,
  spec:{sha256:'border-'+i,decodedBytes:320*24,compressedBytes:128}}));
 const assets=createGlobeTerritorialAssets({lodVersion:1},{baseSlots:[],cacheBudget:renderCacheBudget(8),loadMesh:async()=>({}),loadStroke:async()=>({})});
 const plan=assets.plan(()=>true,()=>true,0,assets.createSelection(rows));
 assert.deepEqual(plan.flatMap(row=>row.sources??[row]).map(row=>row.key),rows.map(row=>row.key));
 assert.ok(plan.every(row=>!row.sources||row.sources.length<=64));
 assets.dispose();
});

test('neutral land is visibly prepared in the same physical frame without lake visibility',async()=>{
 const {createGlobePhysicalAssets}=await import('../../../src/rendering/three-globe-physical.js');
 const assets=createGlobePhysicalAssets({loadMesh:async()=>({}),byteBudget:1e6});
 const spec={identity:'modern',waters:[]};
 const row={role:'land',kind:'mesh',lod:0,key:'gray',bounds:[-1,-1,-1,1,1,1],id:'land',spec:{sha256:'gray',decodedBytes:24,compressedBytes:16}};
 const plan=assets.plan(assets.createDescriptor(spec,[row]),{lod:0,lakesVisible:false});
 assert.deepEqual(plan.rows.map(x=>x.key),['gray']);
 const prepared=await assets.prepare(plan);
 assert.equal(prepared.lands.length,1);
 assert.equal(prepared.waters.length,0);
 assert.equal(assets.covers(prepared.plan,plan),true);
 assets.dispose();
});

test('neutral land defaults to modern coastline and supports a bounded replacement',async()=>{
 const {neutralLandAsset,physicalSceneContextKey}=await import('../../../src/data/physical-land-patch.js');
 const modern={sha256:'modern'},old={sha256:'old'},period={validFrom:'1900-01-01',validTo:'1910-12-31',asset:old};
 assert.equal(neutralLandAsset(modern,[],'1801-01'),modern);
 assert.equal(neutralLandAsset(modern,[period],'1910-12'),old);
 assert.equal(neutralLandAsset(modern,[period],'1911-01'),modern);
 assert.notEqual(physicalSceneContextKey('[]',old),physicalSceneContextKey('[]',modern));
 assert.throws(()=>neutralLandAsset(modern,[period,period],'1905-01'),/Overlapping/);
});
