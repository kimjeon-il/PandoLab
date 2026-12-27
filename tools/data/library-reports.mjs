import {edition,channelHead} from './library-editions.mjs';
import {execFileSync} from "node:child_process";
import {chmodSync,closeSync,copyFileSync,existsSync,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,realpathSync,renameSync,rmdirSync,statfsSync,symlinkSync,unlinkSync,writeFileSync} from "node:fs";
import {dirname,relative,resolve,sep} from "node:path";
import {REPORT_SUBJECTS} from "./library-report-layout.mjs";
import {makePrivate,removeContentLink,replaceLibraryFile,shareContentFile} from "./library-content.mjs";
import {defaultRoot,gitOptions,git,libraryCheckout,libraryReportRoot,librarySharedCheckout,reportDigest,libraryOwnerId,plainReportFiles,safeChild,decodeArchiveEntry,withLibraryLock} from "./library-context.mjs";

export function reportRegistry(root) {
  const path = resolve(libraryReportRoot(root), '.owners.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { schemaVersion: 1, owners: {} };
}

export function writeReportRegistry(root, registry) {
  const path = resolve(libraryReportRoot(root), '.owners.json');
  mkdirSync(dirname(path), { recursive: true });
  excludeReportStorage(librarySharedCheckout(root));
  atomicReportJSON(path, registry);
}

function atomicReportJSON(path, value) {
  const temporary = `${path}.${process.pid}.pending`;
  const handle = openSync(temporary, 'wx');
  let closed = false;
  try {
    writeFileSync(handle, JSON.stringify(value) + '\n'); closeSync(handle); closed = true;
    renameSync(temporary, path);
  } finally {
    if (!closed) closeSync(handle);
    if (existsSync(temporary) && !lstatSync(temporary).isSymbolicLink()) unlinkSync(temporary);
  }
}

export function excludeReportStorage(shared) {
  if(!existsSync(resolve(shared,'.git')))return;
  const common = resolve(shared, git(shared, ['rev-parse', '--git-common-dir']));
  const path = resolve(common, 'info/exclude'), text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const patterns = ['/.working/', '/.pando-store/', '/.pando-cache/', '/.pando-worktrees/', '/geography/**/.private/', '/geography/.owners.json', '/geography/.provenance.json', '/geography/.centralization.pending.json', '/geography/.edits/', '/geography/.variants/', '/geography/.views/'];
  const missing = patterns.filter(line => !text.split(/\r?\n/).includes(line));
  if (missing.length) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text + '\n' + missing.join('\n') + '\n'); }
}

export function reportContext(root){
  const checkout=libraryCheckout(root),owner=libraryOwnerId(root),registry=reportRegistry(root);
  if(!registry.owners[owner]){
    registry.owners[owner]={revision:channelHead('reports')};
    writeReportRegistry(root,registry);
  }
  const {revision,overrides={}}=registry.owners[owner];
  const files={...edition(revision).index.files};
  for(const [path,id] of Object.entries(overrides)){
    const entry=edition(id).index.files[path];
    if(entry)files[path]=entry;
    else delete files[path];
  }
  // Older pinned catalogs can still contain retired test and app outputs.
  for(const key of Object.keys(files))if(isRetiredReport(key))delete files[key];
  const base=libraryReportRoot(root), local=checkedReportPath(base,'.locations.json');
  const locations=existsSync(local)?JSON.parse(readFileSync(local,'utf8')):{};
  return {checkout,owner,revision,overrides,base,files,locations};
}

export function checkedReportPath(base, path) {
  const output = safeChild(base, path);
  for (let current = output; current !== base; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw Error(`Linked report path must be preserved: ${current}`);
  }
  return output;
}

function matchingReport(path, entry) {
  return existsSync(path) && lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink()
    && lstatSync(path).size === entry.bytes && reportDigest(readFileSync(path)) === entry.sha256;
}

