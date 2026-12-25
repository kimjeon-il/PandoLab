import test from 'node:test';
import assert from 'node:assert/strict';
import {extractVectorStrokeRows,visitVectorStrokeChunks,compactVectorStrokeChunk,buildVectorStrokeGpuCells,buildVectorStrokeGpuLods,filterVectorStrokeCells} from '../../../src/rendering/analytic-vector-stroke-rows.js';
const empty=[-1,-1,-1,-1];
function world(rootRows,programs){return{rootCols:90,rootRows:45,rootCount:4050,rows:Float32Array.from([...Array.from({length:4050},(_,i)=>rootRows[i]??empty).flat(),...programs.flat()])};}
test('vector stroke extraction emits the shared boundary exactly once and never draws a missing root edge',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const before=w.rows.slice(),r=extractVectorStrokeRows(w);
 assert.deepEqual([...r.segments],[1,0,1,1,5,7,0,1]);assert.deepEqual(w.rows,before);
});
test('slab edges preserve the two adjacent source slots, including horizontal transitions',()=>{
 const w=world({0:[4050,-1,-1,-1]},[[2,4051,2,0],[0,.5,4053,2],[.5,1,4055,1],[.25,.75,4,0],[1,1,9,0],[1,1,9,0]]);
 const r=extractVectorStrokeRows(w);
 assert.deepEqual([...r.segments],[.25,0,.75,.5,4,9,0,0,0,.5,.75,.5,4,9,0,1]);
});
test('identical source slots do not introduce an artificial root or slab edge',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4050,-1,-1,-1]},[[0,5,0,0]]);
 assert.equal(extractVectorStrokeRows(w).segments.length,0);
});

test('streamed root stroke batches preserve the exact edge records without a full global intermediate',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const chunks=[];const receipt=visitVectorStrokeChunks(w,(root,rows)=>chunks.push({root,rows}));
 assert.deepEqual(receipt.counts,[1,0,0,0]);assert.equal(chunks.length,1);assert.equal(chunks[0].root,1);
 assert.deepEqual([...chunks[0].rows],[...extractVectorStrokeRows(w).segments]);
});

test('display compression joins only identical raw owner pairs and retains bounded precision and junctions',()=>{
 const rows=Float64Array.from([0,0,.1,.001,3,4,0,0,.1,.001,.2,0,3,4,0,0,.2,0,.3,0,4,5,0,0]);
 const exact=compactVectorStrokeChunk(rows,{toleranceRoot:0,maxSpanRoot:1});
 assert.equal(exact.length/8,3);
 const simple=compactVectorStrokeChunk(rows,{toleranceRoot:.002,maxSpanRoot:1});
 assert.equal(simple.length/8,2);assert.deepEqual([...simple.slice(0,7)],[0,0,.2,0,3,4,0]);assert.deepEqual([...simple.slice(8,15)],[.2,0,.3,0,4,5,0]);
 const divided=compactVectorStrokeChunk(rows,{toleranceRoot:.002,maxSpanRoot:.05});assert.equal(divided.length/8,6);
});

