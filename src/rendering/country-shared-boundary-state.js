import { createPreparedBoundaryStore } from '../geometry/boundary-source-store.js';
import { topologyNodeKey } from '../geometry/boundary-topology-core.js';
import { mergeSharedBoundaryContributions } from '../geometry/boundary-topology.js';
import { computeCountrySharedContacts } from '../geometry/country-contact-core.js';

const sharedSegmentKey = segment => [topologyNodeKey(segment.start), topologyNodeKey(segment.end)].sort().join('|');
const contactKey = ids => JSON.stringify([...ids].sort());

/** Reuse prepared features and their contacts across historical catalog views. */
export function createCountrySharedBoundaryState({ computeContacts = computeCountrySharedContacts } = {}) {
  const preparedStore = createPreparedBoundaryStore({immutableInputs:true});
  const contacts = new Map(), contactsByOwner = new Map(), edges = new Map();
  const touchedEdges = new Set();
  const changedEdges = () => [...touchedEdges].map(key => [key, edges.get(key)?.value??null]);
  // Each key normally has one country-pair contributor. Keep that path
  // Map-free; promote/demote only when coincident multi-owner borders require it.
  function updateEdge(key) {
    const record = edges.get(key);
    const contributions = record.contributions;
    if (!contributions?.size) { edges.delete(key); return; }
    if (contributions.size === 1) {
      // A once-shared edge has become single-owner again. Release its Map.
      const [contact, value] = contributions.entries().next().value;
      record.value = value;
      record.contact = contact;
      record.contributions = null;
      return;
    }
    record.value = mergeSharedBoundaryContributions([...contributions.values()]);
  }
  function removeContact(key) {
    const contact = contacts.get(key);
    if (!contact) return;
    for (const id of contact.ids) {
      const adjacent = contactsByOwner.get(id);
      adjacent.delete(key);
      if (!adjacent.size) contactsByOwner.delete(id);
    }
    for (const segment of contact.segments) {
      const edgeKey = sharedSegmentKey(segment);
      touchedEdges.add(edgeKey);
      const record = edges.get(edgeKey);
      if (!record) continue;
      if (!record.contributions) {
        // Most world edges have exactly one contact: no per-edge Map needed.
        if (record.contact === key) edges.delete(edgeKey);
        continue;
      }
      record.contributions.delete(key);
      updateEdge(edgeKey);
    }
    contacts.delete(key);
  }
  function addContact(ids, segments) {
    if (!segments.length) return;
    const key = contactKey(ids);
    contacts.set(key, { ids, segments });
    for (const id of ids) {
      if (!contactsByOwner.has(id)) contactsByOwner.set(id, new Set());
      contactsByOwner.get(id).add(key);
    }
    for (const segment of segments) {
      const edgeKey = sharedSegmentKey(segment);
      touchedEdges.add(edgeKey);
      const existing = edges.get(edgeKey);
      if (!existing) {
        edges.set(edgeKey, { contact: key, value: segment });
        continue;
      }
      if (!existing.contributions) {
        if (existing.contact === key) {
          existing.value = segment;
          continue;
        }
        // Only actual multiple-contact collisions pay for a contribution Map.
        existing.contributions = new Map([[existing.contact, existing.value]]);
        existing.contact = null;
      }
      existing.contributions.set(key, segment);
      updateEdge(edgeKey);
    }
  }
  function replace(features) {
    touchedEdges.clear();
    const changed = preparedStore.replace(features);
    const obsolete = new Set([...changed].flatMap(id => [...(contactsByOwner.get(id) || [])]));
    for (const key of obsolete) removeContact(key);
    const visited = new Set(), pairs = [], owners = [];
    for (const id of changed) {
      const left = preparedStore.get(id);
      if (!left?.segments.length) continue;
      for (const right of preparedStore.nearby(left.bounds)) {
        if (left.id === right.id) continue;
        const ids = [left.id, right.id].sort(), key = contactKey(ids);
        if (visited.has(key)) continue;
        visited.add(key);
        pairs.push([left, right]);
        owners.push(ids);
      }
    }
    const computed = computeContacts(pairs);
    computed.forEach((segments, index) => addContact(owners[index], segments));
  }
  return {replace, changedEdges};
}
