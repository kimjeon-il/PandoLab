import test from'node:test';import assert from'node:assert/strict';import {createHash}from'node:crypto';
import{encodeVectorRoleProgram,decodeVectorRoleProgram,mergeVectorRolePrograms,queryVectorWorld}from'../../../src/rendering/analytic-vector-world.js';
import{createHistoricRoleProgramLoader,createHistoricRoleOwnerResolver}from'../../../src/rendering/analytic-vector-world-loader.js';
import{buildVectorPointCertificates}from'../../../src/rendering/analytic-vector-certificates.js';
import{extractVectorStrokeRows}from'../../../src/rendering/analytic-vector-stroke-rows.js';import{requestVectorStrokeCells}from'../../../src/rendering/analytic-vector-stroke-client.js';
import{createGlobeCamera}from'../../../src/rendering/globe-camera.js';
import{composeAtlasPalette,composeAtlasOwnerMeta}from'../../../src/rendering/analytic-viewer-frame-adapter.js';
import{createThreeAnalyticWorldAtlasSurface}from'../../../src/rendering/three-analytic-world-atlas-surface.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),from='1924-12-31',to='2026-12-25',pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64)},windows=[{from,to:from},{from:to,to}],address={depth:-4,x:45,y:22},roles=['territory','land','water','lake'];
const uniform=face=>({nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[{kind:'face',face,faces:face?[face]:[]}],maxDepth:0,maxSlabs:0,maxRuns:0});
const divided=(f,cut)=>({nodes:[[2,0,1,0]],children:[],slabs:[[0,1,0,2]],runs:[[cut,cut,1,0],[1,1,0,0]],samples:[{kind:'face',face:0,faces:[]},{kind:'face',face:f,faces:[f]}],maxDepth:0,maxSlabs:1,maxRuns:2});
function fixture(){
 const raw=new Map(),assets={};function add(pack){const bytes=encodeVectorRoleProgram(pack),id=sha(bytes);raw.set(id,bytes);assets[id]={sha256:id,decodedSha256:id,encoding:'gzip',url:'assets/data/analytic-source/role-program-'+id+'.bin.gz',decodedBytes:bytes.byteLength,compressedBytes:bytes.byteLength};return id;}
 const empty=add(uniform(0)),old=add(divided(11,.25)),modern=add(divided(22,.75)),land=add(uniform(1)),water=add(uniform(2)),lake=add(uniform(3)),epoch=(a,b)=>[[from,from,a],[to,to,b]];
 const roots=Array.from({length:4050},(_,i)=>({address:{depth:-4,x:i%90,y:Math.floor(i/90)},roles:{territory:i===address.y*90+address.x?epoch(old,modern):epoch(empty,empty),land:epoch(land,land),water:epoch(water,water),lake:epoch(lake,lake)}}));
 const index={schema:1,...pins,from,to,windows,roots,assets,coarseTolerance:.025,coarseByExact:Object.fromEntries(Object.keys(assets).map(id=>[id,id]))};
 const owner={schema:1,...pins,from,to,windows,histories:[[11,[{from,to:from,ids:['OLD']}]], [22,[{from:to,to,ids:['NEW']}]]]};
 const names=day=>({water:{2:{id:day===from?'water:old':'water:new'}},lake:{3:{id:'lake'}}}),oracle=day=>mergeVectorRolePrograms(roots.map(r=>({address:r.address,roles:Object.fromEntries(roles.map(k=>[k,decodeVectorRoleProgram(raw.get(r.roles[k][day===from?0:1][2]))]))})),{physicalNames:names(day)});
 return {index,raw,owner,names,oracle};
}
const ctx={camera:createGlobeCamera({center:[2,0],zoom:1.2317863042840913},{width:64,height:64}),width:64,height:64,viewportWidth:64,viewportHeight:64,dpr:1,style:{backgroundRGBA:[255,255,255,255],borders:true,water:new Map(),strokeStyles:{country:{rgba:[0,0,0,255],width:1,alpha:1}}}};
function compare(world,oracle){
 for(let i=0;i<71;i++)for(let j=0;j<71;j++){const x=4*address.x-180+4*(i+.5)/71,y=4*address.y-90+4*(j+.5)/71;assert.deepEqual(queryVectorWorld(world,x,y),queryVectorWorld(oracle,x,y));}
 const a=world.certificate,b=buildVectorPointCertificates(oracle,8);
 for(let i=0;i<a.slots.length;i++){const x=a.slots[i],y=b.slots[i];if(x<0||y<0)assert.equal(x,y);else assert.deepEqual((i%4===0?world.territory:world.physical)[x],(i%4===0?oracle.territory:oracle.physical)[y]);}
 const x=extractVectorStrokeRows(world),y=extractVectorStrokeRows(oracle),normalize=(r,w)=>{const out=[];for(let i=0;i<r.segments.length;i+=8){const a=Array.from(r.segments.subarray(i,i+8)),dict=a[6]===0?w.territory:w.physical;out.push(JSON.stringify([...a.slice(0,4),dict[a[4]],dict[a[5]],...a.slice(6)]));}return out.sort();};assert.deepEqual(normalize(x,world),normalize(y,oracle));
}
test('global direct paged roles use authenticated program identity, old roots and exact certificates/strokes/picks',async()=>{
 const f=fixture(),calls=[];const loader=createHistoricRoleProgramLoader({index:f.index,pins:{...pins,windows},planBytes:48*1024*1024,pagedBudget:24*1024*1024,cacheBytes:24*1024*1024,load:async a=>{calls.push(a.sha256);return f.raw.get(a.sha256);}});
 const plan=loader.displayPlan(to,ctx);assert(plan.global&&plan.coarse);const resolver=createHistoricRoleOwnerResolver(f.owner,{...pins,from,to,windows}),one=await loader.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});assert(one.pagedRows);assert.equal(one.rows,undefined);assert.equal(loader.stats().bytes,0);compare(one,f.oracle(to));assert.deepEqual([...resolver.resolve(one,to)],[[22,['NEW']]]);
 const initial=loader.stats().paged,callCount=calls.length,two=await loader.prepare(from,plan.addresses,{coarse:true,physicalNames:f.names(from)});assert(two.pagedRows);assert.equal(two.pagedRows.arenaId,one.pagedRows.arenaId);assert.equal(calls.length,callCount+2,'old territorial program and changed water identity require decode');
 assert.equal(loader.stats().paged.pages,initial.pages);assert.equal(loader.stats().paged.usedRows-initial.usedRows,5);compare(two,f.oracle(from));compare(one,f.oracle(to));assert.deepEqual([...resolver.resolve(two,from)],[[11,['OLD']]]);
 const beforePages=two.pagedRows.pages.map(p=>p.byteLength),worker={terminate(){},postMessage(data,transfer){const moved=structuredClone(data,{transfer});assert.deepEqual(extractVectorStrokeRows(moved.world),extractVectorStrokeRows(two));this.onmessage({data:{status:'ready',result:{done:true}}});}};assert.deepEqual(await requestVectorStrokeCells(two,{}, {createWorker:()=>worker}).promise,{done:true});assert.deepEqual(two.pagedRows.pages.map(p=>p.byteLength),beforePages);
 const back=await loader.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});assert.strictEqual(back,one);assert.equal(loader.stats().bytes,0);
 const fallback=createHistoricRoleProgramLoader({index:f.index,pins:{...pins,windows},planBytes:48*1024*1024,pagedBudget:1,load:async a=>f.raw.get(a.sha256)}),flat=await fallback.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});assert(flat.rows instanceof Float32Array);assert(!flat.pagedRows);fallback.clear();loader.clear();
});
test('paged Three surface uploads raw CPU pages without merged CPU texture; backward only root changes',async()=>{
 const f=fixture(),loader=createHistoricRoleProgramLoader({index:f.index,pins:{...pins,windows},planBytes:48*1024*1024,pagedBudget:24*1024*1024,load:async a=>f.raw.get(a.sha256)}),plan=loader.displayPlan(to,ctx),resolver=createHistoricRoleOwnerResolver(f.owner,{...pins,from,to,windows});
 class V{constructor(...v){this.set(...v);}set(...v){this.v=v;this.x=v[0];this.y=v[1];}}class Geo{setAttribute(){}dispose(){}}class Mat{constructor(v){Object.assign(this,v);}dispose(){}}class Mesh{constructor(geometry,material){Object.assign(this,{geometry,material});}}class Tex{constructor(data,width,height,format,type){this.image={data,width,height};this.type=type;this.source={dataReady:true};}dispose(){this.disposed=true;}}
 const THREE={Vector2:V,Vector3:V,Vector4:V,BufferGeometry:Geo,BufferAttribute:class{},ShaderMaterial:Mat,Mesh,DataTexture:Tex,RGBAFormat:1,UnsignedByteType:2,FloatType:4,NearestFilter:3,NoColorSpace:'none',SRGBColorSpace:'srgb'};
 let failAt=0,copies=0;const renderer={getContext:()=>({NO_ERROR:0,isContextLost:()=>false,getError:()=>0}),initTexture(t){t.gpu=t.image.data?.slice()??new Float32Array(t.image.width*t.image.height*4);},copyTextureToTexture(src,dst,_,p){copies++;if(failAt===copies)throw Error('injected paged GL failure');for(let i=0;i<src.image.height;i++)dst.gpu.set(src.image.data.subarray(i*src.image.width*4,(i+1)*src.image.width*4),((p.y+i)*dst.image.width+p.x)*4);}};
 const scene={add(){},remove(){}},s=createThreeAnalyticWorldAtlasSurface(THREE,{renderer,scene,maxTextureSize:2048,vectorCacheBytes:24*1024*1024,enableDirectStrokes:false});
 const context=day=>({...ctx,style:{...ctx.style,country:new Map([['OLD',{visible:true,rgba:[120,50,20,255]}],['NEW',{visible:true,rgba:[20,120,50,255]}]]),water:new Map([['water:old',{visible:day===from,rgba:[0,0,255,255]}],['water:new',{visible:day===to,rgba:[0,0,255,255]}],['lake',{visible:false,builtin:true,rgba:[0,0,255,255]}]]),landRGBA:[100,255,0,255],oceanRGBA:[0,100,255,255]}});
 async function frame(day){const atlas=await loader.prepare(day,plan.addresses,{coarse:true,physicalNames:f.names(day)}),histories=resolver.resolve(atlas,day),c=context(day);return[{atlas,histories,palette:composeAtlasPalette(atlas,histories,c.style),ownerMeta:composeAtlasOwnerMeta(atlas,histories,c.style)},c];}
 const a=await frame(to),b=await frame(from);s.present(...a);const st=s.stats().pagedVector,tex=s.mesh.material.uniforms.vectorTable.value,rootTex=s.mesh.material.uniforms.rootTable.value,root=Float32Array.from(rootTex.gpu);assert.equal(tex.image.data,null);assert.equal(tex.source.dataReady,false);assert.equal(st.usedRows,a[0].atlas.pagedRows.usedRows);
 failAt=copies+3;assert.throws(()=>s.present(...b),/injected paged GL failure/);failAt=0;assert.deepEqual(rootTex.gpu,root);
 s.present(...b);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,tex);assert.strictEqual(s.mesh.material.uniforms.rootTable.value,rootTex);const mid=s.stats().pagedVector;assert(mid.usedRows>st.usedRows);
 s.present(...a);assert.strictEqual(s.mesh.material.uniforms.vectorTable.value,tex);assert.equal(s.stats().pagedVector.usedRows,mid.usedRows);assert.deepEqual(rootTex.gpu,root);s.dispose();loader.clear();
});

