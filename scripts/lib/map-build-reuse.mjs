import { randomUUID, createHash } from 'node:crypto';
import {cacheBytes} from './local-cache-budget.mjs';
import { closeSync, existsSync, renameSync, unlinkSync, mkdirSync, openSync, readFileSync, readSync, statSync, statfsSync, writeFileSync, writeSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const schema = 'pando-map-build-reuse-v1';
const hash = /^[0-9a-f]{64}$/;
const maxRecordBytes = 2_000_000_000;
const localLimits = { bytes: cacheBytes.records, files: 8192, physical:true };

// The interactive editor and local Viewer share the same immutable records.
// Open lazily so an ordinary lookup never scans or trims a writer's cache.
export function developmentMapRecords(root,log) {
  const output=resolve(root,'.library-data/development-map/analytic-records');
  // Isolate the input/index budget from eviction by large raster or GPU builds.
  const directory=join(output,'source');
  // SQLite releases a writer claim on process exit, including abnormal
  // termination. Readers never wait for computation when their root exists.
  let claims;
  function registry(){
    if(!claims){
      const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
      claims=new DatabaseSync(join(directory,'readers.sqlite'));
      claims.exec('PRAGMA busy_timeout=150000; CREATE TABLE IF NOT EXISTS readers(pid INTEGER, root TEXT, keys TEXT, PRIMARY KEY(pid,root))');
    }
    return claims;
  }
  function exclusive(build){
    // Keep publication serialization separate from the reader registry:
    // an editor opening A can pin its pages while B is still being built.
    const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
    const db=new DatabaseSync(join(directory,'writer.sqlite'));
    try{
      db.exec('PRAGMA busy_timeout=150000; BEGIN IMMEDIATE');
      const result=build();
      db.exec('COMMIT');
      return result;
    }finally{db.close();}
  }
  function protectedKeys(){
    const alive=new Set();
    for(const row of registry().prepare('SELECT * FROM readers').all()){
      try{process.kill(row.pid,0);}
      catch(error){
        if(error.code==='ESRCH'){
          registry().prepare('DELETE FROM readers WHERE pid=?').run(row.pid);
          continue;
        }
      }
      for(const key of JSON.parse(row.keys))alive.add(key);
    }
    return alive;
  }
  function closeReaders(){
    if(!claims)return;
    claims.prepare('DELETE FROM readers WHERE pid=?').run(process.pid);
    claims.close();claims=null;
  }
  const source=createMapBuildReuse({local:true,lazyLocal:true,log,output:directory,protectedKeys,
    localBudget:{bytes:cacheBytes.source,files:8192,physical:true}});
  const other=createMapBuildReuse({local:true,lazyLocal:true,log,output,
    // 4 roles x 4050 roots already require 16200 receipts for one date.
    // Retain their payloads and temporal variants under the same byte cap.
    localBudget:{bytes:cacheBytes.analytic,files:65536,physical:true}});
  return {
    scope(recipe){
      const a=source.scope(recipe),b=other.scope(recipe);
      const shared=new Set(['analytic-input','analytic-source-index','analytic-topology-page','analytic-inspection-part']);
      const pins=new Map();
      const api={local:true,exclusive,
        pin(root,keys){
          pins.set(root,(pins.get(root)??0)+1);
          registry().prepare('INSERT OR REPLACE INTO readers VALUES(?,?,?)').run(process.pid,root,JSON.stringify(keys));
        },
        release(root){
          if(pins.get(root)>1){pins.set(root,pins.get(root)-1);return;}
          pins.delete(root);
          claims?.prepare('DELETE FROM readers WHERE pid=? AND root=?').run(process.pid,root);
        }
      };
      for(const method of ['get','put','has','keyFor','retain','checkpoint'])
        api[method]=(kind,...args)=>(shared.has(kind)?a:b)[method](kind,...args);
      return api;
    },
    stats(){
      const a=source.stats(),b=other.stats();
      return {...b,readBytes:a.readBytes+b.readBytes,outputBytes:a.outputBytes+b.outputBytes,
        operations:{...a.operations,...b.operations}};
    },
    close(){try{source.close();other.close();}finally{closeReaders();}}
  };
}

// Local records are reproducible. Bound the cache across revisions and worker
// restarts. Evict unreferenced revisions first, then the oldest active
// records if even the current dependency set exceeds the budget.
export function trimDevelopmentMapRecords(output, {bytes = localLimits.bytes, files = localLimits.files,physical=false} = {}, used = new Set(), protectedKeys = new Set()) {
  const root = resolve(output);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(files) || files < 0)
    throw Error('Invalid local map cache budget');
  if (!existsSync(root)) return {removedBytes: 0, removedFiles: 0};
  for (let path = root;; path = dirname(path)) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Linked map cache directory');
    if (path === dirname(path)) break;
  }
  const records = [];
  for (const bucket of readdirSync(root,{withFileTypes:true})) {
    if (!/^[a-f0-9]{2}$/.test(bucket.name) || !bucket.isDirectory() || bucket.isSymbolicLink()) continue;
    const directory = join(root,bucket.name);
    for (const entry of readdirSync(directory,{withFileTypes:true})) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/^[a-f0-9]{64}\.bin$/.test(entry.name) ||
          !entry.name.startsWith(bucket.name)) continue;
      const path = join(directory,entry.name), info = lstatSync(path,{bigint:true,throwIfNoEntry:false});
      if (info?.isFile() && !info.isSymbolicLink() && info.nlink === 1n) records.push({path,info,active:used.has(entry.name.slice(0,-4))});
    }
  }
  records.sort((a,b)=>a.active!==b.active?Number(a.active)-Number(b.active):a.info.mtimeNs<b.info.mtimeNs?-1:a.info.mtimeNs>b.info.mtimeNs?1:a.path.localeCompare(b.path));
  const cost=info=>physical?Math.ceil(Number(info.size)/4096)*4096:Number(info.size);
  let total = records.reduce((sum,record)=>sum+cost(record.info),0), count = records.length;
  let removedBytes = 0, removedFiles = 0;
  for (const record of records) {
    if (total <= bytes && count <= files) break;
    if(protectedKeys.has(record.path.slice(-68,-4)))continue;
    const current = lstatSync(record.path,{bigint:true,throwIfNoEntry:false});
    if (!current) { total-=cost(record.info); count--; continue; }
    const bucket = lstatSync(dirname(record.path),{throwIfNoEntry:false});
    if (!bucket?.isDirectory() || bucket.isSymbolicLink() || !current.isFile() || current.isSymbolicLink() ||
        current.nlink !== 1n || current.dev !== record.info.dev || current.ino !== record.info.ino ||
        current.size !== record.info.size || current.mtimeNs !== record.info.mtimeNs ||
        current.ctimeNs !== record.info.ctimeNs) continue;
    try { unlinkSync(record.path); }
    catch(error) { if (['ENOENT','EBUSY','EPERM','EACCES'].includes(error.code)) continue; throw error; }
    const size = Number(current.size);
    total -= cost(current); count--; removedBytes += size; removedFiles++;
  }
  return {removedBytes,removedFiles,bytes:total,files:count};
}

