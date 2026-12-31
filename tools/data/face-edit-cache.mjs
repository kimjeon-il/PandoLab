import {cacheBytes} from '../../scripts/lib/local-cache-budget.mjs';
import {createHash} from 'node:crypto';
import {deflateRawSync,inflateRawSync,inflateSync} from 'node:zlib';
import {serialize,deserialize} from 'node:v8';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const checksum=(key,bytes)=>createHash('sha256').update(key).update(bytes).digest('hex');
const maxPage=64*1024**2;

// Only the interactive workspace can consume these derived pages. Publication
// always replays approved records against the original immutable edition.
export function editCache(db,manifestHash){
 const root=hash('workbench-overlay-2/'+process.versions.v8+'/'+manifestHash);
 const stats={restored:0,applied:0,stored:0,rejected:0,busy:0};
 const enabled=()=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='draft_topology'").get();
 function hydrate(row){
  if(!row.journalBody)return row;
  if(!/^[a-f0-9]{64}$/.test(row.journalBody))throw Error('Invalid journal pointer');
  const chunks=db.prepare('SELECT packed FROM edit_parts JOIN edit_blocks ON edit_blocks.key=edit_parts.block WHERE body=? ORDER BY ordinal')
   .all(Buffer.from(row.journalBody,'hex'));
  const bytes=Buffer.concat(chunks.map(({packed})=>inflateSync(packed)));
  if(hash(bytes)!==row.journalBody)throw Error('Missing or corrupt world edit payload');
  const record=JSON.parse(bytes);
  if(record.stamp!==row.stamp)throw Error('Mismatched world edit receipt');
  return record;
 }
 function store(key,delta){
  const bytes=serialize(delta);
  if(bytes.length>maxPage)return;
  const packed=deflateRawSync(bytes,{level:1}),sum=checksum(key,packed);
  const timeout=db.prepare('PRAGMA busy_timeout').get().timeout;
  try{
   db.exec('PRAGMA busy_timeout=0;BEGIN IMMEDIATE');
   db.prepare('INSERT OR REPLACE INTO draft_topology(cache_key,checksum,body,size) VALUES(?,?,?,?)').run(key,sum,packed,packed.length);
   db.prepare('DELETE FROM draft_topology WHERE rowid IN (SELECT id FROM (SELECT rowid id,sum(size) OVER (ORDER BY rowid DESC) total FROM draft_topology) WHERE total>?)').run(cacheBytes.draftTopology);
   db.exec('COMMIT');
   stats.stored++;
  }catch(error){
   if(db.isTransaction)db.exec('ROLLBACK');
   if(![5,6].includes(error.errcode&255))throw error;
   stats.busy++;
  }finally{db.exec('PRAGMA busy_timeout='+timeout);}
 }
 function apply(workspace,row,parent){
  if(!row.journalBody||!enabled()){
   const record=hydrate(row);
   workspace.edit(record.request,true,record.allocation);
   stats.applied++;
   return null;
  }
  const key=parent&&hash(parent+'/'+row.journalBody+'/'+row.stamp);
  const cached=key&&db.prepare('SELECT checksum,body FROM draft_topology WHERE cache_key=?').get(key);
  if(cached){
   if(checksum(key,cached.body)===cached.checksum){
    const delta=deserialize(inflateRawSync(cached.body,{maxOutputLength:maxPage}));
    workspace.restoreDelta(delta);
    stats.restored++;
    return key;
   }
   stats.rejected++;
  }
  const record=hydrate(row);
  if('run' in record.request)throw Error('Reselect the archived boundary by edge number');
  const delta=workspace.applyDelta(record);
  stats.applied++;
  if(key)store(key,delta);
  return key;
 }
 return {root,apply,hydrate,stats};
}
