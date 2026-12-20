import {computeCountrySharedContacts} from '../../src/geometry/country-contact-core.js';
// Native contact ordering and reference orientation depend on both operands.
// Keep their order in the key and batch only the missing pairs.
export function cachedContacts(reuse) {
  if (!reuse) return computeCountrySharedContacts;
  return pairs => {
    const missing = [], result = [];
    for (const [index, pair] of pairs.entries()) {
      const key = pair.map(row => [row.id, row.geometryKey]);
      const hit = reuse.get('border-contact', key);
      if (hit !== undefined) result[index] = hit;
      else missing.push({ index, key, pair });
    }
    const calculated = computeCountrySharedContacts(missing.map(row => row.pair));
    for (const [index, row] of missing.entries()) {
      result[row.index] = reuse.put('border-contact', row.key, calculated[index]);
    }
    return result;
  };
}
