import test from 'node:test';
import assert from 'node:assert/strict';
import {decodePlaceTile} from '../../../src/data/place-codec.js';
import {buildPlaceSpatialPartition} from '../../../tools/build/place-spatial-partition.mjs';
import {buildReleaseLifetimes, projectReviewedPlace, serializePlaceLifetimes, validateRuntimeApproval} from '../../../tools/build/build-place-runtime.mjs';
import {indexPlaceUrbanLifetimes, placeUrbanLabelActiveAtMonth} from '../../../src/data/place-lifetime-policy.js';
import {generateApprovedPlaceDisplayRanks} from '../../../tools/build/place-display-rank.mjs';
import {createTerritorialLabels} from '../../../src/rendering/territorial-labels.js';
import {automaticLabelSettings, bufferedPlaceBounds, labelKey} from '../../../src/rendering/label-layout.js';

test('city window drops distant candidates after zooming from Europe to Paris',()=>{
 const europe=bufferedPlaceBounds([-10,35,40,60]);
 const paris=[0,47,5,51];
 assert.deepEqual(bufferedPlaceBounds(paris,europe),bufferedPlaceBounds(paris));
 assert.equal(bufferedPlaceBounds([-9,36,39,59],europe),europe);
});

test('a pan inside the loaded city window admits a newly visible city without rebuilding candidates', async t => {
 let currentBounds=[-10,-4,10,4], settingsReads=0, viewportRequests=0;
 let finishRequest;
 t.mock.method(globalThis,'fetch',() => {viewportRequests++; return new Promise(resolve=>{finishRequest=resolve;});});
 const candidates=Array.from({length:256},(_,i)=>({id:`priority-${i}`,kind:'city',name:'City '+i,coordinates:[-12,0]}));
 const target={id:'newly-visible',kind:'town',name:'Newly visible',coordinates:[12,0],minZoom:5};
 const labels=createTerritorialLabels(), state={size:{width:600,height:400},projection:'globe',timelineCursor:null,
  labels:[...candidates,target],labelSettings:{},layerVisibility:{labels:true},mapMoving:true};
 labels.connect({projectState:{state},mapHostView:{projectionViewSnapshot:()=>({geographicBounds:currentBounds,zoom:5})},
  territorialModel:{entityRepository:{list:()=>[]}},
  domains:{selectionDomain:{snapshot:()=>({selection:{items:[]}})},projectDomain:{admitSelectionCatalog(){}},renderingDomain:{invalidateLabels(){}}},
  preferences:{userPreferences:{labels:{place:{showNativeNames:false}}}},
  rendering:{mapRenderer:{labelZoomVisibility:()=>({places:true})}},platform:{runtimeAssetUrl:path=>new URL(path,'https://fixture.invalid/assets/')},
  feedback:{reportOperationError(){}},labelPresentation:{labelKey,automaticLabelSettings(...args){settingsReads++;return automaticLabelSettings(...args);}},
 });
 labels.initializePlaceRuntime();labels.setProjectSource('builtin');
 const pending=labels.preparePlaces();
 try {
  const first=labels.placeLabelCandidates({zoom:5,geographicBounds:currentBounds,limit:256});
  assert.equal(first.rows.length,256);
  assert.ok(!first.rows.some(row=>row.source===target));
  currentBounds=[-7,-4,13,4];
  assert.equal(labels.preparePlaces(),pending);
  const visible=labels.placeLabelCandidates({zoom:5,geographicBounds:currentBounds,limit:256,reuseViewport:true});
  assert.equal(visible.rows[0].source,target);
  assert.equal(settingsReads,257);
  assert.equal(viewportRequests,1);
  assert.equal(labels.placeLabelCandidates({zoom:5,geographicBounds:[...currentBounds],limit:256,reuseViewport:true}),visible);
  // Both groups still fit, but visible and standby now exchange positions.
  const reverse=labels.placeLabelCandidates({zoom:5,geographicBounds:[-13,-4,7,4],limit:256,reuseViewport:true});
  assert.equal(reverse,visible);
  assert.equal(labels.placeLabelCandidates({zoom:5,geographicBounds:[-10,-4,10,4],limit:256,reuseViewport:true}).rows.length,256);
  const below=labels.placeLabelCandidates({zoom:4.99,geographicBounds:currentBounds,limit:256,reuseViewport:true});
  assert.equal(below.count,256);
  assert.ok(!below.rows.some(row=>row.source===target));
  const restored=labels.placeLabelCandidates({zoom:5,geographicBounds:currentBounds,limit:256,reuseViewport:true});
  assert.equal(restored.count,257);
  assert.equal(restored.rows[0],visible.rows[0]);
  assert.equal(settingsReads,257);
 } finally {labels.disposePlaces();finishRequest(new Response('',{status:410}));await pending;}
});

