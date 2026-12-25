import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {deriveHistoricCoarseOnly,verifyHistoricCoarseOnlyPublication,historicCoarseProofSha256} from '../../../scripts/lib/globe-analytic-coarse-only-publication.mjs';
import {bundleHistoricRolePrograms} from '../../../scripts/lib/globe-analytic-vector-transport.mjs';
import {verifyHistoricRoleSemanticCoverage} from '../../../scripts/lib/globe-analytic-pages-identity.mjs';
import {createHistoricRoleProgramLoader} from '../../../src/rendering/analytic-vector-world-loader.js';
import {encodeVectorRoleProgram,decodeVectorRoleProgram,queryVectorWorld} from '../../../src/rendering/analytic-vector-world.js';
import {createGlobeCamera} from '../../../src/rendering/globe-camera.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),from='1924-01-01',middle='1924-07-01',to='1924-12-31',address={depth:-4,x:45,y:22},pins={sourceDigest:'a'.repeat(64),archiveSha256:'b'.repeat(64),physicalSha256:'c'.repeat(64),from,to};
const samples=[{kind:'face',face:0,faces:[]},{kind:'face',face:10,faces:[10]}];
const empty={nodes:[[0,0,0,0]],children:[],slabs:[],runs:[],samples:[samples[0]],maxDepth:0,maxRuns:0,maxSlabs:0};
const one={nodes:[[2,0,1,0]],children:[],slabs:[[0,1,0,1]],runs:[[1,1,1,0]],samples,maxDepth:0,maxRuns:1,maxSlabs:1};
const two={...one,nodes:[[2,0,2,0]],slabs:[[0,.5,0,1],[.5,1,1,1]],runs:[[1,1,1,0],[1,1,1,0]],maxSlabs:2};
function fixture(){
 const assets={},files=new Map();
 function add(p){const raw=Buffer.from(encodeVectorRoleProgram(p)),packed=gzipSync(raw,{level:6,mtime:0}),id=sha(packed),url='assets/data/analytic-source/role-program-'+id+'.bin.gz';assets[id]={url,sha256:id,decodedSha256:sha(raw),encoding:'gzip',decodedBytes:raw.length,compressedBytes:packed.length};files.set(url,packed);return id;}
 const a=add(one),b=add(two),e=add(empty),blank=[[from,to,e]];
 return {exact:{schema:1,...pins,roots:[{address,roles:{territory:[[from,'1924-06-30',a],[middle,to,b]],land:blank,water:blank,lake:blank}}],assets},files,a,b,e};
}
test('independent replay coalesces only equivalent, adjacent coarse epochs, retains semantics and rejects corrupt proof',()=>{
 const {exact,files,a,b}=fixture(),published=new Map(),readExact=a=>files.get(a.url);
 const {index,proof}=deriveHistoricCoarseOnly(exact,{readExact,emit:(p,b)=>published.set(p,b)});
 assert.notEqual(a,b); assert.equal(proof.byExact[a],proof.byExact[b]);assert.equal(Object.keys(index.assets).length,2);assert.equal(index.roots[0].roles.territory.length,1);assert.equal(index.roots[0].roles.territory[0][0],from);assert.equal(index.roots[0].roles.territory[0][1],to);
 assert.equal(verifyHistoricCoarseOnlyPublication(index,proof,readExact),true);
 const coarseId=proof.byExact[a],raw=gunzipSync(published.get(index.assets[coarseId].url));assert.deepEqual(decodeVectorRoleProgram(raw).metadata.samples,samples);
 const owners={histories:[[10,[{from,to:'1924-06-30',ids:['A']},{from:middle,to,ids:['B']}]]]},faces=new Map([[coarseId,[10]],[proof.byExact[Object.keys(exact.assets).find(k=>k!==a&&k!==b)],[]]]);
 assert.equal(verifyHistoricRoleSemanticCoverage(index,owners,faces,[],{}),true);
 assert.throws(()=>verifyHistoricRoleSemanticCoverage(index,{histories:[[10,[{from,to:'1924-06-30',ids:['A']}]]]},faces,[],{}),/coverage gap/);
 assert.throws(()=>verifyHistoricCoarseOnlyPublication(index,proof,()=>Buffer.from('wrong')),/derivation/);
 assert.throws(()=>verifyHistoricCoarseOnlyPublication(index,null,readExact),/derivation/);
 const bad=structuredClone(proof);bad.byExact[a]='f'.repeat(64);
 assert.throws(()=>verifyHistoricCoarseOnlyPublication({...index,coarseDerivationSha256:historicCoarseProofSha256(bad)},bad,readExact),/derivation/);
 const {coarseByExact:_,...packed}=bundleHistoricRolePrograms({...index,coarseByExact:Object.fromEntries(Object.keys(index.assets).map(id=>[id,id]))},{read:p=>published.get(p),emit:(p,b)=>published.set(p,b),remove:path=>published.delete(path)});
 assert.equal(verifyHistoricCoarseOnlyPublication(packed,proof,readExact),true);
 assert(!Object.hasOwn(packed.assets,b),'superseded exact asset does not enter publication');
});
test('coarse-only loader fails closed without explicit pins or eligible camera, reuses backward date bytes',async()=>{
 const {exact,files}=fixture(),pub=new Map(),{index}=deriveHistoricCoarseOnly(exact,{readExact:a=>files.get(a.url),emit:(p,b)=>pub.set(p,b)});
 const admitted={...pins,coarseOnly:true,coarseDerivationSha256:index.coarseDerivationSha256};let calls=0;
 const load=async a=>{calls++;return gunzipSync(pub.get(a.url));};
 assert.throws(()=>createHistoricRoleProgramLoader({index,pins,load}),/coarse-only identity/);
 const loader=createHistoricRoleProgramLoader({index,pins:admitted,load});
 const viewport={width:390,height:844},view={center:[15,12],bearing:0,pitch:0,roll:0},context={camera:createGlobeCamera({...view,zoom:1.2317863042840913},viewport),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3};
 const near={...context,camera:createGlobeCamera({...view,zoom:8},viewport)};
 await assert.rejects(loader.prepare(from,[address]),/zoom admission/);
 await assert.rejects(loader.prepare(from,[address],{coarse:true,context:near}),/zoom admission/);
 assert.throws(()=>loader.displayPlan(from,near),/zoom admission/);
 const a=await loader.prepare(from,[address],{coarse:true,context}),b=await loader.prepare(to,[address],{coarse:true,context});
 assert.equal(calls,2);assert.strictEqual(a,b);assert.strictEqual(await loader.prepare(from,[address],{coarse:true,context}),a);assert.equal(calls,2);
});
test('coarse-only derivation never merges explicit adjacent calendar windows',()=>{
 const {exact,files,a,b,e}=fixture(),windows=[{from,to:'1924-06-30'},{from:middle,to}];
 exact.windows=windows;
 for(const role of ['land','water','lake'])exact.roots[0].roles[role]=windows.map(w=>[w.from,w.to,e]);
 const {index,proof}=deriveHistoricCoarseOnly(exact,{readExact:a=>files.get(a.url)});
 assert.equal(index.roots[0].roles.territory.length,2);
 assert.deepEqual(index.roots[0].roles.territory.map(([from,to,id])=>({from,to,id})),windows.map(w=>({...w,id:proof.byExact[a]})));
 assert.equal(proof.byExact[a],proof.byExact[b]);
 assert.equal(verifyHistoricCoarseOnlyPublication(index,proof,a=>files.get(a.url)),true);
});
test('coarse-only frame never admits inadequate camera coverage and physical pick remains exact RPC',async()=>{
 const {prepareHistoricPrecompiledFrame}=await import('../../../src/rendering/analytic-viewer-source.js');
 const viewport={width:390,height:844},view={center:[15,12],bearing:0,pitch:0,roll:0},context={...pins,day:from,camera:createGlobeCamera({...view,zoom:1.2317863042840913},viewport),viewportWidth:390,viewportHeight:844,width:1170,height:2532,dpr:3};
 const near={...context,camera:createGlobeCamera({...view,zoom:8},viewport)};
 let rpc=0;const frame=await prepareHistoricPrecompiledFrame({c:context,poseKey:'x',physicalSession:{paletteReader:{frame:()=>({palette:{}})},rpc:{request:async(method,arg)=>{rpc++;assert.equal(method,'globe.physical-pick');return {result:arg.coordinate};}},key:'p'},loader:{displayPlan:()=>({addresses:[address],coarse:true,coarseOnly:true,global:true}),prepare:async(day,addresses,opts)=>{assert.equal(opts.context,context);return {};}},ownerResolver:{resolve:()=>new Map()},normalize:ids=>ids,check:()=>{}});
 assert.equal(frame.gpuAtlas.atlas.covers(context),true);
 assert.equal(frame.gpuAtlas.atlas.covers(near),false);assert.equal(frame.gpuAtlas.atlas.coversGeometry(near),false);
 assert.deepEqual(await frame.physical.pick([15,12]),[15,12]);assert.equal(rpc,1);
});
test('bounded private preview handoff persists exact CAS outside artifact and refuses deployment, corrupt/missing bytes',async()=>{
 const {mkdtempSync,rmSync,existsSync,writeFileSync,readdirSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {previewCoarseProofPath,previewCoarseAllowed,retainPreviewCoarseProof,openPreviewCoarseProof,removePreviewCoarseProof,rejectPreviewOnlyDeployment}=await import('../../../scripts/lib/globe-analytic-coarse-preview-spool.mjs');
 const dir=mkdtempSync(join(tmpdir(),'pando-coarse-preview-test-'));
 try{
  const root=join(dir,'source'),stage=join(dir,'public'),manifest=join(dir,'evidence.json'),path=previewCoarseProofPath({root,stage,manifest});
  assert.throws(()=>previewCoarseProofPath({root,stage,manifest:join(stage,'proof')}),/private historical/);
  const env={ANALYTIC_PREVIEW:'1',PANDOLAB_ANALYTIC_ONLY:'1',GITHUB_REF:'refs/heads/work/test'};
  assert(previewCoarseAllowed(env));assert(!previewCoarseAllowed({...env,GITHUB_REF:'refs/heads/main'}));assert(!previewCoarseAllowed(env,'main'));assert(!previewCoarseAllowed({...env,ANALYTIC_PREVIEW:'0'}));
  const {exact,files}=fixture(),{index,proof}=deriveHistoricCoarseOnly(exact,{readExact:a=>files.get(a.url)});
  assert.throws(()=>retainPreviewCoarseProof(path,proof,a=>files.get(a.url),{limit:1}),/oversized private/);assert(!existsSync(path));
  const receipt=retainPreviewCoarseProof(path,proof,a=>files.get(a.url));
  assert.equal(receipt.sha256,index.coarseDerivationSha256);assert.equal(readdirSync(path).length,receipt.files+1);assert(!existsSync(stage));
  assert.throws(()=>retainPreviewCoarseProof(path,proof,a=>files.get(a.url)),/private historical/);
  assert.throws(()=>rejectPreviewOnlyDeployment({historicCoarseOnlyPreview:receipt}),/cannot be deployed/);
  assert.throws(()=>rejectPreviewOnlyDeployment({deploymentIdentity:{historicCoarseOnlyPreview:receipt.sha256}}),/cannot be deployed/);
  const reader=openPreviewCoarseProof(path,receipt);assert(verifyHistoricCoarseOnlyPublication(index,reader.proof,reader.readExact));
  const victim=Object.values(exact.assets)[0];writeFileSync(join(path,victim.sha256+'.gz'),Buffer.alloc(victim.compressedBytes));
  assert.throws(()=>verifyHistoricCoarseOnlyPublication(index,reader.proof,reader.readExact),/private historical/);
  removePreviewCoarseProof(path);assert(!existsSync(path));assert.throws(()=>openPreviewCoarseProof(path,receipt));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('private verification consumer cleans handoff on success, rejected derivation, and exception',async()=>{
 const {mkdtempSync,rmSync,existsSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {retainPreviewCoarseProof,consumePreviewCoarseProof}=await import('../../../scripts/lib/globe-analytic-coarse-preview-spool.mjs');
 const dir=mkdtempSync(join(tmpdir(),'pando-coarse-consume-')),path=join(dir,'proof');
 try{
  const {exact,files}=fixture(),{index,proof}=deriveHistoricCoarseOnly(exact,{readExact:a=>files.get(a.url)});
  let receipt=retainPreviewCoarseProof(path,proof,a=>files.get(a.url));
  assert(consumePreviewCoarseProof(path,receipt,p=>verifyHistoricCoarseOnlyPublication(index,p.proof,p.readExact)));assert(!existsSync(path));
  receipt=retainPreviewCoarseProof(path,proof,a=>files.get(a.url));
  assert.throws(()=>consumePreviewCoarseProof(path,receipt,()=>{throw Error('gate failure');}),/gate failure/);assert(!existsSync(path));
  receipt=retainPreviewCoarseProof(path,proof,a=>files.get(a.url));
  assert.throws(()=>consumePreviewCoarseProof(path,{...receipt,sha256:'0'.repeat(64)},()=>false),/private historical/);assert(!existsSync(path));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
