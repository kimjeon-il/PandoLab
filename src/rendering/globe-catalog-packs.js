const hash = /^[a-f0-9]{64}$/;
const GLOBE_CATALOG_PACK_BYTES = 32 * 1024;
const GLOBE_CATALOG_PACK_ROWS = 128;
const globeCatalogPackPath = sha256 => `assets/data/globe-preview/catalog/packs/sha256-${sha256}.bin`;
// Local transport metadata must never be accepted directly from a JSON spec.
export const globeMeshTransport = Symbol('globeMeshTransport');
const catalogLimits = {bytes:GLOBE_CATALOG_PACK_BYTES, rows:GLOBE_CATALOG_PACK_ROWS, path:globeCatalogPackPath};
// Transport groups can span adjacent cells, never different detail levels.
const meshLimits = {bytes:1024*1024, rows:48, path:sha256=>'assets/data/globe-preview/countries/packs/sha256-'+sha256+'.bin'};

// The pack is only a transport for verified coarse descriptor pages. Page
// hashes, ordinals and spatial bounds still come from the original directory.
export function globeCatalogPackGroups(territorial, physical) {
  const groups = new Map();
  for (const page of [...territorial.pages, ...physical.pages]) {
    if (page.lod !== 0 || !['country', 'border', 'land', 'water', 'lake'].includes(page.role)) continue;
    const key = JSON.stringify([page.role, page.minZoom]);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(page.spec.sha256, page);
  }
  return [...groups.values()].map(group => [...group.values()]);
}

export function resolveGlobeCatalogPacks(packs, territorial, physical) {
  return resolvePacks(packs, globeCatalogPackGroups(territorial, physical), catalogLimits);
}

export function resolveGlobeMeshPacks(directory) {
  const packs=directory.meshPacks??[];
  const groups=packs.map(({members,sizes})=>{
    if(!Array.isArray(members)||!Array.isArray(sizes)||sizes.length!==members.length||members.some(id=>!hash.test(id)))
      throw Error('Invalid globe mesh pack members');
    return members.map((sha256,i)=>({spec:{sha256,compressedBytes:sizes[i]},count:1}));
  });
  return resolvePacks(packs,groups,meshLimits);
}

// Lifetime follows the immutable directory. A slice is usable only with its
// own verified packet descriptor, never as a substitute for that descriptor.
const transportByDirectory=new WeakMap();
export function bindGlobeTransport(directory,row){
  if(!directory.meshPacks)return row;
  let members=transportByDirectory.get(directory);
  if(!members){
    members=new Map(resolveGlobeMeshPacks(directory)
      .flatMap(({spec,slices})=>slices.map(({sha256,start,end})=>[sha256,{spec,start,end}])));
    transportByDirectory.set(directory,members);
  }
  const member=members.get(row.spec.sha256);
  if(!member)return row;
  if(member.end-member.start!==row.spec.compressedBytes)throw Error('Invalid globe mesh slice length');
  return {...row,spec:{...row.spec,[globeMeshTransport]:member}};
}

export const globePackLimits = Object.freeze({catalog:catalogLimits,mesh:meshLimits});
function resolvePacks(packs, groups, limits) {
  if (!Array.isArray(packs)) throw Error('Invalid globe catalog packs');
  const pages = new Map();
  for (const group of groups) {
    for (const page of group) pages.set(page.spec.sha256, {page, group});
  }
  const seen = new Set();
  return packs.map(({members, ...spec}) => {
    if (!hash.test(spec.sha256) || spec.url !== limits.path(spec.sha256) || spec.encoding !== 'identity' ||
        !Number.isSafeInteger(spec.compressedBytes) || spec.compressedBytes > limits.bytes ||
        spec.compressedBytes !== spec.decodedBytes || !Array.isArray(members) || members.length < 2)
      throw Error('Invalid globe catalog pack receipt');
    let offset = 0, count = 0;
    const group = pages.get(members[0])?.group;
    const slices = members.map(member => {
      const entry = pages.get(member);
      if (!entry || entry.group !== group || seen.has(member) ||
          !Number.isSafeInteger(entry.page.spec.compressedBytes) || entry.page.spec.compressedBytes <= 0)
        throw Error('Invalid globe catalog pack member');
      seen.add(member);
      const start = offset;
      offset += entry.page.spec.compressedBytes;
      count += entry.page.count;
      return {sha256: member, start, end: offset};
    });
    if (offset !== spec.compressedBytes || count > limits.rows)
      throw Error('Invalid globe catalog pack size');
    return {spec, slices};
  });
}
