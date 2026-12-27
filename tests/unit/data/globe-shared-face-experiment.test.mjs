import test from 'node:test';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {encodeFaceTopology} from '../../../tools/data/face-topology.mjs';
import {readGlobeFaces} from '../../../scripts/lib/globe-territorial-faces.mjs';
import {decodeGlobeMesh} from '../../../src/rendering/globe-mesh.js';
import {globeVector} from '../../../src/rendering/globe-camera.js';
import {buildGlobeSpatialIndex} from '../../../src/rendering/globe-spatial-partition.js';
import {pickGlobeSlotsCooperative} from '../../../src/rendering/globe-picking.js';
import {buildSharedFaceExperiment} from '../../../scripts/lib/globe-shared-face-experiment.mjs';
import {resolveSharedFaceExperimentFrame} from '../../../src/rendering/globe-shared-face-experiment.js';
const A='1946-04-06',B='1946-04-07',C='1946-04-08';
function fixture(){
 const owners=new Map([[1,[{from:'1945-01-01',to:A,ids:['P']},{from:B,to:'1990-12-31',ids:['P','A']}]],[2,[{from:'1945-01-01',to:'1990-12-31',ids:['P']}]]]);
 const paths=[[[20,54],[21,54],[21,55],[20,55],[20,54]],[[22,54],[23,54],[23,55],[22,55],[22,54]]];
 const arcs=new Map([[1,{left:1,right:0}],[2,{left:2,right:0}]]);
 const {files}=encodeFaceTopology({owners,arcs,periods:[],alternates:new Map(),arcPath:id=>paths[id-1].map(raw=>({raw,xy:raw}))},{});
 return readGlobeFaces(f=>files.get(f));
}
test('shared packets stay stable on transfer, hierarchy selection and picking follow the date',async()=>{
 const {catalog,assets}=buildSharedFaceExperiment({data:fixture(),dates:[A,B,C],maxBatchFaces:1});
 assert.equal(catalog.groups.length,2);assert.equal(catalog.groups.flatMap(g=>g.keys).length,2);
 assert.equal(catalog.frames[1].changes.length,1);assert.equal(catalog.frames[2].changes.length,0);
 const paints=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#0000ff'}]]);
 const first=resolveSharedFaceExperimentFrame(catalog,A,paints),next=resolveSharedFaceExperimentFrame(catalog,B,paints,first);
 assert.equal(next.some(x=>x.changes.length===1),true);assert.equal(next.flatMap(x=>x.changes).length,1);
 const hidden=resolveSharedFaceExperimentFrame(catalog,B,new Map([['P',paints.get('P')],['A',{visible:false}]]));
 const p=globeVector([20.51,54.71]),ray={origin:p.map(x=>2*x),direction:p.map(x=>-x),start:0,end:2};
 let hits=0; for(const [g,group] of catalog.groups.entries()) for(const chunk of group.chunks){
   assert.ok(chunk.slots.every(s=>s===0));
   const b=gunzipSync(assets.get(chunk.spec.url)); const packet=decodeGlobeMesh(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));
   const slots=await pickGlobeSlotsCooperative(packet,buildGlobeSpatialIndex(packet),ray);
   if(slots.length){hits++;assert.deepEqual(slots.map(s=>first[g].owners[s]),['P']);assert.deepEqual(slots.map(s=>next[g].owners[s]),['A']);assert.deepEqual(slots.map(s=>hidden[g].owners[s]),['P']);}
 }
 assert.equal(hits,3);
 assert.throws(()=>resolveSharedFaceExperimentFrame(catalog,'1946-04-09',paints),/sampled date/);
});


test('sequential date playback applies only ownership deltas and can seek backwards',async()=>{
 const {createSharedFaceExperimentPlayer}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const {catalog}=buildSharedFaceExperiment({data:fixture(),dates:[A,B,C],maxBatchFaces:1});
 const paint=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#0000ff'}]]);
 const player=createSharedFaceExperimentPlayer(catalog);
 assert.equal(player.seek(A,paint).processedChanges,2);
 const next=player.seek(B,paint);assert.equal(next.processedChanges,1);assert.deepEqual(next.groups,resolveSharedFaceExperimentFrame(catalog,B,paint,resolveSharedFaceExperimentFrame(catalog,A,paint)));
 assert.equal(player.seek(C,paint).processedChanges,0);
 const rewind=player.seek(A,paint);assert.deepEqual(rewind.groups.map(g=>g.owners),resolveSharedFaceExperimentFrame(catalog,A,paint).map(g=>g.owners));
 assert.equal(rewind.groups.flatMap(g=>g.changes).length,1);
});

