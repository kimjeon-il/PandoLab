import {createHash} from 'node:crypto';
import {planVertexNormalization,shareBoundaryRuns} from './face-topology.mjs';
import {worldFaceRoot as root,readGlobeOutlines} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {retireTriangleReviews,storeFaceIndex} from '../../scripts/lib/globe-analytic-topology.mjs';
import {analyticBandGrid} from '../../scripts/lib/globe-analytic-build.mjs';
import {planOutlineAbsorption} from '../../scripts/lib/globe-face-outlines.mjs';
import {facePeriods} from '../../scripts/lib/globe-face-periods.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestPath = root + 'manifest.json';

// Rebind only unchanged dated face sets. A split or ownership change has
// to go through the ordinary reviewed edit path.
function rebindPeriods(before, after, joins) {
  const old = facePeriods(before), next = facePeriods(after);
  const refs = new Map();
  for (const [owner, periods] of old) {
    const revised = next.get(owner);
    if (revised?.length !== periods.length) throw Error('Changed period count ' + owner);
    for (const [i, a] of periods.entries()) {
      const b = revised[i];
      if (a.from !== b.from || a.to !== b.to || a.faces.length !== b.faces.length ||
          a.faces.some((face, j) => face !== b.faces[j])) throw Error('Changed ownership ' + owner + ' ' + a.from);
      const prior = refs.get(a.ref.id);
      if (prior && prior.id !== b.ref.id) throw Error('Conflicting shared period ' + owner);
      refs.set(a.ref.id, b.ref);
    }
  }
  function bind(row) {
    const ref = refs.get(row.ref.id);
    if (!ref) throw Error('Missing period ' + row.from);
    return {...row, ref};
  }
  return joins.map(row => ({...row, left:bind(row.left), right:bind(row.right)}));
}

function writeTable(kind, values, manifest, files) {
  const specs = manifest.chunks[kind] = [];
  for (let i = 0; i < values.length; i += 4096) {
    const file = kind + '/' + String(i / 4096).padStart(5, '0') + '.json';
    const rows = values.slice(i, i + 4096), bytes = Buffer.from(JSON.stringify(rows));
    files.set(root + file, bytes);
    specs.push({file, sha256:hash(bytes), count:rows.length});
  }
}

// A new cut at a repeated junction can change which hole or island a
// directed walk visits next. Keep the original through-path in that case.
// Ordinary interior cuts have only one possible successor.
function protectContacts(data, vertices, runs, arcs, variants) {
  const junction = new Uint8Array(vertices.length);
  const first = new Int32Array(vertices.length).fill(-1), second = first.slice();
  function neighbor(v, u) {
    if (first[v] === -1) first[v] = u;
    else if (first[v] !== u && second[v] === -1) second[v] = u;
    else if (first[v] !== u && second[v] !== u) junction[v] = 1;
  }
  for (const row of runs) {
    junction[row[0]] = junction[row.at(-1)] = 1;
    for (let i = 1; i < row.length; i++) {
      neighbor(row[i], row[i - 1]);
      neighbor(row[i - 1], row[i]);
    }
  }
  const contacts = new Map(), pinned = new Set();
  for (const [id,,,refs] of arcs) {
    const items = [];
    for (const n of refs) {
      const run = runs[Math.abs(n) - 1];
      items.push([run[n > 0 ? 0 : run.length - 1],0,run[n > 0 ? run.length - 1 : 0]]);
      for (let i = 1; i + 1 < run.length; i++) if (junction[run[i]]) items.push([run[i], Math.abs(n)]);
    }
    contacts.set(id, items);
  }
  const dated = new Map();
  for (const [id,a,b,refs] of variants) {
    const first = refs[0], last = refs.at(-1);
    if (!dated.has(id)) dated.set(id, []);
    dated.get(id).push({a,b,items:[[runs[Math.abs(first)-1][first > 0 ? 0 : runs[Math.abs(first)-1].length-1],0,
      runs[Math.abs(last)-1][last > 0 ? runs[Math.abs(last)-1].length-1 : 0]]]});
  }
  const seen = new Int32Array(vertices.length), previous = new Int32Array(vertices.length);
  let generation = 0;
  for (const rows of facePeriods(data).values()) for (const {faces, from} of rows) {
    generation++;
    const active = new Set(faces);
    for (const f of faces) for (const id of data.sides.get(f)) {
      const {left, right} = data.arcs.get(id);
      if (active.has(left) && active.has(right)) continue;
      const items = data.arcBytes(id, from) === data.arcBytes(id) ? contacts.get(id) :
        dated.get(id).find(row => row.a <= from && from <= row.b).items;
      for (const [a, n, b] of items) {
        const v = n || f === left ? a : b;
        if (seen[v] === generation) {
          if (n) pinned.add(n);
          if (previous[v]) pinned.add(previous[v]);
        }
        previous[v] = n;
        seen[v] = generation;
      }
    }
  }
  return pinned;
}

