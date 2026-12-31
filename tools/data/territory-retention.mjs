import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {contentHash} from './library-content.mjs';
import {recoveryPack} from './library-editions.mjs';

const world='assets/data/territories/faces/world/';
const sha=/^[a-f0-9]{64}$/;
const rev=/^[a-f0-9]{40}$/;
const exec=promisify(execFile);
export function retentionSchema(db){
 db.exec(`CREATE TABLE IF NOT EXISTS block_restore(
 sha TEXT PRIMARY KEY, size INTEGER NOT NULL, source TEXT NOT NULL, object TEXT NOT NULL,
 offset INTEGER NOT NULL, length INTEGER NOT NULL, encoding TEXT NOT NULL,
 verified INTEGER NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS archived_block(block INTEGER PRIMARY KEY REFERENCES block);
 CREATE TABLE IF NOT EXISTS encoded_restore(sha TEXT PRIMARY KEY,encoded TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS territory_reader(
 token TEXT, pid INTEGER NOT NULL, revision TEXT, PRIMARY KEY(token,revision)) WITHOUT ROWID;`);
}
function decode(bytes,r){
 if(!Number.isSafeInteger(r.offset)||r.offset<0||!Number.isSafeInteger(r.length)||r.length<1||
    r.offset+r.length>bytes.length||!['gzip','identity'].includes(r.encoding))throw Error('Bad recovery span');
 const part=bytes.subarray(r.offset,r.offset+r.length);
 const raw=r.encoding==='gzip'?gunzipSync(part,{maxOutputLength:r.size+1}):part;
 if(raw.length!==r.size||contentHash(raw)!==r.sha)throw Error('Recovery block mismatch');
 return raw;
}
export function recoveryReader(load=recoveryPack){
 let key,pack;
 return (r,encoded=false)=>{
  if(!r||!sha.test(r.object)||!(rev.test(r.source)||r.source==='recovery'))throw Error('Missing recovery location');
  if(key!==r.object){
   const bytes=load(r.source,r.object);
   if(contentHash(bytes)!==r.object)throw Error('Invalid recovery pack');
   pack=bytes;key=r.object;
  }
  return encoded?pack.subarray(r.offset,r.offset+r.length):decode(pack,r);
 };
}
// A digest-checked descriptor is only a location hint. Fetch the entire immutable
// pack from the public endpoint and rebuild each candidate in an empty database.
export function verifyPack(db,rows,bytes){
 if(!rows.length||contentHash(bytes)!==rows[0].object)throw Error('Invalid public pack');
 const trial=new DatabaseSync(':memory:');
 try{
  trial.exec('CREATE TABLE restored(sha TEXT PRIMARY KEY,body BLOB NOT NULL)');
  const put=trial.prepare('INSERT INTO restored VALUES(?,?)');
  const get=trial.prepare('SELECT body FROM restored WHERE sha=?');
  for(const r of rows){
   if(r.object!==rows[0].object)throw Error('Mixed remote objects');
   put.run(r.sha,decode(bytes,r));
   if(contentHash(Buffer.from(get.get(r.sha).body))!==r.sha)throw Error('Remote restore failed');
  }
  for(let attempt=0;;attempt++){
   try{db.exec('BEGIN IMMEDIATE');break;}
   catch(error){
    if((error.errcode&255)!==5||attempt>=6)throw error;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200*(attempt+1));
   }
  }
  try{
   const record=db.prepare('INSERT OR IGNORE INTO block_restore VALUES(?,?,?,?,?,?,?,unixepoch())');
   const recordEncoding=db.prepare(`INSERT OR IGNORE INTO encoded_restore SELECT sha,? FROM block_restore
     WHERE sha=? AND size=? AND source=? AND object=? AND offset=? AND length=? AND encoding=?`);
   for(const r of rows){
    if(!sha.test(r.sha)||!sha.test(r.object)||!(r.source==='recovery'||rev.test(r.source)))throw Error('Invalid proof identity');
    record.run(r.sha,r.size,r.source,r.object,r.offset,r.length,r.encoding);
    recordEncoding.run(contentHash(bytes.subarray(r.offset,r.offset+r.length)),r.sha,r.size,r.source,r.object,r.offset,r.length,r.encoding);
   }
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
 }finally{trial.close();}
}
export async function verifyPublicBlocks(db,checkout,{limit=Infinity,log=()=>{},revisions,encodedOnly=false}={}){
 retentionSchema(db);
 const wanted=new Map(db.prepare(`SELECT sha,size FROM block INDEXED BY block_receipt
  WHERE sha NOT IN (SELECT sha FROM block_restore) AND id NOT IN
  (SELECT block FROM edition_member WHERE edition=(SELECT edition FROM active))`).all().map(b=>[b.sha,b.size]));
 const packs=new Map(),dir=join(checkout,'.pando-cache','editions');
 if(encodedOnly){
  const missing=db.prepare(`SELECT r.* FROM block_restore r WHERE r.source!='recovery' AND r.encoding='gzip'
   AND r.sha NOT IN (SELECT sha FROM encoded_restore) AND r.sha IN
   (SELECT sha FROM block INDEXED BY block_receipt WHERE id IN (SELECT block FROM prepared_slice))`);
  for(const row of missing.iterate()){
   if(!rev.test(row.source)||!sha.test(row.object))throw Error('Invalid encoded receipt');
   if(!packs.has(row.object))packs.set(row.object,[]);
   packs.get(row.object).push(row);
  }
 }
 if(!encodedOnly&&(!wanted.size||!existsSync(dir)))return {verified:0,failed:0};
 for(const name of encodedOnly?[]:revisions?revisions.map(id=>id+'.gz'):readdirSync(dir)){
  if(!/^[a-f0-9]{40}\.gz$/.test(name))continue;
  const id=name.slice(0,40);
  let data;
  try{
   const packed=readFileSync(join(dir,name));
   if(contentHash(packed).slice(0,40)!==id)continue;
   data=JSON.parse(gunzipSync(packed));
  }catch(e){if(e.code==='ENOENT')continue;throw e;}
  for(const [path,entry] of Object.entries(data.index.files)){
   if(!path.startsWith(world)||entry.encoding!=='identity'||wanted.get(entry.sha256)!==entry.bytes)continue;
   const place=data.locations[entry.stored],source=place?.edition??id;
   if(!place||!sha.test(place.object)||!rev.test(source)||place.sha256!==entry.sha256)continue;
   const {object,offset,length,encoding}=place;
   if(!packs.has(object))packs.set(object,[]);
   packs.get(object).push({sha:entry.sha256,size:entry.bytes,source,object,offset,length,encoding});
   wanted.delete(entry.sha256);
  }
 }
 const queue=[...packs.values()].sort((a,b)=>b.length-a.length).slice(0,limit);
 const stats={verified:0,failed:0,packs:queue.length};
 log(stats);
 async function worker(){
  while(queue.length){
   const rows=queue.shift(),{source,object}=rows[0];
   const url='https://github.com/kimjeon-il/PandoLab-Data/releases/download/library-data-'+source+'/'+object;
   try{
    const {stdout}=await exec('curl',['-fsSL','--proto','=https','--proto-redir','=https','--max-time','180',url],
     {windowsHide:true,encoding:'buffer',maxBuffer:128*1024**2});
    verifyPack(db,rows,stdout);
    stats.verified+=rows.length;
   }catch(error){
    stats.failed+=rows.length;
    log({object,error:error.code??error.message.slice(0,100)});
   }
   if(queue.length%10===0)log({...stats,remaining:queue.length});
  }
 }
 await Promise.all(Array.from({length:3},worker));
 return stats;
}
