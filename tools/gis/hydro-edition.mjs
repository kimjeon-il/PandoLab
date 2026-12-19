import { createHash } from 'node:crypto';
import {encodePolygonBlock} from '../../src/data/polygon-coordinate-block.js';
import {packLibraryGzip} from '../data/library-archive.mjs';
import {isDeepStrictEqual} from 'node:util';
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

// Only the lake payload changes. Preserve every identifier, tile membership,
// stage, bounds, and non-coordinate byte of each feature.
export function indexLakeCoordinates(manifest,stored) {
  const originals=new Map();
  const {existing}=readHydroEdition(manifest,stored,(id,logical,b)=>originals.set(id,b));
  const byId=new Map(existing.map(row=>[row.metadata.fid,row]));
  const next=structuredClone(manifest);
  const section=spec=>stored.subarray(spec.offset,spec.offset+spec.bytes);
  const index=gunzipSync(section(manifest.index));
  const {packSpecs}=decodeHydroIndex(index);
  const shards=new Map(next.shards.map(s=>[s.id,[]]));
  const metadata=decodeHydroMetadata(gunzipSync(section(next.metadata.core)));
  let cursor=index.length-packSpecs.size*15,largest=0;
  const offsets=new Map();
  for(const pack of packSpecs.values()){
    const source=section(manifest.shards.find(s=>s.id===pack.shard));
    const decoded=gunzipSync(source.subarray(pack.offset,pack.offset+pack.length));
    const parts=[decoded.subarray(0,12)];
    decodeHydroPack(decoded,pack.id,{featureMetadata:metadata,stages:next.stages,onEncodedFeature(id,logical,record){
      const row=byId.get(id);
      if(!row||!record.equals(originals.get(id))||row.metadata.category!=='lake'||record.readUInt32LE(40)!==0)
        throw Error('Unexpected lake feature '+id);
      const header=Buffer.from(record.subarray(0,44)),geometry=encodePolygonBlock(row.geometry,true);
      header[10]=5;
      header.writeUInt32LE(geometry.length,36);
      parts.push(header,geometry);
    }});
    const bytes=packLibraryGzip(Buffer.concat(parts)),offset=offsets.get(pack.shard)??0;
    if(index.readUInt32LE(cursor)!==pack.id)throw Error('Inconsistent lake pack order');
    index.writeUInt32LE(offset,cursor+6);index.writeUInt32LE(bytes.length,cursor+10);cursor+=15;
    offsets.set(pack.shard,offset+bytes.length);
    largest=Math.max(largest,bytes.length);
    shards.get(pack.shard).push(bytes);
  }
  const segments=[next.index,next.metadata.core,next.metadata.detail,...next.shards];
  const outputs=[packLibraryGzip(index),section(manifest.metadata.core),section(manifest.metadata.detail),
    ...next.shards.map(s=>Buffer.concat(shards.get(s.id)))];
  let offset=0;
  outputs.forEach((bytes,i)=>{
    Object.assign(segments[i],{bytes:bytes.length,offset,sha256:digest(bytes)});
    offset+=bytes.length;
  });
  const binary=Buffer.concat(outputs);
  Object.assign(next.container,{bytes:binary.length,sha256:digest(binary)});
  Object.assign(next.stats,{compressedBytes:binary.length,largestPackBytes:largest});
  next.cache.name='pandolab-water-v'+next.version+'-'+next.container.sha256.slice(0,12);
  next.format.lakeGeometry='polygon-block-v1';
  if(!isDeepStrictEqual(readHydroEdition(next,binary).existing,existing))throw Error('Lake conversion changed features');
  return {manifest:next,binary};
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
