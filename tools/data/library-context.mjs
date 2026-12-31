import {edition,editionDescriptor,decodeEditionEntries} from './library-editions.mjs';
import {cacheBytes} from '../../scripts/lib/local-cache-budget.mjs';
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {closeSync,existsSync,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,realpathSync,statfsSync,unlinkSync,writeFileSync} from "node:fs";
import {dirname,isAbsolute,relative,resolve,sep} from "node:path";
import {fileURLToPath} from "node:url";
import {decodeLibraryArchiveBytes} from "./library-archive.mjs";
import {contentHash,contentPath,publishContent,recoverContentPermissions} from "./library-content.mjs";
import {compactDuplicatePacks} from "./library-git.mjs";
import {publicCatalog} from "./library-remote.mjs";

export const defaultRoot = fileURLToPath(new URL("../../", import.meta.url));
export const LIBRARY_WORK_OWNERS=Object.freeze(['active','ui','objects','gis','places','gis-raw-modern','maplibre']);

export const gitOptions = ['-c', 'core.fsync=none', '-c', 'core.fsyncObjectFiles=false', '-c', 'core.autocrlf=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

export const git = (root, args, { allowFetch = false } = {}) => {
  const output = execFileSync('git', [...gitOptions, ...args], { cwd: root, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: allowFetch ? '0' : '1' }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  return args.includes('-z') || args.includes('-rz') ? output : output.trim();
};

export function libraryConfig(root = defaultRoot) {
  const config = JSON.parse(readFileSync(resolve(root, 'config/library-data.json'), 'utf8'));
  if (!/^[\w-]+\/[\w.-]+$/.test(config.repository) || !/^[a-f0-9]{40}$/.test(config.revision)) throw Error('Invalid pinned library configuration');
  return config;
}

const catalogs=new Map();
// The pinned descriptor is required offline. Other signed descriptors are
// optional downloads. Never evict an unverified descriptor on a read.
function canKeepDescriptor(directory,bytes){
  let available=cacheBytes.downloads-4096*Math.ceil(bytes/4096);
  if(!existsSync(directory))return available>=0;
  if(lstatSync(directory).isSymbolicLink())throw Error('Linked edition cache');
  for(const name of readdirSync(directory)){
    if(!/^[a-f0-9]{40}\.gz$/.test(name))continue;
    const s=lstatSync(resolve(directory,name),{throwIfNoEntry:false});
    if(s?.isFile())available-=4096*Math.ceil(s.size/4096);
    if(available<0)return false;
  }
  return available>=0;
}
export function libraryRelease(root,config,{fetch}){
  const file=resolve(root,'config/library-releases.json');
  if(config.repository!=='kimjeon-il/PandoLab-Data')throw Error('Unexpected release repository');
  const pin=existsSync(file)&&JSON.parse(readFileSync(file,'utf8'))[config.revision];
  if(!pin){
    const shared=librarySharedCheckout(root),directory=resolve(shared,'.pando-cache/editions');
    const file=resolve(directory,config.revision+'.gz');
    const packed=existsSync(file)?readFileSync(file):fetch?edition(config.revision).packed:null;
    if(!packed||contentHash(packed).slice(0,40)!==config.revision)throw Error('Missing or invalid edition descriptor: '+config.revision);
    if(!existsSync(file)&&(config.revision===libraryConfig(root).revision||canKeepDescriptor(directory,packed.length))){
      mkdirSync(directory,{recursive:true});
      try{writeFileSync(file,packed,{flag:'wx'});}
      catch(error){
        if(error.code!=='EEXIST'||!readFileSync(file).equals(packed))throw error;
      }
    }
    const descriptor=()=>editionDescriptor(config.revision,packed);
    return {descriptor,index:()=>descriptor().index,
      decode:entry=>edition(config.revision).decode(entry),
      prefetch:paths=>edition(config.revision).prefetch(paths)};
  }
  const shared=librarySharedCheckout(root);
  const key=[shared,config.revision,pin.tag,pin.object,pin.index,fetch].join('/');
  if(!catalogs.has(key)){
    let catalog;
    const remote=()=>{
      if(!fetch)throw Error('Remote library input is unavailable offline');
      return catalog??=(pin.edition?edition(pin.edition):publicCatalog({...pin,revision:config.revision}));
    };
    const indexPath=contentPath(shared,pin.index);
    const bytes=existsSync(indexPath)?readFileSync(indexPath):remote().read('archive/index.json');
    if(contentHash(bytes)!==pin.index)throw Error('Released library index digest mismatch');
    if(!existsSync(indexPath))publishContent(shared,bytes);
    catalogs.clear();
    catalogs.set(key,{index:()=>JSON.parse(bytes),decode:entry=>remote().decode(entry),prefetch:paths=>remote().prefetch(paths)});
  }
  return catalogs.get(key);
}

export function libraryCheckout(root = defaultRoot) {
  const checkout = resolve(process.env.PANDOLAB_LIBRARY_DATA_ROOT || resolve(root, '.library-data/repository'));
  return existsSync(checkout) ? realpathSync(checkout) : checkout;
}

export function libraryMaterializedRoot(root = defaultRoot,{scopeId}={}) {
  const ownerBase=resolve(librarySharedCheckout(root), '.pando-cache/materialized', libraryOwnerId(root));
  const base=resolve(ownerBase, libraryConfig(root).revision);
  if(scopeId!==undefined){
    if(!/^[a-f0-9]{64}$/.test(scopeId))throw Error('Invalid preparation scope identity');
    return resolve(base,'scopes',scopeId);
  }
  const mount=resolve(root,'assets/data');
  if(existsSync(mount)&&lstatSync(mount).isSymbolicLink()){
    const target=realpathSync(mount),view=dirname(dirname(target));
    const parts=relative(ownerBase,view).split(sep);
    if(parts.length===3&&/^[a-f0-9]{40}$/.test(parts[0])&&parts[1]==='scopes'
      &&/^[a-f0-9]{64}$/.test(parts[2])&&target===resolve(view,'assets/data'))return view;
  }
  return base;
}

/** Read one explicit input without broadening the mounted preparation scope.
 * An owned missing working file is an error; unprepared archive bytes are not
 * a second mutable source and never overwrite the working edition. */
export function readLibraryDataFile(path,{root=defaultRoot,fetch=false}={}){
  const config=libraryConfig(root);
  if(typeof path!=='string'||!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path)||path.split('/').some(part=>part==='.'||part==='..')
    ||!config.mounts.some(mount=>mount!=='geography'&&(path===mount||path.startsWith(mount+'/'))))throw Error('Invalid explicit library input path');
  const view=libraryMaterializedRoot(root),file=safeChild(view,path);
  if(existsSync(file)){
    const stamp=lstatSync(file);if(!stamp.isFile()||stamp.isSymbolicLink())throw Error('Invalid library input: '+path);
    return readFileSync(file);
  }
  const manifest=resolve(view,'.cache-owner.json');
  if(existsSync(manifest)&&Object.hasOwn(JSON.parse(readFileSync(manifest,'utf8')).files,path))throw Error('Owned library input is missing: '+path);
  const release=libraryRelease(root,config,{fetch});
  if(release){
    if(!fetch)throw Error('Unprepared library input requires remote access: '+path);
    const entry=release.index().files[path];
    if(!entry)throw Error('Pinned library input is missing: '+path);
    return release.decode(entry);
  }
  throw Error('Missing library release');
}

export function libraryRuntimeLeasePath(root,product,pid=process.pid){
  if(!['viewer','editor','verification'].includes(product)||!Number.isInteger(pid)||pid<1)throw Error('Invalid frontend runtime lease');
  return resolve(root,'.library-data/runtime-leases',product+'-'+pid+'.json');
}

export function libraryRuntimeLeasePaths(root){
  const directory=resolve(root,'.library-data/runtime-leases');
  return existsSync(directory)?readdirSync(directory).filter(name=>/^(viewer|editor|verification)-[1-9]\d*\.json$/.test(name)).map(name=>resolve(directory,name)):[];
}

export function libraryReportRoot(root = defaultRoot) {
  return resolve(librarySharedCheckout(root), 'geography');
}

export function libraryReportEditRoot(root = defaultRoot) {
  return resolve(libraryReportRoot(root), '.edits', libraryOwnerId(root));
}

const sharedGitContexts=new Map();

function sharedGitDirectory(checkout){
  const control=resolve(checkout,'.git'),stamp=lstatSync(control,{bigint:true});
  const identity=stamp.isFile()?readFileSync(control,'utf8'):String(stamp.dev)+':'+String(stamp.ino);
  const prior=sharedGitContexts.get(checkout);
  if(prior?.identity===identity)return prior.directory;
  const directory=resolve(checkout,git(checkout,['rev-parse','--git-common-dir']));
  sharedGitContexts.set(checkout,{identity,directory});return directory;
}

export function librarySharedCheckout(root = defaultRoot) {
  const checkout = libraryCheckout(root);
  if (!existsSync(resolve(checkout, '.git'))) return checkout;
  return dirname(sharedGitDirectory(checkout));
}

const stagingContexts=new Map();

export function libraryStagingContent({root=defaultRoot,sha256,bytes}) {
  if(!existsSync(resolve(root,'config/library-data.json')))return null;
  libraryConfig(root);const checkout=libraryCheckout(root);
  let context=stagingContexts.get(root);
  if(context?.checkout!==checkout){context={checkout,shared:librarySharedCheckout(root)};stagingContexts.set(root,context);}
  const {shared}=context,blob=contentPath(shared,sha256);
  if(!existsSync(blob))return null;
  const a=lstatSync(blob,{bigint:true});
  if(a.isSymbolicLink()||!a.isFile()||Number(a.size)!==bytes||contentHash(readFileSync(blob))!==sha256||(Number(a.mode)&0o200))throw Error('Immutable staging snapshot integrity failed');
  return shared;
}

export const reportDigest = bytes => createHash('sha256').update(bytes).digest('hex');

export function libraryOwnerId(root) {
  const configPath=resolve(root,'config/library-data.json');
  if(existsSync(configPath)){
    const {reportOwner}=JSON.parse(readFileSync(configPath,'utf8'));
    if(reportOwner!==undefined){
      if(reportOwner!=='map-toolkit')throw Error('Unknown independent report owner');
      return reportOwner;
    }
  }
  const control=resolve(root,'.git');if(!existsSync(control))return 'main';
  const linked=lstatSync(control).isFile();
  const match=linked?/^gitdir: (.+)\r?\n?$/.exec(readFileSync(control,'utf8')):null;
  if(linked&&!match)throw Error('Invalid worktree Git directory');
  const directory=linked?resolve(root,match[1]):control;
  const head=readFileSync(resolve(directory,'HEAD'),'utf8').trim();
  if(!linked&&/^[a-f0-9]{40}$/.test(head))return 'main'; // Isolated CI checkout.
  const branch=/^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
  if(branch==='main')return 'main';
  const owner=branch?.startsWith('work/')?branch.slice(5):null;
  if(!LIBRARY_WORK_OWNERS.includes(owner))
    throw Object.assign(Error('Unknown library branch owner'),{code:'PANDO_LIBRARY_OWNER_UNKNOWN'});
  return owner;
}

export function plainReportFiles(base) {
  const files = [];
  if (!existsSync(base)) return files;
  const walk = path => {
    const stamp = lstatSync(path);
    if (stamp.isSymbolicLink()) throw Error(`Linked report source must be preserved: ${path}`);
    if (stamp.isDirectory()) for (const name of readdirSync(path)) walk(resolve(path, name));
    else if (stamp.isFile()) files.push({ path, logical: relative(base, path).replaceAll('\\', '/'), bytes: stamp.size, mtime: stamp.mtimeMs, ctime: stamp.ctimeMs });
  };
  walk(base); return files;
}

export function safeChild(root, path) {
  const target = resolve(root, path), rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw Error(`Unsafe library path: ${path}`);
  return target;
}

export function decodeArchiveEntry(checkout,entry,revision){
  if(revision)return edition(revision).decode(entry);
  const read=stored=>readFileSync(safeChild(checkout,stored));
  return decodeLibraryArchiveBytes(read(entry.stored),entry,{readStored:read});
}

export function decodeArchiveEntries(checkout,entries,revision){
  return decodeEditionEntries(edition(revision),entries);
}

export function withLibraryLock(root, operation, { maintenance = false, organizing = false, compact = false } = {}) {
  const lockPath = resolve(root, '.library-data/prepare.lock');
  mkdirSync(dirname(lockPath), { recursive: true });
  let lock;
  try { discardDeadLibraryLock(lockPath); lock = openSync(lockPath, 'wx'); }
  catch (error) { throw Error('Library preparation is already running; preserve its outputs and retry after it finishes.', { cause: error }); }
  try { writeFileSync(lock, JSON.stringify({ pid: process.pid, root })); return withCheckoutLock(libraryCheckout(root), operation, maintenance, organizing, compact); }
  finally { closeSync(lock); unlinkSync(lockPath); }
}

export function withCheckoutLock(checkout, operation, maintenance = false, organizing = false, compact = false) {
  if (!existsSync(resolve(checkout, '.git'))) return operation();
  const common = sharedGitDirectory(checkout);
  const path = resolve(common, 'pando-library.lock');
  let handle;
  try { discardDeadLibraryLock(path); handle = openSync(path, 'wx'); }
  catch (error) { throw Error('Library storage is already running in another worktree; retry after it finishes.', { cause: error }); }
  try {
    writeFileSync(handle, JSON.stringify({ pid: process.pid, checkout })); recoverContentPermissions(dirname(common));
    if (!maintenance && existsSync(resolve(dirname(common), '.pando-store/storage-migration.pending.json'))) throw Error('Library storage migration must resume before preparing or editing data.');
    if (!organizing && existsSync(resolve(dirname(common), '.pando-store/report-organization.pending.json'))) throw Error('Report organization must resume before preparing or editing data.');
    // Routine scoped preparation leaves whole-object-store maintenance explicit.
    if(compact&&(!maintenance||existsSync(resolve(common,'pando-git-compaction.pending.json'))))compactDuplicatePacks(checkout);
    const result=operation();
    if(compact&&!maintenance)compactDuplicatePacks(checkout);
    return result;
  }
  finally { closeSync(handle); unlinkSync(path); }
}

export function discardDeadLibraryLock(path) {
  const inspect=()=>{
    try{return lstatSync(path,{bigint:true});}
    catch(error){if(error.code==='ENOENT')return null;throw error;}
  };
  const before=inspect();
  if(!before||!before.isFile()||before.isSymbolicLink())return false;
  let owner;
  try{owner=JSON.parse(readFileSync(path,'utf8'));}catch{return false;}
  if(!Number.isInteger(owner.pid)||owner.pid<=0||!(typeof owner.root==='string'||typeof owner.checkout==='string'))return false;
  try{process.kill(owner.pid,0);return false;}catch(error){if(error.code!=='ESRCH')return false;}
  const after=inspect();
  if(!after||before.ino!==after.ino||before.mtimeNs!==after.mtimeNs||before.size!==after.size)return false;
  unlinkSync(path);return true;
}
