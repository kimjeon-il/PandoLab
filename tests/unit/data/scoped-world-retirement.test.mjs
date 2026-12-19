import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const api=await import('../../../tools/build/build-scoped-world-retirement.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return{};throw e;});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const box=(x,y=0)=>[[[x,y],[x+1,y],[x+1,y+1],[x,y+1],[x,y]]];
function fixture(){const codes=['KAZ','KAB','COL','BJN','SER','VNM','PHL','CHN','TWN','PGA','GAB','UMI'];const before={type:'FeatureCollection',features:codes.map((id,i)=>({type:'Feature',id,properties:{name:id,keep:'licensed'},geometry:{type:'MultiPolygon',coordinates:[box(i*3)]}}))};const additions=Object.fromEntries(['VNM','PHL','CHN','TWN'].map((c,i)=>[c,Array.from({length:[4,4,1,1][i]},(_,j)=>box(60+i*10+j*2))]));const by=new Map(before.features.map(f=>[f.id,f]));const candidates=Object.fromEntries(['KAZ','COL','VNM','PHL','CHN','TWN'].map(id=>[id,{beforeSha256:hash(by.get(id).geometry),geometry:{type:'MultiPolygon',coordinates:[...by.get(id).geometry.coordinates,...(id==='KAZ'?by.get('KAB').geometry.coordinates:id==='COL'?[...by.get('BJN').geometry.coordinates,...by.get('SER').geometry.coordinates]:additions[id])]}}]));return{before,candidates,additions};}
test('scoped retirement preserves unrelated features and applies exact selected additions',()=>{assert.equal(typeof api.patchWorldRetirementLayer,'function');const f=fixture(),out=api.patchWorldRetirementLayer(f);assert.deepEqual(out.features.map(f=>f.id),['KAZ','COL','VNM','PHL','CHN','TWN','GAB','UMI']);assert.deepEqual(out.features.at(-2),f.before.features.at(-2));assert.deepEqual(out.features.at(-1),f.before.features.at(-1));assert.deepEqual(out.features[0].properties,f.before.features[0].properties);});
test('retires the three current identities and carries their two existing Colombian components forward',()=>{
 const {before,candidates}=fixture();
 const output=api.patchWorldRetirementLayer({before,candidates:{COL:candidates.COL},additions:{},kind:'existing-colombian-territories'});
 assert.deepEqual(output.features.map(f=>f.id),before.features.filter(f=>!['BJN','SER','PGA'].includes(f.id)).map(f=>f.id));
 assert.deepEqual(output.features.find(f=>f.id==='COL').geometry,candidates.COL.geometry);
 assert.deepEqual(output.features.find(f=>f.id==='UMI'),before.features.find(f=>f.id==='UMI'));
 assert.throws(()=>api.patchWorldRetirementLayer({before,candidates:{COL:candidates.COL,UMI:candidates.COL},additions:{},kind:'existing-colombian-territories'}));
 const unchanged=structuredClone(before);
 const col=unchanged.features.find(f=>f.id==='COL');
 col.geometry=structuredClone(candidates.COL.geometry);
 const alreadyCovered=api.patchWorldRetirementLayer({before:unchanged,candidates:{COL:{beforeSha256:hash(col.geometry),geometry:col.geometry}},additions:{},kind:'existing-colombian-territories'});
 assert.deepEqual(alreadyCovered.features.find(f=>f.id==='COL'),col);
 col.geometry.coordinates=[box(8.5)];
 assert.throws(()=>api.patchWorldRetirementLayer({before:unchanged,candidates:{COL:{beforeSha256:hash(col.geometry),geometry:col.geometry}},additions:{},kind:'existing-colombian-territories'}),/partially overlapping/);
});
test('three-identity world derivation requires Colombia as its sole existing recipient',async()=>{
 const {validateScopedRetirementDerivation}=await import('../../../src/data/world-bundle-manifest.js');
 const derivation={preview:'scoped-retirement-patch',scopedRetirement:{schemaVersion:1,
  baselinePreview:'canonical-topology-simplified',baselineWorldSha256:'a'.repeat(64),patchReceiptSha256:'b'.repeat(64),
  retiredIds:['BJN','SER','PGA'],recipientIds:['COL'],detachedCaches:['preparedCountryScene','sharedBoundaries'],
  layerPreimages:{currentworld:'c'.repeat(64),pcg:'d'.repeat(64),preview:'e'.repeat(64)}}};
 assert.equal(validateScopedRetirementDerivation(derivation),true);
 derivation.scopedRetirement.recipientIds.push('UMI');
 assert.throws(()=>validateScopedRetirementDerivation(derivation));
});
test('direct islands keep both Midway components and reject a missing island',()=>{
 const codes=['FRA','USA','CLP','XBK','XHO','XJA','XJV','XKR','XMW','XNV','XPL','XWK'];
 const before={type:'FeatureCollection',features:codes.map((id,i)=>({type:'Feature',id,
  geometry:{type:'MultiPolygon',coordinates:id==='XMW'?[box(i*3),box(i*3,2)]:[box(i*3)]}}))};
 const candidates=Object.fromEntries(['FRA','USA'].map((id,i)=>[id,{beforeSha256:hash(before.features[i].geometry),
  geometry:{type:'MultiPolygon',coordinates:[...before.features[i].geometry.coordinates,
   ...before.features.slice(i?3:2,i?undefined:3).flatMap(f=>f.geometry.coordinates)]}}]));
 const apply=()=>api.patchWorldRetirementLayer({before,candidates,kind:'direct-islands'});
 assert.deepEqual(apply().features.map(f=>[f.id,f.geometry.coordinates.length]),[['FRA',2],['USA',11]]);
 candidates.USA.geometry.coordinates.splice(7,1);
 assert.throws(apply,/direct island coordinates changed/);
});

test('the outlying-island split replaces one aggregate with nine separate source features',()=>{
 const {before}=fixture(),ids=['XBK','XHO','XJA','XJV','XKR','XMW','XNV','XPL','XWK'];
 const replacements=ids.map((id,i)=>({id,type:'Feature',properties:{name:id},geometry:{type:'Polygon',coordinates:box(i)}}));
 const output=api.patchWorldRetirementLayer({before,replacements,kind:'split-us-minor-outlying-islands'});
 assert.deepEqual(output.features.slice(0,-9),before.features.filter(f=>f.id!=='UMI'));
 assert.deepEqual(output.features.slice(-9),replacements);
 assert.throws(()=>api.patchWorldRetirementLayer({before,replacements:replacements.slice(1),kind:'split-us-minor-outlying-islands'}));
});
test('Cyprus buffer zone retirement removes only CNM with no recipient',async()=>{
 const {validateScopedRetirementDerivation}=await import('../../../src/data/world-bundle-manifest.js');
 const before={type:'FeatureCollection',features:['CYP','CNM','CYN'].map((id,i)=>({
   type:'Feature',id,properties:{name:id},geometry:{type:'Polygon',coordinates:box(i)},
 }))};
 const input={before,candidates:{},additions:{},kind:'cyprus-buffer-zone-retirement'};
 assert.deepEqual(api.patchWorldRetirementLayer(input).features,[before.features[0],before.features[2]]);
 assert.throws(()=>api.patchWorldRetirementLayer({...input,candidates:{CYN:{}}}),/exact scoped recipients/);
 const derivation={preview:'scoped-retirement-patch',scopedRetirement:{schemaVersion:1,
   baselinePreview:'scoped-retirement-patch',baselineWorldSha256:'a'.repeat(64),patchReceiptSha256:'b'.repeat(64),
   retiredIds:['CNM'],recipientIds:[],detachedCaches:['preparedCountryScene','sharedBoundaries'],
   layerPreimages:{currentworld:'c'.repeat(64),pcg:'d'.repeat(64),preview:'e'.repeat(64)}}};
 assert.equal(validateScopedRetirementDerivation(derivation),true);
 derivation.scopedRetirement.recipientIds.push('CYP');
 assert.throws(()=>validateScopedRetirementDerivation(derivation));
});
test('Southern Patagonian Ice Field retirement keeps Argentina and Chile geometry intact',async()=>{
 const {validateScopedRetirementDerivation}=await import('../../../src/data/world-bundle-manifest.js');
 const before={type:'FeatureCollection',features:['ARG','SPI','CHL'].map((id,i)=>({
   type:'Feature',id,properties:{name:id},geometry:{type:'Polygon',coordinates:box(i)},
 }))};
 const input={before,candidates:{},additions:{},kind:'southern-patagonia-icefield-retirement'};
 assert.deepEqual(api.patchWorldRetirementLayer(input).features,[before.features[0],before.features[2]]);
 assert.throws(()=>api.patchWorldRetirementLayer({...input,candidates:{CHL:{}}}),/exact scoped recipients/);
 assert.equal(validateScopedRetirementDerivation({preview:'scoped-retirement-patch',scopedRetirement:{schemaVersion:1,
   baselinePreview:'scoped-retirement-patch',baselineWorldSha256:'a'.repeat(64),patchReceiptSha256:'b'.repeat(64),
   retiredIds:['SPI'],recipientIds:[],detachedCaches:['preparedCountryScene','sharedBoundaries'],
   layerPreimages:{currentworld:'c'.repeat(64),pcg:'d'.repeat(64),preview:'e'.repeat(64)}}}),true);
});
for(const [name,mutate]of Object.entries({stale:f=>f.candidates.KAZ.beforeSha256='0'.repeat(64),missing:f=>delete f.candidates.COL,extra:f=>f.candidates.GAB=f.candidates.COL,external:f=>f.candidates.VNM.geometry.coordinates[0]=box(-99),lost:f=>f.candidates.KAZ.geometry.coordinates.pop(),duplicates:f=>f.before.features.push(f.before.features[0])})){test('rejects '+name,()=>{assert.equal(typeof api.patchWorldRetirementLayer,'function');const f=fixture();mutate(f);assert.throws(()=>api.patchWorldRetirementLayer(f));});}
test('scoped mesh reuses untouched slots and remaps only ownership indices',async()=>{assert.equal(typeof api.rebuildScopedWorldMesh,'function');await import('../../../tools/build/load-spherical-core.mjs');await import('../../../src/rendering/workers/polygon-mesh-core.js');const engine=globalThis.PandoLabPolygonMeshCore;engine.setSharedCore(globalThis.PandoLabSphericalCore);const {encodeCountryMesh,decodeCountryMesh,extractCountryMeshSlot}=await import('../../../src/rendering/country-mesh-codec.js');const f=fixture(),after=api.patchWorldRetirementLayer(f),old=engine.buildPolygonMeshFeatures(f.before.features,{validate:true}),buffer=encodeCountryMesh(old,f.before.features.map(f=>f.id),60);const result=await api.rebuildScopedWorldMesh({before:f.before,after,buffer,engine,maxEdgeDegrees:engine.MAX_RENDER_EDGE_DEGREES});const decoded=decodeCountryMesh(result.buffer,after.features.map(f=>f.id)).mesh;for(const id of ['GAB','UMI']){const a=extractCountryMeshSlot(old,f.before.features.findIndex(f=>f.id===id)),b=extractCountryMeshSlot(decoded,after.features.findIndex(f=>f.id===id));for(const field of ['positions','triangleIndices','lineIndices','countryBounds','countryBoundsFlags'])assert.deepEqual(b[field],a[field]);}assert.deepEqual(result.built.sort(),['CHN','COL','KAZ','PHL','TWN','VNM']);});
test('scoped derivation requires exact scope hashes and explicit detached caches',async()=>{const m=await import('../../../src/data/world-bundle-manifest.js');assert.equal(typeof m.validateScopedRetirementDerivation,'function');const valid={preview:'scoped-retirement-patch',scopedRetirement:{schemaVersion:1,baselinePreview:'canonical-topology-simplified',baselineWorldSha256:'a'.repeat(64),patchReceiptSha256:'b'.repeat(64),retiredIds:['KAB','BJN','SER','PGA'],recipientIds:['KAZ','COL','VNM','PHL','CHN','TWN'],detachedCaches:['preparedCountryScene','sharedBoundaries'],layerPreimages:{currentworld:'c'.repeat(64),pcg:'d'.repeat(64),preview:'e'.repeat(64)}}};assert.equal(m.validateScopedRetirementDerivation(valid),true);for(const key of ['baselineWorldSha256','patchReceiptSha256','retiredIds','recipientIds','detachedCaches','layerPreimages']){const bad=structuredClone(valid);delete bad.scopedRetirement[key];assert.throws(()=>m.validateScopedRetirementDerivation(bad));}const extra=structuredClone(valid);extra.scopedRetirement.privateReportUrl='reports/private';assert.throws(()=>m.validateScopedRetirementDerivation(extra));assert.equal(m.validateScopedRetirementDerivation({preview:'canonical-topology-simplified'}),false);assert.throws(()=>m.validateScopedRetirementDerivation({preview:'anything'}));});
test('paired world publication roundtrips selected patches and detaches obsolete optional caches',async()=>{assert.equal(typeof api.buildScopedWorldRetirement,'function');await import('../../../tools/build/load-spherical-core.mjs');await import('../../../src/rendering/workers/polygon-mesh-core.js');const engine=globalThis.PandoLabPolygonMeshCore;engine.setSharedCore(globalThis.PandoLabSphericalCore);const{encodeCountryMesh,decodeCountryMesh}=await import('../../../src/rendering/country-mesh-codec.js'),{encodeCanonicalCountryPacket}=await import('../../../tools/build/canonical-country-packet-encoder.mjs'),{createCanonicalCountryStore}=await import('../../../src/rendering/canonical-country-packet.js'),{gzipSync,gunzipSync}=await import('node:zlib'),{validateWorldBundle}=await import('../../../src/data/world-bundle-manifest.js');const f=fixture(),raw=Buffer.from(JSON.stringify(f.before)),sum=b=>createHash('sha256').update(b).digest('hex'),ids=f.before.features.map(f=>f.id),mesh=encodeCountryMesh(engine.buildPolygonMeshFeatures(f.before.features,{validate:true}),ids,60),packet=encodeCanonicalCountryPacket(f.before),files=new Map(),roles={canonicalCountryPacket:Buffer.from(packet),canonicalMesh:Buffer.from(mesh),previewMesh:Buffer.from(mesh),previewCountries:raw,labelAnchors:Buffer.from(JSON.stringify({version:'0.10.1',method:'test',anchors:Object.fromEntries(ids.map((id,i)=>[id,[i*3+.5,.5]]))}))},assets={};for(const[role,b]of Object.entries(roles)){const stored=role==='labelAnchors'?b:gzipSync(b),url=role;files.set(url,stored);assets[role]={url,sha256:sum(stored),encoding:role==='labelAnchors'?'identity':'gzip',compressedBytes:stored.length,decodedBytes:b.length,...(['canonicalMesh','previewMesh','canonicalCountryPacket'].includes(role)?{header:[...new Uint32Array(b.buffer,b.byteOffset,role==='canonicalCountryPacket'?20:12)]}:{})};}const world={schema:'pandolab-world-bundle',schemaVersion:1,source:{url:'territorial-entities/generated/current-world.geojson',sha256:sum(raw),countryCount:ids.length},derivation:{preview:'canonical-topology-simplified',coordinateCount:60,meshAlgorithmRevision:6},defaultClassification:{countries:Object.fromEntries(ids.map(id=>[id,'old'])),changed:{},units:{"d34b00a1-9b13-8000-8000-0000004b4142":{parentId:"KAZ"},"d34b00a1-9b13-8000-8000-000000504741":{parentId:"USA"}},removedIds:[]},assets,compatibility:{sharedBoundaries:{preview:'old-preview',canonical:'old-canonical'}}},worldBytes=Buffer.from(JSON.stringify(world)),layers=Object.fromEntries(['currentworld','pcg','preview'].map(k=>[k,f.candidates])),evidence={schemaVersion:1,kind:'four-object-world-retirement',baselineWorldSha256:sum(worldBytes),layerPreimages:{currentworld:hash(f.before),pcg:hash(createCanonicalCountryStore(packet).materializeCollectionSync()),preview:hash(f.before)},layerCandidates:Object.fromEntries(Object.entries(layers).map(([k,v])=>[k,Object.fromEntries(Object.entries(v).map(([id,c])=>[id,hash(c.geometry)]))])),additionsSha256:hash(f.additions)},proof=Buffer.from(JSON.stringify(evidence));files.set("old-preview",Buffer.from("old preview cache"));files.set("old-canonical",Buffer.from("old canonical cache"));const input={worldBytes,currentWorldBytes:raw,readAsset:url=>files.get(url),layers,additions:f.additions,engine,patchReceipt:{sha256:sum(proof)},readEvidence:()=>proof};await assert.rejects(api.buildScopedWorldRetirement({...input,patchReceipt:{sha256:"0".repeat(64)}}));await assert.rejects(api.buildScopedWorldRetirement({...input,worldBytes:Buffer.concat([worldBytes,Buffer.from(" ")])}));await assert.rejects(api.buildScopedWorldRetirement({...input,currentWorldBytes:Buffer.concat([raw,Buffer.from(" ")])}));await assert.rejects(api.buildScopedWorldRetirement({...input,additions:{...f.additions,VNM:[]}}));await assert.rejects(api.buildScopedWorldRetirement({...input,readAsset:()=>Buffer.from("corrupt")}));const result=await api.buildScopedWorldRetirement(input);assert.equal(typeof api.assertVerifiedScopedWorldRetirement,"function");assert.throws(()=>api.assertVerifiedScopedWorldRetirement(new Map(result.files)));const attestation=api.assertVerifiedScopedWorldRetirement(result.files);assert.equal(attestation.baselineWorldSha256,sum(worldBytes));assert.equal(attestation.canonicalAdditionsSha256,hash(Object.fromEntries(Object.entries(f.additions).sort(([a],[b])=>a.localeCompare(b)))));const saved=result.files.get("assets/data/world/current.json");result.files.set("assets/data/world/current.json",Buffer.from("tamper"));assert.throws(()=>api.assertVerifiedScopedWorldRetirement(result.files));result.files.set("assets/data/world/current.json",saved);assert.equal(api.assertVerifiedScopedWorldRetirement(result.files).patchReceiptSha256,sum(proof));const next=result.world;assert.equal(next.source.countryCount,8);assert.deepEqual(next.defaultClassification.units,{});assert.equal(next.assets.preparedCountryScene,undefined);assert.deepEqual(next.compatibility.sharedBoundaries,{});assert.equal(validateWorldBundle(next).countryCount,8);const pcg=gunzipSync(result.files.get('assets/data/'+next.assets.canonicalCountryPacket.url)),collection=createCanonicalCountryStore(pcg.buffer.slice(pcg.byteOffset,pcg.byteOffset+pcg.length)).materializeCollectionSync();assert.deepEqual(collection.features.map(f=>f.id),['KAZ','COL','VNM','PHL','CHN','TWN','GAB','UMI']);const anchors=JSON.parse(result.files.get('assets/data/'+next.assets.labelAnchors.url));assert.deepEqual(Object.keys(anchors.anchors),['GAB','UMI']);for(const role of ['canonicalMesh','previewMesh']){const b=gunzipSync(result.files.get('assets/data/'+next.assets[role].url));assert.equal(decodeCountryMesh(b.buffer.slice(b.byteOffset,b.byteOffset+b.length),collection.features.map(f=>f.id)).mesh.countryBoundsFlags.length,8);} const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path'),{verifyPublishedWorldBundle}=await import('../../../tools/build/build-world-bundle.mjs');const root=fs.mkdtempSync(path.join(os.tmpdir(),'pando-scoped-world-test-'));try{for(const[p,b]of result.files){const dest=path.join(root,p);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,b);}assert.equal(verifyPublishedWorldBundle({root}).check,true);const legacy=structuredClone(next);legacy.derivation.preview='canonical-topology-simplified';delete legacy.derivation.scopedRetirement;fs.writeFileSync(path.join(root,'assets/data/world/current.json'),JSON.stringify(legacy));assert.equal(verifyPublishedWorldBundle({root}).check,true);}finally{fs.rmSync(root,{recursive:true,force:true});} });

test('canonical-only derivation keeps unknown preview markers and incomplete scoped proofs rejected',async()=>{
 const {validateScopedRetirementDerivation:validate}=await import('../../../src/data/world-bundle-manifest.js');
 const canonical={coordinateCount:12,meshAlgorithmRevision:6};
 assert.equal(validate(canonical),false);
 assert.throws(()=>validate({...canonical,preview:'anything'}));
 assert.throws(()=>validate({...canonical,scopedRetirement:{}}));
 assert.throws(()=>validate({coordinateCount:12}));
});
