import {edition as remoteEdition,channelHead,storeEdition,publishEdition,planEdition} from './library-editions.mjs';
import {isDeepStrictEqual} from 'node:util';
import {posix} from 'node:path';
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

// Recovery manifests may combine generated snapshots with original sources.
// Only remove complete generated entries, never one part of a source.
function retainedManifest(key,body,remove) {
  if(!/^reports\/development\/storage\/[^/]+\/manifest\.json$/.test(key))return body;
  const root=posix.dirname(key)+'/', affected=[...remove.keys()].filter(path=>path.startsWith(root+'objects/'));
  if(!affected.length)return body;
  const manifest=JSON.parse(body), removed=new Set();
  manifest.entries=manifest.entries.filter(entry=>{
    const members=entry.resources.map(r=>root+r.file);
    if(!members.some(path=>remove.has(path)))return true;
    if(!entry.path.startsWith('assets/data/builtin-world/generated/') ||
        !members.every(path=>remove.has(path)))throw Error('Incomplete or original recovery entry');
    for(const path of members)removed.add(path);
    return false;
  });
  if(!manifest.entries.length || affected.some(path=>!removed.has(path)))throw Error('Unmatched recovery removal');
  return Buffer.from(JSON.stringify(manifest,null,2)+'\n');
}

// A private draft can still contain files superseded by individual owner
// selections. Rebuild from its original parent, never from the draft itself:
// inheriting its locations would leave the replacement reading retired packs.
export function planReportDraftCompaction({draft,parent,registry,owner,published,remove=new Map()}) {
  const id=draft.revision, record=registry.owners[owner];
  if(!draft.draft || !record || parent.draft || published.draft || draft.parent!==parent.revision
      || draft.base!==parent.revision || record.revision!==parent.revision
      || draft.reviewRecords?.length || draft.index.verification || !/^[a-f0-9]{40}$/.test(id))
    throw Error('Expected a standalone owner report draft');
  for(const [name,other] of Object.entries(registry.owners)){
    if(other.revision===id || (name!==owner && Object.values(other.overrides??{}).includes(id)))
      throw Error('Another selection requires this draft');
  }
  const selected=new Set(Object.keys(record.overrides??{}).filter(key=>record.overrides[key]===id));
  if(!selected.size || [...selected].some(key=>!Object.hasOwn(draft.locations,key)))
    throw Error('Incomplete owner selection');
  for(const key of remove.keys()){
    const manifest=key.replace(/\/objects\/[^/]+$/, '/manifest.json');
    if(key.startsWith('reports/development/storage/') &&
        (manifest===key || !selected.has(manifest) || remove.has(manifest)))
      throw Error('Recovery removal requires its retained manifest');
  }
  const index=structuredClone(parent.index),resources=new Map(),next=structuredClone(registry);
  const overrides=next.owners[owner].overrides;
  const expected=structuredClone(parent.index);
  for(const [key,location] of Object.entries(draft.locations)){
    const entry=draft.index.files[key];
    if(!/^reports\/[\w.-]+(?:\/[\w.-]+)+$/.test(key) || key.split('/').some(p=>p.startsWith('.'))
        || location.edition || location.blocks || entry?.stored!==key || entry.encoding!=='identity'
        || entry.sha256!==location.sha256 || entry.bytes!==location.bytes)
      throw Error('Unexpected report draft member: '+key);
    expected.files[key]=entry;
    if(!selected.has(key)){
      const replacement=published.index.files[key];
      if(!replacement || replacement.sha256!==entry.sha256 || replacement.bytes!==entry.bytes
          || reportDigest(published.decode(replacement))!==entry.sha256)
        throw Error('Unverified superseded original: '+key);
      continue;
    }
    if(remove.has(key)){
      if(remove.get(key)!==entry.sha256 || parent.index.files[key] || published.index.files[key])
        throw Error('Removal would expose another original: '+key);
      delete overrides[key];
      continue;
    }
    const body=draft.decode(entry);
    if(body.length!==entry.bytes || reportDigest(body)!==entry.sha256)throw Error('Changed source: '+key);
    const retained=retainedManifest(key,body,remove);
    resources.set(key,retained);
    index.files[key]={...entry,bytes:retained.length,sha256:reportDigest(retained)};
  }
  if(!isDeepStrictEqual(expected,draft.index) || [...remove.keys()].some(key=>!selected.has(key)))
    throw Error('Draft has changes outside the reviewed scope');
  const plan=planEdition(parent,index,resources);
  for(const key of resources.keys())overrides[key]=plan.revision;
  return {plan,next};
}

// Upload and readback happen before the short lock. The caller retires the old
// draft separately, after checking consumers outside this checkout.
export function switchReportDraft({root=defaultRoot,registry,next,owner,previous,replacement,publishedRevision,remove=new Map()}){
  const updated=structuredClone(registry), record=updated.owners[owner];
  if(!previous.draft || !replacement.draft || replacement.parent!==record.revision || previous.revision===replacement.revision)
    throw Error('Invalid replacement draft');
  for(const [key,id] of Object.entries(record.overrides)){
    if(id!==previous.revision)continue;
    const entry=replacement.index.files[key], original=previous.index.files[key];
    if(!entry && remove.get(key)===original.sha256 && !Object.hasOwn(next.owners[owner].overrides,key)){
      delete record.overrides[key];
      continue;
    }
    const body=previous.decode(original);
    if(reportDigest(body)!==original.sha256)throw Error('Original changed: '+key);
    const expected=retainedManifest(key,body,remove);
    const location=replacement.locations[key];
    if(!location || location.edition || location.blocks || entry?.stored!==key || entry.encoding!=='identity' ||
        entry.sha256!==reportDigest(expected) || entry.bytes!==expected.length ||
        !replacement.decode(entry).equals(expected))
      throw Error('Replacement readback failed: '+key);
    record.overrides[key]=replacement.revision;
  }
  if(!isDeepStrictEqual(updated,next))throw Error('Unexpected owner change');
  return withLibraryLock(root,()=>{
    if(!isDeepStrictEqual(reportRegistry(root),registry) || channelHead('reports')!==publishedRevision)
      throw Error('Report selections advanced during compaction');
    writeReportRegistry(root,updated);
    if(!isDeepStrictEqual(reportRegistry(root),updated))throw Error('Owner switch readback failed');
    return replacement.revision;
  });
}
