import {createMapRecordRecipe} from '../../../scripts/lib/map-build-recipes.mjs';
import {globeHistoryMonths} from '../../../scripts/lib/globe-history-months.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, gunzipSync } from 'node:zlib';
import { decodeGlobeMesh, globeTerritoryKey } from '../../../src/rendering/globe-mesh.js';
import { combineGlobeCountryMeshes } from '../../../scripts/lib/globe-packet-geometry.mjs';
import { globeVector } from '../../../src/rendering/globe-camera.js';
import * as globeAssets from '../../../scripts/lib/globe-preview-assets.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createMapBuildReuse } from '../../../scripts/lib/map-build-reuse.mjs';

function fixtureHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

import {encodeFaceTopology} from '../../../tools/data/face-topology.mjs';
function fixtureFaces(records,paths){
  const owners=new Map(),arcs=new Map();
  for(const [face,from,to,ids] of records){
    if(!owners.has(face))owners.set(face,[]);
    owners.get(face).push({from,to,ids:JSON.parse(ids)});
  }
  paths.forEach(([left,right],i)=>arcs.set(i+1,{left,right}));
  return encodeFaceTopology({owners,arcs,periods:[],alternates:new Map(),
    arcPath:id=>paths[id-1][2].map(raw=>({raw,xy:raw}))},{}).files;
}

test('dated face transfer reuses GPU geometry and changes the owner picked at the same point',async()=>{
  const {readGlobeFaces,createFaceTiers}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {resolveGlobeFacePaint}=await import('../../../src/rendering/globe-face-ownership.js');
  const {buildGlobeSpatialIndex}=await import('../../../src/rendering/globe-spatial-partition.js');
  const {pickGlobeSlotsCooperative}=await import('../../../src/rendering/globe-picking.js');
  const records=[[1,'1945-01-01','1946-04-06','["P"]'],[1,'1946-04-07','1990-12-31','["P","A"]'],
    [2,'1945-01-01','1990-12-31','["P"]']];
  const path=[[20,54],[21,54],[21,55],[20,55],[20,54]];
  const tiny=[[1,1],['100000000000000000001/100000000000000000000',1],[1,2],[1,1]];
  const blobs=fixtureFaces(records,[[1,0,path],[2,0,tiny]]);
  const data=readGlobeFaces(file=>blobs.get(file));
  assert.deepEqual(data.resolveEntityFaces('P','1946-04-06','direct'),[1,2]);
  assert.deepEqual(data.resolveEntityFaces('P','1946-04-07','direct'),[2]);
  assert.deepEqual(data.resolveEntityFaces('P','1946-04-07'),[1,2]);
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const asset=facePeriods(data).get('A')[0].ref;
  assert.throws(()=>createFaceTiers(data,[{objectRef:{domain:'territorial',id:'A'},
    geometryRef:{id:'legacy',version:1},validFrom:'1946-04-07',validTo:'1990-12-31'}]),/Stale face/);
  const tiers=createFaceTiers(data,[{objectRef:{domain:'territorial',id:'A'},geometryRef:asset,
    validFrom:'1946-04-07',validTo:'1990-12-31'}]);
  assert.equal(tiers({id:'P',asset}),null);
  assert.equal(tiers({id:'A',asset:{...asset,version:2}}),null);
  const republic=tiers({id:'A',asset});
  const saved=new Map();
  const reuse={get:(kind,key)=>saved.get(JSON.stringify([kind,key])),
    put:(kind,key,value)=>saved.set(JSON.stringify([kind,key]),value)};
  const grant={objectRef:{domain:'territorial',id:'A'},geometryRef:asset,validFrom:'1946-04-07',validTo:'1990-12-31'};
  createFaceTiers(data,[grant],reuse)({id:'A',asset});
  const fresh=readGlobeFaces(file=>blobs.get(file));
  const source=fresh.feature(1,'1946-04-08');
  Object.defineProperty(source,'geometry',{get(){throw Error('unexpected retriangulation');}});
  const reused=createFaceTiers(fresh,[{...grant,validFrom:'1946-04-08'}],reuse);
  assert.deepEqual(reused({id:'A',asset}),republic);
  assert.equal(republic.length,3);
  assert.deepEqual(republic[0].vertices,data.feature(1,'1946-04-07').geometry.vertices);
  const {packets,histories,collapsedByLod}=await data.prepare([2,1],'1946-04-06');
  assert.deepEqual(collapsedByLod,[[2],[2],[2]]);
  assert.equal((await data.prepare([1,2],'1946-04-07')).packets,packets);
  const palette=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#0000ff'}]]);
  const first=resolveGlobeFacePaint(histories,'1946-04-06',palette);
  const next=resolveGlobeFacePaint(histories,'1946-04-07',palette,first);
  assert.deepEqual(next.changes,[[0,palette.get('A')]]);
  assert.deepEqual(resolveGlobeFacePaint(histories,'1946-04-08',palette,next).changes,[]);
  const point=globeVector([20.51,54.71]);
  const ray={origin:point.map(x=>2*x),direction:point.map(x=>-x),start:0,end:2};
  for(const packet of packets){
    const mesh=decodeGlobeMesh(packet);
    const slots=await pickGlobeSlotsCooperative(mesh,buildGlobeSpatialIndex(mesh),ray);
    assert.deepEqual(slots.map(slot=>first.owners[slot]),['P']);
    assert.deepEqual(slots.map(slot=>next.owners[slot]),['A']);
  }
});

test('territorial face keeps rational junctions, holes and touching islands before display rounding',async()=>{
  const {triangulateFace,refineFaceMesh}=await import('../../../scripts/lib/globe-face-triangulation.mjs');
  const path=points=>points.map(xy=>({raw:xy,xy}));
  const shell=path([[0,0],[4,0],[4,4],[0,4],[0,0]]);
  const hole=path([[1,1],[1,3],[3,3],[3,1],[1,1]]);
  const island=path([[4,4],[5,4],[4,5],[4,4]]);
  const face=triangulateFace([hole,island,shell],1);
  for(const {vertices:v,indices:t} of [face,refineFaceMesh(face,.499)]){
    let area=0;
    for(let i=0;i<t.length;i+=3){
      const a=2*t[i],b=2*t[i+1],c=2*t[i+2];
      const cross=(v[b]-v[a])*(v[c+1]-v[a+1])-(v[c]-v[a])*(v[b+1]-v[a+1]);
      assert.ok(cross>0);
      area+=cross/2;
    }
    assert.equal(area,12.5);
  }
  const thin=path([[1,1],[1,1],[1,2],[1,1]]);
  thin[1].raw=['100000000000000000001/100000000000000000000',1];
  assert.equal(triangulateFace([thin],2).indices.length,3);
  assert.throws(()=>triangulateFace([shell.slice(1)],3),/Open boundary/);
});

function fixturePolygon(left, bottom, width = 1) {
  return { type: 'Polygon', coordinates: [[
    [left,bottom], [left+width,bottom], [left+width,bottom+1], [left,bottom+1], [left,bottom],
  ]] };
}