test('arc variant transitions never paint obsolete geometry and can restore original geometry',async()=>{
 const owners=new Map([[1,[{from:'1945-01-01',to:'1990-12-31',ids:['P']}]]]);
 const arcs=new Map([[1,{left:1,right:0}]]),alternates=new Map([[1,[{from:B,to:B}]]]);
 const old=[[20,54],[21,54],[21,55],[20,55],[20,54]],changed=[[20,54],[22,54],[22,55],[20,55],[20,54]];
 const {files}=encodeFaceTopology({owners,arcs,periods:[],alternates,arcPath:(id,day)=>(day===B?changed:old).map(raw=>({raw,xy:raw}))},{});
 const data=readGlobeFaces(f=>files.get(f));
 const {catalog,assets}=buildSharedFaceExperiment({data,dates:[A,B,C]});
 assert.equal(catalog.groups.flatMap(g=>g.keys).length,2);
 const paint=new Map([['P',{visible:true,color:'#ff0000'}]]);
 const states=[A,B,C].map(day=>resolveSharedFaceExperimentFrame(catalog,day,paint));
 const point=globeVector([21.5,54.5]),ray={origin:point.map(x=>2*x),direction:point.map(x=>-x),start:0,end:2};
 for(let i=0;i<states.length;i++){
  const hits=[];
  for(const [g,group] of catalog.groups.entries())for(const chunk of group.chunks.filter(c=>c.lod===2)){
   const b=gunzipSync(assets.get(chunk.spec.url)),mesh=decodeGlobeMesh(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));
   const slots=await pickGlobeSlotsCooperative(mesh,buildGlobeSpatialIndex(mesh),ray);
   hits.push(...slots.map(s=>states[i][g].owners[s]).filter(Boolean));
  }
  assert.deepEqual(hits,i===1?['P']:[],`sample ${i}`);
 }
});

test('shared GPU owner lookup preserves local slots beyond uint16 and changes only the mapping',async()=>{
 const {createSharedFaceOwnerLookup}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const groups=[{offset:65536,keys:['one','two']}];
 const lookup=createSharedFaceOwnerLookup(groups,65538);
 const slots=new Map([['P',12],['A',900]]);
 const a=lookup.update([{owners:['P',undefined]}],slots);
 assert.deepEqual(a.changed,[65536]);
 assert.equal(lookup.countrySlot(0,0),12);
 assert.equal(lookup.countrySlot(0,1),undefined);
 assert.deepEqual([...lookup.bytes.subarray(65536*4,65538*4)],[13,0,0,255,0,0,0,0]);
 const bytes=lookup.bytes;
 const b=lookup.update([{owners:['A','P']}],slots);
 assert.deepEqual(b.changed,[65536,65537]);
 assert.equal(lookup.countrySlot(0,0),900);
 assert.equal(lookup.bytes,bytes);
 assert.deepEqual([...bytes.subarray(65536*4,65538*4)],[133,3,0,255,13,0,0,255]);
 assert.deepEqual(lookup.update([{owners:['A','P']}],slots).changed,[]);
 assert.throws(()=>lookup.update([{owners:['unknown',undefined]}],slots),/country slot/);
});

test('shared face picking keeps visible parent AND child candidates when fill has one winner',()=>{
 const {catalog}=buildSharedFaceExperiment({data:fixture(),dates:[A,B,C],maxBatchFaces:1});
 const paint=new Map([['P',{visible:true,color:'#ff0000'}],['A',{visible:true,color:'#0000ff'}]]);
 const frame=resolveSharedFaceExperimentFrame(catalog,B,paint);
 const i=frame.findIndex(g=>g.owners[0]==='A');
 assert.deepEqual(frame[i].pickOwners[0],['P','A']);
 const hidden=resolveSharedFaceExperimentFrame(catalog,B,new Map([['P',{visible:true}],['A',{visible:false}]]));
 assert.deepEqual(hidden[i].pickOwners[0],['P']);
});

