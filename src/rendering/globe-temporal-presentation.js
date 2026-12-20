import { territorialNativeEntries } from '../ui/territorial-native-label.js';
import { worldViewChange } from '../document/world-view-change.js';
import { parseTemporal } from '../document/temporal.js';
import { controlAt } from '../document/territorial-affiliation.js';

const idOf = row => String(row.id);
const props = row => row?.properties??{};
export function activeGlobeParent(features,id){
  const parent=features.get(id)?.properties?.parentId;
  return parent&&features.has(String(parent))?String(parent):null;
}
const colorInputs = row => {
  const p = props(row);
  return [p.entityKind, p.parentId, p.style?.color, p.metadata?.defaultColor, p.metadata?.occupationHistory];
};
const sameColorInputs = (a, b) => {if (!a||!b)return false; const right = colorInputs(b); return colorInputs(a).every((value, i) => Object.is(value, right[i]));};
const monthKey = (value, boundary = 'start') => {
  const point = value?.startKey?value:parseTemporal(value);
  if (!point)return null;
  const [year, month] = boundary==='end'?point.endKey:point.startKey;
  return year*12+month;
};
const lowerBound = (rows, key) => {
  let lo = 0, hi = rows.length;
  while (lo<hi) {const mid = (lo+hi)>>1; if (rows[mid][0]<key)lo = mid+1; else hi = mid;}
  return lo;
};

