import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {applyReviewedSharedArcs,coordinateDigest,replaceReviewedDisplayBinding,reviewedBorderTouchesNeighbor,reviewedDisplayPeriod,validateReviewedPair} from '../../tools/build/reviewed-border-edition.mjs';
import {temporalContains} from '../../src/document/temporal.js';
import {assertHistoricalCompiledChanges,assertHistoricalSourceStorageChanges,worldPolygonsCompositionGeometry,worldPolygonsDisplayEvidencePath,worldPolygonsPartitionGeometry,worldPolygonsReviewedGeometry,worldPolygonsViewerGeometry} from '../../tools/gis/historical-display-review.mjs';
import * as reviewedEdition from '../../tools/build/reviewed-border-edition.mjs';

import {selectPhysicalLandAsset} from '../../src/data/physical-land-patch.js';
import {compileBuiltinReadIndex,projectTerritorialIndex,validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';
import {buildBuiltinWorldAffiliationPublication,buildBuiltinWorldLifetimePublication,buildHistoricalIslandDependencyPublication,islandIntervals,provisionalDisplayGaps} from '../../tools/build/build-builtin-world.mjs';
import {applyReviewedDisplayCoalescences,coalesceBuiltinGeometryPeriods,encodeBuiltinCountries,finalizeBuiltinWorldFiles,refreshBuiltinReadIndex,sameCountryGeometry} from '../../tools/data/builtin-country-bytes.mjs';
import {sameBuiltinGeometryCoordinates} from '../../tools/data/builtin-geometry-bytes.mjs';

test('administrative cuts cannot split an unchanged territorial face on catalog rebuild',()=>{
 const row=(day,id='same')=>({id:day,validFrom:day,validTo:day,objectRef:{domain:'territorial',id:'A'},
  geometryRef:{id:'territorial-face:'+id,version:1}});
 const source=[row('1918-11-09'),row('1918-11-10'),row('1918-11-11'),row('1918-11-13'),row('1918-11-14','other')];
 const relations=[{validFrom:'1918-11-10',parentId:'B'}];
 const d={entityId:'A',sourceBindings:structuredClone(source),timelineRecords:{geometryBindings:structuredClone(source),parentRelations:relations}};
 for(let i=0;i<2;i++)applyReviewedDisplayCoalescences(d,new Map(),[],new Set());
 assert.deepEqual(d.timelineRecords.geometryBindings,[{...source[0],validTo:'1918-11-11'},...source.slice(3)]);
 assert.deepEqual(d.sourceBindings,source);
 assert.deepEqual(d.timelineRecords.parentRelations,[{validFrom:'1918-11-10',parentId:'B'}]);
});

test('identical adjacent display periods retain source periods and the latest exact geometry reference',()=>{
 const polygon={type:'Polygon',coordinates:[[[0,0],[2,0],[2,2],[0,2],[0,0]],[[.5,.5],[.5,1],[1,1],[1,.5],[.5,.5]]]};
 const rotated={type:'MultiPolygon',coordinates:[[[[2,2],[2,0],[0,0],[0,2],[2,2]],[[1,1],[.5,1],[.5,.5],[1,.5],[1,1]]]]};
 assert.equal(sameBuiltinGeometryCoordinates(polygon,rotated),true);
 const moved=structuredClone(rotated);moved.coordinates[0][0][1][0]+=1e-12;
 assert.equal(sameBuiltinGeometryCoordinates(polygon,moved),false);
 const a={id:'a',version:1},b={id:'b',version:1};
 const row=(id,validFrom,validTo,geometryRef)=>({id,objectRef:{id:'A',domain:'territorial'},validFrom,validTo,geometryRef});
 const first=row('first','1990-01-01','1990-12-31',a),second=row('second','1991-01-01',null,b);
 const country={sourceBindings:[{...first,sourceVersionId:'old'},{...second,sourceVersionId:'new'}],timelineRecords:{geometryBindings:[first,second],propertyBindings:[{value:'new name'}]},geometries:[{...a,geojson:polygon},{...b,geojson:rotated}]};
 const merged=coalesceBuiltinGeometryPeriods(country,[{left:'first',right:'second'}],(l,r)=>sameCountryGeometry(country,l,r));
 assert.deepEqual(merged.timelineRecords.geometryBindings,[{...first,validTo:null,geometryRef:b}]);
 assert.deepEqual(merged.sourceBindings,country.sourceBindings);
 assert.deepEqual(merged.timelineRecords.propertyBindings,country.timelineRecords.propertyBindings);
 assert.deepEqual(merged.geometries,country.geometries);
 const gap={...country,timelineRecords:{geometryBindings:[first,{...second,validFrom:'1991-01-02'}]}};
 assert.throws(()=>coalesceBuiltinGeometryPeriods(gap,[{left:'first',right:'second'}],()=>true),/no longer identical and adjacent/);
 const replaced=replaceReviewedDisplayBinding(merged.timelineRecords.geometryBindings,merged.timelineRecords.geometryBindings[0],{id:'updated',version:1},{validFrom:'1990-06-01',validTo:'1990-06-30'},'1990-05-31');
 assert.deepEqual(replaced.map(r=>[r.validFrom,r.validTo,r.geometryRef.id]),[['1990-01-01','1990-05-31','b'],['1990-06-01','1990-06-30','updated'],['1990-07-01',null,'b']]);
});



test('reviewed display coalescence keeps exact dated source refs, chooses detail, and rejects stale hashes',()=>{
 const id='A',a={id:'a',version:1},b={id:'b',version:1},ref={domain:'territorial',id};
 const row=(id,validFrom,validTo,geometryRef)=>({id,validFrom,validTo,geometryRef,objectRef:ref});
 const first=row('first','1991-09-02','1991-10-17',a),second=row('second','1991-10-18','1992-05-08',b);
 const sourceBindings=[{...first,sourceVersionId:'old'},{...second,sourceVersionId:'new'}];
 const descriptor={entityId:id,sourceBindings:structuredClone(sourceBindings),geometryRefs:[a,b],timelineRecords:{geometryBindings:[first,second],propertyBindings:[{value:'unchanged'}],parentRelations:[]}};
 const assets=new Map([[a.id,{...a,contentSha256:'a'.repeat(64)}],[b.id,{...b,contentSha256:'b'.repeat(64)}]]);
 const side=(r)=>({from:r.validFrom,to:r.validTo,ref:r.geometryRef,contentSha256:assets.get(r.geometryRef.id).contentSha256});
 const approval={owner:id,left:side(first),right:side(second),preferred:'right',reason:'Exact reviewed collinear vertex refinement'};
 const prior=structuredClone(descriptor),used=new Set();
 applyReviewedDisplayCoalescences(descriptor,assets,[approval],used);
 assert.deepEqual(descriptor.timelineRecords.geometryBindings,[{...first,validTo:second.validTo,geometryRef:b}]);
 assert.deepEqual(descriptor.sourceBindings,prior.sourceBindings);
 assert.deepEqual(descriptor.geometryRefs,prior.geometryRefs);
 assert.deepEqual(descriptor.timelineRecords.propertyBindings,prior.timelineRecords.propertyBindings);
 assert.deepEqual(descriptor.timelineRecords.parentRelations,prior.timelineRecords.parentRelations);
 assert.deepEqual([...used],[0]);
 const open=structuredClone(prior);
 open.timelineRecords.geometryBindings[1].validTo=null;
 const ongoing={...approval,right:{...approval.right,to:'9999-12-31'}};
 applyReviewedDisplayCoalescences(open,assets,[ongoing],new Set());
 assert.deepEqual(open.timelineRecords.geometryBindings,[{...first,validTo:null,geometryRef:b}]);
 const invalid=structuredClone(approval);invalid.left.contentSha256='0'.repeat(64);
 assert.throws(()=>applyReviewedDisplayCoalescences(structuredClone(prior),assets,[invalid],new Set()),/Stale reviewed display coalescence/);
});


test('a reviewed opening preserves the later dependent island and admits its earlier independent period',()=>{
 const id='state:example-island',priorStart='1834-08-31',validFrom='1830-02-03',validTo='1913-03-14';
 const objectRef={domain:'territorial',id},geometryRef={id:'island-outline',version:1};
 const source={objectRef,validFrom:priorStart,validTo,geometryRef,sourceVersionId:'island-version'};
 const parent={id:'parent',objectRef,validFrom:priorStart,validTo:'1912-11-23',parentId:'state:example-empire',coverageMode:'explicit'};
 const last={...parent,id:'last',validFrom:'1912-11-24',validTo,parentId:''};
 const country={entityId:id,sourceBindings:[source],identity:{properties:{metadata:{referenceDate:priorStart,
  historicalTimeline:{entityId:id,lifetime:{validFrom:priorStart,validTo},geometryBindings:[structuredClone(source)],
   geometryVersions:[{versionId:'island-version',validFrom:priorStart,validTo}]}}}},
  timelineRecords:{lifetimes:[{objectRef,validFrom:priorStart,validTo}],propertyBindings:[],
   geometryBindings:[{id:'geometry',objectRef,validFrom:priorStart,validTo,geometryRef}],parentRelations:[parent,last]}};
 const entry={entityId:id,sha256:'a'.repeat(64),coverage:[{validFrom:priorStart,validTo}]};
 reviewedEdition.extendReviewedDisplayStart(country,entry,{entityId:id,priorStart,validFrom,openingParentId:'',
  descriptorSha256:entry.sha256,sources:['https://example.org/treaty','https://example.org/map']});
 assert.deepEqual(country.timelineRecords.parentRelations,[{...parent,id:'parent:opening:'+validFrom,
  validFrom,validTo:'1834-08-30',parentId:''},parent,last]);
 assert.equal(country.timelineRecords.geometryBindings[0].validFrom,validFrom);
 assert.equal(country.sourceBindings[0].validFrom,validFrom);
 assert.equal(country.identity.properties.metadata.historicalTimeline.lifetime.validFrom,validFrom);
 assert.equal(entry.coverage[0].validFrom,validFrom);
});

test('scoped country encoding retains an existing newline-free island geometry',()=>{
 const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]};
 const raw=Buffer.from(JSON.stringify(geometry)),stored=gzipSync(raw);
 const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
 const asset={id:'island',version:1,type:geometry.type,file:'geometries/island.json.gz',
  encoding:'gzip',sha256:sha(stored),contentSha256:sha(raw),
  decodedBytes:raw.length,compressedBytes:stored.length};
 const index={entities:[{entityId:'owner'}],geometryAssets:[asset]};
 const country={schemaVersion:2,entityId:'owner',geometries:[{id:'island',version:1,geojson:geometry}]};
 const files=encodeBuiltinCountries(index,[country],new Map());
 assert.deepEqual(index.geometryAssets,[asset]);
 assert.equal(files.has(asset.file),false);
 const changed=structuredClone(country);
 changed.geometries[0].geojson.coordinates[0][1][0]=2;
 assert.throws(()=>encodeBuiltinCountries(index,[changed],new Map()),/Conflicting immutable geometry identity/);
});