test('shared shader samples owner indirection before existing country palettes',async()=>{
 const {sharedFacePaletteDeclarations,sharedFacePaletteSlot}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 assert.match(sharedFacePaletteDeclarations,/uniform sampler2D sharedFaceOwners/);
 assert.match(sharedFacePaletteDeclarations,/uniform float sharedFaceBase/);
 assert.match(sharedFacePaletteSlot,/objectSlot \+ sharedFaceBase/);
 assert.match(sharedFacePaletteSlot,/vec3\(1\.0,256\.0,65536\.0\)/);
 assert.match(sharedFacePaletteSlot,/paletteSlot = encodedOwner - 1\.0/);
 assert.match(sharedFacePaletteSlot,/encodedOwner < 0\.5/);
});

test('shared spatial descriptors retain distinct group identity even when packet bytes match',async()=>{
 const {describeSharedFaceChunks}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const {catalog}=buildSharedFaceExperiment({data:fixture(),dates:[A,B,C],maxBatchFaces:1});
 const desc=describeSharedFaceChunks(catalog);
 assert.equal(desc.length,catalog.groups.flatMap(g=>g.chunks).length);
 assert.equal(new Set(desc.map(d=>d.key)).size,desc.length);
 for(const row of desc){
  assert.equal(row.kind,'mesh');assert.equal(row.role,'country');
  const group=catalog.groups[row.sharedFaceGroup];
  assert.equal(row.sharedFaceBase,group.offset);
  assert.ok(row.slots.every(s=>s<group.keys.length));
  assert.ok(group.chunks.some(c=>c.spec.sha256===row.spec.sha256&&c.lod===row.lod));
 }
 const match={...catalog,groups:[catalog.groups[0],{...catalog.groups[0],offset:1}]};
 const duplicated=describeSharedFaceChunks(match);
 assert.equal(new Set(duplicated.map(d=>d.key)).size,duplicated.length);
 assert.equal(duplicated[0].spec.sha256,duplicated[catalog.groups[0].chunks.length].spec.sha256);
});

test('GPU batches cannot combine two shared face namespaces or reuse the wrong offset',async()=>{
 const {groupGlobeGpuMeshes,globeGpuContentKey,fixedGlobeMeshBatches,globePacketKey}=await import('../../../src/rendering/globe-gpu-batches.js');
 const row={kind:'mesh',role:'country',lod:2,cell:'x',catalogPage:'catalog',first:0,end:3,vertexCount:3,spec:{sha256:'same',decodedBytes:128},key:'a',catalogOrder:0,sharedFaceGroup:0,sharedFaceBase:0};
 const b={...row,key:'b',catalogOrder:1,sharedFaceGroup:1,sharedFaceBase:65536};
 const c={...b,key:'c',catalogOrder:2};
 assert.equal(globePacketKey(row),globePacketKey(b)); // immutable CPU bytes may share
 assert.notEqual(globeGpuContentKey([row]),globeGpuContentKey([b]));
 assert.equal(groupGlobeGpuMeshes([row,b,c]).length,2);
 assert.equal(new Set(fixedGlobeMeshBatches([row,b,c]).map(d=>d.gpuBatchKey)).size,2);
});

test('shared monthly player holds prior event for unsampled months and stays empty before first event',async()=>{
 const {createSharedFaceMonthPlayer}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const first='1945-01-31',second='1946-04-30',third='1991-01-31';
 const {catalog}=buildSharedFaceExperiment({data:fixture(),dates:[first,second,third],maxBatchFaces:1});
 const p=createSharedFaceMonthPlayer(catalog),paint=new Map([['P',{visible:true}],['A',{visible:true}]]);
 assert.equal(p.seek('1944-12',paint).groups.flatMap(x=>x.owners).filter(Boolean).length,0);
 assert.deepEqual(p.seek('1945-10',paint).groups.flatMap(x=>x.owners).sort(),['P','P']);
 assert.deepEqual(p.seek('1946-09',paint).groups.flatMap(x=>x.owners).sort(),['A','P']);
 assert.equal(p.seek('1992-01',paint).groups.flatMap(x=>x.owners).filter(Boolean).length,0);
 assert.deepEqual(p.seek('1945-01',paint).groups.flatMap(x=>x.owners).sort(),['P','P']);
});

