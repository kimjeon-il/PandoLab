import { randomUUID, createHash } from 'node:crypto';
import { closeSync, existsSync, renameSync, unlinkSync, mkdirSync, openSync, readFileSync, readSync, statSync, statfsSync, writeFileSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const schema = 'pando-map-build-reuse-v1';
const hash = /^[0-9a-f]{64}$/;
const maxRecordBytes = 2_000_000_000;

// This private transport is independent of the Viewer and its public packet
// format. A packed index avoids creating a file for each small mesh or contact.
export function createMapBuildReuse({ previous, output, local = false, log = console.log }) {
  if (previous && resolve(previous) === resolve(output)) throw Error('Map build cache output must be separate from its input');
  mkdirSync(output, { recursive: true });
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
    row[lane]++;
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
      if (disk.bavail * disk.bsize < bytes.length + 5 * 1024 ** 3)
        throw Error('Map build cache needs its next record and 5 GiB of free space');
    }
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
      checkSpace(bytes);
      const file=fileFor(key), temp=file+'.'+randomUUID()+'.tmp';
      mkdirSync(join(output,key.slice(0,2)),{recursive:true});
      try {
        writeFileSync(temp,Buffer.concat([Buffer.from(entry.sha256,'hex'),bytes]),{flag:'wx'});
        renameSync(temp,file);
      } finally {if(existsSync(temp))unlinkSync(temp);}
      outputBytes+=bytes.length;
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
    const keyFor = (kind, inputs) => digest(JSON.stringify([recipe, kind, inputs]));
    function lookup(key, kind, accept) {
      try {
        const cached = read(key);
        if (!cached) return null;
        const { bytes, entry } = cached;
        const value = deserialize(inflateRawSync(bytes, { maxOutputLength: entry.decodedBytes }));
        if (accept && !accept(value)) return null;
        if (!local && !written.has(key)) usedPrevious.add(key);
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
      const hit = lookup(key, kind, accept);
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
      if(local && kind==='globe-base')return build();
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
    function has(kind, inputs) {
      const key = keyFor(kind, inputs);
      return local ? existsSync(fileFor(key)) : written.has(key) || records.has(key);
    }
    return { get, put, checkpoint, keyFor, has };
  }

  return {
    scope,
    stats: () => ({ previousBytes, outputBytes, carryForwardMs, records: written.size, operations: Object.fromEntries(counts) }),
    finish() {
      if(local)return;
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
      if(!local)closeSync(outputFd);
      if (previousFd !== undefined) closeSync(previousFd);
    },
  };
}
