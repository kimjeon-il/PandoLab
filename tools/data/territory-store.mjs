import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {join} from 'node:path';
import {mkdirSync,existsSync} from 'node:fs';
import {analyticWorldRoot as root,faceManifestHeader} from '../../scripts/lib/globe-analytic-source.mjs';
import {manifestBlocks} from './library-editions.mjs';
import {retentionSchema,recoveryReader} from './territory-retention.mjs';
import {readPreparedPack} from './territory-prepared.mjs';

const digest=b=>createHash('sha256').update(b).digest('hex');
const check=(ok,message)=>{if(!ok)throw Error('Territory store: '+message);};
// A joint partition can give one source edge thousands of successors on
// the same day. Store the exact numbers once per parent and date.
export function groupSuccessors(links){
 const groups=new Map();
 for(const {kind,parent,child,day} of links){
  const key=JSON.stringify([kind,parent,day]);
  if(!groups.has(key))groups.set(key,{kind,parent,day,children:[]});
  groups.get(key).children.push(child);
 }
 return [...groups.values()].map(({kind,parent,day,children})=>children.length===1?
  {kind,parent,day,child:children[0]}:{kind,parent,day,children});
}
function appendChange(db,edition,ordinal,body){
 const hash=digest(body);
 const row=db.prepare('SELECT id,body FROM change_bodies WHERE sha=?').get(hash);
 if(row)check(changeText(row.body)===body,'change payload mismatch');
 const id=row?.id??db.prepare('INSERT INTO change_bodies(sha,body) VALUES(?,?)')
  .run(hash,body.length>256?gzipSync(body,{level:3}):body).lastInsertRowid;
 db.prepare('INSERT INTO change_entries VALUES(?,?,?)').run(edition,ordinal,id);
}
const changeText=value=>typeof value==='string'?value:gunzipSync(value).toString('utf8');

function prepareChanges(db){
 db.function('territory_change_text',{deterministic:true},changeText);
 const kind=()=>db.prepare("SELECT type FROM sqlite_master WHERE name='change_log'").get()?.type;
 if(kind()==='view')return;
 db.exec('BEGIN IMMEDIATE');
 try{
  const prior=kind();
  if(prior!=='view'){
   if(prior)db.exec('ALTER TABLE change_log RENAME TO old_change_log');
   db.exec(`CREATE TABLE change_bodies(id INTEGER PRIMARY KEY, sha TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
    CREATE TABLE change_entries(edition INTEGER REFERENCES edition,ordinal INTEGER,body_id INTEGER NOT NULL REFERENCES change_bodies,PRIMARY KEY(edition,ordinal)) WITHOUT ROWID;
    CREATE VIEW change_log AS SELECT edition,ordinal,territory_change_text(body) AS body FROM change_entries JOIN change_bodies ON body_id=id;`);
   if(prior){
    for(const row of db.prepare('SELECT * FROM old_change_log').iterate())appendChange(db,row.edition,row.ordinal,row.body);
    check(!db.prepare('SELECT * FROM old_change_log EXCEPT SELECT * FROM change_log LIMIT 1').get(),'change log conversion failed');
    db.exec('DROP TABLE old_change_log');
   }
  }
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}
}
export function territoryPath(checkout){return join(checkout,'.pando-store','world-face-edits.sqlite');}
export function territoryStore(checkout,{ledger,loadPack}={}){
 mkdirSync(join(checkout,'.pando-store'),{recursive:true});
 const path=territoryPath(checkout),guard=new DatabaseSync(path+'.switch');
 let connection;
 try{
  guard.exec('PRAGMA busy_timeout=15000; BEGIN IMMEDIATE');
  check(!existsSync(path+'.rollback'),'interrupted handoff requires verification');
  connection=new DatabaseSync(path);
 }finally{guard.close();}
 return openStore(connection,ledger,loadPack);
}

// An unnamed SQLite database is private to the connection and cannot be
// mistaken for a publishable checkout. SQLite removes its temp file on close.
export function verifyRemoteRestore(revision,resolve,maxBytes){
 const trial=openStore(new DatabaseSync(''));
 try{
  if(maxBytes!==undefined){
   const pages=Math.floor(maxBytes/trial.db.prepare('PRAGMA page_size').get().page_size);
   check(Number.isSafeInteger(pages)&&pages>0,'insufficient temporary storage');
   trial.db.exec('PRAGMA max_page_count='+pages);
  }
  return restoreTerritory(trial,revision,resolve,{activate:true,verify:true});
 }
 finally{trial.close();}
}

