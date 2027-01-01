import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {registerTerritories,identityRegistryPath,topologyCatalog,unmappedTerritories,canReplayEarlierCoverage} from '../../../tools/data/topology-catalog.mjs';
import {builtinIdentityRegistry} from '../../../src/data/builtin-country-identity.js';
import {facePeriods,splitFaceBinding,uncontestedFaceIntervals} from '../../../scripts/lib/globe-face-periods.mjs';
import {assertFaceBindingsPreserved} from '../../../tools/data/builtin-country-bytes.mjs';
import {exactBoundaryPartition} from '../../../tools/data/face-parity.mjs';
import {sharedArcRuns} from '../../../scripts/lib/globe-shared-arcs.mjs';
import {createFaceOutlines} from '../../../scripts/lib/globe-face-outlines.mjs';
import {encodeFaceTopology,planVertexNormalization} from '../../../tools/data/face-topology.mjs';
import {readGlobeFaces,worldFaceRoot} from '../../../scripts/lib/globe-territorial-faces.mjs';

test('earlier coverage survives unrelated edits but never a change to the owner or parent',()=>{
  const catalog=(a,b,c)=>({entities:[a,b,c].map((sha256,i)=>({entityId:['A','B','C'][i],sha256}))});
  const before=catalog('a','b','c'),other=catalog('a','b','new');
  const d={id:'A',start:'1911-12-29',end:'1911-12-31',prepend:{parents:[{parentId:'B'}]}};
  const batch={definitions:[d],territories:[{id:d.id,start:d.start,end:d.end,geometry:{}}]};
  const replay=(current,batches=[batch])=>canReplayEarlierCoverage(batches,new Set(['A']),before,current);
  assert.equal(replay(other),true);
  assert.equal(replay(catalog('changed','b','c')),false);
  assert.equal(replay(catalog('a','changed','c')),false);
  assert.equal(replay(other,[batch,batch]),false);
  assert.equal(replay(other,[{...batch,definitions:[{...d,prepend:undefined,fillGap:true}]}]),false);
});

test('reviewed flags preserve partial dates and respect the entire lifetime',async()=>{
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const flag=(validFrom,validTo)=>({validFrom,validTo,value:{policy:'none'}});
  const build=flags=>unmappedTerritories(()=>JSON.stringify(index),[{
    id:'SUB',start:'1941-04',end:'1952-09-14',flags,
    code:'SUB',geographicRegion:'Africa',name:'Subject',color:'#123456',notes:'Review',urls:['https://example.org']
  }]);
  const result=build([flag('1941-04','1949'),flag('1950','1952-09-14')]);
  const rows=JSON.parse(result.files.get('index.json')).readIndex.records.propertyBindings;
  assert.deepEqual(rows.filter(r=>r.property==='flag').map(r=>[r.validFrom,r.validTo]),
    [['1941-04','1949'],['1950','1952-09-14']]);
  assert.throws(()=>build([flag('1941','1949')]),/Invalid flag period/);
  assert.throws(()=>build([flag('1950','1952-09')]),/Invalid flag period/);
  assert.throws(()=>build([flag('1941-04','1949'),flag('1949-12','1950')]),/already occupied/);
});