test('signed dateline and preceding latitude row share a single physical edge',()=>{
 const w=world({0:[4050,-1,-1,-1],89:[4051,-1,-1,-1],90:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const r=extractVectorStrokeRows(w);
 assert.equal(r.segments.length/8,2);
 assert.deepEqual([...r.segments],[90,0,90,1,7,5,0,1,0,1,1,1,5,7,0,1]);
});

test('subpixel closed source boundaries never collapse into an empty or double-backed path',()=>{
 const rows=Float64Array.from([0,0,.001,0,3,4,0,0,.001,0,.001,.001,3,4,0,0,.001,.001,0,0,3,4,0,0]);
 const simple=compactVectorStrokeChunk(rows,{toleranceRoot:.005,maxSpanRoot:1});
 assert.equal(simple.length/8,3);
});

test('GPU stroke cells pack original source pairs as reusable geographic endpoint buffers',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const result=buildVectorStrokeGpuCells(w,{toleranceRoot:0,maxSpanRoot:.25});
 assert.equal(result.cells.length,1);assert.equal(result.segments,4);assert.equal(result.bytes,4*9*4);
 const {rows,bounds}=result.cells[0];for(let i=0;i<rows.length;i+=9){assert.deepEqual([...rows.slice(i+6,i+9)],[5,7,0]);for(let j=0;j<6;j+=3){const p=rows.subarray(i+j,i+j+3);assert(Math.abs(Math.hypot(...p)-1)<1e-6);for(let k=0;k<3;k++)assert(p[k]>=bounds[k]&&p[k]<=bounds[k+3]);}}
});

test('background line preparation transfers only a copy and terminates on completion',async()=>{
 const {requestVectorStrokeCells}=await import('../../../src/rendering/analytic-vector-stroke-client.js');
 const w=world({0:[4050,-1,-1,-1]},[[0,5,0,0]]),original=w.rows.slice();let stopped=0,sent;
 const worker={postMessage(data,transfer){sent={data,transfer};},terminate(){stopped++;}};
 const run=requestVectorStrokeCells(w,{toleranceRoot:0},{createWorker:()=>worker});
 assert.notEqual(sent.data.world.rows.buffer,w.rows.buffer);assert.equal(sent.transfer[0],sent.data.world.rows.buffer);
 assert.deepEqual(w.rows,original);worker.onmessage({data:{status:'ready',result:{cells:[],bytes:0}}});
 assert.equal((await run.promise).bytes,0);assert.equal(stopped,1);
});
test('visible stroke packing removes only semantically identical source boundaries and keeps role styles',()=>{
 const row=(a,b,role)=>[1,0,0,0,1,0,a,b,role];
 const rows=Float32Array.from([...row(1,2,0),...row(1,3,0),...row(1,4,0),...row(0,1,1),...row(1,2,1),...row(1,2,2),...row(1,3,3)]);
 const owner=Uint8Array.from([0,0,0,0,1,0,9,0,1,0,9,0,2,0,9,0,3,0,8,0]);
 const physical=Uint8Array.from([0,0,0,0,1,0,0,0,1,0,0,0,2,0,0,0,0,0,0,0]),before=rows.slice();
 const result=filterVectorStrokeCells({cells:[{key:'test',rows,bounds:[0,0,0,1,1,1]}]},owner,physical);
 assert.equal(result.segments,3);assert.equal(result.bytes,3*36);assert.deepEqual([...result.cells[0].rows].filter((_,i)=>i%9===6),[1,0,3]);assert.deepEqual(rows,before);
});

test('selected stroke roles preserve the exact normal/internal precedence without camera-dependent repacking',()=>{
 const row=(a,b)=>[1,0,0,0,1,0,a,b,0],rows=Float32Array.from([...row(1,2),...row(1,3),...row(2,3)]);
 const owner=Uint8Array.from([0,0,0,0,1,0,9,0,2,0,9,0,3,0,8,0]),physical=new Uint8Array(owner.length);
 const roles=Uint8Array.from([0,0,0,0,0,6,0,0,3,0,0,0,0,0,0,0]);
 const src={cells:[{key:'selected',rows,bounds:[0,0,0,1,1,1]}]};
 const active=filterVectorStrokeCells(src,owner,physical,roles,(1<<3)|(1<<6));
 assert.deepEqual([...active.cells[0].rows].filter((_,i)=>i%9===6),[7,10]);
 const hidden=filterVectorStrokeCells(src,owner,physical,roles,0);
 assert.deepEqual([...hidden.cells[0].rows].filter((_,i)=>i%9===6),[1,0]);
});

test('coarse and closer stroke levels share one source scan and remain independently reusable',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const result=buildVectorStrokeGpuLods(w,[{toleranceRoot:.003,maxSpanRoot:.25},{toleranceRoot:.0017,maxSpanRoot:.2}]);
 assert.deepEqual(result.counts,[1,0,0,0]);assert.equal(result.lods.length,2);assert.equal(result.lods[0].segments,4);assert.equal(result.lods[1].segments,5);assert.equal(result.bytes,9*36);
});