// Source receipts identify the exact accepted rows. If a receipt is absent,
// compare immutable row identities once, not resolved colors, labels or
// geometry coordinates. Ancestor changes include their color dependants.
export function createGlobeTemporalPresentation() {
  let source = null, month = null, eventsDirty = true, events = [];
  const administrations=new Set(), controlled=new Set(), rowsById = new Map(), children = new Map(), boundaries = new Map(), uncertain = new Set(), nativeDated = new Set();
  function unlink(row) {
    const id = idOf(row), parent = props(row).parentId;
    if (parent) {const set = children.get(String(parent)); set?.delete(id); if (!set?.size)children.delete(String(parent));}
    administrations.delete(id); controlled.delete(id); boundaries.delete(id); uncertain.delete(id); nativeDated.delete(id); rowsById.delete(id);
  }
  function link(row) {
    const id = idOf(row), p = props(row), parent = p.parentId;
    rowsById.set(id, row);
    if(p.metadata?.occupationHistory?.length)administrations.add(id);
    if(p.metadata?.controlHistory?.length)controlled.add(id);
    if (parent) {const key = String(parent); let set = children.get(key); if (!set) {set = new Set(); children.set(key, set);}set.add(id);}
    if (p.entityKind!=='general')return;
    const keys = new Set();
    const add = (value, boundary, offset = 0) => {
      if (value==null||value==='')return;
      try {const key = monthKey(value, boundary); if (key!==null)keys.add(key+offset);}
      catch{uncertain.add(id);}
    };
    add(p.start??p.validFrom,'start');
    // Month-end visibility may change in the last month or the following one.
    add(p.end??p.validTo,'end'); add(p.end??p.validTo,'end', 1);
    for (const entry of territorialNativeEntries(row)) {
      for (const [value, isEnd] of [[entry.from, false], [entry.to, true]]) {
        if (!value)continue;
        nativeDated.add(id);
        // Native labels currently use the existing YYYY-MM string policy.
        // Unusual/extended dates retain a conservative invalidation path.
        if (!/^\d{4}-\d{2}(?:-\d{2})?$/.test(String(value))){uncertain.add(id);continue;}
        add(String(value).slice(0, 7),'start', isEnd?1:0);
      }
    }
    if (keys.size)boundaries.set(id, keys);
  }
  function descendants(ids, target) {
    const stack = [...ids], seen = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id))continue;
      seen.add(id); target.add(id);
      for (const child of children.get(id)??[])stack.push(child);
    }
  }
  function advance(next, nextMonth, propertyChange = null) {
    const changed = new Set(), colorRoots = new Set(propertyChange?.paintChangedIds), dirty = new Set(), first = source===null;
    const colorDirty = new Set(), dated = new Set();
    let examined = 0, hierarchyChanged = false;
    const receipt = source===null?null:worldViewChange(source, next);
    const beforeRows = new Map(), afterRows = new Map();
    if (receipt!==null) {
      for (const i of receipt) {
        examined++; const before = source[i], after = next[i];
        if (before===after)continue;
        beforeRows.set(idOf(before), before); afterRows.set(idOf(after), after);
      }
    }else {
      const after = new Map(next.map(row => [idOf(row), row]));
      for (const [id, row] of rowsById) {examined++; if (after.get(id)!==row)beforeRows.set(id, row);}
      for (const [id, row] of after) {examined++; if (rowsById.get(id)!==row)afterRows.set(id, row);}
    }
    for (const id of new Set([...beforeRows.keys(), ...afterRows.keys()])) {
      changed.add(id); dirty.add(id);
      const history = props(afterRows.get(id)).metadata?.controlHistory;
      if (history !== props(beforeRows.get(id)).metadata?.controlHistory) {
        if (history?.length) controlled.add(id); else controlled.delete(id);
        colorRoots.add(id);
      }
      if(props(beforeRows.get(id)).parentId!==props(afterRows.get(id)).parentId)hierarchyChanged=true;
      if(props(beforeRows.get(id)).metadata?.occupationHistory!==props(afterRows.get(id)).metadata?.occupationHistory){
        colorDirty.add(id);
        if(props(afterRows.get(id)).metadata?.occupationHistory?.length)administrations.add(id);else administrations.delete(id);
      }
      if (!propertyChange&&!sameColorInputs(beforeRows.get(id), afterRows.get(id)))colorRoots.add(id);
    }
    descendants(colorRoots, colorDirty);
    if (propertyChange&&!hierarchyChanged) {
      for (const [id, row] of afterRows)rowsById.set(id, row);
    } else {
      for (const row of beforeRows.values())unlink(row);
      for (const row of afterRows.values())link(row);
      if(hierarchyChanged||first)descendants(colorRoots, colorDirty);
      if (changed.size)eventsDirty = true;
    }
    const monthChanged=month!==nextMonth;
    if(monthChanged)for(const id of administrations)colorDirty.add(id);
    if (month!==null&&monthChanged) {
      const transfers = new Set();
      for (const id of controlled) {
        const metadata = props(rowsById.get(id)).metadata;
        if (controlAt(metadata, month)?.color !== controlAt(metadata, nextMonth)?.color) transfers.add(id);
      }
      if (transfers.size) descendants(transfers, colorDirty);
      const nextKey=monthKey(nextMonth);
      if (eventsDirty) {
        events = [...boundaries].flatMap(([id, keys]) => [...keys].map(key => [key, id])).sort((a, b) => a[0]-b[0]); eventsDirty = false;
      }
      const oldKey = monthKey(month), lo = Math.min(oldKey, nextKey), hi = Math.max(oldKey, nextKey);
      for (let i = lowerBound(events, lo+1); i<events.length&&events[i][0]<=hi; i++)dated.add(events[i][1]);
      for (const id of uncertain)dated.add(id);
      if (!/^\d{4}-\d{2}$/.test(String(month))||!/^\d{4}-\d{2}$/.test(String(nextMonth)))for(const id of nativeDated)dated.add(id);
    }
    for (const id of colorDirty)dirty.add(id);
    for (const id of dated)dirty.add(id);
    source = next; month = nextMonth;
    return {dirtyIds:dirty,colorDirty,dated,changedIds:changed,hierarchyChanged,first,monthChanged,examined,receipt:receipt!==null};
  }
  function reset() {source = null; month = null; events = []; eventsDirty = true; administrations.clear(); controlled.clear(); rowsById.clear(); children.clear(); boundaries.clear(); uncertain.clear(); nativeDated.clear();}
  return {advance, reset, descendantsOf(id){const ids=new Set();if(children.has(id))descendants(children.get(id),ids);return ids;}, matchesSource:rows => rows===source, get:id => rowsById.get(String(id))};
}
