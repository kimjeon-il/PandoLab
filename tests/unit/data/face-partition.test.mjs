import test from 'node:test';
import assert from 'node:assert/strict';
import {createFaceOutlines} from '../../../scripts/lib/globe-face-outlines.mjs';
import {allocateJointPartition,bindDatedPartition,jointLoopChanges,sameReviewedShape,
  partitionProfiles,readDatedPartition,selectDatedPieces,splitReviewedFace} from '../../../tools/data/face-partition.mjs';
import {makePoint,readGlobeOutlines,worldFaceRoot} from '../../../scripts/lib/globe-analytic-outlines.mjs';
import {encodeFaceTopology} from '../../../tools/data/face-topology.mjs';
import {containsSourcePoint} from '../../../scripts/lib/globe-face-triangulation.mjs';

test('adding territories keeps signed inspection vertex pages across repeated saves',()=>{
  const path=worldFaceRoot+'manifest.json';
  let files=encodeFaceTopology({arcs:new Map([[1,{left:1,right:0}]]),owners:new Map(),
    periods:[],alternates:new Map(),arcPath:()=>[[1,0],['1/3',1],[1,0]].map(makePoint)},{}).files;
  for(const id of [2,3]){
    const previousPages=JSON.parse(files.get(path)).chunks;
    const before=previousPages.vertex;
    const data=readGlobeOutlines(p=>files.get(p)),previous=data.arcPath;
    // Uncommitted workbench rows have no published slot.
    data.topology.runs.push([[50,50],[51,50]].map(makePoint));
    data.arcs=new Map([[id,{left:id,right:0}],...data.arcs]);
    data.arcPath=i=>i===id?[[id,0],[1,0],['1/3',1],[id,0]].map(makePoint):previous(i);
    files=encodeFaceTopology(data,{}).files;
    const pages=JSON.parse(files.get(path)).chunks,after=pages.vertex;
    for(const kind of ['arc','run'])
      assert.deepEqual(pages[kind].slice(0,previousPages[kind].length),previousPages[kind]);
    assert.deepEqual(after.slice(0,before.length),before);
    assert.equal(after.at(-1).count,1);
    assert.equal(pages.run.at(-1).count,1);
    const saved=readGlobeOutlines(p=>files.get(p));
    assert.strictEqual(saved.arcPath(id)[2],saved.arcPath(1)[1]);
  }
});

test('a hole inside a shell stays inside when its display position rounds to the edge',()=>{
  const shell=[[1,0],[2,0],[2,2],[1,2],[1,0]].map(makePoint);
  const p=makePoint(['18014398509481985/18014398509481984',1]);
  assert.equal(p.xy[0],1);
  assert.equal(containsSourcePoint(shell,p),true);
  assert.equal(containsSourcePoint(shell,makePoint([1,1])),false);
  assert.equal(containsSourcePoint(shell,makePoint(['18014398509481983/18014398509481984',1])),false);
});

test('joint review permits only ordered exact cuts and retains the signed shell',()=>{
  const a=[0,0],b=[2,0],c=[2,2],d=[0,2],cut=['1/3',0];
  const poly=ring=>({coordinates:[[ring]]});
  const input=poly([a,b,c,d,a]),source=p=>p;
  const accepts=ring=>sameReviewedShape(input,poly(ring),source);
  assert.equal(accepts([cut,b,c,d,a,cut]),true);
  assert.equal(accepts([a,['1/3','1/9007199254740993'],b,c,d,a]),false);
  assert.equal(accepts([a,[1,0],cut,b,c,d,a]),false);
  assert.equal(accepts([a,d,c,b,a]),false);
  assert.equal(sameReviewedShape(poly([a,b,b,c,d,a]),input,source),true);
  assert.equal(sameReviewedShape(poly([a,b,[1,0],[3,0],a]),{coordinates:[]},source),true);
});

