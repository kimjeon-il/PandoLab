import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { decodeHydroIndex, decodeHydroMetadata, decodeHydroPack } from '../../src/data/hydro-pack.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function readHydroEdition(manifest, stored, onEncodedFeature) {
  if (manifest.schema !== 'pandolab-water-shards-v5' || manifest.container?.url !== 'hydro.bin') {
    throw Error('An explicit current Hydro container is required');
  }
  if (stored.length !== manifest.container.bytes || digest(stored) !== manifest.container.sha256) {
    throw Error('Hydro baseline container hash differs');
  }
  const section = spec => {
    const bytes = stored.subarray(spec.offset,spec.offset + spec.bytes);
    if (bytes.length !== spec.bytes || digest(bytes) !== spec.sha256) throw Error('Hydro section hash differs');
    return bytes;
  };
  const metadata = decodeHydroMetadata(gunzipSync(section(manifest.metadata.core)));
  for (const detail of decodeHydroMetadata(gunzipSync(section(manifest.metadata.detail))).values()) {
    Object.assign(metadata.get(detail.fid),detail);
  }
  const { packSpecs } = decodeHydroIndex(gunzipSync(section(manifest.index)));
  const shards = new Map(manifest.shards.map(spec => [spec.id,section(spec)]));
  const existing = [];
  for (const spec of packSpecs.values()) {
    const bytes = shards.get(spec.shard).subarray(spec.offset,spec.offset + spec.length);
    for (const feature of decodeHydroPack(gunzipSync(bytes),spec.id,{ featureMetadata:metadata,stages:manifest.stages,onEncodedFeature })) {
      const meta = metadata.get(feature.properties.__fid);
      existing.push({ metadata:meta,geometry:feature.geometry,widths:feature.properties.stroke_widths.length
        ? feature.properties.stroke_widths : undefined });
    }
  }
  return { manifest, existing };
}

export function packContainer(pack) {
  const layout = structuredClone(pack.layout);
  const parts = [layout.index,layout.metadata.core,layout.metadata.detail,...layout.shards];
  let offset = 0;
  const binary = Buffer.concat(parts.map(part => {
    const bytes = pack.files.get(part.url);
    Object.assign(part,{ url:'hydro.bin',offset });
    offset += bytes.length;
    return bytes;
  }));
  const hash = digest(binary);
  const container = { url:'hydro.bin',bytes:binary.length,sha256:hash,
    format:'byte-concatenated-subresources-v1',
    roles:['index','metadata-core','metadata-detail',...layout.shards.map(shard => 'shard-'+shard.id)] };
  return { layout, binary, container };
}
