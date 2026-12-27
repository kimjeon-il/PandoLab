import {execFileSync} from "node:child_process";
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {isAbsolute,relative,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {defaultRoot,git,libraryConfig,libraryReportRoot,libraryReportEditRoot,librarySharedCheckout,withLibraryLock} from "./library-context.mjs";
import {compactDuplicatePacks,evictRemoteLooseBlobs,pruneUnreferencedLooseObjects,pruneVerifiedPackedLooseObjects,gitPackRetirementGuard} from "./library-git.mjs";
import {prepareLibraryData,prepareLibraryMetadata,mountLibraryInputs,beginLibraryWrite,endLibraryWrite,withLibraryWrite,retireLibraryRuntimeCaches,currentLibraryStoragePins} from "./library-runtime.mjs";
import {publishLibraryReports,checkLibraryReports} from "./library-report-publication.mjs";
import {storeLibraryData,storeLocalTerritorialRetirement,storeLsibDisplay,publishLibraryRuntime} from "./library-store.mjs";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (['--archive-public-file','--restore-public-file'].includes(process.argv[2])) {
    const {libraryReleaseStore,archiveRemoteFile,restoreRemoteFile}=await import('./library-remote.mjs');
    const [action,id,file,object,bytes,sha256]=process.argv.slice(2);
    const writable=action==='--archive-public-file';
    if(!file||isAbsolute(file)||file.split(/[\\/]/).some(part=>!part||part==='.'||part==='..')||
        process.argv.length!==(writable?5:8))throw Error('Specify a release ID and one relative file path. Restoration also needs object, byte count and SHA-256.');
    const store=await libraryReleaseStore(Number(id),{writable});
    if(writable)console.log(JSON.stringify(await archiveRemoteFile(store,process.cwd(),file)));
    else await restoreRemoteFile(store,{object,bytes:Number(bytes),sha256},process.cwd(),file);
  } else if (process.argv[2] === '--publish-runtime') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const prefixes=process.argv.filter(arg=>arg.startsWith('--include-prefix=')).map(arg=>arg.slice(17));
    const expectedRemote=process.argv.find(arg=>arg.startsWith('--expected-remote='))?.slice(18);
    const branch=process.argv.find(arg=>arg.startsWith('--branch='))?.slice(9);
    const sourceRevision=process.argv.find(arg=>arg.startsWith('--source-revision='))?.slice(18);
    console.log(JSON.stringify(publishLibraryRuntime({
      root,prefixes,expectedRemote,branch,sourceRevision,connectViewer:branch==='work/active',
    })));
  } else if (['--store-local-lsib-display', '--store-local-lsib-history'].includes(process.argv[2])) {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const historical=process.argv[2]==='--store-local-lsib-history';
    const candidate=process.argv.find(arg=>arg.startsWith('--candidate='))?.slice(12);
    const displayValidFrom=process.argv.find(arg=>arg.startsWith('--display-valid-from='))?.slice(21);
    const reviewedHash=process.argv.find(arg=>arg.startsWith('--candidate-sha256='))?.slice(19);
    const includeSameSource=process.argv.includes('--include-same-source');
    if(!candidate||!/^[a-f0-9]{64}$/.test(reviewedHash??''))
      throw Error('Specify --candidate and --candidate-sha256 for the LSIB display');
    if(historical?displayValidFrom:!displayValidFrom||includeSameSource)
      throw Error('Use --display-valid-from for current LSIB or --include-same-source to extend historical LSIB scope');
    const bytes=readFileSync(resolve(candidate));
    if(createHash('sha256').update(bytes).digest('hex')!==reviewedHash)throw Error('LSIB candidate differs from the verified bytes');
    console.log(JSON.stringify(await storeLsibDisplay({root,displayValidFrom,historical,includeSameSource,sourceBytes:gzipSync(bytes)})));
  } else if (process.argv[2] === '--store-local-retirement') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const manifestPath=process.argv.find(arg=>arg.startsWith('--retirement-manifest='))?.slice('--retirement-manifest='.length);
    if(!manifestPath)throw Error('An explicit retirement manifest is required');
    const retirement=JSON.parse(readFileSync(resolve(manifestPath),'utf8'));
    const {sphericalCore}=await import('../build/load-spherical-core.mjs');
    await import('../../src/rendering/workers/polygon-mesh-core.js');
    const engine=globalThis.PandoLabPolygonMeshCore;
    engine.setSharedCore(sphericalCore);
    const replacementPath=process.argv.find(arg=>arg.startsWith('--replacement-source='))?.slice('--replacement-source='.length);
    const replacementSource=replacementPath&&readFileSync(resolve(replacementPath));
    console.log(JSON.stringify(await storeLocalTerritorialRetirement({root,retirement,engine,replacementSource})));
  } else if (process.argv[2] === '--retire-runtime-caches') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    console.log(JSON.stringify(retireLibraryRuntimeCaches({root})??{status:'unchanged'}));
  } else if (process.argv[2] === '--prune-packed-loose') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    console.log(JSON.stringify(withLibraryLock(root,()=>pruneVerifiedPackedLooseObjects(librarySharedCheckout(root)))));
  } else if (process.argv[2] === '--evict-remote-loose') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const app=process.argv.includes('--app');
    const assertIdle=gitPackRetirementGuard();
    const result=withLibraryLock(root,()=>evictRemoteLooseBlobs(app?root:librarySharedCheckout(root),{
      apply:process.argv.includes('--apply'),packs:process.argv.includes('--packs')||process.argv.includes('--mixed-packs'),mixedPacks:process.argv.includes('--mixed-packs'),protectedRevisions:app?[]:currentLibraryStoragePins(root),assertIdle,
    }));
    console.log(JSON.stringify(result));
  } else if (process.argv[2] === '--retire-unreferenced-loose') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const app=process.argv.includes('--app');
    const result=withLibraryLock(root,()=>pruneUnreferencedLooseObjects(app?root:librarySharedCheckout(root),{
      apply:process.argv.includes('--apply'),protectedRevisions:app?[]:currentLibraryStoragePins(root),assertIdle:gitPackRetirementGuard(),
    }));
    console.log(JSON.stringify(result));
  } else if (process.argv[2] === '--compact-git-duplicates') {
    const root=process.argv.find(arg=>arg.startsWith('--root='))?.slice(7)||defaultRoot;
    const assertIdle=gitPackRetirementGuard();
    assertIdle();
    const result=withLibraryLock(root,()=>compactDuplicatePacks(librarySharedCheckout(root),{assertIdle,recoverAdditions:true}));
    console.log(JSON.stringify({...result,deleted:result.deleted?.length}));
  } else if (process.argv[2] === '--prepare-metadata') {
    const root = process.argv.find(arg => arg.startsWith('--root='))?.slice(7) || defaultRoot;
    const { repository, revision } = prepareLibraryMetadata({ root });
    console.log(`Library metadata prepared: ${repository}@${revision}`);
  } else if (process.argv[2]?.startsWith('--mount-inputs=')) {
    const root = process.argv.find(arg => arg.startsWith('--root='))?.slice(7);
    if (!root) throw Error('Explicit reproduction root is required');
    console.log(mountLibraryInputs({ source: process.argv[2].slice(15), root }));
  } else if (process.argv[2] === '--begin-write' || process.argv[2] === '--end-write' || process.argv[2] === '--with-write') {
    const root = process.argv.find(arg => arg.startsWith('--root='))?.slice(7) || defaultRoot;
    if (process.argv[2] === '--end-write') endLibraryWrite({ root, id: process.argv.find(arg => arg.startsWith('--lease-id='))?.slice(11) });
    else {
      const prefixes = process.argv.filter(arg => arg.startsWith('--include-prefix=')).map(arg => arg.slice(17));
      if (process.argv[2] === '--begin-write') console.log(JSON.stringify(beginLibraryWrite({ root, prefixes, pid: Number(process.argv.find(arg => arg.startsWith('--writer-pid='))?.slice(13) || process.pid) })));
      else {
        const at = process.argv.indexOf('--'); if (at < 0 || at === process.argv.length - 1) throw Error('A scoped writer command is required');
        let status = 0;
        withLibraryWrite({ root, prefixes }, lease => { try { execFileSync(process.argv[at + 1], process.argv.slice(at + 2), { cwd: root, stdio: 'inherit', env: { ...process.env, PANDOLAB_LIBRARY_WRITE_LEASE: lease.id } }); } catch (error) { status = error.status || 1; } });
        process.exitCode = status;
      }
    }
  } else if (process.argv[2] === '--report-edit-root') {
    console.log(libraryReportEditRoot(process.argv[3] || defaultRoot));
  } else if (process.argv[2] === '--report-root') {
    console.log(libraryReportRoot(process.argv[3] || defaultRoot));
  } else {
  const prefixes = process.argv.filter(arg => arg.startsWith('--include-prefix=')).map(arg => arg.slice('--include-prefix='.length));
  if (process.argv.includes('--publish-reports') || process.argv.includes('--check-reports')) {
    const root = process.argv.find(arg => arg.startsWith('--root='))?.slice(7) || defaultRoot;
    const operation = process.argv.includes('--publish-reports') ? publishLibraryReports : checkLibraryReports;
    const removePaths = process.argv.filter(arg => arg.startsWith('--remove-path=')).map(arg => arg.slice(14));
    const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
    console.log(JSON.stringify(operation({ root, prefixes, removePaths, expectedRemote: option('expected-remote'), owner: option('report-owner') })));
  } else {
  const separator = process.argv.indexOf('--');
  const selected = separator < 0 ? [] : process.argv.slice(separator + 1).filter(path => !path.startsWith('-'));
  if (!prefixes.length && process.argv.includes('--store-and-stage')) for (const path of selected) {
    let logical = relative(defaultRoot, resolve(defaultRoot, path)).replaceAll('\\', '/');
    const original = relative(libraryReportRoot(defaultRoot), resolve(defaultRoot, path)).replaceAll('\\', '/');
    if (!original.startsWith('../') && !isAbsolute(original)) logical = 'reports/' + original;
    logical = logical.split(/[*?[]/)[0].replace(/\/$/, '');
    if (libraryConfig().mounts.some(mount => logical === mount || logical.startsWith(mount + '/'))) prefixes.push(logical);
  }
  const storeOptions = { push: process.argv.includes('--push'), prefixes: prefixes.length ? prefixes : null,
    removePaths: process.argv.filter(arg => arg.startsWith('--remove-path=')).map(arg => arg.slice(14)),
    retirement: process.argv.some(arg=>arg.startsWith("--retirement-manifest="))?JSON.parse(readFileSync(resolve(process.argv.find(arg=>arg.startsWith("--retirement-manifest=")).slice("--retirement-manifest=".length)))):null };
  if (process.argv.includes('--store-and-stage')) {
    if (prefixes.length) storeLibraryData(storeOptions);
    const root = defaultRoot, mounts = libraryConfig(root).mounts;
    const paths = process.argv.slice(process.argv.indexOf('--') + 1).filter(path => !path.startsWith('-')).filter(path => {
      const logical = relative(root, resolve(root, path)).replaceAll('\\', '/');
      return !isAbsolute(path) && !logical.startsWith('../') && !mounts.some(mount => logical === mount || logical.startsWith(mount + '/'));
    });
    git(root, ['add', '--', 'config/library-data.json', ...paths]);
  } else if (process.argv.includes('--store')) console.log(`Library stored: ${storeLibraryData(storeOptions)}`);
  else {
    const root = process.argv.find(arg => arg.startsWith('--root='))?.slice(7) || defaultRoot;
    const purpose = process.argv.find(arg => arg.startsWith('--purpose='))?.slice(10) || 'viewer';
    const projectId=process.argv.find(arg=>arg.startsWith('--project='))?.slice('--project='.length)
      ??(purpose==='viewer'?'default-world':null);
    const result = prepareLibraryData({ root, purpose, prefixes, projectId });
    console.log(`Library prepared (${purpose}): ${result.repository}@${result.revision}`);
  }
  }
  }
}