test('historical island dependency reuses the admitted outline and establishes dated parent ownership',()=>{
 const root='assets/data/territories/';
 const shape={type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]};
 const make=(id,start,ref)=>{
  const objectRef={domain:'territorial',id},period={validFrom:start,validTo:null};
  const row=(tag,extra={})=>({id:id+':'+tag,objectRef,...period,...extra});
  const b=row('geometry',{geometryRef:ref});
  return {schemaVersion:2,entityId:id,identity:{id,geometry:null,properties:{entityKind:'general'}},
   geometries:[{...ref,geojson:shape}],sourceBindings:[{...b,sourceVersionId:id+':source'}],
   timelineRecords:{schemaVersion:3,lifetimes:[row('life')],geometryBindings:[b],
    parentRelations:[row('parent',{parentId:'',coverageMode:'explicit'})],propertyBindings:[]}};
 };
 const countries=[make('P','1800-01-01',{id:'parent-shape',version:1}),
  make('I','1948-02-04',{id:'island-shape',version:1})];
 const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:countries.map(c=>({entityId:c.entityId})),
  sourceIdentities:countries.map(c=>({projectEntityId:c.entityId,sourceEntityIds:[c.entityId],sourceFeatureIds:[]}))};
 const bytes=finalizeBuiltinWorldFiles(index,encodeBuiltinCountries(index,countries,new Map()));
 bytes.set('coverage-report.json',Buffer.from('{"entities":[]}'));
 const read=path=>bytes.get(path.slice(root.length));
 const dependency={id:'state:island-colony',donor:'I',parent:'P',name:'Island',formalName:'Island Colony',
  affiliation:'colony',validFrom:'1900-01-01',validTo:'1948-02-03',
  sources:['https://example.org/treaty','https://example.net/archive'],notes:'Verified fixture'};
 const files=buildHistoricalIslandDependencyPublication({baseline:'a'.repeat(40),read,dependencies:[dependency]});
 const next=JSON.parse(files.get(root+'index.json'));
 assert.deepEqual(next.geometryAssets,index.geometryAssets);
 const rows=next.readIndex.records;
 const selected=rows.geometryBindings.find(b=>b.objectRef.id===dependency.id);
 assert.deepEqual(selected.geometryRef,{id:'island-shape',version:1});
 assert.equal(rows.parentRelations.find(b=>b.objectRef.id===dependency.id).parentId,'P');
 assert.equal(selected.validTo,'1948-02-03');
 assert.throws(()=>buildHistoricalIslandDependencyPublication({baseline:'a'.repeat(40),read,
  dependencies:[{...dependency,validTo:'1948-02-04'}]}),/successor start/);
 const prior={type:'MultiPolygon',coordinates:[shape.coordinates]};
 const added=[[[3,0],[4,0],[3,1],[3,0]]];
 const successor={type:'MultiPolygon',coordinates:[shape.coordinates,added]};
 const donor=make('J','1800-01-01',{id:'prior',version:1});
 const original=donor.timelineRecords.geometryBindings[0];
 original.validTo='1948-02-03';
 donor.sourceBindings[0].validTo=original.validTo;
 const later={...original,id:'J:next',validFrom:'1948-02-04',validTo:null,geometryRef:{id:'next',version:1}};
 donor.timelineRecords.geometryBindings.push(later);
 donor.sourceBindings.push({...later,sourceVersionId:'J:next'});
 donor.geometries=[{...original.geometryRef,geojson:prior},{...later.geometryRef,geojson:successor}];
 const transferIndex={schema:'pandolab-builtin-world',schemaVersion:2,entities:[{entityId:'P'},{entityId:'J'}],
  sourceIdentities:['P','J'].map(id=>({projectEntityId:id,sourceEntityIds:[id],sourceFeatureIds:[]}))};
 const transferBytes=finalizeBuiltinWorldFiles(transferIndex,encodeBuiltinCountries(transferIndex,[countries[0],donor],new Map()));
 transferBytes.set('coverage-report.json',Buffer.from('{"entities":[]}'));
 const transfer={...dependency,donor:'J',componentIndices:[1]},readTransfer=path=>transferBytes.get(path.slice(root.length));
 const transferred=buildHistoricalIslandDependencyPublication({baseline:'b'.repeat(40),read:readTransfer,dependencies:[transfer]});
 const transferredIndex=JSON.parse(transferred.get(root+'index.json'));
 const newAsset=transferredIndex.geometryAssets.find(a=>!transferIndex.geometryAssets.some(old=>old.id===a.id&&old.version===a.version));
 assert.deepEqual(JSON.parse(gunzipSync(transferred.get(root+newAsset.file))),{type:'MultiPolygon',coordinates:[added]});
 assert.throws(()=>buildHistoricalIslandDependencyPublication({baseline:'b'.repeat(40),read:readTransfer,dependencies:[{...transfer,componentIndices:[0]}]}),/dated transfer/);
});

