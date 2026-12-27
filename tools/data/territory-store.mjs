import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {join} from 'node:path';
import {mkdirSync} from 'node:fs';
import {analyticWorldRoot as root} from '../../scripts/lib/globe-analytic-source.mjs';

const digest=b=>createHash('sha256').update(b).digest('hex');
const check=(ok,message)=>{if(!ok)throw Error('Territory store: '+message);};
export function territoryPath(checkout){return join(checkout,'.pando-store','world-face-edits.sqlite');}
export function territoryStore(checkout){
 mkdirSync(join(checkout,'.pando-store'),{recursive:true});
 const db=new DatabaseSync(territoryPath(checkout));
 db.exec(`PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS edition(id INTEGER PRIMARY KEY, revision TEXT UNIQUE NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE IF NOT EXISTS block(id INTEGER PRIMARY KEY, sha TEXT NOT NULL, size INTEGER NOT NULL, packed INTEGER NOT NULL, body BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS member(edition INTEGER REFERENCES edition, path TEXT, block INTEGER REFERENCES block, PRIMARY KEY(edition,path)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS by_path ON member(path,edition DESC);
 CREATE TABLE IF NOT EXISTS active(singleton INTEGER PRIMARY KEY CHECK(singleton=1),edition INTEGER REFERENCES edition);
 CREATE TABLE IF NOT EXISTS object(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT CHECK(kind IN ('face','edge')),number INTEGER NOT NULL CHECK(number>0), UNIQUE(kind,number));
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
 CREATE TABLE IF NOT EXISTS change_log(edition INTEGER REFERENCES edition,ordinal INTEGER,body TEXT NOT NULL,PRIMARY KEY(edition,ordinal)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS counter(kind TEXT PRIMARY KEY,n INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS publication(edition INTEGER PRIMARY KEY REFERENCES edition, published TEXT NOT NULL);
 `);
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
 function reserve(counts){
  return transaction(()=>{
   const ranges={};
   for(const kind of ['face','edge']){
    const {count,min}=counts[kind];
    check(Number.isSafeInteger(count)&&count>0&&Number.isSafeInteger(min)&&min>0,'invalid range');
    const start=Math.max(min,1+(stmt('SELECT max(number) n FROM object WHERE kind=?').get(kind).n??0),
     1+(stmt('SELECT n FROM counter WHERE kind=?').get(kind)?.n??0));
    check(Number.isSafeInteger(start+count),'number exhaustion');
    stmt('INSERT OR REPLACE INTO counter VALUES(?,?)').run(kind,start+count-1);
    ranges[kind]={start,count};
   }
   return ranges;
  });
 }
 function missing(entries){
  const absent=new Map();
  for(const [path,s]of Object.entries(entries))if(path.startsWith(root)&&
    !stmt('SELECT 1 FROM member m JOIN block b ON b.id=m.block WHERE m.path=? AND b.sha=? LIMIT 1').get(path,s.sha256))absent.set(path,s);
  return absent;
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
  return transaction(()=>{
   if(activate)check(expected===active(),'stale head');
   let ed=lookup(revision);
   if(!ed){
    ed=stmt('INSERT INTO edition(revision) VALUES(?)').run(revision).lastInsertRowid;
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
    for(const [i,edit]of (manifest?.history?.edits??[]).entries())stmt('INSERT INTO change_log VALUES(?,?,?)').run(ed,i,JSON.stringify(edit));
    for(const {kind,parent,child,day}of [...links,...(manifest?.history?.lineage??manifest?.history?.edits?.flatMap(e=>e.lineage??[])??[])])stmt('INSERT OR IGNORE INTO lineage VALUES(?,?,?,?)').run(register(kind,parent),register(kind,child),ed,day);
   }
   if(!stmt('SELECT 1 FROM version WHERE edition=? LIMIT 1').get(ed)){
    const prev=lookup(expected);
    // Dated sides change with ownership. Geometry changes are tracked
    // through the affected signed edge pages, not the enclosing file name.
    const changed=stmt('SELECT block FROM member WHERE edition=? EXCEPT SELECT block FROM member WHERE edition=?').all(ed,prev??-1);
    const touch=stmt('INSERT OR IGNORE INTO version(object,edition,sequence) SELECT id,?,COALESCE((SELECT MAX(sequence)+1 FROM version WHERE object=o.id),1) FROM object o WHERE kind=? AND number=?');
    for(const {block}of changed){
     for(const {face}of stmt('SELECT DISTINCT face FROM ownership WHERE block=?').all(block))touch.run(ed,'face',face);
     for(const {number}of stmt('SELECT DISTINCT number FROM bounds WHERE block=?').all(block))touch.run(ed,'edge',number);
    }
   }
   if(activate)stmt('INSERT OR REPLACE INTO active VALUES(1,?)').run(ed);
   return ed;
  });
 }
 return {db,missing,reserve,published,lookup,active,install,verify,read,transaction,close:()=>db.close()};
}