test('paged admission reuses invariant programs and accepts bounded true geometry epochs with actual physical bindings',async()=>{
 const f=fixture(),modernFrom='2026-01-01',mid='2026-07-01',before='2026-06-30',windows=[{from,to:from},{from:modernFrom,to}],index=f.index;
 index.windows=windows;for(const root of index.roots)for(const role of roles)root.roles[role][1][0]=modernFrom;
 const r=index.roots.find(r=>r.address.x===address.x&&r.address.y===address.y),id=r.roles.territory[1][2],alias='f'.repeat(64);
 index.assets[alias]={...index.assets[id],sha256:alias,url:'assets/data/analytic-source/role-program-'+alias+'.bin.gz'};index.coarseByExact[alias]=id;
 r.roles.territory.splice(1,1,[modernFrom,before,id],[mid,to,alias]);
 const physicalManifest={palette:{oldW:{2:{id:'water:old'}},newW:{2:{id:'water:new'}},lake:{3:{id:'lake'}}},frames:[{from,to:'2025-12-31',palette:{water:'oldW',lake:'lake'}},{from:modernFrom,to:before,palette:{water:'newW',lake:'lake'}},{from:mid,to,palette:{water:'newW',lake:'lake'}}]};
 const opts={index,pins:{...pins,windows},planBytes:48*1024*1024,pagedBudget:24*1024*1024,pagedPhysicalManifest:physicalManifest,load:async a=>f.raw.get(a.sha256)},loader=createHistoricRoleProgramLoader(opts),plan=loader.displayPlan(to,ctx);
 const a=await loader.prepare(modernFrom,plan.addresses,{coarse:true,physicalNames:f.names(to)}),b=await loader.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});
 assert(a.pagedRows);assert.strictEqual(a,b,'owner/name-only dates share admitted geometry/certificate');const historic=await loader.prepare(from,plan.addresses,{coarse:true,physicalNames:f.names(from)});assert(historic.pagedRows);assert.strictEqual(a.pagedRows.arenaId,historic.pagedRows.arenaId);loader.clear();
 // Same covered interval, but a real changed coarse program in the second
 // half. Admit both dates when every program/physical binding fits.
 index.coarseByExact[alias]=r.roles.territory[0][2];const multi=createHistoricRoleProgramLoader(opts),m1=await multi.prepare(modernFrom,plan.addresses,{coarse:true,physicalNames:f.names(to)}),m2=await multi.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});
 assert(m1.pagedRows&&m2.pagedRows);assert.strictEqual(m1.pagedRows.arenaId,m2.pagedRows.arenaId);assert.notDeepEqual(m1.pagedRows.roots,m2.pagedRows.roots);
 const old=await multi.prepare(from,plan.addresses,{coarse:true,physicalNames:f.names(from)});assert(old.pagedRows);assert.strictEqual(old.pagedRows.arenaId,m1.pagedRows.arenaId);multi.clear();
 const fallback=createHistoricRoleProgramLoader({...opts,pagedBudget:1}),flat=await fallback.prepare(to,plan.addresses,{coarse:true,physicalNames:f.names(to)});assert(flat.rows instanceof Float32Array);assert(!flat.pagedRows);fallback.clear();
});

test('fragmented root-table transitions use bounded copy count rather than hundreds of tiny GL calls',async()=>{
 const {planPagedRootUploads}=await import('../../../src/rendering/three-analytic-paged-vector.js'),old=new Float32Array(4096*4),next=old.slice();
 for(let i=0;i<1000;i+=2)next[i*4]=i+1;
 assert.deepEqual(planPagedRootUploads(old,next),[[0,4096]]);
 next.fill(0);next[4]=12;assert.deepEqual(planPagedRootUploads(old,next),[[1,1]]);
 assert.deepEqual(planPagedRootUploads(old,old),[]);
});