import {readGlobeFaces as readFixtureFaces} from '../../../scripts/lib/globe-territorial-faces.mjs';
import {facePeriods as fixturePeriods} from '../../../scripts/lib/globe-face-periods.mjs';
function reuseFixture({ lakeWidth = 1, countryWidth = 1, custom=false } = {}) {
  const files = new Map();
  const records = { schemaVersion: 3, lifetimes: [], geometryBindings: [], parentRelations: [], propertyBindings: [] };
  const geometryAssets = [], entities = [], identities = [];
  for (const [id, geometry] of [
    ['country-a', fixturePolygon(0,0,1)], ['country-b',fixturePolygon(1,0,countryWidth)],
    ['country-c', fixturePolygon(10,10)], ['country-d',fixturePolygon(11,10)],
  ]) {
    const objectRef = { domain:'territorial', id }, dates = { validFrom: '1900-01-01', validTo: null };
    const raw = Buffer.from(JSON.stringify(geometry)), stored = gzipSync(raw), sha256 = fixtureHash(stored);
    const ref = { id, version:1 }, file = id+'.gz';
    files.set(file,stored);
    geometryAssets.push({ ...ref,type:'Polygon',sha256,file,encoding:'gzip',compressedBytes:stored.length,
      decodedBytes:raw.length,contentSha256:fixtureHash(raw) });
    entities.push({entityId:id,sha256,geometryRefs:[ref]});
    identities.push({id,properties:{entityKind:'general'}});
    records.lifetimes.push({ id:id+'-lifetime', objectRef,...dates });
    records.geometryBindings.push({ id:id+'-shape', objectRef,geometryRef:ref,...dates });
    records.parentRelations.push({ id:id+'-parent', objectRef,parentId:'',coverageMode:'explicit',...dates });
  }
  const territorial = { entities,geometryAssets,readIndex:{schemaVersion:1,sourceHashes:entities.map(row=>row.sha256),
    identities,records} };

  if(!custom){
    const graph=fixtureFaces(entities.map(({entityId},i)=>[i+1,'1900-01-01','9999-12-31',JSON.stringify([entityId])]),
      geometryAssets.map((a,i)=>[i+1,0,JSON.parse(gunzipSync(files.get(a.file))).coordinates[0]]));
    for(const [file,bytes] of graph)files.set(file,bytes);
    const periods=fixturePeriods(readFixtureFaces(p=>graph.get(p)));
    entities.forEach((entry,i)=>{
      const {ref}=periods.get(entry.entityId)[0],a=geometryAssets[i];
      geometryAssets[i]={...ref,type:'MultiPolygon',topology:true,decodedBytes:a.decodedBytes,contentSha256:a.contentSha256};
      entry.geometryRefs=[ref];
      records.geometryBindings[i].geometryRef=ref;
    });
  }
  // Two tiny lakes in the same source pack. Editing the first lake changes
  // the packed file identity without changing the second lake's mesh input.
  const packHeader = Buffer.alloc(12);
  packHeader.writeUInt32LE(0x46485741);
  packHeader.writeUInt16LE(4,4);
  packHeader.writeUInt32LE(2,8);
  const parts=[packHeader], features=[];
  for (const [index,geometry] of [fixturePolygon(3,2,lakeWidth),fixturePolygon(6,4)].entries()) {
    const fid=index+1, ring=geometry.coordinates[0], data=[1,1,ring.length];
    let lng=0,lat=0;
    function varint(signed){
      let word=((signed<<1)^(signed>>31))>>>0;
      while(word>=128){data.push((word&127)|128);word>>>=7;}
      data.push(word);
    }
    for(const [lon,y] of ring){
      const x=Math.round(lon*1e6), nextY=Math.round(y*1e6);
      varint(x-lng);varint(nextY-lat);
      lng=x;lat=nextY;
    }
    const header=Buffer.alloc(44);
    header.writeUInt32LE(fid);
    header.writeUInt32LE(fid,4);
    header.writeUInt8(2,8);
    header.writeUInt8(3,10);
    header.writeUInt16LE(1,14);
    const [first,second,third]=ring;
    [first[0],first[1],second[0],third[1]].forEach((v,i)=>header.writeInt32LE(Math.round(v*1e6),20+4*i));
    header.writeUInt32LE(data.length,36);
    parts.push(header,Buffer.from(data));
    features.push({fid,logicalFid:fid,awId:'lake-'+fid,category:'lake',layerId:'lakes_base'});
  }
  const shard=gzipSync(Buffer.concat(parts)), index=Buffer.alloc(35);
  index.writeUInt32LE(0x34495741);
  index.writeUInt16LE(4,4);
  index.writeUInt32LE(1,16);
  index.writeUInt32LE(1,20);
  index.writeUInt32LE(shard.length,30);
  const compressedIndex=gzipSync(index), metadata=gzipSync(JSON.stringify({version:5,features}));
  const bytes=Buffer.concat([compressedIndex,metadata,shard]);
  const container={url:'lakes.bin',bytes:bytes.length,sha256:fixtureHash(bytes)};
  const section=(compressed,offset)=>({offset,bytes:compressed.length,sha256:fixtureHash(compressed)});
  const land=Buffer.from(JSON.stringify(fixturePolygon(20,25))),landStored=gzipSync(land);
  files.set('land.gz',landStored);
  return {
    territorial,faceEdition:true,
    physical:{
      asset:{url:'land.gz',encoding:'gzip',compressedBytes:landStored.length,decodedBytes:land.length,sha256:fixtureHash(landStored)},
      waterObjects:{identities:[],geometries:[],timelineRecords:{...records,lifetimes:[],geometryBindings:[],parentRelations:[]}},
    },
    prepared:{},month:'2026-12',hydroPath:'lakes.json',
    hydro:{container,index:section(compressedIndex,0),metadata:{core:section(metadata,compressedIndex.length)},
      shards:[{id:0,...section(shard,compressedIndex.length+metadata.length)}],stages:[{minZoom:6}]},
    readPinnedData:path=>path==='lakes.bin'?bytes:files.get(path)??files.get(path.replace(/^assets\/data\//,'')),
    readGeometryAssets:paths=>new Map(paths.map(path=>[path,files.get(path)])),
    boundaryIdentity:{catalogSha256:'b'.repeat(64),algorithmSha256:'c'.repeat(64)},
    computeLabelAnchor:()=>null,baseInputs:[countryWidth],hydroInputs:[container.sha256],
  };
}

test('face edition builds borders, labels and inspection without reading converted polygons',async()=>{
  const {readGlobeFaces}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {outlineCoordinates}=await import('../../../src/geometry/face-outline.js');
  const {createHistoryShapeInspection}=await import('../../../src/document/history-shape-inspection.js');
  const fixture=reuseFixture({custom:true}),parent='state:soviet-union';
  fixture.territorial=JSON.parse(JSON.stringify(fixture.territorial).replaceAll('country-a',parent));
  const blobs=fixtureFaces([1,2,3,4,5].map(i=>[i,'1900-01-01','2050-12-31',JSON.stringify([i<3?parent:'country-'+['b','c','d'][i-3]])]),[
    [1,0,[[.5,1],[0,1],[0,0],[.5,0]]],[1,2,[[.5,0],[.5,1]]],
    [2,0,[[.5,0],[1,0]]],[2,3,[[1,0],[1,1]]],[2,0,[[1,1],[.5,1]]],
    [3,0,[[1,0],[2,0],[2,1],[1,1]]],
    [4,0,fixturePolygon(10,10).coordinates[0]],[5,0,fixturePolygon(11,10).coordinates[0]],
  ]);
  for(const [id,[period]] of facePeriods(readGlobeFaces(path=>blobs.get(path)))){
    const {entities,geometryAssets,readIndex}=fixture.territorial;
    const binding=readIndex.records.geometryBindings.find(b=>b.objectRef.id===id);
    const a=geometryAssets.find(a=>a.id===id);
    geometryAssets[geometryAssets.indexOf(a)]={...period.ref,topology:true,type:'MultiPolygon',contentSha256:a.contentSha256,decodedBytes:a.decodedBytes};
    entities.find(e=>e.entityId===id).geometryRefs=[period.ref];
    binding.geometryRef=period.ref;
    binding.validTo=period.to;
    for(const group of [readIndex.records.lifetimes,readIndex.records.parentRelations])
      group.find(row=>row.objectRef.id===id).validTo=period.to;
  }
  const labels=new Map();
  const options={...fixture,faceEdition:true,
    readPinnedData:path=>blobs.get(path)??fixture.readPinnedData(path),
    readGeometryAssets:paths=>{
      assert.ok(paths.every(path=>!path.includes(parent)&&path!=='country-b.gz'));
      return fixture.readGeometryAssets(paths);
    },
    computeLabelAnchor:feature=>{labels.set(feature.id,feature.geometry);return null;},
  };
  for(const development of [undefined,{project:'example'}]){
    const result=await globeAssets.buildGlobePreviewAssets({...options,development});
    const catalog=JSON.parse(gunzipSync(result.assets.get(result.historyBounds.url)));
    const inspection=createHistoryShapeInspection(fixture.territorial,catalog.bindings);
    const key=inspection.periods(parent)[0].asset.outline;
    assert.equal(catalog.schemaVersion,2);
    assert.equal(catalog.outlines[key].length,1);
    assert.deepEqual(outlineCoordinates(catalog.outlines[key],catalog.arcs),labels.get(parent).coordinates);
    assert.deepEqual(catalog.bounds[key],[[0,0,1,1]]);
    const {segments}=JSON.parse(gunzipSync(result.boundarySeed.bytes));
    assert.ok(segments.some(segment=>JSON.stringify(segment).includes(parent)));
  }
});

test('development history keeps the startup slots and materializes only the requested period', async()=>{
  const fixture=reuseFixture();
  const records=fixture.territorial.readIndex.records;
  for(const group of [records.geometryBindings,records.lifetimes,records.parentRelations])group[1].validTo='1950-12-31';
  const current=await globeAssets.buildGlobePreviewAssets({...fixture,development:{project:'example'}});
  const {preview}=current;
  assert.equal(preview.countrySlots.length,3);
  assert.equal(preview.historySlotCount,1);
  assert.equal([...current.assets.keys()].some(path=>path.includes('/historical/')),false);
  const startup={keys:preview.developmentHistory.keys,physical:preview.physical.identity,
    base:preview.countrySlots.map(row=>globeTerritoryKey(row.id,row.geometry))};
  const result=await globeAssets.buildGlobePreviewAssets({...fixture,development:{startup,target:'1945-05'}});
  const value=JSON.parse(gunzipSync(result.assets.get(result.catalog.url)));
  assert.deepEqual(value.historicalCountries.map(row=>[row.id,row.slot]),[['country-b',3]]);
  assert.deepEqual(value.historyTimeline,[['1945-05',0,0]]);
  assert.ok(value.owners.some(([, ...ids])=>ids.includes(3)));
  // Even an explicit flag must leave development startup and dated slices on
  // the established legacy geometry path, including every LOD and slot.
  const requestedCurrent=await globeAssets.buildGlobePreviewAssets({...fixture,development:{project:'example'},experimentalSharedFaces:true});
  assert.equal(requestedCurrent.preview.sharedFaceCatalog,undefined);
  assert.deepEqual(requestedCurrent.preview,current.preview);
  assert.deepEqual([...requestedCurrent.assets].sort(),[...current.assets].sort());
  const requestedDated=await globeAssets.buildGlobePreviewAssets({...fixture,development:{startup,target:'1945-05'},experimentalSharedFaces:true});
  assert.deepEqual(requestedDated.catalog,result.catalog);
  assert.deepEqual([...requestedDated.assets].sort(),[...result.assets].sort());
  const requestedValue=JSON.parse(gunzipSync(requestedDated.assets.get(requestedDated.catalog.url)));
  assert.ok(requestedValue.historicalCountries.some(row=>row.id==='country-b'&&row.slot===3));
});

test('map recipe invalidation follows the computation owner',()=>{
  const read=path=>readFileSync(new URL('../../../'+path,import.meta.url));
  const baseline=createMapRecordRecipe(read,{calculation:'fixture'});
  const changed=path=>createMapRecordRecipe(file=>file===path?Buffer.concat([read(file),Buffer.from('\n// changed recipe\n')]):read(file),{calculation:'fixture'});
  for(const [path,expected,stable] of [
    ['src/data/physical-water-model.js',['globe-physical'],['globe-base','face-mesh','physical-mesh','lake-mesh','border-contact','label-anchor']],
    ['scripts/lib/country-label-anchor.mjs',['label-anchor','globe-base'],['face-mesh','border-contact','physical-mesh','lake-mesh','country-cell']],
    ['src/rendering/workers/polygon-mesh-core.js',['physical-mesh','lake-mesh','globe-base'],['border-contact','border-view','label-anchor','country-cell','core-read-gzip']],
    ['scripts/lib/map-record-gzip.mjs',['core-read-gzip','stroke-gzip','country-cell'],['face-mesh','border-contact','label-anchor']],
  ]){
    const candidate=changed(path);
    for(const kind of expected)assert.notEqual(candidate(kind),baseline(kind),path+' '+kind);
    for(const kind of stable)assert.equal(candidate(kind),baseline(kind),path+' '+kind);
  }
});

test('map build reuse recompiles only an edited lake or country and preserves cold output', async()=>{
  const temp=mkdtempSync(join(tmpdir(),'pando-map-reuse-'));
  const names=[];
  const recipe=createMapRecordRecipe(path=>readFileSync(new URL('../../../'+path,import.meta.url)),{calculation:'fixture'});
  async function build(name,previous,options) {
    const output=join(temp,name);
    names.push(name);
    const store=createMapBuildReuse({previous:previous&&join(temp,previous),output,log:()=>{}});
    try {
      const fixture=options?.territorial?options:reuseFixture(options);
      const reuse=store.scope(recipe);
      const geometryCache={store:reuse,identity:file=>fixtureHash(fixture.readPinnedData(file))};
      const result=await globeAssets.buildGlobePreviewAssets({...fixture,reuse,geometryCache});
      store.finish();
      return { result,...store.stats() };
    } finally {store.close();}
  }
  const outputHashes=result=>[...result.assets].map(([path,bytes])=>[path,fixtureHash(bytes)]).sort();
  try {
    const first=await build('first',null);
    assert.equal(first.operations['physical-mesh'].generated,3);
    const lifetime=reuseFixture();
    lifetime.physical.waterObjects.builtinLakeStarts=[{id:'lake-1',validFrom:'1955-12-31',source:'https://example.org/reservoir'}];
    const datedLake=await build('lifetime','first',lifetime);
    assert.equal(datedLake.operations['globe-base'].reused,1);
    assert.equal(datedLake.operations['globe-physical'].generated,1);
    for(const kind of ['face-mesh','border-contact','physical-mesh','land-alignment','lake-mesh'])
      assert.equal(datedLake.operations[kind]?.generated??0,0,kind);
    const coldLifetime=await globeAssets.buildGlobePreviewAssets(lifetime);
    assert.deepEqual(outputHashes(datedLake.result),outputHashes(coldLifetime));
    assert.deepEqual(datedLake.result.preview,coldLifetime.preview);
    const secondLifetime=reuseFixture();
    secondLifetime.physical.waterObjects.builtinLakeStarts=[{id:'lake-2',validFrom:'1955-12-31',source:'https://example.org/reservoir'}];
    const changedMask=await build('second-lifetime','lifetime',secondLifetime);
    assert.equal(changedMask.operations['globe-base'].reused,1);
    assert.equal(changedMask.operations['lake-mesh']?.generated??0,0);
    assert.deepEqual(outputHashes(changedMask.result),outputHashes(await globeAssets.buildGlobePreviewAssets(secondLifetime)));
    const namesOnly=reuseFixture();
    namesOnly.territorial.readIndex.identities[0].properties.name='Renamed country';
    const renamed=await build('names','first',namesOnly);
    assert.equal(renamed.operations['globe-base'].reused,1);
    assert.equal(renamed.operations['globe-physical'].reused,1);
    assert.equal(renamed.operations['globe-lakes'].reused,1);
    assert.deepEqual(outputHashes(renamed.result),outputHashes(first.result));
    const lake=await build('lake','first',{lakeWidth:.8});
    assert.equal(lake.operations['globe-base'].reused,1);
    assert.equal(lake.operations['face-mesh'],undefined);
    assert.equal(lake.operations['physical-mesh'],undefined);
    assert.equal(lake.operations['border-contact'],undefined);
    assert.equal(lake.operations['lake-mesh'].generated,3);
    assert.equal(lake.operations['lake-mesh'].reused,3);
    assert.notDeepEqual(outputHashes(lake.result),outputHashes(first.result));
    const coldLake=await globeAssets.buildGlobePreviewAssets(reuseFixture({lakeWidth:.8}));
    assert.deepEqual(outputHashes(lake.result),outputHashes(coldLake));
    assert.deepEqual(lake.result.preview,coldLake.preview);
    const country=await build('country','lake',{lakeWidth:.8,countryWidth:1.1});
    assert.equal(country.operations['resolved-polygon'],undefined);
    assert.equal(country.operations['face-mesh'].generated,1);
    assert.equal(country.operations['face-mesh'].reused,3);
    assert.equal(country.operations['border-contact'].generated,1);
    assert.ok(country.operations['border-contact'].reused>0);
    assert.equal(country.operations['globe-lakes'].reused,1);
    const coldCountry=await globeAssets.buildGlobePreviewAssets(reuseFixture({lakeWidth:.8,countryWidth:1.1}));
    assert.deepEqual(outputHashes(country.result),outputHashes(coldCountry));
    assert.deepEqual(country.result.preview,coldCountry.preview);
    const warm=await build('warm','country',{lakeWidth:.8,countryWidth:1.1});
    assert.equal(warm.outputBytes,0);
    assert.deepEqual(outputHashes(warm.result),outputHashes(coldCountry));

    // An older territory goes out of scope before the modern view. A
    // different country's edit must not repack that dated mesh.
    function historical(countryWidth){
      const fixture=reuseFixture({countryWidth});
      const records=fixture.territorial.readIndex.records;
      for(const group of [records.geometryBindings,records.lifetimes,records.parentRelations])group[3].validTo='1950-12-31';
      return fixture;
    }
    await build('historical',null,historical(1));
    const dated=await build('updated','historical',historical(1.1));
    assert.equal(dated.operations['face-mesh'].reused>=1,true);
    const cold=await globeAssets.buildGlobePreviewAssets(historical(1.1));
    assert.deepEqual(outputHashes(dated.result),outputHashes(cold));
    assert.deepEqual(dated.result.preview,cold.preview);

    const oldIndex=JSON.parse(readFileSync(join(temp,'country','index.json')));
    const oldBytes=readFileSync(join(temp,'country','records.bin'));
    // Same-sized corruption of one stored record, leaving other records usable.
    const lakeKey=fixtureHash(JSON.stringify([recipe('globe-lakes'),'globe-lakes',[reuseFixture({lakeWidth:.8}).hydroInputs,['[]']]]));
    oldBytes[oldIndex.records.find(([key])=>key===lakeKey)[1].offset]^=1;
    writeFileSync(join(temp,'country','records.bin'),oldBytes);
    const repaired=await build('repaired','country',{lakeWidth:.8,countryWidth:1.1});
    assert.equal(repaired.operations['globe-base'].reused,1);
    assert.equal(repaired.operations['globe-lakes'].generated,1);
    assert.deepEqual(outputHashes(repaired.result),outputHashes(coldCountry));
  } finally {
    for (const name of names) {
      const path=join(temp,name);
      for (const file of ['index.json','records.bin']) {
        try {unlinkSync(join(path,file));} catch (error) {if(error.code!=='ENOENT')throw error;}
      }
      rmdirSync(path);
    }
    rmdirSync(temp);
  }
});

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
  assert.deepEqual(globeHistoryMonths('2026-11',{lifetimes,geometryBindings,parentRelations}),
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
    borderChanges:[index,index+1],borders:[100+index,5,8],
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
    assert.deepEqual(found.view.borderChanges,views[i].borderChanges);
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
 const changed=index.advance(second,'1901-01',{paintChangedIds:['parent']});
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
 const history=encodeGlobeHistoricalViews([{slots:[0],borderChanges:[2],borders:[1]}]);
 const index=createGlobeHistoryIndex(history,1,{timeline:[['1900-01',0,'old'],['2000-01',-1,'current']]});
 assert.deepEqual(index.find([0],'1922-12').view.borderChanges,[2]);
 assert.equal(index.find([0],'2026-12').view,null);
 assert.equal(index.find([1],'1922-12'),null);
});

test('history prefetch neighbors use ordered transition dates rather than unique view ordering',async()=>{
 const {encodeGlobeHistoricalViews,createGlobeHistoryIndex,globeHistoryMonthKey}=await import('../../../src/rendering/globe-history-index.js');
 const history=encodeGlobeHistoricalViews([{slots:[1],borderChanges:[],borders:[]},{slots:[2],borderChanges:[],borders:[]}]);
 const index=createGlobeHistoryIndex(history,1,{physicalIdentities:['modern','old'],timeline:[
  ['-0001-12',0,1],['0001-01',1,1],['1801-01',0,0],['2026-11',-1,0],
 ]});
 assert.equal(globeHistoryMonthKey('0001-01')-globeHistoryMonthKey('-0001-12'),1);
 assert.equal(index.territoriesAt('1900-01'),index.find([1],'1900-01'));
 assert.equal(index.territoriesAt('2026-11'),index.base);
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
 const borders=[
  border('border-a','cell-a',[0],[-1,-1,-1,0,0,0]),
  border('border-b','cell-a',[1],[-.5,-1,-1,.2,0,0]),
  {...border('border-dash','cell-a',[2],[-.5,-1,-1,.2,0,0]),dashed:true},
  border('border-c','cell-b',[3],[0,-1,-1,1,0,0]),
 ];
 const borderChunks=[0,1,2].flatMap(lod=>borders.map(row=>({...row,lod})));
 const assets=createGlobeTerritorialAssets({
  lodVersion:1,countryChunks:[],
  borderChunks,
 },{
  baseSlots:[],cacheBudget:{historicalCpuBytes:1024*1024,borderBatchBytes:1024*1024},
  loadMesh:async()=>({}),loadStroke:async()=>({}),load:async()=>({}),slotCount:()=>4,
 });
 const {describeGlobeTerritorialChunks}=await import('../../../src/rendering/globe-spatial-catalog.js');
 const selection=assets.createSelection(Object.values(describeGlobeTerritorialChunks({countryChunks:[],borderChunks},1)).flat());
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

test('historical border selections do not mix LODs or lose owner membership',async()=>{
  const {createGlobeTerritorialAssets}=await import('../../../src/rendering/globe-view-mesh-assets.js');
  const variants=(id,slots=[])=>[0,1,2].map(lod=>({lod,slots,bounds:[-1,-1,-1,1,1,1],cell:'0:0:0',spec:{sha256:id+'-'+lod,decodedBytes:24}}));
  const assets=createGlobeTerritorialAssets({lodVersion:1,countryChunks:variants('base',[0]),borderChunks:variants('border',[0])},{
    baseSlots:[{}],cacheBudget:{historicalCpuBytes:1024,borderBatchBytes:1024},loadMesh:async()=>({}),loadStroke:async()=>({}),load:async()=>({}),slotCount:()=>2,
  });
  const {describeGlobeTerritorialChunks}=await import('../../../src/rendering/globe-spatial-catalog.js');
  const base=Object.values(describeGlobeTerritorialChunks({countryChunks:variants('base',[0]),borderChunks:variants('border',[0])},1)).flat();
  const history=assets.createSelection(base,{lodVersion:1,historicalCountries:[{countryChunks:variants('historical',[1])}],
    historicalBorders:[{chunks:variants('historical-border')}]});
  const view={borders:[0]};
  for (const lod of [0,1,2]) {
    assert.ok(assets.plan(()=>true,()=>true,lod,history).every(row=>row.lod===lod));
    assert.deepEqual(assets.planHistoryBorders(view,()=>true,lod,history).map(row=>row.spec.sha256),['historical-border-'+lod]);
  }
  assert.throws(()=>assets.createSelection(base,{historicalCountries:[],historicalBorders:[]}),/LOD version mismatch/);
  assets.dispose();
});

async function createPhysicalFixture(specs,options) {
 const {createGlobePhysicalAssets}=await import('../../../src/rendering/three-globe-physical.js');
 const {describeGlobePhysicalChunks}=await import('../../../src/rendering/globe-physical-catalog.js');
 const assets=createGlobePhysicalAssets(options),contexts=new Map();
 for(const spec of specs) {
  const family=chunks=>chunks.every(row=>row.lod!==undefined)?chunks:chunks.flatMap(row=>[0,1,2].map(lod=>({...row,lod})));
  const withLod={...spec,waters:spec.waters.map(row=>({...row,chunks:family(row.chunks)})),lakes:spec.lakes.map(row=>({...row,chunks:family(row.chunks)}))};
  const roles=describeGlobePhysicalChunks(withLod,1);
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

test('historical contact windows preserve the shared edge after an island changes at the dateline',async()=>{
  const {createPreparedBoundaryStore}=await import('../../../src/geometry/boundary-source-store.js');
  const {computeCountrySharedContacts}=await import('../../../src/geometry/country-contact-core.js');
  const store=createPreparedBoundaryStore({immutableInputs:true});
  const island=x=>[[[x,0],[x+1,0],[x+1,1],[x,1],[x,0]]];
  const islands=Array.from({length:32},(_,i)=>island(i*3));
  const group=x=>({id:'group',geometry:{type:'MultiPolygon',coordinates:[...islands,island(x)]}});
  const neighbor={id:'east',geometry:{type:'Polygon',coordinates:[[[179,0],[-179,0],[-179,1],[179,1],[179,0]]]}};
  store.replace([group(177),neighbor]);
  const contacts=()=>computeCountrySharedContacts([[store.get('group'),store.get('east')]],null,{verifyParity:true})[0];
  assert.equal(contacts().length,0);
  store.patch([group(178)]);
  assert.equal(contacts().length,1);
});

test('dated built-in lake visibility gates only the verified reservoir and shares the history cache key',async()=>{
  const {hiddenBuiltinLakeIds,physicalWaterReferenceView,physicalWaterContextKey}=await import('../../../src/data/physical-water-model.js');
  const narva='lakes_base:1159116153',natural='lakes_base:peipus';
  const catalog={identities:[],geometries:[],builtinLakeStarts:[
    {id:narva,validFrom:'1955-12-31',source:'https://narvamuuseum.ee/est/virtuaalmuuseum/narva-veehoidla/'},
  ]};
  const old=hiddenBuiltinLakeIds(catalog,'1919-12'),november=hiddenBuiltinLakeIds(catalog,'1955-11');
  const december=hiddenBuiltinLakeIds(catalog,'1955-12'),modern=hiddenBuiltinLakeIds(catalog,'2026-12');
  assert.deepEqual(old,[narva]);
  assert.deepEqual(november,[narva]);
  assert.deepEqual(december,[]);
  assert.deepEqual(modern,[]);
  assert.equal(physicalWaterReferenceView(catalog,[],true,old).isActive(narva),false);
  assert.equal(physicalWaterReferenceView(catalog,[],true,old).isActive(natural),true);
  assert.equal(physicalWaterReferenceView(catalog,[],true,december).isActive(narva),true);
  assert.equal(physicalWaterReferenceView(catalog,[],true,['lakes_base:local']).isActive(narva),true);
  assert.notEqual(physicalWaterContextKey([],old),physicalWaterContextKey([],december));
  assert.equal(physicalWaterContextKey([],modern),physicalWaterContextKey([]));
  assert.ok(globeHistoryMonths('2026-12',{lifetimes:catalog.builtinLakeStarts,geometryBindings:[]}).includes('1955-12'));
  assert.throws(()=>hiddenBuiltinLakeIds({...catalog,builtinLakeStarts:[...catalog.builtinLakeStarts,...catalog.builtinLakeStarts]},'1955-12'),/duplicate/i);
});

test('dated physical water loads verified geometry and keeps its source metadata',async()=>{
  const fixture=reuseFixture(),objectRef={domain:'hydroBuiltin',id:'waterbody:fixture'},geometryRef={id:'waterbody:fixture:historic',version:1};
  const catalog=fixture.physical.waterObjects;
  catalog.identities.push({objectRef,entityKind:'lake',name:'Fixture lake',layerId:'lakes_base',source:'fixture source',sourceId:'fixture id'});
  catalog.geometries.push({geometryRef,asset:fixture.physical.asset,land:fixture.physical.asset,replaces:[]});
  catalog.timelineRecords.lifetimes.push({id:'water-life',objectRef,validFrom:'1950-01-01',validTo:null});
  catalog.timelineRecords.geometryBindings.push({id:'water-geometry',objectRef,geometryRef,validFrom:'1950-01-01',validTo:null});
  const result=await globeAssets.buildGlobePreviewAssets(fixture);
  assert.equal(result.preview.physical.waters[0].feature.properties.source,'fixture source');
  assert.ok(result.preview.physical.catalog.pages.some(row=>row.role==='water'));
  const history=JSON.parse(gunzipSync(result.assets.get(result.preview.historyCatalog.url)));
  assert.ok(history.historyTimeline.some(([date])=>date==='1950-01'));
});

test('dated built-in lake visibility reaches packed globe meshes without changing territorial views',async()=>{
  const build=async (month,bounded=false)=>{
    const fixture=reuseFixture();
    fixture.month=month;
    fixture.physical.waterObjects.builtinLakeStarts=[
      {id:'lake-1',validFrom:'1955-12-31',source:'https://example.org/reservoir',
        ...(bounded?{validTo:'2023-06-17',endSource:'https://example.org/satellite'}:{})},
    ];
    return globeAssets.buildGlobePreviewAssets(fixture);
  };
  const early=await build('1919-12'),modern=await build('2026-12');
  const {collectGlobeSpatialPages}=await import('../../../src/rendering/globe-spatial-catalog.js');
  function lakeSlots(result) {
    const {catalog}=result.preview.physical;
    const ids=catalog.pages.map((page,i)=>page.role==='lake'?i:null).filter(i=>i!==null);
    const read=i=>JSON.parse(gunzipSync(result.assets.get(catalog.pages[i].spec.url)));
    return [...new Set(collectGlobeSpatialPages(catalog,ids,ids.map(read)).flatMap(row=>row.slots))];
  }
  assert.equal(lakeSlots(early).length,1);
  assert.equal(lakeSlots(modern).length,2);
  assert.ok(modern.preview.physical.identity!==early.preview.physical.identity);
  assert.deepEqual(early.preview.countrySlots,modern.preview.countrySlots);
  const history=JSON.parse(gunzipSync(modern.assets.get(modern.preview.historyCatalog.url)));
  assert.ok(history.historyTimeline.some(([date])=>date==='1955-12'));
  const beforeEnd=await build('2023-05',true), afterEnd=await build('2026-12',true);
  assert.equal(lakeSlots(beforeEnd).length,2);
  assert.equal(lakeSlots(afterEnd).length,1);
  assert.equal(afterEnd.preview.physical.identity,early.preview.physical.identity);
  assert.deepEqual(afterEnd.preview.countrySlots,modern.preview.countrySlots);
  const endedHistory=JSON.parse(gunzipSync(afterEnd.assets.get(afterEnd.preview.historyCatalog.url)));
  assert.ok(endedHistory.historyTimeline.some(([date])=>date==='2023-06'));
});

test('coast partition preserves both sides of nearly coincident outline vertices',async()=>{
  const {createGlobeCoasts}=await import('../../../scripts/lib/globe-coast.mjs');
  const ring=[[42,49.96],[37.87043517812006,49.98911668318368],
    [38.484243183074526,49.9728922427419],[38.48373221742452,49.97398359845338],
    [38.483732217424524,49.973983598453366],[38.605445217336126,49.9757907269163],[42,49.96]];
  const original=structuredClone(ring),cut=40.3141595;
  const results=createGlobeCoasts()(null,[{id:'test-outline',asset:{contentSha256:'test-outline'},
    geometry:{type:'Polygon',coordinates:[ring]}}],(_id,segments)=>segments);
  const segments=[...results.values()].flat();
  assert.deepEqual(ring,original);
  assert.equal(results.size,2);
  assert.ok(segments.some(segment=>segment.some(([x])=>x<cut-1)));
  assert.ok(segments.some(segment=>segment.some(([x])=>x>cut+1)));
  assert.ok(!segments.some(([a,b])=>[a,b].every(([x])=>Math.abs(x-cut)<1e-9)));
});

test('coast cell joins nearly coincident overlapping faces without losing the visible outline',async()=>{
  const {coastCellSegments}=await import('../../../scripts/lib/globe-coast.mjs');
  const polygons=[[[[49.401791309786084,39.764923017987094],[49.40146470510169,39.772579072854896],
    [49.401207790314864,39.778601502410375],[49.401791309786084,39.764923017987094]]],
  [[[49.40146470510169,39.772579072854924],[49.401207790314864,39.77860150241036],
    [49.401207790314864,39.77860150241046],[49.40146470510169,39.772579072854924]]]];
  const original=structuredClone(polygons);
  const outline=coastCellSegments(polygons);
  assert.deepEqual(polygons,original);
  assert.ok(outline.length>=3);
  assert.ok(outline.flat().some(([x,y])=>Math.abs(x-49.401791309786084)<1e-9&&Math.abs(y-39.764923017987094)<1e-9));
  assert.ok(outline.flat().some(([x,y])=>Math.abs(x-49.401207790314864)<1e-9&&Math.abs(y-39.778601502410375)<1e-9));
});

test('opt-in shared face build replaces only the world fill assets and preserves legacy labels and borders',async()=>{
 const fixture=reuseFixture();fixture.regional=false;
 const legacy=await globeAssets.buildGlobePreviewAssets(fixture);
 const shared=await globeAssets.buildGlobePreviewAssets({...fixture,experimentalSharedFaces:true});
 assert.ok(shared.preview.sharedFaceCatalog);
 assert.deepEqual(shared.preview.countrySlots,legacy.preview.countrySlots);
 assert.deepEqual(shared.preview.countryLabels,legacy.preview.countryLabels);
 assert.deepEqual(shared.preview.borderOwners,legacy.preview.borderOwners);
 assert.deepEqual(shared.preview.historySlotCount,legacy.preview.historySlotCount);
 assert.deepEqual(shared.preview.physical,legacy.preview.physical);
 const history=target=>JSON.parse(gunzipSync(target.assets.get(target.preview.historyCatalog.url)));
 const old=history(legacy),next=history(shared);
 assert.deepEqual(next.history,old.history);assert.deepEqual(next.historyTimeline,old.historyTimeline);
 assert.deepEqual(next.historicalCountries.map(({bounds,page,...row})=>row),old.historicalCountries.map(({bounds,page,...row})=>row));
 assert.ok([...shared.assets.keys()].some(path=>path.includes('/experiment/shared-faces/')));
 assert.deepEqual([...shared.assets.keys()].filter(path=>/\/globe-preview\/(?:historical\/)?countries\/sha256-[^/]+\.bin\.gz$/.test(path)),[]);
 const {collectGlobeSpatialPages}=await import('../../../src/rendering/globe-spatial-catalog.js');
 const cat=shared.preview.territorialCatalog,ids=cat.pages.map((_,i)=>i);
 const rows=collectGlobeSpatialPages(cat,ids,cat.pages.map(p=>JSON.parse(gunzipSync(shared.assets.get(p.spec.url)))));
 assert.ok(rows.filter(row=>row.role==='country').every(row=>Number.isInteger(row.sharedFaceGroup)));
 const regions=await globeAssets.buildGlobePreviewAssets({...fixture,regional:true,experimentalSharedFaces:true});
 assert.equal(regions.preview.sharedFaceCatalog,undefined);
});


// An explicitly reviewed display equivalence must not change dated ownership.
test('identical outlines across three dated faces require every approved join',async()=>{
  const {readGlobeFaces,createFaceTiers}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {readGlobeOutlines,createOutlineLookup}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const ring=[[20,54],[21,54],[21,55],[20,55],[20,54]];
  const records=[1,2,3].map(i=>[i,'194'+i+'-01-01','194'+i+'-12-31','["A"]']);
  const blobs=fixtureFaces(records,records.map(([id])=>[id,0,ring]));
  for(const [read,lookup] of [[readGlobeOutlines,createOutlineLookup],[readGlobeFaces,createFaceTiers]]){
    const data=read(f=>blobs.get(f)),periods=facePeriods(data).get('A');
    const first=periods[0],last=periods[2];
    const row={objectRef:{domain:'territorial',id:'A'},validFrom:first.from,validTo:last.to,geometryRef:last.ref};
    const sha=fixtureHash(JSON.stringify(lookup(data,[{...row,validFrom:last.from}]).boundary('A',last.ref).geometry));
    data.displayCoalescences=periods.slice(1).map((p,i)=>({owner:'A',preferred:'right',reason:'equal',
      left:{...periods[i],from:first.from,contentSha256:sha},right:{...p,contentSha256:sha}}));
    assert.equal(fixtureHash(JSON.stringify(lookup(data,[row]).boundary('A',last.ref).geometry)),sha);
    const prior=data.displayCoalescences[0];
    const reverse={...data.displayCoalescences[1],left:{...first,contentSha256:sha},
      right:{...periods[1],to:last.to,contentSha256:sha},preferred:'left'};
    const next={...prior,left:{...periods[1],contentSha256:sha},right:{...last,contentSha256:sha},preferred:'left'};
    data.displayCoalescences=[next,reverse];
    const merged={...row,geometryRef:first.ref};
    assert.equal(fixtureHash(JSON.stringify(lookup(data,[merged]).boundary('A',first.ref).geometry)),sha);
    next.right.contentSha256='0'.repeat(64);
    assert.throws(()=>lookup(data,[merged]),/Stale face/);
    data.displayCoalescences.shift();
    assert.throws(()=>lookup(data,[merged]),/Stale face/);
  }
});

test('reviewed face coalescence keeps canonical owners and selects only the verified detailed outline',async()=>{
  const {readGlobeFaces,createFaceTiers}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {createFaceOutlines}=await import('../../../scripts/lib/globe-face-outlines.mjs');
  const records=[[1,'1945-01-01','1945-12-31','["A"]'],[2,'1946-01-01','1946-12-31','["A"]']];
  const a=[[20,54],[21,54],[21,55],[20,55],[20,54]],b=[[20,54],[20.5,54],[21,54],[21,55],[20,55],[20,54]];
  const blobs=fixtureFaces(records,[[1,0,a],[2,0,b]]),data=readGlobeFaces(f=>blobs.get(f));
  const original=structuredClone(data.owners),periods=facePeriods(data).get('A');
  const {outline}=createFaceOutlines(data,new Map(data.shared.links));
  const side=p=>({from:p.from,to:p.to,ref:p.ref,contentSha256:fixtureHash(JSON.stringify(outline({faces:p.faces,day:p.from}).geometry))});
  const approval={owner:'A',left:side(periods[0]),right:side(periods[1]),preferred:'right',reason:'reviewed exact same physical extent'};
  const row={objectRef:{domain:'territorial',id:'A'},geometryRef:approval.right.ref,validFrom:approval.left.from,validTo:approval.right.to};
  assert.throws(()=>createFaceTiers(data,[row]),/Stale face/);
  data.displayCoalescences=[approval];
  const tiers=createFaceTiers(data,[row],null,{fineOnly:true});
  assert.deepEqual(tiers.resolve('A',row.geometryRef),{faces:[2],day:'1946-01-01'});
  assert.equal(fixtureHash(JSON.stringify(tiers.boundary('A',row.geometryRef).geometry)),approval.right.contentSha256);
  assert.ok(tiers({id:'A',asset:row.geometryRef}).some(Boolean));
  assert.deepEqual(data.owners,original);
  assert.deepEqual(data.resolveEntityFaces('A','1945-12-31'),[1]);
  assert.deepEqual(data.resolveEntityFaces('A','1946-01-01'),[2]);
  assert.throws(()=>createFaceTiers(data,[{...row,validFrom:'1945-01-02'}]),/Stale face/);
  data.displayCoalescences=[{...approval,left:{...approval.left,contentSha256:'0'.repeat(64)}}];
  assert.throws(()=>createFaceTiers(data,[row]),/Stale face/);
});

test('explicit reviewed mesh normalization preserves raw face ownership and removes only a collapsed display triangle',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment,prepareSharedFaceFill}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const day='1945-01-01',to='1945-12-31',a=[0,0],b=[1,0],tip=[2,1e-15];
  const records=[[1,day,to,'["A"]'],[2,day,to,'["B"]']];
  const blobs=fixtureFaces(records,[[1,0,[a,b]],[1,2,[b,tip,a]],[2,0,[b,[1,-1],[3,-1],[3,1],[0,1],a]]]);
  const original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  const oldPeriods=facePeriods(original),oldMeshes=[1,2].map(face=>original.feature(face,day).geometry);
  const arc={id:2,previous:b,tip,next:a};
  const approval=[1,2].map(face=>({face,sourceSha256:original.feature(face,day).asset.contentSha256,
    ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face))),arcs:[arc],collapsed:face===1,reason:'reviewed only physical zero-width display detail'}));
  function read(review){const raw=Buffer.from(JSON.stringify({...manifest,displayMeshRepairs:review}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read([approval[0]]),/Unreviewed adjacent display mesh face/);
  assert.throws(()=>read([{...approval[0],ownerHistorySha256:'0'.repeat(64)},approval[1]]),/Stale reviewed display mesh face/);
  const data=read(approval);assert.deepEqual(data.owners,original.owners);assert.deepEqual(facePeriods(data),oldPeriods);
  for(const face of [1,2]){const f=data.feature(face,day);assert.deepEqual(f.canonicalGeometry,oldMeshes[face-1]);assert.notEqual(f.meshContentSha256,f.asset.contentSha256);assert.equal(f.geometry.indices.length,oldMeshes[face-1].indices.length-3);}
  assert.equal(data.feature(1,day).geometry.indices.length,0);
  const slots=['A','B'].map(id=>({objectRef:{domain:'territorial',id},validFrom:day,validTo:to,geometryRef:oldPeriods.get(id)[0].ref}));
  const tiers=createFaceTiers(data,slots,null,{fineOnly:true});assert.ok(tiers({id:'B',asset:slots[1].geometryRef}).some(Boolean));
  const shared=buildSharedFaceExperiment({data,dates:[day]});assert.equal(shared.catalog.frames.length,1);
  const group=shared.catalog.groups.find(g=>g.keys.some(k=>k.startsWith('1:'))),slot=group.keys.findIndex(k=>k.startsWith('1:'));
  assert.ok(group.keys[slot].endsWith(data.feature(1,day).meshContentSha256));
  assert.ok(group.chunks.every(c=>!c.slots?.includes(slot)));
  // A spatial group can contain only reviewed collapsed owners; preserve
  // the owner frame/slot with no mesh assets (including an isolated filter).
  const only=buildSharedFaceExperiment({data,dates:[day],ownerFilter:id=>id==='A'});
  assert.equal(only.catalog.groups.length,1);assert.deepEqual(only.catalog.groups[0].chunks,[]);
  assert.equal(only.assets.size,0);assert.deepEqual(only.catalog.frames[0].changes,[[0,['A']]]);
  const split=buildSharedFaceExperiment({data,dates:[day],maxBatchFaces:1});
  const emptyGroup=split.catalog.groups.find(g=>g.keys[0].startsWith('1:'));
  assert.deepEqual(emptyGroup.chunks,[]);assert.ok(split.assets.size>0);
  const {resolveSharedFaceExperimentFrame,describeSharedFaceChunks,createSharedFaceFrameState}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  assert.deepEqual(describeSharedFaceChunks(only.catalog),[]);
  const ownership=resolveSharedFaceExperimentFrame(only.catalog,day,new Map([['A',{visible:true,color:'#ff0000'}]]));
  assert.deepEqual(ownership[0].owners,['A']);assert.deepEqual(ownership[0].pickOwners,[['A']]);
  // Real runtime loads an owner catalog without physical chunks, and only
  // admitted triangle packets enter the object picker (not the owner slots).
  let runtimeCatalog,attached;
  const restricted={...data,resolveFaceOwners:d=>new Map([...data.resolveFaceOwners(d)].filter(([,ids])=>ids.includes('A')))};
  const prepared=prepareSharedFaceFill({data:restricted,months:['1945-01'],emit:(bytes)=>{runtimeCatalog=JSON.parse(bytes);return{sha256:fixtureHash(bytes)};},attachAssets:({assets})=>{attached=assets;}});
  assert.deepEqual(prepared.rows,[]);assert.equal(attached.size,0);assert.equal(runtimeCatalog.groups.length,1);
  assert.deepEqual(runtimeCatalog.frames[0].changes,[[0,['A']]]);
  const frameState=createSharedFaceFrameState(runtimeCatalog);
  frameState.sync('1945-01',new Map([['A',0]]),()=>255);
  assert.deepEqual(frameState.pickSnapshot().candidates(0,0),[0]);
  const {createGlobeObjectQuery,reconcileGlobeFillPickIndex}=await import('../../../src/rendering/globe-object-query.js');
  const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
  const emptyIndex=reconcileGlobeFillPickIndex(null,[],[]).index;
  const camera=createGlobeCamera({center:[1,0],zoom:5},{width:100,height:100});
  const sample={camera,month:'1945-01',visibleSlots:new Set([0]),labelHit:()=>null,countryIndex:emptyIndex,
    waterIndex:emptyIndex,lakeIndex:emptyIndex,lakesVisible:false,sharedFacePick:frameState.pickSnapshot()};
  const query=createGlobeObjectQuery({getAcceptedPick:()=>sample,canPickFrame:()=>true,cancelNeighborPrefetch(){},
    startRequest:()=>new AbortController(),finishRequest(){},refs:[{domain:'territorial',id:'A'}]});
  assert.deepEqual(await query.queryObjectRefs([50,50],{includeHydro:false,includeLabels:false}),[]);
  const originalFeature=data.feature,broken={...data,feature:(face,d)=>face===2?{...originalFeature(face,d),geometry:{vertices:new Float64Array(),indices:new Uint32Array()},displayMeshCollapsed:false}:originalFeature(face,d)};
  assert.throws(()=>buildSharedFaceExperiment({data:broken,dates:[day],ownerFilter:id=>id==='B'}),/Unreviewed empty shared face mesh/);
  assert.deepEqual(data.resolveEntityFaces('A',day),[1]);
});

test('reviewed multiple tips on one arc validate immutable neighbors and normalize both incident meshes once',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const day='1945-01-01',to='1945-12-31',a=[0,0],b=[4,0],t1=[1,1e-15],t2=[2,2e-15];
  const records=[[1,day,to,'["A"]'],[2,day,to,'["B"]']];
  const blobs=fixtureFaces(records,[[1,2,[a,t1,t2,b]],[1,0,[b,[4,2],[0,2],a]],[2,0,[a,[0,-2],[4,-2],b]]]);
  const original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  const periods=facePeriods(original),oldMeshes=[1,2].map(face=>original.feature(face,day).geometry);
  const edits=[{id:1,previous:a,tip:t1,next:t2},{id:1,previous:t1,tip:t2,next:b}];
  const approvals=[1,2].map(face=>({face,sourceSha256:original.feature(face,day).asset.contentSha256,
    ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face))),arcs:face===1?edits:edits.slice().reverse(),
    collapsed:false,reason:'reviewed simultaneous zero-width display detail'}));
  function read(review){const raw=Buffer.from(JSON.stringify({...manifest,displayMeshRepairs:review}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read([{...approvals[0],arcs:[...edits,edits[0]]},approvals[1]]),/Duplicate reviewed display mesh tip/);
  assert.throws(()=>read([approvals[0],{...approvals[1],arcs:[edits[0]]}]),/Conflicting reviewed display mesh arc/);
  assert.throws(()=>read([approvals[0],{...approvals[1],arcs:[{...edits[0],next:b},edits[1]]}]),/Stale reviewed display mesh arc/);
  assert.throws(()=>read([{...approvals[0],arcs:[{...edits[0],tip:a},edits[1]]},approvals[1]]),/Stale reviewed display mesh arc/);
  assert.throws(()=>read([approvals[0]]),/Unreviewed adjacent display mesh face/);
  const data=read(approvals);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  for(const face of [1,2]){const f=data.feature(face,day);assert.deepEqual(f.canonicalGeometry,oldMeshes[face-1]);assert.equal(f.geometry.indices.length,6);
    assert.notEqual(f.meshContentSha256,f.asset.contentSha256);assert.equal(f.geometry.vertices.length,8);}
  // Both ordinary country tiers and actual shared GPU assets consume the same normalized meshes.
  const slots=['A','B'].map(id=>({objectRef:{domain:'territorial',id},validFrom:day,validTo:to,geometryRef:periods.get(id)[0].ref}));
  const tiers=createFaceTiers(data,slots,null,{fineOnly:true});for(const row of slots)assert.ok(tiers({id:row.objectRef.id,asset:row.geometryRef}).some(Boolean));
  const shared=buildSharedFaceExperiment({data,dates:[day]});assert.ok(shared.assets.size>0);assert.equal(shared.catalog.frames.length,1);
  assert.deepEqual(data.resolveEntityFaces('A',day),[1]);assert.deepEqual(data.resolveEntityFaces('B',day),[2]);
});

