import test from 'node:test';
import assert from 'node:assert/strict';
import {createAnalyticPhysicalCatalog,physicalRootKey,composePhysicalSample} from '../../../src/rendering/globe-analytic-physical.js';
import {createCanonicalTileCompiler} from '../../../src/rendering/globe-analytic-compiler.js';
const ring=(a,b,c,d)=>[[a,b],[c,b],[c,d],[a,d],[a,b]];
const poly=(...r)=>({type:'Polygon',coordinates:r});
const land=(geometry=poly(ring(-2,-2,2,2)),extra={})=>({role:'land',id:'land',geometry,...extra});
const lake=(id,geometry=poly(ring(0,0,1,1)),extra={})=>({role:'lake',id,geometry,...extra});
const at=(lon,lat,depth=0)=>({depth,x:Math.floor((lon+180)*4*2**depth),y:Math.floor((lat+90)*4*2**depth)});
const activeId=(f,role,id)=>Object.values(f.palette[role]).find(q=>q.id===id).face;
test('physical exact signed exterior and holes preserve raw immutable geometry',()=>{
 const outer=ring(-2,-2,2,2),hole=ring(-1,-1,1,1),catalog=createAnalyticPhysicalCatalog([land(poly(outer,hole))]);
 const f=catalog.frame('1914-01-01'),a=f.layers.land.arcs,face=activeId(f,'land','land');
 assert.equal(a.length,2);assert.deepEqual(a[0].points,outer);assert.deepEqual(a[1].points,hole);
 assert.equal(a[0].left,face);assert.equal(a[0].right,0);assert.equal(a[1].left,0);assert.equal(a[1].right,face);
 outer[1][0]=1;assert.equal(a[0].points[1][0],2);
});
test('builtin lake visibility is palette only, not a geometry cache invalidation',()=>{
 const catalog=createAnalyticPhysicalCatalog([land(),lake('lake',poly(ring(0,0,1,1)),{from:'1942-01-01',to:'1950-12-31',minZoom:4})]);
 const a=catalog.frame('1914-01-01',{zoom:5}),b=catalog.frame('1942-01-01',{zoom:5}),c=catalog.frame('1951-01-01',{zoom:5});
 const face=activeId(b,'lake','lake');
 assert.equal(a.palette.lake[face].active,false);assert.equal(b.palette.lake[face].active,true);assert.equal(c.palette.lake[face].active,false);
 assert.equal(a.layers.lake,b.layers.lake);assert.equal(b.layers.lake,c.layers.lake);
 const hidden=catalog.frame('1942-01-01',{zoom:0,lakesVisible:false,hiddenLakeIds:['lake']});
 assert.equal(hidden.palette.lake[face].active,false);
 assert.equal(physicalRootKey(a,'lake',at(0,.5)),physicalRootKey(hidden,'lake',at(0,.5)));
 assert.deepEqual(b.layers.lake.ownerHistories[face],[{from:'0001-01-01',to:'9999-12-31',ids:['["lake","lake"]']}]);
});
test('physical source root key includes distant longitude crossings, not unrelated latitude',()=>{
 const a=createAnalyticPhysicalCatalog([land()]).frame('1942-01-01');
 const b=createAnalyticPhysicalCatalog([land(),lake('far',poly(ring(-100,0,-99,1)))]).frame('1942-01-01');
 assert.notEqual(physicalRootKey(a,'lake',at(100,.5)),physicalRootKey(b,'lake',at(100,.5)));
 assert.equal(physicalRootKey(a,'lake',at(100,30)),physicalRootKey(b,'lake',at(100,30)));
});
test('physical exact raw rings reject open, zero-area, and uncut seam',()=>{
 const exact=poly([['1/3','0'],['2/3','0'],['2/3','1/3'],['1/3','0']]);
 const f=createAnalyticPhysicalCatalog([land(exact)]).frame('1914-01-01');
 assert.deepEqual(f.layers.land.arcs[0].points,exact.coordinates[0]);
 assert.throws(()=>createAnalyticPhysicalCatalog([land(poly([[0,0],[1,0],[1,1],[0,1]]))]),/closed/i);
 assert.throws(()=>createAnalyticPhysicalCatalog([land(poly(ring(179,0,-179,1)))]),/antimeridian/i);
 assert.throws(()=>createAnalyticPhysicalCatalog([land(poly([[0,0],[1,0],[2,0],[0,0]]))]),/zero.area/i);
});
test('physical paint order preserves historical territory and inactive lake mask',()=>{
 const zero={kind:'face',face:0},one={kind:'face',face:1},two={kind:'face',face:2},three={kind:'face',face:3};
 assert.deepEqual(composePhysicalSample({land:zero,country:one,water:zero,lake:zero}),{kind:'paint',role:'country',face:1});
 const samples={land:one,country:one,water:two,lake:three};
 assert.deepEqual(composePhysicalSample(samples,{palette:{lake:{3:{active:true}}}}),{kind:'paint',role:'lake',face:3});
 assert.deepEqual(composePhysicalSample(samples,{palette:{lake:{3:{active:false}}}}),{kind:'paint',role:'water',face:2});
 assert.equal(composePhysicalSample(samples).kind,'hold');
 assert.equal(composePhysicalSample({...samples,country:{kind:'hold'}}).kind,'hold');
});
test('physical layer actual exact compiler query respects holes, immutable lake, empty water',()=>{
 const f=createAnalyticPhysicalCatalog([land(poly(ring(-2,-2,2,2),ring(-1,-1,1,1))),lake('lake',poly(ring(0,0,.75,.75)),{from:'1942-01-01'})]).frame('1914-01-01');
 const landC=createCanonicalTileCompiler(f.layers.land),lakeC=createCanonicalTileCompiler(f.layers.lake),waterC=createCanonicalTileCompiler(f.layers.water);
 const q=(c,p)=>c.query(c.materialize(f.day,at(...p)),p);
 assert.equal(q(landC,[1.5,0]).face,activeId(f,'land','land'));
 assert.equal(q(landC,[.5,.5]).face,0);
 assert.equal(q(lakeC,[.5,.5]).face,activeId(f,'lake','lake'));
 assert.equal(f.palette.lake[activeId(f,'lake','lake')].active,false);
 assert.equal(q(waterC,[.5,.5]).face,0);
});
test('overlapping lake interiors retain all exact identities and only active lake paints',()=>{
 const f=createAnalyticPhysicalCatalog([land(),lake('first',poly(ring(0,0,1,1)),{from:'1942-01-01'}),lake('second',poly(ring(.1,.1,1.1,1.1)))]).frame('1914-01-01');
 const c=createCanonicalTileCompiler(f.layers.lake,{maxDepth:0}),p=[.55,.55],q=c.query(c.materialize(f.day,at(...p)),p);
 assert.equal(q.kind,'face');
 assert.deepEqual(q.faces,[activeId(f,'lake','first'),activeId(f,'lake','second')].sort((a,b)=>a-b));
 const zero={kind:'face',face:0},samples={land:zero,country:zero,water:zero,lake:q};
 assert.deepEqual(composePhysicalSample(samples,{palette:f.palette}),{kind:'paint',role:'lake',face:activeId(f,'lake','second')});
 const later=createAnalyticPhysicalCatalog([lake('first',poly(ring(0,0,1,1))),lake('second',poly(ring(.1,.1,1.1,1.1)))]).frame('1942-01-01');
 assert.deepEqual(composePhysicalSample(samples,{palette:later.palette}).faces,q.faces);
});
test('unchanged physical ring IDs and roots survive insertion of unrelated remote polygon',()=>{
 const r1=poly(ring(0,30,1,31)).coordinates,r2=poly(ring(1,40,2,41)).coordinates;
 const base=createAnalyticPhysicalCatalog([land({type:'MultiPolygon',coordinates:[r1,r2]})]).frame('1914-01-01');
 const updated=createAnalyticPhysicalCatalog([land({type:'MultiPolygon',coordinates:[poly(ring(5,-30,6,-29)).coordinates,r1,r2]})]).frame('1914-01-01');
 assert.equal(physicalRootKey(base,'land',at(.5,30.5)),physicalRootKey(updated,'land',at(.5,30.5)));
 assert.equal(base.layers.land.arcs[0].id,updated.layers.land.arcs[1].id);
 const dup=createAnalyticPhysicalCatalog([land({type:'MultiPolygon',coordinates:[r1,r1]})]).frame('1914-01-01');
 assert.notEqual(dup.layers.land.arcs[0].id,dup.layers.land.arcs[1].id);
});
test('same-ring remote edge modification reuses untouched root and exact source vertices',()=>{
 const a=[[-2,-10],[2,-10],[2,-5],[2,0],[2,5],[2,10],[-2,10],[-2,5],[-2,0],[-2,-5],[-2,-10]],b=a.map(([x,y])=>[x,y===-10?-11:y]);
 const x=createAnalyticPhysicalCatalog([land(poly(a))]).frame('1914-01-01');
 const y=createAnalyticPhysicalCatalog([land(poly(b))]).frame('1914-01-01');
 const address=at(.1,8.1);
 assert.equal(physicalRootKey(x,'land',address),physicalRootKey(y,'land',address));
 for(const [f,raw] of [[x,a],[y,b]]){
  const runs=f.layers.land.arcs;
  assert.ok(runs.length>1);
  assert.deepEqual(runs.flatMap((r,i)=>i?r.points.slice(1):r.points),raw);
  assert.deepEqual(runs.map(r=>r.sourceOffset),runs.map((_,i)=>runs.slice(0,i).reduce((n,r)=>n+r.points.length-1,0)));
  assert.equal(new Set(runs.map(r=>r.sourceRingSha256)).size,1);
  const c=createCanonicalTileCompiler(f.layers.land);assert.equal(c.query(c.materialize(f.day,address),[.1,8.1]).kind,'face');assert.ok(c.query(c.materialize(f.day,address),[.1,8.1]).face);
 }
});
test('exact dyadic orientation detects subnormal positive area, caches only immutable raw rings',()=>{
 const d=Number.MIN_VALUE,raw=[[0,0],[d,0],[d,d],[0,0]];
 const a=createAnalyticPhysicalCatalog([land(poly(raw))]).frame('1914-01-01');
 assert.ok(a.layers.land.arcs[0].left);assert.deepEqual(a.layers.land.arcs[0].points,raw);
 const b=ring(0,0,1,1);const first=createAnalyticPhysicalCatalog([land(poly(b))]).frame('1914-01-01');
 b[1][0]=2;const second=createAnalyticPhysicalCatalog([land(poly(b))]).frame('1914-01-01');assert.notEqual(first.layers.land.arcs[0].sourceSha256,second.layers.land.arcs[0].sourceSha256);
 const frozen=Object.freeze(ring(1,1,2,2).map(Object.freeze));const x=createAnalyticPhysicalCatalog([land(poly(frozen))]).frame('1914-01-01'),y=createAnalyticPhysicalCatalog([land(poly(frozen))]).frame('1942-01-01');
 assert.equal(x.layers.land.arcs[0].points,y.layers.land.arcs[0].points);assert.equal(x.layers.land.arcs[0].sourceSha256,y.layers.land.arcs[0].sourceSha256);
});
