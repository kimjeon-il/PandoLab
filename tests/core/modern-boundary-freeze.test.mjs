import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertModernFreeze} from '../../tools/data/modern-boundary-freeze.mjs';

test('modern transition protects the open period while a historical binding can diverge',()=>{
  const root=mkdtempSync(join(tmpdir(),'pando-boundary-'));
  const dir=join(root,'.pando-store'),marker=join(dir,'modern-boundary-freeze.json');
  mkdirSync(dir);
  const index=(past,modern)=>({
    geometryAssets:['a','b'].map(id=>({id,version:1,contentSha256:id.repeat(64)})),
    readIndex:{records:{geometryBindings:[past,modern].map((id,i)=>({
      objectRef:{id:'EGY'},validTo:i?null:'1955-12-31',geometryRef:{id,version:1},
    }))}},
  });
  const before=()=>index('a','a');
  try {
    writeFileSync(marker,JSON.stringify({revision:'a'.repeat(40),modern:{EGY:'a'.repeat(64)}}));
    assertModernFreeze(root,before,()=>index('b','a'));
    assert.throws(()=>assertModernFreeze(root,before,()=>index('a','b')),/EGY/);
  } finally {
    unlinkSync(marker);
    rmdirSync(dir);
    rmdirSync(root);
  }
  assertModernFreeze(root,before,()=>index('a','b'));
});
