import test from 'node:test';
import assert from 'node:assert/strict';
import {createVectorStrokeGpuPlan} from '../../../src/rendering/three-analytic-vector-strokes.js';
test('stroke cells crossing the unit horizon appear again when the camera moves',async()=>{
 const THREE=await import('three');
 const frame={eye:[0,0,3],right:[1,0,0],up:[0,1,0],forward:[0,0,-1],focal:600,center:[400,400]};
 const edge=(z)=>[Math.sqrt(1-z*z),0,z];
 const a=edge(.2),b=edge(.33);
 const cell={key:'limb',bounds:[b[0],0,a[2],a[0],0,b[2]],rows:Float32Array.of(...a,...b,1,0,1)};
 const plan=createVectorStrokeGpuPlan(THREE,{cells:[cell]},{});
 const show=x=>{
  plan.prepare({camera:{frame:{...frame,eye:[x,0,3]}},viewportWidth:800,viewportHeight:800});
  return plan.submittedSegments;
 };
 assert.equal(show(0),0);
 assert.equal(show(.000001),0);
 assert.equal(show(.02),1,'one front-facing endpoint requires the whole chord');
 assert.equal(show(0),0);
 plan.dispose();
});
test('retained stroke cells reuse indexed quads and never rebuild for unchanged paint',()=>{
 let disposed=0;class Scene{constructor(){this.rows=[]}add(m){this.rows.push(m)}remove(m){this.rows=this.rows.filter(x=>x!==m)}}class Geometry{constructor(){this.attributes={}}setAttribute(k,v){this.attributes[k]=v}setIndex(v){this.index=v}dispose(){disposed++}}class Attribute{constructor(array,itemSize){Object.assign(this,{array,itemSize})}}class Buffer{constructor(array,stride){Object.assign(this,{array,stride})}}class Interleaved{constructor(data,itemSize,offset){Object.assign(this,{data,itemSize,offset})}}class Mat{dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}
 const THREE={Scene,ShaderMaterial:Mat,InstancedBufferGeometry:Geometry,InstancedInterleavedBuffer:Buffer,BufferAttribute:Attribute,InterleavedBufferAttribute:Interleaved,Mesh,CustomBlending:1,MaxEquation:2,OneFactor:3};
 const source={cells:[{key:'test',rows:Float32Array.from([1,0,0,0,1,0,1,2,0]),bounds:[0,0,0,1,1,1]}],bytes:36};
 const uniforms={ownerMeta:{},physicalMeta:{}},plan=createVectorStrokeGpuPlan(THREE,source,uniforms),owner=Uint8Array.from([0,0,0,0,1,0,0,0,2,0,0,0]),physical=new Uint8Array(12);
 const first=plan.scene.rows[0].geometry;
 assert.equal(first.attributes.position.array.length/3,4);assert.equal(first.index.array.length,6);assert.equal(first.instanceCount,1);
 assert.equal(plan.scene.rows[0].geometry,first);assert.equal(disposed,0);
 // The lake visibility palette can change with zoom without changing any
 // political/shoreline stroke. It must not discard their GPU allocations.
 const zoomPhysical=physical.slice();zoomPhysical[4]=9;
 uniforms.physicalMeta.value=zoomPhysical;
 assert.equal(plan.scene.rows[0].geometry,first);assert.equal(disposed,0);
 const next=owner.slice();next[8]=1;uniforms.ownerMeta.value=next;assert.equal(plan.scene.rows[0].geometry,first);plan.dispose();assert.equal(disposed,1);
 // Same cell, moved order, one changed endpoint. Verify the actual update ranges.
 const shared=new WeakMap(),arena={},pair=source.cells[0].rows;
 const make=(a,b)=>createVectorStrokeGpuPlan(THREE,{bytes:72,cells:[{...source.cells[0],rows:Float32Array.from([...a,...b])}]},uniforms,shared,Infinity,arena);
 const second=pair.slice();second[6]=3;
 const old=make(pair,second),draw={render(scene){for(const m of scene.rows)if(m.visible)m.onBeforeRender();}};
 old.upload(draw);const g=old.scene.rows[0].geometry,ranges=[];
 g.attributes.startPoint.data.addUpdateRange=(start,n)=>ranges.push([start,n]);
 const moved=second.slice();moved[0]=.75;
 const fresh=make(moved,pair);
 fresh.upload(draw);
 assert.strictEqual(fresh.scene.rows[0].geometry,g);assert.deepEqual(ranges,[[9,1]]);
 assert.equal(fresh.geometryUploadBytes,4);assert.equal(g.attributes.startPoint.data.array[9],.75);
 old.upload(draw);assert.equal(g.attributes.startPoint.data.array[9],second[0]);
 fresh.dispose();old.dispose();
 const hydroSource={...source,cells:[...source.cells,{key:'water',hydro:true,rows:Float32Array.from([1,0,0,0,1,0,1,2,3]),bounds:[0,0,0,1,1,1]}]};
 const resident=createVectorStrokeGpuPlan(THREE,hydroSource,uniforms);
 const initial=resident.scene.rows.slice();
 assert.equal(initial.length,2);assert.notEqual(initial[0].geometry.index,initial[1].geometry.index);assert.notEqual(initial[0].geometry.attributes.position,initial[1].geometry.attributes.position);initial.forEach(m=>m.onBeforeRender());assert.equal(resident.geometryUploads,2);
 for(const palette of [zoomPhysical,physical,zoomPhysical,physical]){
  uniforms.physicalMeta.value=palette;assert.deepEqual(resident.scene.rows,initial);
  initial.forEach(m=>m.onBeforeRender());
 }
 assert.equal(resident.geometryUploads,2);assert.equal(resident.geometryUploadBytes,72);resident.dispose();
});

