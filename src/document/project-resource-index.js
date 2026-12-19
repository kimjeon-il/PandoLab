// Only accepted read-only records can mask a pinned reference. Empty
// built-in worlds share the same empty lookup without allocating on pan.
const indices = {label:new WeakMap(),hydro:new WeakMap()};
const empty = Object.freeze([]);
export function projectResourceIndex(domain, rows) {
  const cache=indices[domain];
  if(!cache||!Array.isArray(rows))throw TypeError('Invalid project resource list');
  if(!rows.length)rows=empty;
  if(cache.has(rows))return cache.get(rows);
  const records=new Map(), sources=new Set();
  for(const row of rows) {
    if(typeof row.id!=='string'||!row.id||records.has(row.id))throw TypeError('Invalid project resource identity');
    records.set(row.id,row);
    const source=domain==='label'?row.sourcePlaceId:row.properties?.sourceFeatureId;
    if(source)sources.add(source);
  }
  const index=Object.freeze({
    replacedSourceIds:Object.freeze([...sources]),
    findById:id=>records.get(String(id))??null,
    isSourceReplaced:id=>sources.has(String(id))
  });
  if(Object.isFrozen(rows))cache.set(rows,index);
  return index;
}