test('shared fill build emits packets and compact owner catalog without duplicated chunk rows',async()=>{
 const {prepareSharedFaceFill}=await import('../../../scripts/lib/globe-shared-face-experiment.mjs');
 const {partitionGlobeSpatialCatalog,collectGlobeSpatialPages}=await import('../../../src/rendering/globe-spatial-catalog.js');
 const {GLOBE_LOD_VERSION}=await import('../../../src/rendering/globe-lod.js');
 const {createHash}=await import('node:crypto');
 const assets=new Map(),emit=(bytes,dir)=>{const sha256=createHash('sha256').update(bytes).digest('hex'),url=dir+sha256;assets.set(url,bytes);return {url,sha256,decodedBytes:bytes.length};};
 const fill=prepareSharedFaceFill({data:fixture(),months:['-999999-01','1945-01','1946-04','1991-01'],emit,attachAssets:({assets:files})=>{for(const [url,b] of files)assets.set(url,b);}});
 const owners=JSON.parse(assets.get(fill.sharedFaceCatalog.url));
 assert.equal(owners.frames.length,3);
 assert.equal(owners.groups.length,1);
 assert.ok(owners.groups.every(g=>!Object.hasOwn(g,'chunks')));
 assert.ok(fill.rows.every(row=>assets.has(row.spec.url)));
 const spatial=partitionGlobeSpatialCatalog({country:fill.rows,border:[]},GLOBE_LOD_VERSION,value=>emit(Buffer.from(JSON.stringify(value)),'page/'));
 assert.equal(spatial.counts.country,fill.rows.length);
 const result=collectGlobeSpatialPages(spatial,spatial.pages.map((_,i)=>i),spatial.pages.map(p=>JSON.parse(assets.get(p.spec.url))));
 assert.ok(result.every(row=>row.sharedFaceGroup===0&&row.sharedFaceBase===0));
});

test('shared fill resolves legacy depth rank and painter order without losing chooser candidates',async()=>{
 const {resolveSharedFaceDrawOwners}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const groups=[{owners:['child','child','child'],pickOwners:[['parent','child'],['parent','child'],['child']]}];
 const slots=new Map([['parent',5],['child',2]]);
 const rank=new Map([[5,255],[2,255]]);
 assert.deepEqual(resolveSharedFaceDrawOwners(groups,slots,s=>rank.get(s))[0].owners,['parent','parent','child']);
 rank.set(2,247);
 assert.deepEqual(resolveSharedFaceDrawOwners(groups,slots,s=>rank.get(s))[0].owners,['child','child','child']);
 rank.set(2,0);
 const hidden=resolveSharedFaceDrawOwners(groups,slots,s=>rank.get(s))[0];
 assert.deepEqual(hidden.owners,['parent','parent',undefined]);
 assert.deepEqual(hidden.pickOwners,groups[0].pickOwners);
});

test('shared accepted pick snapshot remains bound to old frame while the next frame changes',async()=>{
 const {createSharedFaceFrameState}=await import('../../../src/rendering/globe-shared-face-experiment.js');
 const {catalog}=buildSharedFaceExperiment({data:fixture(),dates:['1945-01-31','1946-04-30','1991-01-31'],maxBatchFaces:1});
 const state=createSharedFaceFrameState(catalog),slots=new Map([['P',2],['A',5]]);
 const a=state.sync('1945-05',slots,()=>255);
 const first=state.pickSnapshot();
 const group=catalog.groups.findIndex(g=>g.keys[0].startsWith('1:'));
 assert.deepEqual(first.candidates(group,0),[2]);assert.equal(state.lookup.countrySlot(group,0),2);
 assert.equal(state.sync('1945-05',slots,()=>255).changed.length,0);assert.equal(state.pickSnapshot(),first);
 const next=state.sync('1946-04',slots,()=>255);
 assert.ok(next.changed.length);assert.deepEqual(state.pickSnapshot().candidates(group,0),[2,5]);
 assert.equal(state.lookup.countrySlot(group,0),5);
 assert.deepEqual(first.candidates(group,0),[2]);
 assert.ok(state.visibility(group).slotRevision(0)>0);
});