export function regionalOriginal(context, logical, entry) {
  const {base,locations}=context;
  if (Object.hasOwn(locations,logical)) {
    const location=locations[logical];
    if (!/^[a-z0-9-]+\/[a-z0-9-]+\//.test(location)||location.split('/').some(p=>!p||p.startsWith('.')||p.includes('\\')||p.includes(':')))
      throw Error('Invalid local source location');
    return checkedReportPath(base,location);
  }
  if (!context.catalog) {
    context.catalog=new Map();
    const directories=path=>readdirSync(path,{withFileTypes:true})
      .filter(item=>item.isDirectory()&&!item.isSymbolicLink()&&/^[a-z0-9-]+$/.test(item.name));
    for(const continent of directories(base)) {
      const parent=checkedReportPath(base,continent.name);
      for(const region of directories(parent)) {
        const scope=continent.name+'/'+region.name;
        const index=checkedReportPath(base,scope+'/index.json');
        if(!existsSync(index))continue;
        const catalog=JSON.parse(readFileSync(index,'utf8'));
        if(catalog.schema!=='pando-region-v1')throw Error('Invalid regional catalog');
        for(const [key,record] of Object.entries(catalog.files)) {
          const prefix=key.startsWith('reports/places/')?'global/places/records/':scope+'/';
          if(!record.location.startsWith(prefix)||record.location.split('/').some(p=>!p||p.startsWith('.')||p.includes('\\')||p.includes(':')))
            throw Error('Invalid regional location');
          context.catalog.set(key,record);
        }
      }
    }
  }
  const record=context.catalog.get(logical);
  return record?.sha256===entry.sha256 ? checkedReportPath(base,record.location) : null;
}

function originalReport(context, logical, entry) {
  const base = context.base, canonical = regionalOriginal(context,logical,entry);
  if (canonical && matchingReport(canonical, entry)) return canonical;
  const archived = checkedReportPath(base, `.variants/${entry.sha256}`);
  const variant = canonical && !existsSync(canonical) && !existsSync(archived) ? canonical : archived;
  if (!existsSync(variant)) {
    const bytes = decodeArchiveEntry(context.checkout, entry, context.overrides[logical]??context.revision,{fetch:true});
    mkdirSync(dirname(variant), { recursive: true }); writeFileSync(variant, bytes, { flag: 'wx' });
    shareContentFile(dirname(base), variant, entry);
  }
  if (!matchingReport(variant, entry)) throw Error(`Modified report variant: ${variant}`);
  return variant;
}

export function hydrateReports({ root = defaultRoot, path, access } = {}) {
  assertReportSubject(root, 'reports/' + path);
  assertRetainedReport('reports/'+path.replaceAll('\\','/'));
  if (!['read', 'write'].includes(access)) throw Error('Report access must be read or write');
  checkedReportPath(libraryReportRoot(root), path);
  if (path.split(/[\\/]/).some(part => part.startsWith('.'))) throw Error('Unsafe reserved report path');
  return withLibraryLock(root, () => hydrateOwnedReports({ root, path, access }),{compact:false});
}

function hydrateOwnedReports({ root, path, access }) {
  excludeReportStorage(librarySharedCheckout(root));
  const context = reportContext(root), base=context.base, shared=dirname(base);
  const editRoot = resolve(base, '.edits', context.owner), edit = checkedReportPath(editRoot, path);
  const logical = 'reports/' + path.replaceAll('\\', '/');
  const entries = Object.entries(context.files).filter(([key]) => key === logical || key.startsWith(logical + '/'));
  if (access === 'write') {
    for (const [key, entry] of entries) {
      const output = checkedReportPath(editRoot, key.slice(8));
      if (!existsSync(output)) { mkdirSync(dirname(output), { recursive: true }); copyFileSync(originalReport(context, key, entry), output); chmodSync(output, 0o600); }
    }
    for(const file of plainReportFiles(edit))makePrivate(shared,file.path);
    mkdirSync(dirname(edit), { recursive: true }); return edit;
  }
  if (entries.length === 1 && entries[0][0] === logical) return existsSync(edit) ? edit : originalReport(context, logical, entries[0][1]);
  if (!entries.length) {
    if (existsSync(edit)) return edit;
    throw Error(`Report is not archived or edited: ${logical}`);
  }
  const central = checkedReportPath(base, path), edited = plainReportFiles(edit);
  const centralFiles = plainReportFiles(central);
  if (!edited.length && centralFiles.length === entries.length && entries.every(([key, entry]) => matchingReport(checkedReportPath(base, key.slice(8)), entry))) return central;
  const view = checkedReportPath(base, `.views/${context.owner}/${reportDigest(Buffer.from(path))}/${path}`);
  const manifest = checkedReportPath(base, `.views/.manifests/${context.owner}-${reportDigest(Buffer.from(path))}.json`);
  const previous = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {};
  for (const existing of plainReportFiles(view)) {
    if (previous[existing.logical] !== reportDigest(readFileSync(existing.path))) throw Error(`Modified report view must be preserved: ${existing.path}`);
  }
  const expected = new Map(entries.map(([key, entry]) => [key.slice(logical.length + 1), originalReport(context, key, entry)]));
  for (const file of edited) expected.set(file.logical, file.path);
  for (const existing of plainReportFiles(view)) if (!expected.has(existing.logical)) removeContentLink(shared,existing.path);
  for (const [name, input] of expected) {
    const output = checkedReportPath(view, name), bytes = readFileSync(input);
    mkdirSync(dirname(output), { recursive: true });
    if (!existsSync(output) || !readFileSync(output).equals(bytes)) replaceLibraryFile(shared,output,bytes);
    shareContentFile(shared,output);
  }
  mkdirSync(dirname(manifest), { recursive: true });
  writeFileSync(manifest, JSON.stringify(Object.fromEntries([...expected].map(([name, input]) => [name, reportDigest(readFileSync(input))]))) + '\n');
  return view;
}

export function assertReportProducersIdle(shared = null) {
  if (process.platform !== 'win32') return;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(python|node|pandolab).*\\.exe$' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const parsed = output.trim() ? JSON.parse(output) : [], processes = Array.isArray(parsed) ? parsed : [parsed];
  const writers = processes.filter(item => {
    if (item.ProcessId === process.pid) return false;
    const command = item.CommandLine || '';
    if (/\.working[\\/]|reference-analysis[\\/](?:(?:train|macro|inspect-checkpoint|publisher|prepare-analysis-images)\.py|acquire-sources\.mjs)/i.test(command)) return true;
    // An input report path does not make a read-only verifier a producer.
    return /--report-directory(?:[=\s])/.test(command) && (!shared || command.replaceAll('\\', '/').toLowerCase().includes(shared.replaceAll('\\', '/').toLowerCase()));
  });
  if (writers.length) throw Error(`Report producers are running; retry after completion: ${writers.map(item => `${item.ProcessId}: ${item.CommandLine}`).join('; ')}`);
}

function isRetiredReport(path) {
  return /^reports\/(?:development\/(?:native\/web-shell|performance\/pc-gpu-2026-11-25)|map-analysis\/reports\/plugin-migration\/native-(?:android|windows))(?:\/|$)/i.test(path)
    || /^reports\/.*\/(?:\.last-run\.json|autosave-(?:project|view)\.json|app-export\.gpkg\.gz|viewer-captures\.zip)$/i.test(path)
    || /^reports\/borders\/validation\/.*\/pages-predeploy-guard\//i.test(path);
}
export function assertRetainedReport(path) {
  if(isRetiredReport(path))throw Error('Retired application or test output cannot be stored as a report: '+path);
}

export function assertReportSubject(root, path) {
  const subject = path.slice(8).split('/')[0];
  if (!Object.hasOwn(REPORT_SUBJECTS, subject)) throw Error(`Use a canonical report subject; obsolete path: ${path}`);
}
