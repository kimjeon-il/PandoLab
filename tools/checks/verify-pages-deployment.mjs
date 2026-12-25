import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { createExternalRuntimeDataFetch, openPublishedMap } from '../../src/data/external-runtime-data.js';
import {rejectPreviewOnlyDeployment} from '../../scripts/lib/globe-analytic-coarse-preview-spool.mjs';
import { pagesFileNeedsByteCheck } from '../../scripts/lib/pages-file-receipts.mjs';

// Transfer checks only: semantic data checks belong to the selected data task.
export async function verifyPagesDeployment({ baseUrl, evidence, fetchFn = globalThis.fetch }) {
  rejectPreviewOnlyDeployment(evidence);
  if (evidence?.schema !== 'pando-web-pages-staging'
    || !/^[a-f0-9]{40}$/.test(evidence.sourceCommit) || !/^[a-f0-9]{40}$/.test(evidence.dataCommit)) {
    throw new Error('Missing deployment identity');
  }
  const files = evidence.files;
  if (!Array.isArray(files) || files.some(file => !/^[\w./-]+$/.test(file.path)
    || file.path.startsWith('/') || file.path.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('Invalid deployment artifact path');
  }
  const identityPath = 'assets/js/build-meta.js';
  const liveProbe = file => file.path === 'index.html' || file.path === identityPath
    || /^assets\/js\/(?:viewer|modules\/[\w-]+)\.js$/.test(file.path)
    || /^assets\/worker-runtime\/[a-f0-9]{32}\/assets\/js\/(?:workers|modules)\/[\w-]+\.js$/.test(file.path)
    || file.path.startsWith('assets/data/') && /\/(?:current|index|manifest)\.json$/.test(file.path)
    || /^assets\/data\/.*\.json\.[a-f0-9]{64}\.gz$/.test(file.path)
    || /^assets\/data\/display-land\/sha256-[a-f0-9]{64}\.json\.gz$/.test(file.path)
    || /^assets\/data\/display-boundaries\/sha256-[a-f0-9]{64}\.json\.gz$/.test(file.path)
    || /^assets\/world-geometry\/sha256-[a-f0-9]{64}\.bin$/.test(file.path);
  const identity = files.find(file => file.path === identityPath);
  if (!identity || !files.some(file => file.path === 'index.html')) {
    throw new Error('Missing deployment identity files');
  }
  const selected = files.filter(file => {
    if (file.path === identityPath) return false;
    if (!evidence.transferScope?.previousCommit) return liveProbe(file);
    return !file.path.split('/').some(part => part.startsWith('.')) && pagesFileNeedsByteCheck(evidence, file);
  });
  async function verify(file) {
    const url = new URL(file.path, baseUrl);
    url.searchParams.set('deployment', evidence.sourceCommit);
    // A transient Pages 503 should not restart thousands of verified transfers.
    const request = () => fetchFn(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    let response = await request();
    for (const delay of [500, 1500]) {
      if (response.status !== 503) break;
      if (response.body) await response.body.cancel();
      await setTimeout(delay);
      response = await request();
    }
    if (!response.ok) throw new Error(`Deployment HTTP ${response.status}: ${file.path}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
      throw new Error(`Deployment asset mismatch: ${file.path}`);
    }
    return bytes;
  }
  const identityBytes = await verify(identity);
  const buildMeta = JSON.parse(identityBytes.toString().match(/Object\.freeze\(([\s\S]*)\);\s*$/)?.[1] || 'null');
  if(buildMeta?.globeAnalytic?.historicRolePrograms?.coarseOnly===true)throw Error('Historic coarse-only preview cannot enter public deployment');
  if (buildMeta?.sourceCommit !== evidence.sourceCommit || buildMeta?.dataCommit !== evidence.dataCommit || !buildMeta?.dataRevision)
    throw new Error('Deployment build/data identity mismatch');
  if (JSON.stringify(buildMeta.externalRuntimeData || null) !== JSON.stringify(evidence.externalRuntimeData || null))
    throw new Error('Deployment external data identity mismatch');
  if(JSON.stringify(buildMeta.packedRuntimeData||null)!==JSON.stringify(evidence.packedRuntimeData||null))
    throw new Error('Deployment packed catalog identity mismatch');
  // Bound simultaneous transfers even when a new catalog introduces many
  // packets. A failed batch settles before the CLI retries.
  for (let offset = 0; offset < selected.length; offset += 8) {
    const results = await Promise.allSettled(selected.slice(offset, offset + 8).map(verify));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  let checkedExternalCatalogs = 0;
  const liveMap=await openPublishedMap(buildMeta,{fetchFn,signal:AbortSignal.timeout(30000)});
  if (liveMap.publication) {
    const path=liveMap.mapProjectManifest.url;
    const response=await createExternalRuntimeDataFetch({meta:liveMap,fetchFn})(new URL(path,baseUrl),{signal:AbortSignal.timeout(30000)});
    if(!response.ok||createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex')!==liveMap.mapProjectManifest.sha256)
      throw Error('Published map project identity mismatch');
    checkedExternalCatalogs++;
  } else if (evidence.externalRuntimeData||buildMeta.packedRuntimeData) {
    const runtimeFetch=createExternalRuntimeDataFetch({meta:buildMeta,fetchFn});
    for (const path of new Set(Object.values(buildMeta.projectCatalogs).map(item=>item.catalog))) {
      const response=await runtimeFetch(new URL(path,baseUrl),{signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw Error('Deployment catalog HTTP '+response.status+': '+path);
      await response.arrayBuffer();
      checkedExternalCatalogs++;
    }
  }
  return { sourceCommit: evidence.sourceCommit, dataCommit: evidence.dataCommit, checkedFiles: selected.length + 1, checkedExternalCatalogs,
    ...(liveMap.publication?{publishedMap:liveMap.dataCommit,manifestSha256:liveMap.publication.sha256}:{}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = name => { const at = process.argv.indexOf(name); return at < 0 ? null : process.argv[at + 1]; };
  const evidence = JSON.parse(readFileSync(arg('--manifest'), 'utf8'));
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await verifyPagesDeployment({ baseUrl: arg('--url'), evidence });
      if (arg('--output')) writeFileSync(arg('--output'), JSON.stringify(result, null, 2) + '\n');
      console.log(JSON.stringify(result));
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      console.error(`Deployment verification attempt ${attempt}: ${error.message}`);
      await setTimeout(10000);
    }
  }
}
