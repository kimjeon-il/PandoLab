import {existsSync,lstatSync,readFileSync,readdirSync,readlinkSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {libraryRelease,libraryConfig} from './library-context.mjs';

const manifest='assets/data/territories/faces/world/manifest.json';
const revision=/^[a-f0-9]{40}$/;
// A publication can install an edition while a selective copy is running.
// Compare the last few deltas and their effective memberships before handoff.
export function checkHandoff(db,filename){
 if(!existsSync(filename+'.drain')||!existsSync(filename+'.retained'))return;
 if(db.prepare('SELECT 1 FROM retention_dirty LIMIT 1').get())return;
 const candidate=new DatabaseSync(filename+'.retained',{readOnly:true,timeout:1000});
 try{
  const same=(sql,...args)=>{
   const rows=d=>JSON.stringify(d.prepare(sql).all(...args));
   if(rows(db)!==rows(candidate))throw Error('Unapplied concurrent change: '+sql);
  };
  same('SELECT id,revision FROM edition ORDER BY id');
  same('SELECT * FROM active');
  same('SELECT stamp,rev,hex(body) body,error FROM pending_edits ORDER BY rowid');
  same('SELECT * FROM counter ORDER BY kind');
  same('SELECT max(id) id,count(*) n FROM block INDEXED BY block_receipt');
  for(const {id} of db.prepare('SELECT id FROM edition ORDER BY id DESC LIMIT 4').all()){
   same('SELECT path,block FROM member WHERE edition=? ORDER BY path',id);
   same('SELECT source,distance FROM member_origin WHERE edition=? ORDER BY distance',id);
   same('SELECT operation FROM territory_operation WHERE edition=? ORDER BY operation',id);
   same('SELECT ordinal,body_id FROM change_entries WHERE edition=? ORDER BY ordinal',id);
  }
 }finally{candidate.close();}
}
function alive(pid){
 if(!Number.isSafeInteger(pid)||pid<=0)throw Error('Invalid territory reader PID');
 try{process.kill(pid,0);}
 catch(e){if(e.code==='ESRCH')return false;if(e.code!=='EPERM')throw e;}
 return true;
}
function externalPins(checkout,appRoot,retain){
 const addPath=value=>{
  for(const part of value.split(/[\\/]/))if(revision.test(part))retain(part);
 };
 const config=join(appRoot,'config','library-data.json');
 if(existsSync(config)){
  const pin=JSON.parse(readFileSync(config,'utf8'));
  retain(pin.revision);
  for(const mount of pin.mounts??[]){
   const path=join(appRoot,mount);
   if(lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink())addPath(readlinkSync(path));
  }
 }
 for(const dir of [join(checkout,'.pando-store','leases'),join(appRoot,'.library-data','runtime-leases')]){
  if(!existsSync(dir))continue;
  for(const name of readdirSync(dir)){
   if(!name.endsWith('.json'))continue;
   const file=join(dir,name);
   if(!lstatSync(file).isFile())throw Error('Unexpected library lease');
   const lease=JSON.parse(readFileSync(file,'utf8'));
   if(!alive(lease.pid))continue;
   if(lease.revision)retain(lease.revision);
   if(lease.view)addPath(lease.view);
   for(const path of lease.materialized??[])addPath(path);
  }
 }
 const file=join(checkout,'.pando-store','workrooms.sqlite');
 if(existsSync(file)){
  const rooms=new DatabaseSync(file,{readOnly:true,timeout:1000});
  try{
   for(const row of rooms.prepare("SELECT json_extract(data,'$.preview.revision') AS rev FROM rooms").iterate())
    if(row.rev)retain(row.rev);
  }finally{rooms.close();}
 }
}

// The result is a snapshot. Recompute it at the final write gate; a saved
// selection is never an authority to delete or publish a block.
export function protection(db,checkout,appRoot){
 const query=(sql,...args)=>db.prepare(sql).all(...args);
 const known=new Map(query('SELECT id,revision FROM edition').map(r=>[r.revision,r.id]));
 const editions=new Set(query('SELECT edition FROM active').map(r=>r.edition));
 const aliases=new Set(),blocks=new Set();
 function retain(rev){
  if(known.has(rev))editions.add(known.get(rev));
  else if(revision.test(rev))aliases.add(rev);
  else throw Error('Invalid protected edition');
 }
 const tables=new Set(query("SELECT name FROM sqlite_master WHERE type='table'").map(r=>r.name));
 if(tables.has('pending_edits'))for(const row of query('SELECT DISTINCT rev FROM pending_edits'))retain(row.rev);
 if(tables.has('pending_viewer'))for(const row of query('SELECT DISTINCT edition FROM pending_viewer'))retain(row.edition);
 if(tables.has('territory_reader')){
  for(const row of query('SELECT token,pid,revision FROM territory_reader')){
   if(alive(row.pid))retain(row.revision);
  }
 }
 externalPins(checkout,appRoot,retain);
 // A catalog-only change can reuse a different SQLite revision. Resolve
 // matching world members from its immutable descriptor without a network call.
 const ids=new Map(query('SELECT id,sha FROM block INDEXED BY block_receipt').map(r=>[r.id,r.sha]));
 for(const rev of aliases){
  const index=libraryRelease(appRoot,{...libraryConfig(appRoot),revision:rev},{fetch:true}).index();
  const keys=new Set(Object.entries(index.files).filter(([k])=>k.includes('/faces/world/')).map(([,v])=>v.sha256));
  if(!keys.size)throw Error('Missing protected world: '+rev);
  for(const [id,sha] of ids)if(keys.has(sha))blocks.add(id);
 }
 // Protect a newly sealed publication before it acquires a reader lease, as
 // well as pending publication children of the current active edition.
 for(const r of query(`SELECT p.edition,h.parent FROM prepared_edition p JOIN edition e ON e.id=p.edition
   LEFT JOIN edition_parent h ON h.edition=p.edition
   WHERE h.parent IN (SELECT edition FROM active) OR e.created>=datetime('now','-2 hours')`)){
  editions.add(r.edition);
  if(r.parent!=null)editions.add(r.parent);
 }
 const origins=db.prepare('SELECT source FROM member_origin WHERE edition=? ORDER BY distance');
 const members=db.prepare('SELECT path,block FROM member WHERE edition=?');
 const cached=new Map();
 for(const id of editions){
  const seen=new Set();
  for(const {source} of origins.all(id)){
   if(!cached.has(source))cached.set(source,members.all(source));
   for(const {path,block} of cached.get(source)){
    if(seen.has(path))continue;
    seen.add(path); // a tombstone also masks every earlier value
    if(block!=null)blocks.add(block);
   }
  }
  if(!seen.has(manifest))throw Error('Missing protected manifest: '+id);
 }
 // Every segmented span originates in a preserved immutable manifest.
 // Read just its reference list, never the full monolithic payload.
 for(const {block} of query('SELECT DISTINCT block FROM member WHERE path=? AND block IS NOT NULL',manifest)){
  blocks.add(block);
  const {refs}=db.prepare('SELECT CASE WHEN packed=2 THEN body END refs FROM block WHERE id=?').get(block);
  if(refs)for(const [,,origin] of JSON.parse(Buffer.from(refs)))if(origin!=null)blocks.add(origin);
 }
 return {editions:[...editions],blocks,inactive:[...ids.keys()].filter(id=>!blocks.has(id))};
}

export function retireReaders(db){
 const rows=db.prepare('SELECT DISTINCT token,pid FROM territory_reader').all();
 const remove=db.prepare('DELETE FROM territory_reader WHERE token=? AND pid=?');
 for(const {token,pid} of rows)if(!alive(pid))remove.run(token,pid);
}
