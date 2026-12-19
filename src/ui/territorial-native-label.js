/** Optional verified native-name metadata; historical entries are date-scoped.
 * Do not infer a native endonym from the translated territorial display name.
 */
const normalized = value => String(value || '').trim().normalize('NFKC').toLocaleLowerCase();
const fromEntry = entry => typeof entry === 'string' ? { text: entry } : entry && typeof entry === 'object' ? {
  text: entry.text || entry.name || '',
  from: entry.validFrom || entry.from || null,
  to: entry.validTo || entry.to || null,
} : null;
export function territorialNativeEntries(feature) {
  const metadata = feature?.properties?.metadata || {};
  const names = Array.isArray(metadata.nativeNames) ? metadata.nativeNames
    : metadata.nativeName != null ? [metadata.nativeName] : [];
  return names.map(fromEntry).filter(Boolean);
}
const isActive = (entry, month) => {
  if (!entry || !month) return !!entry;
  const date = month.slice(0, 7);
  return (!entry.from || date >= String(entry.from).slice(0, 7))
    && (!entry.to || date <= String(entry.to).slice(0, 7));
};
export function territorialNativeLabelRows(feature, month, { enabled = false, primaryName = feature?.properties?.name } = {}) {
  const primary = String(primaryName || '').trim();
  const rows = primary ? [{ language: 'ko', text: primary }] : [];
  if (!primary || !enabled) return rows;
  const entry = territorialNativeEntries(feature).find(item => isActive(item, month) && String(item.text || '').trim());
  const native = String(entry?.text || '').trim();
  if (native && normalized(native) !== normalized(primary)) rows.push({ language: 'native', text: native });
  return rows;
}