test('a split reserves permanent numbers only after proving closure and retains both adjacent dates',()=>{
  const start='1945-02-01',end='1945-02-28',a=[0,0],b=[1,0],c=[1,1],d=[0,1];
  const data={owners:new Map([[7,[{from:'1945-01-01',to:'1945-03-31',ids:['P']}]]]),
    sides:new Map([[7,[8]]]),arcs:new Map([[8,{left:7,right:0}]]),alternates:new Map(),arcBytes:()=>'source'};
  const graph={start,end,peers:[],faces:[7],edges:[[8,'source']],parts:[[2,['P'],[7]],[3,['P'],[7]]],
    arcs:[[2,0,[a,b,c]],[3,0,[c,d,a]],[2,3,[c,a]]],predecessors:[[0],[0],[]]};
  let calls=0;
  const options={base:'source',dependencies:[],reserve:counts=>{
    calls++;
    return {face:{start:81,count:counts.face.count},edge:{start:91,count:counts.edge.count}};
  }};
  assert.throws(()=>allocateJointPartition(data,{...graph,arcs:graph.arcs.slice(1),
    predecessors:graph.predecessors.slice(1)},options),/Open joint/);
  assert.equal(calls,0);
  const result=allocateJointPartition(data,graph,options);
  assert.deepEqual(result.owners.get(7).map(r=>[r.from,r.to]),[
    ['1945-01-01','1945-01-31'],['1945-03-01','1945-03-31']]);
  assert.deepEqual(result.lineage.map(r=>[r.parent,r.child]),[[7,81],[7,82],[8,91],[8,92]]);
  assert.equal(result.arcs.get(93).left,81);
  assert.equal(result.arcs.get(93).right,82);
  assert.equal(data.owners.get(7).length,1);
});

test('a dated child split keeps the original peer edges and the parent in other eras',()=>{
  const start='1945-08-25',end='1953-12-31',a=[0,0],b=[1,0],c=[1,1],d=[0,1];
  const data={owners:new Map([[7,[{from:'1944-01-01',to:'1955-12-31',ids:['P']}]]]),
    sides:new Map([[7,[8,9]]]),arcs:new Map([[8,{left:7,right:11}],[9,{left:12,right:7}]]),
    alternates:new Map(),arcBytes:()=>'source',arcPath:n=>(n===8?[a,b,c]:[a,d,c]).map(raw=>({raw,xy:raw}))};
  const graph={start,end,edges:[[8,'source'],[9,'source']],parts:[[2,['P','A'],[7]],[3,['P','B'],[7]]],
    arcs:[[2,0,[a,b,c]],[3,0,[c,d,a]],[2,3,[c,a]]],predecessors:[[0],[1],[]]};
  const reserve=()=>({face:{start:21,count:2},edge:{start:31,count:1}});
  const result=splitReviewedFace(data,graph,7,{base:'base',reserve,dependencies:[]});
  assert.deepEqual(result.owners.get(21).map(r=>r.ids),[['P'],['P','A'],['P']]);
  assert.deepEqual(result.owners.get(22).map(r=>r.ids),[['P'],['P','B'],['P']]);
  assert.deepEqual(result.arcs.get(9),{left:12,right:22});
  assert.deepEqual(result.arcs.get(8),{left:21,right:11});
  assert.equal(result.owners.has(7),false);
  assert.deepEqual(result.arcPath(31).map(p=>p.raw),[c,a]);
});

test('disputed dates cannot leak into adjacent canonical intervals',()=>{
  const held={1:[['1920-07-18','1920-09-07']]};
  const profiles={1:[['1920-01-01','1920-07-18',['A'],[5]],['1920-09-07','end',['B'],[6]]],
    2:[['1920-01-01','end',['C'],[7]]]};
  const {windows}=partitionProfiles({profiles,held});
  assert.deepEqual(windows,[['1920-01-01','1920-07-17'],['1920-09-07','9999-12-31'],['1920-01-01','9999-12-31']]);
  profiles[1][0][1]='1920-07-19';
  assert.throws(()=>partitionProfiles({profiles,held}),/disputed/);
});

