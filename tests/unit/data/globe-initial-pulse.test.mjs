import assert from 'node:assert/strict';
import test from 'node:test';
import {INITIAL_GLOBE_PULSE_MS,initialGlobeLandColor,nextInitialGlobePulse} from '../../../src/rendering/three-globe-initial-preview.js';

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
test('startup pulse slows after stalls without skipping shades or catching up',()=>{
  const gray=frame=>parseInt(frame.color.slice(1,3),16);
  let frame=nextInitialGlobePulse(null,500);
  for(let i=1;i<=130;i++){
    frame=nextInitialGlobePulse(frame,500+i*20);
    assert.equal(frame.color,initialGlobeLandColor(i*20));
  }
  const levels=new Set();
  for(let i=0;i<80;i++){
    const next=nextInitialGlobePulse(frame,frame.time+400);
    assert.ok(Math.abs(gray(next)-gray(frame))<=1);
    levels.add(gray(next));
    frame=next;
  }
  assert.equal(levels.size,18);
  const resumed=nextInitialGlobePulse(frame,frame.time+16);
  assert.equal(resumed.color,initialGlobeLandColor(frame.phase+16));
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
    countryCount:3,hydroCount:1,borderOwners:[[1,0,1],[2,1,2],[0,2]],maxPointTextureSize:32,
    readPalette:()=>({defaultLand:'#f1f1f1',ocean:'#ffffff'})});
  try{
    paint.setCountryPaint([[0,{color:'#ff0000',visible:true}],[1,{color:'#00ff00',visible:false}],[2,{color:'#0000ff',visible:true}]]);
    assert.equal(paint.flush(),true);
    const styles=Array.from({length:5},()=>({width:2,alpha:1}));
    const border=paint.borderUniforms.borderVisibility.value.image.data;
    paint.setBorderRoles(new Map([[0,4],[1,2]]),styles);
    assert.deepEqual([...border],[6,4,0]);
    paint.setBorderRoles(new Map([[0,4]]),[]);
    assert.deepEqual([...border],[1,2,0]);
    paint.setBorderChanges([0,4]);
    paint.setBorderRoles(new Map(),styles);
    assert.deepEqual([...border],[0,1,0]);
    paint.setBorderChanges();
    paint.setBorderVisibility(false);
    paint.setBorderRoles(new Map([[2,2]]),styles);
    assert.deepEqual([...border],[0,4,4]);
    paint.setBorderRoles(new Map(),styles);
    paint.setBorderVisibility(true);
    assert.deepEqual([...border],[1,2,0]);
    paint.flush();
    const canonical=paint.countryUniforms.objectColors.value;
    paint.setCountryPaint([[0,{color:'#7488a1',visible:true,ownerId:'B',stripeColor:'#525252'}]]);
    assert.ok(paint.flush());
    assert.equal(border[0],2);
    assert.equal(paint.countryUniforms.occupationColors.value.image.data[3],255);
    assert.ok(canonical.image.data[3]<canonical.image.data[11]);
    paint.setCountryPaint([[0,{color:'#ff0000',visible:true}]]);
    assert.ok(paint.flush());
    assert.equal(border[0],1);
    assert.equal(paint.countryUniforms.occupationColors.value.image.data[3],0);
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
