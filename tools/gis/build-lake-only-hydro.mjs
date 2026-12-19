import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildHydroPack } from './hydro-pack-layout.mjs';
import { packContainer, readHydroEdition } from './hydro-edition.mjs';

const LAKE_BASE_VERSION = '0.14.4';
export const LAKE_ONLY_HYDRO_VERSION = '0.14.5';

export async function buildLakeOnlyHydroEdition({ manifest, binary }, options = {}) {
  if (manifest.version !== LAKE_BASE_VERSION)
    throw Error('The reviewed mixed Hydro edition is required as input');
  const encoded = new Map();
  const { existing } = readHydroEdition(manifest, binary, (fid, logicalFid, feature) => {
    if (encoded.has(fid)) throw Error('Duplicate encoded Hydro feature');
    encoded.set(fid, { fid, logicalFid, feature });
  });
  const lakes = existing.filter(row => row.metadata.category === 'lake');
  const layers = manifest.layers.filter(row => row.category === 'lake');
  if (!lakes.length || lakes.length !== manifest.stats.categoryCounts.lake || !layers.length)
    throw Error('The input lake records or layers are incomplete');
  const pack = await buildHydroPack({ features: lakes, encoded: lakes.map(row => encoded.get(row.metadata.fid)),
    changedFeatureIds: [] }, { gzip: async inputs => inputs.map(bytes => gzipSync(bytes, { level: 9 })),
      ...options, metadataFloatFields: true });
  const { layout, binary: packed, container } = packContainer(pack);
  const version = LAKE_ONLY_HYDRO_VERSION;
  return { binary: packed, manifest: {
    version, schema: manifest.schema, crs: manifest.crs,
    dataset: 'PandoLab reviewed lakes', coordinatePolicy: 'Preserve original encoded lake features',
    selection: { lakes: manifest.selection.lakes },
    stages: manifest.stages, format: manifest.format,
    index: layout.index, metadata: layout.metadata, shards: layout.shards,
    cache: { ...manifest.cache, name: 'pandolab-water-v' + version + '-' + container.sha256.slice(0, 16) },
    layers, stats: pack.stats, sources: {
      naturalEarthLakes: manifest.sources.naturalEarthLakes,
      reviewedLakeUpdates: manifest.sources.reviewedLakeUpdates,
      lakeOnlyBase: { version: manifest.version, sha256: manifest.container.sha256 },
    },
    container, lakeDisplayMinZoom: manifest.lakeDisplayMinZoom,
  } };
}


if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || process.argv.length !== 4)
    throw Error('Usage: build-lake-only-hydro.mjs INPUT_MANIFEST NEW_OUTPUT_DIRECTORY');
  const manifestPath = resolve(input), outputPath = resolve(output);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const binary = await readFile(resolve(dirname(manifestPath), 'hydro.bin'));
  const next = await buildLakeOnlyHydroEdition({ manifest, binary });
  await mkdir(outputPath, { recursive: false });
  await writeFile(resolve(outputPath, 'hydro.bin'), next.binary, { flag: 'wx' });
  await writeFile(resolve(outputPath, 'manifest.json'), JSON.stringify(next.manifest, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(next.manifest.stats));
}
