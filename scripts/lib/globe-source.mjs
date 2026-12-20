import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const archivePath=url=>url.startsWith('assets/data/')?url:'assets/data/'+url;
export function readGlobeSource(spec,readPinnedData) {
  if (spec.encoding !== 'gzip') throw new Error('Unexpected globe preview source encoding: ' + spec.url);
  const bytes = readPinnedData(archivePath(spec.url));
  if (bytes.length !== spec.compressedBytes || sha256(bytes) !== spec.sha256) throw new Error('Globe preview source integrity mismatch: ' + spec.url);
  const result = gunzipSync(bytes, { maxOutputLength: spec.decodedBytes });
  if (result.length !== spec.decodedBytes) throw new Error('Globe preview source size mismatch: ' + spec.url);
  return result;
}