test('explicit reviewed one-arc closed zero-width microface removes its hole and owner mesh together',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment,prepareSharedFaceFill}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const day='1945-01-01',to='1945-12-31',a=[1,1],b=[2,1+1e-15],tip=[3,1];
  const blobs=fixtureFaces([[1,day,to,'["A"]'],[2,day,to,'["B"]']],[[1,0,[[0,0],[4,0],[4,4],[0,4],[0,0]]],[1,2,[a,b,tip,a]]]);
  const original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  const periods=facePeriods(original),oldMeshes=[1,2].map(face=>original.feature(face,day).geometry);
  const edit={id:2,previous:b,tip,next:a};
  const approval=[1,2].map(face=>({face,sourceSha256:original.feature(face,day).asset.contentSha256,
    ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face))),arcs:[edit],closedRings:[2],collapsed:face===2,reason:'reviewed zero-width closed microface'}));
  function read(review){const raw=Buffer.from(JSON.stringify({...manifest,displayMeshRepairs:review}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read([approval[0],{...approval[1],closedRings:[]}]),/Conflicting reviewed closed mesh ring/);
  assert.throws(()=>read([{...approval[0],closedRings:[2,2]},approval[1]]),/Stale reviewed display mesh face/);
  assert.throws(()=>read([{...approval[0],closedRings:[1]},approval[1]]),/Unreviewed closed mesh ring/);
  const data=read(approval);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  for(const face of [1,2])assert.deepEqual(data.feature(face,day).canonicalGeometry,oldMeshes[face-1]);
  assert.equal(data.feature(1,day).geometry.indices.length,6);assert.equal(data.feature(2,day).geometry.indices.length,0);
  assert.ok(data.feature(2,day).displayMeshCollapsed);assert.deepEqual(data.resolveEntityFaces('B',day),[2]);
  const slots=['A','B'].map(id=>({objectRef:{domain:'territorial',id},validFrom:day,validTo:to,geometryRef:periods.get(id)[0].ref}));
  assert.ok(createFaceTiers(data,slots,null,{fineOnly:true})({id:'A',asset:slots[0].geometryRef}).some(Boolean));
  const shared=buildSharedFaceExperiment({data,dates:[day],maxBatchFaces:1});const tiny=shared.catalog.groups.find(g=>g.keys[0].startsWith('2:'));
  assert.deepEqual(tiny.chunks,[]);assert.ok(shared.assets.size>0);
  const only=buildSharedFaceExperiment({data,dates:[day],ownerFilter:id=>id==='B'});assert.equal(only.assets.size,0);assert.deepEqual(only.catalog.frames[0].changes,[[0,['B']]]);
});

