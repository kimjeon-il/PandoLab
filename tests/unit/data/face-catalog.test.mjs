import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerTerritories,identityRegistryPath,topologyCatalog} from '../../../tools/data/topology-catalog.mjs';
import {builtinIdentityRegistry} from '../../../src/data/builtin-country-identity.js';
import {facePeriods,splitFaceBinding,uncontestedFaceIntervals} from '../../../scripts/lib/globe-face-periods.mjs';
import {assertFaceBindingsPreserved} from '../../../tools/data/builtin-country-bytes.mjs';
import {exactBoundaryPartition} from '../../../tools/data/face-parity.mjs';
import {sharedArcRuns} from '../../../scripts/lib/globe-shared-arcs.mjs';
import {createFaceOutlines} from '../../../scripts/lib/globe-face-outlines.mjs';
import {encodeFaceTopology} from '../../../tools/data/face-topology.mjs';
import {readGlobeFaces,worldFaceRoot} from '../../../scripts/lib/globe-territorial-faces.mjs';

test('new dated territories resolve through the same source and runtime identity',()=>{
  const bytes=Buffer.from('{"countryObjects":[],"notes":"keep"}');
  const hash=b=>createHash('sha256').update(b).digest('hex');
  const id='state:test',code='TST';
  const index={entities:[{entityId:id}],sourceIdentities:[],countryObjects:{schemaVersion:1,objects:[],
    sourcePath:identityRegistryPath,sourceSha256:hash(bytes)}};
  const next=registerTerritories(index,[{id,code}],()=>bytes);
  assert.equal(index.countryObjects.sourceSha256,hash(next));
  assert.equal(JSON.parse(next).notes,'keep');
  assert.deepEqual(JSON.parse(next).countryObjects,index.countryObjects.objects);
  assert.equal(builtinIdentityRegistry(index).resolveObject(code).legacyRuntimeId,id);
  assert.throws(()=>registerTerritories(index,[{id,code}],()=>bytes),/Changed identity/);
  const earlier={id:'state:earlier',code:'EAR',countryId:code};
  index.entities.push({entityId:earlier.id});
  assert.throws(()=>registerTerritories(index,[{...earlier,countryId:'BAD'}],()=>next),/Unknown country/);
  const linked=registerTerritories(index,[earlier],()=>next);
  assert.equal(JSON.parse(linked).countryObjects.length,1);
  assert.equal(builtinIdentityRegistry(index).resolveObject('EAR').countryId,code);
  assert.equal(builtinIdentityRegistry(index).resolveObject(code).legacyRuntimeId,id);
});

test('territorial renaming keeps one geometry and requires continuous names',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='state:test',start='1967-11-30',end='1990-05-21';
  const territories=[{id,start,end,geometry:{type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]}}];
  w.edit({territories},true);
  const {files}=w.encode({}),data=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const definition={id,start,end,name:'First',notes:'Test',urls:['https://example.org'],color:'#123456'};
  const build=validFrom=>topologyCatalog(data,()=>JSON.stringify(index),[{territories,definitions:[{...definition,
    nameHistory:[{validFrom:start,validTo:'1970-11-29',name:'First'},{validFrom,validTo:end,name:'Second'}]}]}]);
  const {records}=JSON.parse(build('1970-11-30').files.get('index.json')).readIndex;
  assert.equal(records.geometryBindings.length,1);
  assert.deepEqual(records.propertyBindings.map(r=>[r.validFrom,r.validTo,r.value.name,r.value.names.ko.common]),
    [[start,'1970-11-29','First','First'],['1970-11-30',end,'Second','Second']]);
  for(const date of ['1970-11-29','1970-12-01'])assert.throws(()=>build(date),/Incomplete territorial name history/);
});

test('a dated seam repair reuses the preceding sliver and preserves a gap',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='state:test',reference='1917-12-05',start='1917-12-06',end='1918-11-12';
  const sliver=y=>({type:'Polygon',coordinates:[[[0,0],[.002,0],[.001,y],[0,0]]]});
  w.edit({territories:[{id,start:reference,end:reference,geometry:sliver(1e-10)},
    {id,start,end,geometry:sliver(2e-10)}]},true);
  const [peer,face]=w.owners.keys();
  const seam={id,face,peer,reference,start,end};
  assert.throws(()=>w.edit({territories:[],seams:[{...seam,end:'1918-11-13'}]}),/history/);
  w.edit({territories:[],seams:[seam]},true);
  assert.deepEqual(w.geometry(start,id),w.geometry(reference,id));
  assert.equal(w.active('1918-11-13').size,0);
  assert.equal(w.owners.has(face),false);
});

