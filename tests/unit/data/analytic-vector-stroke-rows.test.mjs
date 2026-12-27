import test from 'node:test';
import assert from 'node:assert/strict';
import {extractVectorStrokeRows,visitVectorStrokeChunks,buildVectorStrokeGpuCells} from '../../../src/rendering/analytic-vector-stroke-rows.js';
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

test('signed dateline and preceding latitude row share a single physical edge',()=>{
 const w=world({0:[4050,-1,-1,-1],89:[4051,-1,-1,-1],90:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const r=extractVectorStrokeRows(w);
 assert.equal(r.segments.length/8,2);
 assert.deepEqual([...r.segments],[90,0,90,1,7,5,0,1,0,1,1,1,5,7,0,1]);
});

test('GPU stroke cells pack original source pairs as reusable geographic endpoint buffers',()=>{
 const w=world({0:[4050,-1,-1,-1],1:[4051,-1,-1,-1]},[[0,5,0,0],[0,7,0,0]]);
 const result=buildVectorStrokeGpuCells(w,{});
 assert.equal(result.cells.length,1);assert.equal(result.segments,64);assert.equal(result.bytes,64*9*4);
 const {rows,bounds}=result.cells[0];for(let i=0;i<rows.length;i+=9){assert.deepEqual([...rows.slice(i+6,i+9)],[5,7,0]);for(let j=0;j<6;j+=3){const p=rows.subarray(i+j,i+j+3);assert(Math.abs(Math.hypot(...p)-1)<1e-6);for(let k=0;k<3;k++)assert(p[k]>=bounds[k]&&p[k]<=bounds[k+3]);}}
});

test('background line preparation transfers only a copy and terminates on completion',async()=>{
 const {requestVectorStrokeCells}=await import('../../../src/rendering/analytic-vector-stroke-client.js');
 const w=world({0:[4050,-1,-1,-1]},[[0,5,0,0]]),original=w.rows.slice();let stopped=0,sent;
 const worker={postMessage(data,transfer){sent={data,transfer};},terminate(){stopped++;}};
 const run=requestVectorStrokeCells(w,{},{createWorker:()=>worker});
 assert.notEqual(sent.data.world.rows.buffer,w.rows.buffer);assert.equal(sent.transfer[0],sent.data.world.rows.buffer);
 assert.deepEqual(w.rows,original);worker.onmessage({data:{status:'ready',result:{cells:[],bytes:0}}});
 assert.equal((await run.promise).bytes,0);assert.equal(stopped,1);
});
test('hydro lanes retain independent exact role 2 and 3 rows and bounds',()=>{
 const w=world({0:[4050,-1,4052,4054],1:[4051,-1,4053,4055]},[[0,5,0,0],[0,7,0,0],[0,1,0,0],[0,2,0,0],[0,3,0,0],[0,4,0,0]]);
 const before=w.rows.slice(),result=buildVectorStrokeGpuCells(w,{});
 assert.deepEqual(result.counts,[1,0,1,1]);assert.equal(result.segments,192);assert.equal(result.bytes,192*36);
 assert.deepEqual(result.cells.map(c=>c.key),['0:0:0','0:0:1','0:0:2']);
 assert.deepEqual(result.cells.map(c=>[!!c.hydro,c.hydroRole??0]),[[false,0],[true,2],[true,3]]);
 const rows=result.cells.map(c=>Array.from({length:64},(_,i)=>[...c.rows.slice(i*9,i*9+9)]));
 for(let i=0;i<64;i++){
  assert.deepEqual(rows[0][i].slice(0,6),rows[1][i].slice(0,6));
  assert.deepEqual(rows[0][i].slice(0,6),rows[2][i].slice(0,6));
  assert.deepEqual(rows.map(a=>a[i].slice(6)),[[5,7,0],[1,2,2],[3,4,3]]);
 }
 assert.deepEqual(result.cells[0].bounds,result.cells[1].bounds);assert.deepEqual(result.cells[1].bounds,result.cells[2].bounds);
 assert.deepEqual(w.rows,before);
});