test('concurrent editors reserve disjoint persistent numbers and record split ancestry',async t=>{
  const {territoryStore}=await import('../../../tools/data/territory-store.mjs');
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const root=mkdtempSync(join(tmpdir(),'pando-ids-'));
  t.after(()=>rmSync(root,{recursive:true}));
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const edit=coordinates=>({territories:[{id:'a',start:'1950-01-01',end:'1970-01-01',geometry:{type:'MultiPolygon',coordinates}}]});
  const a=[0,0],b=[1,0],c=[1,1],d=[0,1];
  w.edit(edit([[[a,b,c,d,a]]]),true);
  const q=edit([[[a,b,c,a]],[[a,c,d,a]]]),{counts}=w.edit(q);
  const {Worker}=await import('node:worker_threads');
  const {fileURLToPath}=await import('node:url');
  const url=fileURLToPath(new URL('../../../tools/data/territory-store.mjs',import.meta.url));
  const seed=territoryStore(root,{ledger:{claim(request,floor,size){
    return {generation:1,scope:'fixture',request,size,edge:floor.edge+size,face:floor.face+size};
  }}});
  const first=seed.reserve(counts,'first');
  seed.transaction(()=>{
    const other=territoryStore(root);
    try{
      other.db.exec('PRAGMA busy_timeout=0');
      assert.deepEqual(other.reserve(counts,'first'),first);
      assert.throws(()=>other.reserve({...counts,face:{...counts.face,count:3}},'first'),/changed allocation request/);
    }finally{other.close();}
  });
  seed.close();
  const jobs=Array.from({length:6},(_,i)=>new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');
      const s=require(workerData.url).territoryStore(workerData.root);
      const result=s.reserve(workerData.counts,'editor-'+workerData.i);s.close();parentPort.postMessage(result);`,
      {eval:true,workerData:{url,root,counts,i}});
    worker.on('error',reject);worker.once('message',resolve);
  }));
  const reservations=await Promise.all(jobs);
  for(const k of ['face','edge'])assert.equal(new Set(reservations.flatMap(r=>[r[k].start,r[k].start+1])).size,12);
  const allocation=reservations[0],{lineage}=w.edit(q,true,allocation);
  for(const kind of ['face','edge']){
    const ids=lineage.filter(r=>r.kind===kind&&r.parent===1).map(r=>r.child);
    assert.deepEqual(ids,[allocation[kind].start,allocation[kind].start+1]);
  }
  assert.throws(()=>w.edit(q,true,allocation),/Occupied|Resolve|Unexpected/);
  const db=territoryStore(root);
  try{assert.equal(db.reserve(counts,'next').edge.start,16);}finally{db.close();}
});

test('comparison keeps both traversals of a shared run while editing exposes it once',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const date='1951-06-04',span={from:date,to:date,ids:['A']};
  const a=[0,0],b=[1,1],seam=[a,['1/3','1/3'],b];
  const runs=[seam,[b,[0,1],a],[a,[1,0],b]];
  const w=faceWorkspace({arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),owners:new Map([[1,[span]],[2,[span]]]),
    topology:{references:new Map([['a',[1,2]],['b',[-1,3]]]),
      runs:runs.map(line=>line.map(raw=>({raw,xy:raw===seam[1]?[1/3,1/3]:raw})))}});
  assert.deepEqual(w.comparisonPaths(date,'A'),[seam,runs[1],seam,runs[2]]);
  assert.equal(w.segments(date,'A').size,3);
});

test('signed administrative sides follow the dated parent without losing the child boundary',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const from='1918-09-01',to='1919-01-01',line=[[1,0],[1,1]];
  const w=faceWorkspace({arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),
    owners:new Map([[1,[{from,to,ids:['A']}]],[2,[{from,to:from,ids:['A','B']}]]]),
    topology:{references:new Map([['a',[1]],['b',[-1]]]),runs:[line.map(raw=>({raw,xy:raw}))]}});
  assert.deepEqual(w.comparisonPaths(from,'A'),[line,line]);
  assert.deepEqual(w.comparisonPaths(from,'B'),[line]);
  assert.equal(w.boundaries(from,'A').length,0);
  assert.deepEqual(w.comparisonPaths(to,'A'),[line]);
});

test('a replacement spanning a handover preserves the previous owner through the transfer eve',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const previous={from:'1918-10-31',to:'1918-11-03',ids:['AUT']};
  const end='1919-07-31',ring=[[0,0],[1,0],[1,1],[0,0]];
  const w=faceWorkspace({arcs:new Map([[1,{left:1,right:0,data:'a'}]]),sides:new Map([[1,[1]]]),
    alternates:new Map(),owners:new Map([[1,[{...previous},{from:'1918-11-04',to:end,ids:['ITA']}]]]),
    topology:{references:new Map([['a',[1]]]),runs:[ring.map(xy=>({raw:xy,xy}))]}});
  w.edit({territories:[{id:'ITA',start:'1918-11-01',end,
    geometry:{type:'MultiPolygon',coordinates:[[[[2,0],[3,0],[3,1],[2,0]]]]}}]},true);
  assert.deepEqual(w.owners.get(1),[previous]);
});

test('relink accepts consecutive cuts only in order on the retained segment',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const date='1945-09-02',point=(x,y=0)=>({raw:[x,y],xy:[x,y]});
  function check(p,q){
    const l=point(0),r=point(1);
    const w=faceWorkspace({
      arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
      sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),
      owners:new Map([[1,[{from:date,to:date,ids:['a']}]],[2,[{from:date,to:date,ids:['b']}]]]),
      topology:{references:new Map([['a',[1]],['b',[2]]]),runs:[[l,p,q,r],[r,l]]}
    });
    w.edit({relink:{id:'a',peer:'b',date,arcs:[1],chains:[{before:[1],after:[-2],omit:[1,2]}]}},true);
    assert.deepEqual(w.arcPath(1,date),[l,r]);
  }
  check(point(.25),point(.75));
  const first={raw:[.5,0],xy:[.5,0]},next={raw:['18014398509481985/36028797018963968',0],xy:[.5,0]};
  check(first,next);
  assert.throws(()=>check(next,first),/Unordered/);
  assert.throws(()=>check(point(.75),point(.25)),/Unordered/);
  assert.throws(()=>check(point(.25),point(.75,1e-15)),/Off-line/);
});

test('a face patch keeps the exact peer junction across different run partitions',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const date='1947-08-15',lo={xy:[0,0],raw:[0,0]},hi={xy:[1,0],raw:[1,0]};
  const join={xy:[1/3,0],raw:['1/3',0]};
  const w=faceWorkspace({
    arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),
    owners:new Map([[1,[{from:date,to:date,ids:['a']}]],[2,[{from:date,to:date,ids:['b']}]]]),
    topology:{references:new Map([['a',[1]],['b',[2,3]]]),runs:[[lo,hi],[hi,join],[join,lo]]}
  });
  const row={id:'a',start:date,end:date,sourceFace:1,before:[lo.xy,hi.xy],after:[lo.xy,join.xy,hi.xy],peerArcs:[-2]};
  assert.throws(()=>w.edit({territories:[{...row,peerArcs:[2]}]},true),/Peer chain differs/);
  w.edit({territories:[row]},true);
  assert.deepEqual(w.arcPath(1,date),[lo,join,hi]);
  assert.deepEqual(w.history.get(1).find(r=>r.from===date).refs,[-3,-2]);
});

test('a dated boundary edit skips a shared run on an extinct border',async()=>{
 const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
 const line=[[1,0],[1,1]],date='1960-01-01';
 const w=faceWorkspace({
  arcs:new Map([[1,{left:10,right:0,data:'now'}],[2,{left:20,right:0,data:'old'}]]),
  sides:new Map([[10,[1]],[20,[2]]]),alternates:new Map(),
  owners:new Map([[10,[{from:'1954-10-26',to:'9999-12-31',ids:['A']}]],
   [20,[{from:'1900-01-01',to:'1954-10-25',ids:['B']}]]]),
  topology:{references:new Map([['now',[1]],['old',[-1]]]),runs:[line.map(raw=>({xy:raw,raw}))]}
 });
 const [{boundary}]=w.boundaries(date,'A');
 const prior=w.history.get(2);
 const result=w.edit({id:'A',date,boundary,section:line,inside:[[1.1,.5]],periodRange:[date,'1960-12-31']},true);
 assert.deepEqual(result.ranges.map(r=>r.face),[10]);
 assert.equal(w.history.get(2),prior);
 assert.equal(w.arcPath(1,date).length,3);
});

test('dated frontier keeps exact shared cuts, reverse runs and unaffected editions',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const start='1917-01-01',end='1917-03-01',from='1916-01-01',to='1918-01-01';
  const a={xy:[0,0],raw:[0,0]},b={xy:[1,0],raw:[1,0]},cut={xy:[1/3,0],raw:['1/3',0]};
  const w=faceWorkspace({
    arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),
    owners:new Map([[1,[{from,to,ids:['a']}]],[2,[{from,to,ids:['b']}]]]),
    topology:{references:new Map([['a',[1]],['b',[2,3]]]),runs:[[a,b],[b,cut],[cut,a]]}
  });
  const request=line=>({frontier:{align:[{line,edges:[1,2].map(edge=>({edge,start,end}))}]}});
  assert.throws(()=>w.edit(request([a.raw,cut.xy,b.raw]),true),/discard original/);
  cut.raw[1]=cut.xy[1]=1e-15;
  assert.throws(()=>w.edit(request([a.raw,cut.raw,b.raw])),/changes source segment/);
  const signed=request([a.raw,cut.raw,b.raw]);
  signed.frontier.exact=true;
  signed.frontier.reviews=[{id:'a',start,end}];
  assert.throws(()=>w.edit(signed,true),/changes source segment/);
  cut.raw[1]=cut.xy[1]=0;
  // Reverse storage swaps left/right. Opposite stored directions alone
  // are insufficient to establish that the two owners face each other.
  const side=(reversed,right)=>faceWorkspace({
    arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:right?0:2,right:right?2:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[right?-2:2]]]),alternates:new Map(),
    owners:new Map([[1,[{from,to,ids:['a']}]],[2,[{from,to,ids:['b']}]]]),
    topology:{references:new Map([['a',[1]],['b',[2]]]),runs:[[a,b],reversed?[b,cut,a]:[a,cut,b]]}
  });
  const exact=request([a.raw,cut.raw,b.raw]);
  exact.frontier.exact=true;
  assert.throws(()=>side(true,true).edit(exact,true),/opposite frontier/);
  assert.throws(()=>side(false,false).edit(exact,true),/opposite frontier/);
  const forward=side(false,true);
  forward.edit(exact,true);
  assert.deepEqual(forward.arcPath(1,start),forward.arcPath(2,start));
  w.edit(request([a.raw,['2/6',0],b.raw]),true);
  assert.deepEqual(w.history.get(1)[1].refs,[-3,-2]);
  assert.deepEqual(w.history.get(2)[1].refs,[2,3]);
  assert.deepEqual(w.arcPath(1,start),[a,cut,b]);
  for(const d of [from,to])assert.deepEqual(w.arcPath(1,d),[a,b]);
});

test('closed frontier keeps its origin and both owners when a shared path wraps the ring',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const from='1916-01-01',to='1918-01-01',start='1917-01-01',end='1917-03-01';
  const [a,b,c,d]=[[0,0],[1,0],[2,0],[1,-1]].map(raw=>({raw,xy:raw}));
  const whole=[a,b,c],loop=[b,a,d,c,b];
  const owners=new Map([1,2,3].map(id=>[id,[{from,to,ids:[String(id)]}]]));
  const w=faceWorkspace({
    arcs:new Map([[1,{left:1,right:3,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]],[3,[-1]]]),alternates:new Map(),owners,
    topology:{references:new Map([['a',[1]],['b',[-2]]]),runs:[whole,loop.slice().reverse()]}
  });
  const edges=[{edge:1,face:1,opposite:3,start,end},{edge:2,face:2,opposite:0,start,end}];
  const request=(line,refs=edges)=>({frontier:{exact:true,align:[{line,edges:refs,referenceOnly:true}]}});
  const line=whole.map(p=>p.raw);
  assert.throws(()=>w.edit(request(line,[{...edges[0],opposite:0},edges[1]]),true),/reference faces/);
  assert.throws(()=>w.edit(request([a.raw,[0.5,0],b.raw,c.raw]),true),/retain every vertex/);
  const {ranges}=w.edit(request(line),true);
  assert.deepEqual(ranges.map(r=>r.face).sort(),[1,2,3]);
  for(const date of [from,start,end,to]){
    assert.deepEqual(w.arcPath(1,date),whole);
    assert.deepEqual(w.arcPath(2,date),loop);
  }
  const [u,v]=w.history.get(1)[1].refs,refs=w.history.get(2)[1].refs;
  assert.deepEqual([refs[0],refs.at(-1)],[-u,-v]);
  assert.deepEqual(w.history.get(2).map(r=>r.refs.length),[1,3,1]);
  assert.deepEqual(w.owners.get(3),[{from,to,ids:['3']}]);
});

test('exterior relink requires exact peer junctions even at identical display coordinates',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const date='1918-11-30',lo={xy:[0,0],raw:[0,0]},hi={xy:[1,0],raw:[1,0]};
  const join={xy:[1/3,0],raw:['1/3',0]},rounded={xy:join.xy,raw:join.xy};
  const workspace=middle=>faceWorkspace({
    arcs:new Map([[1,{left:1,right:0,data:'a'}],[2,{left:2,right:0,data:'b'}]]),
    sides:new Map([[1,[1]],[2,[2]]]),alternates:new Map(),
    owners:new Map([[1,[{from:date,to:date,ids:['a']}]],[2,[{from:date,to:date,ids:['b']}]]]),
    topology:{references:new Map([['a',[1,2]],['b',[3,4]]]),
      runs:[[lo,middle],[middle,hi],[hi,join],[join,lo]]}
  });
  const relink={id:'a',peer:'b',date,arcs:[1],chains:[{before:[1,2],after:[-4,-3]}]};
  const other=workspace(rounded);
  assert.throws(()=>other.edit({relink},true),/Mismatched/);
  assert.deepEqual(other.arcPath(1,date)[1].raw,rounded.raw);
  const equivalent={raw:['2/6',0],xy:join.xy},w=workspace(equivalent);
  const {boundary}=w.boundaries(date,'a')[0],selection={id:'a',date,boundary,inside:[]};
  assert.deepEqual(boundary.ends,[lo.raw,join.raw]);
  assert.equal(w.locate({...selection,section:[lo.raw,join.raw]}).run,1);
  assert.throws(()=>w.locate({...selection,section:[lo.raw,rounded.raw]}),/selection changed/);
  assert.throws(()=>w.locate({...selection,section:[lo.raw,join.raw],inside:[{vertex:rounded.raw}]}),/source vertex/);
  assert.equal(w.edit({relink}).ranges.length,1);
  assert.deepEqual(w.arcPath(1,date)[1].raw,equivalent.raw);
  w.edit({relink},true);
  assert.deepEqual(w.arcPath(1,date),w.arcPath(2,date).slice().reverse());
  assert.deepEqual(w.arcPath(1,date)[1].raw,join.raw);
});

test('incremental exact frontier shares the signed run without rewriting coordinates or adjacent dates',async()=>{
 const {prepareTopology,storeFaceIndex}=await import('../../../scripts/lib/globe-analytic-topology.mjs');
 const {analyticBandGrid}=await import('../../../scripts/lib/globe-analytic-build.mjs');
 const {boundaryChange}=await import('../../../tools/data/face-service.mjs');
 const from='1910-01-01',to='1920-12-31',start='1917-01-01',end='1917-12-31';
 const lines=[[[1,0],[1,1]],[[1,1],[0,1],[0,0],[1,0]],[[1,0],[2,0],[2,1],[1,1]],[[1,1],[1,.5],[1,0]]];
 const {files}=encodeFaceTopology({
  owners:new Map([[11,[{from,to,ids:['A']}]],[22,[{from,to,ids:['B']}]]]),
  arcs:new Map(lines.map((_,i)=>[i+1,{left:i<2?11:22,right:0}])),alternates:new Map(),
  periods:[],arcPath:id=>lines[id-1].map(raw=>({xy:raw,raw}))
 },{});
 storeFaceIndex(files,null,analyticBandGrid);
 const read=p=>files.get(p),source={...prepareTopology(read,null,analyticBandGrid,null),read};
 const index=Object.fromEntries([...files].map(([p,b])=>[p,{sha256:createHash('sha256').update(b).digest('hex')}]));
 const edits=[{request:{frontier:{exact:true,align:[{line:[[1,0],[1,'1/2'],[1,1]],edges:[1,4].map(edge=>({edge,start,end}))}]}}}];
 const result=boundaryChange('base',{index,manifest:source.manifest,open:()=>source},edits);
 const {data,index:after}=result.delta;
 assert.deepEqual(data.arcPath(1,start).map(p=>p.raw),lines[3].slice().reverse());
 assert.deepEqual(data.arcPath(1,from).map(p=>p.raw),lines[0]);
 assert.deepEqual(data.arcPath(1,to).map(p=>p.raw),lines[0]);
 assert.deepEqual(after.db.get('a',1).variants[0].refs,after.db.get('a',4).refs.slice().reverse().map(r=>-r));
 assert.deepEqual(source.db.get('a',1).variants,[]);
 assert.equal([...result.changed.keys()].some(p=>p.startsWith(worldFaceRoot+'vertex/')||p.startsWith(worldFaceRoot+'owner/')),false);
});

test('incremental shared boundary storage preserves prior dates and reuses private slots',async()=>{
 const {faceWorkspace,indexedWorkspaceData}=await import('../../../tools/data/face-workspace.mjs');
 const {encodeBoundaryTopology}=await import('../../../tools/data/face-topology.mjs');
 const {prepareTopology,storeFaceIndex}=await import('../../../scripts/lib/globe-analytic-topology.mjs');
 const {analyticBandGrid}=await import('../../../scripts/lib/globe-analytic-build.mjs');
 const root=worldFaceRoot,date='1920-01-01',from='1910-01-01',to='9999-12-31';
 const lines=[[[1,0],[1,1]],[[1,1],[0,1],[0,0],[1,0]],[[1,0],[2,0],[2,1],[1,1]]];
 const {files:inputs}=encodeFaceTopology({
  owners:new Map([[11,[{from,to,ids:['A']}]],[22,[{from,to,ids:['B']}]]]),
  arcs:new Map([[1,{left:11,right:22}],[2,{left:11,right:0}],[3,{left:22,right:0}]]),
  periods:[],alternates:new Map(),arcPath:id=>lines[id-1].map(raw=>({raw,xy:raw}))
 },{});
 storeFaceIndex(inputs,null,analyticBandGrid);
 const index=prepareTopology(p=>inputs.get(p),null,analyticBandGrid,null);
 const w=faceWorkspace(indexedWorkspaceData(index));
 const boundary=w.boundaries(date,'A').find(b=>b.boundary.edge==='1').boundary;
 const edit={boundary,section:lines[0],id:'A',date,inside:[[1.1,.5]],periodRange:[date,'1920-12-31']};
 const {ranges}=w.edit(edit,true);
 const source={...index,read:p=>inputs.get(p)},history={edits:[{request:edit,ranges}]};
 const {files:delta,affected,stats}=encodeBoundaryTopology(source,w,history);
 const {boundaryChange}=await import('../../../tools/data/face-service.mjs');
 const receipts=Object.fromEntries([...inputs].map(([p,b])=>[p,{sha256:createHash('sha256').update(b).digest('hex')}]));
 const result=boundaryChange('base',{index:receipts,manifest:index.manifest,open:()=>source},history.edits);
 const {storedArcChanges}=await import('../../../scripts/lib/globe-analytic-topology.mjs');
 const candidate=result.delta.index,renderRoot=candidate.manifest.renderIndex.root;
 assert.deepEqual(storedArcChanges(candidate,source.sourceDigest,renderRoot),[1]);
 assert.throws(()=>storedArcChanges(candidate,'other',renderRoot),/wrong arc change baseline/);
 assert.throws(()=>storedArcChanges(candidate,source.sourceDigest,'other'),/wrong arc change baseline/);
 assert.deepEqual([...result.scope],['A','B']);
 assert.equal(result.edition.has(root+'owner/00000.json'),false);
 const revised=result.delta.data.arcPath(1,date);
 assert.deepEqual(revised.map(p=>p.raw),[[1,0],[1.1,.5],[1,1]]);
 assert.equal(result.delta.vertexNumbers.get(revised[1].xy),6);
 assert.deepEqual(result.delta.data.arcPath(1,'1921-01-01').map(p=>p.raw),edit.section);
 assert.deepEqual([...affected],[11,22]);
 assert.deepEqual([stats.vertices,stats.runs],[7,4]);
 assert.deepEqual([...delta.keys()].sort(),['manifest.json','run/00000.json','variants.json','vertex/00000.json'].map(p=>root+p));
 assert.deepEqual(JSON.parse(delta.get(root+'variants.json')),[[1,...edit.periodRange,[4]]]);
 const changed=new Map([...inputs,...delta]);
 storeFaceIndex(changed,inputs,analyticBandGrid);
 // A second edit to all uses of this dated path can reuse both private
 // slots. The base line, variant references and owner pages stay unchanged.
 const second={...prepareTopology(p=>changed.get(p),null,analyticBandGrid,null),read:p=>changed.get(p)};
 const move=faceWorkspace(indexedWorkspaceData(second));
 const request={id:'A',date,boundary:move.boundaries(date,'A').find(b=>b.boundary.edge==='1').boundary,
  section:[[1,0],[1.1,.5],[1,1]],inside:[[1.2,.5]]};
 const save=move.edit(request,true);
 const scoped=encodeBoundaryTopology(second,move,{edits:[{request,ranges:save.ranges}]});
 assert.deepEqual([...scoped.files.keys()].sort(),[root+'manifest.json',root+'vertex/00000.json']);
 const final=new Map([...changed,...scoped.files]);
 storeFaceIndex(final,changed,analyticBandGrid);
 const check=faceWorkspace(indexedWorkspaceData(prepareTopology(p=>final.get(p),null,analyticBandGrid,null)));
 for(const id of ['A','B']){
  assert.deepEqual(check.segments(date,id).get(4)[1].raw,[1.2,.5]);
  assert.deepEqual(check.segments('1921-01-01',id).get(1).map(p=>p.raw),edit.section);
 }
});

test('source junctions are shared in both directions without rounding a nearby cut',async()=>{
  const {nodeSourceSegments}=await import('../../../tools/data/face-consolidation.mjs');
  const vertices=[[0,0],[1,1],['1/3','1/3'],['1/3','33333333333333333/100000000000000000']];
  const runs=[[0,1],[1,0],[0,3]];
  assert.deepEqual([...nodeSourceSegments(vertices,runs,[[0,1,[2]]])],[1,2]);
  assert.deepEqual(runs,[[0,2,1],[1,2,0],[0,3]]);
  assert.throws(()=>nodeSourceSegments(vertices,[[0,1]],[[0,1,[3]]]),/off-line/);
});

test('a rational ring collapsed in display precision leaves its source and nearby island intact',()=>{
  const a={xy:[1,1],raw:[1,1]},b={xy:[1,1],raw:['100000000000000001/100000000000000000',1]};
  const point=(x,y)=>({xy:[x,y],raw:[x,y]});
  const main=[point(0,0),point(2,0),point(2,2),point(0,2),point(0,0)];
  const tiny=[point(3,0),point(3.000000001,0),point(3,0.000000001),point(3,0)];
  const lines=[main,[a,b,point(1,1.1),a],tiny],before=structuredClone(lines);
  const data={arcs:new Map(lines.map((_,i)=>[i+1,{left:1,right:0}])),sides:new Map([[1,[1,2,3]]]),
    arcBytes:i=>String(i),arcPath:i=>lines[i-1]};
  const out=createFaceOutlines(data,new Map()).outline({faces:[1],day:'1900-01-01'});
  assert.deepEqual(out.geometry.coordinates,[tiny,main].map(path=>[path.map(p=>p.xy)]));
  assert.deepEqual(lines.map(path=>path.map(({raw,xy})=>({raw,xy}))),before);
});

test('reviewed walks replace a dated side without a hole or internal return edge',async()=>{
  const {absorbWalks,planSharedInteriors,applyInteriorJoins,verifyInteriorJoins}=await import('../../../tools/data/face-consolidation.mjs');
  const vertices=[[0,0],[2,0],[2,2],[0,2]],runs=[[0,1,2,3,0]],arcs=[[1,1,0,[1]]];
  const chain=['p','a'],start='1910-01-01',end='1910-12-31';
  const owners=[[1,'1909-01-01','1911-12-31',chain]];
  const review={base:'a',first:4,vertices:[[3,1]],sources:['review'],
    groups:[{start,end,chain,walks:[[2,1],[1,4,2]]}]};
  assert.throws(()=>absorbWalks(review,'b',vertices,runs,arcs,owners),/Stale/);
  const temp=absorbWalks(review,'a',vertices,runs,arcs,owners);
  const plan=planSharedInteriors(vertices,runs,arcs.concat(temp),[],owners);
  const saved=applyInteriorJoins(plan,{face:{start:3},edge:{start:4}},arcs,owners);
  assert.deepEqual(saved.owners,[[1,'1909-01-01','1909-12-31',chain],
    [1,'1911-01-01','1911-12-31',chain],[3,start,end,chain]]);
  const path=arcs.at(-1)[3].flatMap(n=>{
    const p=runs[Math.abs(n)-1];
    return (n<0?p.slice().reverse():p).slice(0,-1);
  });
  const i=path.indexOf(0);
  assert.deepEqual(path.slice(i).concat(path.slice(0,i)),[0,1,4,2,3]);
  verifyInteriorJoins(arcs.concat(temp),[],owners,saved.owners);
});

test('dated joins leave unrelated ownership pages reusable during concurrent saves',async()=>{
  const {applyInteriorJoins}=await import('../../../tools/data/face-consolidation.mjs');
  const start='1900-01-01',end='1900-12-31',chain=['a'];
  const before=Array.from({length:8193},(_,i)=>[i+1,start,end,chain]);
  const plans=[{faces:[1,2],paths:[[1]],start,end,chain}];
  const counts={face:{count:1},edge:{count:1}};
  const {owners}=applyInteriorJoins({plans,counts},{face:{start:9000},edge:{start:9}},[],before);
  assert.deepEqual(owners.slice(4096,8192),before.slice(4096,8192));
  assert.deepEqual(owners.toSorted((a,b)=>a[0]-b[0]),[...before.slice(2),[9000,start,end,chain]]);
});

test('opposite interior runs dissolve only for identical dated owner chains',async()=>{
  const {planInteriorJoins,planSharedInteriors,applyInteriorJoins,verifyInteriorJoins}=await import('../../../tools/data/face-consolidation.mjs');
  const runs=[[0,1],[1,2],[2,0],[1,3],[3,2]];
  const arcs=[[11,1,0,[1,2,3]],[12,2,0,[4,5,-2]]];
  const start='1800-01-01',end='1800-12-31';
  const before=[[1,start,end,['p','a']],[2,start,'1800-06-30',['p','a']],[2,'1800-07-01',end,['p','b']]];
  const plan=planInteriorJoins(arcs,[],before,runs);
  assert.equal(plan.plans.length,1);
  assert.equal(plan.plans[0].end,'1800-06-30');
  const {owners}=applyInteriorJoins(plan,{face:{start:3},edge:{start:13}},arcs,before);
  assert.deepEqual(owners.slice(0,2),[[1,'1800-07-01',end,['p','a']],before[2]]);
  assert.deepEqual(arcs.at(-1)[3],[1,4,5,3]);
  verifyInteriorJoins(arcs,[],before,owners);
  assert.equal(planInteriorJoins(arcs,[],owners,runs).plans.length,0);
  const paths=[[0,1,2],[2,0],[1,3],[3,2,1]];
  const split=planSharedInteriors(Array(4),paths,[[11,1,0,[1,2]],[12,2,0,[3,4]]],[],before);
  assert.equal(split.plans.length,1);
  assert.equal(split.plans[0].end,'1800-06-30');
  const outline=split.plans[0].paths.flat().map(n=>{
    const p=paths[Math.abs(n)-1];
    return n<0?p.slice().reverse():p;
  });
  assert.deepEqual(outline,[[0,1],[1,3],[3,2],[2,0]]);
  arcs.at(-1)[3].pop();
  assert.throws(()=>verifyInteriorJoins(arcs,[],before,owners),/Changed signed boundary/);
});

test('shared boundary consolidation preserves direction, dates and pending partitions',async()=>{
  const {shareBoundaryRuns}=await import('../../../tools/data/face-topology.mjs');
  const v=[[1,1],[1,2],[1,3],[1,4],[2,1]];
  const lines=[[0,1,2,3],[2,1,0],[4,0],[0,1,2,3]];
  const arcs=[[11,1,0,[1]],[12,2,0,[2]],[13,3,0,[4]]];
  const dates=[[12,'1917-01-01','1918-01-01',[2,-3]]];
  const result=shareBoundaryRuns(v,lines,arcs,dates,new Set([13]));
  assert.deepEqual(result.arc,[[11,1,0,[1,2]],[12,2,0,[-1]],[13,3,0,[4]]]);
  assert.deepEqual(result.variants,[[12,'1917-01-01','1918-01-01',[-1,-3]]]);
  assert.deepEqual(result.run[3],lines[3]);
  assert.throws(()=>shareBoundaryRuns(v,lines,arcs,[[12,'a','b',[1,3]]]),/Disconnected/);
});

test('coordinate review compacts aliases without redirecting the moved tail or a dated boundary',()=>{
  const bytes=new Map(),chunks={};
  function page(file,data){
    const b=Buffer.from(JSON.stringify(data));
    bytes.set(worldFaceRoot+file,b);
    return createHash('sha256').update(b).digest('hex');
  }
  function chunk(kind,data){
    const file=kind+'.json';
    chunks[kind]=[{file,count:data.length,sha256:page(file,data)}];
  }
  chunk('vertex',[[.5,0],['2/4',0],[.1,0],['1/10',0],[3,1]]);
  chunk('run',[[0,2],[1,3,4],[4,2]]);
  chunk('arc',[[101,1,0,[1]],[102,2,0,[-3]],[103,3,0,[1]]]);
  chunk('owner',[1,2,3].map(id=>[id,'1900-01-01','2000-01-01',['C'+id]]));
  const variants=page('variants.json',[[101,'1917-01-01','1917-12-31',[-2]]]);
  const read=Object.assign(path=>bytes.get(path),{manifest:{chunks,variants}});
  const {files,review}=planVertexNormalization(read);
  assert.deepEqual([review.duplicates,review.spellings,review.vertices],[1,1,4]);
  assert.deepEqual(review.edges,[101,102]);
  assert.deepEqual(review.owners,['C1','C2']);
  assert.deepEqual(JSON.parse(files.get(worldFaceRoot+'vertex.json')),[[.5,0],[3,1],[.1,0],['1/10',0]]);
  assert.deepEqual(JSON.parse(files.get(worldFaceRoot+'run.json')),[[0,2],[0,3,1],[1,2]]);
  for(const kind of ['vertex','run'])chunk(kind,JSON.parse(files.get(worldFaceRoot+kind+'.json')));
  assert.equal(planVertexNormalization(read).files.size,0);
  bytes.get(worldFaceRoot+'variants.json')[0]=0;
  assert.throws(()=>planVertexNormalization(read),/Unverified dated coordinates/);
});

test('topology interns equal source values without collapsing distinct rational intersections',async()=>{
  const {makePoint,readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const lines=[[['2/4',0],['2/20',0]],[[.1,0],[.5,0]],[[.5,0],['1/10',0]]].map(s=>s.map(makePoint));
  const data={arcs:new Map(lines.map((_,i)=>[i+1,{left:i+1,right:0}])),owners:new Map(),periods:[],
    alternates:new Map(),arcPath:id=>lines[id-1]};
  const {files,stats}=encodeFaceTopology(data,{});
  assert.equal(stats.vertices,3);
  assert.equal(stats.runs,2);
  const read=readGlobeOutlines(p=>files.get(p));
  assert.deepEqual(read.arcPath(1).map(p=>p.raw),[[.5,0],['1/10',0]]);
  assert.strictEqual(read.arcPath(1)[0],read.arcPath(2)[1]);
  assert.notStrictEqual(read.arcPath(1)[1],read.arcPath(2)[0]);
});

test('editing another border preserves the stored rational arc binding',async()=>{
  const {makePoint,readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const original=makePoint(['1/2','1/3']),end=makePoint([1,1]);
  const paths=[[makePoint([.5,'1/3']),makePoint([0,0])],[original,end]];
  const data={arcs:new Map([[1,{left:1,right:0}],[2,{left:2,right:0}]]),owners:new Map(),periods:[],
    topology:{points:[original,end]},alternates:new Map(),arcPath:id=>paths[id-1]};
  const {files}=encodeFaceTopology(data,{});
  const read=readGlobeOutlines(p=>files.get(p));
  assert.deepEqual(read.arcPath(2).map(p=>p.raw),[original.raw,end.raw]);
  assert.strictEqual(read.arcPath(1)[0],read.arcPath(2)[0]);
  data.topology.points.push(paths[0][0]);
  const both=encodeFaceTopology(data,{});
  const stored=readGlobeOutlines(p=>both.files.get(p));
  for(const [i,path] of paths.entries())
    assert.deepEqual(stored.arcPath(i+1).map(p=>p.raw),path.map(p=>p.raw));
});

test('federation membership shares signed faces only during the union',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const start='1959-04-04',end='1960-08-19',after='1960-08-20';
  const polygon=x=>({type:'Polygon',coordinates:[[[x,0],[x+1,0],[x,1],[x,0]]]});
  for(const [id,from,x] of [['a','1958-11-24',0],['b',after,2]])
    w.edit({territories:[{id,start:from,end:'1970-01-01',geometry:polygon(x)}]},true);
  const definitions=[{id:'union',start,end,members:['a','b']}];
  const territories=['a','b'].map(id=>({id,start,end,geometry:w.geometry(after,id),reuseNext:true}));
  assert.throws(()=>w.edit({territories,definitions},true),/Occupied/);
  territories[0].joinExisting=true;
  const proposed=w.edit({territories,definitions});
  assert.equal(w.active(start,'union').size,0);
  assert.deepEqual(w.edit({territories,definitions},true),proposed);
  assert.deepEqual([...w.active(start,'union').values()].sort(),[['union','a'],['union','b']]);
  assert.equal(w.active('1959-04-03','union').size,0);
  assert.equal(w.active(end,'union').size,2);
  assert.equal(w.active(after,'union').size,0);
  for(const {id,geometry} of territories)assert.deepEqual(w.geometry(start,id),geometry);
});

test('federation membership follows each predecessor from accession through withdrawal',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const start='1823-07-01',end='1839-04-16',join='1824-03-04',leave='1838-11-13';
  const members=['a','b'],memberPeriods={a:{start,end},b:{start:join,end:leave}};
  const definitions=[{id:'union',start,end,members,memberPeriods}];
  const territories=members.map((id,x)=>{
    const donor='later-'+id,date='1841-01-01';
    const geometry={type:'Polygon',coordinates:[[[3*x,0],[3*x+1,0],[3*x,1],[3*x,0]]]};
    w.edit({territories:[{id:donor,start:date,end:'1970-01-01',geometry}]},true);
    const g=w.geometry(date,donor);
    return {id,start:'1821-09-15',end:'1840-12-31',geometry:{coordinates:g.coordinates,type:g.type},reuseFrom:{id:donor,date}};
  });
  const request={definitions,territories};
  memberPeriods.b.start='1822-01-01';
  assert.throws(()=>w.edit(request),/Invalid federation member/);
  memberPeriods.b.start=join;
  const preview=w.edit(request);
  assert.equal(w.active(join,'union').size,0);
  assert.deepEqual(w.edit(request,true),preview);
  for(const [date,count] of [['1823-06-30',0],[start,1],['1824-03-03',1],[join,2],[leave,2],['1838-11-14',1],[end,1],['1839-04-17',0]])
    assert.equal(w.active(date,'union').size,count,date);
  for(const [date,ids] of [['1824-03-03',['b']],[join,['union','b']],['1838-11-14',['b']]])
    assert.deepEqual([...w.active(date,'b').values()],[ids]);
  assert.equal(w.active('1841-01-01','b').size,0);
  assert.equal(w.active('1841-01-01','later-b').size,1);
});

test('a dated donor restores earlier control without filling an undocumented gap',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='source',date='1973-09-24',start='1951-06-11',end='1963-01-22';
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]};
  w.edit({territories:[{id,start:date,end:'1980-01-01',geometry}]},true);
  const request={territories:[{id:'prior',start,end,geometry:w.geometry(date,id),reuseFrom:{id,date}}]};
  assert.throws(()=>w.edit({territories:[{...request.territories[0],reuseFrom:{id,date:end}}]},true),/Invalid earlier/);
  w.edit(request,true);
  assert.deepEqual(w.geometry(start,'prior'),w.geometry(date,id));
  assert.equal(w.active('1963-01-23').size,0);
  assert.equal(w.active('1973-09-23').size,0);
  assert.equal(w.active(date,'prior').size,0);
});

test('a bounded gap reuses the preceding outline only through the day before resumption',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='example',date='1935-11-24',start='1935-11-25',end='1945-08-14',resume='1945-08-15';
  const polygon=x=>({type:'Polygon',coordinates:[[[x,0],[x+1,0],[x,1],[x,0]]]});
  w.edit({territories:[{id,start:date,end:date,geometry:polygon(0)}]},true);
  w.edit({territories:[{id,start:resume,end:resume,geometry:polygon(2)}]},true);
  const later=w.geometry(resume,id);
  const territories=[{id,start,end,geometry:w.geometry(date,id),reuseFrom:{id,date}}];
  assert.throws(()=>w.edit({territories}),/Invalid earlier/);
  const request={territories,definitions:[{id,start,end,fillGap:{resume}}]};
  const preview=w.edit(request);
  assert.equal(w.active(start,id).size,0);
  assert.deepEqual(w.edit(request,true),preview);
  for(const d of [start,end])assert.deepEqual(w.geometry(d,id),w.geometry(date,id));
  assert.deepEqual(w.geometry(resume,id),later);
});

test('a bounded administrative partition preserves the claimant on both sides of a map gap',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const start='1976-02-27',end='1981-12-31',ids=['WES','MID','EAS'];
  const definitions=ids.map((id,i)=>({id,start,end,code:['WES','MID','EAS'][i],name:id,color:'#123456',
    geographicRegion:'Africa',notes:'Review',urls:['https://example.org']}));
  const source=unmappedTerritories(()=>JSON.stringify(index),definitions);
  const rect=(a,b)=>({type:'Polygon',coordinates:[[[a,0],[b,0],[b,1],[a,1],[a,0]]]});
  const territories=ids.map((id,i)=>({id,start,end,geometry:rect(i,i+1)}));
  w.edit({territories},true);
  const data=()=>{const files=w.encode({}).files;return readGlobeFaces(p=>files.get(p),worldFaceRoot);};
  const first=topologyCatalog(data(),p=>source.files.get(p),[{territories}]);
  const before=JSON.parse(first.files.get('index.json')).readIndex.records;
  const partition={territories:ids.map((id,i)=>({id,start:'1976-11-10',end:'1979-08-14',
    geometry:[rect(0,1.5),null,rect(1.5,3)][i]}))};
  assert.throws(()=>w.edit({territories:[partition.territories[1]]}),/Invalid bounded/);
  assert.throws(()=>w.edit({territories:partition.territories.map((r,i)=>i? r:{...r,end})}),/Invalid bounded/);
  w.edit(partition,true);
  for(const d of ['1976-11-09','1979-08-15'])assert.equal(w.active(d,ids[1]).size,1);
  for(const d of ['1976-11-10','1979-08-14'])assert.equal(w.active(d,ids[1]).size,0);
  const result=topologyCatalog(data(),p=>first.files.get(p),[partition]);
  const after=JSON.parse(result.files.get('index.json')).readIndex.records;
  for(const key of ['lifetimes','propertyBindings','parentRelations'])assert.deepEqual(after[key],before[key]);
  assert.deepEqual(after.geometryBindings.filter(r=>r.objectRef.id===ids[1]).map(r=>[r.validFrom,r.validTo]),
    [[start,'1976-11-09'],['1979-08-15',end]]);
  // Reassign the entire former aggregate, keeping its identity and chronology.
  const replacements={territories:[{id:ids[0],start,end,geometry:rect(0,1.5)},
    {id:ids[2],start,end,geometry:rect(1.5,3)}]};
  w.edit({territories},true);
  w.edit(replacements,true);
  const retired={territories:[{id:ids[1],start,end,geometry:null,retireAggregate:[ids[0],ids[2]]}]};
  w.edit(retired,true);
  const read=p=>first.files.get(p);
  assert.throws(()=>topologyCatalog(data(),read,[replacements]),/Missing face owner/);
  const catalog=topologyCatalog(data(),read,[replacements,retired]);
  const records=JSON.parse(catalog.files.get('index.json')).readIndex.records;
  for(const key of ['lifetimes','propertyBindings','parentRelations'])assert.deepEqual(records[key],before[key]);
  assert(!records.geometryBindings.some(r=>r.objectRef.id===ids[1]));
});

test('an earlier administration reuses the next verified face without displacing another owner',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const id='example',start='1958-12-18',end='1960-08-02',reference='1960-08-03';
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]};
  w.edit({territories:[{id,start:reference,end:'1970-01-01',geometry}]},true);
  const [face]=w.active(reference,id).keys();
  const request={territories:[{id,start,end,geometry:w.geometry(reference,id),reuseNext:true}]};
  const mismatch={type:'Polygon',coordinates:[[[0,0],[2,0],[0,1],[0,0]]]};
  assert.throws(()=>w.edit({territories:[{id,start,end,geometry:mismatch,reuseNext:true}]}),/outline/);
  const rows=w.owners.get(face);
  rows.unshift({from:start,to:start,ids:['neighbour']});
  assert.throws(()=>w.edit(request,true),/Occupied/);
  assert.equal(w.active(start,id).size,0);
  rows.shift();
  const result=w.edit(request);
  assert.equal(w.active(start,id).size,0);
  assert.deepEqual(w.edit(request,true),result);
  assert.deepEqual([...w.active(end,id).keys()],[face]);
  assert.equal(w.active('1958-12-17',id).size,0);
  assert.deepEqual(w.geometry(start,id),w.geometry(reference,id));
  assert.throws(()=>w.edit(request,true),/Occupied/);
});

test('detached additions preserve existing faces and expire with their own interval',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='TST',start='1804-08-11',end='1805-12-25';
  const triangle=x=>[[[x,0],[x+1,0],[x,1],[x,0]]];
  w.edit({territories:[{id,start,end:'1806-01-01',geometry:{type:'Polygon',coordinates:triangle(0)}}]},true);
  const [face]=w.owners.keys(),before=w.geometry(start,id);
  const original=before.type==='Polygon'?before.coordinates:before.coordinates[0];
  const add=old=>({territories:[{id,start,end,retainComponents:1,
    geometry:{type:'MultiPolygon',coordinates:[old,triangle(3)]}}]});
  assert.throws(()=>w.edit(add(triangle(2))),/Changed retained/);
  w.edit(add(original),true);
  assert.equal(w.active(start).size,2);
  assert.deepEqual(w.active(end).get(face),[id]);
  assert.deepEqual(w.geometry('1805-12-26',id),before);
});

test('nested reviewed joins retain the selected face for the combined dates',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),
    periods:[],topology:{runs:[],references:new Map()}});
  const id='TST',start='1944-11-24',middle='1944-11-25',end='1944-11-26';
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,0]]]};
  const territories=[start,middle,end].map(d=>({id,start:d,end:d,geometry}));
  w.edit({territories},true);
  const {files}=w.encode({}),data=readGlobeOutlines(p=>files.get(p));
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const [a,b,c]=facePeriods(data).get(id);
  const side=({from,to,ref})=>({from,to,ref,contentSha256:createHash('sha256').update(JSON.stringify(w.geometry(from,id))).digest('hex')});
  data.displayCoalescences=[
    {owner:id,left:side(a),right:side(b),preferred:'right',reason:'same outline'},
    {owner:id,left:{...side(b),from:start},right:side(c),preferred:'left',reason:'same outline'}];
  const joined=topologyCatalog(data,()=>JSON.stringify(index),[{territories,definitions:[{
    id,start,end,name:'Test',color:'#654321',notes:'Review',urls:['https://example.org']}]}]);
  const records=JSON.parse(joined.files.get('index.json')).readIndex.records;
  assert.deepEqual(records.geometryBindings.map(r=>[r.validFrom,r.validTo,r.geometryRef]),[[start,end,b.ref]]);
});

test('a reviewed join survives a uniform shared edit but rejects a one-sided change',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const id='TST',a='1918-10-30',b='1918-10-31';
  const seed=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),
    periods:[],topology:{runs:[],references:new Map()}});
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,0]]]};
  seed.edit({territories:[a,b].map(start=>({id,start,end:start,geometry}))},true);
  const {files}=seed.encode({});
  const sha=g=>createHash('sha256').update(JSON.stringify(g)).digest('hex');
  function reviewedData(){
    const data=readGlobeOutlines(p=>files.get(p)),periods=facePeriods(data).get(id);
    const side=({from,to,ref})=>({from,to,ref,contentSha256:sha(seed.geometry(from,id))});
    data.displayCoalescences=[{owner:id,left:side(periods[0]),right:side(periods[1]),preferred:'left',reason:'same outline'}];
    return data;
  }
  function change(end){
    const w=faceWorkspace(reviewedData());
    const [{boundary,points}]=w.boundaries(a,id);
    const edit=w.edit({id,date:a,boundary,section:points.slice(0,2).map(p=>p.xy),inside:[[.5,-.1]],periodRange:[a,end]},true);
    return w.encode({edits:[edit]}).files;
  }
  assert.throws(()=>change(a),/Nonuniform reviewed boundary/);
  function datedReplacement(approve,subdivide=false,uniform=false){
    const data=reviewedData(),earlier='1918-10-29';
    if(subdivide){
      data.owners.values().next().value[0].from=earlier;
      data.displayCoalescences[0].left.from=earlier;
    }
    const w=faceWorkspace(data),replacement=uniform?geometry:{type:'Polygon',coordinates:[[[0,0],[2,0],[1,1],[0,0]]]};
    const selection={faces:[...w.active(a).keys()],replacement};
    const request={territories:[{id,start:a,end:a,geometry:replacement,selection}]};
    if(subdivide)request.territories.unshift({id,start:earlier,end:earlier,geometry:seed.geometry(a,id),
      selection:{faces:selection.faces,replacement:geometry}});
    const {ranges}=w.edit(request,true);
    request.territories.at(-1).geometry=approve?w.geometry(a,id):geometry;
    const stamp=sha(request),approval={stamp,confirmed:true,sources:[{sha256:sha(geometry)}]};
    const encoded=w.encode({edits:[{request,ranges,stamp,approval}]}).files;
    return readGlobeOutlines(p=>encoded.get(p));
  }
  assert.throws(()=>datedReplacement(false),/Nonuniform reviewed boundary/);
  assert.throws(()=>datedReplacement(false,true),/Nonuniform reviewed boundary/);
  function completeReplacement(approved){
    const data=reviewedData(),earlier='1918-10-29';
    data.owners.values().next().value[0].from=earlier;
    data.displayCoalescences[0].left.from=earlier;
    const w=faceWorkspace(data);
    const request={territories:[{id,start:a,end:a,geometry:{
      type:'Polygon',coordinates:[[[2,0],[1,1],[0,0],[2,0]]]
    }}]};
    const {ranges}=w.edit(request,true);
    if(!approved)request.territories[0].geometry=geometry;
    const stamp=sha(request),approval={stamp,confirmed:true,sources:[{sha256:sha(geometry)}]};
    const encoded=w.encode({edits:[{request,ranges,stamp,approval}]}).files;
    return readGlobeOutlines(p=>encoded.get(p));
  }
  assert.throws(()=>completeReplacement(false),/Nonuniform reviewed boundary/);
  assert.deepEqual(completeReplacement(true).displayCoalescences,[]);
  function datedAddition(approve){
    const data=reviewedData();
    const workspace=faceWorkspace(data),later='1918-11-01';
    workspace.edit({territories:[{id,start:later,end:later,geometry:{
      type:'Polygon',coordinates:[[[2,0],[3,0],[3,1],[2,0]]]
    }}]},true);
    const anchor=[...workspace.active(a,id).keys()][0],add=[...workspace.active(later,id).keys()];
    const territory={id,start:a,end:a,faceChanges:{anchor,add},geometry:seed.geometry(a,id)};
    const request={territories:[territory]}, {ranges}=workspace.edit(request,true);
    if(approve)territory.geometry=workspace.geometry(a,id);
    const stamp=sha(request),approval={stamp,confirmed:true,sources:[{sha256:sha(geometry)}]};
    const encoded=workspace.encode({edits:[{request,ranges,stamp,approval}]}).files;
    return readGlobeOutlines(p=>encoded.get(p));
  }
  assert.throws(()=>datedAddition(false),/Nonuniform reviewed boundary/);
  const restored=datedAddition(true);
  assert.deepEqual(restored.displayCoalescences,[]);
  assert.equal(faceWorkspace(restored).geometry(a,id).coordinates.length,2);
  assert.deepEqual(faceWorkspace(restored).geometry(b,id),seed.geometry(b,id));
  assert.equal(facePeriods(datedReplacement(true,true)).get(id).length,3);
  const uniform=datedReplacement(true,true,true);
  assert.deepEqual(uniform.displayCoalescences,[]);
  for(const from of ['1918-10-29',a,b])
    assert.deepEqual(faceWorkspace(uniform).geometry(from,id),seed.geometry(a,id));
  const separated=datedReplacement(true);
  assert.deepEqual(separated.displayCoalescences,[]);
  assert.deepEqual(faceWorkspace(separated).geometry(b,id),seed.geometry(b,id));
  const result=change(b),out=readGlobeOutlines(p=>result.get(p));
  const [join]=out.displayCoalescences;
  for(const side of [join.left,join.right]){
    assert.equal(side.contentSha256,sha(faceWorkspace(out).geometry(side.from,id)));
    assert.deepEqual(side.ref,facePeriods(out).get(id).find(p=>p.from===side.from).ref);
  }
});

test('dated coastal corrections reuse missing faces and preserve the parent and other claims',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const id='province',start='1918-10-29',end='1918-10-30';
  const row={from:'1918-01-01',to:'1918-10-31',ids:['empire',id]};
  const paths=[0,2,4,6].map(x=>[[x,0],[x+1,0],[x,1],[x,0]]);
  const w=faceWorkspace({
    arcs:new Map(paths.map((_,i)=>[i+1,{left:i+1,right:0,data:i+1}])),
    sides:new Map(paths.map((_,i)=>[i+1,[i+1]])),alternates:new Map(),periods:[],
    owners:new Map([[1,[row]],[2,[{...row,ids:[id]}]],[3,[{...row,ids:['empire']}]],
      [4,[{...row,from:'1918-10-31',ids:['other']}]]]),
    topology:{runs:paths.map(line=>line.map(xy=>({xy,raw:xy}))),references:new Map(paths.map((_,i)=>[i+1,[i+1]]))}
  });
  const request=faceChanges=>({territories:[{id,start,end,faceChanges:{anchor:1,...faceChanges}}]});
  assert.throws(()=>w.edit(request({add:[2]}),true),/existing face ownership/);
  assert.throws(()=>w.edit(request({remove:[3]}),true),/existing face ownership/);
  w.edit(request({remove:[2],add:[3,4]}),true);
  assert.deepEqual([...w.active(start)],[[1,row.ids],[3,row.ids],[4,row.ids]]);
  assert.deepEqual(w.active('1918-10-28').get(2),[id]);
  assert.deepEqual(w.active('1918-10-31').get(4),['other']);
  assert.deepEqual(w.active('1918-10-31').get(3),['empire']);
});

test('new dated territories keep a distinct source key and regime identity',()=>{
  const bytes=Buffer.from('{"countryObjects":[],"notes":"keep"}');
  const hash=b=>createHash('sha256').update(b).digest('hex');
  const id='TST',code=id;
  const index={entities:[{entityId:id}],sourceIdentities:[],countryObjects:{schemaVersion:1,objects:[],
    sourcePath:identityRegistryPath,sourceSha256:hash(bytes)}};
  const next=registerTerritories(index,[{id,code}],()=>bytes);
  assert.equal(index.countryObjects.sourceSha256,hash(next));
  assert.equal(index.sourceIdentities[0].projectEntityId,id);
  assert.match(index.sourceIdentities[0].sourceEntityIds[0],/^source:[a-f0-9]{24}$/);
  assert.equal(JSON.parse(next).notes,'keep');
  assert.deepEqual(JSON.parse(next).countryObjects,index.countryObjects.objects);
  assert.equal(builtinIdentityRegistry(index).resolveObject(code).regimeId,id);
  assert.throws(()=>registerTerritories(index,[{id,code}],()=>bytes),/Changed identity/);
  const earlier={id:'EAR',code:'EAR',countryId:code};
  index.entities.push({entityId:earlier.id});
  assert.throws(()=>registerTerritories(index,[{...earlier,countryId:'BAD'}],()=>next),/Unknown country/);
  const linked=registerTerritories(index,[earlier],()=>next);
  assert.equal(JSON.parse(linked).countryObjects.length,1);
  assert.equal(builtinIdentityRegistry(index).resolveObject('EAR').countryId,code);
  assert.equal(builtinIdentityRegistry(index).resolveObject(code).regimeId,id);
});

test('unmapped historical polities have names and lifetimes without invented ownership',async()=>{
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const id='TST',start='1958-12-19',end='1961-06-30';
  const d={id,start,end,code:'TST',geographicRegion:'Africa',name:'Test',notes:'Example',urls:['https://example.org'],color:'#123456'};
  const build=unmapped=>unmappedTerritories(file=>{
    assert.equal(file,'index.json');
    return JSON.stringify(index);
  },unmapped);
  const catalog=JSON.parse(build([d]).files.get('index.json'));
  const {records}=catalog.readIndex;
  const {selectBuiltinCountryObjects}=await import('../../../src/data/builtin-world-catalog.js');
  assert.deepEqual(selectBuiltinCountryObjects(catalog,'1961-06').map(row=>row.countryId),[id]);
  assert.deepEqual(selectBuiltinCountryObjects(catalog,'1961-07'),[]);
  assert.equal(records.lifetimes[0].validFrom,start);
  assert.equal(records.propertyBindings[0].value.name,d.name);
  assert.equal(records.propertyBindings[0].validTo,end);
  assert.deepEqual(records.geometryBindings,[]);
  assert.deepEqual(records.parentRelations,[]);
  assert.throws(()=>build([d,d]),/Expected new unmapped/);
  assert.throws(()=>build([{...d,parents:[]}]),/Expected new unmapped/);
  const parent={...d,id:'PRT',code:'PRT',end:null};
  const child={...d,end:null,parents:[{validFrom:start,validTo:null,parentId:parent.id,type:'보호령'}]};
  const dated=JSON.parse(build([parent,child]).files.get('index.json')).readIndex;
  assert.equal(dated.records.parentRelations[0].parentId,parent.id);
  assert.equal(dated.records.parentRelations[0].validTo,null);
  assert.equal(dated.identities.find(row=>row.id===id).properties.metadata.affiliationTypeHistory[0].type,'보호령');
  assert.deepEqual(dated.records.geometryBindings,[]);
  const limited={...child,parents:[{...child.parents[0],validFrom:'1960-01-01',validTo:end}]};
  const partial=JSON.parse(build([parent,limited]).files.get('index.json')).readIndex.records;
  assert.deepEqual(partial.parentRelations.map(r=>[r.validFrom,r.validTo]),[['1960-01-01',end]]);
  assert.throws(()=>build([parent,{...child,parents:[...limited.parents,
    {...child.parents[0],validFrom:end}]}]),/Invalid historical parents/);
  assert.throws(()=>build([{...parent,end},child]),{code:'TIMELINE_PARENT_INACTIVE'});
  assert.throws(()=>build([{...parent,parents:[{...child.parents[0],parentId:id}]},child]),{code:'TIMELINE_CYCLE'});
});

test('a detached child rejoins its parent without losing directly administered territory',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const start='1908-10-05',end='1918-10-28';
  const box=(a,b)=>({type:'Polygon',coordinates:[[[a,0],[b,0],[b,1],[a,1],[a,0]]]});
  const rows=['p','a','b'].map((id,i)=>({id,start,end,geometry:box(i,i+1)}));
  w.edit({territories:rows},true);
  const territories=[{...rows[0],geometry:box(0,3),partitionParent:'restore',remainder:box(0,1)},...rows.slice(1)];
  assert.throws(()=>w.edit({territories:territories.slice(0,2)}),/partition change/);
  w.edit({territories},true);
  assert.deepEqual([...w.active(end,'p').values()],[['p'],['p','a'],['p','b']]);
  assert.equal(w.geometry(start,'p').coordinates.length,1);
  assert.equal(w.active('1918-10-29','p').size,0);
});

test('an administrative partition preserves the parent and cancels its internal edge',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const start='1961-10-01',end='1972-06-01';
  const box=(a,b)=>({type:'Polygon',coordinates:[[[a,0],[b,0],[b,1],[a,1],[a,0]]]});
  w.edit({territories:[{id:'p',start:'1960-01-01',end:'9999-12-31',geometry:box(0,2)}]},true);
  const children=['a','b'];
  const parent={partitionParent:true,id:'p',start,end,geometry:w.geometry(start,'p')};
  const territories=[parent,...children.map((id,i)=>({id,start,end,geometry:box(i,i+1)}))];
  const definitions=children.map(id=>({id,start,end,code:id.toUpperCase().repeat(3),parents:[{parentId:'p'}]}));
  w.edit({territories,definitions},true);
  const existing=[parent,...children.map(id=>({id,start,end,geometry:w.geometry(start,id)}))];
  assert.throws(()=>w.edit({territories:[parent,existing[1],{...existing[2],geometry:box(1,3)}]}),/Changed partition children/);
  w.edit({territories:existing},true);
  for(const d of [start,end]){
    const g=w.geometry(d,'p');
    assert.equal(g.coordinates.length,1);
    assert.equal(g.coordinates[0].length,1);
    assert.deepEqual([...w.active(d,'p').values()],[['p','a'],['p','b']]);
  }
  assert.equal(w.active('1972-06-02','a').size,0);
  assert.deepEqual(w.geometry('1972-06-02','p'),parent.geometry);
});

test('first coverage preserves earlier names and assigns only the reviewed period',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const id='SUB',start='1958-04-10',end='1976-02-25';
  const evidence={notes:'Review',urls:['https://example.org']};
  const original=unmappedTerritories(()=>JSON.stringify(index),[{id,start:'1958-01-10',end,
    code:'SUB',geographicRegion:'Africa',name:'Subject',color:'#123456',...evidence}]);
  const territories=[{id,start,end,geometry:{type:'Polygon',coordinates:[[[0,0],[1,0],[0,1],[0,0]]]}}];
  w.edit({territories},true);
  const {files}=w.encode({}),data=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const build=from=>topologyCatalog(data,p=>original.files.get(p),[{territories,definitions:[{
    ...evidence,id,start:from,end,firstCoverage:true,parents:[{validFrom:from,validTo:end,parentId:''}]}]}]);
  const records=JSON.parse(build(start).files.get('index.json')).readIndex.records;
  const before=JSON.parse(original.files.get('index.json')).readIndex.records;
  for(const field of ['lifetimes','propertyBindings'])assert.deepEqual(records[field],before[field]);
  for(const field of ['geometryBindings','parentRelations'])
    assert.deepEqual(records[field].map(r=>[r.validFrom,r.validTo]),[[start,end]]);
  assert.throws(()=>build('1958-01-10'),/Invalid first coverage/);
  const lifetimeStart='1958-01-10';
  const fresh=topologyCatalog(data,()=>JSON.stringify(index),[{territories,definitions:[{
    ...evidence,id,start,end,lifetimeStart,code:'SUB',name:'Subject',color:'#123456',
    parents:[{validFrom:lifetimeStart,validTo:end,parentId:''}]}]}]);
  const dated=JSON.parse(fresh.files.get('index.json')).readIndex.records;
  for(const field of ['lifetimes','propertyBindings','parentRelations'])
    assert.equal(dated[field][0].validFrom,lifetimeStart);
  assert.equal(dated.geometryBindings[0].validFrom,start);
  const review={territories:[{...territories[0],end:start,historyOnly:true}],
    definitions:[{id,...evidence,history:{flags:[{validFrom:start,validTo:end,
      value:{policy:'none',embeddedDataUrl:'',defaultCountryId:'',defaultFlagDataUrl:null}}]}}]};
  const changed=topologyCatalog(data,p=>fresh.files.get(p),[review]);
  const after=JSON.parse(changed.files.get('index.json')).readIndex.records;
  assert.deepEqual(after.geometryBindings,dated.geometryBindings);
  assert.deepEqual(after.parentRelations,dated.parentRelations);
  assert.equal(after.propertyBindings.find(r=>r.property==='flag').value.policy,'none');
  assert.throws(()=>topologyCatalog(data,p=>changed.files.get(p),[review]),/already occupied/);
  const periods=[{validFrom:lifetimeStart,validTo:'1960-04-30'},{validFrom:'1960-05-01',validTo:end}];
  const split={...review,definitions:[{id,...evidence,history:{splits:[{property:'name',from:lifetimeStart,to:end,periods}]},
    names:[{start:'1960-05-01',end,previous:'Subject',name:'Subject',formal:'State of Subject'}]}]};
  const revised=topologyCatalog(data,p=>changed.files.get(p),[split]);
  const names=JSON.parse(revised.files.get('index.json')).readIndex.records.propertyBindings.filter(t=>t.property==='name');
  assert.deepEqual(names.map(t=>t.value.names.ko.formal),[undefined,'State of Subject']);
  periods[0].validTo='1960-04-29';
  assert.throws(()=>topologyCatalog(data,p=>changed.files.get(p),[split]),/Invalid reviewed property split/);
  const dependencyUntil=validTo=>unmappedTerritories(()=>JSON.stringify(index),[
    {id:'PAR',code:'PAR',start:'1958-01-10',end:null,geographicRegion:'Africa',name:'Parent',color:'#345678',...evidence},
    {id,code:'SUB',start:'1958-01-10',end,geographicRegion:'Africa',name:'Subject',color:'#123456',...evidence,
      flags:review.definitions[0].history.flags,
      parents:[{validFrom:'1958-01-10',validTo,parentId:'PAR',type:'보호령'}]}]);
  const withParent=dependencyUntil(end);
  // A recorded dependency may end before its first mapped outline ends.
  // The remaining period needs its own explicit affiliation or root.
  const partial=dependencyUntil('1976-02-24');
  assert.throws(()=>topologyCatalog(data,p=>partial.files.get(p),[{territories}]),{code:'TIMELINE_GAP'});
  assert.equal(JSON.parse(withParent.files.get('index.json')).readIndex.records.propertyBindings.find(t=>t.property==='flag').value.policy,'none');
  const cover=parentId=>topologyCatalog(data,p=>withParent.files.get(p),[{territories,definitions:[{
    ...evidence,id,start,end,firstCoverage:true,parents:[{validFrom:start,validTo:end,parentId}]}]}]);
  assert.deepEqual(JSON.parse(cover('PAR').files.get('index.json')).readIndex.records.parentRelations,
    JSON.parse(withParent.files.get('index.json')).readIndex.records.parentRelations);
  assert.throws(()=>cover(''),/conflicts with dated parents/);
  const later=build(start).files;
  const early=[{...territories[0],start:'1958-01-20',end:'1958-03-10'}];
  w.edit({territories:early},true);
  const snapshot=w.encode({}).files;
  const updated=readGlobeFaces(p=>snapshot.get(p),worldFaceRoot);
  const prepend=(resume,parentId,base=later)=>topologyCatalog(updated,p=>base.get(p),[{territories:early,
    definitions:[{...evidence,id,start:early[0].start,end:early[0].end,prepend:{resume,flags:[],
      parents:[{validFrom:early[0].start,validTo:early[0].end,parentId}]}}]}]);
  assert.throws(()=>prepend('1958-04-11',''),/Invalid earlier ownership/);
  assert.throws(()=>prepend(start,undefined),/Invalid earlier ownership/);
  const dependency=cover('PAR').files;
  assert.throws(()=>prepend(start,'',dependency),/Invalid earlier ownership/);
  const mapped=JSON.parse(prepend(start,'PAR',dependency).files.get('index.json')).readIndex.records;
  assert.deepEqual(mapped.parentRelations,JSON.parse(dependency.get('index.json')).readIndex.records.parentRelations);
  assert.deepEqual(mapped.geometryBindings.map(r=>[r.validFrom,r.validTo]),[[early[0].start,early[0].end],[start,end]]);
  const restored=JSON.parse(prepend(start,'').files.get('index.json')).readIndex.records;
  for(const field of ['geometryBindings','parentRelations'])
    assert.deepEqual(restored[field].map(r=>[r.validFrom,r.validTo]),[[early[0].start,early[0].end],[start,end]]);
  const from='1957-12-15',to='1958-01-19';
  const prior=[{...early[0],start:from,end:to}];
  w.edit({territories:prior},true);
  const expanded=w.encode({}).files;
  const extend=extendLifetimeFrom=>topologyCatalog(readGlobeFaces(p=>expanded.get(p),worldFaceRoot),
    p=>later.get(p),[{territories:prior,definitions:[{...evidence,id,start:from,end:to,
      prepend:{resume:start,extendLifetimeFrom,flags:[],parents:[{validFrom:from,validTo:to,parentId:''}]}}]}]);
  assert.throws(()=>extend(start),/Changed lifetime/);
  const extended=JSON.parse(extend('1958-01-10').files.get('index.json')).readIndex.records;
  for(const field of ['lifetimes','propertyBindings'])
    assert.deepEqual(extended[field],before[field].map(r=>({...r,validFrom:from})));
  assert.deepEqual(extended.parentRelations.at(-1),records.parentRelations.at(-1));
});

test('territorial renaming keeps one geometry and requires continuous names',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='TST',start='1967-11-30',end='1990-05-21';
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

test('unrelated face allocation does not invalidate a later whole-territory review',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const replay=(offset,x)=>{
    const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],
      topology:{runs:[],references:new Map()}});
    const replace=(id,left)=>{
      const t={id,start:'1803-10-21',end:'1819-01-29',geometry:{
        type:'Polygon',coordinates:[[[left,0],[left+1,0],[left,1],[left,0]]]}};
      w.edit({territories:[t]},true);
      return t;
    };
    if(offset)replace('other',10);
    const t=replace('owner',x);
    const [sourceFace]=w.active(t.start,t.id).keys();
    return [w.dependencyHash(t),w.dependencyHash({...t,sourceFace})];
  };
  const [all,selected]=replay(false,0),[moved,other]=replay(true,0);
  assert.equal(all,moved);
  assert.notEqual(selected,other);
  assert.notEqual(all,replay(true,0.01)[0]);
});

test('a reviewed parent period preserves the existing name history and independence date',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {compileBuiltinReadIndex}=await import('../../../src/data/builtin-country-files.js');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const start='1935-11-15',end='1950-12-31',id='ISL',parentId='UNI';
  const territories=[id,parentId].map((key,i)=>({id:key,start,end,geometry:{
    type:'Polygon',coordinates:[[[i*2,0],[i*2+1,0],[i*2,1],[i*2,0]]]}}));
  w.edit({territories},true);
  const {files}=w.encode({}),data=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const index={schema:'pandolab-builtin-world',schemaVersion:2,entities:[],geometryAssets:[],storageLayout:'descriptor-geometries-v1'};
  index.readIndex=compileBuiltinReadIndex(index,[]);
  const evidence={notes:'Reviewed transfer',urls:['https://example.org']};
  const definitions=territories.map(t=>({id:t.id,start,end,name:t.id,color:'#123456',...evidence}));
  definitions[0].nameHistory=[{validFrom:start,validTo:'1946-07-03',name:'Commonwealth'},
    {validFrom:'1946-07-04',validTo:end,name:'Republic'}];
  const prior=topologyCatalog(data,()=>JSON.stringify(index),[{territories,definitions}]).files;
  const edit=previousParent=>({territories:[{id,start,end:'1946-07-03',geometry:w.geometry(start,id)}],
    definitions:[{id,start,end:'1946-07-03',...evidence,parentPeriod:{parentId,previousParent}}]});
  const stale=edit('');
  stale.territories[0].geometry=territories[1].geometry;
  assert.throws(()=>w.edit(stale,true),/Changed parent period outline/);
  const reviewed=edit('');
  const {coordinates,type}=reviewed.territories[0].geometry;
  reviewed.territories[0].geometry={coordinates,type};
  w.edit(reviewed,true);
  assert.deepEqual(w.encode({}).files,files);
  const review=previousParent=>topologyCatalog(data,p=>prior.get(p),[edit(previousParent)]).files;
  const read=set=>JSON.parse(set.get('index.json')).readIndex.records;
  const records=read(review(''));
  assert.deepEqual(records.parentRelations.filter(r=>r.objectRef.id===id).map(r=>[r.validFrom,r.validTo,r.parentId]),
    [[start,'1946-07-03',parentId],['1946-07-04',end,'']]);
  for(const table of ['lifetimes','propertyBindings','geometryBindings'])assert.deepEqual(records[table],read(prior)[table]);
  assert.throws(()=>review('OTH'),/Changed territorial parent/);
});

test('a scoped island replacement preserves other faces and rejects stale selections',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const span={id:'TST',start:'1912-01-01',end:'1912-12-31'};
  const island=x=>[[[x,0],[x+1,0],[x,1],[x,0]]];
  const area=(...xs)=>({type:'MultiPolygon',coordinates:xs.map(island)});
  w.edit({territories:[{...span,geometry:area(0,4)}]},true);
  const [keep,change]=w.owners.keys();
  const request=faces=>({territories:[{...span,geometry:area(0,6),selection:{faces,replacement:area(6)}}]});
  assert.throws(()=>w.edit(request([change,change])),/Invalid face selection/);
  w.edit(request([change]),true);
  assert.deepEqual(w.active(span.start).get(keep),[span.id]);
  assert.deepEqual(w.geometry(span.start,span.id),area(0,6));
  const {files}=w.encode({});
  const stored=faceWorkspace(readGlobeFaces(p=>files.get(p),worldFaceRoot));
  assert.deepEqual(stored.geometry(span.start,span.id),area(0,6));
  assert.deepEqual(stored.active(span.end).get(keep),[span.id]);
  assert.throws(()=>w.edit(request([change])),/Inactive selected face/);
});

test('a selected frontier preserves the reviewed parent chain only for the matching interval',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const id='province',ownerChain=['union',id],start='1925-01-01',end='1925-12-31';
  const ring=x=>[[0,0],[x,0],[0,1],[0,0]];
  const w=faceWorkspace({arcs:new Map([[1,{left:1,right:0,data:1}]]),sides:new Map([[1,[1]]]),
    alternates:new Map(),periods:[],owners:new Map([[1,[
      {from:'1924-01-01',to:end,ids:ownerChain},{from:'1926-01-01',to:'1926-12-31',ids:[id]}]]]),
    topology:{runs:[ring(1).map(xy=>({xy,raw:xy}))],references:new Map([[1,[1]]])}});
  const replacement={type:'Polygon',coordinates:[ring(2)]};
  const request=(chain,until=end)=>({territories:[{id,start,end:until,geometry:replacement,
    selection:{faces:[1],replacement,ownerChain:chain}}]});
  for(const stale of [request(),request(['other',id]),request(ownerChain,'1926-01-01')])
    assert.throws(()=>w.edit(stale,true),/Resolve shared ownership/);
  assert.deepEqual(w.edit(request(ownerChain),true).ranges,[{start,end,owners:ownerChain}]);
  assert.deepEqual(w.geometry(start,'union'),w.geometry(start,id));
  assert.equal(w.geometry(end,id).coordinates.flat(Infinity).includes(2),true);
  assert.deepEqual(w.active('1924-12-31').get(1),ownerChain);
  assert.deepEqual(w.active('1926-01-01').get(1),[id]);
});

test('a dated seam repair reuses the preceding sliver and preserves a gap',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const w=faceWorkspace({arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}});
  const id='TST',reference='1917-12-05',start='1917-12-06',end='1918-11-12';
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
  const id='TST',reference='1918-01-21',start='1918-01-22',end='1918-02-28';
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
  occupied.owners.get(2).push({from:start,to:end,ids:['OTH']});
  assert.throws(()=>occupied.edit(q,true),/seam incidence/);
});

test('a first territorial assignment survives storage and shares its dated frontier',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const data={arcs:new Map(),sides:new Map(),owners:new Map(),alternates:new Map(),periods:[],topology:{runs:[],references:new Map()}};
  const w=faceWorkspace(data),start='1920-03-08',end='1920-07-24',id='TST';
  const geometry={type:'Polygon',coordinates:[[[0,0],[1,0],[1,1],[0,1],[0,0]]]};
  const q={territories:[{id,start,end,geometry}]};
  const peer={type:'Polygon',coordinates:[[[1,0],[2,0],[2,1],[1,1],[1,0]]]};
  q.territories.push({id:'NEI',start,end,geometry:peer});
  w.edit(q);assert.equal(w.active(start).size,0);
  assert.throws(()=>w.edit({territories:[q.territories[0],q.territories[0]]}),/overlapping/);
  w.edit(q,true);
  const {files}=w.encode({});const read=readGlobeFaces(p=>files.get(p),worldFaceRoot);
  const restored=faceWorkspace(read);
  assert.equal(restored.active('1920-07-25').size,0);
  assert.equal(restored.active('1920-03-07').size,0);
  assert.deepEqual(restored.geometry(end,id).coordinates,[geometry.coordinates]);
  assert.deepEqual(restored.geometry(start,'NEI').coordinates,[peer.coordinates]);
  const a=restored.segments(start,id),b=restored.segments(start,'NEI');
  assert.equal([...a.keys()].filter(k=>b.has(k)).length,1);
  const {readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const analytic=faceWorkspace(readGlobeOutlines(p=>files.get(p)));
  assert.deepEqual(analytic.geometry(start,id),restored.geometry(start,id));
});

test('one vertex pool serves signed borders and dated rational variants',()=>{
  const date='1970-01-01';
  const data={
    periods:[],owners:new Map([1,2].map(id=>[id,[{from:date,to:'9999-12-31',ids:['entity'+id]}]])),
    arcs:new Map([[1,{left:1,right:0}],[2,{left:2,right:0}]]),
    alternates:new Map([[2,[{from:date,to:date}]]]),
    arcPath(id,day){
      const points=id===1?[[0,0],[1,0],[2,0],[3,0]]:day===date?[[2,0],['3/2','1/3'],[1,0]]:[[2,0],[1,0]];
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
  assert.deepEqual(restored.arcPath(2,date)[1],{raw:[1.5,'1/3'],xy:[1.5,1/3]});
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

test('retained source walk keeps a rational junction even when both points project together',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {makePoint}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const before=[[0,0],[1,0],['9007199254740993/9007199254740992',0],[1,1],[0,0]];
  const hash=createHash('sha256').update(JSON.stringify(before)).digest('hex');
  const make=()=>faceWorkspace({
    arcs:new Map([[1,{left:11,right:0,data:hash}]]),sides:new Map([[11,[1]]]),
    topology:{references:new Map([[hash,[1]]]),runs:[before.map(makePoint)]},
    owners:new Map([[11,[{from:'1919-01-01',to:'1921-12-31',ids:['a']}]]]),
    alternates:new Map(),periods:[]
  });
  const start='1920-01-01',w=make();
  const edit=(workspace,y)=>workspace.edit({territories:[{
    id:'a',start,end:'1920-12-31',retainSourceWalk:true,
    geometry:{type:'Polygon',coordinates:[[[0,0],[1,0],[1,y],[0,0]]]}
  }]},true);
  assert.throws(()=>edit(make(),2),/Missing or ambiguous retained side/);
  edit(w,1);
  const [face]=w.active(start,'a').keys();
  assert.deepEqual(w.arcPath(w.sides.get(face)[0],start).map(p=>p.raw),before);
  assert.deepEqual([...w.active('1919-12-31','a').keys()],[11]);
});

test('dated ring repair preserves original points and requires review of inferred ownership',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const before=[[0,0],[1,0],[1,1],[0,0]],after=[[0,0],[1,0],[1,2],[0,0]];
  const start='1920-01-01',end='1920-12-31',id='a';
  const d={from:'1919-01-01',to:'1921-12-31',ids:[id],face:11,reason:'period-inference'};
  const make=protectedFace=>faceWorkspace({
    arcs:new Map([[1,{left:11,right:0,data:hash(before)}]]),sides:new Map([[11,[1]]]),
    topology:{references:new Map([[hash(before),[1]]]),runs:[before.map(raw=>({raw,xy:raw}))]},
    owners:new Map([[11,[d]]]),alternates:new Map(),periods:[],decisions:protectedFace?{batches:[{decisions:[d]}]}:null
  });
  const geometry={type:'Polygon',coordinates:[after]},r={id,start,end,geometry};
  const patch={...r,sourceFace:11,before,after,closedRing:true,sourceIndices:[0,1,null,3]};
  const edit=(w,t)=>w.edit({territories:[t]},true);
  assert.throws(()=>edit(make(false),{...patch,sourceIndices:[0,1,2,3]}),/source coordinate/);
  assert.throws(()=>edit(make(true),patch),/shared closed ring/);
  const w=make(false);
  edit(w,patch);
  assert.deepEqual(w.arcPath(1,start).map(t=>t.raw),after);
  assert.deepEqual(w.arcPath(1,d.from).map(t=>t.raw),before);
  assert.throws(()=>edit(make(true),r),/Resolve shared/);
  const reviewedFragments=hash([id,start,end,[hash([d,[before]])],geometry]);
  assert.throws(()=>edit(make(true),{...r,end:d.to,reviewedFragments}),/Changed reviewed fragment/);
  const reviewed=make(true);
  edit(reviewed,{...r,reviewedFragments});
  const decisions=JSON.parse(reviewed.encode({edits:[]}).files.get(worldFaceRoot+'decisions.json'));
  assert.deepEqual(decisions.batches[0].decisions,[
    {...d,to:'1919-12-31'},{...d,from:'1921-01-01'}
  ]);
  assert.deepEqual([d.from,start,d.to].map(date=>reviewed.active(date,id).has(11)),[true,false,true]);
});

test('exterior repair absorbs a dated fragment but preserves an occupied neighbouring side',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const current=[[0,0],[1,-1],[2,0]],original=[[0,0],[1,-0.5],[2,0]];
  const runs=[[[0,0],[2,0]],[[2,0],[1,1],[0,0]],current].map(t=>t.map(raw=>({raw,xy:raw})));
  const start='1804-08-11',end='1805-12-25';
  const w=faceWorkspace({topology:{runs,references:new Map([[1,[1]],[2,[2]],[3,[3]]])},
    owners:new Map([1,2,3].map(n=>[n,[{from:'1800-01-01',to:'1816-01-01',ids:[n===3?'B':'A']}]])),
    arcs:new Map([[1,{left:1,right:2,data:1}],[2,{left:1,right:3,data:2}],[3,{left:2,right:0,data:3}]]),
    sides:new Map([[1,[1,2]],[2,[1,3]],[3,[2]]]),alternates:new Map()});
  const restore={exterior:true,current,original,intervals:[{id:'A',start,end,anchor:1,faces:[1,2]}]};
  assert.throws(()=>w.edit({restore:{...restore,current:runs[1].map(p=>p.xy),original:runs[1].map(p=>p.xy)}}),/Occupied/);
  w.edit({restore},true);
  assert.deepEqual(w.arcPath(1,start).map(p=>p.xy),original);
  assert.equal(w.active(end).has(2),false);
  assert.deepEqual(w.active('1805-12-26').get(2),['A']);
  assert.deepEqual(w.arcPath(2,start),runs[1]);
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
  assert.throws(()=>w.edit({restore:{...restore,current:[[0,0],[1,1e-15],[2,0]]}}),/no longer matches/);
  restore.original=[[0,0],['2/2','1/5'],[2,0]];
  w.edit({restore},true);
  assert.deepEqual(w.segments(start,'A').get(5)[1].raw,[1,'1/5']);
  for(const id of ids){
    for(const date of [start,end])assert.deepEqual(w.segments(date,id).get(5).map(p=>p.xy),original);
    for(const date of ['1920-08-11','1922-09-09'])assert.equal(w.segments(date,id).has(5),false);
  }
});

test('shared run review sees the stored rings at a repeated junction',async()=>{
  const {faceWorkspace}=await import('../../../tools/data/face-workspace.mjs');
  const {readGlobeOutlines}=await import('../../../scripts/lib/globe-analytic-outlines.mjs');
  const {createFaceOutlines}=await import('../../../scripts/lib/globe-face-outlines.mjs');
  const id='islands',day='1918-04-09',paths=[[[0,0],[1,0],[0,1],[0,0]],[[0,0],[-1,0],[0,-1],[0,0]]];
  const w=faceWorkspace({arcs:new Map([[1,{left:1,right:0,data:1}]]),sides:new Map([[1,[1]]]),
    owners:new Map([[1,[{from:day,to:day,ids:[id]}]]]),alternates:new Map(),periods:[],
    topology:{runs:paths.map(r=>r.map(raw=>({raw,xy:raw}))),references:new Map([[1,[1,2]]])}});
  const out=w.encode({}).files,data=readGlobeOutlines(p=>out.get(p));
  const stored=createFaceOutlines(data,new Map(data.shared.links)).outline({faces:[1],day}).geometry;
  assert.equal(stored.coordinates.length,2);
  assert.deepEqual(w.geometry(day,id,{sharedRuns:true}),stored);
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