test('two dated faces cancel a reversed shared run across distinct source arc IDs',()=>{
  const a=[0,0],b=[1,0],c=[1,1],d=[0,1];
  const windows=[['1944-01-01','1944-12-31'],['1945-01-01','1945-12-31']];
  const parts={1:[[0,[['A'],[1]]],[1,[['A'],[1]]]],2:[[1,[['A'],[2]]]]};
  const arcs=[[1,0,[a,b,c,a]],[2,0,[a,c,d,a]]];
  const reserve=()=>({face:{start:10,count:2},edge:{start:20,count:2}});
  const data=bindDatedPartition({windows,parts,arcs,origins:[[[8]],[[9]]]},
    {base:'scope',reserve,dependencies:[]});
  const layer={data,labels:data.labels,keep:{1:[['1944-02-01','1944-09-01',['A']]]}};
  const selected=selectDatedPieces([layer]);
  assert.equal(selected.owners.get(10)[0].to,'1944-09-01');
  assert.deepEqual([...selected.arcs.keys()],[20]);
  assert.throws(()=>selectDatedPieces([{...layer,keep:{2:layer.keep[1]}}]),/Unproved/);
  assert.deepEqual(data.owners.get(10),[{from:windows[0][0],to:windows[1][1],ids:['A']}]);
  const outline=createFaceOutlines(data,new Map([[20,[[20,0,2],[20,2,3]]],
    [21,[[20,3,2],[21,1,3]]]])).outline;
  const shape=outline({faces:[10,11],day:windows[1][0]}).geometry;
  assert.equal(sameReviewedShape({coordinates:[[[a,b,c,d,a]]]},shape,p=>p),true);
  assert.equal(outline({faces:[10],day:windows[0][0]}).geometry.coordinates[0][0].length,4);
});

test('a shared junction on a dated variant does not alter the base path',()=>{
  const start='1919-01-01',end='1920-01-01',raw=[[0,0],[2,0]];
  const base=[[0,0],[2,1]], points=p=>p.map(xy=>({xy,raw:xy}));
  const data={arcs:new Map([[1,{left:1,right:0,data:'base'}]]),sides:new Map([[1,[1]]]),
    owners:new Map([[1,[{from:start,to:end,ids:['A']}]]]),
    alternates:new Map([[1,[{from:start,to:end,data:'variant'}]]]),
    arcBytes:(n,day)=>day>=start&&day<=end?'variant':'base',
    arcPath:(n,day)=>points(day>=start&&day<=end?raw:base)};
  const block={arcs:new Map(),sides:new Map(),owners:new Map()};
  const windows=[{start,end,faces:[1],edges:[[1,'variant']]}];
  const cut=[raw[0],['1/3',0],raw[1]];
  const {combined}=readDatedPartition(data,block,windows,new Map([['variant',cut]]));
  assert.deepEqual(combined.arcPath(1,start).map(p=>p.raw),cut);
  assert.deepEqual(combined.arcPath(1).map(p=>p.raw),base);
  assert.equal(combined.arcBytes(1),'base');
  assert.notEqual(combined.arcBytes(1,end),'variant');
  assert.equal(data.alternates.get(1)[0].data,'variant');
});

test('joint subdivision binds reverse runs to distinct permanent loops',()=>{
  const start='1920-01-01',end='1920-02-01',a=[1,0],b=[1,1];
  const data={owners:new Map([1,2].map(i=>[i,[{from:start,to:end,ids:[String(i)]}]])),
    arcs:new Map([1,2].map(i=>[i,{left:i,right:0}])),alternates:new Map(),
    sides:new Map([[1,[1]],[2,[2]]]),arcBytes:i=>String(i)};
  const graph={start,end,peers:[],directions:[],edges:[[1,'1'],[2,'2']],faces:[1,2],
    parts:[[3,['1'],[1]],[4,['2'],[2]]],arcs:[[3,4,[a,b]],[3,0,[b,[0,0],a]],[4,0,[a,[2,0],b]]]};
  const [left,right]=jointLoopChanges(data,graph);
  assert.deepEqual(left.runs[0],right.runs[0].slice().reverse());
  assert.throws(()=>jointLoopChanges(data,{...graph,parts:graph.parts.slice(1)}),/coverage/);
});
