import {decodePhysicalResource} from '../../src/data/physical-land-patch.js';
export function readPhysicalGeometry({asset,source,reuse,pinnedDependency}) {
  const inputs=[asset,pinnedDependency?.(asset.url.startsWith('assets/data/')?asset.url:'assets/data/'+asset.url)];
  let geometry=reuse?.get('physical-geometry',inputs);
  if(!geometry){
    geometry=decodePhysicalResource(asset,source(asset));
    reuse?.put('physical-geometry',inputs,geometry);
  }
  return geometry;
}