test('reviewed child-only microface exclusion retains parent mesh, source owner and other dated child slots',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31';
  const square=x=>[[x,1],[x+1,1],[x+1,2],[x,2],[x,1]];
  const records=[[1,a,d,'["P","A"]'],[2,a,d,'["P","A"]'],[3,a,b,'["P"]'],[3,c,d,'["P","A"]']];
  const blobs=fixtureFaces(records,[[1,0,[[0,0],[2,0],[1,1e-15],[0,0]]],[2,0,square(4)],[3,0,square(6)]]);
  const original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original);
  const [first,second]=periods.get('A'),parent=periods.get('P')[0];
  const review={owner:'A',face:1,sourceSha256:original.feature(1,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(1))),
    periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'reviewed child-only numerical microface; parent selection retained'};
  function read(exclusion){const raw=Buffer.from(JSON.stringify({...manifest,displayOwnerMeshExclusions:[exclusion]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,owner:'P'}),/Invalid reviewed display owner exclusion period/);
  assert.throws(()=>read({...review,ownerHistorySha256:'0'.repeat(64)}),/Stale reviewed display owner exclusion/);
  assert.throws(()=>read({...review,face:2,sourceSha256:original.feature(2,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(2)))}),/Non-microface reviewed display owner exclusion/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  assert.deepEqual(data.feature(1,a).geometry,original.feature(1,a).geometry);assert.deepEqual(data.resolveFaceOwners(a).get(1),['P','A']);
  assert.deepEqual(data.resolveDisplayFaceOwners(a).get(1),['P']);assert.deepEqual(data.resolveDisplayFaceOwners(c).get(1),['P','A']);
  const binding=(id,p)=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref});
  const slots=[binding('A',first),binding('A',second),binding('P',parent)];
  assert.throws(()=>createFaceTiers(data,[{...slots[0],validFrom:'1945-01-02'},slots[1],slots[2]]),/Stale reviewed display owner mesh binding/);
  const tiers=createFaceTiers(data,slots,null,{fineOnly:true});assert.deepEqual(tiers.resolve('A',first.ref).faces,[1,2]);assert.deepEqual(tiers.resolve('A',first.ref).displayMeshFaces,[2]);
  assert.equal(tiers.resolve('A',second.ref).displayMeshFaces,undefined);assert.equal(tiers.resolve('P',parent.ref).displayMeshFaces,undefined);
  assert.ok(tiers({id:'A',asset:first.ref}).some(Boolean));assert.ok(tiers({id:'P',asset:parent.ref}).some(Boolean));
  const shared=buildSharedFaceExperiment({data,dates:[a,c],maxBatchFaces:1}),group=shared.catalog.groups.findIndex(g=>g.keys[0].startsWith('1:'));
  assert.ok(shared.catalog.groups[group].chunks.length);const paints=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#00ff00'}]]);
  const f1=resolveSharedFaceExperimentFrame(shared.catalog,a,paints),f2=resolveSharedFaceExperimentFrame(shared.catalog,c,paints);
  assert.deepEqual(f1[group].pickOwners,[['P']]);assert.deepEqual(f2[group].pickOwners,[['P','A']]);
});
test('reviewed enclosed microface inclusion restores only the approved display owner and period',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31';
  const tiny=[[1,1],[2,1+1e-15],[3,1],[1,1]];
  const records=[[1,a,b,'["P","A"]'],[1,c,d,'["P"]'],[2,a,d,'["P"]'],[3,a,d,'["P","A"]']];
  const blobs=fixtureFaces(records,[[1,0,[[0,0],[4,0],[4,4],[0,4],[0,0]]],[1,2,tiny],[3,0,[[5,0],[6,0],[6,1],[5,1],[5,0]]]]);
  const original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original);
  const [first,second]=periods.get('A'),parent=periods.get('P')[0];
  const review={owner:'A',face:2,sourceSha256:original.feature(2,a).asset.contentSha256,
    ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(2))),
    neighbors:[{face:1,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(1)))}],
    periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'reviewed enclosed numerical microface; source owner retained'};
  function read(inclusion){const raw=Buffer.from(JSON.stringify({...manifest,displayOwnerMeshInclusions:[inclusion]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,neighbors:[]}),/Stale reviewed display owner inclusion/);
  assert.throws(()=>read({...review,neighbors:[{...review.neighbors[0],ownerHistorySha256:'0'.repeat(64)}]}),/Stale reviewed display owner inclusion neighbors/);
  assert.throws(()=>read({...review,periods:[{...review.periods[0],to:d}]}),/Invalid reviewed display owner inclusion period/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  assert.deepEqual(data.feature(2,a).geometry,original.feature(2,a).geometry);
  assert.deepEqual(data.resolveFaceOwners(a).get(2),['P']);assert.deepEqual(data.resolveDisplayFaceOwners(a).get(2),['P','A']);
  assert.deepEqual(data.resolveDisplayFaceOwners(c).get(2),['P']);
  const binding=(id,p)=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref});
  const slots=[binding('A',first),binding('A',second),binding('P',parent)];
  assert.throws(()=>createFaceTiers(data,[{...slots[0],validFrom:'1945-01-02'},slots[1],slots[2]]),/Stale reviewed display owner mesh inclusion binding/);
  const tiers=createFaceTiers(data,slots,null,{fineOnly:true});
  assert.deepEqual(tiers.resolve('A',first.ref).faces,[1,3]);
  assert.deepEqual(tiers.resolve('A',first.ref).displayMeshFaces,[1,2,3]);
  assert.equal(tiers.resolve('A',second.ref).displayMeshFaces,undefined);assert.equal(tiers.resolve('P',parent.ref).displayMeshFaces,undefined);
  assert.ok(tiers({id:'A',asset:first.ref}).some(Boolean));assert.ok(tiers({id:'P',asset:parent.ref}).some(Boolean));
  const shared=buildSharedFaceExperiment({data,dates:[a,c],maxBatchFaces:1}),group=shared.catalog.groups.findIndex(g=>g.keys[0].startsWith('2:'));
  assert.ok(shared.catalog.groups[group].chunks.length);const paints=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#00ff00'}]]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,a,paints)[group].pickOwners,[['P','A']]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paints)[group].pickOwners,[['P']]);
});
test('reviewed static face-zero loop adds an exact dated display triangle without a new owner or canonical geometry',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31';
  const L=[1,1],M=[2,1+1e-15],R=[3,1],paths=[[0,1,[L,R]],[2,0,[L,M,R]],[1,0,[L,[1,0],[3,0],R]],[2,0,[R,[3,2],[1,2],L]]];
  const records=[[1,a,d,'["A"]'],[2,a,b,'["A"]'],[2,c,d,'["B"]']],blobs=fixtureFaces(records,paths),original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original),first=periods.get('A')[0];
  const review={owner:'A',face:2,arcs:[1,2].map(id=>({id,sha256:fixtureHash(JSON.stringify(original.arcs.get(id).data))})),peers:[1,2].map(face=>({face,sourceSha256:original.feature(face,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face)))})),periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'reviewed complete numerical face-zero loop between same owner peers'};
  function read(loop){const raw=Buffer.from(JSON.stringify({...manifest,displayZeroWidthLoopFills:[loop]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,arcs:[{...review.arcs[0],sha256:'0'.repeat(64)},review.arcs[1]]}),/Stale reviewed zero-width loop arc/);
  assert.throws(()=>read({...review,periods:[{...review.periods[0],to:d}]}),/Invalid reviewed zero-width loop period/);
  const thickPaths=structuredClone(paths);thickPaths[1][2][1]=[2,1.1];const thick=fixtureFaces(records,thickPaths),thickData=readGlobeFaces(f=>thick.get(f)),thickManifest=JSON.parse(thick.get(worldFaceRoot+'manifest.json')),
    thickReview={...review,arcs:[1,2].map(id=>({id,sha256:fixtureHash(JSON.stringify(thickData.arcs.get(id).data))})),peers:[1,2].map(face=>({face,sourceSha256:thickData.feature(face,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(thickData.owners.get(face)))}))};
  assert.throws(()=>readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...thickManifest,displayZeroWidthLoopFills:[thickReview]})):thick.get(f)),/Positive-area reviewed zero-width loop/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  assert.equal(data.feature(2,a).asset.contentSha256,original.feature(2,a).asset.contentSha256);
  assert.deepEqual(data.feature(2,a).canonicalGeometry,original.feature(2,a).geometry);
  assert.equal(data.feature(2,a).geometry.indices.length,original.feature(2,a).geometry.indices.length+3);
  assert.notEqual(data.feature(2,a).meshContentSha256,original.feature(2,a).meshContentSha256);
  assert.deepEqual(data.feature(2,c).geometry,original.feature(2,c).geometry);
  assert.equal(data.feature(2,c).meshContentSha256,original.feature(2,c).meshContentSha256);
  assert.deepEqual(data.resolveDisplayFaceOwners(a),original.resolveFaceOwners(a));assert.deepEqual(data.resolveDisplayFaceOwners(c),original.resolveFaceOwners(c));assert(!data.owners.has(0));
  const slots=[...periods].flatMap(([id,ps])=>ps.map(p=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref})));
  const tiers=createFaceTiers(data,slots,null,{fineOnly:true});assert.ok(tiers({id:'A',asset:first.ref}).some(Boolean));
  assert.throws(()=>createFaceTiers(data,slots.map(r=>r.objectRef.id==='A'&&r.validFrom===a?{...r,validFrom:'1945-01-02'}:r)),/Stale reviewed zero-width loop binding/);
  const shared=buildSharedFaceExperiment({data,dates:[a,c],maxBatchFaces:1}),variants=shared.catalog.groups.map((g,i)=>({g,i})).filter(({g})=>g.keys[0].startsWith('2:'));
  assert.equal(variants.length,2);const paints=new Map([['A',{visible:true,color:'#ff0000'}],['B',{visible:true,color:'#00ff00'}]]);
  const fa=resolveSharedFaceExperimentFrame(shared.catalog,a,paints),fc=resolveSharedFaceExperimentFrame(shared.catalog,c,paints);
  const added=variants.find(({g})=>g.keys[0].endsWith(data.feature(2,a).meshContentSha256)),base=variants.find(({g})=>g.keys[0].endsWith(data.feature(2,c).meshContentSha256));
  assert.deepEqual(fa[added.i].pickOwners,[['A']]);assert.deepEqual(fc[added.i].pickOwners,[[]]);
  assert.deepEqual(fc[base.i].pickOwners,[['B']]);assert.deepEqual(fa[base.i].pickOwners,[[]]);
});
test('reviewed two-triangle microface requires exact unowned submicrometer connector',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31',prior='1944-01-01',priorEnd='1944-12-31';
  const L=[1,1],L2=[1,1+1e-14],R=[3,1],M=[2,1+1e-13],K=[.5,1+1e-14];
  const paths=[[2,1,[L,R]],[2,1,[R,M,L2]],[2,4,[L2,L]],[4,1,[L2,K,L]],[1,0,[[0,0],[4,0],[4,4],[0,4],[0,0]]],[3,0,[[5,0],[6,0],[6,1],[5,1],[5,0]]]];
  const owners=[[1,a,d,'["A"]'],[2,prior,priorEnd,'["B"]'],[4,prior,priorEnd,'["B"]'],[4,c,d,'["B"]'],[3,a,b,'["A"]'],[3,c,d,'["B"]']];
  const blobs=fixtureFaces(owners,paths),original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original),first=periods.get('A')[0];
  assert.equal(original.feature(2,a).canonicalGeometry.indices.length,6);
  const review={owner:'A',face:2,triangleCount:2,sourceSha256:original.feature(2,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(2))),
    neighbors:[{face:1,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(1)))}],
    zeroWidthConnectors:[{id:3,peer:4,sha256:fixtureHash(JSON.stringify(original.arcs.get(3).data)),ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(4)))}],
    periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'reviewed exact two-triangle numerical face and unowned short connector'};
  function read(row){const raw=Buffer.from(JSON.stringify({...manifest,displayOwnerMeshInclusions:[row]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,zeroWidthConnectors:[]}),/Stale reviewed display owner inclusion/);
  assert.throws(()=>read({...review,zeroWidthConnectors:[{...review.zeroWidthConnectors[0],sha256:'0'.repeat(64)}]}),/Stale reviewed display owner inclusion connector/);
  assert.throws(()=>read({...review,periods:[{...review.periods[0],to:d}]}),/Invalid reviewed display owner inclusion period/);
  const longPaths=structuredClone(paths),longL2=[1,1+1e-7];longPaths[1][2][2]=longL2;longPaths[2][2][0]=longL2;longPaths[3][2][0]=longL2;
  const long=fixtureFaces(owners,longPaths),longData=readGlobeFaces(f=>long.get(f)),longManifest=JSON.parse(long.get(worldFaceRoot+'manifest.json')),longReview={...review,zeroWidthConnectors:[{...review.zeroWidthConnectors[0],sha256:fixtureHash(JSON.stringify(longData.arcs.get(3).data))}]};
  assert.throws(()=>readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...longManifest,displayOwnerMeshInclusions:[longReview]})):long.get(f)),/Nonzero reviewed display owner inclusion connector/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);assert.deepEqual(data.feature(2,a).geometry,original.feature(2,a).geometry);
  assert.equal(data.resolveFaceOwners(a).has(2),false);assert.deepEqual(data.resolveDisplayFaceOwners(a).get(2),['A']);assert.equal(data.resolveDisplayFaceOwners(c).has(2),false);
  const slots=[...periods].flatMap(([id,ps])=>ps.map(p=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref}))),tiers=createFaceTiers(data,slots,null,{fineOnly:true});assert.ok(tiers({id:'A',asset:first.ref}).some(Boolean));assert.deepEqual(tiers.resolve('A',first.ref).displayMeshFaces,[1,2,3]);
  const shared=buildSharedFaceExperiment({data,dates:[a,c],maxBatchFaces:1}),g=shared.catalog.groups.findIndex(g=>g.keys[0].startsWith('2:')),paints=new Map([['A',{visible:true,color:'#ff0000'}],['B',{visible:true,color:'#00ff00'}]]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,a,paints)[g].pickOwners,[['A']]);assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paints)[g].pickOwners,[[]]);
});
test('explicit reviewed root-only numerical microface suppresses dated display primitive without removing source owner',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31';
  const square=x=>[[x,1],[x+1,1],[x+1,2],[x,2],[x,1]];
  const records=[[1,a,d,'["A"]'],[2,a,d,'["A"]'],[3,a,b,'["B"]'],[3,c,d,'["A"]']];
  const blobs=fixtureFaces(records,[[1,0,[[0,0],[2,0],[1,1e-15],[0,0]]],[2,0,square(4)],[3,0,square(6)]]),original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original),[first,second]=periods.get('A');
  const review={owner:'A',rootOnly:true,triangleCount:1,face:1,sourceSha256:original.feature(1,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(1))),periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'reviewed root-only numerical phantom display triangle'};
  function read(row){const raw=Buffer.from(JSON.stringify({...manifest,displayOwnerMeshExclusions:[row]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,rootOnly:false}),/Invalid reviewed display owner exclusion period/);assert.throws(()=>read({...review,triangleCount:3}),/Non-microface reviewed display owner exclusion/);
  assert.throws(()=>read({...review,face:2,sourceSha256:original.feature(2,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(2)))}),/Non-microface reviewed display owner exclusion/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);
  assert.deepEqual(data.feature(1,a).geometry,original.feature(1,a).geometry);assert.deepEqual(data.resolveFaceOwners(a).get(1),['A']);assert(!data.resolveDisplayFaceOwners(a).has(1));assert.deepEqual(data.resolveDisplayFaceOwners(c).get(1),['A']);
  const binding=(id,p)=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref}),slots=[binding('A',first),binding('A',second),...periods.get('B').map(p=>binding('B',p))],tiers=createFaceTiers(data,slots,null,{fineOnly:true});
  assert.deepEqual(tiers.resolve('A',first.ref).faces,[1,2]);assert.deepEqual(tiers.resolve('A',first.ref).displayMeshFaces,[2]);assert.equal(tiers.resolve('A',second.ref).displayMeshFaces,undefined);
  const shared=buildSharedFaceExperiment({data,dates:[a,c],maxBatchFaces:1}),g=shared.catalog.groups.findIndex(g=>g.keys[0].startsWith('1:')),paints=new Map([['A',{visible:true,color:'#123456'}],['B',{visible:true,color:'#abcdef'}]]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,a,paints)[g].pickOwners,[[]]);assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paints)[g].pickOwners,[['A']]);
});
test('reviewed equivalent inactive microface fills exact matching later boundary and drops already covered parent chain',async()=>{
  const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
  const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
  const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
  const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
  const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31',prior='1944-01-01',priorEnd='1944-12-31';
  const L=[1,1],B=[2,1],C=[1,1+1e-15];
  const paths=[[1,0,[L,B,C,L]],[4,2,[L,B]],[4,3,[B,C]],[4,0,[C,[0,1+1e-15],L]],[2,0,[L,[1,0],[2,0],B]],[3,0,[B,[2,2],[1,2],C]]];
  const owners=[[1,prior,priorEnd,'["H"]'],[2,a,d,'["P","A"]'],[3,a,d,'["P","A"]'],[4,prior,priorEnd,'["H"]'],[4,c,d,'["P"]']];
  const blobs=fixtureFaces(owners,paths),original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original),child=periods.get('A')[0],[p1,p2]=periods.get('P');
  const hash=f=>fixtureHash(JSON.stringify(original.owners.get(f))),review={face:1,sourceSha256:original.feature(1,a).asset.contentSha256,ownerHistorySha256:hash(1),points:[L,B,C],editions:[{from:a,to:d,arcs:[2,3].map(id=>({id,sha256:fixtureHash(JSON.stringify(original.arcs.get(id).data))})),positivePeers:[2,3].map(face=>({face,ownerHistorySha256:hash(face)})),voidPeer:{face:4,ownerHistorySha256:hash(4)}}],periods:[{from:a,to:b,chain:['P','A']},{from:c,to:d,chain:['A']}],bindings:[{owner:'A',from:child.from,to:child.to,ref:child.ref},{owner:'P',from:p1.from,to:p1.to,ref:p1.ref}],reason:'reviewed identical inactive numerical triangle with later two matching boundary segments and already-covered parent'};
  function read(row){const raw=Buffer.from(JSON.stringify({...manifest,displayEquivalentMicrofaceInclusions:[row]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
  assert.throws(()=>read({...review,points:[L,B,[1.1,1]]}),/Stale reviewed equivalent microface triangle/);
  assert.throws(()=>read({...review,editions:[{...review.editions[0],arcs:[{...review.editions[0].arcs[0],sha256:'0'.repeat(64)},review.editions[0].arcs[1]]}]}),/Stale reviewed equivalent microface arc/);
  assert.throws(()=>read({...review,periods:[{from:a,to:d,chain:['P','A']}]}),/Invalid reviewed equivalent microface ownership/);
  assert.throws(()=>read({...review,bindings:[review.bindings[0]]}),/Incomplete reviewed equivalent microface bindings/);
  const data=read(review);assert.deepEqual(data.owners,original.owners);assert.deepEqual(data.arcs,original.arcs);assert.deepEqual(facePeriods(data),periods);assert.deepEqual(data.feature(1,a).geometry,original.feature(1,a).geometry);
  assert(!data.resolveFaceOwners(a).has(1));assert.deepEqual(data.resolveDisplayFaceOwners(a).get(1),['P','A']);assert.deepEqual(data.resolveDisplayFaceOwners(c).get(1),['A']);assert.deepEqual(data.resolveDisplayFaceOwners(prior).get(1),['H']);
  const slots=[...periods].flatMap(([id,ps])=>ps.map(p=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref}))),tiers=createFaceTiers(data,slots,null,{fineOnly:true});
  assert.deepEqual(tiers.resolve('A',child.ref).displayMeshFaces,[1,2,3]);assert.deepEqual(tiers.resolve('P',p1.ref).displayMeshFaces,[1,2,3]);assert.equal(tiers.resolve('P',p2.ref).displayMeshFaces,undefined);
  assert.throws(()=>createFaceTiers(data,slots.map(r=>r.objectRef.id==='A'?{...r,validFrom:'1945-01-02'}:r)),/Stale reviewed equivalent microface binding/);
  const shared=buildSharedFaceExperiment({data,dates:[prior,a,c],maxBatchFaces:1}),g=shared.catalog.groups.findIndex(g=>g.keys[0].startsWith('1:')),paints=new Map([['A',{visible:true,color:'#ff0000'}],['P',{visible:true,color:'#00ff00'}],['H',{visible:true,color:'#123456'}]]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,prior,paints)[g].pickOwners,[['H']]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,a,paints)[g].pickOwners,[['P','A']]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paints)[g].pickOwners,[['A']]);
  const parentSource=original.feature(4,c),pg=parentSource.canonicalGeometry,key=pts=>pts.map(p=>JSON.stringify(p)).sort().join('|'),wanted=key([L,B,C]);
  let triangleIndex=-1;for(let i=0;i<pg.indices.length;i+=3){const pts=[0,1,2].map(j=>{const at=pg.indices[i+j]*2;return [pg.vertices[at],pg.vertices[at+1]];});if(key(pts)===wanted)triangleIndex=i/3;}
  assert(triangleIndex>=0&&pg.indices.length>3,'same native parent triangle must be present');
  const transfer={face:4,from:c,to:d,triangleIndex,sourceSha256:parentSource.asset.contentSha256,ownerHistorySha256:hash(4)},transferReview={...review,periods:[review.periods[0],{...review.periods[1],sharedChain:['P','A']}],transfers:[transfer]};
  const moved=read(transferReview);assert.deepEqual(moved.owners,original.owners);assert.deepEqual(moved.feature(4,c).geometry,parentSource.geometry);
  assert.equal(moved.sharedFeature(4,c).geometry.indices.length,parentSource.geometry.indices.length-3);assert.deepEqual(moved.sharedFeature(4,prior).geometry,original.feature(4,prior).geometry);
  assert.deepEqual(moved.resolveDisplayFaceOwners(c).get(1),['P','A']);assert.deepEqual(moved.resolveFaceOwners(c).get(4),['P']);
  const movedTiers=createFaceTiers(moved,slots,null,{fineOnly:true});assert.equal(movedTiers.resolve('P',p2.ref).displayMeshFaces,undefined);
  const movedShared=buildSharedFaceExperiment({data:moved,dates:[prior,a,c],maxBatchFaces:1}),movedSlot=movedShared.catalog.groups.findIndex(g=>g.keys[0].startsWith('1:')),movedParent=movedShared.catalog.groups.findIndex(g=>g.keys[0].endsWith(moved.sharedFeature(4,c).meshContentSha256));
  assert(movedParent>=0);assert.deepEqual(resolveSharedFaceExperimentFrame(movedShared.catalog,c,paints)[movedSlot].pickOwners,[['P','A']]);
  assert.deepEqual(resolveSharedFaceExperimentFrame(movedShared.catalog,c,paints)[movedParent].pickOwners,[['P']]);
  assert.throws(()=>read({...transferReview,transfers:[{...transfer,triangleIndex:triangleIndex===0?1:0}]}),/Mismatched reviewed shared equivalent triangle/);
});
test('reviewed borrowed native triangle is exact, dated, and preserves source faces',async()=>{
 const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
 const {facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
 const {buildSharedFaceExperiment}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
 const {resolveSharedFaceExperimentFrame}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const a='1945-01-01',b='1945-06-30',c='1945-07-01',d='1945-12-31',prior='1944-01-01',priorEnd='1944-12-31';
 const L=[1,1],B=[2,1],C=[1,1+1e-15],paths=[[4,2,[L,B]],[4,3,[B,C]],[4,0,[C,[0,1+1e-15],L]],[2,0,[L,[1,0],[2,0],B]],[3,0,[B,[2,2],[1,2],C]]],owners=[[2,a,d,'["A"]'],[3,a,b,'["A"]'],[3,c,d,'["B"]'],[4,prior,priorEnd,'["H"]']];
 const blobs=fixtureFaces(owners,paths),original=readGlobeFaces(f=>blobs.get(f)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),periods=facePeriods(original),first=periods.get('A')[0];
 const source=original.feature(4,a),g=source.canonicalGeometry,key=pts=>pts.map(p=>JSON.stringify(p)).sort().join('|'),wanted=key([L,B,C]);let triangleIndex=-1;
 for(let i=0;i<g.indices.length;i+=3){const pts=[0,1,2].map(j=>{const at=g.indices[i+j]*2;return [g.vertices[at],g.vertices[at+1]];});if(key(pts)===wanted)triangleIndex=i/3;}
 assert(triangleIndex>=0&&g.indices.length>3);
 const hash=f=>fixtureHash(JSON.stringify(original.owners.get(f))),review={face:2,sourceFace:4,triangleIndex,sourceSha256:source.asset.contentSha256,sourceOwnerHistorySha256:hash(4),owner:'A',points:[L,B,C],arcs:[1,2].map(id=>({id,sha256:fixtureHash(JSON.stringify(original.arcs.get(id).data))})),peers:[2,3].map(face=>({face,sourceSha256:original.feature(face,a).asset.contentSha256,ownerHistorySha256:hash(face)})),periods:[{from:first.from,to:first.to,ref:first.ref}],reason:'exact numerical triangle from inactive source; two positive peers share owner'};
 function read(row){const raw=Buffer.from(JSON.stringify({...manifest,displayBorrowedNativeTriangleFills:[row]}));return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?raw:blobs.get(f));}
 assert.throws(()=>read({...review,sourceSha256:'0'.repeat(64)}),/Stale reviewed borrowed native triangle index/);
 assert.throws(()=>read({...review,triangleIndex:triangleIndex===0?1:0}),/Mismatched reviewed borrowed native triangle/);
 assert.throws(()=>read({...review,arcs:[{...review.arcs[0],sha256:'0'.repeat(64)},review.arcs[1]]}),/Stale reviewed borrowed native triangle arc/);
 assert.throws(()=>read({...review,periods:[{...review.periods[0],to:d}]}),/Invalid reviewed borrowed native triangle period/);
 const next=read(review);assert.deepEqual(next.owners,original.owners);assert.deepEqual(next.arcs,original.arcs);assert.deepEqual(facePeriods(next),periods);assert.deepEqual(next.feature(4,a).geometry,source.geometry);
 assert.deepEqual(next.feature(2,a).canonicalGeometry,original.feature(2,a).geometry);assert.equal(next.feature(2,a).geometry.indices.length,original.feature(2,a).geometry.indices.length+3);
 assert.deepEqual(next.feature(2,c).geometry,original.feature(2,c).geometry);assert.deepEqual(next.resolveDisplayFaceOwners(a),original.resolveFaceOwners(a));
 const slots=[...periods].flatMap(([id,ps])=>ps.map(p=>({objectRef:{domain:'territorial',id},validFrom:p.from,validTo:p.to,geometryRef:p.ref}))),tiers=createFaceTiers(next,slots,null,{fineOnly:true});assert.ok(tiers({id:'A',asset:first.ref}).some(Boolean));
 const shared=buildSharedFaceExperiment({data:next,dates:[a,c],maxBatchFaces:1}),paint=new Map([['A',{visible:true,color:'#123456'}],['B',{visible:true,color:'#abcdef'}]]),added=shared.catalog.groups.findIndex(g=>g.keys[0].endsWith(next.feature(2,a).meshContentSha256)),base=shared.catalog.groups.findIndex(g=>g.keys[0].endsWith(next.feature(2,c).meshContentSha256));
 assert(added>=0&&base>=0&&added!==base);assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,a,paint)[added].pickOwners,[['A']]);assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paint)[added].pickOwners,[[]]);assert.deepEqual(resolveSharedFaceExperimentFrame(shared.catalog,c,paint)[base].pickOwners,[['A']]);
});

