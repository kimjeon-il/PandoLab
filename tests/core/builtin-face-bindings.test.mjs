import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {gzipSync,gunzipSync} from 'node:zlib';
import {buildCountryBoundarySeed} from '../../scripts/lib/country-boundary-seed.mjs';
import {createCountryLabelAnchorComputer,resolveCountryLabelPositions} from '../../scripts/lib/country-label-anchor.mjs';
import {readFileSync} from 'node:fs';
import {PROJECT_SCHEMA_VERSION} from '../../src/runtime/version-contract.js';
import {historicalWorldCases} from '../fixtures/historical-world-cases.mjs';
import {compileBuiltinWorldCatalog,readBuiltinWorldFormalNames} from '../../tools/build/builtin-world-compiler.mjs';
import {buildBuiltinWorldNamePublication} from '../../tools/build/build-builtin-world.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const indexPath='assets/data/builtin-world/index.json';
function fixture(changed=false){
  const identities=[],entities=[],geometryAssets=[],files=new Map();
  const records={schemaVersion:3,lifetimes:[],geometryBindings:[],parentRelations:[],propertyBindings:[]};
  for(const [i,id] of ['CAN','FRA','DEU','ITA','ESP','GBR','NOR','SWE'].entries()){
    const objectRef={domain:'territorial',id};
    const source=Buffer.from(JSON.stringify({type:'Polygon',coordinates:[[[i,0],[i+1,0],[i,changed&&i===0?2:1],[i,0]]]}));
    const stored=gzipSync(source),sha256=hash(stored);
    const geometryRef={id:`territorial-face:world:${hash(source)}`,version:1};
    geometryAssets.push({...geometryRef,topology:true,contentSha256:hash(source),type:'MultiPolygon',decodedBytes:source.length});
    files.set(geometryRef.id,source);
    identities.push({id,properties:{entityKind:'general'}});
    entities.push({entityId:id,sha256,file:`countries/${id}-sha256-${sha256}.json.gz`,encoding:'gzip',compressedBytes:stored.length,decodedBytes:source.length,
      coverage:[{validFrom:i===0?'2026-01':null,validTo:null}],geometryRefs:[geometryRef]});
    records.lifetimes.push({id:`life:${id}`,objectRef,validFrom:i===0?'2026-01':null,validTo:null});
    records.geometryBindings.push({id:`shape:${id}`,objectRef,validFrom:i===0?'2026-01':null,validTo:null,geometryRef});
    records.parentRelations.push({id:`parent:${id}`,objectRef,validFrom:i===0?'2026-01':null,validTo:null,parentId:'',coverageMode:'explicit'});
  }
  const index={schema:'pandolab-builtin-world',schemaVersion:2,storageLayout:'descriptor-geometries-v1',
    template:{schemaVersion:PROJECT_SCHEMA_VERSION,format:'pandolab-project-state'},entities,geometryAssets,
    readIndex:{schemaVersion:1,identities,sourceHashes:entities.map(row=>row.sha256),records}};
  const bytes=Buffer.from(JSON.stringify(index));
  const manifestSpec={url:indexPath,sha256:hash(bytes),encoding:'identity',compressedBytes:bytes.length,decodedBytes:bytes.length};
  return {index,bytes,manifestSpec,files};
}

const formalNameEvidence = (entityId,ko,validFrom,options={})=>{
 const sourceUrl='https://example.test/official/names';
 return {entityId,ko,validFrom,dateBasis:'effective-date',sources:[sourceUrl],
  dateEvidence:{date:validFrom,sourceUrl,statement:'The cited instrument states that the name takes effect on '+validFrom},...options};
};

