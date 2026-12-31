#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import {validatePackedRuntimeData} from '../../src/data/external-runtime-data.js';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {mapProjectResourcePath,mapProjectResourcePaths} from '../../src/data/map-project-manifest.js';
import {validateWorldBundle} from '../../src/data/world-bundle-manifest.js';
import {MESH_ALGORITHM_REVISION} from '../../src/rendering/country-mesh-codec.js';
import {verifiedBytesRecipe} from '../../scripts/lib/map-build-recipes.mjs';
import {libraryTransfers} from '../data/library-remote.mjs';
import {prepareLibraryMetadata} from '../data/library-runtime.mjs';
import { pagesFileNeedsByteCheck, publishedPagesFiles, stagedFileIdentity } from '../../scripts/lib/pages-file-receipts.mjs';
import { createMapBuildReuse } from '../../scripts/lib/map-build-reuse.mjs';

const LIMIT_BYTES = 1_000_000_000;
const REQUIRED = ['index.html', '.nojekyll'];
const TOOL_ENTRIES = ['tools/build/stage-monorepo-pages.mjs', 'scripts/lib/frontend-build.mjs',
  'tools/checks/verify-pages-identity.mjs','tools/checks/verify-pages-deployment.mjs'];
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');
const blobHash = bytes => hash('sha1', Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
const within = (root, target) => {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

function gitFiles(root, commit) {
  const output = execFileSync('git', ['ls-tree', '-r', '-l', '-z', commit], {
    cwd: root, maxBuffer: 16 * 1024 * 1024
  });
  return output.toString('utf8').split('\0').filter(Boolean).map(row => {
    const match = /^(\d+) blob ([0-9a-f]{40})\s+(\d+)\t(.+)$/s.exec(row);
    if (!match) throw Error(`Unsupported Git tree entry: ${row.slice(0, 100)}`);
    return { mode: match[1], blob: match[2], bytes: Number(match[3]), path: match[4] };
  });
}

function gitHead(root) {
  return execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
}

function committedBlob(root, file) {
  const bytes = execFileSync('git', ['cat-file', 'blob', file.blob], {
    cwd: root, maxBuffer: Math.max(file.bytes + 1024, 1024 * 1024)
  });
  if (bytes.length !== file.bytes || blobHash(bytes) !== file.blob) {
    throw Error(`Invalid committed Git blob: ${file.path}`);
  }
  return bytes;
}

function isEquivalentCrLfCheckout(working, committed) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const committedText = decoder.decode(committed);
    const workingText = decoder.decode(working);
    if (committedText.includes('\0') || !committedText.includes('\n')) return false;
    return workingText.replace(/\r\n/g, '\n') === committedText;
  } catch {
    return false;
  }
}

export async function readCommittedPagesSources(root, entries = TOOL_ENTRIES) {
  root=realpathSync(root);
  const sourceCommit=gitHead(root),sourceEntries=gitFiles(root,sourceCommit);
  const byPath=new Map(sourceEntries.map(file=>[file.path,file]));
  const readSourceBytes=path=>{
    const file=byPath.get(path);if(!file)throw Error('Uncommitted frontend source: '+path);
    const target=resolve(root,path);
    if(!within(root,target)||!lstatSync(target).isFile()||relative(target,realpathSync(target))!=='')throw Error('Invalid source file: '+path);
    const working=readFileSync(target);if(blobHash(working)===file.blob)return working;
    const committed=committedBlob(root,file);
    if(!working.equals(committed)&&!isEquivalentCrLfCheckout(working,committed))throw Error('Committed frontend source changed or mismatch: '+path);
    return committed;
  };
  readSourceBytes('scripts/lib/frontend-layout.mjs');
  const {readLocalModuleClosure}=await import('../../scripts/lib/frontend-layout.mjs');
  readLocalModuleClosure(entries,readSourceBytes);
  return {sourceCommit,sourceEntries,readSourceBytes};
}