test('the verified city release publishes all generated files and matches the exact approved identities', async () => {
 const {placeReleasePaths, verifyPlaceReleaseApproval}=await import('../../../tools/build/build-place-runtime.mjs');
 const approvals=Buffer.from('{"schema":"pando-place-runtime-approval-v1","approvedSourceIds":[41,"Q42"]}\n');
 const {createHash}=await import('node:crypto');
 const catalog={approval:{sha256:createHash('sha256').update(approvals).digest('hex'),approvedIds:2},records:[{sourceId:'41'},{sourceId:'Q42'}]};
 const manifest={shards:{a:{url:'places-v1.bin'},b:{url:'places-v1-001.bin'}},
  displayRanking:{approvedCount:2,entries:{41:{},Q42:{}}},spatialPartition:{sourceRecordCount:2,shards:2}};
 assert.deepEqual(placeReleasePaths(manifest),[
  'assets/data/places/reviewed-records-v1.json','assets/data/places/urban-lifetimes-v1.json',
  'assets/data/places/places-v1.bin','assets/data/places/places-v1-001.bin','assets/data/places/manifest.json',
 ]);
 assert.doesNotThrow(()=>verifyPlaceReleaseApproval(catalog,manifest,approvals));
 assert.throws(()=>verifyPlaceReleaseApproval(catalog,{...manifest,displayRanking:{approvedCount:2,entries:{41:{},Q50:{}}}},approvals),/approval/i);
});

test('a present-day district can appear only during its former independent city lifetime', () => {
 const sourceUrl = 'https://example.org/municipal-archive';
 const record = {geonameId:41, featureClass:'P', featureCode:'PPLX',
  researchDifficulty:'B', reviewStatus:'verified-historical-city',
  displayTimeline:[{fromYear:1880, nameNative:'Burg', sourceUrl}],
  temporalEligibility:{activeIntervals:[{fromYear:1880}], sourceUrl}};
 assert.throws(() => validateRuntimeApproval(record, 34), /closed historical city/);
 record.temporalEligibility.activeIntervals[0].untilDateExclusive = '1938-04-01';
 assert.doesNotThrow(() => validateRuntimeApproval(record, 34));
});

test('reviewed modern coverage admits a city only from the observed month', () => {
 const reviewFile='reports/places/tier1-major-cities-batch26-europe.json';
 const source='https://ungegn.un.org/dashboard/cities/details?id=90';
 const row={geonameId:901,featureClass:'P',featureCode:'PPL',latitude:51,longitude:5,
  defaultDisplayNameKo:'도시',defaultDisplayNameNative:'Ville',
  reviewStatus:'modern-city-source-reviewed',
  modernCoverage:{identitySource:source,nameSource:source,observedMonth:'2025-06'},
  temporalEligibility:{activeIntervals:[{fromMonth:'2025-06'}]}};
 assert.doesNotThrow(()=>validateRuntimeApproval(row,26));
 assert.throws(()=>validateRuntimeApproval({...row,temporalEligibility:{activeIntervals:[{fromYear:1801}]}},26),/coverage/i);
 const record=projectReviewedPlace(row,reviewFile,'source-reviewed');
 const baseline={schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,sourceReviewRevision:'b'.repeat(40),entries:[]};
 const catalog={records:[record],reviewBatches:[{file:reviewFile,sourceBlobSha:'a'.repeat(40)}]};
 const lifetime=buildReleaseLifetimes(catalog,baseline);
 const compact=JSON.parse(serializePlaceLifetimes(lifetime,catalog));
 assert.equal(compact.entries[0].sourceUrl,undefined);
 assert.equal(compact.entries[0].sourceReviewBlobSha,undefined);
 assert.deepEqual(buildReleaseLifetimes(catalog,compact),lifetime);
 const independent={...lifetime.entries[0],sourceReviewFile:'reports/places/territorial-capitals-v1.json'};
 assert.deepEqual(JSON.parse(serializePlaceLifetimes({...baseline,entries:[independent]},catalog)).entries,[independent]);
 const index=indexPlaceUrbanLifetimes(compact);
 assert.equal(placeUrbanLabelActiveAtMonth(record,'2025-05',index),false);
 assert.equal(placeUrbanLabelActiveAtMonth(record,'2025-06',index),true);
 assert.deepEqual(buildReleaseLifetimes(catalog,lifetime),lifetime);
});