test('inactive hydro role is not submitted and warm buffers are retained on zoom',async()=>{
 const {createGlobeCamera}=await import('../../../src/rendering/globe-camera.js');
 let disposed=0;class Scene{constructor(){this.rows=[]}add(m){this.rows.push(m)}remove(m){this.rows=this.rows.filter(x=>x!==m)}}class Geometry{constructor(){this.attributes={}}setAttribute(k,v){this.attributes[k]=v}setIndex(v){this.index=v}dispose(){disposed++}}class Attribute{constructor(array,itemSize){Object.assign(this,{array,itemSize})}}class Buffer extends Attribute{}class Interleaved{constructor(data,itemSize,offset){Object.assign(this,{data,itemSize,offset})}}class Mat{dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material})}}
 const THREE={Scene,ShaderMaterial:Mat,InstancedBufferGeometry:Geometry,InstancedInterleavedBuffer:Buffer,BufferAttribute:Attribute,InterleavedBufferAttribute:Interleaved,Mesh,CustomBlending:1,MaxEquation:2,OneFactor:3};
 const cell=(key,role)=>({key,hydro:true,hydroRole:role,rows:Float32Array.from([1,0,0,.9999,.01,0,1,2,role]),bounds:[.9998,-.001,-.001,1.001,.011,.001]});
 const source={cells:[cell('0:0:1',2),cell('0:0:2',3)]};
 const uniforms={vectorLayers:{value:3}},plan=createVectorStrokeGpuPlan(THREE,source,uniforms);
 const initial=plan.scene.rows.slice();
 const c={camera:createGlobeCamera({center:[0,0],zoom:1.23},{width:390,height:844}),viewportWidth:390,viewportHeight:844};
 const render=()=>plan.scene.rows.filter(m=>m.visible).forEach(m=>m.onBeforeRender());
 plan.prepare(c,{warm:true});assert.equal(plan.submittedCells,2);assert.equal(plan.submittedSegments,2);render();assert.equal(plan.geometryUploads,2);
 plan.prepare(c);assert.equal(plan.submittedCells,1);assert.equal(plan.submittedSegments,1);assert.deepEqual(initial.map(m=>m.visible),[true,false]);render();
 let visibilityWrites=0;for(const mesh of initial){let value=mesh.visible;Object.defineProperty(mesh,'visible',{get:()=>value,set:v=>{visibilityWrites++;value=v;},configurable:true});}
 plan.prepare({...c});assert.equal(visibilityWrites,0,'identical pose and hydro layers must not cull/write every stroke cell again');
 const move=lon=>plan.prepare({...c,camera:createGlobeCamera({center:[lon,0],zoom:1.23},{width:390,height:844})});
 move(.001);assert.equal(visibilityWrites,0,'a small pan inside the certified range keeps the same cells');
 move(175);assert.equal(plan.submittedCells,0);
 move(0);assert.equal(plan.submittedCells,1);
 visibilityWrites=0;
 plan.prepare({...c,viewportWidth:391});assert(visibilityWrites>0);
 uniforms.vectorLayers.value=4;plan.prepare(c);assert.equal(plan.submittedCells,2);assert.deepEqual(initial.map(m=>m.visible),[true,true]);render();
 uniforms.vectorLayers.value=2;plan.prepare(c);assert.equal(plan.submittedCells,0);
 assert.deepEqual(plan.scene.rows,initial);assert.equal(plan.geometryUploads,2);assert.equal(plan.geometryUploadBytes,72);assert.equal(disposed,0);plan.dispose();
 const small=createVectorStrokeGpuPlan(THREE,source,uniforms,new WeakMap(),36);
 const draw=()=>small.scene.rows.filter(m=>m.visible).forEach(m=>m.onBeforeRender());
 uniforms.vectorLayers.value=4;small.prepare(c);draw();
 uniforms.vectorLayers.value=3;small.prepare(c);draw();
 assert.equal(small.evictedBytes,36);assert.equal(small.geometryUploads,2);
 uniforms.vectorLayers.value=4;small.prepare(c);draw();
 assert.equal(small.geometryUploads,3);assert.equal(small.geometryUploadBytes,108);
 small.dispose();

 // A stable pose must react to ownership edits, even if the texture and
 // geometry stay allocated. A coast remains visible in the same cell.
 const {createVectorStrokeBuilder}=await import('../../../src/rendering/analytic-vector-stroke-rows.js');
 const builder=createVectorStrokeBuilder({rootCols:90,rootRows:45},{maxBytes:72});
 const segment=(a,b,role)=>[45,22.5,45.01,22.5,a,b,role,0];
 builder.visit(2025,Float64Array.of(...segment(1,2,1),...segment(1,0,1),...segment(1,2,0)));
 const packed=builder.finish({counts:[]});
 assert.equal(packed.segments,2);
 const meta={version:1,image:{data:Uint8Array.of(0,0,0,0,1,0,0,0,1,0,0,0)}};
 uniforms.ownerMeta={value:meta};
 const mixed=createVectorStrokeGpuPlan(THREE,packed,uniforms);
 mixed.prepare(c);assert.equal(mixed.submittedSegments,1);
 meta.image.data[9]=1;meta.version++;
 mixed.prepare(c);assert.equal(mixed.submittedSegments,2);
 uniforms.bordersEnabled={value:0};
 mixed.prepare(c);assert.equal(mixed.submittedCells,0);
 uniforms.enabledStrokeRoles={value:2};
 mixed.prepare(c);assert.equal(mixed.submittedSegments,2);
 // Even with identical displayed owners, an exact selected membership
 // transition must survive suffix culling (including a role-only change).
 meta.image.data[9]=0;meta.version++;
 const roleTexture={version:1,image:{data:new Float32Array(12)}};
 uniforms.ownerRoles={value:roleTexture};
 mixed.prepare(c);assert.equal(mixed.submittedSegments,1);
 roleTexture.image.data[4]=1;roleTexture.version++;
 mixed.prepare(c);assert.equal(mixed.submittedSegments,2);
 roleTexture.image.data[8]=1;roleTexture.version++;
 mixed.prepare(c);assert.equal(mixed.submittedSegments,1);
 mixed.dispose();
});