function openStore(db,ledger,loadPack){
 try{
 db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-32768; PRAGMA journal_size_limit=8388608');
 if(!db.prepare('PRAGMA page_count').get().page_count)db.exec('PRAGMA auto_vacuum=INCREMENTAL');
 if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')db.exec('PRAGMA journal_mode=WAL');
 if(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('counter','edition_catalog','member','lineage','publication','number_grant','allocation','edition_parent','territory_operation')").get().n!==9)db.exec(`
 CREATE TABLE IF NOT EXISTS edition(id INTEGER PRIMARY KEY, revision TEXT UNIQUE NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE IF NOT EXISTS block(id INTEGER PRIMARY KEY, sha TEXT NOT NULL, size INTEGER NOT NULL, packed INTEGER NOT NULL, body BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS member(edition INTEGER REFERENCES edition, path TEXT, block INTEGER REFERENCES block, PRIMARY KEY(edition,path)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS by_path ON member(path,edition DESC);
 CREATE TABLE IF NOT EXISTS active(singleton INTEGER PRIMARY KEY CHECK(singleton=1),edition INTEGER REFERENCES edition);
 CREATE TABLE IF NOT EXISTS object(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT CHECK(kind IN ('face','edge')),number INTEGER NOT NULL CHECK(number>0), UNIQUE(kind,number));
 CREATE TABLE IF NOT EXISTS edition_parent(edition INTEGER PRIMARY KEY REFERENCES edition,parent INTEGER REFERENCES edition);
 CREATE TABLE IF NOT EXISTS territory_operation(edition INTEGER REFERENCES edition,operation TEXT,PRIMARY KEY(edition,operation)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS version(object INTEGER REFERENCES object,edition INTEGER REFERENCES edition,sequence INTEGER NOT NULL, PRIMARY KEY(object,edition)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS lineage(parent INTEGER REFERENCES object,child INTEGER REFERENCES object,edition INTEGER REFERENCES edition,day TEXT, CHECK(parent<>child),PRIMARY KEY(parent,child,edition,day)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS ownership(block INTEGER REFERENCES block,face INTEGER,first TEXT,last TEXT,chain TEXT NOT NULL, CHECK(first<=last), PRIMARY KEY(block,face,first)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS edge(block INTEGER REFERENCES block,number INTEGER,l INTEGER,r INTEGER,refs TEXT, PRIMARY KEY(block,number)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS edition_catalog(root TEXT,rev TEXT,body TEXT NOT NULL,checksum TEXT NOT NULL,PRIMARY KEY(root,rev)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS number_grant(generation INTEGER PRIMARY KEY,scope TEXT NOT NULL,request TEXT UNIQUE NOT NULL,face INTEGER NOT NULL,edge INTEGER NOT NULL,size INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS allocation(request TEXT PRIMARY KEY,body TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS counter(kind TEXT PRIMARY KEY,n INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS publication(edition INTEGER PRIMARY KEY REFERENCES edition, published TEXT NOT NULL);
 `);
 prepareChanges(db);
 retentionSchema(db);
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='edition_member'").get()){
  db.exec('BEGIN IMMEDIATE');
  try{
   db.exec(`CREATE TABLE IF NOT EXISTS member_origin(
     edition INTEGER REFERENCES edition, source INTEGER REFERENCES edition,
     distance INTEGER NOT NULL, PRIMARY KEY(edition,distance), UNIQUE(edition,source)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO member_origin SELECT id,id,0 FROM edition;
    CREATE TRIGGER IF NOT EXISTS member_self AFTER INSERT ON edition BEGIN
     INSERT INTO member_origin VALUES(NEW.id,NEW.id,0);
    END;
    CREATE VIEW IF NOT EXISTS edition_member AS
     SELECT origin.edition,m.path,m.block FROM member_origin origin JOIN member m ON m.edition=origin.source
     WHERE m.block IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM member_origin closer JOIN member override
       ON override.edition=closer.source AND override.path=m.path
      WHERE closer.edition=origin.edition AND closer.distance<origin.distance);
    COMMIT`);
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
 }
 db.exec('CREATE INDEX IF NOT EXISTS block_receipt ON block(id,sha,size); CREATE INDEX IF NOT EXISTS ownership_face ON ownership(face,block)');
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prepared_edition'").get()){
  db.exec('BEGIN IMMEDIATE');
  try{
   db.exec(`CREATE INDEX IF NOT EXISTS edge_number ON edge(number,block);
    CREATE INDEX IF NOT EXISTS block_origin ON member(block,edition);
    CREATE TABLE IF NOT EXISTS manifest_piece(sha TEXT PRIMARY KEY,body BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS prepared_edition(edition INTEGER PRIMARY KEY REFERENCES edition,packed BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS prepared_pack(edition INTEGER REFERENCES prepared_edition ON DELETE CASCADE,object TEXT NOT NULL,
      body BLOB NOT NULL,PRIMARY KEY(edition,object)) WITHOUT ROWID;
    COMMIT`);
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
 }
 db.exec(`CREATE TABLE IF NOT EXISTS prepared_slice(
   edition INTEGER, object TEXT, offset INTEGER NOT NULL, block INTEGER NOT NULL REFERENCES block,
   PRIMARY KEY(edition,object,offset),
   FOREIGN KEY(edition,object) REFERENCES prepared_pack(edition,object) ON DELETE CASCADE
  ) WITHOUT ROWID`);
 }catch(error){db.close();throw error;}
 const sql=new Map();
 function stmt(s){if(!sql.has(s))sql.set(s,db.prepare(s));return sql.get(s);}
 const lookup=revision=>revision==null?undefined:stmt('SELECT id FROM edition WHERE revision=?').get(revision)?.id;
 const token=randomUUID(),leases=new Set(),restoreBlock=recoveryReader(loadPack);
 function retain(revision){
  if(!revision||leases.has(revision))return;
  stmt('INSERT INTO territory_reader VALUES(?,?,?)').run(token,process.pid,revision);
  leases.add(revision);
 }
 function close(){
  try{if(leases.size)stmt('DELETE FROM territory_reader WHERE token=?').run(token);}
  finally{db.close();}
 }
 function resident(revision){
  const ed=lookup(revision);
  return !!ed&&!stmt('SELECT 1 FROM archived_block a JOIN edition_member m ON m.block=a.block WHERE m.edition=? LIMIT 1').get(ed);
 }
 function hydrate(id){
  const r=stmt('SELECT r.* FROM block b JOIN block_restore r ON r.sha=b.sha AND r.size=b.size WHERE b.id=? AND b.packed=3').get(id);
  if(!r){
   const hit=stmt('SELECT sha,size,packed,body FROM block WHERE id=?').get(id);
   check(hit&&(hit.packed===0||hit.packed===1),'missing archived receipt');
   const data=hit.packed?gunzipSync(hit.body,{maxOutputLength:hit.size+1}):Buffer.from(hit.body);
   check(data.length===hit.size&&digest(data)===hit.sha,'damaged concurrently restored block');
   return data;
  }
  const bytes=restoreBlock(r),encoded=restoreBlock(r,true),packed=Number(r.encoding==='gzip');
  transaction(()=>{
   const updated=stmt('UPDATE block SET body=?,packed=? WHERE id=? AND packed=3').run(encoded,packed,id);
   if(updated.changes)index(id,stmt('SELECT path FROM member WHERE block=? LIMIT 1').get(id).path,bytes);
   stmt('DELETE FROM archived_block WHERE block=?').run(id);
  });
  return bytes;
 }
 function materialize(revision,{projection=false}={}){
  retain(revision);
  const ed=lookup(revision);
  check(ed,'unknown recovery edition');
  const rows=stmt(`SELECT DISTINCT a.block FROM edition_member m JOIN archived_block a ON a.block=m.block
   JOIN block b INDEXED BY block_receipt ON b.id=a.block JOIN block_restore r ON r.sha=b.sha
   WHERE m.edition=? AND (?=0 OR m.path GLOB '*/world/arc/*' OR m.path GLOB '*/world/owner/*')
   ORDER BY r.object`).all(ed,Number(projection));
  for(const row of rows)hydrate(row.block);
  if(!projection)check(resident(revision),'incomplete recovery');
 }
 const active=()=>stmt('SELECT revision FROM active JOIN edition ON active.edition=edition.id').get()?.revision;
 function transaction(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const value=fn();db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}
 }
 function read(revision,path){
  const row=stmt('SELECT id,sha,size,packed,body FROM edition_member m JOIN block ON block.id=m.block WHERE edition=? AND path=?').get(lookup(revision),path);
  check(row,'missing block '+path);
  if(row.packed===3)return hydrate(row.id);
  let bytes;
  if(row.packed===2){
   check(path===root+'manifest.json','unexpected segmented block');
   const refs=JSON.parse(Buffer.from(row.body));
   let offset=0,original,origin;
   bytes=Buffer.allocUnsafe(row.size);
   for(const [key,length,block,start] of refs){
    check(Number.isSafeInteger(length)&&length>0&&length<=262144&&length<=row.size-offset,'bad manifest span');
    let raw;
    if(block!==undefined){
     if(!original){
      const base=stmt('SELECT sha,size,packed,body FROM block WHERE id=?').get(block);
      check(base?.packed===1&&base.size<=128*1024**2,'bad manifest origin');
      original=gunzipSync(base.body,{maxOutputLength:base.size});
      check(original.length===base.size&&digest(original)===base.sha,'damaged manifest origin');
      origin=block;
     }
     check(block===origin&&Number.isSafeInteger(start)&&start>=0&&start+length<=original.length,'bad original span');
     raw=original.subarray(start,start+length);
    }else{
     const piece=stmt('SELECT body FROM manifest_piece WHERE sha=?').get(key);
     check(piece,'missing manifest piece');
     raw=gunzipSync(piece.body,{maxOutputLength:length});
    }
    check(raw.length===length&&digest(raw)===key,'invalid manifest piece');
    raw.copy(bytes,offset);offset+=length;
   }
   check(offset===bytes.length,'incomplete manifest');
  }else bytes=row.packed?gunzipSync(row.body,{maxOutputLength:row.size}):Buffer.from(row.body);
  check(bytes.length===row.size&&digest(bytes)===row.sha,'damaged block '+path);
  return bytes;
 }
 function register(kind,n){
  check(Number.isSafeInteger(n)&&n>0,'invalid '+kind+' number');
  stmt('INSERT OR IGNORE INTO object(kind,number) VALUES(?,?)').run(kind,n);
  return stmt('SELECT id FROM object WHERE kind=? AND number=?').get(kind,n).id;
 }
 function index(id,path,bytes){
  const name=path.slice(root.length),kind=name.split('/')[0];
  // Both readers use the edition's signed tile and arc pages. A second
  // spatial tree per changed render blob rewrites thousands of unrelated
  // bounds and loses precision. Keep the verified render block itself.
  if(!['arc','owner'].includes(kind))return;
  const rows=JSON.parse(bytes);
  for(const row of rows){
   if(kind==='arc'){
    const [n,l,r,refs]=row;
    register('edge',n);
    if(l)register('face',l);
    if(r)register('face',r);
    stmt('INSERT INTO edge VALUES(?,?,?,?,?)').run(id,n,l,r,JSON.stringify(refs));
   }
   if(kind==='owner'){
    const [face,first,last,owners]=row;
    register('face',face);
    stmt('INSERT INTO ownership VALUES(?,?,?,?,?)').run(id,face,first,last,JSON.stringify(owners));
   }
  }
 }
 function verify(revision,entries){
  const ed=lookup(revision);
  check(ed,'unknown edition');
  if(!resident(revision))materialize(revision);
  const members=stmt('SELECT path FROM edition_member WHERE edition=? ORDER BY path').all(ed);
  check(members.length===Object.keys(entries).filter(p=>p.startsWith(root)).length,'incomplete archive');
  const manifest=JSON.parse(read(revision,root+'manifest.json'));
  const counts={};
  for(const [kind,specs] of Object.entries(manifest.chunks)){
   let start=0;
   for(const spec of specs){
    start+=spec.count;
   }
   counts[kind]=start;
  }
  const sizes={vertex:0,run:0,arc:0,owner:0},arcs=new Set(),sides=new Set(),limits=new Map();
  let maxVertex=-1,maxRun=0;
  for(const {path}of members){
   const bytes=read(revision,path);
   check(digest(bytes)===entries[path]?.sha256,'round trip '+path);
   const kind=path.slice(root.length).split('/')[0];
   if(!Object.hasOwn(sizes,kind))continue;
   const block=stmt('SELECT block FROM edition_member WHERE edition=? AND path=?').get(ed,path).block;
   const raw=JSON.parse(bytes);
   sizes[kind]+=raw.length;
   if(kind==='vertex'){
    check(raw.every(row=>Array.isArray(row)&&row.length===2&&row.every(v=>Number.isFinite(v)||typeof v==='string')),'vertex mismatch');
   }else if(kind==='run'){
    for(const row of raw){
     check(Array.isArray(row)&&row.length>=2,'run mismatch');
     for(const v of row){check(Number.isSafeInteger(v)&&v>=0,'vertex reference');maxVertex=Math.max(maxVertex,v);}
    }
   }else if(kind==='arc'){
    const rows=new Map(stmt('SELECT * FROM edge WHERE block=?').all(block).map(a=>[a.number,a]));
    for(const [id,l,r,refs]of raw){
     const a=rows.get(id);
     check(!arcs.has(id)&&a?.l===l&&a.r===r&&a.refs===JSON.stringify(refs),'edge mismatch');
     arcs.add(id);sides.add(l);sides.add(r);
     for(const ref of refs){check(Number.isSafeInteger(ref)&&ref!==0,'run reference');maxRun=Math.max(maxRun,Math.abs(ref));}
    }
   }else{
    const rows=new Map(stmt('SELECT * FROM ownership WHERE block=?').all(block).map(v=>[v.face+'@'+v.first,v]));
    for(const [id,from,to,chain]of raw){
     const row=rows.get(id+'@'+from);
     check(row?.last===to&&row.chain===JSON.stringify(chain)&&(!limits.has(id)||limits.get(id)<from),'ownership mismatch '+id);
     limits.set(id,to);
    }
   }
  }
  for(const k of Object.keys(sizes))check(sizes[k]===counts[k],'record count '+k);
  for(const id of limits.keys())check(sides.has(id),'missing face '+id);
  check(maxVertex<counts.vertex&&maxRun<=counts.run,'detached reference');
  if(manifest.variants)for(const [arc,from,to,refs]of JSON.parse(read(revision,root+'variants.json')))
   check(arcs.has(arc)&&from<=to&&refs.every(n=>Number.isSafeInteger(n)&&n&&Math.abs(n)<=counts.run),'dated edge');
  check(!stmt('PRAGMA foreign_key_check').get(),'foreign keys');
  return {...sizes,files:members.length,faces:limits.size};
 }
 function catalog(revision,meta){
  const ed=lookup(revision);
  if(!ed)return;
  if(meta){
   const bytes=Buffer.from(JSON.stringify(meta));
   // This immutable remote receipt can be fetched again. A reader must not
   // queue behind a journal writer just to populate this optional index.
   db.exec('PRAGMA busy_timeout=0');
   try{
    stmt("INSERT OR IGNORE INTO edition_catalog VALUES('territory-index',?,?,?)").run(revision,gzipSync(bytes,{level:1}),digest(bytes));
    return true;
   }catch(error){
    if((error.errcode&255)!==5)throw error;
    return false;
   }finally{db.exec('PRAGMA busy_timeout=15000');}
  }
  const record=stmt("SELECT checksum AS sha,body FROM edition_catalog WHERE root='territory-index' AND rev=?").get(revision);
  if(!record)return;
  const bytes=gunzipSync(record.body);
  check(digest(bytes)===record.sha,'damaged catalog');
  return JSON.parse(bytes);
 }
 function verifyCandidate(revision){
  const ed=lookup(revision);
  check(ed,'unverified publication');
  // Metadata equality cannot validate a damaged local transfer. Check only
  // this edition's inserted blocks and its inherited manifest spans.
  if(!stmt('SELECT 1 FROM prepared_edition WHERE edition=?').get(ed))return;
  for(const {path} of stmt('SELECT path FROM member WHERE edition=? AND block IS NOT NULL').iterate(ed))
   read(revision,path);
 }
 function published(revision,expected){
  if(lookup(revision)&&!resident(revision))materialize(revision);
  verifyCandidate(revision);
  return transaction(()=>{
   const ed=lookup(revision);
   check(ed,'unverified publication');
   if(active()!==revision){
    check(active()===expected,'stale publication');
    stmt('INSERT OR REPLACE INTO active VALUES(1,?)').run(ed);
   }
   stmt("INSERT OR IGNORE INTO publication VALUES(?,CURRENT_TIMESTAMP)").run(ed);
   stmt('DELETE FROM prepared_edition WHERE edition=?').run(ed);
  });
 }
 function prepared(revision){
  const ed=lookup(revision);
  if(!ed)return;
  const row=stmt('SELECT packed FROM prepared_edition WHERE edition=?').get(ed);
  if(!row)return;
  retain(revision);
  for(const {block} of stmt(`SELECT DISTINCT s.block FROM prepared_slice s JOIN archived_block a USING(block)
    JOIN block b INDEXED BY block_receipt ON b.id=s.block JOIN block_restore r ON r.sha=b.sha
    WHERE s.edition=? ORDER BY r.object`).all(ed))hydrate(block);
  const packed=Buffer.from(row.packed),batches=new Map();
  check(digest(packed).slice(0,40)===revision,'damaged prepared descriptor');
  for(const {object,body:stored} of stmt('SELECT object,body FROM prepared_pack WHERE edition=?').iterate(ed)){
   const body=readPreparedPack(db,ed,object,stored,loadPack);
   const parts=[];
   let cursor=0,offset=0;
   for(const span of stmt('SELECT offset,b.body FROM prepared_slice p JOIN block b ON p.block=b.id WHERE edition=? AND object=? ORDER BY offset').iterate(ed,object)){
    const gap=span.offset-offset;
    check(gap>=0&&cursor+gap<=body.length,'damaged prepared span');
    if(gap)parts.push(body.subarray(cursor,cursor+gap));
    parts.push(span.body);
    cursor+=gap;offset=span.offset+span.body.length;
   }
   parts.push(body.subarray(cursor));
   const bytes=Buffer.concat(parts);
   check(digest(bytes)===object,'damaged prepared pack');
   batches.set(object,bytes);
  }
  return {revision,packed,batches};
 }
 function reserve(counts,request){
  check(typeof request==='string'&&request.length>0&&request.length<=256,'missing allocation request');
  const kinds=['face','edge'];
  for(const k of kinds)check(Number.isSafeInteger(counts[k]?.count)&&counts[k].count>0&&Number.isSafeInteger(counts[k].min)&&counts[k].min>0,'invalid range');
  // Completed allocations are immutable. A retry can read its numbers
  // during an unrelated install. Recheck misses under the writer lock.
  function existing(){
   const hit=stmt('SELECT body FROM allocation WHERE request=?').get(request);
   if(!hit)return;
   const prior=JSON.parse(hit.body);
   check(kinds.every(k=>prior[k].count===counts[k].count),'changed allocation request');
   return prior;
  }
  const allocated=existing();
  if(allocated)return allocated;
  for(let attempt=0;attempt<8;attempt++){
   const floor={};
   const done=transaction(()=>{
    const prior=existing();
    if(prior)return prior;
    const ranges={},grants=stmt('SELECT * FROM number_grant ORDER BY generation').all();
    for(const k of kinds){
     const {min,count}=counts[k];
     floor[k]=Math.max(min-1,stmt('SELECT max(number) n FROM object WHERE kind=?').get(k).n??0,
      stmt('SELECT n FROM counter WHERE kind=?').get(k)?.n??0);
     for(const g of grants){
      const start=Math.max(floor[k]+1,g[k]-g.size+1);
      if(start+count-1<=g[k]){ranges[k]={start,count};break;}
     }
    }
    if(!ranges.face||!ranges.edge)return;
    for(const k of kinds)stmt('INSERT OR REPLACE INTO counter VALUES(?,?)').run(k,ranges[k].start+ranges[k].count-1);
    stmt('INSERT INTO allocation VALUES(?,?)').run(request,JSON.stringify(ranges));
    return ranges;
   });
   if(done)return done;
   check(ledger,'no remote reservation authority');
   // Outside the write transaction. Other clients may keep editing while offline.
   const g=ledger.claim(randomUUID(),floor,Math.max(100000,...kinds.map(k=>counts[k].count)));
   check(kinds.every(k=>Number.isSafeInteger(g[k])&&g[k]-g.size>=floor[k]),'unsafe grant');
   transaction(()=>stmt('INSERT OR IGNORE INTO number_grant VALUES(?,?,?,?,?,?)').run(g.generation,g.scope,g.request,g.face,g.edge,g.size));
  }
  throw Error('Number pool unavailable');
 }
 function members(ed){
  return stmt('SELECT m.path,b.id,b.sha,b.size FROM edition_member m JOIN block b INDEXED BY block_receipt ON b.id=m.block WHERE m.edition=?').all(ed);
 }
 function sameMembers(ed,entries,count){
  const rows=members(ed);
  return rows.length===count&&rows.every(({path,sha,size})=>entries[path]?.sha256===sha&&entries[path].bytes===size);
 }
 // A catalog-only publication can point at the same complete world. Readers
 // must not install a duplicate edition under another editor's writer lock.
 function matchingRevision(entries){
  const key=root+'manifest.json',manifest=entries[key];
  if(!manifest)return;
  const matches=stmt('SELECT m.edition,e.revision FROM member m JOIN block b ON b.id=m.block JOIN edition e ON e.id=m.edition WHERE m.path=? AND b.sha=? ORDER BY m.edition DESC').all(key,manifest.sha256);
  for(const match of matches)if(resident(match.revision)&&sameMembers(match.edition,entries,Object.keys(entries).length))return match.revision;
 }
 function missing(entries){
  const absent=new Map();
  for(const [path,s]of Object.entries(entries))if(path.startsWith(root)&&
    !stmt('SELECT 1 FROM member m JOIN block b ON b.id=m.block WHERE m.path=? AND b.sha=? LIMIT 1').get(path,s.sha256))absent.set(path,s);
  return absent;
 }
 // Compare logical rows across page boundaries. Moving a row to a different
 // compressed page or renumbering vertex slots does not change its version.
 function differences(previous,changed,baseline,arcChanges){
  const rows=[new Map(),new Map()];
  const before=baseline??new Map(stmt('SELECT path,block AS id FROM edition_member WHERE edition=?').all(lookup(previous)??-1).map(r=>[r.path,r]));
  function collect(target,path,bytes){
   const kind=path.slice(root.length).split('/')[0];
   const records=JSON.parse(kind==='render'?gunzipSync(bytes):bytes);
   if(kind==='render'&&!Array.isArray(records))return;
   function add(key,value){
    if(!target.has(key))target.set(key,[]);
    target.get(key).push(JSON.stringify(value));
   }
   for(const row of records){
    if(kind==='owner')add('face:'+row[0],row.slice(1));
    if(kind==='render'&&row?.box)add('edge:'+row.id,[row.left,row.right,row.sourceSha256,
     row.variants.map(v=>[v.from,v.to,v.sourceSha256])]);
   }
  }
  for(const path of new Set([...before.keys(),...changed.keys()])){
   if(!/^(owner|render)\//.test(path.slice(root.length)))continue;
   if(arcChanges&&path.startsWith(root+'render/'))continue;
   const row=changed.get(path);
   if(before.has(path)&&before.get(path).id===row?.id)continue;
   if(before.has(path)){
    collect(rows[0],path,read(previous,path));
   }
   if(row){
    const origin=row.id&&stmt('SELECT e.revision FROM member m JOIN edition e ON e.id=m.edition WHERE m.block=? LIMIT 1').get(row.id);
    collect(rows[1],path,row.bytes??read(origin.revision,path));
   }
  }
  const touched=arcChanges?arcChanges.map(id=>['edge',id]):[];
  for(const key of new Set([...rows[0].keys(),...rows[1].keys()])){
   if(rows[0].get(key)?.sort().join('\n')===rows[1].get(key)?.sort().join('\n'))continue;
   const [kind,n]=key.split(':');touched.push([kind,Number(n)]);
  }
  return touched;
 }
 function install(revision,entries,get,{expected=active(),activate=false,links=[],prepared:plan,priorManifest,arcChanges}={}){
  if(plan){
   check(!activate&&plan.revision===revision&&digest(plan.packed).slice(0,40)===revision,'invalid prepared descriptor');
   for(const [object,bytes] of plan.batches)check(digest(bytes)===object,'invalid prepared pack');
   // Commit and fsync the WAL before returning. The persistent review worker
   // checkpoints after answering. Bound growth even outside that worker.
   db.exec('PRAGMA wal_autocheckpoint=8192');
  }
  const source=Object.entries(entries).filter(([path])=>path.startsWith(root));
  check(source.length&&entries[root+'manifest.json'],'missing manifest');
  function finish(ed,inserted){
   if(plan&&!stmt('SELECT 1 FROM publication WHERE edition=?').get(ed)){
    stmt('DELETE FROM prepared_edition WHERE edition=?').run(ed);
    stmt('INSERT INTO prepared_edition VALUES(?,?)').run(ed,plan.packed);
    const slices=new Map();
    // A pack often consists almost entirely of the exact world pages
    // already installed above. Store only the intervening bytes.
    for(const [path] of source){
     const entry=plan.locations?.[path];
     if(!entry||entry.edition||!entry.object||entry.blocks)continue;
     const {object,offset,length}=entry;
     const row=inserted?.get(path)??stmt('SELECT b.id,b.body FROM edition_member m JOIN block b ON m.block=b.id WHERE m.edition=? AND m.path=?').get(ed,path);
     if(!row||row.body.length!==length||!plan.batches.get(object)?.subarray(offset,offset+length).equals(row.body))continue;
     if(!slices.has(object))slices.set(object,[]);
     slices.get(object).push({offset,length,block:row.id});
    }
    for(const [object,bytes] of plan.batches){
     const spans=(slices.get(object)??[]).sort((a,b)=>a.offset-b.offset),parts=[];
     let cursor=0;
     for(const {offset,length} of spans){
      check(offset>=cursor&&offset+length<=bytes.length,'overlapping pack spans');
      parts.push(bytes.subarray(cursor,offset));cursor=offset+length;
     }
     parts.push(bytes.subarray(cursor));
     // Keep the parent key small during the foreign key probes. In a
     // WITHOUT ROWID table the trailing blob also occupies the key pages.
     // The final bytes and every slice become visible in one commit.
     const body=Buffer.concat(parts);
     stmt('INSERT INTO prepared_pack VALUES(?,?,?)').run(ed,object,spans.length?Buffer.alloc(0):body);
     for(const {offset,block} of spans)stmt('INSERT INTO prepared_slice VALUES(?,?,?,?)').run(ed,object,offset,block);
     if(spans.length)stmt('UPDATE prepared_pack SET body=? WHERE edition=? AND object=?').run(body,ed,object);
    }
   }
   if(activate)stmt('INSERT OR REPLACE INTO active VALUES(1,?)').run(ed);
   return ed;
  }
  // An idempotent retry may repair an interrupted transfer, never substitute
  // another set of world members under an already installed revision.
  const assertInstalled=ed=>check(sameMembers(ed,entries,source.length),'revision member mismatch');
  const installed=lookup(revision);
  if(installed){
   assertInstalled(installed);
   if(!resident(revision))materialize(revision);
   if(!activate&&!plan)return installed;
   verifyCandidate(revision);
   return transaction(()=>{
    if(activate)check(expected===active(),'stale head');
    return finish(installed);
   });
  }
  // A catalog-only edition inherits the complete verified world. Replaying
  // the identical delta would issue the same operations and versions again.
  // A place-only publication can also move the channel during preparation.
  // Rebind the transfer only for the same verified world and same parent.
  if(!activate&&!links.length&&(plan||expected===null)){
   const alias=matchingRevision(Object.fromEntries(source));
   const reusable=alias&&(!plan||stmt('SELECT 1 FROM edition_parent JOIN prepared_edition USING(edition) WHERE edition=? AND parent=?')
    .get(lookup(alias),lookup(expected)??-1));
   if(reusable&&plan)verifyCandidate(alias);
   if(reusable)return transaction(()=>{
    const concurrent=lookup(revision);
    if(concurrent){assertInstalled(concurrent);return finish(concurrent);}
    const parent=lookup(alias);
    const ed=stmt('INSERT INTO edition(revision) VALUES(?)').run(revision).lastInsertRowid;
    stmt('INSERT INTO edition_parent VALUES(?,?)').run(ed,parent);
    stmt('INSERT INTO member_origin SELECT ?,source,distance+1 FROM member_origin WHERE edition=?').run(ed,parent);
    assertInstalled(ed);
    return finish(ed);
   });
  }
  const changed=new Map(),pieces=new Map();
  const baseline=new Map(members(lookup(expected)??-1).map(row=>[row.path,row]));
  for(const [path,s]of source){
   check(Number.isSafeInteger(s.bytes)&&s.bytes>=0,'invalid member size '+path);
   const current=baseline.get(path);
   if(current&&current.sha===s.sha256&&current.size===s.bytes){changed.set(path,{id:current.id});continue;}
   const prior=stmt('SELECT b.id FROM member m JOIN block b INDEXED BY block_receipt ON b.id=m.block WHERE m.path=? AND b.sha=? AND b.size=? ORDER BY m.edition DESC LIMIT 1').get(path,s.sha256,s.bytes);
   if(prior){
    if(stmt('SELECT 1 FROM archived_block WHERE block=?').get(prior.id))hydrate(prior.id);
    changed.set(path,{id:prior.id});continue;
   }
   const bytes=get(path);
   check(bytes&&bytes.length===s.bytes&&digest(bytes)===s.sha256,'input mismatch '+path);
   if(path===root+'manifest.json'&&bytes.length>262144){
    const refs=[],inherited=new Map();
    // A previously installed monolithic manifest remains an immutable block.
    // Keep direct byte spans into it, even after several subsequent edits.
    // Never follow chains of manifests when loading a single edition.
    if(current&&priorManifest){
     check(priorManifest.length===current.size&&digest(priorManifest)===current.sha,'wrong manifest preimage');
     const {packed}=stmt('SELECT packed FROM block WHERE id=?').get(current.id);
     if(packed===1){
      for(const {sha256,start,bytes:size} of manifestBlocks(priorManifest,current.sha))
       inherited.set(sha256,[sha256,size,current.id,start]);
     }else if(packed===2){
      const {body}=stmt('SELECT body FROM block WHERE id=?').get(current.id);
      // The verified parent already references both monolithic spans and
      // local pieces. Looking up every inherited piece by key here would
      // read its compressed payload again for each subsequent edit.
      for(const ref of JSON.parse(Buffer.from(body))){
       check(ref.length===2||ref.length===4,'invalid parent manifest span');
       inherited.set(ref[0],ref);
      }
     }
    }
    for(const part of manifestBlocks(bytes,s.sha256)){
     const old=inherited.get(part.sha256);
     if(old&&old[1]===part.bytes){refs.push(old);continue;}
     refs.push([part.sha256,part.bytes]);
     if(!pieces.has(part.sha256)&&!stmt('SELECT 1 FROM manifest_piece WHERE sha=?').get(part.sha256))
      pieces.set(part.sha256,gzipSync(part.body,{level:1}));
    }
    changed.set(path,{bytes,packed:2,body:Buffer.from(JSON.stringify(refs))});
   }else if(plan?.locations?.[path]?.object&&!plan.locations[path].edition){
    const {object,offset,length,encoding}=plan.locations[path];
    const pack=plan.batches.get(object);
    check(pack&&Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(length)&&length>0&&offset+length<=pack.length,'invalid packed world span');
    const encoded=pack.subarray(offset,offset+length);
    const packed=encoding==='gzip';
    check((packed||encoding==='identity')&&(packed?gunzipSync(encoded,{maxOutputLength:bytes.length}):encoded).equals(bytes),'invalid packed world page');
    changed.set(path,{bytes,packed,body:encoded});
   }else{
    const packed=!path.endsWith('.gz');
    changed.set(path,{bytes,packed,body:packed?gzipSync(bytes,{level:1}):bytes});
   }
  }
  const body=changed.get(root+'manifest.json');
  const manifest=body.bytes?faceManifestHeader(body.bytes):null;
  if(manifest)for(const s of Object.values(manifest.chunks).flat())
   check(entries[root+s.file]?.sha256===s.sha256,'unbound '+s.file);
  else{
   const reference=stmt('SELECT edition FROM member WHERE block=? LIMIT 1').get(body.id).edition;
   const known=stmt('SELECT path,block FROM edition_member WHERE edition=?').all(reference);
   check(known.length===source.length&&known.every(({path,block})=>changed.get(path)?.id===block),'altered members for unchanged manifest');
  }
  const history=(manifest??JSON.parse(read(stmt('SELECT e.revision FROM member m JOIN edition e ON m.edition=e.id WHERE block=? LIMIT 1').get(body.id).revision,root+'manifest.json'))).history;
  const delta=history?.format==='territory-delta-v1';
  const parent=delta?history.base:expected;
  if(delta){
   // The immutable member receipt was checked against the bytes at install.
   // Resolve by the history's actual parent even for a cold replay or alias.
   const key=root+'manifest.json';
   const receipt=parent===expected?baseline.get(key):
    stmt('SELECT b.sha FROM edition_member m JOIN block b ON b.id=m.block WHERE m.edition=? AND m.path=?').get(lookup(parent)??-1,key);
   check(receipt&&receipt.sha===history.previous,'missing or mismatched parent');
   check(Array.isArray(history.edits)&&history.edits.every(e=>typeof e.stamp==='string'&&e.stamp),'invalid operation');
  }
  // Earlier checkouts could install an identical world under another
  // revision without assigning baseline versions. Anchor those editions
  // to the verified versioned member set before their first delta.
  let anchor;
  if(delta&&!stmt('SELECT 1 FROM edition_parent WHERE edition=?').get(lookup(parent))&&
     !stmt('SELECT 1 FROM version WHERE edition=? LIMIT 1').get(lookup(parent))){
   anchor=stmt(`SELECT a.edition FROM member a JOIN member b ON a.block=b.block
    WHERE b.edition=? AND b.path=? AND EXISTS (SELECT 1 FROM version WHERE edition=a.edition)
    ORDER BY a.edition LIMIT 1`).get(lookup(parent),root+'manifest.json')?.edition;
   check(anchor,'missing version baseline');
  }
  const inherited=parent===expected?baseline:new Map(members(lookup(parent)??-1).map(row=>[row.path,row]));
  const arcs=plan&&arcChanges&&delta&&manifest&&parent===expected?
   arcChanges(history.previous,manifest.renderIndex.root):undefined;
  const changes=differences(parent,changed,inherited,arcs);
  return transaction(()=>{
   const inserted=new Map();
   if(activate)check(expected===active(),'stale head');
   let ed=lookup(revision);
   // A concurrent preparer can finish after the optimistic check above.
   if(ed){
    assertInstalled(ed);
    return finish(ed);
   }else{
    ed=stmt('INSERT INTO edition(revision) VALUES(?)').run(revision).lastInsertRowid;
    if(anchor)stmt('INSERT OR IGNORE INTO edition_parent VALUES(?,?)').run(lookup(parent),anchor);
    if(parent){
     const prior=lookup(parent);
     stmt('INSERT INTO edition_parent VALUES(?,?)').run(ed,prior);
     stmt('INSERT INTO member_origin SELECT ?,source,distance+1 FROM member_origin WHERE edition=?').run(ed,prior);
     for(const path of inherited.keys())if(!changed.has(path))stmt('INSERT INTO member VALUES(?,?,NULL)').run(ed,path);
    }
    if(delta)for(const {stamp,operationId=stamp} of history.edits){
     check(typeof operationId==='string'&&operationId.length>0,'invalid operation identity');
     check(!stmt(`WITH RECURSIVE chain(id) AS (SELECT ? UNION ALL SELECT parent FROM edition_parent JOIN chain ON edition=id)
      SELECT 1 FROM territory_operation JOIN chain ON edition=id WHERE operation=? LIMIT 1`).get(lookup(parent),operationId),'repeated operation');
     stmt('INSERT INTO territory_operation VALUES(?,?)').run(ed,operationId);
    }
    for(const [key,bytes] of pieces)stmt('INSERT OR IGNORE INTO manifest_piece VALUES(?,?)').run(key,bytes);
    for(const [path,row] of changed){
     let block=row.id;
     if(block&&inherited.get(path)?.id===block)continue;
     if(!block){
      block=stmt('INSERT INTO block(sha,size,packed,body) VALUES(?,?,?,?)').run(entries[path].sha256,row.bytes.length,Number(row.packed),row.body).lastInsertRowid;
      if(plan)inserted.set(path,{id:block,body:row.body});
      index(block,path,row.bytes);
     }
     stmt('INSERT INTO member VALUES(?,?,?)').run(ed,path,block);
    }
    for(const [kind,n]of Object.entries(history?.numbers??{})){
     check(['face','edge'].includes(kind)&&Number.isSafeInteger(n)&&n>0,'invalid issued numbers');
     stmt('INSERT INTO counter VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET n=max(n,excluded.n)').run(kind,n);
    }
    for(const [i,edit]of (history?.edits??[]).entries())appendChange(db,ed,i,JSON.stringify(edit));
    const added=history?.edits?.flatMap(e=>e.lineage??[])??[];
    // Delta history keeps a cumulative copy for independent recovery. The
    // local parent chain already owns its ancestors' split/merge records.
    const objects=new Map();
    function objectId(kind,n){
     const key=kind+':'+n;
     if(!objects.has(key))objects.set(key,register(kind,n));
     return objects.get(key);
    }
    const inherit=stmt('INSERT OR IGNORE INTO lineage VALUES(?,?,?,?)');
    for(const {kind,parent,child,children,day}of [...links,...(delta?added:history?.lineage??added)]){
     check(children===undefined||(child===undefined&&Array.isArray(children)&&children.length>1),'invalid split');
     const ancestor=objectId(kind,parent);
     for(const n of children??[child]){
      check(n!==parent&&Number.isSafeInteger(n)&&n>0,'invalid successor');
      inherit.run(ancestor,objectId(kind,n),ed,day);
     }
    }
   }
   if(changes.length){
    const touch=stmt(`WITH RECURSIVE chain(id) AS (SELECT ? UNION ALL SELECT parent FROM edition_parent JOIN chain ON edition=id)
     INSERT INTO version(object,edition,sequence) SELECT id,?,COALESCE((SELECT MAX(sequence)+1 FROM version JOIN chain ON edition=chain.id WHERE object=o.id),1) FROM object o WHERE kind=? AND number=?`);
    for(const [kind,n]of changes)touch.run(lookup(parent)??null,ed,kind,n);
   }
   return finish(ed,inserted);
  });
 }
 return {db,catalog,missing,matchingRevision,reserve,published,prepared,verifyCandidate,lookup,active,install,verify,read,transaction,close,retain,resident,materialize};
}

export function restoreTerritory(store,revision,resolve,{activate=false,verify=false}={}){
 if(store.lookup(revision)&&!store.resident(revision))store.materialize(revision);
 const expected=store.active(),seen=new Set(),stack=[],manifestPath=root+'manifest.json';
 function snapshot(id){
  const view=resolve(id),entries=view.index.files;
  check(view.revision===id&&entries[manifestPath],'unexpected world edition');
  const bytes=view.decode(entries[manifestPath]);
  check(digest(bytes)===entries[manifestPath].sha256,'incorrect manifest');
  return {view,bytes};
 }
 let cursor=revision,oldest;
 while(!store.lookup(cursor)){
  check(!seen.has(cursor),'edition cycle');seen.add(cursor);
  oldest=snapshot(cursor);
  const {history}=faceManifestHeader(oldest.bytes);
  stack.push(cursor);
  if(history?.format!=='territory-delta-v1')break;
  check(/^[a-f0-9]{40}$/.test(history.base)&&history.base!==cursor,'invalid territory parent');
  cursor=history.base;
 }
 for(const id of stack.reverse()){
  const {view,bytes}=oldest??snapshot(id);
  oldest=undefined;
  const entries=view.index.files,pending=store.missing(entries);
  pending.delete(manifestPath);
  if(pending.size>=16)view.prefetch?.([...pending.values()].map(e=>e.stored));
  store.install(view.revision,entries,p=>p===manifestPath?bytes:view.decode(entries[p]),{expected:null});
 }
 const result=verify?store.verify(revision,resolve(revision).index.files):undefined;
 if(activate)store.published(revision,expected);
 return result;
}