// This private transport is independent of the Viewer and its public packet
// format. A packed index avoids creating a file for each small mesh or contact.
export function createMapBuildReuse({ lazyLocal = false, protectedKeys, previous, output, local = false, retainBase = !local, log = console.log, localBudget = localLimits, localCompressionLevel = 1 }) {
  if (previous && resolve(previous) === resolve(output)) throw Error('Map build cache output must be separate from its input');
  mkdirSync(output, { recursive: true });
  const localUsed=new Set();
  let localSinceTrim=0, localWrites=0, localBytes=0, localCount=0;
  function trimLocal(reserveBytes=0,reserveFiles=0) {
    if (!local) return;
    const result=trimDevelopmentMapRecords(output,{
      bytes:Math.max(0,localBudget.bytes-reserveBytes),
      files:Math.max(0,localBudget.files-reserveFiles),physical:localBudget.physical
    },localUsed,protectedKeys?.());
    localBytes=result.bytes??0;localCount=result.files??0;
    localSinceTrim = 0; localWrites = 0;
  }
  let initialized = !lazyLocal;
  if (local && initialized) trimLocal();
  const records = new Map(), written = new Map(), usedPrevious = new Set(), counts = new Map();
  // Diagnostics never participate in admission. Only the authenticated
  // record and the current producer's inputs can supply a cache hit.
  const recipes=new Map(),inputs=new Map();
  let priorRecipes=new Map(),priorInputs=new Map(),indexRejected=false;
  let previousFd, previousBytes = 0, outputFd, outputBytes = 0, carryForwardMs = 0, closed = false;
  if (previous) {
    try {
      const index = JSON.parse(readFileSync(join(previous, 'index.json'), 'utf8'));
      const file = join(previous, 'records.bin');
      const size = statSync(file).size;
      if (index.schema !== schema || index.bytes !== size || !Array.isArray(index.records))
        throw Error('Invalid map build cache index');
      for (const [key, entry] of index.records) {
        if (!hash.test(key) || records.has(key) || !hash.test(entry.sha256)
            || !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.bytes)
            || entry.offset < 0 || entry.bytes <= 0 || entry.bytes > maxRecordBytes
            || entry.offset + entry.bytes > size || !Number.isSafeInteger(entry.decodedBytes)
            || entry.decodedBytes <= 0 || entry.decodedBytes > maxRecordBytes
            || !Array.isArray(entry.children) || entry.children.some(child => !hash.test(child)))
          throw Error('Invalid map build cache record');
        records.set(key, entry);
      }
      priorRecipes=new Map(index.recipes);
      priorInputs=new Map(index.inputs);
      previousFd = openSync(file, 'r');
      previousBytes = size;
    } catch (error) {
      records.clear();indexRejected=true;
      log('Map build reuse unavailable: ' + error.message);
    }
  }
  try {
    if (!local) outputFd = openSync(join(output, 'records.bin'), 'wx+');
  } catch (error) {
    if (previousFd !== undefined) closeSync(previousFd);
    throw error;
  }

  function count(kind, lane, elapsed) {
    if (!counts.has(kind)) counts.set(kind, { generated: 0, reused: 0, rejected: 0, durationMs: 0 });
    const row = counts.get(kind);
    row[lane]=(row[lane]??0)+1;
    row.durationMs += elapsed;
  }

  // Development uses atomic, independently replaceable records across restarts.
  // Pages keeps the packed transport and its bounded carry-forward policy.
  const fileFor = key => join(output, key.slice(0,2), key+'.bin');
  let readBytes=0;
  function read(key) {
    if (local) {
      try {
        const data = readFileSync(fileFor(key)), bytes = data.subarray(32);
        readBytes+=data.length;
        if (!bytes.length || digest(bytes) !== data.toString('hex',0,32)) throw Error('Local record digest mismatch');
        return {bytes,entry:{decodedBytes:maxRecordBytes}};
      } catch(error) {if(error.code==='ENOENT')return null;throw error;}
    }
    const fresh = written.get(key), entry = fresh ?? records.get(key);
    if (!entry) return null;
    const bytes = readRange(fresh ? outputFd : previousFd, entry.offset, entry.bytes);
    if (!bytes || digest(bytes) !== entry.sha256) throw Error('Packed record digest mismatch');
    readBytes+=bytes.length;
    return { bytes, entry };
  }

  function readRange(fd, offset, length) {
    const bytes = Buffer.allocUnsafe(length);
    let at = 0;
    while (at < length) {
      const n = readSync(fd, bytes, at, length - at, offset + at);
      if (!n) return null;
      at += n;
    }
    return bytes;
  }

  function checkSpace(bytes) {
    const offset = outputBytes;
    const checkInterval = 256 * 1024 ** 2;
    if ((local && !offset) || Math.floor((offset + bytes.length) / checkInterval) !== Math.floor(offset / checkInterval)) {
      const disk = statfsSync(output);
      if (disk.bavail * disk.bsize < bytes.length + 5 * 1024 ** 3) {
        if(local)return false;
        throw Error('Map build cache needs its next record and 5 GiB of free space');
      }
    }
    return true;
  }

  function writeRange(bytes) {
    checkSpace(bytes);
    const offset = outputBytes;
    let at = 0;
    while (at < bytes.length) {
      const n = writeSync(outputFd, bytes, at, bytes.length - at, offset + at);
      if (!n) throw Error('Map build cache write made no progress');
      at += n;
    }
    outputBytes += bytes.length;
    return offset;
  }

  function append(key, bytes, entry) {
    if(local){
      if(!initialized){trimLocal();initialized=true;}
      const size=localBudget.physical?Math.ceil((bytes.length+32)/4096)*4096:bytes.length+32;
      if (size > localBudget.bytes || !localBudget.files) return;
      if (localBytes+size>localBudget.bytes||localCount+1>localBudget.files)
        trimLocal(Math.max(size,Math.min(64*1024**2,Math.floor(localBudget.bytes/8))),
          Math.max(1,Math.min(512,Math.floor(localBudget.files/8))));
      else if(localSinceTrim+size>=Math.max(64*1024**2,localBudget.bytes/8)||localWrites>=Math.max(512,localBudget.files/16))trimLocal(size,1);
      if(localBytes+size>localBudget.bytes||localCount+1>localBudget.files)return;
      if(!checkSpace(bytes))return;
      const file=fileFor(key), temp=file+'.'+randomUUID()+'.tmp';
      mkdirSync(join(output,key.slice(0,2)),{recursive:true});
      try {
        writeFileSync(temp,Buffer.concat([Buffer.from(entry.sha256,'hex'),bytes]),{flag:'wx'});
        try{renameSync(temp,file);}
        catch(error){
          // Windows may deny replacement while a peer reads its completed entry.
          if(!['EPERM','EACCES','EEXIST','EBUSY'].includes(error.code))throw error;
          if(!existsSync(file)||!readFileSync(file).equals(readFileSync(temp)))throw error;
          localUsed.add(key);
          return;
        }
      } finally {if(existsSync(temp))unlinkSync(temp);}
      localUsed.add(key);
      outputBytes+=bytes.length;
      localSinceTrim+=size; localBytes+=size; localWrites++; localCount++;
      return;
    }
    written.set(key, { ...entry, offset: writeRange(bytes) });
  }

  function carryForward() {
    const retained = new Map(), pending = [...usedPrevious];
    while (pending.length) {
      const key = pending.pop();
      if (written.has(key) || retained.has(key)) continue;
      const entry = records.get(key);
      if (!entry) continue;
      retained.set(key, entry);
      for (const child of entry.children) pending.push(child);
    }
    const ordered = [...retained].sort(([, a], [, b]) => a.offset - b.offset);
    const batchBytes = 64 * 1024 ** 2;
    for (let first = 0; first < ordered.length;) {
      let next = first + 1;
      const { offset, bytes: length } = ordered[first][1];
      let end = offset + length;
      while (next < ordered.length) {
        const entry = ordered[next][1];
        if (entry.offset !== end || end + entry.bytes - offset > batchBytes) break;
        end += entry.bytes;
        next++;
      }
      const block = readRange(previousFd, offset, end - offset);
      if (block) {
        const verified = ordered.slice(first, next).filter(([, entry]) =>
          digest(block.subarray(entry.offset - offset, entry.offset - offset + entry.bytes)) === entry.sha256);
        if (verified.length === next - first) {
          const start = writeRange(block);
          for (const [key, entry] of verified) written.set(key, { ...entry, offset: start + entry.offset - offset });
        } else {
          for (const [key, entry] of verified) {
            append(key, block.subarray(entry.offset - offset, entry.offset - offset + entry.bytes), entry);
          }
        }
      }
      first = next;
    }
  }

  // Each scoped owner declares its inputs. Checkpoints also retain the
  // smaller records used to build them for the next partial rebuild.
  function scope(recipe) {
    const frames = [];
    const keyFor = (kind, inputs) => {
      const identity=typeof recipe==='function'?recipe(kind):recipe;
      if(typeof identity!=='string'||!identity)throw Error('Missing map build recipe: '+kind);
      if(!local)recipes.set(kind,identity);
      return digest(JSON.stringify([identity,kind,inputs]));
    };
    function lookup(key, kind, accept) {
      try {
        const cached=read(key);
        if (!cached){
          const reason=priorRecipes.has(kind)&&priorRecipes.get(kind)!==recipes.get(kind)?'recipeChanged':
            !local&&previousFd===undefined?'noArchive':'recordMissing';
          count(kind,reason,0);
          return null;
        }
        const { bytes, entry } = cached;
        const value = deserialize(inflateRawSync(bytes, { maxOutputLength: entry.decodedBytes }));
        if (accept && !accept(value))throw Error('Record content validation failed');
        if (local)localUsed.add(key);
        else if (!written.has(key))usedPrevious.add(key);
        return { value };
      } catch (error) {
        count(kind, 'rejected', 0);
        log('Map build record rejected (' + kind + '): ' + error.message);
        return null;
      }
    }
    function store(key, value, children) {
      const payload = serialize(value);
      if (payload.length > maxRecordBytes) throw Error('Map build cache record exceeds its size limit');
      const bytes = deflateRawSync(payload, { level: local ? localCompressionLevel : 1 });
      append(key, bytes, { bytes: bytes.length, decodedBytes: payload.length, sha256: digest(bytes), children });
    }
    function get(kind, inputs, accept) {
      const key = keyFor(kind, inputs), start = performance.now();
      const hit = lookup(key,kind,accept);
      if (hit) {
        frames.at(-1)?.add(key);
        count(kind, 'reused', performance.now() - start);
        return hit.value;
      }
    }
    function put(kind, inputs, value, durationMs = 0) {
      const key = keyFor(kind, inputs);
      store(key, value, []);
      frames.at(-1)?.add(key);
      count(kind, 'generated', durationMs);
      return value;
    }
    async function checkpoint(kind, inputs, build, accept) {
      // The assembled snapshot already owns these bytes on development hosts.
      if(!retainBase && kind==='globe-base')return build();
      const hit = get(kind, inputs, accept);
      if (hit !== undefined) return hit;
      const start = performance.now(), key = keyFor(kind, inputs), children = new Set();
      frames.push(children);
      let value;
      try {
        value = await build();
      } finally {
        frames.pop();
      }
      store(key, value, [...children]);
      frames.at(-1)?.add(key);
      count(kind, 'generated', performance.now() - start);
      return value;
    }
    // A prepared packet already has its final bytes, but its reusable mesh
    // records remain dependencies of the surrounding snapshot.
    function retain(kind,inputs) {
      const key=keyFor(kind,inputs);
      if(local){localUsed.add(key);return;}
      if(!written.has(key)){
        if(!records.has(key))return;
        usedPrevious.add(key);
      }
      frames.at(-1)?.add(key);
      count(kind,'retained',0);
    }
    function has(kind, inputs) {
      const key = keyFor(kind, inputs);
      return local ? existsSync(fileFor(key)) : written.has(key) || records.has(key);
    }
    function observe(kind,name,sha256){
      if(local)return;
      const key=kind+'/'+name;
      if(inputs.has(key))return;
      inputs.set(key,sha256);
      if(!priorInputs.has(key))count(kind,'newInput',0);
      else if(priorInputs.get(key)!==sha256)
        count(kind,kind==='inspection-transfer'?'vertexReferencesChanged':'inputChanged',0);
      else count(kind,'unchangedInput',0);
    }
    return { get, put, checkpoint, keyFor, has, retain, local, observe };
  }

  return {
    scope,
    stats: () => ({ readBytes, previousBytes, outputBytes, carryForwardMs, indexRejected, records: written.size, operations: Object.fromEntries(counts) }),
    finish() {
      if(local){trimLocal();return;}
      if (closed) throw Error('Map build cache is closed');
      // A pure cache hit keeps the previous artifact. Copy the records needed
      // by the next build only if this build has new results to publish.
      if (written.size) {
        const started = performance.now();
        carryForward();
        carryForwardMs = performance.now() - started;
      }
      writeFileSync(join(output, 'index.json'), JSON.stringify({ schema, bytes: outputBytes, recipes:[...recipes], inputs:[...inputs], records: [...written] }), { flag: 'wx' });
    },
    close() {
      if (closed) return;
      closed = true;
      if(local){if(initialized)trimLocal();}
      else closeSync(outputFd);
      if (previousFd !== undefined) closeSync(previousFd);
    },
  };
}
