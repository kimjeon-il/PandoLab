import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';

// The freeze is local to the paired work edition. Historical periods can use
// the same bytes as a modern object without becoming locked themselves.
export function modernShapes(index) {
  const assets = new Map(index.geometryAssets.map(a => [JSON.stringify([a.id,a.version]),a.contentSha256]));
  const result = new Map();
  for (const row of index.readIndex.records.geometryBindings) {
    if (row.validTo) continue;
    const owner = row.objectRef.id;
    const digest = assets.get(JSON.stringify([row.geometryRef.id,row.geometryRef.version]));
    if (!digest || result.has(owner)) throw Error('Ambiguous modern geometry: '+owner);
    result.set(owner,digest);
  }
  return result;
}

export function assertModernFreeze(shared,readBefore,readAfter) {
  const path = resolve(shared,'.pando-store','modern-boundary-freeze.json');
  if (!existsSync(path)) return;
  const {revision,modern} = JSON.parse(readFileSync(path,'utf8'));
  if (!/^[a-f0-9]{40}$/.test(revision) || !modern || !Object.keys(modern).length)
    throw Error('Invalid modern boundary transition');
  const before = modernShapes(readBefore()), after = modernShapes(readAfter());
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(id) !== after.get(id))
      throw Error('현대 형상 전환 중입니다. 역사 기간과 현대 수정 범위를 분리하세요: '+id);
  }
}
