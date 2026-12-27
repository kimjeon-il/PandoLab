import {edition as remoteEdition,channelHead,requireAncestor} from '../../tools/data/library-editions.mjs';
// Generated-artifact dependency graph and transactional staging. Generators retain
// ownership of formats; this module records dependencies and publishes bytes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

import {libraryConfig,libraryCheckout,decodeArchiveEntry,libraryReportRoot,libraryMaterializedRoot} from "../../tools/data/library-context.mjs";
import {prepareLibraryData,withLibraryOutputs} from "../../tools/data/library-runtime.mjs";
import {reportPath} from "../../tools/data/report-paths.mjs";
import {canonicalSharedBoundaryPath,contentAddress,WORLD_BUNDLE_ROLES} from "../../src/data/world-bundle-manifest.js";
import {mapProjectResourcePath} from '../../src/data/map-project-manifest.js';

const GRAPH_PATH='config/generated-artifacts.json';
export const RECEIPT_PATH='assets/data/generated-artifacts/p2-manifest.json';
const WASM_OUTPUTS=['assets/wasm/pandolab-core.js','assets/wasm/pandolab-core.wasm','assets/wasm/pandolab-core.manifest.json'];
const WORLD_ROLES=Object.keys(WORLD_BUNDLE_ROLES);
const sha=b=>createHash('sha256').update(b).digest('hex');
const canonical=value=>JSON.stringify(value);
const normalize=p=>p.replaceAll('\\','/');
const git=(root,args)=>execFileSync('git',args,{cwd:root,maxBuffer:32*1024*1024}).toString('utf8').trim();
const json=(root,p)=>JSON.parse(readFileSync(safePath(root,p),'utf8'));
const optionalJson=(root,p)=>existsSync(safePath(root,p))?json(root,p):null;
function writeJson(root,p,value) {const path=safePath(root,p);mkdirSync(dirname(path),{recursive:true});withLibraryOutputs({root,paths:[path]},()=>writeFileSync(path,JSON.stringify(value,null,2)+'\n'));}