test('scoped temporal index repair reads only changed verified country descriptors',()=>{
 const make=(id,name)=>{
  const descriptor={schemaVersion:3,entityId:id,identity:{id,properties:{name}},sourceBindings:[],geometryRefs:[],
   timelineRecords:{schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]}};
  const plain=Buffer.from(JSON.stringify(descriptor)),bytes=gzipSync(plain);
  return {descriptor,bytes,entry:{entityId:id,sha256:createHash('sha256').update(bytes).digest('hex'),
   decodedBytes:plain.length,compressedBytes:bytes.length,geometryRefs:[]}};
 };
 const a=make('a','old'),b=make('b','retained'),changed=make('a','updated');
 const original={entities:[a.entry,b.entry]};
 original.readIndex=compileBuiltinReadIndex(original,[a.descriptor,b.descriptor]);
 const stale={...original,entities:[changed.entry,b.entry]};
 const reads=[];
 const read=entry=>{reads.push(entry.entityId);return changed.bytes;};
 assert.throws(()=>validateBuiltinReadIndex(stale),/read index: a/);
 assert.throws(()=>refreshBuiltinReadIndex(stale,stale,read),/Unexpected stale/);
 const repaired=refreshBuiltinReadIndex(stale,stale,read,{repairIds:['a']});
 assert.deepEqual(reads,['a']);
 assert.deepEqual(repaired.identities,[changed.descriptor.identity,b.descriptor.identity]);
 validateBuiltinReadIndex({...stale,readIndex:repaired});
 assert.throws(()=>refreshBuiltinReadIndex(stale,original,()=>a.bytes),/Invalid country bytes: a/);
 assert.deepEqual(refreshBuiltinReadIndex(stale,original,read),repaired);
 const truncated={...stale,readIndex:{...stale.readIndex,sourceHashes:[stale.readIndex.sourceHashes[0]]}};
 assert.throws(()=>refreshBuiltinReadIndex(truncated,truncated,read,{repairIds:['a']}),/Unexpected stale.*b/);
 assert.deepEqual(refreshBuiltinReadIndex(truncated,truncated,
  entry=>entry.entityId==='a'?changed.bytes:b.bytes,{repairIds:['a','b']}),repaired);
});

test('direct island administration preserves an intervening owner and existing host boundaries',()=>{
 const periods=[{island:'A',validFrom:'1858-11-17',validTo:'1936-06-15'},
  {island:'A',validFrom:'1977-07-12',validTo:null},{island:'B',validFrom:'1900-02-28',validTo:null}];
 const spans=islandIntervals({validFrom:'1918-11-11',validTo:null},periods);
 assert.deepEqual(spans.map(s=>[s.validFrom,s.validTo,s.active.map(p=>p.island)]),[
  ['1918-11-11','1936-06-15',['A','B']],['1936-06-16','1977-07-11',['B']],['1977-07-12',null,['A','B']]]);
 assert.deepEqual(islandIntervals({validFrom:null,validTo:'1858-11-16'},periods),
  [{validFrom:null,validTo:'1858-11-16',active:[]}]);
});