test('reviewed root mesh exclusion covers contiguous identical source owner rows but rejects a gap or changed full chain',async()=>{
 const {readGlobeFaces,createFaceTiers,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs'),{facePeriods}=await import('../../../scripts/lib/globe-face-periods.mjs');
 const a='1945-01-01',b='1945-03-31',c='1945-04-01',d='1945-06-30',e='1945-07-01',f='1945-12-31',square=x=>[[x,1],[x+1,1],[x+1,2],[x,2],[x,1]],arcs=[[1,0,[[0,0],[2,0],[1,1e-15],[0,0]]],[2,0,square(4)]];
 function setup(secondFrom,ids){const blobs=fixtureFaces([[1,a,b,'["A"]'],[1,secondFrom,d,JSON.stringify(ids)],[1,e,f,'["A"]'],[2,a,f,'["A"]']],arcs),data=readGlobeFaces(p=>blobs.get(p)),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json')),ref=facePeriods(data).get('A')[0].ref,review={owner:'A',rootOnly:true,triangleCount:1,face:1,sourceSha256:data.feature(1,a).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(data.owners.get(1))),periods:[{from:a,to:d,ref}],reason:'same owner split source rows'};return{data,ref,read:()=>readGlobeFaces(p=>p===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...manifest,displayOwnerMeshExclusions:[review]})):blobs.get(p))};}
 const good=setup(c,['A']),data=good.read();assert.deepEqual(data.owners,good.data.owners);assert.equal(data.resolveDisplayFaceOwners(a).has(1),false);assert.equal(data.resolveDisplayFaceOwners(c).has(1),false);assert.deepEqual(data.resolveDisplayFaceOwners(e).get(1),['A']);
 assert.throws(()=>setup('1945-04-02',['A']).read(),/Invalid reviewed display owner exclusion period/);assert.throws(()=>setup(c,['B']).read(),/Invalid reviewed display owner exclusion period/);assert.throws(()=>setup(c,['P','A']).read(),/Invalid reviewed display owner exclusion period/);
});

test('reviewed inactive face accepts only disjoint unreviewed arc variants',async()=>{
 const {readGlobeFaces,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
 const from='1945-01-01',to='1945-12-31',next='1946-01-01',end='1946-12-31';
 const a=[0,0],b=[4,0],tip=[1,1e-15],c=[4,2],d=[0,2];
 const paths=[[1,2,[a,tip,b]],[1,3,[c,d]],[1,0,[b,c]],[1,0,[d,a]],[2,0,[a,[0,-2],[4,-2],b]],[3,0,[c,[4,4],[0,4],d]]];
 const owners=new Map([[1,[{from,to,ids:['A']}]], [2,[{from,to,ids:['B']}]], [3,[{from:next,to:end,ids:['C']}]]]);
 const arcs=new Map(paths.map(([left,right],i)=>[i+1,{left,right}]));
 function fixture(variant){
  const alternates=variant?new Map([[variant.id,[{from:variant.from,to:variant.to}]]]):new Map();
  return encodeFaceTopology({owners,arcs,periods:[],alternates,arcPath:(id,day)=>(variant&&id===variant.id&&day===variant.from?variant.points:paths[id-1][2]).map(raw=>({raw,xy:raw}))},{}).files;
 }
 const originalBlobs=fixture(),original=readGlobeFaces(p=>originalBlobs.get(p));
 const approvals=[1,2].map(face=>({face,sourceSha256:original.feature(face,from).asset.contentSha256,
  ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face))),arcs:[{id:1,previous:a,tip,next:b}],
  collapsed:false,reason:'reviewed zero-width tip in existing active face lifetime'}));
 function read(variant,review=approvals){
  const blobs=fixture(variant),manifest=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  return readGlobeFaces(f=>f===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...manifest,displayMeshRepairs:review})):blobs.get(f));
 }
 const disjoint={id:2,from:next,to:end,points:[c,[2,2.25],d]};
 const baseline=read(),admitted=read(disjoint);
 assert.deepEqual(admitted.owners,baseline.owners);
 for(const face of [1,2]){
  assert.equal(admitted.feature(face,to).asset.contentSha256,baseline.feature(face,to).asset.contentSha256);
  assert.deepEqual(admitted.feature(face,to).geometry,baseline.feature(face,to).geometry);
 }
 assert.deepEqual(admitted.resolveEntityFaces('A',next),[]);
 assert.deepEqual(admitted.resolveEntityFaces('C',next),[3]);
 assert.notEqual(admitted.feature(3,next).asset.contentSha256,baseline.feature(3,next).asset.contentSha256);
 assert.throws(()=>read({...disjoint,from:to}),/Stale reviewed display mesh face/);
 assert.throws(()=>read({id:1,from:next,to:end,points:[a,[2,.1],b]}),/Invalid reviewed display mesh arc/);
 assert.throws(()=>read(disjoint,[{...approvals[0],sourceSha256:'0'.repeat(64)},approvals[1]]),/Stale reviewed display mesh face hash/);
 assert.throws(()=>read(disjoint,[{...approvals[0],ownerHistorySha256:'0'.repeat(64)},approvals[1]]),/Stale reviewed display mesh face/);
});