test('a missing rounded seam can rejoin its owner without taking an adjacent territory',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const id='state:test',reference='1918-01-21',start='1918-01-22',end='1918-02-28';
  const row={from:reference,to:end,ids:[id]};
  const paths=[[[0,0],[.001,0],[0,1e-14]],[[0,1e-14],[0,-1],[1,-1],[0,0]],[[0,0],[0,1e-14]]];
  const fixture=()=>faceWorkspace({
    arcs:new Map([[1,{left:1,right:2,data:1}],[2,{left:1,right:0,data:2}],[3,{left:2,right:0,data:3}]]),
    sides:new Map([[1,[1,2]],[2,[1,3]]]),alternates:new Map(),periods:[],
    owners:new Map([[1,[row]],[2,[{...row,to:reference}]]]),
    topology:{runs:paths.map(line=>line.map(xy=>({xy,raw:xy}))),references:new Map([[1,[1]],[2,[2]],[3,[3]]])}
  });
  const w=fixture(),q={territories:[],seams:[{id,face:2,anchor:1,start,end,reference}]};
  assert.notDeepEqual(w.geometry(start,id),w.geometry(reference,id));
  w.edit(q,true);
  assert.deepEqual(w.geometry(start,id),w.geometry(reference,id));
  const occupied=fixture();
  occupied.owners.get(2).push({from:start,to:end,ids:['state:other']});
  assert.throws(()=>occupied.edit(q,true),/seam incidence/);
});

test('a first territorial assignment survives storage and shares its dated frontier',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const data={arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}};
  const w=faceWorkspace(data),start='1920-03-08',end='1920-07-24',id='state:test';
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]};
  const q={territories:[{id,start,end,geometry}]};
  const peer={type:'Polygon',coordinates:[[[1,0],[2,0],[2,1],[1,1],[1,0]]]};
  q.territories.push({id:'state:neighbour',start,end,geometry:peer});
  w.edit(q);assert.equal(w.active(start).size,0);
  assert.throws(()=>w.edit({territories:[q.territories[0],q.territories[0]]}),/overlapping/);
  w.edit(q,true);
  const {files}=w.encode({});const read=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const restored=faceWorkspace(read);
  assert.equal(restored.active('1920-07-25').size,0);
  assert.equal(restored.active('1920-03-07').size,0);
  assert.deepEqual(restored.geometry(end,id).coordinates,[geometry.coordinates]);
  assert.deepEqual(restored.geometry(start,'state:neighbour').coordinates,[peer.coordinates]);
  const a=restored.segments(start,id),b=restored.segments(start,'state:neighbour');
  assert.equal([...a.keys()].filter(k=>b.has(k)).length,1);
  const {readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const meta=worldFaceRoot+'manifest.json';
  const displayMeshRepairs=[{face:999,sourceSha256:'retired mesh'}];
  files.set(meta,Buffer.from(JSON.stringify({...JSON.parse(files.get(meta)),displayMeshRepairs})));
  const analytic=faceWorkspace(readGlobeOutlines(p=>files.get(p)));
  assert.deepEqual(analytic.geometry(start,id),restored.geometry(start,id));
  assert.deepEqual(JSON.parse(analytic.encode({}).files.get(meta)).displayMeshRepairs,displayMeshRepairs);
});

test('one vertex pool serves signed borders and dated rational variants',()=>{
  const date='1970-01-01';
  const data={
    periods:[],owners:new Map([1,2].map(id=>[id,[{from:date,to:'9999-12-31',ids:['entity'+id]}]])),
    arcs:new Map([[1,{left:1,right:0}],[2,{left:2,right:0}]]),
    alternates:new Map([[2,[{from:date,to:date}]]]),
    arcPath(id,day){
      const points=id===1?[[0,0],[1,0],[2,0],[3,0]]:day===date?[[2,0],['3/2',1],[1,0]]:[[2,0],[1,0]];
      return points.map(raw=>({raw,xy:raw}));
    }
  };
  const {files,stats}=encodeFaceTopology(data,{});
  assert.equal(stats.vertices,5);
  assert.equal(stats.uses-stats.runs,1);
  const read=()=>readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const restored=read();
  assert.deepEqual(restored.owners,data.owners);
  assert.deepEqual(restored.arcPath(2).map(p=>p.raw),[[2,0],[1,0]]);
  assert.deepEqual(restored.arcPath(2,date)[1],{raw:['3/2',1],xy:[1.5,1]});
  assert.deepEqual(restored.shared.links.at(-1),[2,[[1,2,1]]]);
  files.set(worldFaceRoot+'vertex/00000.json',Buffer.from('[]'));
  assert.throws(read,/Face content mismatch/);
});

