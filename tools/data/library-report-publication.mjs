import {edition as remoteEdition,channelHead,storeEdition,publishEdition} from './library-editions.mjs';
import {existsSync,lstatSync,readFileSync} from 'node:fs';
import {defaultRoot,libraryReportEditRoot,libraryReportRoot,reportDigest,libraryOwnerId,plainReportFiles,withLibraryLock} from './library-context.mjs';
import {reportRegistry,writeReportRegistry,checkedReportPath,assertReportSubject,assertRetainedReport} from './library-reports.mjs';

function reportWorkingFiles(root, prefixes, removePaths = [], editRoot = libraryReportEditRoot(root)) {
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.some(path => typeof path !== 'string'
    || !/^reports\/[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(part => part.startsWith('.')))) {
    throw Error('Report completion requires explicit reports/<scope> prefixes.');
  }
  if (!Array.isArray(removePaths) || removePaths.some(path => typeof path !== 'string'
    || !/^reports\/[\w.-]+(?:\/[\w.-]+)+$/.test(path) || path.split('/').some(part => part.startsWith('.'))
    || !prefixes.some(prefix => path === prefix || path.startsWith(prefix + '/')))) {
    throw Error('Report deletion requires explicit paths inside the selected report scopes.');
  }
  for (const path of removePaths) {
    assertReportSubject(root, path);
    if (existsSync(checkedReportPath(editRoot, path.slice(8)))) {
      throw Error(`Remove the working original before publishing its deletion: ${path}`);
    }
  }
  const files = new Map();
  for (const prefix of prefixes) {
    assertReportSubject(root, prefix);
    const scope = checkedReportPath(editRoot, prefix.slice(8));
    const scoped = plainReportFiles(scope);
    if (!scoped.length && !removePaths.some(path => path === prefix || path.startsWith(prefix + '/'))) throw Error(`Empty or missing report scope: ${prefix}`);
    for (const file of scoped) {
      const before = lstatSync(file.path), bytes = readFileSync(file.path), after = lstatSync(file.path);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error(`Report writer is still changing ${file.path}`);
      const logical = prefix + (file.logical ? '/' + file.logical : '');
      assertRetainedReport(logical);
      files.set(logical, { logical, path: file.path, bytes: bytes.length, sha256: reportDigest(bytes) });
    }
  }
  return [...files.values()];
}

function reportPublicationEditRoot(root, owner) {
  if (owner === libraryOwnerId(root)) return libraryReportEditRoot(root);
  if (!Object.hasOwn(reportRegistry(root).owners, owner)) throw Error('Unknown report publication owner.');
  return checkedReportPath(libraryReportRoot(root), `.edits/${owner}`);
}

export function storeReports({root=defaultRoot,prefixes,removePaths=[],expectedRemote,owner=libraryOwnerId(root),push=false,check=false}={}){
  return withLibraryLock(root,()=>{
    if(!check&&owner!==libraryOwnerId(root)&&!expectedRemote)throw Error('Independent publication requires an expected revision');
    const editRoot=reportPublicationEditRoot(root,owner);
    const files=reportWorkingFiles(root,prefixes,removePaths,editRoot);
    const base=channelHead('reports');
    if(expectedRemote!==undefined&&expectedRemote!==base)throw Error('Report channel advanced');
    const parent=remoteEdition(base),index=structuredClone(parent.index),resources=new Map();
    let revision=base;
    if(!check){
      for(const {logical,path,sha256,bytes} of files){
        if(index.files[logical]?.sha256===sha256)continue;
        const body=readFileSync(path);
        if(reportDigest(body)!==sha256)throw Error('Report changed: '+logical);
        resources.set(logical,body);
        index.files[logical]={stored:logical,encoding:'identity',bytes,sha256};
      }
      for(const path of removePaths)delete index.files[path];
      if(resources.size||removePaths.some(path=>parent.index.files[path]))revision=storeEdition(parent,index,resources);
      if(push)publishEdition('reports',base,revision);
    }
    const result=remoteEdition(revision);
    for(const {logical,path,sha256} of files){
      const entry=result.index.files[logical];
      if(entry?.sha256!==sha256||reportDigest(result.decode(entry))!==sha256||reportDigest(readFileSync(path))!==sha256)
        throw Error('Report readback failed: '+logical);
    }
    for(const path of removePaths)if(result.index.files[path])throw Error('Report still present: '+path);
    if((push||check)&&channelHead('reports')!==revision)throw Error('Report channel advanced during verification');
    if(!check){
      const registry=reportRegistry(root),record=registry.owners[owner]??={revision:base};
      record.overrides??={};
      for(const path of [...files.map(f=>f.logical),...removePaths])record.overrides[path]=revision;
      writeReportRegistry(root,registry);
    }
    return {revision,files:files.length,removed:removePaths.length,prefixes};
  });
}
export const publishLibraryReports=options=>storeReports({...options,check:false,push:true});
export const checkLibraryReports=options=>storeReports({...options,check:true,push:false});