// This explicit operation is never entered by an ordinary edit. Use the
// same immutable inputs, writer, remote ledger and publication checks as a
// workbench save. The pending selections are read, never replayed here.
export function consolidateBoundaries(base, source, selections, progress = () => {}) {
  const read = source.editionReader(), previous = source.manifest, receipts = source.index;
  const retirement = retireTriangleReviews(read, analyticBandGrid);
  if (retirement.held.length) throw Error('Unresolved GPU input ' + JSON.stringify(retirement.held[0]));
  const manifest = {...retirement.manifest, chunks:{...previous.chunks}};
  const prior = new Map([[manifestPath, read(manifestPath)]]);
  if (hash(prior.get(manifestPath)) !== receipts[manifestPath].sha256) throw Error('Stale base edition');
  const held = new Set(), faces = new Set();
  for (const {refs} of selections) {
    for (const [key, set] of [['edge',held],['face',faces]]) for (const [a,b] of refs[key] ?? []) {
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < a || b - a > 1000000)
        throw Error('Invalid review range');
      for (let n = a; n <= b; n++) set.add(n);
    }
  }
  const original = readGlobeOutlines(read);
  const {files:normalized, review} = planVertexNormalization(read);
  function table(kind) {
    return previous.chunks[kind].flatMap(({file}) => {
      const path = root + file, bytes = read(path);
      prior.set(path, bytes);
      return normalized.has(path) ? normalized.get(path) ? JSON.parse(normalized.get(path)) : [] : JSON.parse(bytes);
    });
  }
  const vertices = table('vertex'), runs = table('run'), arcs = table('arc');
  const variants = previous.variants ? JSON.parse(read(root+'variants.json')) : [];
  const blocked = new Set();
  for (const [id,l,r] of arcs) if (held.has(id) || faces.has(l) || faces.has(r)) blocked.add(id);
  const contacts = protectContacts(original, vertices, runs, arcs, variants);
  const result = shareBoundaryRuns(vertices, runs, arcs, variants, blocked, contacts);
  const stats = {normalization:{spellings:review.spellings,duplicates:review.duplicates,checked:review.checked},
    contacts:contacts.size, heldEdges:[...blocked].sort((a,b)=>a-b), ...result.stats, gpu:retirement.retired.length};
  progress('shared', {...stats, heldEdges:blocked.size});
  const files = new Map();
  writeTable('vertex',vertices,manifest,files);
  writeTable('arc',result.arc,manifest,files);
  writeTable('run',result.run,manifest,files);
  if (previous.variants) {
    const path = root+'variants.json', bytes = Buffer.from(JSON.stringify(result.variants));
    prior.set(path, read(path));
    files.set(path, bytes);
    manifest.variants = hash(bytes);
  }
  for (const name of ['decisions','periods']) if (previous[name]) {
    const path = root + name + '.json';
    prior.set(path,read(path));
    files.set(path,prior.get(path));
  }
  for (const {file} of previous.chunks.owner) {
    const path = root + file;
    prior.set(path, read(path));
    files.set(path, prior.get(path));
  }
  delete manifest.renderIndex;
  delete manifest.presentationRecipe;
  delete manifest.chunks.presentation;
  delete manifest.chunks.render;
  delete manifest.outlineRepairs;
  files.set(manifestPath, Buffer.from(JSON.stringify(manifest)));
  const revised = readGlobeOutlines(path => files.get(path));
  const {repairs, summary} = planOutlineAbsorption(original, revised);
  const {held:unresolved, ...outlines} = summary;
  stats.outlines = outlines;
  progress('outlines',outlines);
  if (Object.keys(repairs).length) manifest.outlineRepairs = repairs;
  if (previous.displayCoalescences?.length) {
    manifest.displayCoalescences = rebindPeriods(original, revised, previous.displayCoalescences);
  }

  const previousHash = receipts[manifestPath].sha256;
  const request = {sharedBoundaries:{...stats, affectedReviews:unresolved}};
  const stamp = hash(JSON.stringify([previousHash, request, manifest.chunks, manifest.variants]));
  manifest.history = {format:'territory-delta-v1',base,previous:previousHash,
    lineage:previous.history?.lineage ?? [],numbers:previous.history?.numbers ?? {},
    edits:[{operationId:'share-boundaries-'+stamp,stamp,request}]};
  files.set(manifestPath, Buffer.from(JSON.stringify(manifest)));
  const render = storeFaceIndex(files, prior, analyticBandGrid, undefined, {read, receipts});
  const changed = new Map([...files].filter(([p,b])=>receipts[p]?.sha256!==hash(b)));
  const removalReceipts = new Map();
  const retained = new Set(render.map(s=>s.file));
  for (const {file,sha256} of previous.chunks.render) if (!retained.has(file)) {
    const path = root + file;
    removalReceipts.set(path,{path,sha256});
  }
  for (const path of prior.keys()) if (!files.has(path))
    removalReceipts.set(path,{path,sha256:receipts[path].sha256});
  progress('prepared topology',{stamp,changed:changed.size});
  return {stamp,stats,base,changed,edition:files,prior,receipts,removalReceipts,scope:new Set(review.owners)};
}