test('a composite country accepts names only from its recorded representative',()=>{
 const {index}=fixture();
 const sourceId='source:CAN',minorId='source:minor',entry=index.entities[0],readIndex=index.readIndex;
 const timelineRecords=Object.fromEntries(Object.entries(readIndex.records).map(([key,value])=>
  [key,Array.isArray(value)?value.filter(row=>row.objectRef.id==='CAN'):value]));
 const priorName={id:'historical-world:names:CAN:0',objectRef:{domain:'territorial',id:'CAN'},property:'name',validFrom:'2026-01-01',validTo:null,
  value:{name:'캐나다',nameExplicit:true,names:{ko:{common:'캐나다'},en:{common:'Canada'}}}};
 timelineRecords.propertyBindings.push(priorName);
 const country={schemaVersion:3,entityId:'CAN',identity:{id:'CAN',properties:{name:'캐나다',entityKind:'general',
  metadata:{historicalTimeline:{entityId:sourceId,sourceEntityIds:[sourceId,minorId]}}}},geometryRefs:entry.geometryRefs,sourceBindings:[],timelineRecords};
 const raw=Buffer.from(JSON.stringify(country)),bytes=gzipSync(raw);
 Object.assign(entry,{sha256:hash(bytes),compressedBytes:bytes.length,decodedBytes:raw.length});
 entry.file='countries/CAN-sha256-'+entry.sha256+'.json.gz';
 index.readIndex.sourceHashes[0]=entry.sha256;
 index.inputHashes={sourceRevisions:{[sourceId]:'old',[minorId]:'unchanged'}};
 index.sourceIdentities=[{projectEntityId:'CAN',sourceEntityIds:[sourceId,minorId],sourceFeatureIds:['CAN','minor']}];
 const preferred={entityId:sourceId,names:{ko:'캐나다'},lifetime:{validFrom:'2026-01',validTo:null}};
 const updated={...preferred,nameVersions:[{...preferred.lifetime,names:{ko:{common:'캐나다',formal:'캐나다'}}}]};
 const options={sourceIndex:{entities:[{entityId:sourceId,sha256:'new'},{entityId:minorId,sha256:'irrelevant'}]},
  previousIndex:index,readSource:id=>({...updated,entityId:id}),readPreviousSource:id=>({...preferred,entityId:id}),readCountry:()=>bytes};
 const files=buildBuiltinWorldNamePublication({...options,entityIds:[sourceId]});
 const next=JSON.parse(files.get('index.json'));
 assert.deepEqual(next.geometryAssets,[...index.geometryAssets].sort((a,b)=>a.id.localeCompare(b.id)));
 assert.equal(next.inputHashes.sourceRevisions[minorId],'unchanged');
 assert.equal(next.readIndex.records.propertyBindings.find(row=>row.objectRef.id==='CAN'&&row.property==='name').value.names.ko.formal,'캐나다');
 assert.throws(()=>buildBuiltinWorldNamePublication({...options,entityIds:[minorId]}),/representative/);
 const unchangedSource={entities:[{entityId:sourceId,sha256:'old'}]};
 const shouldNotRead=()=>assert.fail('Name-only rebuild must not read unchanged raw coordinates');
 const formal=buildBuiltinWorldNamePublication({entityIds:[sourceId],previousIndex:index,readCountry:()=>bytes,
  sourceIndex:unchangedSource,readSource:shouldNotRead,readPreviousSource:shouldNotRead,
  formalNames:readBuiltinWorldFormalNames({schema:'pandolab-builtin-formal-names',schemaVersion:1,
   names:[formalNameEvidence(sourceId,'캐나다','2026-11-21')]})});
 const formalIndex=JSON.parse(formal.get('index.json'));
 const names=formalIndex.readIndex.records.propertyBindings.filter(row=>row.objectRef.id==='CAN'&&row.property==='name');
 assert.deepEqual(names.map(row=>[row.validFrom,row.validTo,row.value.names]),[
  ['2026-01-01','2026-11-20',priorName.value.names],
  ['2026-11-21',null,{ko:{common:'캐나다',formal:'캐나다'},en:{common:'Canada'}}],
 ]);
 assert.deepEqual(formalIndex.inputHashes.sourceRevisions,index.inputHashes.sourceRevisions);
 const corrected=buildBuiltinWorldNamePublication({entityIds:[sourceId],previousIndex:formalIndex,
  readCountry:file=>formal.get(file),sourceIndex:unchangedSource,readSource:shouldNotRead,readPreviousSource:shouldNotRead,
  formalNames:readBuiltinWorldFormalNames({schema:'pandolab-builtin-formal-names',schemaVersion:1,
   names:[formalNameEvidence(sourceId,'수정된 정식명','2026-12-01',{validTo:'2026-12-31'})]})});
 const revised=JSON.parse(corrected.get('index.json')).readIndex.records.propertyBindings
  .filter(row=>row.objectRef.id==='CAN'&&row.property==='name');
 assert.deepEqual(revised.map(row=>[row.validFrom,row.validTo,row.value.names.ko.formal??null]),[
  ['2026-01-01','2026-11-30',null],
  ['2026-12-01','2026-12-31','수정된 정식명'],
  ['2027-01-01',null,null],
 ]);
 const deferred=buildBuiltinWorldNamePublication({entityIds:[sourceId],previousIndex:formalIndex,
  readCountry:file=>formal.get(file),readSource:shouldNotRead,
  formalNames:readBuiltinWorldFormalNames({schema:'pandolab-builtin-formal-names',schemaVersion:1,
   names:[],deferred:[{entityId:sourceId,ko:'캐나다',reason:'The available publication does not date the name use.'}]})});
 const deferredIndex=JSON.parse(deferred.get('index.json'));
 assert.deepEqual(deferredIndex.readIndex.records.propertyBindings
  .filter(row=>row.objectRef.id==='CAN'&&row.property==='name'),[priorName]);
 assert.deepEqual(deferredIndex.geometryAssets,formalIndex.geometryAssets);
 assert.deepEqual(deferredIndex.inputHashes.sourceRevisions,formalIndex.inputHashes.sourceRevisions);
});