export function safePath(root,p) {
  assert.ok(typeof p==='string'&&p&&!isAbsolute(p)&&!p.includes('\\')&&!p.includes('\0'),'ARTIFACT_UNSAFE_PATH: '+p);
  const target=resolve(root,p), rel=relative(resolve(root),target);
  assert.ok(rel&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel),'ARTIFACT_UNSAFE_PATH: '+p);
  let cursor=target;
  while(cursor!==resolve(root)) {
    if(existsSync(cursor)&&lstatSync(cursor).isSymbolicLink()) {
      const configured=existsSync(resolve(root,'config/library-data.json'))?libraryConfig(root):null;
      assert.ok(configured,'ARTIFACT_SYMLINK_PATH: '+p);
      const mount=normalize(relative(root,cursor));
      const expected=mount==='geography'?libraryReportRoot(root):resolve(libraryMaterializedRoot(root),mount);
      assert.ok(configured?.mounts.includes(mount)&&realpathSync(cursor)===realpathSync(expected),'ARTIFACT_SYMLINK_PATH: '+p);
    }
    cursor=dirname(cursor);
  }
  return target;
}
function inputPath(root,p) {
  return p.startsWith('reports/')&&existsSync(resolve(root,'config/library-data.json'))
    ?reportPath(p.replace(/\/$/,''),{root,access:'read'}):safePath(root,p);
}
function files(root,p,path=safePath(root,p)) {
  if(!existsSync(path))return [];
  if(!statSync(path).isDirectory())return [p];
  return readdirSync(path).filter(name=>p!=='reports'||!name.startsWith('.')).sort().flatMap(name=>files(root,p.replace(/\/$/,'')+'/'+name,resolve(path,name)));
}
function expand(root,selectors,{source=false,archive=null}={}) {
  const selectedFiles=p=>archive&&p.startsWith('assets/data/')
    ?Object.keys(archive.files).filter(path=>path===p||path.startsWith(p.replace(/\/$/,'')+'/')).sort()
    :files(root,p,source?inputPath(root,p):safePath(root,p));
  return [...new Set(selectors.flatMap(value=>{
    if(typeof value==='string')return value.endsWith('/')?selectedFiles(value):[value];
    return selectedFiles(value.prefix).filter(p=>new RegExp(value.pattern).test(p));
  }))].sort();
}
function hashes(root,paths,{source=false,archive=null}={}) {
  return Object.fromEntries(paths.map(p=>{
    if(archive&&p.startsWith('assets/data/')){
      const entry=archive.files[p];
      if(!entry)return [p,null];
      assert.match(entry.sha256,/^[a-f0-9]{64}$/,'Invalid pinned archive hash: '+p);
      return [p,source&&/\.(?:[cm]?js|json|geojson|txt|py|ya?ml|cmake)$/.test(p)
        ?sha(Buffer.from(archive.read(p).toString('utf8').replaceAll('\r\n','\n'))):entry.sha256];
    }
    const path=source?inputPath(root,p):safePath(root,p);
    if(!existsSync(path))return [p,null];
    let bytes=readFileSync(path);
    if(source&&/\.(?:[cm]?js|json|geojson|txt|py|ya?ml|cmake)$/.test(p))bytes=Buffer.from(bytes.toString('utf8').replaceAll('\r\n','\n'));
    return [p,sha(bytes)];
  }));
}
// Follow literal module imports of each existing owner; non-module inputs are
// explicit descriptors. This does not import or execute generators while planning.
function moduleClosure(root,entrypoints) {
  const seen=new Set();
  const visit=p=>{
    if(seen.has(p))return;
    seen.add(p);
    if(!/\.[cm]?js$/.test(p)||!existsSync(safePath(root,p)))return;
    const text=readFileSync(safePath(root,p),'utf8');
    const pattern=/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
    for(const match of text.matchAll(pattern)) {
      if(match[1].startsWith('node:'))continue;
      if(!match[1].startsWith('.')) {
        // Installed dependencies are inherited from the enclosing checkout's
        // node_modules; pin their resolution without copying that directory.
        for(const lock of ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml'])seen.add(lock);
        continue;
      }
      const child=normalize(relative(root,resolve(dirname(safePath(root,p)),match[1])));
      safePath(root,child);visit(child);
    }
  };
  entrypoints.forEach(visit);return [...seen].sort();
}
function provenance(value,items=[]) {
  if(!value||typeof value!=='object')return items;
  if(value.sha256&&(value.file||value.url||value.path))items.push({
    source:value.url||value.path||value.file,sha256:value.sha256,
    ...(value.version?{version:value.version}:{})});
  for(const child of Object.values(value))if(typeof child==='object')provenance(child,items);
  return items;
}

export function artifactGraph(root,{archive=null,readGeneratedJson=p=>archive&&p.startsWith('assets/data/')?JSON.parse(archive.read(p).toString('utf8')):json(root,p)}={}) {
  const present=p=>archive&&p.startsWith('assets/data/')?Object.hasOwn(archive.files,p):existsSync(inputPath(root,p));
  const graph=json(root,GRAPH_PATH);
  assert.equal(graph.schema,'pandolab-generated-artifact-graph');assert.equal(graph.schemaVersion,1);
  const families=graph.families.map(input=>{
    const f=structuredClone(input);
    f.inputs??=[];f.outputs??=[];f.dependencies??=[];f.generate??=[];f.validate??=[];
    if(f.resolve?.startsWith('world-')||f.resolve==='shared-boundaries') {
      // Source-only GIS build inputs were retired from the published viewer
      // dataset. Planning and validating already-pinned output must not
      // require those unpublished generation sources.
      const seed=present('assets/data/world/build-input.json')?readGeneratedJson('assets/data/world/build-input.json'):null;
      const current=readGeneratedJson('assets/data/world/current.json');
      if(!seed&&current?.schema!=='pandolab-world-bundle')throw Error('Missing pinned world output for source-free planning');
      if(f.resolve==='world-mesh'&&current.derivation?.meshless===true){
        f.manual=true;f.allowEmptyOutputs=true;f.generate=[];f.validate=[];f.blockedReason='Retired map meshes are not regenerated';
      }else if(f.resolve==='shared-boundaries') {
        const path=canonicalSharedBoundaryPath(seed?seed.sharedBoundaries:current?.compatibility?.sharedBoundaries);
        if(path)f.outputs.push('assets/data/'+path);
        else {
          f.manual=true;
          f.allowEmptyOutputs=true;
        }
      }else if(f.resolve==='world-bundle'){
        if(current.derivation?.meshless===true){f.manual=true;f.generate=[];f.validate=[];f.blockedReason='Retired mesh-dependent world generator';}
        f.outputs.push(...WORLD_ROLES.map(role=>current.assets[role]).filter(Boolean).map(asset=>'assets/data/'+asset.url));
      }else if(seed){
        const manifest='assets/data/'+seed.legacyPreviewManifest;
        const legacy=readGeneratedJson(manifest);
        if(f.resolve==='world-mesh'){
          f.outputs.push('assets/data/'+legacy.assets.canonicalMesh.url);
          f.layout={canonicalMesh:legacy.assets.canonicalMesh.url};
        }else if(f.resolve==='world-country-packet'){
          if(current.derivation?.meshless===true){f.manual=true;f.generate=[];f.validate=[];f.blockedReason='Retired mesh-dependent world packet generator';}
          f.outputs.push(manifest,...['canonicalCountryPacket'].map(k=>'assets/data/'+legacy.assets[k].url));
          f.inputs.push('assets/data/'+legacy.assets.labelAnchors.url);
          f.layout={manifest,assets:Object.fromEntries(Object.entries(legacy.assets).filter(([role])=>['canonicalCountryPacket','canonicalMesh','labelAnchors'].includes(role)).map(([k,v])=>[k,v.url]))};
        }
      }else{
        // The archived source manifest cannot be reconstructed from a runtime
        // bundle; only derive known output ownership from its pinned manifest.
        if(f.resolve==='world-mesh'){
          f.outputs.push('assets/data/'+current.assets.canonicalMesh.url);
          f.layout={canonicalMesh:current.assets.canonicalMesh.url};
        }else if(f.resolve==='world-country-packet'){
          const roles=['canonicalCountryPacket','labelAnchors'];
          f.outputs.push(...roles.slice(0,1).map(k=>'assets/data/'+current.assets[k].url));
          f.inputs.push('assets/data/'+current.assets.labelAnchors.url);
          f.layout={assets:Object.fromEntries(roles.map(k=>[k,current.assets[k].url]))};
        }
      }
    }
    if(f.id==='prepared-mesh'&&present('assets/data/prepared-polygons/generated/v2/manifest.json')&&readGeneratedJson('assets/data/prepared-polygons/generated/v2/manifest.json').retired===true){
      f.manual=true;f.outputs=[];f.allowEmptyOutputs=true;f.generate=[];f.validate=[];f.blockedReason='Retired map meshes are not regenerated';
    }
    if(f.resolve==='hydro') {
      // Read the project-selected catalog. A stale versioned path must never
      // be treated as a missing generated artifact or silently regenerated.
      const project=json(root,'projects/default-world/manifest.json');
      const manifest=mapProjectResourcePath(project,'lakes');
      f.outputs.push(dirname(manifest).replaceAll('\\','/')+'/');
      f.provenance=provenance(readGeneratedJson(manifest).sources);
    }

    // A pinned Viewer release intentionally excludes GIS authoring inputs.
    // Preserve and validate its immutable outputs; only an explicit request
    // may attempt regeneration, where the missing source is a hard failure.
    const retiredSourcePaths=new Set([
      'assets/data/world/build-input.json',
      'assets/data/builtin-world/display-policy-v1.json',
      'assets/data/builtin-world/source/formal-country-names.json',
      'assets/data/historical-world/policy.json',
    ]);
    if(present('assets/data/world/current.json')&&
      f.inputs.some(value=>typeof value==='string'&&retiredSourcePaths.has(value)&&!present(value))){
      f.manual=true;
      f.blockedReason='GIS authoring inputs are absent from the pinned Viewer data snapshot; regenerate from a source-enabled GIS checkout';
    }
    f.outputs=[...new Set(f.outputs)].sort();
    f.sources=moduleClosure(root,[...f.generate,...f.validate].filter(c=>c[0]==='node').map(c=>c[1]));
    return f;
  });
  const byId=new Map(families.map(f=>[f.id,f]));
  assert.equal(byId.size,families.length,'ARTIFACT_DUPLICATE_FAMILY');
  const ordered=[], visiting=new Set(),done=new Set();
  function visit(id) {
    if(id==='wasm'||done.has(id))return;
    assert.ok(byId.has(id),'ARTIFACT_UNKNOWN_DEPENDENCY: '+id);
    assert.ok(!visiting.has(id),'ARTIFACT_CYCLIC_DEPENDENCY: '+id);
    visiting.add(id);byId.get(id).dependencies.forEach(visit);visiting.delete(id);
    done.add(id);ordered.push(byId.get(id));
  }
  families.forEach(f=>visit(f.id));return ordered;
}

export function graphStatus(root,{wasm=null,requested=[],force=false,archive=null}={}) {
  const graph=artifactGraph(root,{archive}), receipt=archive?(archive.files[RECEIPT_PATH]?JSON.parse(archive.read(RECEIPT_PATH).toString('utf8')):null):optionalJson(root,RECEIPT_PATH), pins=json(root,'config/toolchain-versions.json');
  const statuses={},byId=new Map(graph.map(f=>[f.id,f]));
  requested.forEach(id=>assert.ok(byId.has(id),'ARTIFACT_INVALID_FAMILY: '+id));
  for(const f of graph) {
    const inputs=hashes(root,expand(root,f.inputs,{source:true,archive}),{source:true,archive});
    const generatorHashes=hashes(root,f.sources,{source:true});
    const tools=Object.fromEntries((f.tools||[]).map(k=>[k,pins[k]??null]));
    const dependencies=Object.fromEntries(f.dependencies.map(id=>[id,id==='wasm'
      ?sha(canonical(hashes(root,WASM_OUTPUTS))):statuses[id].outputFingerprint]));
    const outputs=hashes(root,expand(root,f.outputs,{archive}),{archive});
    const definition={...f};delete definition.sources;
    const inputFingerprint=sha(canonical({definition,inputs,generatorHashes,tools,dependencies}));
    const outputFingerprint=sha(canonical(outputs));
    const old=receipt?.families?.[f.id],reasons=[];
    if(!old)reasons.push('unrecorded generation');
    else {
      if(old.inputFingerprint!==inputFingerprint)reasons.push('inputs/generator/tool/dependency fingerprint');
      if(old.outputFingerprint!==outputFingerprint)reasons.push('output bytes/hash');
    }
    const missing=Object.entries({...inputs,...generatorHashes,...outputs}).filter(([,v])=>v===null).map(([p])=>p);
    if(!Object.keys(outputs).length&&!f.allowEmptyOutputs)missing.push('declared outputs');
    if(missing.length)reasons.push('missing: '+missing.join(', '));
    const dependencyChanged=f.dependencies.filter(id=>id==='wasm'?wasm?.needed:statuses[id].selected);
    if(dependencyChanged.length)reasons.push('upstream: '+dependencyChanged.join(', '));
    const wanted=force||requested.includes(f.id)||dependencyChanged.length>0||(!requested.length&&reasons.length>0);
    const blocked=[...Object.entries({...inputs,...generatorHashes}).filter(([,v])=>v===null).map(([p])=>'missing input: '+p)];
    for(const source of f.externalSources||[]) {
      if(!source.path||!/^[a-f0-9]{64}$/.test(source.sha256||'')||!source.version||!source.source)blocked.push('unpinned external source: '+(source.path||source.source));
      else if(hashes(root,[source.path],{archive})[source.path]!==source.sha256)blocked.push('missing or mismatched external source: '+source.path);
    }
    if(f.blockedReason)blocked.push(f.blockedReason);
    const manualAllowed=!f.manual||requested.includes(f.id);
    statuses[f.id]={needed:reasons.length>0,selected:!!(wanted&&manualAllowed&&!blocked.length),
      blocked:wanted&&manualAllowed?blocked:[],reasons,inputFingerprint,outputFingerprint,
      inputs,generatorHashes,tools,dependencies,outputs,consumers:f.consumers||[],provenance:f.provenance||[],validation:f.validate};
  }
  return {graph,statuses,selectedFamilies:graph.filter(f=>statuses[f.id].selected).map(f=>f.id),
    blockedFamilies:graph.filter(f=>statuses[f.id].blocked.length).map(f=>({id:f.id,reasons:statuses[f.id].blocked}))};
}

// Call after the selected owners' validators pass; unrelated receipts stay intact.
function recordArtifactReceipts(root,{families,sourceSha,sourceDirty=false}) {
  assert.match(sourceSha||'',/^[a-f0-9]{40}$/,'ARTIFACT_SOURCE_SHA_REQUIRED');
  assert.ok(Array.isArray(families)&&families.length,'ARTIFACT_FAMILIES_REQUIRED');
  const status=graphStatus(root,{requested:families});
  const byId=new Map(status.graph.map(f=>[f.id,f]));
  const receipt=optionalJson(root,RECEIPT_PATH)||{schema:'pandolab-generated-artifact-receipt',schemaVersion:1,families:{}};
  for(const id of families) {
    const current=status.statuses[id],old=receipt.families[id];
    assert.ok((byId.get(id).allowEmptyOutputs||Object.keys(current.outputs).length)
      &&Object.values(current.outputs).every(value=>value!==null),'ARTIFACT_MISSING_RECEIPT_OUTPUT: '+id);
    if(old?.inputFingerprint===current.inputFingerprint&&old?.outputFingerprint===current.outputFingerprint)continue;
    receipt.families[id]={...current,selected:undefined,blocked:undefined,reasons:undefined,needed:undefined,
      sourceSha,...(sourceDirty?{sourceDirty:true}:{})};
  }
  writeJson(root,RECEIPT_PATH,receipt);
}

export function ownsPath(f,path) {return f.outputs.some(p=>p.endsWith('/')?path.startsWith(p):p===path);}
export function assertBranchState(root,{expectedSourceSha,expectedRemoteSha,branch,remote='origin'}) {
  assert.match(expectedSourceSha||'',/^[a-f0-9]{40}$/,'ARTIFACT_SOURCE_SHA_REQUIRED');
  assert.equal(git(root,['rev-parse','HEAD']),expectedSourceSha,'ARTIFACT_LOCAL_SOURCE_CHANGED');
  if(expectedRemoteSha) {
    assert.match(expectedRemoteSha,/^[a-f0-9]{40}$/);
    assert.ok(branch&&!branch.startsWith('-')&&!branch.includes('..'),'ARTIFACT_BRANCH_REQUIRED');
    const actual=git(root,['ls-remote',remote,'refs/heads/'+branch]).split(/\s/)[0];
    assert.equal(actual,expectedRemoteSha,'ARTIFACT_REMOTE_BRANCH_CHANGED');
  }
}

function artifactPreparationPrefixes(graph, families) {
  const byId = new Map(graph.map(family => [family.id, family])), selected = new Set();
  const visit = id => {
    if (id === 'wasm' || selected.has(id)) return;
    assert.ok(byId.has(id), 'ARTIFACT_UNKNOWN_PREPARATION_FAMILY: ' + id);
    selected.add(id);
    byId.get(id).dependencies.forEach(visit);
  };
  families.forEach(visit);
  return [...new Set([...selected].flatMap(id => {
    const family = byId.get(id);
    return [...family.inputs, ...family.outputs].map(selector => typeof selector === 'string' ? selector : selector.prefix)
      .filter(path => path.startsWith('assets/data/')).map(path => path.replace(/\/$/, ''));
  }))].sort();
}

export async function stageArtifacts(root,{families,expectedSourceSha,stageDir,run=runCommand,prepareData=prepareLibraryData}) {
  assertBranchState(root,{expectedSourceSha});
  assert.ok(Array.isArray(families)&&families.length,'ARTIFACT_FAMILIES_REQUIRED');
  const initial=graphStatus(root,{requested:families}),byId=new Map(initial.graph.map(f=>[f.id,f]));
  for(const id of families) {
    assert.ok(!initial.statuses[id].blocked.length,'ARTIFACT_BLOCKED: '+id+' '+initial.statuses[id].blocked.join('; '));
    for(const dep of byId.get(id).dependencies)if(dep!=='wasm'&&!byId.get(dep).manual&&initial.statuses[dep].needed)
      assert.ok(families.includes(dep),'ARTIFACT_STALE_DEPENDENCY: '+id+' -> '+dep);
  }
  const changed=git(root,['status','--porcelain=v1','-z','--untracked-files=all']);
  // Copy only a clean tracked snapshot; preserving dirty user work means refusing
  // this operation instead of silently reading older committed input bytes.
  assert.ok(!changed,'ARTIFACT_DIRTY_SOURCE_CHECKOUT');
  const stage=safePath(root,stageDir);
  assert.ok(normalize(relative(root,stage)).startsWith('build-native/generated-artifacts/'),'ARTIFACT_STAGE_LOCATION');
  assert.ok(!existsSync(stage),'ARTIFACT_STAGE_EXISTS: choose an unused stage directory');
  const tracked=git(root,['ls-files','-z']).split('\0').filter(Boolean)
    .filter(p=>! /^(?:build-native|node_modules|\.git)\//.test(p));
  const checkout=resolve(stage,'checkout');mkdirSync(checkout,{recursive:true});
  for(const p of tracked) {
    const source=safePath(root,p),target=safePath(checkout,p);
    assert.ok(lstatSync(source).isFile(),'ARTIFACT_NON_FILE_TRACKED_INPUT: '+p);
    mkdirSync(dirname(target),{recursive:true});copyFileSync(source,target);
  }
  if(existsSync(resolve(checkout,'config/library-data.json')))prepareData({root:checkout,purpose:'gis',
    prefixes:artifactPreparationPrefixes(initial.graph,families)});
  const before=hashes(checkout,filesInCheckout(checkout)),selected=initial.graph.filter(f=>families.includes(f.id));
  for(const family of selected) {
    for(const command of family.generate)await run(command,checkout,{PANDO_ARTIFACT_SOURCE_SHA:expectedSourceSha});
    for(const command of family.validate)await run(command,checkout,{PANDO_ARTIFACT_SOURCE_SHA:expectedSourceSha});
  }
  const afterGraph=artifactGraph(checkout),owned=afterGraph.filter(f=>families.includes(f.id));
  const after=hashes(checkout,filesInCheckout(checkout));
  const changedPaths=[...new Set([...Object.keys(before),...Object.keys(after)])].filter(p=>before[p]!==after[p]);
  for(const p of changedPaths)assert.ok(owned.some(f=>ownsPath(f,p)),'ARTIFACT_UNEXPECTED_GENERATED_FILE: '+p);
  recordArtifactReceipts(checkout,{families,sourceSha:expectedSourceSha});
  if(sha(readFileSync(safePath(checkout,RECEIPT_PATH)))!==before[RECEIPT_PATH])changedPaths.push(RECEIPT_PATH);
  const publication={schema:'pandolab-artifact-stage',schemaVersion:1,sourceSha:expectedSourceSha,families,
    paths:[...new Set(changedPaths)].sort(),before:hashes(root,[...new Set(changedPaths)]),after:hashes(checkout,[...new Set(changedPaths)])};
  writeJson(stage,'stage.json',publication);return publication;
}
function filesInCheckout(root) {return readdirSync(root).filter(name=>name!=='.library-data').sort().flatMap(name=>files(root,name));}
function runCommand(command,cwd,env) {
  assert.ok(command.length>=2,'ARTIFACT_INVALID_COMMAND');
  const executable=command[0]==='node'?process.execPath:command[0];
  execFileSync(executable,command.slice(1),{cwd,env:{...process.env,...env},stdio:'inherit'});
}

export async function verifyArtifactFamilies(root,families,{run=runCommand}={}) {
  const status=graphStatus(root);
  const receipt=optionalJson(root,RECEIPT_PATH);
  for(const id of families) {
    const family=status.graph.find(f=>f.id===id);
    assert.ok(family,'ARTIFACT_INVALID_FAMILY: '+id);
    assert.ok(!status.statuses[id].needed,'ARTIFACT_GENERATED_ARTIFACT_STALE: '+id);
    for(const command of family.validate)await run(command,root,{PANDO_ARTIFACT_SOURCE_SHA:receipt.families[id].sourceSha});
  }
  return families;
}

export function publishArtifacts(root,{stageDir,expectedSourceSha,expectedRemoteSha,branch,guard=assertBranchState,beforeWrite=()=>{}}) {
  const stage=safePath(root,stageDir),publication=json(stage,'stage.json'),checkout=resolve(stage,'checkout');
  assert.equal(publication.schema,'pandolab-artifact-stage');assert.equal(publication.sourceSha,expectedSourceSha,'ARTIFACT_STAGE_SOURCE_CHANGED');
  assert.ok(!existsSync(safePath(stage,'publish-journal.json')),'ARTIFACT_UNFINISHED_PUBLICATION');
  assert.deepEqual(hashes(checkout,publication.paths),publication.after,'ARTIFACT_STAGE_BYTES_CHANGED');
  assert.deepEqual(hashes(root,publication.paths),publication.before,'ARTIFACT_DESTINATION_CHANGED');
  const selected=f=>publication.families.includes(f.id),previous=artifactGraph(root).filter(selected);
  // Keep source definitions/inputs rooted in the destination. Only a selected,
  // hash-verified manifest that will actually be published may introduce new paths.
  const graph=artifactGraph(root,{readGeneratedJson:p=>{
    if(!publication.paths.includes(p))return json(root,p);
    assert.ok(previous.some(f=>ownsPath(f,p)),'ARTIFACT_UNEXPECTED_GENERATED_FILE: '+p);
    const manifest=json(checkout,p);
    if(p==='assets/data/world/current.json')for(const [role,asset] of Object.entries(manifest.assets))
      assert.equal(asset.url,contentAddress(role,asset.sha256),'ARTIFACT_WORLD_ASSET_PATH: '+role);
    return manifest;
  }}).filter(selected);
  for(const p of publication.paths)assert.ok(p===RECEIPT_PATH||graph.some(f=>ownsPath(f,p)),'ARTIFACT_UNEXPECTED_GENERATED_FILE: '+p);
  guard(root,{expectedSourceSha,expectedRemoteSha,branch});
  // Entry manifests and the graph receipt become visible after their data.
  const paths=[...publication.paths].sort((a,b)=>Number(/(?:manifest|current|index)\.json$/.test(a)||a===RECEIPT_PATH)-Number(/(?:manifest|current|index)\.json$/.test(b)||b===RECEIPT_PATH));
  return withLibraryOutputs({root,paths:paths.map(path=>safePath(root,path))},()=>{
  const written=[];
  for(const p of paths)if(publication.before[p]!==null) {
    const backup=safePath(stage,'backup/'+p);mkdirSync(dirname(backup),{recursive:true});copyFileSync(safePath(root,p),backup);
  }
  writeJson(stage,'publish-journal.json',{paths,sourceSha:expectedSourceSha});
  try {
    for(const p of paths) {
      beforeWrite(p,written.length);
      const target=safePath(root,p);mkdirSync(dirname(target),{recursive:true});
      if(publication.after[p]===null)unlinkSync(target);
      else {const temp=target+'.artifact-publish';assert.ok(!existsSync(temp),'ARTIFACT_TEMP_EXISTS');copyFileSync(safePath(checkout,p),temp);renameSync(temp,target);}
      written.push(p);
    }
    guard(root,{expectedSourceSha,expectedRemoteSha,branch});
    assert.deepEqual(hashes(root,paths),publication.after,'ARTIFACT_PUBLISHED_BYTES_CHANGED');
    unlinkSync(safePath(stage,'publish-journal.json'));
    writeJson(stage,'published.json',{...publication,published:true});
    return {changedPaths:paths,sourceSha:expectedSourceSha};
  } catch(error) {
    for(const p of written.reverse()) {
      const target=safePath(root,p);
      if(publication.before[p]===null)unlinkSync(target);
      else copyFileSync(safePath(stage,'backup/'+p),target);
    }
    unlinkSync(safePath(stage,'publish-journal.json'));throw error;
  }
  });
}

export function artifactEvidence(root,{resultSha,expectedSourceSha,evidenceFile,families=null}) {
  assert.match(resultSha||'',/^[a-f0-9]{40}$/);assert.match(expectedSourceSha||'',/^[a-f0-9]{40}$/);
  execFileSync('git',['merge-base','--is-ancestor',expectedSourceSha,resultSha],{cwd:root});
  const appCommitted=p=>execFileSync('git',['show',resultSha+':'+p],{cwd:root,maxBuffer:256*1024*1024});
  const config=git(root,['ls-tree','--name-only',resultSha,'--','config/library-data.json'])?JSON.parse(appCommitted('config/library-data.json')):null;
  // An explicitly empty data selection has no data receipt/output to attest.
  // Keep the committed pin as provenance, without hydrating unrelated archives.
  const wasmOnly=Array.isArray(families)&&families.length===0;
  const checkout=config&&!wasmOnly?libraryCheckout(root):null;
  const archive=config&&!wasmOnly?remoteEdition(config.revision).index:null;
  const mounted=p=>config?.mounts.some(mount=>mount!=='geography'&&(p===mount||p.startsWith(mount+'/')));
  const committed=p=>{
    if(!mounted(p))return appCommitted(p);
    assert.ok(archive.files[p],'ARTIFACT_RESULT_LIBRARY_PATH_MISSING: '+p);
    return decodeArchiveEntry(checkout,archive.files[p],config.revision);
  };
  const listed=wasmOnly?false:(mounted(RECEIPT_PATH)?archive.files[RECEIPT_PATH]:git(root,['ls-tree','--name-only',resultSha,'--',RECEIPT_PATH]));
  const receipt=listed?JSON.parse(committed(RECEIPT_PATH)):{families:{}};
  if(families!==null) {
    for(const id of families)assert.ok(receipt.families[id],'ARTIFACT_MISSING_RESULT_FAMILY: '+id);
    receipt.families=Object.fromEntries(families.map(id=>[id,receipt.families[id]]));
  }
  for(const [id,entry] of Object.entries(receipt.families))for(const [path,digest] of Object.entries(entry.outputs)) {
    const bytes=committed(path);
    assert.equal(sha(bytes),digest,'ARTIFACT_RESULT_OUTPUT_MISMATCH: '+id+'/'+path);
  }
  const wasmManifestBytes=committed(WASM_OUTPUTS[2]),wasmManifest=JSON.parse(wasmManifestBytes);
  assert.equal(wasmManifest.schema,'pandolab-core-wasm');
  const wasmAssets={};
  for(const [kind,spec] of Object.entries(wasmManifest.assets)) {
    assert.ok(['js','wasm'].includes(kind)&&spec.file==='pandolab-core.'+kind,'ARTIFACT_WASM_ASSET_PATH');
    const bytes=committed('assets/wasm/'+spec.file);assert.equal(sha(bytes),spec.sha256,'ARTIFACT_RESULT_WASM_MISMATCH: '+kind);
    wasmAssets[kind]={sha256:spec.sha256,bytes:bytes.length};
  }
  const evidence={schema:'pandolab-artifact-result-evidence',schemaVersion:1,sourceSha:expectedSourceSha,resultSha,...(config?{libraryRevision:config.revision}:{}),
    verifiedScope:['wasm',...Object.keys(receipt.families)],
    wasm:{manifestSha256:sha(wasmManifestBytes),sourceSha256:wasmManifest.sourceSha256,assets:wasmAssets},
    intermediateSourceShas:[...new Set(Object.values(receipt.families).map(f=>f.sourceSha))],families:receipt.families};
  writeJson(root,evidenceFile,evidence);return evidence;
}