test('reviewed active face requires exact dated source and unreviewed arc hashes',async()=>{
 const {readGlobeFaces,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
 const from='1945-01-01',to='1947-12-31',start='1946-01-01',end='1946-12-31',a=[0,0],b=[4,0],tip=[1,1e-15],c=[4,2],d=[0,2];
 const paths=[[1,2,[a,tip,b]],[1,3,[c,d]],[1,0,[b,c]],[1,0,[d,a]],[2,0,[a,[0,-2],[4,-2],b]],[3,0,[c,[4,4],[0,4],d]]];
 const owners=new Map([[1,[{from,to,ids:['A']}]], [2,[{from,to,ids:['B']}]], [3,[{from,to,ids:['C']}]]]);
 const arcs=new Map(paths.map(([left,right],i)=>[i+1,{left,right}]));
 function fixture(variants=[]){
  const alternates=new Map(variants.map(v=>[v.id,[{from:v.from,to:v.to}]]));
  return encodeFaceTopology({owners,arcs,periods:[],alternates,arcPath:(id,day)=>(variants.find(v=>v.id===id&&v.from===day)?.points??paths[id-1][2]).map(raw=>({raw,xy:raw}))},{}).files;
 }
 const originalBlobs=fixture(),original=readGlobeFaces(p=>originalBlobs.get(p));
 const approvals=[1,2].map(face=>({face,sourceSha256:original.feature(face,from).asset.contentSha256,
  ownerHistorySha256:fixtureHash(JSON.stringify(original.owners.get(face))),arcs:[{id:1,previous:a,tip,next:b}],
  collapsed:false,reason:'reviewed static zero-width tip'}));
 const variant={id:2,from:start,to:end,points:[c,[2,2.25],d]};
 const candidate=fixture([variant]),unreviewed=readGlobeFaces(p=>candidate.get(p));
 const dated={from:start,to:end,sourceSha256:unreviewed.feature(1,start).asset.contentSha256,arcVariants:[{id:2,sourceSha256:unreviewed.arcBytes(2,start)}]};
 function read(variants,review){
  const blobs=fixture(variants),m=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  return readGlobeFaces(p=>p===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...m,displayMeshRepairs:review})):blobs.get(p));
 }
 const approved=rows=>[{...approvals[0],datedSources:rows},approvals[1]];
 const baseline=read([],approvals),admitted=read([variant],approved([dated]));
 assert.deepEqual(admitted.owners,baseline.owners);
 for(const day of [from,to]){
  assert.equal(admitted.feature(1,day).asset.contentSha256,baseline.feature(1,day).asset.contentSha256);
  assert.equal(admitted.feature(1,day).meshContentSha256,baseline.feature(1,day).meshContentSha256);
  assert.deepEqual(admitted.feature(1,day).geometry,baseline.feature(1,day).geometry);
 }
 assert.deepEqual(admitted.feature(2,start).geometry,baseline.feature(2,start).geometry);
 assert.equal(admitted.feature(1,start).asset.contentSha256,dated.sourceSha256);
 assert.notEqual(admitted.feature(1,start).meshContentSha256,baseline.feature(1,start).meshContentSha256);
 assert.notDeepEqual(admitted.feature(1,start).geometry,baseline.feature(1,start).geometry);
 assert.throws(()=>read([variant],approvals),/Stale reviewed display mesh face/);
 assert.throws(()=>read([variant],approved([{...dated,sourceSha256:'0'.repeat(64)}])),/dated source/);
 assert.throws(()=>read([variant],approved([{...dated,arcVariants:[{id:2,sourceSha256:'0'.repeat(64)}]}])),/dated .*variant/);
 assert.throws(()=>read([variant],approved([{...dated,to:'1946-12-30'}])),/dated .*variant/);
 assert.throws(()=>read([variant],approved([dated,dated])),/dated .*period/);
 assert.throws(()=>read([variant,{id:3,from:start,to:end,points:[b,[4.1,1],c]}],approved([dated])),/dated .*variant/);
 assert.throws(()=>read([{id:1,from:start,to:end,points:[a,[2,.1],b]}],approved([{...dated,arcVariants:[{id:1,sourceSha256:fixtureHash(JSON.stringify([a,[2,.1],b]))}]}])),/reviewed display mesh arc/);
 assert.throws(()=>read([variant],[{...approved([dated])[0],sourceSha256:'0'.repeat(64)},approvals[1]]),/Stale reviewed display mesh face hash/);
 assert.throws(()=>read([variant],[{...approved([dated])[0],ownerHistorySha256:'0'.repeat(64)},approvals[1]]),/Stale reviewed display mesh face/);
});