// Select misses before reading the remote archive. Only files selected for
// this Viewer are eligible, even if the private build cache has more records.
export function readArchiveTransfers(entries,readBatch,reuse) {
  const buffers=new Map(),missing=new Map();
  const stats={reused:0,decoded:0,deduplicated:0,reusedBytes:0,decodedBytes:0};
  for(const [path,spec] of entries){
    if(!/^[a-f0-9]{64}$/.test(spec.sha256)||!Number.isSafeInteger(spec.bytes)||spec.bytes<0)
      throw Error('Invalid library transfer identity: '+path);
    reuse?.observe?.('pages-library-bytes',path,spec.sha256);
    if(buffers.has(spec.sha256)||missing.has(spec.sha256)){stats.deduplicated++;continue;}
    const bytes=reuse?.get('pages-library-bytes',spec.sha256,value=>
      Buffer.isBuffer(value)&&value.length===spec.bytes&&hash('sha256',value)===spec.sha256);
    if(bytes!==undefined){
      buffers.set(spec.sha256,bytes);stats.reused++;stats.reusedBytes+=bytes.length;
    }else missing.set(spec.sha256,path);
  }
  if(missing.size){
    const loaded=readBatch([...missing.values()]);
    for(const [digest,path] of missing){
      const bytes=loaded.get(path);
      if(!bytes||bytes.length!==entries.get(path).bytes||hash('sha256',bytes)!==digest)
        throw Error('Pinned library transfer mismatch: '+path);
      reuse?.put('pages-library-bytes',digest,bytes);
      buffers.set(digest,bytes);stats.decoded++;stats.decodedBytes+=bytes.length;
    }
  }
  return {stats,read:path=>buffers.get(entries.get(path).sha256)};
}

async function stageWebPages(rootInput, stageInput, manifestInput, {
  skipChecks = false, projectId = 'default-world', previousDeployment, previousMapBuild, mapBuildOutput, certifiedRasterScope = null,
} = {}) {
  const root = realpathSync(rootInput), stage = resolve(stageInput), manifest = resolve(manifestInput);
  if (relative(root,realpathSync(fileURLToPath(new URL('../../',import.meta.url))))!=='')
    throw Error('Pages staging must run from the checkout it verifies');
  if (process.env.PANDOLAB_WASM_MODULE)throw Error('Pages staging requires the committed WASM artifacts');
  if (within(root, stage) || stage === root) throw Error('Pages stage must be outside the source repository');
  if (within(root, manifest) || manifest === root || within(stage, manifest)) throw Error('Pages evidence must be outside source and stage');
  if (existsSync(stage) || existsSync(manifest)) throw Error('Pages stage or evidence already exists');
  const readyPath=process.env.PANDOLAB_PAGES_MAP_OUTPUT;
  for(const directory of [mapBuildOutput,readyPath].filter(Boolean)){
    const output = resolve(directory);
    if (output === root || within(root, output) || output === stage || within(stage, output)
        || within(output, stage) || within(output, manifest))
      throw Error('Private map reuse output must be outside the Pages artifact and source checkout');
  }
  const {sourceCommit,sourceEntries,readSourceBytes}=await readCommittedPagesSources(root);
  const pin=JSON.parse(readSourceBytes('config/library-data.json'));
  const channel=JSON.parse(readSourceBytes('config/map-channel.json'));
  // Old open sessions still need the last Pages files during cutover.
  if(channel.enabled&&channel.initialRevision!==pin.revision)
    throw Error('During map cutover only the already public fallback edition may be bundled');
  for(const path of ['config/toolchain-versions.json','pnpm-lock.yaml','pnpm-workspace.yaml','package.json','.pnpmfile.mjs',
    'assets/wasm/pandolab-core.manifest.json','assets/wasm/pandolab-core.js','assets/wasm/pandolab-core.wasm'])readSourceBytes(path);
  const {sharedSourceManifest}=await import('./package-shared-core-assets.mjs');
  for(const {path} of sharedSourceManifest(root).inputs)readSourceBytes(path);
  // Prepare only the archive metadata. Stage payloads never go through the
  // working mount, which may intentionally include uncommitted data edits.
  const library=prepareLibraryMetadata({root});
  if(library.repository!==pin.repository||library.revision!==pin.revision)throw Error('Prepared library differs from the committed data pin');
  const {buildFrontendSnapshot,pagesMapKey}=await import('../../scripts/lib/frontend-build.mjs');
  const mapBuildReuse = mapBuildOutput && createMapBuildReuse({ previous: previousMapBuild, output: mapBuildOutput });
  const ready=readyPath?createMapBuildReuse({output:readyPath,local:true,localBudget:{bytes:1024**3,files:4}}):null;
  const analyticOnly=process.env.PANDOLAB_ANALYTIC_ONLY==='1';
  if(certifiedRasterScope!==null&&(!analyticOnly||skipChecks||channel.enabled))throw Error('Certified preview requires bundled analytic mode and all staging checks');
  let snapshot,mapBuildStats;
  const started = performance.now();
  try {
    snapshot=await buildFrontendSnapshot({root,sourceCommit,readSourceBytes,projectId,pinnedArchive:library,
      mapChannel:channel.enabled===true,pagesTransport:true,analyticOnly,certifiedRasterScope,
      pagesMapReuse:ready?.scope(pagesMapKey(root,sourceCommit,projectId,readSourceBytes,projectId==='default-world',analyticOnly)),
      mapBuildReuse,buildProgress:phase=>console.log(`+${Math.round(performance.now()-started)}ms ${phase}`)});
    if(snapshot.dataCommit!==library.revision)throw Error('Prepared library differs from the frontend data pin');
    if(sourceCommit!==gitHead(root))throw Error('Source commit changed during Pages staging');
    const transferEntries=new Map([...snapshot.viewerPaths].filter(path=>!snapshot.assets.has(path)).map(path=>{
      const entry=library.index.files[path];
      if(!path.startsWith('assets/data/')||!entry)throw Error('Missing protected Web URL: '+path);
      return [path,entry];
    }));
    const transferStart=performance.now();
    const transfers=readArchiveTransfers(transferEntries,snapshot.readPinnedRuntimeBatch,
      mapBuildReuse?.scope(verifiedBytesRecipe));
    const writeStart=performance.now();
    const result=stageViewerPayload(snapshot,library,stage,manifest,{
      sourceCommit,sourceEntries,skipChecks,previousDeployment,readLibraryAsset:transfers.read,
    });
    console.log('Pages asset transfer and staging: '+JSON.stringify({...transfers.stats,
      transferMs:Math.round(writeStart-transferStart),stageMs:Math.round(performance.now()-writeStart)}));
    if(mapBuildReuse){
      mapBuildReuse.finish();
      mapBuildStats=mapBuildReuse.stats();
      console.log('Map build reuse: '+JSON.stringify(mapBuildStats));
      if(process.env.GITHUB_OUTPUT){
        // A ready-map hit did not open the record dependency graph. Keep
        // the last complete archive rather than replacing it with only files.
        const operations=Object.entries(mapBuildStats.operations);
        const hasMapRecords=operations.some(([kind,row])=>
          kind!=='pages-library-bytes'&&(row.generated||row.reused||row.retained));
        const generated=hasMapRecords&&operations.some(([,row])=>row.generated>0);
        appendFileSync(process.env.GITHUB_OUTPUT,`map-build-generated=${generated}\n`);
      }
    }
    return result;
  }finally{
    ready?.close();
    mapBuildReuse?.close();
  }
}