test('island labels exclude remote territory, cross the date line and avoid occupied water',()=>{
 const compute=createCountryLabelAnchorComputer(readFileSync(new URL('../../assets/js-vendor/d3.min.js',import.meta.url)));
 const box=x=>[[[x-.25,0],[x-.25,1],[x+.25,1],[x+.25,0],[x-.25,0]]];
 const isles=(...xs)=>({geometry:{type:'MultiPolygon',coordinates:xs.map(box)}});
 const group=isles(-1,1,20),foreign=isles(0),pacific=isles(-179,179);
 const [open,,seam]=resolveCountryLabelPositions([group,foreign,pacific],[[0,2],[1]],compute);
 assert.equal(open.groupAreaKm2,compute(isles(-1,1)).groupAreaKm2);
 assert.equal(open.groupWidthKm,compute(isles(-1,1)).groupWidthKm);
 assert.ok(open.groupWidthKm>4*compute(isles(-1)).groupWidthKm);
 assert.ok(Math.abs(open.groupWidthKm-seam.groupWidthKm)<1e-8);
 assert.deepEqual(open.coordinate,[0,.5]);
 assert.equal(Math.abs(seam.coordinate[0]),180);
 const [blocked]=resolveCountryLabelPositions([group,foreign],[[0],[0,1]],compute);
 assert.equal(Math.abs(blocked.coordinate[0]),1);
 assert.ok(blocked.groupWidthKm>270);
 assert.deepEqual(compute(group).coordinate,[0,.5]);
});

test('current boundary seeds retain the exact selected shapes and reject corrupt inputs',()=>{
 const world=fixture(),computeLabelAnchor=createCountryLabelAnchorComputer(readFileSync(new URL('../../assets/js-vendor/d3.min.js',import.meta.url)));
 const options={index:world.index,month:'2026-11',catalogSha256:world.manifestSpec.sha256,algorithmSha256:'algorithm',computeLabelAnchor,readGeometryAssets:paths=>new Map(paths.map(path=>[path,world.files.get(path)]))};
 const buildSeed=opts=>{
   const features=opts.index.entities.filter(e=>!e.coverage[0].validFrom||e.coverage[0].validFrom<=opts.month).map(entry=>{
     const asset=opts.index.geometryAssets.find(a=>a.id===entry.geometryRefs[0].id);
     const data=opts.readGeometryAssets([asset.id]).get(asset.id);
     if(data.length!==asset.decodedBytes)throw Error('Invalid face projection');
     return {id:entry.entityId,asset,geometry:JSON.parse(data)};
   });
   return buildCountryBoundarySeed({...opts,features,labels:features.map(computeLabelAnchor)});
 };
 const first=buildSeed(options),decoded=JSON.parse(gunzipSync(first.bytes));
 assert.equal(Object.keys(decoded.signatures).length,8);assert.equal(first.spec.sha256,hash(first.bytes));
 assert.deepEqual(first,buildSeed(options));
 assert.equal(Object.keys(first.labelAnchors).length,8,'current shapes have precomputed anchors from the maintained label algorithm');
 const point=first.labelAnchors.CAN.coordinates;assert.ok(point.every(value=>value>0)&&point[0]+point[1]<1,'the derived anchor stays within the fixture triangle');
 assert.deepEqual(first.labelAnchors,decoded.labelAnchors);
 assert.equal(Object.hasOwn(first.spec,'labelAnchors'),false,'the startup receipt does not inline the coordinate table');
 const past=buildSeed({...options,month:'2025-11'}),pastSeed=JSON.parse(gunzipSync(past.bytes));
 assert.equal(Object.keys(pastSeed.signatures).length,7);
 assert.deepEqual(Object.keys(past.labelAnchors),Object.keys(pastSeed.signatures));
 assert.equal(Object.hasOwn(past.labelAnchors,'CAN'),false);
 assert.throws(()=>buildSeed({...options,algorithmSha256:'changed',readGeometryAssets:paths=>new Map(paths.map(path=>[path,Buffer.from('corrupt')]))}),/Invalid face projection/);
});