test('dated reviewed-tip arc only accepts immutable exact triplets with explicit active approval',async()=>{
 const {readGlobeFaces,worldFaceRoot}=await import('../../../scripts/lib/globe-territorial-faces.mjs');
 const from='1945-01-01',oldEnd='1945-12-31',start='1946-01-01',end='1946-12-31',to='1947-12-31';
 const a=[0,0],previous=[1,0],tip=[2,1e-15],next=[3,0],b=[4,0],c=[4,2],d=[0,2];
 const paths=[[1,2,[a,previous,tip,next,b]],[1,0,[b,c,d,a]],[2,0,[a,[0,-2],[4,-2],b]]];
 const owners=new Map([[1,[{from,to,ids:['A']}]], [2,[{from,to:oldEnd,ids:['B']}]]]);
 const arcs=new Map(paths.map(([left,right],i)=>[i+1,{left,right}]));
 function fixture(points,opts=owners){
  const alternates=points?new Map([[1,[{from:start,to:end}]]]):new Map();
  return encodeFaceTopology({owners:opts,arcs,periods:[],alternates,arcPath:(id,day)=>(points&&id===1&&day===start?points:paths[id-1][2]).map(raw=>({raw,xy:raw}))},{}).files;
 }
 const baselineBlobs=fixture(),base=readGlobeFaces(p=>baselineBlobs.get(p));
 const approvals=[1,2].map(face=>({face,sourceSha256:base.feature(face,from).asset.contentSha256,ownerHistorySha256:fixtureHash(JSON.stringify(base.owners.get(face))),
  arcs:[{id:1,previous,tip,next}],collapsed:false,reason:'reviewed immutable static triplet'}));
 const points=[a,[.5,.1],previous,tip,next,b],tripletSha=fixtureHash(JSON.stringify([[previous,tip,next]]));
 function approvalFor(points,triplet=tripletSha){
  const blobs=fixture(points),data=readGlobeFaces(p=>blobs.get(p));
  return {from:start,to:end,sourceSha256:data.feature(1,start).asset.contentSha256,arcVariants:[{id:1,sourceSha256:data.arcBytes(1,start),reviewedTripletsSha256:triplet}]};
 }
 const approved=(points,triplet)=>[{...approvals[0],datedSources:[approvalFor(points,triplet)]},approvals[1]];
 function read(points,review,opts=owners){
  const blobs=fixture(points,opts),m=JSON.parse(blobs.get(worldFaceRoot+'manifest.json'));
  return readGlobeFaces(p=>p===worldFaceRoot+'manifest.json'?Buffer.from(JSON.stringify({...m,displayMeshRepairs:review})):blobs.get(p));
 }
 const old=read(undefined,approvals),admitted=read(points,approved(points));
 for(const day of [from,to]){
  assert.deepEqual(admitted.feature(1,day).geometry,old.feature(1,day).geometry);
  assert.equal(admitted.feature(1,day).meshContentSha256,old.feature(1,day).meshContentSha256);
 }
 assert.deepEqual(admitted.owners,old.owners);
 assert.deepEqual(admitted.feature(2,oldEnd).geometry,old.feature(2,oldEnd).geometry);
 assert.deepEqual(admitted.resolveEntityFaces('B',start),[]);
 assert.notDeepEqual(admitted.feature(1,start).geometry,old.feature(1,start).geometry);
 const display=Array.from(admitted.feature(1,start).geometry.vertices);
 assert(display.some((x,i)=>i%2===0&&x===.5&&display[i+1]===.1),'selected variant detail must reach rendered mesh');
 assert(!display.some((x,i)=>i%2===0&&x===2&&display[i+1]===1e-15),'reviewed tip must still be removed');
 assert.throws(()=>read(points,approvals),/reviewed display mesh/);
 assert.throws(()=>read(points,approved(points,'0'.repeat(64))),/reviewed .*triplet/);
 for(const wrong of [[a,[.5,.1],[1,.01],tip,next,b],[a,previous,tip,next,tip,b],[a,previous,[2,'1/1000000000000000'],next,b],[[-.1,0],previous,tip,next,b]]){
  assert.throws(()=>read(wrong,approved(wrong)),/reviewed .*triplet|reviewed .*endpoint/);
 }
 const bothActive=new Map(owners);bothActive.set(2,[{from,to,ids:['B']}]);
 const bothBlobs=fixture(undefined,bothActive),bothBase=readGlobeFaces(p=>bothBlobs.get(p));
 const peer={...approvals[1],ownerHistorySha256:fixtureHash(JSON.stringify(bothBase.owners.get(2)))};
 assert.throws(()=>read(points,[approved(points)[0],peer],bothActive),/Stale reviewed display mesh face/);
});

test('detail atlas build cache recognizes producer and scanline recipe changes',()=>{
 const read=path=>readFileSync(new URL('../../../'+path,import.meta.url));
 const make=patch=>createMapRecordRecipe(path=>path===patch?Buffer.concat([read(path),Buffer.from('\n// changed detail recipe\n')]):read(path),{calculation:'fixture'});
 const recipe=make();
 const baseline=recipe('analytic-detail-atlas');
 assert.match(baseline,/^[a-f0-9]{64}$/);
 assert.notEqual(make('scripts/lib/globe-analytic-detail-atlas.mjs')('analytic-detail-atlas'),baseline);
 assert.notEqual(make('src/rendering/globe-analytic-compiler.js')('analytic-detail-atlas'),baseline);
});
