import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyGpuEvidence} from './gpu-evidence.mjs';
const system=(status='enabled',auxAttributes={})=>({gpu:{featureStatus:{webgl2:status},auxAttributes}});
const info=renderer=>({unmasked:true,renderer});
test('explicit hardware adapter and enabled WebGL2 qualify',()=>{
  assert.equal(classifyGpuEvidence(info('ANGLE (NVIDIA, GeForce RTX 4070 Direct3D11)'),system()).hardware,true);
  assert.equal(classifyGpuEvidence(info('ANGLE (Intel, UHD Graphics Direct3D11)'),system()).hardware,true);
});
test('software renderer, disabled and masked GPU evidence never qualify',()=>{
  for(const renderer of ['Google SwiftShader','llvmpipe','Microsoft Basic Render Driver','ANGLE WARP','lavapipe'])
    assert.equal(classifyGpuEvidence(info(renderer),system()).hardware,false);
  assert.equal(classifyGpuEvidence(info('NVIDIA'),system('disabled_software')).hardware,false);
  assert.equal(classifyGpuEvidence({unmasked:false,renderer:'Intel'},system()).hardware,false);
  assert.equal(classifyGpuEvidence(info('NVIDIA'),system('enabled',{softwareRendering:true})).hardware,false);
  assert.equal(classifyGpuEvidence(info('Intel'),system('enabled',{glRenderer:'SwiftShader'})).hardware,false);
  assert.equal(classifyGpuEvidence(info('unknown adapter'),system()).hardware,false);
});

test('unknown evidence is not classified as software',()=>{
  assert.equal(classifyGpuEvidence(info('unknown adapter'),system()).classification,'unverified');
  assert.equal(classifyGpuEvidence(info('SwiftShader'),system()).classification,'software');
});
