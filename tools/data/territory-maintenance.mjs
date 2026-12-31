import {spawn} from 'node:child_process';
import {existsSync,lstatSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {contentHash} from './library-content.mjs';
import {librarySharedCheckout,withLibraryLock} from './library-context.mjs';
import {protection,retireReaders} from './territory-protection.mjs';
import {verifyPublicBlocks} from './territory-retention.mjs';
import {archiveUnique} from './territory-recovery.mjs';
import {territoryPath} from './territory-store.mjs';

const tool=fileURLToPath(import.meta.url);
const handoff=path=>['.retained','.rollback','.drain','.compact'].some(s=>existsSync(path+s));
const version=db=>db.prepare('PRAGMA data_version').get().data_version;

// Check original bytes off the writer lock. A prepared slice is part of a
// sealed transfer: equality of the uncompressed block alone is insufficient.
function batch(db,protectedIds){
 const slices=new Set(db.prepare('SELECT DISTINCT block FROM prepared_slice').all().map(r=>r.block));
 const read=db.prepare('SELECT packed,body FROM block WHERE id=?');
 const rows=db.prepare(`SELECT b.id,b.sha,b.size,r.source,r.object,r.offset,r.length,r.encoding,e.encoded
   FROM block b INDEXED BY block_receipt JOIN block_restore r ON r.sha=b.sha AND r.size=b.size
   LEFT JOIN encoded_restore e USING(sha)
   WHERE r.verified>0 AND b.id NOT IN (SELECT block FROM archived_block) ORDER BY b.id`);
 const selected=[];
 let bytes=0;
 for(const r of rows.iterate()){
  if(protectedIds.has(r.id)||r.size<=0||r.size>32*1024**2)continue;
  if(!/^(?:[0-9a-f]{40}|recovery)$/.test(r.source)||!/^[0-9a-f]{64}$/.test(r.object)||
     !['gzip','identity'].includes(r.encoding)||r.offset<0||r.length<1)throw Error('Invalid territory receipt');
  const encoded=r.encoded??(r.encoding==='identity'?r.sha:null);
  if(slices.has(r.id)&&!encoded)continue;
  const {packed,body}=read.get(r.id);
  if(packed!==0&&packed!==1)continue;
  bytes+=body.length;
  const raw=packed?gunzipSync(body,{maxOutputLength:r.size+1}):body;
  if(raw.length!==r.size||contentHash(raw)!==r.sha)throw Error('Damaged local block '+r.id);
  if(!slices.has(r.id)||contentHash(body)===encoded)selected.push(r.id);
  if(selected.length>=128||selected.length&&bytes>=16*1024**2)break;
 }
 return selected;
}

export function reclaimVerified(db,checkout,appRoot,commit){
 const start=version(db);
 const ids=batch(db,protection(db,checkout,appRoot).blocks);
 if(!ids.length)return 0;
 return commit(()=>{
  // The library gate keeps mounts and pins stable. An edit, reader lease,
  // or new publication on another connection invalidates the entire selection.
  const current=protection(db,checkout,appRoot);
  db.exec('BEGIN IMMEDIATE');
  try{
   if(start!==version(db)||handoff(territoryPath(checkout))){
    db.exec('ROLLBACK');return 0;
   }
   const dropEdges=db.prepare('DELETE FROM edge WHERE block=?');
   const dropOwners=db.prepare('DELETE FROM ownership WHERE block=?');
   const stub=db.prepare("UPDATE block SET packed=3,body=x'' WHERE id=? AND packed IN (0,1)");
   const archive=db.prepare('INSERT INTO archived_block VALUES(?)');
   let count=0;
   for(const id of ids){
    if(current.blocks.has(id))continue;
    if(stub.run(id).changes!==1)throw Error('Concurrent territory recovery');
    dropEdges.run(id);dropOwners.run(id);archive.run(id);count++;
   }
   db.exec('COMMIT');
   return count;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
 });
}

// Only abandoned preparations are eligible for new public uploads. Published
// inputs go through existing pack verification. Never publish a whole journal.
async function maintainPreparations(db,job,checkout,root){
 const path=territoryPath(checkout);
 const busy=()=>handoff(path)||existsSync(join(root,'.library-data','prepare.lock'));
 if(busy())return;
 const roots=()=>protection(db,checkout,root);
 const candidates=db.prepare(`SELECT DISTINCT m.block id FROM prepared_edition p JOIN member m USING(edition)
    JOIN block b INDEXED BY block_receipt ON b.id=m.block
    WHERE b.sha NOT IN (SELECT sha FROM block_restore) AND NOT EXISTS
     (SELECT 1 FROM member o WHERE o.block=m.block AND o.edition NOT IN (SELECT edition FROM prepared_edition))
    ORDER BY id`).all();
 if(!candidates.length)return;
 const live=roots().blocks;
 const cursor=job.prepare('PRAGMA user_version').get().user_version;
 const waiting=candidates.map(r=>r.id).filter(id=>!live.has(id));
 if(!waiting.length)return;
 const start=waiting.findIndex(id=>id>cursor);
 const ids=waiting.slice(Math.max(0,start),Math.max(0,start)+128);
 const result=await archiveUnique(db,ids,{limit:1,eligible:()=>busy()?[]:roots().inactive});
 if(result.failed)console.error('Unreadable territory preparation blocks:',result.failed);
 if(ids.at(-1)<=2147483647)job.exec('PRAGMA user_version='+ids.at(-1));
}

export async function maintenance(action,checkout,root){
 const path=territoryPath(checkout);
 if(!['idle','published','reclaim'].includes(action)||!existsSync(path)||handoff(path))return;
 if(resolve(checkout)!==resolve(librarySharedCheckout(root)))throw Error('Territory checkout mismatch');
 for(const suffix of ['','.switch','.maintenance']){
  const file=lstatSync(path+suffix,{throwIfNoEntry:false});
  if(file&&(!file.isFile()||file.nlink!==1))throw Error('Unsafe territory maintenance path');
 }
 // A second publication or idle pass skips this batch. The independent
 // SQLite lock releases on exit without blocking live readers or saves.
 const job=new DatabaseSync(path+'.maintenance');
 let db;
 try{
  job.exec('BEGIN IMMEDIATE');
  const gate=new DatabaseSync(path+'.switch');
  try{
   gate.exec('BEGIN IMMEDIATE');
   if(handoff(path)||!existsSync(path))return;
   db=new DatabaseSync(path,{timeout:200});
  }finally{gate.close();}
  if(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum!==2||
     !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retained_pack_piece'").get())return;
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_size_limit=8388608');
  retireReaders(db);
  if(action!=='reclaim'){
   const revisions=db.prepare(`SELECT revision FROM edition e JOIN publication p ON p.edition=e.id
    ORDER BY p.published DESC,e.id DESC LIMIT 3`).all().map(r=>r.revision);
   await verifyPublicBlocks(db,checkout,{limit:2,revisions,log:row=>{
    if(row.error)console.error('Territory restore deferred',row);
   }});
  }
  if(action==='idle')await maintainPreparations(db,job,checkout,root);
  let reclaimed=0;
  const free=()=>db.prepare('PRAGMA freelist_count').get().freelist_count;
  const busy=()=>handoff(path)||existsSync(join(root,'.library-data','prepare.lock'));
  for(let n=0;!busy()&&n<(action==='reclaim'?1024:3);n++){
   const count=reclaimVerified(db,checkout,root,operation=>withLibraryLock(root,operation));
   reclaimed+=count;
   if(!count)break;
  }
  for(let n=0;!busy()&&n<(action==='reclaim'?2048:8)&&free()>=1024;n++)
   db.prepare('PRAGMA incremental_vacuum(1024)').all();
  if(action==='reclaim')console.log({reclaimed,freePages:free(),deferred:busy()});
  job.exec('COMMIT');
  return reclaimed;
 }finally{db?.close();job.close();}
}

export function scheduleTerritoryMaintenance(checkout,root){
 // The published edition is already durable. A failed maintenance launch
 // must never cause publication to be replayed.
 const failed=e=>console.error('Territory maintenance pending:',e.message);
 try{
  const child=spawn(process.execPath,[tool,'published',checkout,root],
   {cwd:root,windowsHide:true,detached:true,stdio:['ignore','ignore','inherit']});
  child.on('error',failed);child.unref();
 }catch(e){failed(e);}
}

if(process.argv[1]&&resolve(process.argv[1])===tool){
 try{await maintenance(...process.argv.slice(2));}
 catch(e){
  if((e.errcode&255)!==5&&(e.errcode&255)!==6&&e.cause?.code!=='EEXIST'){
   console.error('Territory maintenance deferred:',e.message);process.exitCode=1;
  }
 }
}
