// Trace committed build inputs and generated artifacts before scheduling compilers.
// Only the existing owners (shared-core packaging)
// may write their declared outputs; this planner never repairs a mismatch by changing a contract.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChanges } from './lib/check-changes.mjs';
import { sharedSourceManifest } from "../tools/build/package-shared-core-assets.mjs";
import { graphStatus, artifactGraph, ownsPath, RECEIPT_PATH, stageArtifacts, publishArtifacts, artifactEvidence } from './lib/generated-artifact-graph.mjs';

export const root=fileURLToPath(new URL('../',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceEncoding=bytes=>Buffer.from(new TextDecoder('utf-8',{fatal:true})
  .decode(bytes).replace(/\r\n/g,'\n'));

export const OUTPUTS=Object.freeze({
  wasm:Object.freeze(['assets/wasm','tools/wasm'].flatMap(dir=>['js','wasm','manifest.json'].map(ext=>dir+'/pandolab-core.'+ext)))
});

function absolute(rootDir,p) {
  assert.equal(typeof p,'string','source path required');
  const target=resolve(rootDir,p),rel=relative(resolve(rootDir),target);
  assert.ok(rel && rel !== '..' && !rel.startsWith('..'+sep) && !isAbsolute(rel),
    'ARTIFACT_UNSAFE_INPUT_PATH: '+p);
  return target;
}
function read(rootDir,p) {return readFileSync(absolute(rootDir,p));}
function json(rootDir,p) {return JSON.parse(read(rootDir,p).toString('utf8'));}
function attempt(f) {try{return f()}catch{return null}}
function matches(rootDir,p,expected,{text=false}={}) {
  if(!/^[a-f0-9]{64}$/i.test(expected||''))return false;
  const bytes=attempt(()=>read(rootDir,p));
  return bytes!==null && sha(text?sourceEncoding(bytes):bytes)===expected;
}

export function wasmStatus(rootDir=root,pin=null) {
  const config=pin||json(rootDir,'config/toolchain-versions.json');
  const currentSource=sharedSourceManifest(rootDir);
  const reasons=[];
  for (const dir of ['assets/wasm','tools/wasm']) {
    const manifest=attempt(()=>json(rootDir,dir+'/pandolab-core.manifest.json'));
    if(manifest?.schema!=='pandolab-core-wasm'||manifest.abiVersion!==1)
      reasons.push(dir+': '+'manifest/ABI');
    if(manifest?.sourceSha256!==currentSource.sourceSha256)
      reasons.push(dir+': '+'source fingerprint');
    if(manifest?.compiler?.name!=='emscripten'||manifest?.compiler?.version!==config.emscripten)
      reasons.push(dir+': '+'compiler pin');
    if(!Array.isArray(manifest?.inputs)||JSON.stringify(manifest.inputs)!==JSON.stringify(currentSource.inputs))
      reasons.push(dir+': '+'source dependency manifest');
    for(const name of ['js','wasm']) {
      const entry=manifest?.assets?.[name];
      const filename=name==='js'?'pandolab-core.js':'pandolab-core.wasm';
      if(entry?.file!==filename||!matches(rootDir,dir+'/'+filename,entry?.sha256))
        reasons.push(dir+': '+name+' bytes/hash');
    }
  }
  return {needed:reasons.length>0,reasons,sourceSha256:currentSource.sourceSha256};
}

function selectJobs({wasm},changed=[],manual='auto') {
  if(!['auto','all','wasm','wasm-auto','verify'].includes(manual))
    throw Error('ARTIFACT_INVALID_SCOPE: '+manual);
  // Controller changes are covered by orchestration tests. They do not alter
  // compiled input identity and must not force an otherwise unchanged compiler.
  const bootstrap=changed.some(p=>[
    '.github/workflows/generated-artifacts.yml',
    'scripts/generated-artifact-plan.mjs'].includes(p));
  const forced=manual==='all';
  const wasmDefinitionChanged=changed.some(p=>[
    'tools/build/package-shared-core-assets.mjs','CMakeLists.txt','CMakePresets.json'].includes(p));
  return {
    wasm:forced||manual==='wasm'||(['auto','wasm-auto'].includes(manual)&&(wasm.needed||wasmDefinitionChanged)),
    bootstrap,
    verifyOnly:manual==='verify'
  };
}

// Fail closed on unexpected generator output, even when no Python, C++ or JS
// application files were edited by the workflow.
export function assertSafeGeneratedPaths(changed, enabled, rootDir=null) {
  const dataEnabled=Object.keys(enabled).some(id=>enabled[id]&&!Object.hasOwn(OUTPUTS,id));
  const families=rootDir&&dataEnabled?artifactGraph(rootDir).filter(f=>enabled[f.id]):[];
  for(const path of changed) {
    const allowed=Object.entries(OUTPUTS).some(([kind,patterns])=>
      enabled[kind]&&patterns.some(p=>p.endsWith('/')?path.startsWith(p):path===p));
    if(!allowed&&!families.some(f=>ownsPath(f,path))&&!(path===RECEIPT_PATH&&families.length))throw Error('ARTIFACT_UNEXPECTED_GENERATED_FILE: '+path);
  }
  return true;
}

export function assertArtifactsCurrent(statuses,selected=Object.keys(statuses)) {
  for(const kind of selected) {
    assert.ok(Object.hasOwn(statuses,kind),'ARTIFACT_INVALID_SCOPE: '+kind);
    if(statuses[kind].needed)throw Error('ARTIFACT_GENERATED_ARTIFACT_STALE: '+kind+' '+JSON.stringify(statuses[kind].reasons));
  }
}

function validationOrPresentationOnly(changes,graph) {
  const validationPaths=new Set([
  ".github/workflows/application-architecture.yml",
  ".github/workflows/generated-artifacts.yml",
  "scripts/publish-generated-artifacts.mjs",
  ".github/workflows/web-pages.yml",
  "eslint.config.js",
  "scripts/lib/library-preparation-wait.mjs",
  "scripts/frontend-dev-server.mjs",
  "tools/cpp/validate-country-geometry.cpp",
  "tools/cpp/country-properties.h",
  "scripts/contracts/application-checks.json",
  "scripts/generated-artifact-plan.mjs",
  "src/map/map-input-presentation.js",
  "src/rendering/map-renderer-composition.js",
  "src/data/physical-water-model.js",
  "src/rendering/three-viewer-renderer.js",
  "src/rendering/viewer-rendering-domain.js",
  "scripts/lib/check-changes.mjs"
]);

  const inputMatches=(selector,path)=>typeof selector==='string'
    ?selector.endsWith('/')?path.startsWith(selector):path===selector
    :(path===selector.prefix||path.startsWith(selector.prefix.replace(/\/$/,'')+'/'))&&new RegExp(selector.pattern).test(path);
  return changes.length>0&&changes.every(path=>{
    // Declared selectors also cover deleted inputs and new output paths that
    // cannot appear in the current graph's expanded hash maps.
    if(graph.some(f=>f.inputs.some(input=>inputMatches(input,path))||f.sources.includes(path)||
      ownsPath(f,path)||(f.externalSources||[]).some(source=>source.path===path)))return false;
    return !path.split('/').some(part=>part==='.'||part==='..')&&
      (path.startsWith('tests/')||path.startsWith('docs/')||path.startsWith('.devcontainer/')||validationPaths.has(path));
  });
}

export function plan(rootDir=root,{changes=[],manual='auto',families=[],event=process.env.GITHUB_EVENT_NAME||'',archive=null}={}) {
  const statuses={
    wasm:wasmStatus(rootDir)
  };
  const jobs=selectJobs(statuses,changes,manual);
  // A compiled-core-only request has no GIS input dependency. Do not expand
  // other families merely to discard their selections afterwards: scoped
  // preparation intentionally leaves their payloads unhydrated.
  if(manual==='wasm'||manual==='wasm-auto')return {statuses,...jobs,dataGenerationDeferred:false,selectedFamilies:[],blockedFamilies:[]};
  const graph=graphStatus(rootDir,{wasm:statuses.wasm,requested:families,force:manual==='all',archive});
  // An automatic validation/presentation push must not repair unrelated stale
  // data. Explicit generation, unknown comparisons and WASM rebuilds retain
  // their existing selection. Keep stale diagnostics available to --check.
  const dataGenerationDeferred=event==='push'&&manual==='auto'&&!families.length&&!jobs.wasm&&
    validationOrPresentationOnly(changes,graph.graph);
  const familyStatuses=dataGenerationDeferred?Object.fromEntries(Object.entries(graph.statuses)
    .map(([id,status])=>[id,{...status,selected:false}])):graph.statuses;
  return {statuses:{...statuses,...familyStatuses},...jobs,dataGenerationDeferred,
    selectedFamilies:manual==='wasm'||manual==='verify'||dataGenerationDeferred?[]:graph.selectedFamilies,
    blockedFamilies:manual==='wasm'||dataGenerationDeferred?[]:graph.blockedFamilies};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  const value=name=>{const index=args.indexOf(name);if(index<0)return undefined;assert.ok(args[index+1]&&!args[index+1].startsWith('--'),'Missing '+name);return args[index+1];};
  const families=(value('--families')||process.env.PANDO_ARTIFACT_FAMILIES||'').split(',').filter(Boolean);
  const options={families,expectedSourceSha:value('--expected-source-sha'),stageDir:value('--stage-dir'),
    expectedRemoteSha:value('--expected-remote-sha'),branch:value('--branch')};
  if(args.includes('--stage'))console.log(JSON.stringify(await stageArtifacts(root,options),null,2));
  else if(args.includes('--publish')) {
    assert.ok(options.expectedRemoteSha&&options.branch,'Publish requires remote SHA and branch');
    console.log(JSON.stringify(publishArtifacts(root,options),null,2));
  } else if(args.includes('--evidence'))console.log(JSON.stringify(artifactEvidence(root,{
    resultSha:value('--result-sha'),expectedSourceSha:options.expectedSourceSha,evidenceFile:value('--evidence-file')}),null,2));
  else {
    const manual=process.env.PANDO_ARTIFACT_SCOPE||'auto';
    const difference=manual==='verify'?{paths:[],fallback:false}:(()=>{
      const result=collectChanges({root,base:process.env.PANDO_ARTIFACT_BASE_SHA||'origin/main',event:process.env.GITHUB_EVENT_NAME||'push'});
      return {paths:result.files,fallback:false};
    })();
    const result=plan(root,{changes:difference.paths,manual,families});
    if(args.includes('--check')) {
      const scope=process.env.PANDO_ARTIFACT_SCOPE||'all';
      const selected=families.length?families:['wasm','wasm-auto'].includes(scope)?['wasm']:['wasm',...artifactGraph(root).filter(f=>!f.manual).map(f=>f.id)];
      assertArtifactsCurrent(result.statuses,selected);
    }
    if(args.includes('--validate-staged')) {
      const staged=execFileSync('git',['diff','--cached','--name-only','-z'],{cwd:root})
        .toString('utf8').split('\0').filter(Boolean);
      assertSafeGeneratedPaths(staged,{wasm:process.env.PANDO_ARTIFACT_WASM==='true',...Object.fromEntries(families.map(id=>[id,true]))},root);
      console.log('Generated-artifact validation completed for generated output scope: '+JSON.stringify(staged));
    }
    if(args.includes('--github-output')) {
      assert.ok(process.env.GITHUB_OUTPUT,'GITHUB_OUTPUT required');
      const pins=json(root,'config/toolchain-versions.json');
      appendFileSync(process.env.GITHUB_OUTPUT,[
        'wasm='+String(result.wasm),
        'selected_families='+JSON.stringify(result.selectedFamilies),
        'blocked_families='+JSON.stringify(result.blockedFamilies),
        'pnpm_version='+pins.pnpm,
        'cmake_version='+pins.cmake,
        'emscripten_version='+pins.emscripten,
        'emsdk_ref='+pins.emsdkCommit
      ].join('\n')+'\n');
    }
    console.log(JSON.stringify({scope:process.env.PANDO_ARTIFACT_SCOPE||'auto',
      status:result.statuses,selected:{wasm:result.wasm,families:result.selectedFamilies,
        bootstrap:result.bootstrap},blocked:result.blockedFamilies,
      dataGenerationDeferred:result.dataGenerationDeferred,
      ...(result.dataGenerationDeferred?{dataGenerationDeferredReason:'automatic validation/presentation-only push outside declared generation ownership'}:{}),
      changedPaths:difference.paths,diffFallback:difference.fallback},null,2));
  }
}