test('joint display blocks stale evidence and unresolved overlaps before encoding',()=>{
  const files=new Map();
  const ref=(reference,value)=>{
    const bytes=Buffer.from(JSON.stringify(value));
    files.set(reference,bytes);
    return {reference,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  const index=ref('index',{entities:[]}),baseline='a'.repeat(40);
  const master={sha256:'c'.repeat(64)};
  const proof={baseline,indexSha256:index.sha256,master,
    topology:ref('topology',{sha256:master.sha256,overlap:[[0,1,0.01]]}),
    scale:ref('scale',{scaleDenominator:10000000}),
    regions:ref('regions',{regionalUnionChecks:[{valid:true,holes:[]}]}),visual:ref('visual','comparison')};
  const receipt=ref('receipt',proof);
  const build=()=>reviewedEdition.buildJointDisplayEdition({baseline,receipt,countries:[{entityId:'A'}],
    readBaseline:()=>files.get('index'),readEvidence:path=>files.get(path)});
  assert.throws(build,/unresolved joint display review/);
  ref('topology',{sha256:master.sha256,overlap:[]});
  assert.throws(build,/changed joint display evidence/);
});

test('administrative project selection preserves the shared place worker deployment',async()=>{
  const {selectMapProject}=await import('../../src/data/map-project-runtime.js');
  const {workerAssetUrl,workerBuildMeta}=await import('../../src/runtime/worker-asset-url.js');
  const {MAP_PROJECT_ROLES}=await import('../../src/data/map-project-manifest.js');
  const project={format:'pandolab-map-project-manifest',schemaVersion:1,documentFormat:'pandolab-project-state',
    name:'Region',projectId:'region',resources:Object.fromEntries(MAP_PROJECT_ROLES.map(role=>[role,{catalog:'assets/data/'+role+'.json'}]))};
  const bytes=Buffer.from(JSON.stringify({mapProject:project,dataRevision:'regional'}));
  const worker='assets/js/workers/place-worker.js';
  const meta={assetRevision:'build',dataRevision:'world',mapProject:{projectId:'world',relatedProjects:['region']},
    workerAssets:{[worker]:{url:'assets/worker-runtime/'+'a'.repeat(32)+'/'+worker}},
    projectChoices:[{projectId:'region',name:project.name,spec:{url:'region.json',encoding:'identity',
      compressedBytes:bytes.length,decodedBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}}]};
  const view=await selectMapProject(meta,'https://example.org/?project=region',async()=>new Response(bytes));
  assert.equal(view.dataRevision,'regional');
  const url=workerAssetUrl('https://example.org/'+worker,view);
  assert.equal(workerBuildMeta(url,meta),meta);
  assert.throws(()=>workerBuildMeta(url,{...meta,dataRevision:'stale'}),/revision mismatch/);
});

test('administrative territories stay out of the world timeline and retain their parent in a regional project',()=>{
  const ids=['nation','province','neighbor'];
  const entities=ids.map((entityId,i)=>({entityId,sha256:String(i).repeat(64),geometryRefs:[{id:entityId,version:1}]}));
  const records={schemaVersion:3,lifetimes:[],propertyBindings:[],parentRelations:[],geometryBindings:[]};
  for(const entry of entities){
    const id=entry.entityId,objectRef={domain:'territorial',id};
    const row={id,objectRef,validFrom:'1878-04-01',validTo:'1919-12-31'};
    records.lifetimes.push(row);
    records.propertyBindings.push({...row,property:'name'});
    records.parentRelations.push({...row,parentId:id==='province'?'nation':''});
    records.geometryBindings.push({...row,geometryRef:entry.geometryRefs[0]});
  }
  const index={entities,geometryAssets:entities.flatMap(e=>e.geometryRefs),
    sourceIdentities:ids.map(projectEntityId=>({projectEntityId})),
    readIndex:{schemaVersion:1,sourceHashes:entities.map(e=>e.sha256),
      identities:ids.map(id=>({id,properties:{}})),records}};
  const world=projectTerritorialIndex(index,{exclude:['province']});
  const regional=projectTerritorialIndex(index,{include:['nation','province']});
  for(const key of ['lifetimes','parentRelations','propertyBindings','geometryBindings']){
    assert.deepEqual(world.readIndex.records[key],[records[key][0],records[key][2]]);
    assert.deepEqual(regional.readIndex.records[key],records[key].slice(0,2));
  }
  assert.deepEqual(regional.geometryAssets.map(g=>g.id),['nation','province']);
  assert.deepEqual(world.readIndex.identities.map(g=>g.id),['nation','neighbor']);
  assert.throws(()=>projectTerritorialIndex(index,{include:['province']}),/read index/);
  assert.throws(()=>projectTerritorialIndex(index,{exclude:['missing']}),/membership/);
});

test('administrative contours keep the national perimeter solid and the interior dashed',async()=>{
  const {regionalBoundaryEdges,globeBorderGroups,bindGlobeBorders,packGlobeBorders}=await import('../../scripts/lib/globe-border-geometry.mjs');
  const shape=(id,ring)=>({id,geometry:{type:'Polygon',coordinates:[ring]}});
  const nation=shape('nation',[[0,0],[1,0],[2,0],[2,2],[0,2],[0,0]]);
  const child=shape('child',[[1,0],[0,0],[.5,1],[1,0]]);
  const roots=new Map([['nation','nation'],['child','nation']]);
  const edges=regionalBoundaryEdges([nation,child],roots);
  const groups=globeBorderGroups(edges.values());
  assert.equal(edges.size,7);
  assert.equal(groups.length,2);
  const {base,borderOwners}=bindGlobeBorders([nation,child],2,groups,roots,[],[]);
  const byId=id=>packGlobeBorders(base.filter(group=>borderOwners[group.index].slice(1).includes(id==='nation'?0:1)));
  assert.ok(byId('nation').solid);
  assert.equal(byId('nation').dashed,null);
  assert.ok(byId('child').dashed);
  assert.ok(byId('child').solid); // The shared perimeter belongs to the child too.
});

test('provisional display gaps retain the adjoining admitted geometry and exact covered dates',()=>{
  const early={id:'early',validFrom:'1922-12-30',validTo:'1925-05-12'};
  const late={id:'late',validFrom:'1991-01-01',validTo:'1991-12-24'};
  const scope={validFrom:'1922-12-30',validTo:'1991-12-24'};
  assert.deepEqual(provisionalDisplayGaps([late,early],scope),[
    {validFrom:'1925-05-13',validTo:'1990-12-31',donor:late},
  ]);
  assert.deepEqual(provisionalDisplayGaps([early],{...scope,validTo:'1936-12-04'}),[
    {validFrom:'1925-05-13',validTo:'1936-12-04',donor:early},
  ]);
  assert.deepEqual(provisionalDisplayGaps([late],{validFrom:'1936-12-05',validTo:late.validTo}),[
    {validFrom:'1936-12-05',validTo:'1990-12-31',donor:late},
  ]);
  assert.deepEqual(provisionalDisplayGaps([late],late),[]);
  assert.throws(()=>provisionalDisplayGaps([early,{...late,validFrom:early.validTo}],scope),/overlap/i);
});

function historicalPublicationFixture(parentId=null){
  const id='state:history',objectRef={domain:'territorial',id},geometryRef={id:'territorial-face:world:'+'a'.repeat(64),version:1};
  const lifetime={validFrom:'1922-12-30',validTo:'1991'};
  const geometryVersions=[{versionId:'source',...lifetime}];
  const raw={entityId:id,lifetime,geometryVersions};
  const geometryBindings=[{id:'bound',objectRef,geometryRef,validFrom:lifetime.validFrom,validTo:'1991-12-24'}];
  const parentRelations=[{id:'root',objectRef,parentId,coverageMode:'explicit',validFrom:lifetime.validFrom,validTo:'1991-12-24'}];
  const country={schemaVersion:3,entityId:id,sourceBindings:geometryBindings,geometryRefs:[geometryRef],
    identity:{id,geometry:null,properties:{entityKind:'state',metadata:{historicalTimeline:{entityId:id,lifetime,geometryVersions}}}},
    timelineRecords:{schemaVersion:3,lifetimes:[{id:'live',objectRef,...lifetime}],geometryBindings,parentRelations,
      propertyBindings:[{id:'name',objectRef,property:'name',value:{name:'Historical state'},validFrom:lifetime.validFrom,validTo:'1991-12-31'}]}};
  if(parentId)Object.assign(country.identity.properties.metadata,{administeringEntityId:parentId,historicalStatus:'colony'});
  const format=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  const sourceBytes=gzipSync(format(raw)),sha256=createHash('sha256').update(sourceBytes).digest('hex');
  const source={entities:[{...raw,...lifetime,file:'state-history.json.gz',compressedBytes:sourceBytes.length,sha256}]};
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[{entityId:id,geometryRefs:[geometryRef]}],
    geometryAssets:[{...geometryRef,topology:true,contentSha256:'a'.repeat(64),type:'MultiPolygon',decodedBytes:123}],
    sourceIdentities:[{projectEntityId:id,sourceEntityIds:[id]}],inputHashes:{sourceRevisions:{[id]:sha256}}};
  const countries=[country];
  if(parentId){
    index.entities.push({entityId:parentId,geometryRefs:[]});
    countries.push({schemaVersion:3,entityId:parentId,geometryRefs:[],sourceBindings:[],
      identity:{id:parentId,geometry:null,properties:{entityKind:'general'}},
      timelineRecords:{schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]}});
  }
  const stored=finalizeBuiltinWorldFiles(index,encodeBuiltinCountries(index,countries,new Map()));
  const worldIndex='world/index.json';
  const paths={territorialSourceRoot:'territorial/source'};
  const generation={source:name=>paths[name],catalogs:{territorial:worldIndex}};
  const input=new Map([['territorial/source/countries/state-history.json',format(raw)],
    ['world/observations/state-history.json.gz',sourceBytes],...[...stored].map(([file,bytes])=>['world/'+file,bytes])]);
  input.set(worldIndex,format({...JSON.parse(input.get(worldIndex)),sourceCatalog:source}));
  const read=file=>{assert.ok(input.has(file),'Unexpected read '+file);return input.get(file);};
  return {id,objectRef,index:JSON.parse(read(worldIndex)),worldIndex,input,format,generation,read,geometryBindings,parentRelations,lifetime};
}

test('project-only child affiliation requires the reviewed descriptor and its recorded status',()=>{
  const {id,index,worldIndex,input,format,generation,read}=historicalPublicationFixture('parent');
  delete index.inputHashes.sourceRevisions[id];
  index.sourceCatalog={entities:[]};
  input.set(worldIndex,format(index));
  const apply=(descriptor,affiliationType='colony')=>buildBuiltinWorldAffiliationPublication({generation,read,
    updates:new Map([[id,{affiliationType}]]),reviewedAffiliationInputs:new Map([[id,{descriptor}]])});
  const hash=index.entities[0].sha256;
  assert.throws(()=>apply('stale'),/Unpaired/);
  assert.throws(()=>apply(hash,'other'),/Unpaired/);
  const updated=JSON.parse(apply(hash).get(worldIndex));
  assert.equal(updated.readIndex.identities[0].properties.metadata.affiliationType,'colony');
  assert.deepEqual(updated.readIndex.records,index.readIndex.records);
});

test('a historical lifetime correction updates the shared catalog and preserves admitted geometry periods',()=>{
  const {id,objectRef,index,worldIndex,generation,read,geometryBindings,parentRelations,lifetime}=historicalPublicationFixture();
  const value={validFrom:'1922-12-13',validTo:'1991-12-25'};
  const files=buildBuiltinWorldLifetimePublication({generation,read,updates:new Map([[id,value]])});
  const corrected=JSON.parse(files.get(worldIndex)),records=corrected.readIndex.records;
  assert.deepEqual(records.lifetimes,[{id:'live',objectRef,...value}]);
  assert.equal(records.propertyBindings[0].validFrom,value.validFrom);
  assert.equal(records.propertyBindings[0].validTo,value.validTo);
  assert.deepEqual(records.geometryBindings,geometryBindings);
  assert.deepEqual(records.parentRelations,parentRelations);
  assert.deepEqual(corrected.geometryAssets,index.geometryAssets);
  const correctedSource=corrected.sourceCatalog.entities[0];
  assert.deepEqual(correctedSource.lifetime,value);
  assert.deepEqual(correctedSource.geometryVersions,[{versionId:'source',...lifetime,validTo:value.validTo}]);
  assert.throws(()=>buildBuiltinWorldLifetimePublication({generation,read,updates:new Map([[id,{...value,validTo:'1991-12-23'}]])}),/admitted/);
});

