import test from 'node:test';
import assert from 'node:assert/strict';
import {assertComparableBenchmark,summarizeRuns} from './benchmark-comparison.mjs';
const capture=()=>({schema:'pando-viewer-benchmark-v2',kind:'navigation',complete:true,
  identity:{commit:'a',repository:'library',dataPin:'data',wasmSha256:'wasm',wasmJsSha256:'js',wasmManifestSha256:'manifest',lockSha256:'lock'},
  gpuMode:'hardware',chromium:'browser',platform:'win32',os:'os',cpu:'cpu',logicalCores:8,system:{gpu:{}},networkMode:'local',
  inputSteps:120,durationMs:4000,profiles:['desktop'],scenarios:['pan'],method:'actual submitted camera',inputReplayVerified:true,
  results:[{profile:'desktop',kind:'pan',repeat:1,info:{renderer:'GPU'},data:{month:'2026-11'},startCamera:{zoom:4},startSize:{width:1024},actualDpr:1.5,
    gpu:{classification:'hardware'},input:{matched:true},changedPoseFps:50,fps:55}]});
test('accept a different commit only when capture inputs and hardware evidence match',()=>{
  const a=capture(),b=capture();b.identity.commit='b';
  assert.equal(assertComparableBenchmark(a,b),true);
  b.identity.dataPin='different';assert.throws(()=>assertComparableBenchmark(a,b),/dataPin/);
});
test('reject partial, wrong GPU and unmatched input evidence',()=>{
  for(const alter of [r=>{r.complete=false;},r=>{r.results[0].gpu.classification='unverified';},r=>{r.results[0].input.matched=false;},r=>{r.results[0].startCamera.zoom=5;}]){
    const a=capture(),b=capture();alter(b);assert.throws(()=>assertComparableBenchmark(a,b));
  }
});
test('report measured means without fabricating unavailable metrics',()=>{
  const [row]=summarizeRuns([...capture().results,{...capture().results[0],repeat:2,fps:45,changedPoseFps:40}]);
  assert.equal(row.repeats,2);assert.equal(row.fps,50);assert.equal(row.changedPoseFps,45);assert.equal(row.frameGapP95Ms,null);
});
