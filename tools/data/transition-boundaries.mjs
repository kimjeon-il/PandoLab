import {readFileSync,writeFileSync,unlinkSync,lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {defaultRoot,git,libraryConfig,librarySharedCheckout,withLibraryLock} from './library-context.mjs';
import {modernShapes} from './modern-boundary-freeze.mjs';

// The editor may have advanced since the app's last runtime pin. Only the
// reviewed work lineage can be used, never the library code checkout's HEAD.
const [action,revision,python] = process.argv.slice(2);
if (!['begin','activate','cancel','rollback'].includes(action)||!/^[a-f0-9]{40}$/.test(revision))
  throw Error('Expected begin|activate|cancel|rollback and a full work revision');
withLibraryLock(defaultRoot,()=>{
  const shared=librarySharedCheckout(defaultRoot);
  const marker=resolve(shared,'.pando-store/modern-boundary-freeze.json');
  if (git(defaultRoot,['branch','--show-current'])!=='work/active') throw Error('Work edition only');
  if (action==='rollback') {
    execFileSync(python,['-B',resolve(shared,'tools/gis/borders/common/boundary_migration.py'),action,revision],{stdio:'inherit'});
    return;
  }
  if (action!=='cancel') {
    const tip=git(shared,['ls-remote','--exit-code','origin','refs/heads/work/active']).split(/\s/)[0];
    git(shared,['merge-base','--is-ancestor',libraryConfig(defaultRoot).revision,tip]);
    git(shared,['merge-base','--is-ancestor',revision,tip]);
    const index=JSON.parse(git(shared,['show',tip+':assets/data/builtin-world/generated/v1/index.json']));
    const modern=Object.fromEntries(modernShapes(index));
    if (action==='begin') {
      if(revision!==tip||!Object.keys(modern).length)throw Error('Select the exact modern work revision');
      writeFileSync(marker,JSON.stringify({revision,modern}),{flag:'wx'});
      return;
    }
    const frozen=JSON.parse(readFileSync(marker,'utf8'));
    if (revision!==frozen.revision || Object.keys(frozen.modern).length!==Object.keys(modern).length ||
        Object.keys(modern).some(k=>modern[k]!==frozen.modern[k])) throw Error('Modern shapes changed during transition');
    execFileSync(python,['-B',resolve(shared,'tools/gis/borders/common/boundary_migration.py'),action,revision],{stdio:'inherit'});
  }
  if (!lstatSync(marker).isFile()||JSON.parse(readFileSync(marker,'utf8')).revision!==revision)
    throw Error('Boundary freeze owner changed');
  unlinkSync(marker);
});