test('World Polygons limits only floating-point spill at a geographic boundary',()=>{
  const source={type:'Polygon',coordinates:[[[180.0000000000001,-89],[178,-89],[178,-90],[180.0000000000001,-89]]]};
  const normalized=worldPolygonsViewerGeometry(source);
  assert.deepEqual(normalized.coordinates,[[[180,-89],[178,-89],[178,-90],[180,-89]]]);
  assert.equal(source.coordinates[0][0][0],180.0000000000001);
  const invalid={type:'Polygon',coordinates:[[[180.001,-89],[178,-89],[178,-90],[180.001,-89]]]};
  assert.throws(()=>worldPolygonsViewerGeometry(invalid),/World Polygons geographic coordinate/);
});

test('World Polygons omits only explicitly detached holes outside every shell',()=>{
  const shell=[[0,0],[2,0],[2,2],[0,2],[0,0]];
  const otherShell=[[4,4],[6,4],[6,6],[4,6],[4,4]];
  const inside=[[1,1],[1.5,1],[1,1.5],[1,1]];
  const detached=[[10,10],[11,10],[10,11],[10,10]];
  const source={type:'MultiPolygon',coordinates:[[shell,inside,detached],[otherShell]]};
  assert.deepEqual(worldPolygonsViewerGeometry(source,{detachedHoles:[{polygon:0,ring:2}]}),
    {type:'MultiPolygon',coordinates:[[shell,inside],[otherShell]]});
  assert.deepEqual(source.coordinates[0],[shell,inside,detached]);
  assert.throws(()=>worldPolygonsViewerGeometry(source,{detachedHoles:[{polygon:0,ring:1}]}),/overlaps a World Polygons exterior/);
  assert.throws(()=>worldPolygonsViewerGeometry(source,{detachedHoles:[{polygon:0,ring:0}]}),/Invalid detached World Polygons hole/);
  const insideOther=[[5,5],[5.5,5],[5,5.5],[5,5]];
  const wrongParent={type:'MultiPolygon',coordinates:[[shell,insideOther],[otherShell]]};
  assert.throws(()=>worldPolygonsViewerGeometry(wrongParent,{detachedHoles:[{polygon:0,ring:1}]}),
    /overlaps a World Polygons exterior/);
});

test('World Polygons removes a duplicate polygon only when a retained polygon covers its filled area',()=>{
  const shell=[[0,0],[10,0],[10,10],[0,10],[0,0]];
  const hole=[[4,4],[6,4],[6,6],[4,6],[4,4]];
  const covered=[[1,1],[2,1],[2,2],[1,2],[1,1]];
  const island=[[4.5,4.5],[5,4.5],[5,5],[4.5,5],[4.5,4.5]];
  const source={type:'MultiPolygon',coordinates:[[covered],[shell,hole],[island]]};
  assert.deepEqual(worldPolygonsViewerGeometry(source,{coveredPolygons:[{polygon:0,coveredBy:1}]}),
    {type:'MultiPolygon',coordinates:[[shell,hole],[island]]});
  assert.throws(()=>worldPolygonsViewerGeometry(source,{coveredPolygons:[{polygon:2,coveredBy:1}]}),
    /World Polygons component is not fully covered/);
});

test('World Polygons composes the two Palestinian source polygons with their original rings',()=>{
  const gaza={type:'Polygon',coordinates:[[[34.2,31.2],[34.5,31.2],[34.5,31.6],[34.2,31.2]]]};
  const westBank={type:'MultiPolygon',coordinates:[[[[34.9,31.4],[35.5,31.4],[35.5,32.5],[34.9,31.4]]]]};
  const first='7abdd7db-fe64-4143-93b6-64a7af99b24b',second='78a503d5-8806-4e88-b28d-0a37c6648b06';
  const publication={geometries:{[first]:gaza,[second]:westBank},sourceFeatures:{
   [first]:{name:'Gaza Strip',genc:'XGZ'},[second]:{name:'West Bank',genc:'XWB'},
  }};
  const row={entityId:'state:PSX',method:'west-bank-and-gaza',candidateIds:[first,second]};
  assert.deepEqual(worldPolygonsCompositionGeometry(publication,row),{
    type:'MultiPolygon',coordinates:[gaza.coordinates,...westBank.coordinates],
  });
  assert.throws(()=>worldPolygonsCompositionGeometry(publication,{...row,candidateIds:[first,first]}));
  assert.throws(()=>worldPolygonsCompositionGeometry(publication,{...row,entityId:'state:UMI'}));
  assert.throws(()=>worldPolygonsCompositionGeometry({...publication,geometries:{[first]:gaza,[second]:gaza}},row),/non-overlapping/);
});

test('World Polygons resolves Colombia to its exact 99.5% source feature',()=>{
  const id='0d62fc32-17cb-4754-be06-a7e918ecfe3b';
  const geometry={type:'Polygon',coordinates:[[[0,0],[2,0],[0,2],[0,0]]]};
  const publication={geometries:{[id]:geometry},sourceFeatures:{[id]:{genc:'COL',wkbSha256:'a'.repeat(64)}}};
  const row={entityId:'state:COL',method:'confirmed-original-features',candidateIds:[id]};
  assert.deepEqual(worldPolygonsCompositionGeometry(publication,row),geometry);
  assert.throws(()=>worldPolygonsCompositionGeometry(publication,{...row,candidateIds:[id,id]}));
});

test('the Australian Indian Ocean Territories require both original islands',()=>{
  const ids=['de540a9e-416f-43ee-ac9f-4187bd4ca9e1','0ddbd39d-1604-4f42-8446-983fcd76104a'];
  const polygons=ids.map((_,i)=>({type:'Polygon',coordinates:[[[3*i,0],[3*i+1,0],[3*i,1],[3*i,0]]]}));
  const publication={geometries:Object.fromEntries(ids.map((id,i)=>[id,polygons[i]])),
    sourceFeatures:Object.fromEntries(ids.map((id,i)=>[id,{genc:['CCK','CXR'][i],wkbSha256:'a'.repeat(64)}]))};
  const row={entityId:'state:IOA',method:'confirmed-original-features',candidateIds:ids};
  assert.deepEqual(worldPolygonsCompositionGeometry(publication,row),{type:'MultiPolygon',coordinates:polygons.map(p=>p.coordinates)});
  assert.throws(()=>worldPolygonsCompositionGeometry(publication,{...row,candidateIds:ids.slice(1)}));
});

test('a reviewed composite uses the original owner and member polygons from the same edition',()=>{
  const mainland=[[[0,0],[2,0],[2,2],[0,2],[0,0]]];
  const amended=[[[6,0],[7,0],[7,1],[6,1],[6,0]]];
  const owner={type:'Polygon',coordinates:mainland};
  const donor={type:'MultiPolygon',coordinates:[amended]};
  const row={ownerSourceEntityId:'state:BRA',entityId:'state:BRI',ownerFeatureId:'brazil'};
  assert.deepEqual(worldPolygonsReviewedGeometry(donor,row,owner),{type:'MultiPolygon',coordinates:[mainland,amended]});
  assert.throws(()=>worldPolygonsReviewedGeometry(donor,row),/original owner/);
  assert.throws(()=>worldPolygonsReviewedGeometry(donor,row,donor),/overlap/);
  const adjoining={type:'Polygon',coordinates:[[[2,0],[3,0],[3,2],[2,2],[2,0]]]};
  const joined=worldPolygonsReviewedGeometry(adjoining,row,owner);
  assert.deepEqual(joined,{type:'MultiPolygon',coordinates:[[[[0,0],[3,0],[3,2],[0,2],[0,0]]]]});
});

