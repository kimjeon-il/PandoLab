import { randomUUID, createHash } from 'node:crypto';
import { closeSync, existsSync, renameSync, unlinkSync, mkdirSync, openSync, readFileSync, readSync, statSync, statfsSync, writeFileSync, writeSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const schema = 'pando-map-build-reuse-v1';
const hash = /^[0-9a-f]{64}$/;
const maxRecordBytes = 2_000_000_000;
const localLimits = { bytes: 512 * 1024 ** 2, files: 8192 };

// Local records are reproducible. Bound the cache across revisions and worker
// restarts, retaining the most recently generated records.
export function trimDevelopmentMapRecords(output, {bytes = localLimits.bytes, files = localLimits.files} = {}) {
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
      if (info?.isFile() && !info.isSymbolicLink() && info.nlink === 1n) records.push({path,info});
    }
  }
  records.sort((a,b)=>a.info.mtimeNs<b.info.mtimeNs?-1:a.info.mtimeNs>b.info.mtimeNs?1:a.path.localeCompare(b.path));
  let total = records.reduce((sum,record)=>sum+Number(record.info.size),0), count = records.length;
  let removedBytes = 0, removedFiles = 0;
  for (const record of records) {
    if (total <= bytes && count <= files) break;
    const current = lstatSync(record.path,{bigint:true,throwIfNoEntry:false});
    if (!current) { total-=Number(record.info.size); count--; continue; }
    const bucket = lstatSync(dirname(record.path),{throwIfNoEntry:false});
    if (!bucket?.isDirectory() || bucket.isSymbolicLink() || !current.isFile() || current.isSymbolicLink() ||
        current.nlink !== 1n || current.dev !== record.info.dev || current.ino !== record.info.ino ||
        current.size !== record.info.size || current.mtimeNs !== record.info.mtimeNs ||
        current.ctimeNs !== record.info.ctimeNs) continue;
    try { unlinkSync(record.path); }
    catch(error) { if (['ENOENT','EBUSY','EPERM','EACCES'].includes(error.code)) continue; throw error; }
    const size = Number(current.size);
    total -= size; count--; removedBytes += size; removedFiles++;
  }
  return {removedBytes,removedFiles,bytes:total,files:count};
}

// This private transport is independent of the Viewer and its public packet
// format. A packed index avoids creating a file for each small mesh or contact.
export function createMapBuildReuse({ previous, output, local = false, retainBase = !local, log = console.log, localBudget = localLimits }) {
  if (previous && resolve(previous) === resolve(output)) throw Error('Map build cache output must be separate from its input');
  mkdirSync(output, { recursive: true });
  let localSinceTrim=0, localWrites=0, localBytes=0, localCount=0;
  function trimLocal(reserveBytes=0,reserveFiles=0) {
    if (!local) return;
    const result=trimDevelopmentMapRecords(output,{
      bytes:Math.max(0,localBudget.bytes-reserveBytes),
      files:Math.max(0,localBudget.files-reserveFiles)
    });
    localBytes=result.bytes??0;localCount=result.files??0;
    localSinceTrim = 0; localWrites = 0;
  }
  if (local) trimLocal();
  const records = new Map(), written = new Map(), usedPrevious = new Set(), counts = new Map();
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
      previousFd = openSync(file, 'r');
      previousBytes = size;
    } catch (error) {
      records.clear();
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
  function read(key) {
    if (local) {
      try {
        const data = readFileSync(fileFor(key)), bytes = data.subarray(32);
        if (!bytes.length || digest(bytes) !== data.toString('hex',0,32)) return null;
        return {bytes,entry:{decodedBytes:maxRecordBytes}};
      } catch(error) {if(error.code==='ENOENT')return null;throw error;}
    }
    const fresh = written.get(key), entry = fresh ?? records.get(key);
    if (!entry) return null;
    const bytes = readRange(fresh ? outputFd : previousFd, entry.offset, entry.bytes);
    if (!bytes || digest(bytes) !== entry.sha256) return null;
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
      const size=bytes.length+32;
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
        renameSync(temp,file);
      } finally {if(existsSync(temp))unlinkSync(temp);}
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
  function scope(recipe,previousRecipe) {
    const frames = [];
    const keyFor = (kind, inputs) => {
      const identity=typeof recipe==='function'?recipe(kind):recipe;
      if(typeof identity!=='string'||!identity)throw Error('Missing map build recipe: '+kind);
      return digest(JSON.stringify([identity,kind,inputs]));
    };
    function oldKey(kind,inputs) {
      const identity=!local&&previousRecipe?.(kind);
      return identity?digest(JSON.stringify([identity,kind,inputs])):null;
    }
    function lookup(key, kind, accept, legacyKey) {
      try {
        let cached=read(key),migrated=false;
        if(!cached&&legacyKey){
          cached=read(legacyKey);
          // Only leaf records are eligible. Their exact payload and checksum
          // can be retained without references to the previous namespace.
          if(cached?.entry.children.length===0)migrated=true;
          else cached=null;
        }
        if (!cached) return null;
        const { bytes, entry } = cached;
        const value = deserialize(inflateRawSync(bytes, { maxOutputLength: entry.decodedBytes }));
        if (accept && !accept(value)) return null;
        if(migrated){
          append(key,bytes,entry);
          count(kind,'migrated',0);
        }else if(!local&&!written.has(key))usedPrevious.add(key);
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
      const bytes = deflateRawSync(payload, { level: 1 });
      append(key, bytes, { bytes: bytes.length, decodedBytes: payload.length, sha256: digest(bytes), children });
    }
    function get(kind, inputs, accept) {
      const key = keyFor(kind, inputs), start = performance.now();
      const hit = lookup(key,kind,accept,oldKey(kind,inputs));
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
      if(local)return;
      const key=keyFor(kind,inputs);
      if(!written.has(key)){
        if(records.has(key))usedPrevious.add(key);
        else{
          const legacy=oldKey(kind,inputs),cached=legacy&&read(legacy);
          if(!cached||cached.entry.children.length)return;
          append(key,cached.bytes,cached.entry);
          count(kind,'migrated',0);
        }
      }
      frames.at(-1)?.add(key);
      count(kind,'retained',0);
    }
    function has(kind, inputs) {
      const key = keyFor(kind, inputs);
      return local ? existsSync(fileFor(key)) : written.has(key) || records.has(key) || records.has(oldKey(kind,inputs));
    }
    return { get, put, checkpoint, keyFor, has, retain };
  }

  return {
    scope,
    stats: () => ({ previousBytes, outputBytes, carryForwardMs, records: written.size, operations: Object.fromEntries(counts) }),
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
      writeFileSync(join(output, 'index.json'), JSON.stringify({ schema, bytes: outputBytes, records: [...written] }), { flag: 'wx' });
    },
    close() {
      if (closed) return;
      closed = true;
      if(local)trimLocal();
      else closeSync(outputFd);
      if (previousFd !== undefined) closeSync(previousFd);
    },
  };
}
