import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {join} from 'node:path';
import {mkdirSync} from 'node:fs';
import {analyticWorldRoot as root} from '../../scripts/lib/globe-analytic-source.mjs';

const digest=b=>createHash('sha256').update(b).digest('hex');
const check=(ok,message)=>{if(!ok)throw Error('Territory store: '+message);};
function appendChange(db,edition,ordinal,body){
 const hash=digest(body);
 db.prepare('INSERT INTO change_bodies(sha,body) VALUES(?,?) ON CONFLICT(sha) DO NOTHING').run(hash,body);
 const row=db.prepare('SELECT id FROM change_bodies WHERE sha=? AND body=?').get(hash,body);
 check(row,'change payload mismatch');
 db.prepare('INSERT INTO change_entries VALUES(?,?,?)').run(edition,ordinal,row.id);
}

function prepareChanges(db){
 const kind=()=>db.prepare("SELECT type FROM sqlite_master WHERE name='change_log'").get()?.type;
 if(kind()==='view')return;
 db.exec('BEGIN IMMEDIATE');
 try{
  const prior=kind();
  if(prior!=='view'){
   if(prior)db.exec('ALTER TABLE change_log RENAME TO old_change_log');
   db.exec(`CREATE TABLE change_bodies(id INTEGER PRIMARY KEY, sha TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
    CREATE TABLE change_entries(edition INTEGER REFERENCES edition,ordinal INTEGER,body_id INTEGER NOT NULL REFERENCES change_bodies,PRIMARY KEY(edition,ordinal)) WITHOUT ROWID;
    CREATE VIEW change_log AS SELECT edition,ordinal,body FROM change_entries JOIN change_bodies ON body_id=id;`);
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
export function territoryStore(checkout,{ledger}={}){
 mkdirSync(join(checkout,'.pando-store'),{recursive:true});
 const db=new DatabaseSync(territoryPath(checkout));
 try{
 db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
 if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal')db.exec('PRAGMA journal_mode=WAL');
 if(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('counter','edition_catalog','member','lineage','extent','publication','number_grant','allocation','edition_parent','territory_operation')").get().n!==10)db.exec(`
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
 CREATE INDEX IF NOT EXISTS ownership_date ON ownership(face,first,last);
 CREATE TABLE IF NOT EXISTS edge(block INTEGER REFERENCES block,number INTEGER,l INTEGER,r INTEGER,refs TEXT, PRIMARY KEY(block,number)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS edge_l ON edge(l,block);
 CREATE INDEX IF NOT EXISTS edge_r ON edge(r,block);
 CREATE TABLE IF NOT EXISTS vertex(block INTEGER REFERENCES block,slot INTEGER,x ANY,y ANY,PRIMARY KEY(block,slot)) STRICT, WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS run(block INTEGER REFERENCES block,slot INTEGER,vertices TEXT NOT NULL,PRIMARY KEY(block,slot)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS dependency(block INTEGER REFERENCES block,kind TEXT,number INTEGER,slot INTEGER,PRIMARY KEY(kind,number,block,slot)) WITHOUT ROWID;
 CREATE VIRTUAL TABLE IF NOT EXISTS extent USING rtree(id,minX,maxX,minY,maxY);
 CREATE TABLE IF NOT EXISTS bounds(id INTEGER PRIMARY KEY,block INTEGER REFERENCES block,number INTEGER,first TEXT,last TEXT, UNIQUE(block,number,first));
 CREATE TABLE IF NOT EXISTS edition_catalog(root TEXT,rev TEXT,body TEXT NOT NULL,checksum TEXT NOT NULL,PRIMARY KEY(root,rev)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS number_grant(generation INTEGER PRIMARY KEY,scope TEXT NOT NULL,request TEXT UNIQUE NOT NULL,face INTEGER NOT NULL,edge INTEGER NOT NULL,size INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS allocation(request TEXT PRIMARY KEY,body TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS counter(kind TEXT PRIMARY KEY,n INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS publication(edition INTEGER PRIMARY KEY REFERENCES edition, published TEXT NOT NULL);
 `);
 prepareChanges(db);
 }catch(error){db.close();throw error;}
 const sql=new Map();
 function stmt(s){if(!sql.has(s))sql.set(s,db.prepare(s));return sql.get(s);}
 const lookup=revision=>revision==null?undefined:stmt('SELECT id FROM edition WHERE revision=?').get(revision)?.id;
 const active=()=>stmt('SELECT revision FROM active JOIN edition ON active.edition=edition.id').get()?.revision;
 function transaction(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const value=fn();db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}
 }
 function read(revision,path){
  const row=stmt('SELECT sha,size,packed,body FROM member JOIN block ON block.id=member.block WHERE edition=? AND path=?').get(lookup(revision),path);
  check(row,'missing block '+path);
  const bytes=row.packed?gunzipSync(row.body,{maxOutputLength:row.size}):Buffer.from(row.body);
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
  if(!['arc','owner','vertex','run','render'].includes(kind))return;
  const rows=JSON.parse(kind==='render'?gunzipSync(bytes):bytes);
  if(kind==='render'&&(!Array.isArray(rows)||!rows.find(Boolean)?.box))return;
  let slot=0;
  for(const row of rows){
   if(kind==='vertex')stmt('INSERT INTO vertex VALUES (?,?,?,?)').run(id,slot,...row);
   if(kind==='run'){
    stmt('INSERT INTO run VALUES(?,?,?)').run(id,slot,JSON.stringify(row));
    for(const v of new Set(row))stmt("INSERT INTO dependency VALUES(?,'vertex',?,?)").run(id,v,slot);
   }
   if(kind==='arc'){
    const [n,l,r,refs]=row;
    register('edge',n);
    if(l)register('face',l);
    if(r)register('face',r);
    stmt('INSERT INTO edge VALUES(?,?,?,?,?)').run(id,n,l,r,JSON.stringify(refs));
    for(const run of new Set(refs.map(Math.abs)))stmt("INSERT INTO dependency VALUES(?,'run',?,?)").run(id,run,n);
   }
   if(kind==='owner'){
    const [face,first,last,owners]=row;
    register('face',face);
    stmt('INSERT INTO ownership VALUES(?,?,?,?,?)').run(id,face,first,last,JSON.stringify(owners));
   }
   if(kind==='render'&&row){
    for(const v of [row,...row.variants]){
     const [w,s,e,n]=v.box;
     const key=stmt('INSERT INTO bounds(block,number,first,last) VALUES(?,?,?,?)').run(id,row.id,v===row?'':v.from,v===row?'':v.to).lastInsertRowid;
     stmt('INSERT INTO extent VALUES(?,?,?,?,?)').run(key,w,e,s,n);
    }
   }
   slot++;
  }
 }
 function verify(revision,entries){
  const ed=lookup(revision);
  check(ed,'unknown edition');
  const members=stmt('SELECT path FROM member WHERE edition=?').all(ed);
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
   const block=stmt('SELECT block FROM member WHERE edition=? AND path=?').get(ed,path).block;
   const raw=JSON.parse(bytes);
   sizes[kind]+=raw.length;
   if(kind==='vertex'){
    const result=stmt('SELECT x,y FROM vertex WHERE block=? ORDER BY slot').all(block);
    check(raw.length===result.length&&raw.every(([x,y],i)=>x===result[i].x&&y===result[i].y),'vertex mismatch');
   }else if(kind==='run'){
    const runs=stmt('SELECT vertices FROM run WHERE block=? ORDER BY slot').all(block);
    check(raw.length===runs.length,'run count');
    for(const [i,row]of raw.entries()){
     check(row.length>=2&&runs[i].vertices===JSON.stringify(row),'run mismatch');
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
 function published(revision,expected){
  return transaction(()=>{
   const ed=lookup(revision);
   check(ed,'unverified publication');
   if(active()!==revision){
    check(active()===expected,'stale publication');
    stmt('INSERT OR REPLACE INTO active VALUES(1,?)').run(ed);
   }
   stmt("INSERT OR IGNORE INTO publication VALUES(?,CURRENT_TIMESTAMP)").run(ed);
  });
 }
 function reserve(counts,request){
  check(typeof request==='string'&&request.length>0&&request.length<=256,'missing allocation request');
  const kinds=['face','edge'];
  for(const k of kinds)check(Number.isSafeInteger(counts[k]?.count)&&counts[k].count>0&&Number.isSafeInteger(counts[k].min)&&counts[k].min>0,'invalid range');
  for(let attempt=0;attempt<8;attempt++){
   const floor={};
   const done=transaction(()=>{
    const hit=stmt('SELECT body FROM allocation WHERE request=?').get(request);
    if(hit){
     const prior=JSON.parse(hit.body);
     check(kinds.every(k=>prior[k].count===counts[k].count),'changed allocation request');
     return prior;
    }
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
 // A catalog-only publication can point at the same complete world. Readers
 // must not install a duplicate edition under another editor's writer lock.
 function matchingRevision(entries){
  const key=root+'manifest.json',manifest=entries[key];
  if(!manifest)return;
  const match=stmt('SELECT m.edition,e.revision FROM member m JOIN block b ON b.id=m.block JOIN edition e ON e.id=m.edition WHERE m.path=? AND b.sha=? LIMIT 1').get(key,manifest.sha256);
  if(!match)return;
  const rows=stmt('SELECT m.path,b.sha,b.size FROM member m JOIN block b ON b.id=m.block WHERE m.edition=?').all(match.edition);
  if(rows.length===Object.keys(entries).length&&rows.every(({path,sha,size})=>entries[path]?.sha256===sha&&entries[path].bytes===size))
   return match.revision;
 }
 function missing(entries){
  const absent=new Map();
  for(const [path,s]of Object.entries(entries))if(path.startsWith(root)&&
    !stmt('SELECT 1 FROM member m JOIN block b ON b.id=m.block WHERE m.path=? AND b.sha=? LIMIT 1').get(path,s.sha256))absent.set(path,s);
  return absent;
 }
 // Compare logical rows across page boundaries. Moving a row to a different
 // compressed page or renumbering vertex slots does not change its version.
 function differences(previous,changed){
  const rows=[new Map(),new Map()];
  const before=new Map(stmt('SELECT path,block FROM member WHERE edition=?').all(lookup(previous)??-1).map(r=>[r.path,r.block]));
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
   const row=changed.get(path);
   if(before.has(path)&&before.get(path)===row?.id)continue;
   if(before.has(path))collect(rows[0],path,read(previous,path));
   if(row){
    const origin=row.id&&stmt('SELECT e.revision FROM member m JOIN edition e ON e.id=m.edition WHERE m.block=? LIMIT 1').get(row.id);
    collect(rows[1],path,row.bytes??read(origin.revision,path));
   }
  }
  const touched=[];
  for(const key of new Set([...rows[0].keys(),...rows[1].keys()])){
   if(rows[0].get(key)?.sort().join('\n')===rows[1].get(key)?.sort().join('\n'))continue;
   const [kind,n]=key.split(':');touched.push([kind,Number(n)]);
  }
  return touched;
 }
 function install(revision,entries,get,{expected=active(),activate=false,links=[]}={}){
  const source=Object.entries(entries).filter(([path])=>path.startsWith(root));
  check(source.length&&entries[root+'manifest.json'],'missing manifest');
  const changed=new Map();
  for(const [path,s]of source){
   const prior=stmt('SELECT b.id,b.sha FROM member m JOIN block b ON b.id=m.block WHERE m.path=? AND b.sha=? ORDER BY m.edition DESC LIMIT 1').get(path,s.sha256);
   if(prior?.sha===s.sha256){changed.set(path,{id:prior.id});continue;}
   const bytes=get(path);
   check(bytes&&digest(bytes)===s.sha256,'input mismatch '+path);
   const packed=!path.endsWith('.gz');
   changed.set(path,{bytes,packed,body:packed?gzipSync(bytes,{level:1}):bytes});
  }
  const body=changed.get(root+'manifest.json');
  const manifest=body.bytes?JSON.parse(body.bytes):null;
  if(manifest)for(const s of Object.values(manifest.chunks).flat())
   check(entries[root+s.file]?.sha256===s.sha256,'unbound '+s.file);
  else{
   const reference=stmt('SELECT edition FROM member WHERE block=? LIMIT 1').get(body.id).edition;
   const known=stmt('SELECT path,block FROM member WHERE edition=?').all(reference);
   check(known.length===source.length&&known.every(({path,block})=>changed.get(path)?.id===block),'altered members for unchanged manifest');
  }
  const history=(manifest??JSON.parse(read(stmt('SELECT e.revision FROM member m JOIN edition e ON m.edition=e.id WHERE block=? LIMIT 1').get(body.id).revision,root+'manifest.json'))).history;
  const delta=history?.format==='territory-delta-v1';
  const parent=delta?history.base:expected;
  if(delta){
   check(lookup(parent)&&digest(read(parent,root+'manifest.json'))===history.previous,'missing or mismatched parent');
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
  const changes=lookup(revision)?[]:differences(parent,changed);
  return transaction(()=>{
   if(activate)check(expected===active(),'stale head');
   let ed=lookup(revision);
   if(!ed){
    ed=stmt('INSERT INTO edition(revision) VALUES(?)').run(revision).lastInsertRowid;
    if(anchor)stmt('INSERT OR IGNORE INTO edition_parent VALUES(?,?)').run(lookup(parent),anchor);
    if(parent)stmt('INSERT INTO edition_parent VALUES(?,?)').run(ed,lookup(parent));
    if(delta)for(const {stamp,operationId=stamp} of history.edits){
     check(typeof operationId==='string'&&operationId.length>0,'invalid operation identity');
     check(!stmt(`WITH RECURSIVE chain(id) AS (SELECT ? UNION ALL SELECT parent FROM edition_parent JOIN chain ON edition=id)
      SELECT 1 FROM territory_operation JOIN chain ON edition=id WHERE operation=? LIMIT 1`).get(lookup(parent),operationId),'repeated operation');
     stmt('INSERT INTO territory_operation VALUES(?,?)').run(ed,operationId);
    }
    for(const [path,row] of changed){
     let block=row.id;
     if(!block){
      block=stmt('INSERT INTO block(sha,size,packed,body) VALUES(?,?,?,?)').run(entries[path].sha256,row.bytes.length,Number(row.packed),row.body).lastInsertRowid;
      index(block,path,row.bytes);
     }
     stmt('INSERT INTO member VALUES(?,?,?)').run(ed,path,block);
    }
    for(const [kind,n]of Object.entries(manifest?.history?.numbers??{})){
     check(['face','edge'].includes(kind)&&Number.isSafeInteger(n)&&n>0,'invalid issued numbers');
     stmt('INSERT INTO counter VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET n=max(n,excluded.n)').run(kind,n);
    }
    for(const [i,edit]of (manifest?.history?.edits??[]).entries())appendChange(db,ed,i,JSON.stringify(edit));
    for(const {kind,parent,child,day}of [...links,...(manifest?.history?.lineage??manifest?.history?.edits?.flatMap(e=>e.lineage??[])??[])])stmt('INSERT OR IGNORE INTO lineage VALUES(?,?,?,?)').run(register(kind,parent),register(kind,child),ed,day);
   }
   if(changes.length){
    const touch=stmt(`WITH RECURSIVE chain(id) AS (SELECT ? UNION ALL SELECT parent FROM edition_parent JOIN chain ON edition=id)
     INSERT INTO version(object,edition,sequence) SELECT id,?,COALESCE((SELECT MAX(sequence)+1 FROM version JOIN chain ON edition=chain.id WHERE object=o.id),1) FROM object o WHERE kind=? AND number=?`);
    for(const [kind,n]of changes)touch.run(lookup(parent)??null,ed,kind,n);
   }
   if(activate)stmt('INSERT OR REPLACE INTO active VALUES(1,?)').run(ed);
   return ed;
  });
 }
 return {db,catalog,missing,matchingRevision,reserve,published,lookup,active,install,verify,read,transaction,close:()=>db.close()};
}

export function restoreTerritory(store,revision,resolve,{activate=false,verify=false}={}){
 const expected=store.active(),seen=new Set(),stack=[],manifestPath=root+'manifest.json';
 let cursor=revision;
 while(!store.lookup(cursor)){
  check(!seen.has(cursor),'edition cycle');seen.add(cursor);
  const view=resolve(cursor),entries=view.index.files;
  check(view.revision===cursor&&entries[manifestPath],'unexpected world edition');
  const bytes=view.decode(entries[manifestPath]);
  check(digest(bytes)===entries[manifestPath].sha256,'incorrect manifest');
  const {history}=JSON.parse(bytes);
  stack.push({view,bytes});
  if(history?.format!=='territory-delta-v1')break;
  check(/^[a-f0-9]{40}$/.test(history.base)&&history.base!==cursor,'invalid territory parent');
  cursor=history.base;
 }
 for(const {view,bytes} of stack.reverse()){
  const entries=view.index.files,pending=store.missing(entries);
  pending.delete(manifestPath);
  if(pending.size>=16)view.prefetch?.([...pending.values()].map(e=>e.stored));
  store.install(view.revision,entries,p=>p===manifestPath?bytes:view.decode(entries[p]),{expected:null});
 }
 const result=verify?store.verify(revision,resolve(revision).index.files):undefined;
 if(activate)store.published(revision,expected);
 return result;
}