test('verified cities without a population source use display grade five', () => {
 const projected={source:'geonames',sourceId:'42',coordinates:[5,51],populationUnavailable:true};
 const ranked=generateApprovedPlaceDisplayRanks([projected],[],'a'.repeat(64));
 assert.equal(ranked.entries['42'].tier,5);
 assert.equal(ranked.entries['42'].minZoom,5);
 assert.equal(ranked.entries['42'].populationTier,null);
 assert.throws(()=>generateApprovedPlaceDisplayRanks([{...projected,populationUnavailable:false}],[],'a'.repeat(64)),/source population/);
});
test('an independently documented city without a GeoNames crosswalk keeps its Wikidata identity', () => {
 const reviewFile='reports/places/tier1-major-cities-batch30-europe.json';
 const url='https://example.org/census/town';
 const row={source:'wikidata',sourceId:'Q42',latitude:40,longitude:12,
  settlementEvidence:{identitySource:url,coordinateSource:url},
  defaultDisplayNameKo:'도시',defaultDisplayNameNative:'Città',
  reviewStatus:'modern-city-source-reviewed',modernCoverage:{identitySource:url,nameSource:url,observedMonth:'2025-06'},
  temporalEligibility:{activeIntervals:[{fromMonth:'2025-06'}]},reviewedPopulation:{count:51000,source:url}};
 assert.doesNotThrow(()=>validateRuntimeApproval(row,30));
 assert.throws(()=>validateRuntimeApproval({...row,settlementEvidence:null},30));
 assert.throws(()=>validateRuntimeApproval({...row,sourceId:'42'},30));
 const record=projectReviewedPlace(row,reviewFile,'verified');
 assert.equal(record.source,'wikidata');
 assert.equal(record.sourceId,'Q42');
 const index=indexPlaceUrbanLifetimes(buildReleaseLifetimes({records:[record],reviewBatches:[{file:reviewFile,sourceBlobSha:'a'.repeat(40)}]},
  {schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,sourceReviewRevision:'b'.repeat(40),entries:[]}));
 assert.equal(placeUrbanLabelActiveAtMonth(record,'2025-05',index),false);
 const ranked=generateApprovedPlaceDisplayRanks([record],[{id:'geonames:42',coordinates:[5,51],featureCode:'PPL',population:1000000}],'b'.repeat(64));
 assert.equal(ranked.entries.Q42.population,51000);
});
import {createPlaceWorkerStore} from '../../../src/data/place-worker-store.js';

function fixture(count,{sameCoordinate=false}={}) {
 return Array.from({length:count},(_,index)=>({
  source:'fixture',sourceId:String(index+1),name:'City '+String(index+1).padStart(5,'0'),
  nameEn:'City '+String(index+1).padStart(5,'0'),kind:'city',
  coordinates:sameCoordinate?[0,0]:[-179+(index%359),-89+(index%179)],
  priority:99-index%50,population:1_000_000-index,minZoom:1.25,
 }));
}
function pagesFor(partition,stage) {
 return Object.entries(partition.tiles).filter(([key])=>key.startsWith(stage+'/'))
  .flatMap(([,value])=>Array.isArray(value)?value:[value]);
}
function decodePage(partition,descriptor) {
 const shard=partition.shardFiles.find(row=>row.name===partition.shards[descriptor.shard].url);
 assert.ok(shard);
 return decodePlaceTile(shard.bytes.subarray(descriptor.offset,descriptor.offset+descriptor.length));
}