// The catalog worker must not treat ownership delta data as a history directory.
test('shared catalog is decoded distinctly by globe packet worker',async()=>{
 const {gzipSync}=await import('node:zlib');
 const prior=globalThis.self;const scope={AbortController,performance};globalThis.self=scope;
 try {
  await import('../../../src/rendering/workers/globe-packet-worker.js');
  const catalog={schemaVersion:1,groups:[{cell:'0',offset:0,keys:['1:sha']}],frames:[{date:'2020-01-31',changes:[[0,['P']]]}]};
  const request=(kind,obj)=>new Promise(resolve=>{const raw=Buffer.from(JSON.stringify(obj)),z=gzipSync(raw);scope.postMessage=resolve;scope.onmessage({data:{rpc:'pandolab-worker-rpc',protocolVersion:1,type:'request',requestId:1,operation:'globe.decode-packet',payload:{kind,bytes:z.buffer.slice(z.byteOffset,z.byteOffset+z.byteLength),spec:{encoding:'gzip',decodedBytes:raw.length}}}});});
  const wrong=await request('catalog',catalog);assert.equal(wrong.ok,false);assert.match(wrong.error.message,/Invalid Three.js history directory/);
  const right=await request('shared-face-catalog',catalog);assert.equal(right.ok,true,right.error?.message);assert.deepEqual(right.result,catalog);
  assert.equal((await request('shared-face-catalog',{version:2,pages:[]})).ok,false);
 }finally{if(prior===undefined)delete globalThis.self;else globalThis.self=prior;}
});

test('Pages map cache separates default shared faces from explicit legacy assets',async()=>{
 const {pagesMapKey}=await import('../../../scripts/lib/frontend-build.mjs');
 const legacy=pagesMapKey(process.cwd(),'HEAD','default-world',undefined,false);
 const shared=pagesMapKey(process.cwd(),'HEAD','default-world',undefined,true);
 assert.notEqual(shared,legacy);
 assert.equal(pagesMapKey(),shared);
});