test('World Polygons replaces one display binding without changing the earlier territory',()=>{
  const older={type:'Polygon',coordinates:[[[0,0],[2,0],[0,2],[0,0]]]};
  const current={type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]};
  const generalized={type:'Polygon',coordinates:[[[0,0],[1,0],[0,0.75],[0,0]]]};
  const oldRef={id:'older',version:1},currentRef={id:'current',version:1},objectRef={domain:'territorial',id:'AAA'};
  const olderRow={objectRef,geometryRef:oldRef,validFrom:'1900-01-01',validTo:'1950-12-31',sourceVersionId:'old'};
  const currentRow={objectRef,geometryRef:currentRef,validFrom:'1951-01-01',validTo:null,sourceVersionId:'current'};
  const country={entityId:'AAA',geometries:[{...oldRef,geojson:older},{...currentRef,geojson:current}],
    sourceBindings:[olderRow,currentRow],timelineRecords:{geometryBindings:[
      {id:'old',objectRef,geometryRef:oldRef,validFrom:olderRow.validFrom,validTo:olderRow.validTo},
      {id:'current',objectRef,geometryRef:currentRef,validFrom:currentRow.validFrom,validTo:null},
    ]},identity:{properties:{metadata:{historicalTimeline:{entityId:'state:AAA',geometryVersions:[
      {versionId:'old',validFrom:olderRow.validFrom,validTo:olderRow.validTo},
      {versionId:'current',validFrom:currentRow.validFrom,validTo:null},
    ]}}}}};
  const featureId='00000000-0000-4000-a000-000000000001';
  const source=gzipSync(JSON.stringify({sourceLayer:'DoS_WP_11_4_G99_5',sourceCrs:'EPSG:4326',
    sourcePackageSha256:'55fab422ef09e35eb48d68141b9ece0ace86d4276dfe332a04dfd401c0bfc80c',
    current:[{entityId:'state:AAA',versionId:'current',outcome:'candidate',candidateIds:[featureId]}],
    geometries:{[featureId]:generalized}}));
  const reference={reference:'assets/data/builtin-world/source/world-polygons-11.4-g99_5.json.gz',
    sha256:createHash('sha256').update(source).digest('hex')};
  const next=reviewedEdition.applyWorldPolygonsDisplay(country,[{binding:currentRow,geometry:generalized,featureId}],reference);
  const {sourceBindings,timelineRecords,geometries}=next;
  assert.deepEqual(sourceBindings[0],olderRow);
  assert.deepEqual(timelineRecords.geometryBindings[0],country.timelineRecords.geometryBindings[0]);
  assert.deepEqual(geometries.find(g=>g.id===sourceBindings[1].geometryRef.id).geojson,generalized);
  assert.deepEqual(sourceBindings.map(row=>[row.validFrom,row.validTo]),country.sourceBindings.map(row=>[row.validFrom,row.validTo]));
  assert.equal(timelineRecords.geometryBindings[1].geometryRef.id,sourceBindings[1].geometryRef.id);
  assert.deepEqual(country.geometries[1].geojson,current);
  assert.equal(assertHistoricalCompiledChanges(next,country,{readDisplayEvidence:()=>source}),1);
  const edited=reviewedEdition.applyWorldPolygonsDisplay(country,[{binding:currentRow,geometry:{
    type:'Polygon',coordinates:[[[0,0],[1,0],[0,.8],[0,0]]],
  },featureId}],reference);
  assert.throws(()=>assertHistoricalCompiledChanges(edited,country,{readDisplayEvidence:()=>source}),/differs from selected World Polygons/);
});

test('World Polygons partitions one original feature and switches both display bindings on the same day',()=>{
  const rectangle=(w,s,e,n)=>({type:'Polygon',coordinates:[[[w,s],[e,s],[e,n],[w,n],[w,s]]]});
  const host=rectangle(0,0,5,4),mask=rectangle(-1,2,6,5);
  const {owner,member}=worldPolygonsPartitionGeometry(host,mask);
  assert.deepEqual(owner,rectangle(0,0,5,2));
  assert.deepEqual(member,rectangle(0,2,5,4));
  assert.throws(()=>worldPolygonsPartitionGeometry(host,rectangle(-1,5,6,7)),/two nonempty sides/);
  const period={displayValidFrom:'2026-11-26',previousDisplayThrough:'2026-11-25'};
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const edition={sourceLayer:'DoS_WP_11_4_G99_5',sourceCrs:'EPSG:4326',
    sourcePackageSha256:'55fab422ef09e35eb48d68141b9ece0ace86d4276dfe332a04dfd401c0bfc80c'};
  const original=gzipSync(JSON.stringify({...edition,current:[{entityId:'state:SOM',outcome:'candidate',candidateIds:['donor']}],geometries:{donor:host}}));
  const originalSource={reference:worldPolygonsDisplayEvidencePath(),sha256:hash(original)};
  const receipt=gzipSync(JSON.stringify({...edition,...period,originalSource,partitions:[{
    ownerEntityId:'state:SOM',memberEntityId:'state:SOL',featureId:'donor',mask,
    references:[{reference:'https://example.org/survey',sha256:'a'.repeat(64)},{reference:'https://example.org/map',sha256:'b'.repeat(64)}],
  }]}));
  const source={reference:worldPolygonsDisplayEvidencePath(hash(receipt),'partitions'),sha256:hash(receipt)};
  const readDisplayEvidence=path=>path===source.reference?receipt:original;
  for(const [entityId,validFrom,before,after] of [
    ['state:SOM',null,host,owner],['state:SOL','1991-05-18',rectangle(0,1,5,4),member],
  ]){
    const objectRef={domain:'territorial',id:entityId.slice(6)},geometryRef={id:'before',version:1};
    const binding={objectRef,geometryRef,validFrom,validTo:null,sourceVersionId:'current'};
    const country={entityId:objectRef.id,geometries:[{...geometryRef,geojson:before}],sourceBindings:[binding],
      timelineRecords:{geometryBindings:[{id:'binding',objectRef,geometryRef,validFrom,validTo:null}]},
      identity:{properties:{metadata:{historicalTimeline:{entityId,geometryVersions:[{versionId:'current',validFrom,validTo:null}]}}}}};
    const next=reviewedEdition.applyWorldPolygonsDisplay(country,[{binding,geometry:after,featureId:'donor'}],source,period);
    assert.equal(assertHistoricalCompiledChanges(next,country,{readDisplayEvidence}),1);
    for(const rows of [next.sourceBindings,next.timelineRecords.geometryBindings]){
      assert.deepEqual(rows.map(({validFrom,validTo})=>[validFrom,validTo]),[[validFrom,'2026-11-25'],['2026-11-26',null]]);
      const resolve=date=>next.geometries.find(g=>g.id===rows.find(row=>temporalContains(row,date)).geometryRef.id).geojson;
      assert.deepEqual(resolve('2026-11-25'),before);
      assert.deepEqual(resolve('2026-11-26'),after);
    }
  }
});

test('a reviewed waterway uses the exact midpoint of each surveyed cross section',()=>{
  const baseline='a'.repeat(40),entities=['state:AAA','state:BBB'];
  const arc=[[1,.03],[1.1,.5],[1,.97]],before=[[1,0],[1,1]];
  const section={before,beforeSha256:coordinateDigest(before),after:[before[0],...arc,before[1]]};
  const authority={schemaVersion:1,baseline,entities,kind:'surveyed-bank-midpoints',source:{reference:'https://example.org/water',sha256:'b'.repeat(64)},arcs:[{coordinates:arc,banks:[[[.99,.03],[1.01,.03]],[[1.09,.5],[1.11,.5]],[[.99,.97],[1.01,.97]]]}]};
  assert.doesNotThrow(()=>reviewedEdition.validateDisplayedBorderAuthority(authority,[section],{baseline,entities}));
  authority.arcs[0].banks[1][0][0]=1;
  assert.throws(()=>reviewedEdition.validateDisplayedBorderAuthority(authority,[section],{baseline,entities}),/bank midpoint/);
});

