import test from 'node:test';import assert from 'node:assert/strict';import {createAnalyticDetailPackCache,createAnalyticDetailPlanCache} from '../../../src/rendering/analytic-detail-pack-cache.js';
const spec=n=>({sha256:n.toString(16).padStart(64,'0'),compressedBytes:2,decodedBytes:8});
test('overlapping poses share one pack admission and byte charge; revisiting a retained pack never loads it again',async()=>{
 const calls=[],decoded=[];let release;const blocked=new Promise(r=>release=r);
 const cache=createAnalyticDetailPackCache({decodedBudget:24,storedBudget:16,load:async s=>{calls.push(s.sha256);if(s===a)await blocked;return{value:new Uint8Array(8),storedBuffer:new Uint8Array(2).buffer}},decode:async(s,b)=>{decoded.push(s.sha256);return new Uint8Array(8)}});
 const a=spec(1),b=spec(2),c=spec(3);const first=cache.get(a),overlapping=cache.get(a);release();assert.strictEqual(await first,await overlapping);assert.equal(calls.length,1);await cache.get(b);await cache.get(c);assert.equal(cache.stats().decodedBytes,24);assert.equal(cache.stats().decodedEntries,3);await cache.get(a);assert.equal(calls.length,3);assert.equal(decoded.length,0);
});
test('decoded eviction leaves immutable compressed bytes for network-free re-admission',async()=>{
 let loads=0,decodes=0;const a=spec(1),b=spec(2);const cache=createAnalyticDetailPackCache({decodedBudget:8,storedBudget:4,load:async()=>{loads++;return{value:new Uint8Array(8).fill(5),storedBuffer:new Uint8Array([5,5]).buffer}},decode:async(_,b)=>{decodes++;return new Uint8Array(8).fill(new Uint8Array(b)[0])}});
 await cache.get(a);await cache.get(b);assert.equal(cache.stats().storedBytes,4);assert.deepEqual(await cache.get(a),new Uint8Array(8).fill(5));assert.equal(loads,2);assert.equal(decodes,1);assert.equal(cache.stats().decodedBytes,8);
});
test('failed transfer does not poison cache and dispose prevents a late result from repopulating it',async()=>{
 const s=spec(3);let fail=true,release;const pending=new Promise(r=>release=r);
 const c=createAnalyticDetailPackCache({decodedBudget:8,storedBudget:4,load:async()=>{if(fail){fail=false;throw Error('temporary');}await pending;return{value:new Uint8Array(8),storedBuffer:new Uint8Array(2).buffer}},decode:()=>{throw Error('unexpected')}});
 await assert.rejects(c.get(s),/temporary/);const v=c.get(s);c.clear();release();await v;assert.equal(c.stats().decodedEntries,0);assert.equal(c.stats().storedEntries,0);
});

test('returning to a previously assembled geographic plan reuses the same buffers while under budget',()=>{const c=createAnalyticDetailPlanCache(16),a={detail:{bytes:new Uint8Array(6),lookup:new Uint8Array(2)}},b={detail:{bytes:new Uint8Array(6),lookup:new Uint8Array(2)}},d={detail:{bytes:new Uint8Array(6),lookup:new Uint8Array(2)}};c.put('A',a);c.put('B',b);assert.strictEqual(c.get('A'),a);c.put('D',d);assert.strictEqual(c.get('A'),a);assert.equal(c.get('B'),undefined);assert.equal(c.stats().bytes,16);c.clear();assert.equal(c.stats().entries,0);});