test('verified radial repair is constrained to exact signed mesh and owner histories',async()=>{
 const {createGlobeRadialScope}=await import('../../../scripts/lib/globe-face-radial-scope.mjs');
 const {refineReviewedFaceMesh}=await import('../../../scripts/lib/globe-face-refined-review.mjs');
 const {GLOBE_LODS}=await import('../../../src/rendering/globe-lod.js');
 const {createHash}=await import('node:crypto');
 const sha=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex'),mesh=m=>sha([Array.from(m.vertices),Array.from(m.indices)]);
 const source=(id,vertices,indices)=>({id,asset:{contentSha256:sha(vertices)},meshContentSha256:sha(vertices),geometry:{vertices:Float64Array.from(vertices),indices:Uint32Array.from(indices)}});
 const sources=new Map([[1,source('world/face/1',[100,42,101,42,100.5,42.0001,100.5,41.9],[0,1,2,1,0,3])],[2,source('world/face/2',[102,42,103,42,102.5,43],[0,1,2])]]);
 const owners=new Map([[1,[{from:A,to:C,ids:['P']}]], [2,[{from:A,to:C,ids:['Q']}]]]);
 const data={arcRevision:sha('fixture'),owners,arcs:new Map(),alternates:new Map(),feature:id=>sources.get(id),resolveFaceOwners:()=>new Map([[1,['P']],[2,['Q']]])};
 const spec={schemaVersion:1,arcRevision:data.arcRevision,rules:[{id:'fixture',start:B,end:B,faces:[...sources].map(([face,s])=>({face,owner:owners.get(face)[0].ids[0],ownerHistorySha256:sha(owners.get(face)),sourceSha256:s.asset.contentSha256,meshSourceSha256:s.meshContentSha256,levels:GLOBE_LODS.map(l=>({id:l.id,maxEdgeDegrees:l.maxEdgeDegrees,before:mesh(refineReviewedFaceMesh(s,l)),after:mesh(refineReviewedFaceMesh(s,l,{onRadialFoldHold:h=>assert.fail(JSON.stringify(h))}))}))}))}]};
 const scope=createGlobeRadialScope(data,spec);
 assert.equal(scope.select(1,A),null); assert.ok(scope.select(1,B));assert.equal(scope.select(1,C),null);
 assert.equal(scope.select(2,B),null);
 const stale=structuredClone(spec);stale.rules[0].faces[0].levels[1].after='0'.repeat(64);
 assert.throws(()=>createGlobeRadialScope(data,stale).select(1,B),/refined postimage changed/);
 stale.rules[0].faces[0].ownerHistorySha256='0'.repeat(64);
 assert.throws(()=>createGlobeRadialScope(data,stale),/owner history digest changed/);
 const result=buildSharedFaceExperiment({data,dates:[A,B,C],radialFoldScope:spec});
 assert.equal(result.catalog.groups.flatMap(g=>g.keys).filter(k=>k.includes(':radial:')).length,1);
 // Two simultaneous, identical face certificates share the same slot and
 // packet; a conflicting postimage cannot be silently picked.
 const duplicate=structuredClone(spec);duplicate.rules.push({...structuredClone(spec.rules[0]),id:'adjacent-pair'});
 const shared=buildSharedFaceExperiment({data,dates:[A,B,C],radialFoldScope:duplicate});
 assert.deepEqual(shared.catalog,result.catalog);assert.deepEqual(shared.assets,result.assets);
 duplicate.rules[1].faces[0].levels[0].after='0'.repeat(64);
 assert.throws(()=>createGlobeRadialScope(data,duplicate),/conflicting overlapping face certificates/);
 // Entering/leaving the correction selects exactly one variant, never both.
 const paint=new Map([['P',{visible:true,color:'#ff0000'}],['Q',{visible:true,color:'#00ff00'}]]);
 for(const day of [A,B,C])assert.deepEqual(resolveSharedFaceExperimentFrame(result.catalog,day,paint).flatMap(g=>g.owners).filter(Boolean).sort(),['P','Q']);
});

test('stale automatic radial certificate leaves original map usable without partial correction',async()=>{
 const {globeRadialScopes}=await import('../../../scripts/lib/globe-face-radial-scopes.mjs');
 const data=fixture();data.arcRevision=globeRadialScopes[0].arcRevision; // deliberately wrong owner/source preimage
 const baseline=buildSharedFaceExperiment({data,dates:[A,B,C],radialFoldScope:false});
 const actual=buildSharedFaceExperiment({data,dates:[A,B,C]});
 assert.deepEqual(actual.catalog,baseline.catalog);assert.deepEqual(actual.assets,baseline.assets);
});

test('Pages analytic map cache tracks the pin and signed crossing indices independently of display code',async()=>{
 const {pagesMapKey}=await import('../../../scripts/lib/frontend-build.mjs');const {readFileSync}=await import('node:fs');
 const args=[process.cwd(),'HEAD','default-world'];const pin=readFileSync('config/library-data.json'),read=p=>p==='config/library-data.json'?pin:readFileSync(p);const prior=pagesMapKey(...args,read,true,true);const changed=name=>pagesMapKey(...args,p=>p===name?Buffer.concat([read(p),Buffer.from('\n// change\n')]):read(p),true,true);
 assert.notEqual(changed('scripts/lib/globe-analytic-detail-atlas.mjs'),prior);
 for(const input of ['config/library-data.json','scripts/lib/face-crossings.mjs','scripts/lib/globe-analytic-topology.mjs'])
  assert.notEqual(changed(input),prior,input);
 assert.equal(changed('src/rendering/three-analytic-world-atlas-surface.js'),prior);
 assert.equal(changed('src/ui/inspector/viewer-review-panel.js'),prior);
});