test('a reviewed shared arc updates only its reciprocal sections',()=>{
  const polygon=ring=>({type:'Polygon',coordinates:[ring]});
  const before=[polygon([[0,0],[1,0],[1,1],[0,1],[0,0]]),polygon([[1,0],[2,0],[2,1],[1,1],[1,0]])];
  const section=[[1,0],[1,1]],replacement=[[1,0],[1.1,.5],[1,1]];
  const change={before:section,beforeSha256:coordinateDigest(section),after:replacement};
  const expected=[polygon([[0,0],[1,0],[1.1,.5],[1,1],[0,1],[0,0]]),
    polygon([[1,0],[2,0],[2,1],[1,1],[1.1,.5],[1,0]])];
  assert.deepEqual(applyReviewedSharedArcs(before,[change]),expected);
  assert.deepEqual(applyReviewedSharedArcs(before,[change]),expected);
  const sections=validateReviewedPair(before,expected,[change],'source');
  const neighbor=(west,south,east,north)=>polygon([[west,south],[east,south],[east,north],[west,north],[west,south]]);
  assert.equal(reviewedBorderTouchesNeighbor(neighbor(1.02,.48,1.04,.52),sections),true);
  assert.equal(reviewedBorderTouchesNeighbor(neighbor(1.08,.08,1.09,.09),sections),false);
  assert.throws(()=>validateReviewedPair(before,[expected[0],before[1]],[change],'source'),/pair overlaps/);
  const gapChange={...change,after:[[1,0],[.9,.5],[1,1]]};
  const gap=[polygon([[0,0],[1,0],[.9,.5],[1,1],[0,1],[0,0]]),before[1]];
  assert.throws(()=>validateReviewedPair(before,gap,[gapChange],'source'),/pair exterior changed/);
  assert.throws(()=>applyReviewedSharedArcs(before,[{...change,beforeSha256:'stale'}]),/preimage/);
  assert.throws(()=>applyReviewedSharedArcs([before[0],before[0]],[change]),/reciprocal/);
});

test('a reciprocal border with collinear bridges passes topology verification',()=>{
  const north=[29.588147,64.991435],south=[29.633622,64.90715];
  const southEdge=[29.634573371937773,64.90615],northEdge=[29.58838526933377,64.992435];
  const west=29.587146999999998,east=29.634622,bottom=64.90615,top=64.992435;
  const polygon=(...ring)=>({type:'Polygon',coordinates:[[...ring,ring[0]]]});
  const before=[
    polygon([west,bottom],southEdge,south,north,northEdge,[west,top]),
    polygon(north,south,southEdge,[east,bottom],[east,top],northEdge),
  ];
  const old=[north,south];
  const change={before:old,beforeSha256:coordinateDigest(old),after:[north,
    [29.60598098219588,64.95838085619836],[29.619184800000028,64.95965900000004],
    [29.610994900000037,64.92731090000007],[29.615221100000042,64.91745700000007],
    [29.627422000770384,64.91864130148583],south]};
  const after=applyReviewedSharedArcs(before,[change]);
  assert.doesNotThrow(()=>validateReviewedPair(before,after,[change],'display'));
});

test('a modern border review preserves the historical geometry on both sides',()=>{
  const oldRef={id:'existing',version:1},newRef={id:'reviewed',version:1};
  const rows=[
    {id:'left',validFrom:'1914-08-01',validTo:null,geometryRef:oldRef},
    {id:'right',validFrom:'1991-08-27',validTo:null,geometryRef:oldRef},
  ];
  const versions=[{validFrom:null},{validFrom:'1991-08-27'}];
  const input={displayValidFrom:'2026-11-01',previousDisplayThrough:'2026-10-31'};
  const {previousDisplayThrough,...binding}=reviewedDisplayPeriod(rows,versions,input);
  for(const row of rows){
    const historical={...row,id:'historical',validFrom:'1900-01-01',validTo:'1910-12-31'};
    const updated=replaceReviewedDisplayBinding([historical,row],row,newRef,binding,previousDisplayThrough);
    assert.equal(updated[0],historical);
    assert.deepEqual(updated[1],{...row,validTo:input.previousDisplayThrough});
    assert.deepEqual(updated.filter(r=>temporalContains(r,'2026-10-31')).map(r=>r.geometryRef),[oldRef]);
    assert.deepEqual(updated.filter(r=>temporalContains(r,'2026-11-01')).map(r=>r.geometryRef),[newRef]);
    assert.notEqual(updated[1].id,updated[2].id);
  }
  assert.throws(()=>reviewedDisplayPeriod(rows,versions,{...input,previousDisplayThrough:'2026-11-01'}),/immediately follow/);
  assert.throws(()=>reviewedDisplayPeriod(rows,versions,{}),/explicit common/);
});

test('a verified display review can follow a stored shared-arc correction',()=>{
  const hash=value=>createHash('sha256').update(value).digest('hex');
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,0]]]};
  const geometrySha256=hash(JSON.stringify([geometry.type,geometry.coordinates]));
  const archive=new Map();
  const archived=(reference,value)=>{
    const bytes=Buffer.from(JSON.stringify(value)+'\n');
    archive.set(reference,bytes);
    return {reference,sha256:hash(bytes)};
  };
  const binding={entityId:'state:AAA',versionId:'current',validFrom:'2000-01-01',validTo:null,geometrySha256};
  const method='lossless-original-current-version-shared-arc',status='raw-source-only-not-display-approved';
  const originalReview=archived('reports/borders/validation/source.json',{schemaVersion:1,...binding,method,status});
  const before={entityId:binding.entityId,sourceInfo:{featureId:'AAA'},geometryVersions:[{
    versionId:binding.versionId,validFrom:binding.validFrom,validTo:null,geometry,
    modernBoundarySupplement:{adoptionMode:method,status,geometrySha256,sourceAdoptionReview:originalReview},
    historicalProvenance:{status:'retained'},
  }]};
  const next=structuredClone(before),version=next.geometryVersions[0];
  const reviewEvidence=archived('reports/borders/validation/display.json',{scope:'synthetic review'});
  const masterPath='assets/data/territorial-entities/source/geometries/sha256-'+hash(JSON.stringify(geometry)+'\n')+'.json';
  version.historicalProvenance.displayDetailReview={schemaVersion:1,status:'passed',...binding,
    method:'measured-detail-match',reason:'Fixed identical source boundaries',parameters:{},
    master:archived(masterPath,geometry),source:originalReview,comparison:{reference:reviewEvidence,
      arcSha256:geometrySha256,extent:[0,0,1,1],scaleDenominator:10000000,
      projection:{definition:'EPSG:3857',units:'metre',evidence:reviewEvidence}},
    visual:reviewEvidence,topology:{status:'passed',evidence:reviewEvidence,
      checks:['validity','shared-boundary','union','gaps-overlaps','connectivity','holes-islands','dates']},
    counterpartVersions:[{entityId:'state:BBB',versionId:'current',geometrySha256}],fixedAnchors:[[0,0],[1,0]],
  };
  const review=version.historicalProvenance.displayDetailReview;
  review.compiledDerivatives=[{...review,entityId:'AAA'}];
  const input={prefixes:['assets/data/territorial-entities/source/countries/state-AAA.json'],readEvidence:p=>archive.get(p)};
  assert.equal(assertHistoricalSourceStorageChanges(next,before,input),1);
  const withoutProvenance=structuredClone(before),withFirstReview=structuredClone(next);
  delete withoutProvenance.geometryVersions[0].historicalProvenance;
  delete withFirstReview.geometryVersions[0].historicalProvenance.status;
  assert.equal(assertHistoricalSourceStorageChanges(withFirstReview,withoutProvenance,input),1);
  assert.equal(assertHistoricalCompiledChanges({entityId:'AAA',
    identity:{properties:{metadata:{historicalTimeline:{geometryVersions:[version]}}}},
    sourceBindings:[{sourceVersionId:binding.versionId,validFrom:binding.validFrom,validTo:null,geometryRef:{id:'g',version:1}}],
    geometries:[{id:'g',version:1,geojson:geometry}],
  },null),1);
  version.historicalProvenance.status='different provenance';
  assert.throws(()=>assertHistoricalSourceStorageChanges(next,before,input),/only the display review/);
  version.historicalProvenance.status='retained';
  archive.delete(reviewEvidence.reference);
  assert.throws(()=>assertHistoricalSourceStorageChanges(next,before,input),/archived display evidence/);
});