test('a fresh builtin compilation applies the dated formal name source and preserves earlier names and geometry',()=>{
 const fixture=historicalWorldCases();
 const selections=fixture.currentSnapshot.entityRefs.map(entityId=>{
  const entity=fixture.entities.find(row=>row.entityId===entityId);
  return {entityId,geometryVersionId:entity.geometryVersions[0].versionId};
 });
 const input={entities:fixture.entities,view:{schemaVersion:1,id:'world-test',selections,sourceInfo:{collectionMetadata:{}}},
  currentWorld:fixture.currentWorld,policy:fixture.policy,displayPolicy:fixture.displayPolicy};
 const id=selections[0].entityId;
 const baseline=compileBuiltinWorldCatalog(input);
 const nameEntry=formalNameEvidence(id,'테스트 정식 국명','2026-11-21');
 const priorEntry=formalNameEvidence(id,'테스트 이전 국명','2026-10-15',{validTo:'2026-10-30'});
 const source={schema:'pandolab-builtin-formal-names',schemaVersion:1,names:[nameEntry,priorEntry]};
 const rebuilt=compileBuiltinWorldCatalog({...input,formalNames:readBuiltinWorldFormalNames(source)});
 const getCountry=output=>{
  const {projectEntityId}=output.index.sourceIdentities.find(row=>row.sourceEntityIds.includes(id));
  return output.countries.find(country=>country.entityId===projectEntityId);
 };
 const before=getCountry(baseline),after=getCountry(rebuilt);
 const names=country=>country.timelineRecords.propertyBindings.filter(row=>row.property==='name');
 const earlier=names(before).at(-1),updated=names(after).at(-1);
 assert.equal(updated.validFrom,'2026-11-21');
 assert.deepEqual(updated.value.names.ko,{...earlier.value.names.ko,formal:'테스트 정식 국명'});
 assert.deepEqual(names(after).slice(-4).map(row=>[row.validFrom,row.validTo,row.value.names.ko.formal??null]),[
  [earlier.validFrom,'2026-10-14',earlier.value.names.ko.formal??null],
  ['2026-10-15','2026-10-30','테스트 이전 국명'],
  ['2026-10-31','2026-11-20',earlier.value.names.ko.formal??null],
  ['2026-11-21',earlier.validTo,'테스트 정식 국명'],
 ]);
 const omitNames=country=>({...country,timelineRecords:{...country.timelineRecords,
  propertyBindings:country.timelineRecords.propertyBindings.filter(row=>row.property!=='name')}});
 assert.deepEqual(omitNames(after),omitNames(before));
 assert.deepEqual(rebuilt.coverageReport,baseline.coverageReport);
 assert.throws(()=>readBuiltinWorldFormalNames({...source,names:[nameEntry,nameEntry]}),/duplicate/i);
 assert.throws(()=>readBuiltinWorldFormalNames({...source,names:[nameEntry,{...priorEntry,validTo:'2026-11-21'}]}),/overlap/i);
});

test('formal name date evidence distinguishes actual dated use from publication metadata',()=>{
 const accepted=formalNameEvidence('source:AZE','아제르바이잔 공화국','1995-11-12',{dateBasis:'documented-use'});
 const source={schema:'pandolab-builtin-formal-names',schemaVersion:1,names:[accepted]};
 assert.deepEqual(readBuiltinWorldFormalNames(source).get('source:AZE'),[
  {ko:'아제르바이잔 공화국',start:[1995,11,12],end:null},
 ]);
 const monthly=formalNameEvidence('source:GIN','기니 인민혁명공화국','1978-11',{dateBasis:'documented-use'});
 const earlier=formalNameEvidence('source:GIN','기니 공화국','1958-10-02',{validTo:'1978-10'});
 assert.deepEqual(readBuiltinWorldFormalNames({...source,names:[earlier,monthly]}).get('source:GIN'),[
  {ko:'기니 공화국',start:[1958,10,2],end:[1978,10,31]},
  {ko:'기니 인민혁명공화국',start:[1978,11,1],end:null},
 ]);
 assert.throws(()=>readBuiltinWorldFormalNames({...source,names:[{...earlier,validTo:'1978-11'},monthly]}),/overlap/i);
 assert.throws(()=>readBuiltinWorldFormalNames({...source,names:[formalNameEvidence('source:GIN','기니 공화국','1978')]}),/Invalid builtin formal name/i);
 for(const row of [{...accepted,validFrom:'2012-05-21',dateEvidence:undefined},
  {...accepted,dateBasis:'publication-date'},
  {...accepted,validFrom:'2012-05-21'},
  {...accepted,dateEvidence:{...accepted.dateEvidence,sourceUrl:'https://example.test/unlinked'}},
 ])assert.throws(()=>readBuiltinWorldFormalNames({...source,names:[row]}),/date evidence/i);
});


test('the catalog rejects persisted polygon files and admits only face metadata',async()=>{
 const {builtinGeometryAssets}=await import('../../src/data/builtin-country-files.js');
 const {index}=fixture();
 assert.equal(builtinGeometryAssets(index).length,8);
 index.geometryAssets[0].file='geometries/old.gz';
 assert.throws(()=>builtinGeometryAssets(index),/topology/);
});