// Package the already selected Viewer assets. The Pages entry point verifies
// committed source and prepares the pinned library before invoking this step.
export function stageViewerPayload(snapshot, library, stageInput, manifestInput, {
  sourceCommit, sourceEntries = [], skipChecks = false, readLibraryAsset, previousDeployment,
}) {
  const analytic = snapshot.buildMeta?.globeAnalytic;
  if (analytic && analytic.faceSource !== 'signed-face-index')
    throw Error('Cannot publish without signed face references');
  const stage = resolve(stageInput), manifest = resolve(manifestInput);
  if (within(stage, manifest) || stage === manifest) throw Error('Pages evidence must be outside stage');
  if (existsSync(stage) || existsSync(manifest)) throw Error('Pages stage or evidence already exists');
  if([...snapshot.viewerPaths].some(path=>path.endsWith('/assets/js/workers/core-viewer-session-worker.js')))for(const name of ['pandolab-core.js','pandolab-core.wasm','pandolab-core.manifest.json']){const path='assets/wasm/'+name;if(!snapshot.assets.has(path))throw Error('Missing protected Web URL: '+path);snapshot.viewerPaths.add(path);}
  // Preserve main's source-matched geometry publication gate, resolving
  // manifests through the selected project rather than retired global specs.
  // Optional stale prepared acceleration cannot replace canonical country data.
  const resourcePath=role=>mapProjectResourcePath(snapshot.buildMeta.mapProject,role);
  const world=JSON.parse(snapshot.readPinnedRuntimeAsset(resourcePath('world')));
  validateWorldBundle(world);
  const prepared=JSON.parse(snapshot.readPinnedRuntimeAsset(resourcePath('preparedMeshes')));
  if(snapshot.buildMeta.projectCatalogs.preparedMeshes.current!==false
    &&prepared.algorithmVersion!==MESH_ALGORITHM_REVISION)
    throw Error('Prepared polygon mesh algorithm revision mismatch: expected '
      +MESH_ALGORITHM_REVISION+', received '+prepared.algorithmVersion);
  const payload=new Map(),files=[];
  const baseline = publishedPagesFiles(previousDeployment, library.repository, snapshot.buildMeta.mapProject.projectId);
  for(const path of snapshot.viewerPaths){
    const generated=snapshot.assets.get(path),spec=generated?null:library.index.files[path];
    if(!generated&&(!path.startsWith('assets/data/')||!spec))throw Error('Missing protected Web URL: '+path);
    const bytes=generated?generated.bytes:readLibraryAsset(path),sourcePath=generated?.sourcePath??null;
    const sha256=hash('sha256',bytes);
    if(spec&&(bytes.length!==spec.bytes||sha256!==spec.sha256))throw Error('Pinned library transfer mismatch: '+path);
    payload.set(path,bytes);files.push({path,sourcePath,bytes:bytes.length,sha256,generated:!sourcePath});
  }
  const packed=validatePackedRuntimeData(snapshot.buildMeta.packedRuntimeData??{});
  for(const [path,entry] of Object.entries(packed)){
    const pinned=library.index.files[path],stored=payload.get(entry.url);
    if(!pinned||payload.has(path)||!stored||stored.length!==entry.bytes||hash('sha256',stored)!==entry.sha256||
       pinned.bytes!==entry.decodedBytes||pinned.sha256!==entry.decodedSha256)
      throw Error('Packed catalog differs from pinned library: '+path);
    const decoded=gunzipSync(stored,{maxOutputLength:entry.decodedBytes});
    if(decoded.length!==entry.decodedBytes||hash('sha256',decoded)!==pinned.sha256)
      throw Error('Packed catalog decoding differs from pinned library: '+path);
  }
  for(const path of [...REQUIRED,snapshot.buildMeta.mapProjectManifest.url,...mapProjectResourcePaths(snapshot.buildMeta.mapProject)])
    if(!payload.has(packed[path]?.url??path))throw Error('Missing protected Web URL: '+path);
  const total=files.reduce((n,f)=>n+f.bytes,0);
  if(total>LIMIT_BYTES){
    // A capacity failure must identify its actual published asset owners;
    // never raise the limit or silently drop immutable project resources.
    const category=new Map();
    for(const file of files){
      const segments=file.path.split('/');
      const owner=file.path.startsWith('assets/data/')
        ? segments.slice(0,4).join('/') : segments.slice(0,2).join('/');
      category.set(owner,(category.get(owner)||0)+file.bytes);
    }
    const largest=[...files].sort((a,b)=>b.bytes-a.bytes).slice(0,12)
      .map(({path,bytes})=>({path,bytes}));
    throw Error('Pages site exceeds size limit: '+total+
      '; categories='+JSON.stringify([...category].sort((a,b)=>b[1]-a[1]))+
      '; largest='+JSON.stringify(largest));
  }
  mkdirSync(stage,{recursive:true});
  for(const file of files){
    const output=resolve(stage,file.path);
    if(!within(stage,output))throw Error('Invalid Pages output');
    mkdirSync(dirname(output),{recursive:true});
    writeFileSync(output,payload.get(file.path),{flag:'wx'});
    const previous = baseline?.files.get(file.path);
    if (previous?.sha256 === file.sha256 && previous.bytes === file.bytes) {
      file.stagedIdentity = stagedFileIdentity(output);
    }
  }
  const evidence={schema:'pando-web-pages-staging',productMode:'viewer',projectId:snapshot.buildMeta.mapProject.projectId,sourceCommit,frontendInputSha256:snapshot.sourceSha256,metadataCheck:skipChecks?'skipped':'passed',fileCount:files.length,dataRepository:library.repository,dataCommit:library.revision,bytes:total,limitBytes:LIMIT_BYTES,excludedNativeFiles:sourceEntries.filter(f=>f.path.startsWith('native/')).length,excludedSharedFiles:sourceEntries.filter(f=>f.path.startsWith('shared/')).length,excludedAppFiles:sourceEntries.filter(f=>f.path.startsWith('apps/')).length,files};
  if(Object.keys(packed).length)evidence.packedRuntimeData=packed;
  const reused = files.filter(file => file.stagedIdentity).length;
  evidence.transferScope = {
    previousCommit: baseline?.sourceCommit ?? null,
    checked: files.length - reused,
    reused,
    removed: baseline ? [...baseline.files.keys()].filter(path => !payload.has(path)).length : 0,
  };
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(manifest, JSON.stringify(evidence, null, 2) + '\n');
  return evidence;
}

