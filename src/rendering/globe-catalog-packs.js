const hash = /^[a-f0-9]{64}$/;
export const GLOBE_CATALOG_PACK_BYTES = 32 * 1024;
export const GLOBE_CATALOG_PACK_ROWS = 128;
export const globeCatalogPackPath = sha256 => `assets/data/globe-preview/catalog/packs/sha256-${sha256}.bin`;

// The pack is only a transport for verified coarse descriptor pages. Page
// hashes, ordinals and spatial bounds still come from the original directory.
export function globeCatalogPackGroups(territorial, physical) {
  const groups = new Map();
  for (const page of [...territorial.pages, ...physical.pages]) {
    if (page.lod !== 0 || !['country', 'border', 'outline', 'land', 'water', 'lake'].includes(page.role)) continue;
    const key = JSON.stringify([page.role, page.minZoom]);
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(page.spec.sha256, page);
  }
  return [...groups.values()].map(group => [...group.values()]);
}

export function resolveGlobeCatalogPacks(packs, territorial, physical) {
  if (!Array.isArray(packs)) throw Error('Invalid globe catalog packs');
  const pages = new Map();
  for (const group of globeCatalogPackGroups(territorial, physical)) {
    for (const page of group) pages.set(page.spec.sha256, {page, group});
  }
  const seen = new Set();
  return packs.map(({members, ...spec}) => {
    if (!hash.test(spec.sha256) || spec.url !== globeCatalogPackPath(spec.sha256) || spec.encoding !== 'identity' ||
        !Number.isSafeInteger(spec.compressedBytes) || spec.compressedBytes > GLOBE_CATALOG_PACK_BYTES ||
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
    if (offset !== spec.compressedBytes || count > GLOBE_CATALOG_PACK_ROWS)
      throw Error('Invalid globe catalog pack size');
    return {spec, slices};
  });
}
