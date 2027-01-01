import test from 'node:test';
import assert from 'node:assert/strict';
import {physicalRowsFromSelection} from '../../../scripts/lib/globe-analytic-physical.mjs';
const geometry={type:'Polygon',coordinates:[[[0,0],[2,0],[2,2],[0,2],[0,0]]]};
const water={objectRef:{id:'water1',domain:'hydroBuiltin'},identity:{name:'Reservoir',entityKind:'lake',layerId:'lakes',source:'Source',sourceId:'s1'},assets:{coastlineProvenance:{source:'Approved',sourceId:'p1'}},geometry};
const lake={id:'builtin1',properties:{category:'lake',min_zoom:5,name:'Natural',source:'Hydro',source_id:'b1',layer_id:'lakes'},geometry};
test('native selection rows preserve exact source geometry and roles',()=>{const rows=physicalRowsFromSelection({landGeometry:geometry,waters:[water],lakes:[lake]});assert.deepEqual(rows.map(x=>[x.role,x.id]),[['land','neutral-land'],['water','water1'],['lake','builtin1']]);assert.ok(rows.every(r=>r.geometry===geometry));assert.equal(rows[1].properties.source,'Approved');assert.equal(rows[1].properties.source_id,'p1');assert.equal(rows[2].minZoom,5);assert.equal(rows[2].properties.name,'Natural');});
test('invalid hydro source is not invented or silently admitted',()=>{assert.throws(()=>physicalRowsFromSelection({lakes:[{...lake,properties:{...lake.properties,category:'river'}}]}),/lake/i);assert.throws(()=>physicalRowsFromSelection({lakes:[{...lake,properties:{...lake.properties,min_zoom:undefined}}]}),/zoom/i);assert.throws(()=>physicalRowsFromSelection({waters:[{...water,objectRef:null}]}),/identity/i);});

import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {createGlobeAnalyticPhysicalSource} from '../../../scripts/lib/globe-analytic-physical.mjs';
import {physicalRootKey} from '../../../src/rendering/globe-analytic-physical.js';
const box=(x,y)=>({type:'Polygon',coordinates:[[[x,y],[x+1,y],[x+1,y+1],[x,y+1],[x,y]]]});
test('native selection changes dated water but reuses land and builtin lake geometry',async()=>{
 const stored=new Map(),asset=(id,geometry)=>{const raw=Buffer.from(JSON.stringify(geometry)),zip=gzipSync(raw),url='assets/data/test-'+id+'.json.gz';stored.set(url,zip);return {url,encoding:'gzip',sha256:createHash('sha256').update(zip).digest('hex'),compressedBytes:zip.length,decodedBytes:raw.length};};
 const land=asset('land',box(0,0)),water=asset('water',box(10,10)),objectRef={domain:'hydroBuiltin',id:'waterbody:test'},geometryRef={id:'waterbody:test:v1',version:1};
 const waterObjects={identities:[{objectRef,entityKind:'lake',name:'Dated',layerId:'lakes',source:'fixture',sourceId:'water'}],geometries:[{geometryRef,asset:water,land}],timelineRecords:{schemaVersion:3,lifetimes:[{id:'life:test',objectRef,validFrom:'1942-01-01',validTo:null}],geometryBindings:[{id:'geometry:test',objectRef,validFrom:'1942-01-01',validTo:null,geometryRef}],propertyBindings:[],parentRelations:[]}};
 const ref={domain:'hydroBuiltin',id:'lake:test'},shape={id:'cached',version:1};
 const period={objectRef:ref,validFrom:'1938-01-01',validTo:'1950-12-31'};
 waterObjects.identities.push({objectRef:ref,entityKind:'lake'});
 waterObjects.timelineRecords.lifetimes.push({...period,id:'life:cached'});
 waterObjects.timelineRecords.geometryBindings.push({...period,id:'geometry:cached',geometryRef:shape});
 waterObjects.geometries.push({geometryRef:shape,asset:asset('cached',box(20,20)),land});
 waterObjects.lakeCache={byId:{'lake:test':waterObjects.geometries[1].asset.sha256}};
 const lakes=[{id:'lake:test',geometry:box(20,20),properties:{category:'lake',min_zoom:3,name:'Builtin',source:'fixture',source_id:'lake',layer_id:'lakes'}}];
 const source=createGlobeAnalyticPhysicalSource({physical:{asset:land,neutralLandPeriods:[],waterObjects},builtinLakes:lakes,readPinnedData:p=>{if(!stored.has(p))throw Error('unknown source');return stored.get(p);}});
 const a=await source.frame('1914-01-01',{zoom:5}),b=await source.frame('1942-01',{zoom:5}),c=await source.frame('2026-12-24',{zoom:5});
 assert.equal(b.day,'1942-01-31');assert.equal(Object.keys(a.palette.water).length,0);assert.equal(Object.keys(b.palette.water).length,1);assert.equal(b.layers.water,c.layers.water);assert.equal(a.layers.land,b.layers.land);assert.equal(b.layers.land,c.layers.land);assert.equal(a.layers.lake,b.layers.lake);assert.equal(b.layers.lake,c.layers.lake);
 const lf=Object.keys(a.palette.lake)[0];assert.deepEqual([a,b,c].map(f=>f.palette.lake[lf].active),[false,true,false]);
 const {prepareAnalyticPhysicalBandArchive}=await import('../../../scripts/lib/globe-analytic-physical-band.mjs');
 const records=new Map(),parts=new Map(),reuse={get:(k,i)=>records.get(k+i),put:(k,i,v)=>records.set(k+i,v)};
 const args={source,physical:{asset:land,neutralLandPeriods:[],waterObjects},from:'1914-01-01',to:'2026-12-24',
  put:(key,bytes)=>parts.set(key,bytes),restore:s=>parts.has(s.sha256)};
 const cold=await prepareAnalyticPhysicalBandArchive(args);
 const first=await prepareAnalyticPhysicalBandArchive({...args,reuse});
 assert.deepEqual(first.manifest,cold.manifest);
 const again=createGlobeAnalyticPhysicalSource({physical:args.physical,builtinLakes:lakes,
  readPinnedData:()=>assert.fail('unchanged land or water was fetched again')});
 const warm=await prepareAnalyticPhysicalBandArchive({...args,reuse,source:again});
 assert.deepEqual(warm.manifest,cold.manifest);
 assert.equal(warm.stats.layerBuilds,0);
 const address={depth:0,x:800,y:440};assert.equal(physicalRootKey(a,'lake',address),physicalRootKey(b,'lake',address));assert.equal(physicalRootKey(b,'lake',address),physicalRootKey(c,'lake',address));
});
