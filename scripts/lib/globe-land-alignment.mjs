import {loadPhysicalLandGeometry} from '../../src/data/physical-land-patch.js';
import {alignGlobeLand} from './globe-coast.mjs';
export async function prepareAlignedGlobeLand({landSpec,modern,aligned,readGeometry,reuse,pinnedDependency}) {
  const sources=landSpec.storageLayout?[landSpec.base,landSpec.replacement]:[landSpec];
  const inputs=[landSpec,sources.map(spec=>pinnedDependency?.(spec.url.startsWith('assets/data/')?spec.url:'assets/data/'+spec.url)),aligned?modern.map(f=>[f.id,f.outline?.revision??f.asset.contentSha256]):null];
  // Land and patch specifications identify the verified immutable inputs.
  const cached=reuse?.get('land-alignment',inputs);
  const shape=cached??await loadPhysicalLandGeometry(landSpec,{loadGeometry:readGeometry,loadPatch:readGeometry}).then(sourceLand=>aligned?alignGlobeLand(sourceLand,modern):sourceLand);
  if(!cached)reuse?.put('land-alignment',inputs,shape);
  return shape;
}
