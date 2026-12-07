import {createHash} from 'node:crypto';
import {globeCatalogPackGroups, globeCatalogPackPath, GLOBE_CATALOG_PACK_BYTES, GLOBE_CATALOG_PACK_ROWS}
  from '../../src/rendering/globe-catalog-packs.js';

// Concatenate already compressed pages without changing their payloads.
export function buildGlobeCatalogPacks(territorial, physical, assets) {
  const packs = [];
  for (const group of globeCatalogPackGroups(territorial, physical)) {
    let pages = [], bytes = 0, rows = 0;
    const flush = () => {
      if (pages.length > 1) {
        const stored = Buffer.concat(pages.map(({spec}) => assets.get(spec.url)), bytes);
        const sha256 = createHash('sha256').update(stored).digest('hex');
        const url = globeCatalogPackPath(sha256);
        assets.set(url, stored);
        packs.push({url, sha256, encoding: 'identity', compressedBytes: bytes, decodedBytes: bytes,
          members: pages.map(({spec}) => spec.sha256)});
      }
      pages = [];
      bytes = 0;
      rows = 0;
    };
    for (const page of group) {
      const size = page.spec.compressedBytes;
      if (bytes + size > GLOBE_CATALOG_PACK_BYTES || rows + page.count > GLOBE_CATALOG_PACK_ROWS) flush();
      if (size > GLOBE_CATALOG_PACK_BYTES || page.count > GLOBE_CATALOG_PACK_ROWS) continue;
      pages.push(page);
      bytes += size;
      rows += page.count;
    }
    flush();
  }
  return packs;
}