test('independent editions share a reversed partial frontier without changing either outline',()=>{
  const paths=new Map([
    [1,[[0,0],[1,0],[2,0],[3,0],[3,1],[0,1],[0,0]]],
    [2,[[2,0],[1,0],[1,-1],[2,-1],[2,0]]],
  ].map(([id,points])=>[id,points.map(raw=>({raw,xy:raw}))]));
  const data={arcs:new Map([[1,{left:11,right:0}],[2,{left:22,right:0}]]),
    sides:new Map([[11,[1]],[22,[2]]]),arcPath:id=>paths.get(id),arcBytes:id=>String(id)};
  const table=sharedArcRuns(data);
  assert.equal(table.reused,1);
  const shared=createFaceOutlines(data,new Map(table.links));
  const original=createFaceOutlines(data);
  const [a,b]=[11,22].map(face=>{
    const request={faces:[face],day:'2000-01-01'};
    const outline=shared.outline(request);
    assert.deepEqual(outline.geometry,original.outline(request).geometry);
    return outline;
  });
  assert.equal([...a.offsets.keys()].filter(id=>b.offsets.has(-id)).length,1);
});

test('conflict holds merge overlapping dates and retain both uncontested intervals',()=>{
  const row={owner:'A',from:'1944-01-01',to:'1944-03-31'};
  const parts=uncontestedFaceIntervals(row,[
    {owners:['B','A'],from:'1944-02-26',to:'1944-02-29'},
    {owners:['A','C'],from:'1944-02-01',to:'1944-02-27'},
    {owners:['B','C'],from:'1944-03-01',to:'1944-03-31'},
  ]);
  assert.deepEqual(parts,[{...row,to:'1944-01-31'},{...row,from:'1944-03-01'}]);
});

test('only exact subdivisions preserve a frozen modern boundary',()=>{
  const ring=[[0,0],[1,1],[1,2],[0,0]];
  const check=path=>exactBoundaryPartition({type:'Polygon',coordinates:[ring]},{
    sides:new Map([[1,[1]]]),arcs:new Map([[1,{left:1,right:0}]]),
    arcPath:()=>path.map(raw=>({raw})),
  },[1],'2026-01-01');
  assert.equal(check([ring[0],['1/3','1/3'],...ring.slice(1)].reverse()),true);
  assert.equal(check([ring[0],['1/3','3333333333333333/10000000000000000'],...ring.slice(1)]),false);
  assert.equal(check([ring[0],[2,2],...ring.slice(1)]),false);
  assert.equal(check(ring.slice(1)),false);
});

test('world ownership preserves month precision and open-ended modern intervals',()=>{
  const data={worldFaces:new Set([9]),owners:new Map([[9,[{from:'1820-09-01',to:'9999-12-31',ids:['MNE']}]]]),
    alternates:new Map(),feature:()=>({asset:{contentSha256:'abc'}})};
  const periods=facePeriods(data).get('MNE');
  const rows=splitFaceBinding({validFrom:'1820-09',validTo:null},periods);
  assert.equal(rows.length,1);
  assert.equal(rows[0].validFrom,'1820-09');
  assert.equal(rows[0].validTo,null);
  assert.match(rows[0].geometryRef.id,/^territorial-face:world:/);
});

test('country catalog regeneration cannot revive retired Soviet polygons',()=>{
  const make=id=>({readIndex:{records:{geometryBindings:[{objectRef:{id:'P'},validFrom:'1945-01-01',
    validTo:'1945-05-01',geometryRef:{id,version:1}}]}}});
  const source=make('territorial-face:soviet-union:abc');
  assert.doesNotThrow(()=>assertFaceBindingsPreserved(source,structuredClone(source)));
  assert.throws(()=>assertFaceBindingsPreserved(source,make('historical-world:old')),/Retired/);
  assert.throws(()=>assertFaceBindingsPreserved(source,{}),/Retired/);
});

