import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_GLOBE_PULSE_MS,initialGlobeLandColor} from '../../../src/rendering/three-globe-initial-preview.js';

test('startup pulse is grayscale, bounded and repeats without discontinuity',()=>{
  assert.equal(initialGlobeLandColor(0),'#e0e0e0');
  assert.equal(initialGlobeLandColor(INITIAL_GLOBE_PULSE_MS/2),'#f1f1f1');
  assert.equal(initialGlobeLandColor(INITIAL_GLOBE_PULSE_MS),'#e0e0e0');
  for(let t=0;t<=INITIAL_GLOBE_PULSE_MS;t+=10){
    const color=initialGlobeLandColor(t);
    const r=parseInt(color.slice(1,3),16);
    assert.equal(color.slice(1,3),color.slice(3,5));
    assert.equal(color.slice(3,5),color.slice(5,7));
    assert.ok(r>=224&&r<=241);
  }
});
test('reduced motion produces a stable neutral land color',()=>{
  assert.equal(initialGlobeLandColor(0,true),initialGlobeLandColor(1000,true));
});

test('startup palette keeps historical visibility separate and pulses without another upload',async()=>{
  const THREE=await import('three');
  const {createThreeGlobePaint}=await import('../../../src/rendering/three-globe-paint.js');
  const {createRenderResidencyBudget}=await import('../../../src/rendering/render-cache-budget.js');
  const residency=createRenderResidencyBudget(100000),uploads=[];
  let allowUpload=true;
  const paint=createThreeGlobePaint(THREE,{renderer:{initTexture(texture){uploads.push(texture);texture.onUpdate?.();}},
    residency,gpuFrameBudget:{admitCreate:()=>true,admitUpload:()=>allowUpload},
    countryCount:3,hydroCount:1,borderCount:1,maxPointTextureSize:32,
    readPalette:()=>({defaultLand:'#f1f1f1',ocean:'#ffffff'})});
  try{
    paint.setCountryPaint([[0,{color:'#ff0000',visible:true}],[1,{color:'#00ff00',visible:false}],[2,{color:'#0000ff',visible:true}]]);
    assert.equal(paint.flush(),true);
    const canonical=paint.countryUniforms.objectColors.value;
    const bytes=canonical.image.data.slice(),slots=Object.freeze([1,2]);
    const visible=()=>[0,1,2].map(paint.countryVisibility.visible);
    assert.deepEqual(visible(),[true,false,true]);
    const revision=paint.countryVisibility.revision();
    assert.equal(paint.setLoadingPaint(slots,'#e0e0e0'),true);
    assert.deepEqual(visible(),[false,true,true]);
    assert.ok(paint.countryVisibility.revision()>revision);
    const loading=paint.countryUniforms.objectColors.value,count=uploads.length;
    assert.notEqual(loading,canonical);
    assert.equal(paint.setLoadingPaint(slots,'#f1f1f1'),true);
    assert.equal(uploads.length,count);
    assert.equal(paint.countryUniforms.loadingLandColor.value.getHexString(),'f1f1f1');
    allowUpload=false;
    assert.equal(paint.setLoadingPaint([0],'#e0e0e0'),false);
    assert.deepEqual(visible(),[false,true,true]);
    paint.endLoadingPaint();
    assert.deepEqual(visible(),[true,false,true]);
    assert.equal(paint.countryUniforms.objectColors.value,canonical);
    assert.deepEqual(canonical.image.data,bytes);
    assert.equal(paint.countryUniforms.loadingCountry.value,false);
    paint.releaseLoadingPaint();
  }finally{paint.dispose();residency.dispose();}
});