test('the reviewed modern coast is selected without replacing historical land masks',()=>{
  const base={sha256:'a'.repeat(64)},historical={sha256:'b'.repeat(64)},asset={sha256:'c'.repeat(64)};
  const modern={validFrom:'2026-11-01',asset};
  const select=selectPhysicalLandAsset;
  assert.equal(select(base,modern,base,'2026-10'),base);
  assert.equal(select(base,modern,historical,'1922-06'),historical);
  assert.equal(select(base,modern,base,'2026-11'),asset);
  assert.equal(select(base,modern,base,null),base);
  assert.throws(()=>select(base,modern,historical,'2026-11'),/land derivative/);
});

import {builtinIdentityRegistry,builtinIdentityMetadata,projectBuiltinIdentityRegistry} from '../../src/data/builtin-country-identity.js';
test('canonical country identity separates normalized ID and simultaneous regime genealogy',()=>{
 const index={entities:[{entityId:'CHN'},{entityId:'TWN'},{entityId:'state:japanese-taiwan'},{entityId:'state:qing'}],countryObjects:{schemaVersion:1,sourcePath:'identity.json',sourceSha256:'a'.repeat(64),objects:[{countryId:'CHN',regimes:[{regimeId:'CHN',legacyRuntimeId:'CHN'},{regimeId:'TWN',legacyRuntimeId:'TWN'},{regimeId:'JTW',legacyRuntimeId:'state:japanese-taiwan'}]},{countryId:'QNG',regimes:[{regimeId:'QNG',legacyRuntimeId:'state:qing'}]}]}};
 const registry=builtinIdentityRegistry(index);
 assert.equal(registry.objects.length,2);assert.equal(registry.resolveCountry('CHN').regimes.length,3);
 assert.equal(registry.resolveObject('JTW'),registry.resolveObject('state:japanese-taiwan'));
 assert.equal(registry.resolveCountry('QNG').regimes[0].legacyRuntimeId,'state:qing');
 const raw=index.entities.map(({entityId:id})=>({id,properties:{metadata:{flagDataUrl:'flag:'+id}}}));
 const rows=builtinIdentityMetadata(raw,index);assert.equal(rows[2].properties.metadata.normalizedObjectId,'JTW');
 assert.equal(rows[2].properties.metadata.countryObjectId,'CHN');assert.equal(rows[2].properties.metadata.flagDataUrl,raw[2].properties.metadata.flagDataUrl);
 assert.equal(rows[2].id,raw[2].id);assert.equal(raw[2].properties.metadata.normalizedObjectId,undefined);
 const selected={...index,entities:[index.entities[1]],countryObjects:projectBuiltinIdentityRegistry(index,new Set(['TWN']))};
 assert.equal(builtinIdentityRegistry(selected).resolveCountry('CHN').regimes.length,1);
 const bad=structuredClone(index);bad.countryObjects.objects[1].regimes[0].regimeId='TWN';
 assert.throws(()=>builtinIdentityRegistry(bad),/duplicate|conflicting/i);
 assert.strictEqual(builtinIdentityMetadata(raw,{entities:index.entities}),raw);
});

import {builtinNormalizedRead,builtinRuntimeOwnerMapper} from '../../src/data/builtin-country-identity.js';
test('normalized runtime owner projection preserves immutable geometry and provenance',()=>{
 const identity={id:'state:example',properties:{metadata:{historicalTimeline:{entityId:'state:example',geometryBindings:[{objectRef:{domain:'territorial',id:'state:example'},geometryRef:{id:'shape',version:1}}]},occupationHistory:[{territorialOwnerId:'state:example',occupierId:'GBR'}]}}};
 const record={id:'original-event',objectRef:{domain:'territorial',id:'state:example'},parentId:'state:example',geometryRef:{id:'shape',version:1},validFrom:'1900-01-01',validTo:null};
 const index={entities:[{entityId:'state:example'},{entityId:'GBR'}],countryObjects:{schemaVersion:1,sourcePath:'ids.json',sourceSha256:'a'.repeat(64),runtimeIdentity:'normalized-v1',objects:[{countryId:'EXP',regimes:[{regimeId:'EXP',legacyRuntimeId:'state:example'}]},{countryId:'GBR',regimes:[{regimeId:'GBR',legacyRuntimeId:'GBR'}]}]}};
 const read={identities:[identity],records:{schemaVersion:3,lifetimes:[],geometryBindings:[record],parentRelations:[record],propertyBindings:[]}};
 const next=builtinNormalizedRead(index,read);assert.equal(next.identities[0].id,'EXP');assert.equal(next.records.geometryBindings[0].objectRef.id,'EXP');assert.equal(next.records.parentRelations[0].parentId,'EXP');assert.deepEqual(next.records.geometryBindings[0].geometryRef,record.geometryRef);assert.equal(next.records.geometryBindings[0].id,record.id);assert.equal(next.identities[0].properties.metadata.historicalTimeline.entityId,'state:example');assert.equal(next.identities[0].properties.metadata.historicalTimeline.geometryBindings[0].objectRef.id,'EXP');assert.equal(next.identities[0].properties.metadata.occupationHistory[0].territorialOwnerId,'EXP');assert.equal(builtinRuntimeOwnerMapper(index)('state:example'),'EXP');assert.equal(read.identities[0].id,'state:example');assert.equal(read.records.geometryBindings[0].objectRef.id,'state:example');
 const old={...index,countryObjects:{...index.countryObjects,runtimeIdentity:undefined}};assert.equal(builtinNormalizedRead(old,read).identities[0].id,'state:example');assert.equal(builtinRuntimeOwnerMapper(old),null);
});

import {createBuiltinCountryObjectCatalog} from '../../src/data/builtin-country-identity.js';
test('canonical object owns separate complete dated regime histories',()=>{
 const ids=['A','B'],records={schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]};
 for(const id of ids){let row={id:'event:'+id,objectRef:{domain:'territorial',id},validFrom:'1900-01-01',validTo:null};records.lifetimes.push(row);records.geometryBindings.push({...row,geometryRef:{id:'shape:'+id,version:1}});records.propertyBindings.push({...row,property:'name',value:{name:id}});}
 const index={entities:ids.map(entityId=>({entityId,geometryRefs:[{id:'shape:'+entityId,version:1}],coverage:[{validFrom:'1900-01-01',validTo:null}]})),readIndex:{identities:ids.map(id=>({id,properties:{name:id,metadata:{}}})),records},countryObjects:{schemaVersion:1,sourcePath:'ids.json',sourceSha256:'a'.repeat(64),runtimeIdentity:'normalized-v1',objects:[{countryId:'ABC',regimes:[{regimeId:'AAA',legacyRuntimeId:'A'},{regimeId:'BBB',legacyRuntimeId:'B'}]}]}};
 const c=createBuiltinCountryObjectCatalog(index);assert.equal(c.objects.length,1);assert.equal(c.get('ABC').regimes.length,2);assert.equal(c.regime('A'),c.regime('AAA'));assert.equal(c.regime('B').records.propertyBindings[0].value.name,'B');assert.equal(c.regime('BBB').records.geometryBindings[0].geometryRef.id,'shape:B');assert.equal(c.regime('AAA').records.lifetimes[0].objectRef.id,'AAA');assert.equal(index.readIndex.identities[0].id,'A');
});
