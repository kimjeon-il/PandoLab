import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';

export function gzipMapRecord(raw,level,reuse,kind) {
  if(!reuse)return gzipSync(raw,{level});
  const key=[createHash('sha256').update(raw).digest('hex'),level];
  return reuse.get(kind,key)??reuse.put(kind,key,gzipSync(raw,{level}));
}