test('city release builds three nested spatial stages and recursively pages coincident dense cells',()=>{
 const records=fixture(2500,{sameCoordinate:true}),partition=buildPlaceSpatialPartition(records);
 assert.deepEqual(partition.stages.map(row=>[row.id,row.minZoom,row.columns,row.rows]),[
  [0,0,8,8],[1,4.5,16,16],[2,7,32,32],
 ]);
 assert.equal(partition.spatialPartition.sourceRecordCount,records.length);
 assert.equal(partition.spatialPartition.stages.length,3);
 assert.ok(partition.shardFiles.length>1);
 for(const stage of partition.stages) {
  const pages=pagesFor(partition,stage.id),ids=pages.flatMap(row=>decodePage(partition,row).map(record=>record.id));
  assert.equal(ids.length,records.length);
  assert.equal(new Set(ids).size,records.length);
  assert.ok(pages.every(row=>row.recordCount>0&&row.recordCount<=512&&row.length<=512*1024));
 }
 const firstCell=partition.tiles['0/4-4'];
 assert.ok(Array.isArray(firstCell)&&firstCell.length>1,'coincident cities must use deterministic overflow pages');
 assert.ok(partition.search.ci.length>0);
 assert.ok(partition.search.ci.every(row=>row.first==='ci'&&row.last==='ci\uffff'));
 for(const shard of partition.shardFiles)assert.ok(shard.bytes.length<=512*1024);
});

test('city viewport worker selects the finest affordable spatial stage and retains search paging',async()=>{
 const records=fixture(700,{sameCoordinate:true}),partition=buildPlaceSpatialPartition(records);
 const store=createPlaceWorkerStore({manifest:{version:1,revision:'fixture-spatial',...partition},
  fetchBytes:async spec=>partition.shardFiles.find(row=>row.name===spec.url).bytes});
 for(const [threshold,stage] of [[4,0],[5,1],[8,2]]) {
  const result=await store.queryViewport({projection:'globe',threshold,width:1280,height:720,bounds:[-10,-10,10,10]});
  assert.equal(result.stageId,stage);
  assert.equal(result.records.length,records.length);
 }
 const search=await store.search('City 0000');
 assert.ok(search.records.some(row=>row.sourceId==='1'));
 store.dispose?.();
});

test('reviewed independent historical city population advances eligibility without inventing a name history',()=>{
 const identity='https://ungegn.un.org/dashboard/cities/details?id=90',census='https://example.org/census/1959',reviewFile='reports/places/tier1-major-cities-batch40-europe.json';
 const row={geonameId:901,featureClass:'P',featureCode:'PPL',latitude:51,longitude:5,defaultDisplayNameKo:'City',defaultDisplayNameNative:'Ville',
  reviewStatus:'modern-city-source-reviewed',modernCoverage:{identitySource:identity,nameSource:identity,observedMonth:'2026-12'},
  temporalEligibility:{activeIntervals:[{fromDate:'1959-01-15'}],sourceUrl:census},
  populationEvidence:{sourceUrl:census,firstVerifiedObservation:{date:'1959-01-15',people:51000}}};
 assert.doesNotThrow(()=>validateRuntimeApproval(row,40));
 for(const change of [
   x=>delete x.populationEvidence, x=>x.populationEvidence.firstVerifiedObservation.people=50000,
   x=>x.populationEvidence.sourceUrl=identity,x=>x.temporalEligibility.activeIntervals[0].fromDate='1959-01-16',
   x=>x.displayTimeline=[{fromYear:1900,nameNative:'Unverified'}]]) {
  const invalid=structuredClone(row);change(invalid);assert.throws(()=>validateRuntimeApproval(invalid,40),/coverage/i);
 }
 const year=structuredClone(row);year.temporalEligibility.activeIntervals=[{fromYear:1959}];year.populationEvidence.firstVerifiedObservation={year:1959,people:51000};assert.doesNotThrow(()=>validateRuntimeApproval(year,40));
 const month=structuredClone(row);month.temporalEligibility.activeIntervals=[{fromMonth:'1959-01'}];month.populationEvidence.firstVerifiedObservation={month:'1959-01',people:51000};assert.doesNotThrow(()=>validateRuntimeApproval(month,40));
 const runtime=projectReviewedPlace(row,reviewFile,'source-reviewed');
 assert.deepEqual(runtime.nameTimeline,[]);assert.equal(runtime.populationEvidence,undefined);
 const catalog={records:[runtime],reviewBatches:[{file:reviewFile,sourceBlobSha:'a'.repeat(40)}]},baseline={schema:'pando-place-urban-lifetimes-v1',schemaVersion:1,sourceReviewRevision:'b'.repeat(40),entries:[]};
 const result=buildReleaseLifetimes(catalog,baseline);assert.equal(result.entries[0].sourceUrl,census);
 const compact=JSON.parse(serializePlaceLifetimes(result,catalog));assert.deepEqual(buildReleaseLifetimes(catalog,compact),result);
});
