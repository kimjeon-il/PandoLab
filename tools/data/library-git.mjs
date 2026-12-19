// Git object storage only. Library originals, pins and working files are owned elsewhere.
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,existsSync,lstatSync,mkdirSync,openSync,readFileSync,readSync,readdirSync,renameSync,rmdirSync,statfsSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,dirname,relative,resolve} from 'node:path';
import {atomicStorageJSON,containedPath,contentFiles} from "./library-content.mjs";
const environment=()=>({...process.env,GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0'});
const git=(root,args,input=undefined)=>execFileSync('git',['-c','gc.auto=0','-c','maintenance.auto=false',...args],{cwd:root,env:environment(),input,encoding:'utf8',maxBuffer:128*1024**2,stdio:['pipe','pipe','pipe']}).trim();
const same=(path,item)=>{
  const before=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(!before?.isFile()||before.isSymbolicLink()||Number(before.size)!==item.bytes||
      (item.id&&`${before.dev}:${before.ino}`!==item.id)||fileHash(path)!==item.sha256)return false;
  const after=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  return !!after&&before.dev===after.dev&&before.ino===after.ino&&before.size===after.size&&before.mtimeNs===after.mtimeNs&&before.ctimeNs===after.ctimeNs;
};
function space(shared){const s=statfsSync(shared);return s.bavail*s.bsize;}
function packHeadroom(shared,objects,wanted){
  const ids=new Set(wanted),peak=Math.ceil(objects.filter(o=>ids.has(o.oid)).reduce((sum,o)=>sum+o.bytes,0)*1.06);
  if(peak&&space(shared)<peak+5*1024**3)throw Error(`New Git packs need ${peak} bytes plus 5 GiB headroom`);
}
function temporaryPackCopies(shared,packRoot,indexes){
  const copies=[];
  for(const file of contentFiles(packRoot).filter(f=>/^tmp_pack_[A-Za-z0-9]+$/.test(f.logical)&&f.bytes>=12)){
    const sample=fileHash(file.path,Math.min(file.bytes,4096));
    for(const index of indexes){
      if(index.bytes<=file.bytes)continue;
      const source=containedPath(packRoot,index.name.slice(0,-4)+'.pack');
      if(fileHash(source,Math.min(file.bytes,4096))!==sample)continue;
      const original=recordFile(shared,file.path);
      if(fileHash(source,file.bytes)!==original.sha256)continue;
      packObjects(containedPath(packRoot,index.name));
      copies.push({...original,recovery:{pack:relative(shared,source).replaceAll('\\','/'),prefixBytes:file.bytes,prefixSha256:original.sha256}});break;
    }
  }
  return copies;
}

// Git fetch can repeat objects already present in another pack. Retain the
// largest independent packs; repack only unique objects from overlapping packs.
// This is bounded to Git bytes and runs under the library owner's write lock.
export function gitPackRetirementGuard(){
  let lastCheck=0;
  return ()=>{
    if(process.platform!=='win32'||Date.now()-lastCheck<1000)return;
    const command="$deadline=(Get-Date).AddSeconds(15); do { $count=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(git|git-pack-objects|git-index-pack|git-remote-https)\\.exe$' -and ($_.CommandLine -match 'PandoLab-library' -or $_.CommandLine -match '\\b(cat-file|fetch|push|repack|pack-objects|index-pack|prune-packed)\\b') }).Count; if($count -eq 0){break}; Start-Sleep -Milliseconds 350 } while((Get-Date) -lt $deadline); $count";
    const count=execFileSync('powershell.exe',['-NoProfile','-Command',command],{encoding:'utf8',windowsHide:true}).trim();
    if(count!=='0')throw Error('Git storage has an active consumer; resume pack retirement when idle');
    lastCheck=Date.now();
  };
}

export function compactDuplicatePacks(checkout,{stopAfter=null,recoverAdditions=false,assertIdle=()=>{},minOverlapBytes=0}={}){
  const common=resolve(checkout,git(checkout,['rev-parse','--git-common-dir'])),shared=dirname(common);
  const pending=containedPath(common,'pando-git-compaction.pending.json');
  let journal=existsSync(pending)?JSON.parse(readFileSync(pending,'utf8')):null;
  if(journal){
    const current=journal.objectIdentity==='oid'?duplicatePackInventory(shared,journal.packObjectIds):localObjects(shared),currentState=gitStorageState(shared);
    let stateUnchanged=JSON.stringify(currentState)===JSON.stringify(journal.gitState);
    const priorById=new Map(journal.objects.map(o=>[o.oid,o])),currentById=new Map(current.map(o=>[o.oid,o]));
    const additions=current.filter(o=>!priorById.has(o.oid));
    if(recoverAdditions&&journal.phase==='packs-installed'&&stateUnchanged&&additions.length
      &&journal.objects.every(o=>{const now=currentById.get(o.oid);return now&&now.type===o.type&&now.bytes===o.bytes;})){
      // Explicit recovery after installation: all original objects remain.
      // Preserve additive discoveries too; normal installed-pack verification
      // below still runs before any further cleanup. Never recover missing bytes.
      journal.additiveRecoveries=[...(journal.additiveRecoveries||[]),{previousObjectCount:journal.objects.length,added:additions}];
      journal.objects=current;
      atomicStorageJSON(pending,journal);
    }
    if(recoverAdditions&&journal.phase==='packs-installed'&&
      journal.objects.every(o=>currentById.has(o.oid))&&
      journal.packs.every(item=>{
        const path=containedPath(shared,item.path);
        return !existsSync(path)||same(path,item);
      })){
      // Another publisher may have added refs/objects while verification ran.
      // Missing target files can only be accepted with the original object
      // set intact and the installed pack identities reverified below.
      assertIdle();
      const retired=new Set(journal.packs.filter(p=>p.path.endsWith('.idx')).map(p=>basename(p.path)));
      const installed=new Set(journal.newPacks.map(p=>`pack-${p.hash}.idx`));
      const packRoot=containedPath(common,'objects/pack');
      if(journal.retainedIndexes.some(name=>!existsSync(containedPath(packRoot,name))||
          !existsSync(containedPath(packRoot,name.slice(0,-4)+'.pack'))))
        throw Error('A previously verified retained pack is missing');
      journal.retainedIndexes=readdirSync(packRoot).filter(name=>/^pack-[a-f0-9]{40}\.idx$/.test(name)&&!retired.has(name)&&!installed.has(name));
      journal.objects=current;
      journal.gitState=currentState;
      const recorded=new Set(journal.deleted.map(item=>item.path));
      for(const item of journal.packs)if(!recorded.has(item.path)&&!existsSync(containedPath(shared,item.path)))
        journal.deleted.push({...item,reason:'previous retirement of a verified replacement'});
      stateUnchanged=true;
      atomicStorageJSON(pending,journal);
    }
    if(!stateUnchanged||!sameSet(current.map(o=>o.oid),journal.objects.map(o=>o.oid))){
      // Restart only while every original source is still present and exact.
      // No changed/deleted source, missing old object or unique bytes are discarded.
      if(!journal.packs.every(item=>same(containedPath(shared,item.path),item)))throw Error('Changed compaction sources require explicit recovery; originals remain protected');
      const ids=new Set(current.map(o=>o.oid));
      if(journal.objects.some(o=>!ids.has(o.oid)))throw Error('Missing local objects require explicit recovery; originals remain protected');
      const staging=containedPath(shared,journal.stagingPath);
      for(const file of contentFiles(staging))unlinkSync(containedPath(staging,file.path));
      if(existsSync(staging))removeEmpty(staging);
      unlinkSync(pending);journal=null;
    }
  }
  if(!journal){
    const packRoot=containedPath(common,'objects/pack');
    const indexes=contentFiles(packRoot).filter(f=>/^pack-[a-f0-9]{40}\.idx$/.test(f.logical)).map(f=>({name:f.logical,ids:indexObjects(f.path),bytes:statSync(f.path.slice(0,-4)+'.pack').size,promisor:existsSync(f.path.slice(0,-4)+'.promisor')})).sort((a,b)=>b.bytes-a.bytes||a.name.localeCompare(b.name));
    const promisor=new Set(indexes.filter(p=>p.promisor).flatMap(p=>p.ids));
    const seen=new Set(),keep=[],overlapping=[];
    for(const pack of indexes){
      if(pack.ids.some(oid=>seen.has(oid)||!pack.promisor&&promisor.has(oid)))overlapping.push(pack);
      else {keep.push(pack);for(const oid of pack.ids)seen.add(oid);}
    }
    const overlapBytes=overlapping.reduce((sum,pack)=>sum+pack.bytes,0);
    if(minOverlapBytes&&overlapBytes<minOverlapBytes)return {compacted:false,deletedBytes:0,overlapBytes};
    const temporary=temporaryPackCopies(shared,packRoot,indexes);
    if(!overlapping.length&&!temporary.length)return {compacted:false,deletedBytes:0};
    const packObjectIds=[...new Set(overlapping.flatMap(p=>p.ids))].filter(oid=>!seen.has(oid));
    const names=new Set(overlapping.map(p=>p.name.slice(0,-4)));
    const packs=[...contentFiles(packRoot).filter(f=>/\.(pack|idx|rev|promisor|mtimes|keep)$/.test(f.logical)&&names.has(f.logical.replace(/\.[^.]+$/,''))).map(f=>recordFile(shared,f.path)),...temporary];
    const id=randomUUID();journal={schema:'pando-git-storage-v1',id,stagingPath:'.git/pando-repack-'+id,packs,objects:duplicatePackInventory(shared,packObjectIds),objectIdentity:'oid',promisor:[...promisor],packObjectIds,retainedIndexes:keep.map(p=>p.name),gitState:gitStorageState(shared),deleted:[],phase:'inventoried'};
    packHeadroom(shared,journal.objects,packObjectIds);
    atomicStorageJSON(pending,journal);
  }
  const save=()=>atomicStorageJSON(pending,journal);
  if(stopAfter==='inventoried')return {interruptedAt:'inventoried'};
  assertIdle();
  repackLocalObjects(shared,journal,save,assertIdle);
  unlinkSync(pending);
  return {compacted:true,deletedBytes:journal.deleted.reduce((sum,f)=>sum+f.bytes,0),objects:journal.objects.length,deleted:journal.deleted};
}
const hashBuffer = Buffer.allocUnsafe(4*1024**2);
export function fileHash(path, bytes=Infinity) {
  const hash = createHash('sha256'), handle = openSync(path, 'r'), buffer = hashBuffer;
  try { while(bytes>0) { const size = readSync(handle, buffer, 0, Math.min(buffer.length,bytes), null); if (!size) break; hash.update(buffer.subarray(0,size));bytes-=size; } }
  finally { closeSync(handle); }
  return hash.digest('hex');
}
export const recordFile = (base, path) => { const s = statSync(path,{bigint:true}); return { path:relative(base,path).replaceAll('\\','/'), bytes:Number(s.size), sha256:fileHash(path), id:`${s.dev}:${s.ino}` }; };
export function gitStorageState(shared) {
  const common=resolve(shared,git(shared,['rev-parse','--git-common-dir']));
  const worktrees=git(shared,['worktree','list','--porcelain']);
  const roots=worktrees.split('\n').filter(s=>s.startsWith('worktree ')).map(s=>resolve(s.slice(9))).filter(root=>existsSync(root));
  const logRoots=[containedPath(common,'logs')];
  const linked=containedPath(common,'worktrees');
  if(existsSync(linked))for(const item of readdirSync(linked,{withFileTypes:true}))
    if(item.isDirectory()&&!item.isSymbolicLink())logRoots.push(containedPath(linked,item.name+'/logs'));
  const reflogs=logRoots.flatMap(root=>contentFiles(root).map(f=>({path:relative(common,f.path).replaceAll('\\','/'),sha256:fileHash(f.path)}))).sort((a,b)=>a.path.localeCompare(b.path));
  return { refs:git(shared,['for-each-ref','--format=%(refname) %(objectname) %(symref)']), worktrees,
    heads:roots.map(root=>({root,head:git(root,['rev-parse','HEAD']),status:git(root,['status','--porcelain','--untracked-files=no'])})),
    reflogs };
}
function assertState(shared, before) { if(JSON.stringify(gitStorageState(shared))!==JSON.stringify(before))throw Error('Git refs, HEAD, reflogs or working state changed during storage maintenance; old objects remain protected.'); }
export function localObjects(shared) {
  return git(shared,['cat-file','--batch-all-objects','--unordered','--buffer','--batch-check=%(objectname) %(objecttype) %(objectsize)']).split('\n').filter(Boolean).map(line=>{const [oid,type,bytes]=line.split(' ');if(!/^[a-f0-9]{40}$/.test(oid)||!/^\d+$/.test(bytes))throw Error('Invalid local object enumeration');return {oid,type,bytes:Number(bytes)};}).sort((a,b)=>a.oid.localeCompare(b.oid));
}
// For duplicate-pack retirement the complete local OID set is sufficient to
// prove retained identity. Decode type/size only for objects being repacked.
function localObjectIds(shared){
  const ids=git(shared,['cat-file','--batch-all-objects','--unordered','--buffer','--batch-check=%(objectname)']).split('\n').filter(Boolean);
  if(ids.some(oid=>!/^[a-f0-9]{40}$/.test(oid)))throw Error('Invalid local object ID inventory');
  return [...new Set(ids)].sort();
}
function describeObjects(shared,ids){
  if(!ids.length)return [];
  const rows=git(shared,['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],ids.join('\n')+'\n').split('\n');
  if(rows.length!==ids.length)throw Error('Incorrect selected Git object inventory');
  return rows.map((line,i)=>{
    const [oid,type,bytes]=line.split(' ');
    if(oid!==ids[i]||!/^(blob|tree|commit|tag)$/.test(type)||!/^\d+$/.test(bytes))throw Error('Unavailable selected Git object: '+line);
    return {oid,type,bytes:Number(bytes)};
  });
}
function duplicatePackInventory(shared,wanted){
  const objects=localObjectIds(shared),identities=new Set(objects),described=new Map(describeObjects(shared,wanted).map(o=>[o.oid,o]));
  if(wanted.some(oid=>!identities.has(oid)))throw Error('Selected pack object missing from local inventory');
  return objects.map(oid=>described.get(oid)??{oid});
}
function packObjects(index) {
  return git(dirname(index),['verify-pack','-v',index]).split('\n').filter(line=>/^[a-f0-9]{40} /.test(line)).map(line=>line.slice(0,40)).sort();
}
function verifiedPackIdentity(index){
  const ids=indexObjects(index),path=index.slice(0,-4)+'.pack',expected=/^pack-([a-f0-9]{40})\.idx$/.exec(basename(index))?.[1];
  if(!expected)throw Error('Unexpected installed pack path');
  const before=lstatSync(path,{bigint:true}),fd=openSync(path,'r'),hash=createHash('sha1');
  try{
    if(!before.isFile()||before.isSymbolicLink()||before.size<32n)throw Error('Invalid installed pack');
    let remaining=Number(before.size)-20;
    while(remaining){
      const n=readSync(fd,hashBuffer,0,Math.min(hashBuffer.length,remaining),null);
      if(!n)throw Error('Truncated installed pack');
      hash.update(hashBuffer.subarray(0,n));remaining-=n;
    }
    const trailer=Buffer.alloc(20);
    if(readSync(fd,trailer,0,20,null)!==20||trailer.toString('hex')!==expected||hash.digest('hex')!==expected)
      throw Error('Installed pack checksum differs: '+path);
  }finally{closeSync(fd);}
  const after=lstatSync(path,{bigint:true});
  if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)
    throw Error('Installed pack changed: '+path);
  return ids;
}
export function indexObjects(index) {
  const data=readFileSync(index);
  if(data.length<1072||data.readUInt32BE(0)!==0xff744f63||data.readUInt32BE(4)!==2)throw Error('Unknown SHA-1 pack index format: '+index);
  const count=data.readUInt32BE(1028);
  if(data.length<1032+28*count+40||!createHash('sha1').update(data.subarray(0,-20)).digest().equals(data.subarray(-20)))
    throw Error('Damaged pack index: '+index);
  const packHash=/^pack-([a-f0-9]{40})\.idx$/.exec(basename(index));
  if(packHash&&data.subarray(-40,-20).toString('hex')!==packHash[1])throw Error('Pack index identity mismatch: '+index);
  const ids=[];
  for(let i=0;i<count;i++){
    const oid=data.subarray(1032+i*20,1052+i*20).toString('hex');
    if(i&&ids[i-1]>=oid)throw Error('Unsorted pack index: '+index);
    ids.push(oid);
  }
  return ids;
}

// Reclaim already packed loose objects without creating another pack or
// changing refs. Select only the retained packs needed to verify recovery.
export function pruneVerifiedPackedLooseObjects(checkout,{minBytes=0}={}) {
  const common=resolve(checkout,git(checkout,['rev-parse','--git-common-dir']));
  const shared=dirname(common),root=containedPath(common,'objects'),packRoot=containedPath(root,'pack');
  if(existsSync(resolve(common,'pando-git-compaction.pending.json')))throw Error('Git compaction is pending');
  const preview=()=>git(shared,['prune-packed','--dry-run']).split('\n').filter(Boolean).map(line=>{
    const match=/^rm -f \.git\/objects\/([a-f0-9]{2})\/([a-f0-9]{38})$/.exec(line);
    if(!match)throw Error('Unexpected packed loose-object path: '+line);
    const path=containedPath(root,match[1]+'/'+match[2]);
    const info=lstatSync(path,{bigint:true});
    if(!info.isFile()||info.isSymbolicLink())throw Error('Unexpected loose object '+path);
    return {oid:match[1]+match[2],path,bytes:Number(info.size),identity:[info.dev,info.ino,info.size,info.mtimeNs].join(':')};
  });
  const candidates=preview(),bytes=candidates.reduce((sum,item)=>sum+item.bytes,0);
  if(!candidates.length||bytes<minBytes)return {removedBytes:0,removedFiles:0,candidateBytes:bytes};
  const signature=()=>contentFiles(packRoot).map(f=>[f.logical,f.bytes,f.mtime,f.ctime]).sort((a,b)=>a[0].localeCompare(b[0]));
  const before=JSON.stringify(signature()),wanted=new Set(candidates.map(item=>item.oid));
  const indexes=[];
  for(const entry of readdirSync(packRoot,{withFileTypes:true})){
    if(!entry.isFile()||entry.isSymbolicLink()||!/^pack-[a-f0-9]{40}\.idx$/.test(entry.name))continue;
    const path=containedPath(packRoot,entry.name),ids=indexObjects(path).filter(oid=>wanted.has(oid));
    if(ids.length)indexes.push({path,ids,bytes:statSync(path.slice(0,-4)+'.pack').size});
  }
  indexes.sort((a,b)=>b.ids.length/(b.bytes+1)-a.ids.length/(a.bytes+1));
  for(const index of indexes){
    const needed=index.ids.filter(oid=>wanted.has(oid));
    if(!needed.length)continue;
    const verified=new Set(packObjects(index.path));
    for(const oid of needed){
      if(!verified.has(oid))throw Error('Packed recovery object missing: '+oid);
      wanted.delete(oid);
    }
  }
  if(wanted.size||JSON.stringify(signature())!==before)throw Error('Git pack recovery changed or incomplete');
  const again=preview();
  if(JSON.stringify(again)!==JSON.stringify(candidates))throw Error('Loose-object inventory changed');
  git(shared,['prune-packed']);
  const removed=candidates.filter(item=>!existsSync(item.path));
  return {removedFiles:removed.length,removedBytes:removed.reduce((sum,item)=>sum+item.bytes,0),candidateBytes:bytes};
}

// Evict only historical loose blobs whose exact object IDs are reachable from
// the advertised remote heads. Keep current checkout/tip blobs and every
// local-only object. A filtered metadata fetch supplies Git's promisor trees
// before any blob is removed, so old revisions can be read on demand.
export function evictRemoteLooseBlobs(checkout,{apply=false,minBytes=0,protectedRevisions=[],assertIdle=()=>{},packs=false,mixedPacks=false}={}) {
  const common=resolve(checkout,git(checkout,['rev-parse','--git-common-dir']));
  if(common!==resolve(checkout,'.git'))throw Error('Remote eviction requires the shared repository root');
  const objects=containedPath(common,'objects');
  if(apply&&mixedPacks){
    assertIdle();
    for(const item of readdirSync(common,{withFileTypes:true})){
      if(!/^pando-remote-mixed-[0-9a-f-]{36}$/.test(item.name)||!item.isDirectory()||item.isSymbolicLink())continue;
      const stage=containedPath(common,item.name),files=contentFiles(stage);
      if(files.some(file=>!/^(?:pack-[a-f0-9]{40}\.(?:pack|idx|rev|promisor)|tmp_pack_[A-Za-z0-9]+)$/.test(file.logical)))throw Error('Unrecognized mixed-pack staging files');
      for(const file of files)unlinkSync(containedPath(stage,file.logical));removeEmpty(stage);
    }
  }
  const count=git(checkout,['count-objects','-v']);
  const looseBytes=Number(/^size: (\d+)$/m.exec(count)?.[1]??0)*1024;
  const packedBytes=Number(/^size-pack: (\d+)$/m.exec(count)?.[1]??0)*1024;
  if(looseBytes+(packs?packedBytes:0)<minBytes)return {status:'below-budget',looseBytes,packedBytes,removedBytes:0,removedFiles:0};
  if(existsSync(resolve(common,'pando-git-compaction.pending.json')))throw Error('Git compaction must finish before remote eviction');
  const snapshot=()=>git(checkout,['for-each-ref','--format=%(refname) %(objectname)']);
  const state=snapshot(),head=git(checkout,['rev-parse','HEAD']);
  const worktrees=git(checkout,['worktree','list','--porcelain']);
  for(const line of worktrees.split('\n').filter(line=>line.startsWith('worktree '))){
    const root=resolve(line.slice(9));
    if(root!==resolve(checkout)&&existsSync(root))throw Error('Finish linked worktree consumers before remote eviction: '+root);
  }
  const status=()=>git(checkout,['status','--porcelain','--untracked-files=normal']);
  if(status())throw Error('Remote eviction requires a clean source checkout');
  const remoteHeads=()=>git(checkout,['ls-remote','--heads','origin']).split('\n').filter(Boolean).map(line=>{
    const [oid,ref]=line.split(/\s+/);if(!/^[a-f0-9]{40}$/.test(oid)||!ref.startsWith('refs/heads/'))throw Error('Invalid advertised remote head');return {oid,ref};
  });
  const remote=remoteHeads();
  if(!remote.length)throw Error('No advertised remote heads');
  const tips=[...new Set(remote.map(item=>item.oid))];
  for(const {oid,ref} of remote){
    const tracked=git(checkout,['rev-parse','--verify','refs/remotes/origin/'+ref.slice('refs/heads/'.length)]);
    if(tracked!==oid)throw Error('Synchronize remote-tracking refs before remote eviction: '+ref);
  }
  const revisions=[...new Set([head,...git(checkout,['for-each-ref','--format=%(objectname)','refs/heads']).split('\n').filter(Boolean),...protectedRevisions])];
  const keep=new Set();
  for(const revision of revisions){
    if(!/^[a-f0-9]{40}$/.test(revision))throw Error('Invalid protected revision');
    for(const line of git(checkout,['ls-tree','-r','--format=%(objecttype) %(objectname)',revision]).split('\n')){
      if(line.startsWith('blob '))keep.add(line.slice(5));
    }
  }
  for(const line of git(checkout,['ls-files','--stage']).split('\n')){
    const match=/^\d+ ([a-f0-9]{40}) \d\t/.exec(line);if(match)keep.add(match[1]);
  }
  const remoteObjects=git(checkout,['rev-list','--objects','--no-object-names','--filter=blob:none','--filter-print-omitted',...tips]).split('\n');
  const reachable=new Set(remoteObjects.filter(line=>/^~[a-f0-9]{40}$/.test(line)).map(line=>line.slice(1)));
  const remoteMetadata=remoteObjects.filter(line=>/^[a-f0-9]{40}$/.test(line));
  const candidates=[];
  for(const bucket of readdirSync(objects,{withFileTypes:true})){
    if(!/^[a-f0-9]{2}$/.test(bucket.name)||!bucket.isDirectory()||bucket.isSymbolicLink())continue;
    const directory=containedPath(objects,bucket.name);
    for(const file of readdirSync(directory,{withFileTypes:true})){
      if(!/^[a-f0-9]{38}$/.test(file.name)||!file.isFile()||file.isSymbolicLink())continue;
      const oid=bucket.name+file.name;if(!reachable.has(oid)||keep.has(oid))continue;
      const path=resolve(directory,file.name),info=lstatSync(path,{bigint:true,throwIfNoEntry:false});
      if(info?.isFile()&&!info.isSymbolicLink()&&info.nlink===1n)candidates.push({path,directory,bytes:Number(info.size),identity:[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':')});
    }
  }
  const candidateBytes=candidates.reduce((sum,file)=>sum+file.bytes,0);
  const packRoot=containedPath(objects,'pack');
  const packCandidates=[],mixed=[];
  if(packs)for(const name of readdirSync(packRoot)){
    if(!/^pack-[a-f0-9]{40}\.idx$/.test(name))continue;
    const base=name.slice(0,-4);if(existsSync(resolve(packRoot,base+'.keep')))continue;
    const ids=indexObjects(containedPath(packRoot,name));
    const retained=ids.filter(oid=>!reachable.has(oid)||keep.has(oid));
    if(ids.length&&!retained.length)packCandidates.push({name,files:['.pack','.idx','.promisor','.rev','.mtimes'].map(ext=>resolve(packRoot,base+ext)).filter(path=>existsSync(path)).map(path=>recordFile(checkout,path))});
    else if(mixedPacks&&retained.length<ids.length)mixed.push({name,retained});
  }
  const packBytes=packCandidates.flatMap(pack=>pack.files).reduce((sum,file)=>sum+file.bytes,0);
  if(!apply||(!candidates.length&&!packCandidates.length&&!mixed.length))return {status:apply?'unchanged':'preview',looseBytes,candidateBytes,candidateFiles:candidates.length,packBytes,packCount:packCandidates.length,mixedPackCount:mixed.length,removedBytes:0,removedFiles:0};
  assertIdle();
  // A metadata-only download still needs bounded staging space. Preserve the
  // current object directory if the remote cannot supply the filtered pack.
  if(space(checkout)<6*1024**3)throw Error('Remote metadata fetch requires 1 GiB staging plus 5 GiB headroom');
  git(checkout,['config','remote.origin.promisor','true']);
  git(checkout,['config','remote.origin.partialclonefilter','blob:none']);
  const hasPromisorMetadata=()=>{
    const pending=new Set(remoteMetadata);
    for(const name of readdirSync(packRoot)){
      if(!/^pack-[a-f0-9]{40}\.promisor$/.test(name))continue;
      for(const oid of indexObjects(containedPath(packRoot,name.slice(0,-9)+'.idx')))pending.delete(oid);
      if(!pending.size)return true;
    }
    return false;
  };
  if(!hasPromisorMetadata())git(checkout,['fetch','--refetch','--no-auto-maintenance','--no-tags','--no-write-fetch-head','--filter=blob:none','origin',...remote.map(item=>item.ref)]);
  if(!hasPromisorMetadata())throw Error('Filtered fetch did not install complete Git promisor metadata');
  const assertStable=()=>{
    if(snapshot()!==state||git(checkout,['rev-parse','HEAD'])!==head||git(checkout,['worktree','list','--porcelain'])!==worktrees||status())throw Error('Repository changed during remote eviction');
    assertIdle();
  };
  if(JSON.stringify(remoteHeads())!==JSON.stringify(remote))throw Error('Remote heads changed during eviction');
  assertStable();
  let removedBytes=0,removedFiles=0,lastDirectory='';
  for(const file of candidates){
    if(file.directory!==lastDirectory){containedPath(objects,file.directory);assertIdle();lastDirectory=file.directory;}
    if(removedFiles%2048===0)assertStable();
    const path=file.path,current=lstatSync(path,{bigint:true,throwIfNoEntry:false});
    if(!current?.isFile()||current.isSymbolicLink()||current.nlink!==1n||[current.dev,current.ino,current.size,current.mtimeNs,current.ctimeNs].join(':')!==file.identity)continue;
    unlinkSync(path);removedFiles++;removedBytes+=file.bytes;
  }
  if(packCandidates.length){
    assertStable();
    const retiring=new Set(packCandidates.map(pack=>pack.name));
    const retained=readdirSync(packRoot).filter(name=>/^pack-[a-f0-9]{40}\.idx$/.test(name)&&!retiring.has(name));
    for(const pack of packCandidates)for(const file of pack.files)if(!same(containedPath(packRoot,resolve(checkout,file.path)),file))throw Error('Historical pack changed before eviction');
    git(checkout,['multi-pack-index','write','--stdin-packs'],retained.join('\n')+'\n');
    git(checkout,['multi-pack-index','verify']);
    for(const pack of packCandidates){
      assertIdle();
      for(const file of pack.files){const path=containedPath(packRoot,resolve(checkout,file.path));if(!same(path,file))throw Error('Historical pack changed during eviction');unlinkSync(path);removedFiles++;removedBytes+=file.bytes;}
    }
  }
  let mixedRetired=0,mixedSaved=0;const mixedSkipped=[];
  for(const pack of mixed){
    assertStable();
    const base=pack.name.slice(0,-4),old=recordFile(checkout,containedPath(packRoot,base+'.pack'));
    const retained=describeObjects(checkout,pack.retained);
    try{packHeadroom(checkout,retained,pack.retained);}catch(error){mixedSkipped.push({pack:pack.name,reason:error.message});continue;}
    const stage=containedPath(common,'pando-remote-mixed-'+randomUUID());mkdirSync(stage);
    try{
      const prefix=resolve(stage,'pack');
      const hash=git(checkout,['-c','pack.window=0','pack-objects',prefix],pack.retained.join('\n')+'\n');
      if(!/^[a-f0-9]{40}$/.test(hash))throw Error('Invalid mixed replacement pack');
      const source=prefix+'-'+hash;
      if(!sameSet(packObjects(source+'.idx'),pack.retained))throw Error('Mixed replacement does not preserve all required objects');
      const replacementBytes=statSync(source+'.pack').size;
      if(replacementBytes>=old.bytes){mixedSkipped.push({pack:pack.name,reason:'replacement would not reduce disk use'});continue;}
      const newBase='pack-'+hash;
      if(existsSync(resolve(packRoot,base+'.promisor')))writeFileSync(source+'.promisor','');
      for(const ext of ['.pack','.idx','.promisor']){
        if(!existsSync(source+ext))continue;
        const destination=containedPath(packRoot,newBase+ext);
        if(existsSync(destination)){if(fileHash(source+ext)!==fileHash(destination))throw Error('Mixed replacement collision');}else renameSync(source+ext,destination);
      }
      if(!sameSet(indexObjects(resolve(packRoot,newBase+'.idx')),pack.retained)||!same(containedPath(packRoot,base+'.pack'),old))throw Error('Mixed pack changed before retirement');
      const indexes=readdirSync(packRoot).filter(name=>/^pack-[a-f0-9]{40}\.idx$/.test(name)&&name!==pack.name);
      git(checkout,['multi-pack-index','write','--stdin-packs'],indexes.join('\n')+'\n');git(checkout,['multi-pack-index','verify']);
      assertStable();
      for(const ext of ['.pack','.idx','.promisor','.rev','.mtimes']){
        const path=containedPath(packRoot,base+ext);if(!existsSync(path))continue;const bytes=statSync(path).size;unlinkSync(path);removedBytes+=bytes;removedFiles++;
      }
      mixedRetired++;mixedSaved+=old.bytes-replacementBytes;
    }finally{for(const file of contentFiles(stage))unlinkSync(containedPath(stage,file.logical));removeEmpty(stage);}
  }
  git(checkout,['rev-list','--objects','--no-object-names','--missing=allow-promisor',...tips]);
  assertStable();
  return {status:'complete',looseBytes,candidateBytes,candidateFiles:candidates.length,packBytes,packCount:packCandidates.length,mixedRetired,mixedSaved,mixedSkipped,removedBytes,removedFiles};
}

// Completed history retirement may leave loose objects without any reference.
// Include reflogs, the live index, explicit data pins and scratch publication
// indexes. Only unreachable, unchanged loose objects are removed.
export function pruneUnreferencedLooseObjects(checkout,{apply=false,protectedRevisions=[],assertIdle=()=>{}}={}){
  const common=resolve(checkout,git(checkout,['rev-parse','--git-common-dir']));
  if(common!==resolve(checkout,'.git'))throw Error('Loose retirement requires the shared repository root');
  const objects=containedPath(common,'objects');
  const state=()=>gitStorageState(checkout),before=state();
  if(before.heads.some(head=>head.status))throw Error('Preserve current checkout changes before retiring unreachable objects');
  const reach=new Set(git(checkout,['rev-list','--objects','--no-object-names','--all','--reflog','--indexed-objects','--missing=allow-promisor',...protectedRevisions]).split('\n'));
  const scratch=resolve(checkout,'.pando-store');
  if(existsSync(scratch))for(const entry of readdirSync(scratch,{withFileTypes:true})){
    if(!entry.isFile()||entry.isSymbolicLink()||!entry.name.endsWith('.index'))continue;
    const file=containedPath(scratch,entry.name);
    const output=execFileSync('git',['ls-files','--stage'],{cwd:checkout,env:{...environment(),GIT_INDEX_FILE:file},encoding:'utf8',maxBuffer:128*1024**2});
    for(const line of output.split('\n')){const match=/^\d+ ([a-f0-9]{40}) \d\t/.exec(line);if(match)reach.add(match[1]);}
  }
  const candidates=[];
  for(const bucket of readdirSync(objects,{withFileTypes:true})){
    if(!/^[a-f0-9]{2}$/.test(bucket.name)||!bucket.isDirectory()||bucket.isSymbolicLink())continue;
    const directory=containedPath(objects,bucket.name);
    for(const entry of readdirSync(directory,{withFileTypes:true})){
      if(!/^[a-f0-9]{38}$/.test(entry.name)||!entry.isFile()||entry.isSymbolicLink()||reach.has(bucket.name+entry.name))continue;
      const path=resolve(directory,entry.name),info=lstatSync(path,{bigint:true,throwIfNoEntry:false});
      if(info?.isFile()&&!info.isSymbolicLink()&&info.nlink===1n)candidates.push({path,directory,bytes:Number(info.size),identity:[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':')});
    }
  }
  const candidateBytes=candidates.reduce((sum,file)=>sum+file.bytes,0);
  if(!apply)return {status:'preview',candidateFiles:candidates.length,candidateBytes,removedFiles:0,removedBytes:0};
  assertIdle();assertState(checkout,before);
  let removedFiles=0,removedBytes=0,lastDirectory='';
  for(const file of candidates){
    if(file.directory!==lastDirectory){containedPath(objects,file.directory);assertIdle();lastDirectory=file.directory;}
    if(removedFiles%2048===0)assertState(checkout,before);
    const now=lstatSync(file.path,{bigint:true,throwIfNoEntry:false});
    if(!now?.isFile()||now.isSymbolicLink()||now.nlink!==1n||[now.dev,now.ino,now.size,now.mtimeNs,now.ctimeNs].join(':')!==file.identity)continue;
    unlinkSync(file.path);removedFiles++;removedBytes+=file.bytes;
  }
  assertState(checkout,before);
  return {status:'complete',candidateFiles:candidates.length,candidateBytes,removedFiles,removedBytes};
}
const sameSet=(a,b)=>JSON.stringify([...new Set(a)].sort())===JSON.stringify([...new Set(b)].sort());
export function removeEmpty(directory) { for(const name of readdirSync(directory)){const p=containedPath(directory,name);if(!lstatSync(p).isDirectory())throw Error(`Unexpected migration remnant: ${p}`);removeEmpty(p);}rmdirSync(directory); }
export function snapshotGitStorage(shared,progress=()=>{}){
  if(resolve(shared,git(shared,['rev-parse','--git-common-dir']))!==resolve(shared,'.git'))throw Error('Git storage must run at the common repository root');
  progress('hashing existing local Git packs');
  const packs=contentFiles(containedPath(shared,'.git/objects/pack')).filter(f=>/^pack-[a-f0-9]{40}\.(pack|idx|rev|promisor|mtimes|keep)$/.test(f.logical)).map(f=>recordFile(shared,f.path));
  const promisor=new Set();for(const p of packs.filter(p=>p.path.endsWith('.promisor')))for(const oid of indexObjects(resolve(shared,p.path.slice(0,-9)+'.idx')))promisor.add(oid);
  progress('enumerating every local Git object, including unreachable objects');
  const objects=localObjects(shared),id=randomUUID();progress(`inventoried ${objects.length} local objects`);
  return {id,schema:'pando-git-storage-v1',stagingPath:`.git/pando-repack-${id}`,packs,objects,promisor:[...promisor].sort(),gitState:gitStorageState(shared),deleted:[],phase:'inventoried'};
}
export function repackLocalObjects(shared,journal,save=()=>{},assertIdle=()=>{}){
  const packRoot=containedPath(shared,'.git/objects/pack'),staging=containedPath(shared,journal.stagingPath||`.pando-store/repack-${journal.id}`);
  const wanted=journal.packObjectIds||journal.objects.map(o=>o.oid),wantedSet=new Set(wanted);
  if(!journal.newPacks){
    assertState(shared,journal.gitState);
    if(!sameSet(localObjectIds(shared),journal.objects.map(o=>o.oid)))throw Error('Local object set changed before packing');
    packHeadroom(shared,journal.objects,wanted);
    mkdirSync(staging,{recursive:true});
    const promised=new Set(journal.promisor),newPacks=[];
    for(const [name,ids] of [['promisor',journal.promisor.filter(oid=>wantedSet.has(oid))],['local',wanted.filter(oid=>!promised.has(oid))]]){
      if(!ids.length)continue;
      const prefix=containedPath(staging,name),hash=git(shared,['pack-objects','--non-empty','--threads=2',prefix],ids.join('\n')+'\n');
      if(!/^[a-f0-9]{40}$/.test(hash))throw Error('Unexpected pack output');
      const base=`${prefix}-${hash}`,actual=packObjects(base+'.idx');
      if(!sameSet(actual,ids))throw Error('New standalone pack does not contain its exact local object partition');
      if(name==='promisor')writeFileSync(base+'.promisor','');
      newPacks.push({base,hash,promisor:name==='promisor',objects:actual});
    }
    if(!sameSet(newPacks.flatMap(p=>p.objects),wanted))throw Error('New pack union differs');
    journal.newPacks=newPacks;save();
  }
  for(const pack of journal.newPacks)for(const ext of ['pack','idx',...(pack.promisor?['promisor']:[])]){
    const source=pack.base+'.'+ext,target=containedPath(packRoot,`pack-${pack.hash}.${ext}`);
    if(existsSync(source)){if(existsSync(target)){if(fileHash(source)!==fileHash(target))throw Error('Pack destination collision');}else renameSync(source,target);}
    if(!existsSync(target))throw Error('New pack installation incomplete');
  }
  const verifyInstalled=journal.phase==='packs-installed'?verifiedPackIdentity:packObjects;
  for(const pack of journal.newPacks)if(!sameSet(verifyInstalled(resolve(packRoot,`pack-${pack.hash}.idx`)),pack.objects))throw Error('Installed pack differs');
  for(const index of journal.retainedIndexes||[]){
    const path=containedPath(packRoot,index);
    if(!sameSet(verifyInstalled(path),indexObjects(path)))throw Error('Retained pack payload integrity differs from its index');
  }
  assertState(shared,journal.gitState);
  if(!sameSet(localObjectIds(shared),journal.objects.map(o=>o.oid)))throw Error('Local object set changed during packing');
  assertIdle();
  git(shared,['multi-pack-index','write','--stdin-packs'],[...(journal.retainedIndexes||[]),...journal.newPacks.map(p=>`pack-${p.hash}.idx`)].join('\n')+'\n');
  git(shared,['multi-pack-index','verify']);
  journal.phase='packs-installed';save();
  const keep=new Set(journal.newPacks.flatMap(p=>['pack','idx','promisor'].map(ext=>`pack-${p.hash}.${ext}`)));
  for(const item of journal.packs){
    if(keep.has(basename(item.path)))continue;
    const path=containedPath(packRoot,resolve(shared,item.path));if(!existsSync(path))continue;
    if(!same(path,item))throw Error(`Old pack changed: ${path}`);
    assertIdle();
    unlinkSync(path);journal.deleted.push({...item,reason:'exact complete object set verified in new local packs'});
  }
  const loose=git(shared,['prune-packed','--dry-run']).split('\n').filter(Boolean).map(line=>{
    const match=/^rm -f (\.git\/objects\/[a-f0-9]{2}\/[a-f0-9]{38})$/.exec(line);
    if(!match)throw Error('Unexpected packed loose-object path: '+line);
    return recordFile(shared,containedPath(shared,match[1]));
  });
  git(shared,['prune-packed']);
  for(const item of loose)if(!existsSync(resolve(shared,item.path)))journal.deleted.push({...item,reason:'verified packed local object'});
  if(!sameSet(localObjectIds(shared),journal.objects.map(o=>o.oid)))throw Error('Local objects missing after pack replacement');
  for(const pack of journal.newPacks)packObjects(resolve(packRoot,`pack-${pack.hash}.idx`));
  assertState(shared,journal.gitState);
  // Failed writes in this journal-owned staging folder are no longer useful:
  // every local object has been independently verified in the installed packs.
  for(const file of contentFiles(staging))unlinkSync(containedPath(staging,file.path));
  if(existsSync(staging))removeEmpty(staging);journal.phase='git-compacted';save();
}
