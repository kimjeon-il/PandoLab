import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {globeCatalogPackGroups, globePackLimits}
  from '../../src/rendering/globe-catalog-packs.js';

export function buildGlobeCatalogPacks(territorial, physical, assets) {
  return buildPacks(globeCatalogPackGroups(territorial,physical),assets,globePackLimits.catalog);
}

// Catalog pages are small and already compressed. Sort their coarse packets
// by a 3-D Morton key so neighboring cells share a transfer even for sparse
// pages. Shared historical chunks can span multiple versions, so group
// them by the first and last views that actually use the packet.
function locality(bounds){
  const xyz=bounds.slice(0,3).map((lo,i)=>Math.min(255,Math.max(0,Math.floor((lo+bounds[i+3]+2)*64))));
  let key=0;
  for(let bit=7;bit>=0;bit--)for(const n of xyz)key=2*key+((n>>bit)&1);
  return key;
}
export function withGlobeMeshPacks(directory,assets,views,baseCount,reserveMeshPack){
  const spans={historicalCountries:new Map(),historicalBorders:new Map()};
  function include(map,id,i){
    if(!map.has(id))map.set(id,{first:i,last:i});
    else map.get(id).last=i;
  }
  views?.forEach(({slots,borders},i)=>{
    for(const slot of slots)if(slot>=baseCount)include(spans.historicalCountries,slot-baseCount,i);
    for(const id of borders)include(spans.historicalBorders,id,i);
  });
  const packets=new Map();
  for(const page of directory.pages){
    if(!page.kind&&page.lod!==0)continue;
    const {entries}=JSON.parse(gunzipSync(assets.get(page.spec.url)));
    for(const {row,value,index} of entries){
      const span=page.kind?spans[page.kind].get(index):{first:0,last:0};
      if(!span)continue;
      for(const chunk of row?[row]:value.countryChunks??value.chunks){
        const {spec,lod,bounds}=chunk;
        if(lod!==0||spec.compressedBytes>globePackLimits.mesh.bytes/2)continue;
        const prior=packets.get(spec.sha256);
        if(prior){
          prior.first=Math.min(prior.first,span.first);
          prior.last=Math.max(prior.last,span.last);
        }else packets.set(spec.sha256,{spec,count:1,...span,cell:locality(bounds),
          family:page.kind??page.role+':'+page.minZoom});
      }
    }
  }
  const groups=new Map(),strokes=[];
  for(const packet of packets.values()){
    const {family,first,last}=packet;
    if(family==='historicalBorders'){strokes.push(packet);continue;}
    const key=family+':'+first+':'+last;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(packet);
  }
  // Small, long-lived countries often differ by one historical view. Pack
  // only overlapping lifetimes; don't widen the transfer for large meshes.
  const ordered=[],small=[];
  for(const group of groups.values()){
    group.sort((a,b)=>a.cell-b.cell);
    if(views&&group.reduce((n,p)=>n+p.spec.compressedBytes,0)<=48*1024)small.push(group);
    else ordered.push(group);
  }
  small.sort((a,b)=>a[0].first-b[0].first||a[0].last-b[0].last);
  let batch,through=-1;
  for(const group of small){
    const {first,last}=group[0];
    if(first>through){
      batch=[];
      ordered.push(batch);
      through=last;
    }
    through=Math.min(through,last);
    batch.push(...group);
  }
  const limits=views?{...globePackLimits.mesh,bytes:352*1024}:globePackLimits.mesh;
  const meshPacks=buildPacks(ordered,assets,limits,reserveMeshPack);
  if(views){
    strokes.sort((a,b)=>a.first-b.first||a.cell-b.cell);
    meshPacks.push(...buildPacks([strokes],assets,{...limits,bytes:128*1024},reserveMeshPack));
    // Pages already partition the versions by region. Batch the small
    // descriptors independently so a date need not wait for dozens of RTTs.
    const pages=['historicalCountries','historicalBorders'].map(kind=>directory.pages
      .filter(page=>page.kind===kind).map(({spec})=>({spec,count:1})));
    meshPacks.push(...buildPacks(pages,assets,{...limits,bytes:96*1024},reserveMeshPack));
    // Dated physical directories are absent from the startup catalog packs.
    // Reuse identical page groups across dates without duplicating descriptors.
    const unique=new Map();
    for(const context of directory.physicalContexts??[]){
      for(const page of context.catalog.pages)if(page.lod===0)
        unique.set(page.spec.sha256,{spec:page.spec,count:1});
    }
    meshPacks.push(...buildPacks([[...unique.values()]],assets,{...limits,bytes:32*1024},reserveMeshPack));
  }
  return meshPacks.length?{...directory,meshPacks}:directory;
}

// Concatenate compressed assets without changing any payload or individual URL.
function buildPacks(groups, assets, limits, reserve) {
  const packs = [];
  for (const group of groups) {
    let pages = [], bytes = 0, rows = 0;
    const flush = () => {
      if (pages.length > 1 && (!reserve || reserve(bytes))) {
        const stored = Buffer.concat(pages.map(({spec}) => assets.get(spec.url)), bytes);
        const sha256 = createHash('sha256').update(stored).digest('hex');
        const url = limits.path(sha256);
        assets.set(url, stored);
        packs.push({url, sha256, encoding: 'identity', compressedBytes: bytes, decodedBytes: bytes,
          ...(limits.path===globePackLimits.mesh.path?{sizes:pages.map(({spec})=>spec.compressedBytes)}:{}),
          members: pages.map(({spec}) => spec.sha256)});
      }
      pages = [];
      bytes = 0;
      rows = 0;
    };
    for (const page of group) {
      const size = page.spec.compressedBytes;
      if (bytes + size > limits.bytes || rows + page.count > limits.rows) flush();
      if (size > limits.bytes || page.count > limits.rows) continue;
      pages.push(page);
      bytes += size;
      rows += page.count;
    }
    flush();
  }
  return packs;
}
