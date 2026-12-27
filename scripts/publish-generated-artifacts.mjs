import {edition as remoteEdition,channelHead,requireAncestor} from '../tools/data/library-editions.mjs';
// Generated-artifact publication transaction: compile/ABI checks run in the workflow,
// then locally commit WASM and Web outputs before one guarded push.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { root, OUTPUTS, wasmStatus, assertArtifactsCurrent, assertSafeGeneratedPaths } from './generated-artifact-plan.mjs';
import { artifactGraph, graphStatus, stageArtifacts, publishArtifacts, assertBranchState,
  artifactEvidence, verifyArtifactFamilies } from './lib/generated-artifact-graph.mjs';
import {libraryConfig,libraryCheckout,libraryMaterializedRoot} from "../tools/data/library-context.mjs";
import {storeLibraryData} from "../tools/data/library-store.mjs";
import {prepareLibraryData} from "../tools/data/library-runtime.mjs";

const git=(cwd,args)=>execFileSync('git',args,{cwd,maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']}).toString('utf8').trim();
const paths=(cwd,args)=>git(cwd,[...args,'-z']).split('\0').filter(Boolean);
const validWorkBranch = branch => /^work\/[a-z0-9][a-z0-9-]{0,63}$/.test(branch);

// Only a proven fast-forward makes a running CI attempt superseded. A rewritten
// or missing remote branch still fails closed; never force-update application refs.
function classifySupersededArtifactSource(cwd,{expectedSourceSha,branch,remote='origin'}={}) {
  assert.ok(validWorkBranch(branch),'ARTIFACT_WORK_BRANCH_REQUIRED: '+branch);
  assert.match(expectedSourceSha||'',/^[a-f0-9]{40}$/,'ARTIFACT_SOURCE_SHA_REQUIRED');
  const ref='refs/heads/'+branch;
  const remoteHead=git(cwd,['ls-remote',remote,ref]).split(/\s/)[0];
  assert.match(remoteHead||'',/^[a-f0-9]{40}$/,'ARTIFACT_REMOTE_HEAD_MISSING');
  if(remoteHead===expectedSourceSha)return null;
  git(cwd,['fetch','--no-tags','--depth=100',remote,ref]);
  assert.equal(git(cwd,['rev-parse','FETCH_HEAD']),remoteHead,
    'ARTIFACT_REMOTE_MOVED_DURING_SUPERSESSION_CHECK');
  try {execFileSync('git',['merge-base','--is-ancestor',expectedSourceSha,remoteHead],{cwd,stdio:'ignore'});}
  catch {throw Error('ARTIFACT_REMOTE_BRANCH_CHANGED_NON_FAST_FORWARD: '+branch);}
  return Object.freeze({sourceSha:expectedSourceSha,remoteHead,branch});
}

// The library checkout is pinned to the source revision, while a generated
// result is published to the *application* work branch (not index.branch,
// which records the previous author's source branch). Only a missing target
// or a target still at the exact pinned SHA can be published. A non-force Git
// push remains the final race guard.
function assertLibraryPublicationBase({pinnedRevision,checkoutHead,targetBranch,targetRemote}){
  assert.match(pinnedRevision,/^[a-f0-9]{40}$/,'ARTIFACT_LIBRARY_PIN_INVALID');
  assert.ok(validWorkBranch(targetBranch),'ARTIFACT_LIBRARY_TARGET_BRANCH_INVALID: '+targetBranch);
  assert.equal(checkoutHead,pinnedRevision,
    'ARTIFACT_LIBRARY_BASE_NOT_PINNED: preserve pending library checkout history and retry from the exact pinned revision');
  if(targetRemote) {
    assert.match(targetRemote,/^[a-f0-9]{40}$/,'ARTIFACT_LIBRARY_REMOTE_SHA_INVALID');
    assert.equal(targetRemote,pinnedRevision,
      'ARTIFACT_LIBRARY_TARGET_ADVANCED: retain the published branch and reconcile its history before generating');
  }
  return Object.freeze({branch:targetBranch,base:pinnedRevision,creatingTarget:!targetRemote});
}

// Archive validated mounted outputs through their storage owner. Application
// Git receives only the paired revision, never the mounted payload itself.
function archiveGeneratedLibraryOutputs(cwd,changed,{store=storeLibraryData,prepare=prepareLibraryData}={}){
  if(!existsSync(resolve(cwd,'config/library-data.json')))return{changedPaths:changed,libraryRevision:null};
  const before=libraryConfig(cwd),mounted=path=>before.mounts.some(mount=>mount!=='geography'&&(path===mount||path.startsWith(mount+'/')));
  const runtime=changed.filter(mounted);if(!runtime.length)return{changedPaths:changed,libraryRevision:null};
  const prefixes=[...new Set(runtime.map(path=>path.startsWith('assets/data/territorial-entities/')?'assets/data/territorial-entities':path))];
  const record=JSON.parse(readFileSync(resolve(libraryMaterializedRoot(cwd),'.cache-owner.json'))),selected=new Set(runtime);
  for(const [path,file]of Object.entries(record.files))if(file.storage==='private'&&!selected.has(path)&&prefixes.some(prefix=>path===prefix||path.startsWith(prefix+'/')))throw Error('ARTIFACT_UNRELATED_RUNTIME_WIP: '+path);
  if(store===storeLibraryData){
    const targetBranch=git(cwd,['symbolic-ref','--short','HEAD']);
    const remoteTarget=channelHead(targetBranch);
    assertLibraryPublicationBase({pinnedRevision:before.revision,checkoutHead:remoteTarget,targetBranch,targetRemote:remoteTarget});
    const index=remoteEdition(remoteTarget).index,pinned=remoteEdition(before.revision).index;
    for(const path of new Set([...Object.keys(index.files),...Object.keys(pinned.files)]))if(!path.startsWith('reports/')&&!prefixes.some(prefix=>path===prefix||path.startsWith(prefix+'/')))assert.equal(index.files[path]?.sha256,pinned.files[path]?.sha256,'ARTIFACT_LIBRARY_BASE_RUNTIME_CHANGED: '+path);
  }
  const revision=store({root:cwd,push:true,prefixes,expectedRevision:before.revision,expectedBranch:git(cwd,['branch','--show-current']),...(git(cwd,['branch','--show-current'])==='work/active'?{expectedAppBranch:'work/active'}:{})}),after=libraryConfig(cwd);
  assert.equal(after.revision,revision,'ARTIFACT_LIBRARY_PIN_NOT_STORED');
  assert.deepEqual({...after,revision:before.revision},before,'ARTIFACT_UNEXPECTED_LIBRARY_CONFIG_CHANGE');
  prepare({root:cwd,fetch:true,purpose:'viewer'});
  return{changedPaths:[...changed.filter(path=>!mounted(path)),'config/library-data.json'],libraryRevision:revision};
}

function commitOutputs(cwd,changed,families,message) {
  if(!changed.length)return false;
  assertSafeGeneratedPaths(changed,Object.fromEntries(families.map(id=>[id,true])),cwd);
  const archived=archiveGeneratedLibraryOutputs(cwd,changed);
  git(cwd,['add','-A','--',...archived.changedPaths]);
  git(cwd,['diff','--cached','--check']);
  const staged=paths(cwd,['diff','--cached','--name-only']);
  assertSafeGeneratedPaths(staged.filter(path=>!(archived.libraryRevision&&path==='config/library-data.json')),Object.fromEntries(families.map(id=>[id,true])),cwd);
  if(!staged.length)return false;
  // Source-matched results use explicitly selected core checks.
  const marker=' [skip ci]';
  git(cwd,['commit','-m',message+marker]);return true;
}

async function publishGeneratedArtifacts(cwd=root,{
  scope='auto',expectedSourceSha,branch,wasmBuilt=false,
  baseSha='',
  stagePrefix='build-native/generated-artifacts/publication',evidenceFile='build-native/generated-artifacts/artifact-evidence.json',
  beforeFinalGuard=()=>{},
}={}) {
  assert.ok(['auto','wasm','all','verify'].includes(scope),'ARTIFACT_INVALID_SCOPE: '+scope);
  assert.ok(validWorkBranch(branch),'ARTIFACT_WORK_BRANCH_REQUIRED: '+branch);
  assertBranchState(cwd,{expectedSourceSha,expectedRemoteSha:expectedSourceSha,branch});
  if(!/^[a-f0-9]{40}$/.test(baseSha)||/^0+$/.test(baseSha)) {
    try {baseSha=git(cwd,['rev-parse',expectedSourceSha+'^']);}
    catch {baseSha=expectedSourceSha;}
  }
  assertArtifactsCurrent({wasm:wasmStatus(cwd)});
  // WASM owns only its three compiled assets; it needs no materialized data graph.
  const dataFamilies=scope==='wasm'?[]:artifactGraph(cwd).filter(f=>!f.manual).map(f=>f.id);
  const commits=[];
  if(scope==='verify') {
    assert.equal(git(cwd,['status','--porcelain=v1','--untracked-files=all']),'','ARTIFACT_DIRTY_VERIFICATION_CHECKOUT');
    const current=graphStatus(cwd);
    assertArtifactsCurrent(current.statuses,dataFamilies);
    await verifyArtifactFamilies(cwd,dataFamilies);
  } else {
    const modified=[...new Set([
      ...paths(cwd,['diff','--name-only','HEAD']),
      ...paths(cwd,['ls-files','--others','--exclude-standard']),
    ])];
    assertSafeGeneratedPaths(modified,{wasm:wasmBuilt},cwd);
    if(wasmBuilt&&commitOutputs(cwd,OUTPUTS.wasm,['wasm'],'build(artifacts): publish verified shared WASM'))
      commits.push({phase:'wasm',sha:git(cwd,['rev-parse','HEAD'])});
    assert.equal(git(cwd,['status','--porcelain=v1','--untracked-files=all']),'','ARTIFACT_DIRTY_SOURCE_CHECKOUT');
    if(scope!=='wasm') {
      const selection=graphStatus(cwd,{force:scope==='all'});
      assert.deepEqual(selection.blockedFamilies,[],'ARTIFACT_BLOCKED_GENERATION');
      const families=selection.selectedFamilies;
      if(families.length) {
        if(process.env.GITHUB_ACTIONS==='true'&&existsSync(resolve(cwd,'config/library-data.json'))&&!process.env.PANDOLAB_LIBRARY_WRITE_TOKEN)throw Error('ARTIFACT_LIBRARY_WRITE_TOKEN_REQUIRED: configure the storage-repository-only Actions secret before generation');
        const sourceSha=git(cwd,['rev-parse','HEAD']),stageDir=stagePrefix+'-web';
        await stageArtifacts(cwd,{families,expectedSourceSha:sourceSha,stageDir});
        const publication=publishArtifacts(cwd,{stageDir,expectedSourceSha:sourceSha,
          expectedRemoteSha:expectedSourceSha,branch});
        if(commitOutputs(cwd,publication.changedPaths,families,'build(artifacts): publish verified '+families.join(', ')))
          commits.push({phase:'web',sha:git(cwd,['rev-parse','HEAD']),families});
      }
      assertArtifactsCurrent(graphStatus(cwd).statuses,dataFamilies);
    }
  }
  const resultSha=git(cwd,['rev-parse','HEAD']);
  const evidence=artifactEvidence(cwd,{resultSha,expectedSourceSha,evidenceFile,
    families:scope==='wasm'?[]:dataFamilies});
  // This is the only remote write. A normal fast-forward push also protects the
  // small race between ls-remote and push; force/lease pushes are never used.
  await beforeFinalGuard({resultSha,commits});
  assertBranchState(cwd,{expectedSourceSha:resultSha,expectedRemoteSha:expectedSourceSha,branch});
  let pushed=false;
  if(scope!=='verify'&&resultSha!==expectedSourceSha) {
    git(cwd,['push','origin','HEAD:refs/heads/'+branch]);pushed=true;
  }
  return {sourceSha:expectedSourceSha,resultSha,baseSha,branch,scope,pushed,commits,
    verifiedScope:evidence.verifiedScope,evidenceFile};
}

// The normal publication function retains its strict remote guard. The CI
// adapter distinguishes only a verified descendant from a dangerous rewrite.
async function publishArtifactsFromWorkflow(cwd=root,options={}) {
  try {return {...await publishGeneratedArtifacts(cwd,options),superseded:false};}
  catch(error) {
    if(error?.code!=='ERR_ASSERTION'||!String(error.message).startsWith('ARTIFACT_REMOTE_BRANCH_CHANGED'))throw error;
    const moved=classifySupersededArtifactSource(cwd,options);
    if(!moved)throw error;
    return {sourceSha:options.expectedSourceSha,resultSha:options.expectedSourceSha,
      baseSha:options.baseSha||'',branch:options.branch,scope:options.scope||'auto',
      pushed:false,commits:[],verifiedScope:[],evidenceFile:null,
      superseded:true,supersededBy:moved.remoteHead};
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const result=await publishArtifactsFromWorkflow(root,{scope:process.env.PANDO_ARTIFACT_SCOPE||'auto',
    expectedSourceSha:process.env.GITHUB_SHA,branch:process.env.GITHUB_REF_NAME,
    wasmBuilt:process.env.PANDO_ARTIFACT_WASM==='true',baseSha:process.env.PANDO_ARTIFACT_BASE_SHA||''});
  if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,'result_sha='+result.resultSha+'\nbase_sha='+result.baseSha+'\npushed='+result.pushed+'\nsuperseded='+result.superseded+'\n');
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    result.superseded ? 'Generated-artifact source superseded: '+result.sourceSha+' -> '+result.supersededBy+' (no publish / Viewer preview dispatch).\n' :
    `Generated-artifact source: \`${result.sourceSha}\`\n\nVerified result: \`${result.resultSha}\`\n\n`+
    `Scope: ${result.verifiedScope.join(', ')}. Remote push: ${result.pushed}.\n`);
  console.log(JSON.stringify(result,null,2));
}