test('water visibility changes never repack political and shore source buffers',()=>{
 const w=world({0:[4050,-1,-1,4052],1:[4051,-1,-1,4053]},[[0,5,0,0],[0,7,0,0],[0,1,0,0],[0,2,0,0]]);
 const result=buildVectorStrokeGpuCells(w,{toleranceRoot:0,maxSpanRoot:.25});
 assert.equal(result.cells.length,2);
 const roles=result.cells.map(c=>[...new Set([...c.rows].filter((_,i)=>i%9===8))]);
 assert.deepEqual(roles,[[0],[3]]);
 const owner=new Uint8Array(32);owner[5*4]=1;owner[7*4]=2;
 const off=new Uint8Array(12),on=off.slice();on[2*4]=9;const cache=new Map();
 const a=filterVectorStrokeCells(result,owner,off,null,0,cache);
 const b=filterVectorStrokeCells(result,owner,on,null,0,cache);
 const c=filterVectorStrokeCells(result,owner,off,null,0,cache);
 assert.equal(a.cells.length,1);assert.equal(b.cells.length,2);assert.equal(c.cells.length,1);
 assert.equal(a.cells[0].rows,b.cells[0].rows);assert.equal(a.cells[0].rows,c.cells[0].rows);
});

test('coincident same-role GPU strokes are submitted once without changing source or removing different channels',()=>{
 const rows=Float32Array.from([1,0,0,0,1,0,1,2,0,1,0,0,0,1,0,0,1,1,1,0,0,0,1,0,1,3,0,0,1,0,1,0,0,1,2,0]);
 const owner=Uint8Array.from([0,0,0,0,1,0,0,0,2,0,0,0,3,0,0,0]),physical=new Uint8Array(16),original=rows.slice(),src={cells:[{key:'one',rows,bounds:[0,0,0,1,1,1]}]},cache=new Map();
 const plain=filterVectorStrokeCells(src,owner,physical,null,0,cache);
 assert.equal(plain.segments,2,'three exact ordered strokes of the same role collapse to one; reversed stays intact');
 assert.deepEqual(rows,original);
 const roles=Uint8Array.from([0,0,0,0,0,0,0,0,0,0,0,0,5,0,0,0]);
 const selected=filterVectorStrokeCells(src,owner,physical,roles,1<<5,cache);
 assert.equal(selected.segments,3,'coincident stroke with a different channel is still rendered');
});

test('hydro lanes retain independent exact role 2 and 3 rows and bounds',()=>{
 const w=world({0:[4050,-1,4052,4054],1:[4051,-1,4053,4055]},[[0,5,0,0],[0,7,0,0],[0,1,0,0],[0,2,0,0],[0,3,0,0],[0,4,0,0]]);
 const before=w.rows.slice(),result=buildVectorStrokeGpuCells(w,{toleranceRoot:0,maxSpanRoot:.25});
 assert.deepEqual(result.counts,[1,0,1,1]);assert.equal(result.segments,12);assert.equal(result.bytes,432);
 assert.deepEqual(result.cells.map(c=>c.key),['0:0:0','0:0:1','0:0:2']);
 assert.deepEqual(result.cells.map(c=>[!!c.hydro,c.hydroRole??0]),[[false,0],[true,2],[true,3]]);
 const rows=result.cells.map(c=>Array.from({length:4},(_,i)=>[...c.rows.slice(i*9,i*9+9)]));
 for(let i=0;i<4;i++){
  assert.deepEqual(rows[0][i].slice(0,6),rows[1][i].slice(0,6));
  assert.deepEqual(rows[0][i].slice(0,6),rows[2][i].slice(0,6));
  assert.deepEqual(rows.map(a=>a[i].slice(6)),[[5,7,0],[1,2,2],[3,4,3]]);
 }
 assert.deepEqual(result.cells[0].bounds,result.cells[1].bounds);assert.deepEqual(result.cells[1].bounds,result.cells[2].bounds);
 assert.deepEqual(w.rows,before);
});