test('shared boundary variants split both owners at exact days and restore the original references',()=>{
  const data={
    owners:new Map([[1,[{from:'1944-02-01',to:'1944-04-30',ids:['P','A']}]],
      [2,[{from:'1944-02-01',to:'1944-04-30',ids:['P','B']}]]]),
    arcs:new Map([[1,{left:1,right:2}]]),
    alternates:new Map([[1,[{from:'1944-03-01',to:'1944-03-01'}]]]),
    feature:(face,day)=>({asset:{contentSha256:face+(day==='1944-03-01'?'changed':'base')}}),
  };
  const byOwner=facePeriods(data);
  for(const owner of ['P','A','B']){
    const rows=byOwner.get(owner);
    assert.equal(rows.length,3);
    assert.deepEqual(rows[0].ref,rows[2].ref);
    assert.notDeepEqual(rows[0].ref,rows[1].ref);
    const old={id:'shared-modern',version:1};
    const split=splitFaceBinding({id:'t',validFrom:'1944-01-01',validTo:null,geometryRef:old},rows);
    assert.deepEqual(split.map(r=>[r.validFrom,r.validTo]),[
      ['1944-01-01','1944-01-31'],['1944-02-01','1944-02-29'],['1944-03-01','1944-03-01'],
      ['1944-03-02','1944-04-30'],['1944-05-01',null]]);
    assert.deepEqual(split[0].geometryRef,old);
    assert.deepEqual(split.at(-1).geometryRef,old);
    assert.equal(new Set(split.map(r=>r.id)).size,5);
    assert.deepEqual(split.flatMap(r=>splitFaceBinding(r,rows)),split);
  }
});

test('dated restoration replaces a fragmented shared line on both sides only',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const current=[[0,0],[1,0],[2,0]],original=[[0,0],[1,0.2],[2,0]];
  const runs=[current.slice(0,2),current.slice(1),[[2,0],[1,1],[0,0]],[[0,0],[1,-1],[2,0]]]
    .map(line=>line.map(raw=>({raw,xy:raw})));
  const ids=['A','B'],start='1920-08-12',end='1922-09-08';
  const w=faceWorkspace({topology:{runs,references:new Map([[1,[1,2,3]],[2,[-2,-1,4]]])},
    owners:new Map(ids.map((id,i)=>[i+1,[{from:'1900-01-01',to:'9999-12-31',ids:[id]}]])),
    arcs:new Map([1,2].map(n=>[n,{left:n,right:0,data:n}])),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map()});
  const restore={current,original,intervals:ids.map(id=>({id,start,end}))};
  assert.throws(()=>w.edit({restore:{...restore,current:original}}),/no longer matches/);
  w.edit({restore},true);
  for(const id of ids){
    for(const date of [start,end])assert.deepEqual(w.segments(date,id).get(5).map(p=>p.xy),original);
    for(const date of ['1920-08-11','1922-09-09'])assert.equal(w.segments(date,id).has(5),false);
  }
});

test('world edits preserve parent chains and reject removal of a final active face',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const owners=new Map([['A'],['A'],['parent','B']].map((ids,i)=>[i+1,[{ids,from:'1900-01-01',to:'9999-12-31'}]]));
  const data={owners,arcs:new Map(),alternates:new Map(),topology:{references:new Map(),runs:[]}};
  const w=faceWorkspace(data);
  const request={face:1,from:'A',owner:'B',start:'1946-04-07',end:'1947-01-01'};
  assert.deepEqual(w.edit(request).ids,['parent','B']);
  assert.deepEqual(w.active(request.start).get(1),['A']);
  w.edit(request,true);
  assert.deepEqual(w.active('1946-04-06').get(1),['A']);
  assert.deepEqual(w.active(request.end).get(1),['parent','B']);
  assert.deepEqual(w.active('1947-01-02').get(1),['A']);
  assert.throws(()=>w.edit({...request,face:2}),/last face/);
  assert.throws(()=>w.edit({...request,face:2,start:'1946-04-01'}),/last face/);
  assert.deepEqual(data.owners.get(1)[0].ids,['A']);
});

test('a reviewed outline drops only the exact dated backtrack and retains signed arc alignment',async()=>{
  const {createHash}=await import('node:crypto');
  const {outlineCoordinates}=await import('../../../src/geometry/face-outline.js');
  const original=[[0,0],[1,0],[1.1,0],[1,0],[1,1],[0,1],[0,0]];
  const rings=[original,original.map(([x,y])=>[x+2,y])];
  const data={sides:new Map([[1,[1]],[2,[2]]]),arcs:new Map([[1,{left:1,right:0}],[2,{left:2,right:0}]]),
    arcBytes:id=>String(id),arcPath:id=>rings[id-1].map(xy=>({xy,raw:xy}))};
  const source=createFaceOutlines(data).outline({faces:[1]});
  const hash=createHash('sha256').update(JSON.stringify(source.geometry)).digest('hex');
  const patch={remove:[0],append:[[[[0,1],[4,5]]]]};
  const {outline,arcs}=createFaceOutlines({...data,outlineRepairs:{[hash]:patch}});
  const fixed=outline({faces:[1]});
  assert.notEqual(fixed.revision,source.revision);
  assert.deepEqual(outlineCoordinates(fixed.polygons,arcs),[[[original[0],original[1],...original.slice(4)]]]);
  assert.deepEqual(outlineCoordinates(outline({faces:[2]}).polygons,arcs),[[rings[1]]]);
});
