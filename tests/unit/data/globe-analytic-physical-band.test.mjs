import test from 'node:test';import assert from 'node:assert/strict';import {gunzipSync} from 'node:zlib';
import {createAnalyticPhysicalCatalog} from '../../../src/rendering/globe-analytic-physical.js';
import {createCanonicalTileCompiler} from '../../../src/rendering/globe-analytic-compiler.js';
import {prepareAnalyticPhysicalBandArchive,physicalCalendar} from '../../../scripts/lib/globe-analytic-physical-band.mjs';
import {createPhysicalBandReader} from '../../../src/rendering/globe-analytic-physical-band-reader.js';
const box=(x,y)=>({type:'Polygon',coordinates:[[[x,y],[x+1,y],[x+1,y+1],[x,y+1],[x,y]]]});
test('date calendar, immutable lake and exact band source picks',async()=>{
 const physical={neutralLandPeriods:[{validFrom:'1920-01',validTo:'1920-03'}],waterObjects:{timelineRecords:{lifetimes:[{validFrom:'1942-01-01',validTo:null}],geometryBindings:[]},builtinLakeStarts:[{validFrom:'1919-02-20',validTo:'1919-03'}]}};
 const land=createAnalyticPhysicalCatalog([{role:'land',id:'neutral-land',geometry:box(0,0)}]),lakes=createAnalyticPhysicalCatalog([{role:'lake',id:'l',geometry:box(20,20),minZoom:3}]),water=createAnalyticPhysicalCatalog([{role:'water',id:'w',geometry:box(10,10),from:'1942-01-01'}]);
 const source={async frame(day,options){const l=land.frame(day),w=water.frame(day),h=lakes.frame(day,{...options,hiddenLakeIds:day<'1919-02-20'||day>='1919-04-01'?['l']:[]});return {layers:{land:l.layers.land,water:w.layers.water,lake:h.layers.lake},palette:{land:l.palette.land,water:w.palette.water,lake:h.palette.lake}}}};
 const stored=new Map(),out=await prepareAnalyticPhysicalBandArchive({source,physical,from:'1914-01-01',to:'2026-12-24',put:(id,b)=>{assert(!stored.has(id));stored.set(id,b)}});
 assert.deepEqual(physicalCalendar(physical,'1914-01-01','2026-12-24').map(r=>r.from),['1914-01-01','1919-02-20','1919-04-01','1920-01-01','1920-04-01','1942-01-01']);
 assert.equal(new Set(out.manifest.frames.map(f=>f.geometry.land)).size,1);assert.equal(new Set(out.manifest.frames.map(f=>f.geometry.lake)).size,1);assert.equal(new Set(out.manifest.frames.map(f=>f.geometry.water)).size,2);assert.equal(out.manifest.frames.length,4);
 const read=createPhysicalBandReader(out.manifest,out.manifestSha256,async s=>gunzipSync(stored.get(s.sha256)));
 for(const [day,role,x,y,expected] of [['1914-01-01','land',.5,.5,true],['1914-01-01','water',10.5,10.5,false],['1942-01-01','water',10.5,10.5,true],['2026-12-24','lake',20.5,20.5,true]]){
  const scope=await read.readScope(day,role,y,y+.25),c=createCanonicalTileCompiler(scope),address={depth:0,x:Math.floor((x+180)*4),y:Math.floor((y+90)*4)};const q=c.query(c.materialize(day,address),[x+.01,y+.01]);assert.equal(q.kind,'face');assert.equal(!!q.face,expected);
 }
 const id=Object.keys(read.frame('1919-02-20').palette.lake)[0];assert.equal(read.frame('1919-02-20',{zoom:2}).palette.lake[id].active,false);assert.equal(read.frame('1919-02-20',{zoom:3}).palette.lake[id].active,true);const below=read.frame('1919-02-20',{zoom:2}).palette,above=read.frame('1919-02-21',{zoom:3.1}).palette;assert.strictEqual(read.frame('1919-02-22',{zoom:3.2}).palette,above);assert.strictEqual(read.frame('1919-02-22',{zoom:2.5}).palette,below);assert.notStrictEqual(above,below);assert.equal(read.frame('1919-02-22',{zoom:3.2,lakesVisible:false}).palette.lake[id].active,false);assert.equal((await read.readScope('1914-01-01','lake',20,21)).localKey,(await read.readScope('2026-12-24','lake',20,21)).localKey);
 assert.throws(()=>createPhysicalBandReader(out.manifest,'0'.repeat(64),async()=>new Uint8Array()),/untrusted/);const corrupt=createPhysicalBandReader(out.manifest,out.manifestSha256,async()=>new Uint8Array([1]));await assert.rejects(corrupt.readScope('1914-01-01','land',0,.25),/integrity/);
});
test('physical worker returns aligned source samples and exact pick, palette independent',async()=>{
 const {createPhysicalViewportWorkerSession}=await import('../../../src/rendering/globe-analytic-physical-worker-session.js');
 const land=createAnalyticPhysicalCatalog([{role:'land',id:'land',geometry:box(0,0)},{role:'water',id:'water',geometry:box(.25,.25)},{role:'lake',id:'lake',geometry:box(.4,.4),from:'1950-01-01',minZoom:3}]);
 const stored=new Map(),built=await prepareAnalyticPhysicalBandArchive({source:land,physical:{waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[{validFrom:'1950-01-01'}]}},from:'1949-01-01',to:'1950-01-02',put:(id,b)=>stored.set(id,b)});
 const sourceDigest='a'.repeat(64),s=createPhysicalViewportWorkerSession({manifest:built.manifest,manifestSha256:built.manifestSha256,sourceDigest,day:'1949-01-01',readVerifiedChunk:async spec=>gunzipSync(stored.get(spec.sha256))});
 const f=await s.prepare({view:{center:[.5,.5],zoom:8},width:1,height:1,viewportWidth:100,viewportHeight:100,poseKey:'fixture'});
 assert.equal(f.status,'ready');assert.equal(f.sourceDigest,sourceDigest);assert.deepEqual(f.samples[f.slots[0]],{land:true,waters:['water','lake']});
 const p=await s.pick({coordinate:[.5,.5]});assert.deepEqual(p.ids,['water','lake']);assert.equal(p.land,true);
 assert.equal(Object.values(f.palette.lake)[0].active,false);
 assert.equal(Object.values(s.palette({zoom:8}).lake)[0].active,false);
 s.dispose();await assert.rejects(()=>s.pick({coordinate:[.5,.5]}),/disposed/);
});

test('physical reader reuses verified immutable rows across adjacent source scopes',async()=>{
 const catalog=createAnalyticPhysicalCatalog([{role:'land',id:'land',geometry:{type:'Polygon',coordinates:[[[0,0],[1,0],[1,8],[0,8],[0,0]]]}}]);
 const stored=new Map(),built=await prepareAnalyticPhysicalBandArchive({source:catalog,physical:{waterObjects:{timelineRecords:{lifetimes:[],geometryBindings:[]},builtinLakeStarts:[]}},from:'1949-01-01',to:'1949-01-02',put:(id,b)=>stored.set(id,b)});
 let reads=0;const read=createPhysicalBandReader(built.manifest,built.manifestSha256,async spec=>{reads++;return gunzipSync(stored.get(spec.sha256))});
 const a=await read.readScope('1949-01-01','land',0,4),first=reads;
 assert.ok(first>0);
 const b=await read.readScope('1949-01-01','land',.25,4.25);assert.equal(reads,first);
 const c=await read.readScope('1949-01-01','land',0,4);assert.deepEqual(a,c);
 assert.ok(b.segments.length);
});
