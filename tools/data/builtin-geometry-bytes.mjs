import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {builtinGeometryFiles} from '../../src/data/builtin-country-files.js';
import {decodeBoundaryArcPack,restoreBoundaryGeometry} from '../../src/data/builtin-boundary-arcs.js';

export function readBuiltinGeometryTransport(read,spec) {
  const bytes = read(spec.file);
  if (!Buffer.isBuffer(bytes)||bytes.length!==spec.compressedBytes||digest(bytes)!==spec.sha256)
    throw Error('Invalid builtin geometry stored bytes: '+spec.file);
  const decoded = gunzipSync(bytes,{maxOutputLength:spec.decodedBytes});
  if (decoded.length!==spec.decodedBytes)throw Error('Invalid builtin geometry decoded bytes: '+spec.file);
  return decoded;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function createBuiltinGeometryReader(read) {
  const packs = new Map();
  return asset => {
    const [transport,...dependencies] = builtinGeometryFiles(asset);
    const data = readBuiltinGeometryTransport(read,transport);
    const decoded = dependencies.length
      ?Buffer.from(restoreBoundaryGeometry(data,asset,dependencies.map(spec=>{
        if (!packs.has(spec.file))packs.set(spec.file,decodeBoundaryArcPack(readBuiltinGeometryTransport(read,spec)));
        return packs.get(spec.file);
      })))
      :data;
    if (digest(decoded)!==asset.contentSha256)throw Error('Invalid builtin geometry content bytes: '+asset.id);
    return decoded;
  };
}