// Verify the artifact against the original staging receipt before upload.
export function finalizeWebPages(stageInput, manifestInput) {
  const stage = resolve(stageInput), manifest = resolve(manifestInput);
  if (within(stage, manifest) || stage === manifest) throw Error('Pages evidence must be outside stage');
  const evidence = JSON.parse(readFileSync(manifest, 'utf8'));
  if (evidence.schema !== 'pando-web-pages-staging') throw Error('Invalid Pages staging evidence');
  if (!lstatSync(stage).isDirectory())throw Error('Invalid Pages stage directory');
  const remaining = new Map(evidence.files.map(file => [file.path, file]));
  if (remaining.size!==evidence.files.length || remaining.size!==evidence.fileCount)
    throw Error('Invalid Pages staging file count');
  let total = 0;
  function visit(directory, prefix = '') {
    for (const name of readdirSync(directory).sort()) {
      const path = prefix + name, absolute = resolve(directory, name), stat = lstatSync(absolute);
      if (stat.isDirectory()) visit(absolute, path + '/');
      else {
        if (!stat.isFile()) throw Error(`Invalid Pages artifact file: ${path}`);
        const expected = remaining.get(path);
        if (!expected)throw Error(`Unexpected Pages artifact file: ${path}`);
        if (stat.size !== expected.bytes) throw Error(`Changed Pages artifact file: ${path}`);
        if (!pagesFileNeedsByteCheck(evidence, expected)) {
          if (stagedFileIdentity(absolute) !== expected.stagedIdentity)
            throw Error(`Changed Pages artifact file: ${path}`);
        } else if (hash('sha256', readFileSync(absolute)) !== expected.sha256) {
          throw Error(`Changed Pages artifact file: ${path}`);
        }
        total += stat.size;
        remaining.delete(path);
      }
    }
  }
  visit(stage);
  if (remaining.size)throw Error(`Missing Pages artifact file: ${remaining.keys().next().value}`);
  if(total!==evidence.bytes||total>LIMIT_BYTES)throw Error('Invalid Pages staging byte count');
  return evidence;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = name => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]; };
  if (!arg('--stage') || !arg('--manifest')) throw Error('Usage: stage-monorepo-pages.mjs --root ROOT --stage OUT --manifest EVIDENCE [--skip-checks]');
  const scopePath=arg('--certified-raster-scope');
  let certifiedRasterScope=null;
  if(scopePath){if(args.includes('--finalize'))throw Error('Certified scope applies only during staging');const stat=lstatSync(scopePath);if(!stat.isFile()||stat.size>65536)throw Error('Invalid certified raster scope file');certifiedRasterScope=JSON.parse(readFileSync(scopePath,'utf8'));if(!certifiedRasterScope||Object.getPrototypeOf(certifiedRasterScope)!==Object.prototype||Object.keys(certifiedRasterScope).some(k=>!['requests','N','rootDepth','compilerOptions','limits'].includes(k))||Object.keys(certifiedRasterScope.compilerOptions??{}).length)throw Error('Invalid certified preview scope or non-default compiler options');}
  const downloads={requests:0,bytes:0,repeatedRequests:0,repeatedBytes:0};
  const seen=new Set();
  function track({tag,id,start,bytes}){
    const key=[tag,id,start,bytes].join('/');
    downloads.requests++;downloads.bytes+=bytes;
    if(seen.has(key)){downloads.repeatedRequests++;downloads.repeatedBytes+=bytes;}
    seen.add(key);
  }
  if(!args.includes('--finalize'))libraryTransfers.subscribe(track);
  const result = args.includes('--finalize')
    ? finalizeWebPages(arg('--stage'), arg('--manifest'))
    : await stageWebPages(arg('--root') || '.', arg('--stage'), arg('--manifest'), {
      skipChecks: args.includes('--skip-checks'), projectId: arg('--project') ?? 'default-world',
      previousDeployment: arg('--previous-deployment'),
      previousMapBuild: arg('--previous-map-build'), mapBuildOutput: arg('--map-build-output'), certifiedRasterScope,
    });
  if(!args.includes('--finalize')){
    libraryTransfers.unsubscribe(track);
    console.log('Pages library downloads: '+JSON.stringify(downloads));
  }
  process.stdout.write(`${result.fileCount} Web files, ${result.bytes} bytes, ${result.excludedNativeFiles} native, ${result.excludedSharedFiles} shared and ${result.excludedAppFiles} app source files excluded\n`);
  if (result.transferScope) console.log(JSON.stringify(result.transferScope));
}
