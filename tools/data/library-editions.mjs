import {execFileSync} from 'node:child_process';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {archiveStoredResources,decodeLibraryArchiveBytes} from './library-archive.mjs';
import {contentHash} from './library-content.mjs';
import {publicCatalog,libraryTransfers} from './library-remote.mjs';

const repo='kimjeon-il/PandoLab-Data',api='repos/'+repo+'/releases';
const pins=JSON.parse(readFileSync(new URL('../../config/library-releases.json',import.meta.url)));
const channels={main:'9a55729c135810eeb64738fbcc0c53a0dfb396c7','work/active':'0cfdf292e81d042f78f0f4afd8bb98fe949a21b6',reports:'9a55729c135810eeb64738fbcc0c53a0dfb396c7'};
const checked=id=>{if(!/^[0-9a-f]{40}$/.test(id))throw Error('Invalid edition identity');return id;};
const tag=id=>'library-data-'+checked(id);
const json=value=>Buffer.from(JSON.stringify(value));
const env=()=>({...process.env,...(process.env.PANDOLAB_LIBRARY_WRITE_TOKEN?{GH_TOKEN:process.env.PANDOLAB_LIBRARY_WRITE_TOKEN}:{})});
function gh(args,input,maxBuffer=32*1024**2){
  return execFileSync('gh',['api',...args],{env:env(),input,stdio:'pipe',maxBuffer});
}
const request=(path,body,method='POST')=>JSON.parse(gh([api+path,...(body?['-X',method,'--input','-']:[])],body&&json(body)));
const list=path=>JSON.parse(gh([api+path,'--paginate','--slurp'])).flat();
function upload(id,name,data,label=''){
  if(!Number.isSafeInteger(id)||!/^[\w.-]+$/.test(name))throw Error('Invalid upload');
  const script="const parts=[];for await(const b of process.stdin)parts.push(b);const response=await fetch(process.argv[1],{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+process.env.GH_TOKEN,'Content-Type':'application/octet-stream'},body:Buffer.concat(parts),signal:AbortSignal.timeout(900000)});if(!response.ok)throw Error('Upload failed '+response.status);process.stdout.write(await response.text());";
  const url='https://uploads.github.com/'+api+'/'+id+'/assets?name='+name+'&label='+encodeURIComponent(label);
  const auth=env();
  auth.GH_TOKEN||=execFileSync('gh',['auth','token','--hostname','github.com'],{encoding:'utf8'}).trim();
  const asset=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script,url],{input:data,env:auth,stdio:'pipe'}));
  if(asset.state!=='uploaded'||asset.size!==data.length||asset.name!==name||
      contentHash(assetBytes(asset))!==contentHash(data))throw Error('Edition readback failed: '+name);
  return asset;
}
function assetBytes(item){
  if(!Number.isSafeInteger(item.id)||item.size>160*1024**2)throw Error('Invalid edition asset');
  return gh([api+'/assets/'+item.id,'-H','Accept: application/octet-stream'],undefined,item.size+1024);
}
const hub=499295198;
const trialName=/^work\/review-race-(verify-[a-f0-9]{32})$/;
export function reviewChannel(channel,base){
  const scope=trialName.exec(channel)?.[1];
  if(!scope)throw Error('Invalid verification channel');
  const name='library-data-'+scope;
  let item=list('?per_page=100').find(r=>r.tag_name===name);
  if(!item&&base){
    if(edition(checked(base)).draft)throw Error('Unpublished verification baseline');
    item=request('',{tag_name:name,target_commitish:'main',name:base,draft:true,make_latest:'false'});
  }
  if(!item?.draft||base&&item.name!==base)throw Error('Missing or changed verification channel');
  return {id:item.id,base:checked(item.name),ledger:numberLedger({release:item.id,scope})};
}
function destination(channel){
  if(Object.hasOwn(channels,channel))return {id:hub,base:channels[channel]};
  return reviewChannel(channel);
}
function links(channel,id){
  const prefix=channel.replace('/','-')+'-';
  const out=new Map();
  for(const item of list('/'+id+'/assets?per_page=100')){
    if(!item.name.startsWith(prefix))continue;
    if(item.state!=='uploaded')throw Error('Incomplete channel link');
    const parent=checked(item.name.slice(prefix.length)),revision=checked(item.label);
    if(item.digest!=='sha256:'+contentHash(json({channel,parent,revision})))throw Error('Channel link integrity failure');
    out.set(parent,revision);
  }
  return out;
}
export function channelHead(channel){
  const {id,base}=destination(channel),edges=links(channel,id);
  let revision=base;
  while(edges.has(revision)){
    const next=edges.get(revision);
    edges.delete(revision);
    revision=next;
  }
  if(edges.size)throw Error('Disconnected data channel');
  return revision;
}
const cache=new Map();
// A face publication assembles both manifests several times. Keep just the
// inherited bytes read from immutable public releases for this operation.
// A candidate's own draft and published packs must be read independently.
const inheritedReads=new AsyncLocalStorage();
export function withInheritedManifestReads(operation){
  return inheritedReads.run(new Map(),operation);
}
function remember(id,view){
  if(cache.size>=4)cache.delete(cache.keys().next().value);
  cache.set(id,view);
  return view;
}
function readPart(bytes,entry){
  return decodeLibraryArchiveBytes(bytes,entry);
}
function released(tagName,name,start,length){
  if(!/^(?:library-data-[a-z0-9-]+|territory-recovery-[a-f0-9]{64})$/.test(tagName)||!/^[\w.-]+$/.test(name))throw Error('Invalid edition address');
  const range=length===undefined?[]:['--range',start+'-'+(start+length-1)];
  // stdout is a pipe. curl cannot truncate it after a partial transfer,
  // so a retry must use fresh stdout or two responses can be concatenated.
  for(let attempt=0;;attempt++){
    try{
      const bytes=execFileSync('curl',['-fsSL','--proto','=https','--proto-redir','=https',
        '--speed-limit','512','--speed-time','30','--max-time','300',...range,
        'https://github.com/'+repo+'/releases/download/'+tagName+'/'+name+'?download=1&v='+Date.now()],
        {stdio:'pipe',maxBuffer:(length??128*1024**2)+1024});
      libraryTransfers.publish({tag:tagName,id:name,start,bytes:bytes.length});
      return bytes;
    }catch(error){
      if(attempt>=2||![6,7,18,22,28,35,52,55,56,92].includes(error.status))throw error;
    }
  }
}
// Recovery releases never participate in destination(), channel links or map pointers.
export function recoveryPack(source,object){
  if(!/^[a-f0-9]{64}$/.test(object))throw Error('Invalid recovery object');
  const bytes=released(source==='recovery'?'territory-recovery-'+object:tag(source),object);
  if(contentHash(bytes)!==object)throw Error('Recovery object digest mismatch');
  return bytes;
}
export function* pendingRecoveryPacks(known){
  for(const item of list('?per_page=100')){
    const object=/^territory-recovery-([0-9a-f]{64})$/.exec(item.tag_name)?.[1];
    if(!object||item.draft||!item.prerelease||known.has(object))continue;
    const index=JSON.parse(released(item.tag_name,'blocks.json'));
    if(index.schema!=='territory-recovery-v1'||index.object!==object||!Array.isArray(index.blocks))
      throw Error('Invalid recovery index');
    yield {rows:index.blocks.map(row=>({...row,object,source:'recovery'})),bytes:recoveryPack('recovery',object)};
  }
}
// Use a separate prerelease per immutable pack. A crashed upload can only
// leave a private draft. Never advance an edition link or an app pin here.
export function recoveryPublisher(){
  const target=JSON.parse(gh(['repos/'+repo]));
  if(target.full_name!==repo||target.visibility!=='public'||!target.permissions?.push)
    throw Error('Public recovery repository write permission unavailable');
  const releases=new Map(list('?per_page=100').filter(r=>r.tag_name.startsWith('territory-recovery-'))
    .map(r=>[r.tag_name,r]));
  return (bytes,rows,stillInactive)=>{
    const object=contentHash(bytes),tagName='territory-recovery-'+object;
    const index=json({schema:'territory-recovery-v1',object,
      blocks:rows.map(({sha,size,offset,length,encoding})=>({sha,size,offset,length,encoding}))});
    const title='Territory recovery '+object;
    if(!stillInactive())return;
    const release=releases.get(tagName)??request('',{tag_name:tagName,target_commitish:'main',
      name:title,prerelease:true,draft:true,make_latest:'false'});
    const expected=new Map([[object,bytes],['blocks.json',index]]);
    if(release.tag_name!==tagName||release.name!==title||!release.prerelease||release.body||
       release.assets.some(a=>!expected.has(a.name)))throw Error('Conflicting recovery release');
    for(const [name,data] of expected){
      const prior=release.assets.find(a=>a.name===name);
      if(prior){
        if(prior.state!=='uploaded'||!assetBytes(prior).equals(data))throw Error('Conflicting recovery asset');
      }else{
        if(!release.draft)throw Error('Incomplete public recovery release');
        upload(release.id,name,data);
      }
    }
    if(release.draft){
      if(!stillInactive())return;
      request('/'+release.id,{draft:false,prerelease:true,make_latest:'false'},'PATCH');
    }
    if(!released(tagName,'blocks.json').equals(index))throw Error('Recovery index readback failed');
    return recoveryPack('recovery',object);
  };
}
const worldManifest='assets/data/territories/faces/world/manifest.json';
const worldIndex='assets/data/territories/index.json';
const segmented=path=>path===worldManifest||path===worldIndex;
// Content-defined boundaries re-synchronize after insertion or removal.
// Hash the original bytes: no JSON parsing, canonicalization or coordinate rewrite.
const gear=Uint32Array.from({length:256},(_,i)=>parseInt(contentHash(Buffer.from([i])).slice(0,8),16));
const blockOffsets=new WeakMap();
// Only the low 16 bits decide a boundary. At the first eligible byte
// all contributions from earlier than 16 positions have shifted out.
function blockEnd(bytes,start){
  const limit=Math.min(start+262144,bytes.length);
  let state=0;
  for(let i=start+32768-16;i<limit;i++){
    state=(state<<1)+gear[bytes[i]]|0;
    if(!(state&65535)&&i>=start+32768-1)return i+1;
  }
  return limit;
}
export function* manifestBlocks(bytes,digest=contentHash(bytes)){
  const prior=blockOffsets.get(bytes);
  if(prior?.digest===digest){
    for(const row of prior.rows)yield {...row,body:bytes.subarray(row.start,row.start+row.bytes)};
    return;
  }
  const rows=[];
  let start=0;
  while(start<bytes.length){
    const end=blockEnd(bytes,start),body=bytes.subarray(start,end);
    const row={start,sha256:contentHash(body),bytes:end-start};
    rows.push(row);
    yield {...row,body};
    start=end;
  }
  blockOffsets.set(bytes,{digest,rows});
}
function inherit(entry,revision){
  if(!entry.blocks)return {...entry,edition:entry.edition||revision};
  return {...entry,blocks:entry.blocks.map(b=>b.original||b.origin?b:{...b,origin:revision})};
}
function planManifest(parent,prior,path,body,pack,readPrior,sha256){
  const available=new Map(),entry=parent.index?.files[path];
  if(prior?.blocks){
    for(const b of prior.blocks)available.set(b.sha256,b);
  }else if(entry){
    const original=readPrior?readPrior(path):parent.decode(entry);
    if(original.length!==entry.bytes||contentHash(original)!==entry.sha256)throw Error('Invalid prior world manifest');
    for(const {start,sha256,bytes} of manifestBlocks(original,entry.sha256))
      available.set(sha256,{original:parent.revision,start,sha256,bytes});
  }
  const blocks=[];
  for(const chunk of manifestBlocks(body,sha256)){
    if(!available.has(chunk.sha256))available.set(chunk.sha256,pack(chunk.body));
    blocks.push(available.get(chunk.sha256));
  }
  return {blocks,bytes:body.length,sha256};
}

export function assembleManifest(spec,original,part){
  if(!Number.isSafeInteger(spec.bytes)||spec.bytes<1||spec.bytes>128*1024**2||!spec.blocks.length||spec.blocks.length>4096)
    throw Error('Invalid manifest layout');
  const bytes=Buffer.allocUnsafe(spec.bytes);
  let cursor=0;
  for(const b of spec.blocks){
    if(!Number.isSafeInteger(b.bytes)||b.bytes<1||cursor+b.bytes>bytes.length)throw Error('Invalid manifest span');
    if(b.original&&(!Number.isSafeInteger(b.start)||b.start<0))throw Error('Invalid manifest offset');
    const raw=b.original?original(b.original).subarray(b.start,b.start+b.bytes):part(b);
    if(raw.length!==b.bytes||contentHash(raw)!==b.sha256)throw Error('Corrupt manifest block');
    raw.copy(bytes,cursor);cursor+=raw.length;
  }
  if(cursor!==spec.bytes||contentHash(bytes)!==spec.sha256)throw Error('World manifest integrity failure');
  return bytes;
}

export function edition(revision){
  checked(revision);
  if(cache.has(revision))return cache.get(revision);
  if(Object.hasOwn(pins,revision)){
    const pin=pins[revision],catalog=pin.edition?edition(pin.edition):publicCatalog({...pin,revision});
    const data=catalog.read('archive/index.json');
    if(contentHash(data)!==pin.index)throw Error('Incorrect release index');
    return remember(revision,{...catalog,revision,index:JSON.parse(data)});
  }
  const name=tag(revision);
  let packed,draft;
  try{packed=released(name,'edition.json.gz');}
  catch(error){
    draft=list('?per_page=100').find(r=>r.draft&&r.tag_name===name);
    if(!draft)throw error;
    packed=assetBytes(draft.assets.find(a=>a.name==='edition.json.gz'));
  }
  return remember(revision,editionView(revision,packed,draft));
}

// Read each selected release pack consecutively. Traversing a mixed list
// in map order can evict a pack before its next member and fetch it again.
export function decodeEditionEntries(view,entries){
  const stored=new Map();
  for(const entry of entries.values())
    for(const part of archiveStoredResources(entry))stored.set(part.stored,null);
  function visit(source,paths){
    const inherited=new Map(),packs=new Map();
    for(const path of paths){
      const local=source.locations?.[path];
      const parent=source.locations?(local?local.edition:source.base):null;
      const groups=parent?inherited:packs;
      const key=parent??(source.locations?local?.object:source.location(path).object);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(path);
    }
    for(const members of packs.values()){
      if(!source.locations&&members.length>=16)source.prefetch(members);
      for(const path of members)stored.set(path,source.read(path));
    }
    for(const [revision,members] of inherited){
      if(revision===source.revision)throw Error('Invalid self-referencing edition');
      visit(edition(revision),members);
    }
  }
  visit(view,stored.keys());
  const readStored=path=>stored.get(path);
  const decoded=new Map();
  for(const [path,entry] of entries)
    decoded.set(path,decodeLibraryArchiveBytes(readStored(entry.stored),entry,{readStored}));
  return decoded;
}

// Local sealed packs are available before upload. Never cache them as remote.
export function preparedEditionView({revision,packed,batches}){
  return editionView(revision,packed,undefined,batches);
}
function editionView(revision,packed,draft,batches){
  const name=tag(revision);
  const meta=editionDescriptor(revision,packed);
  const {index,parent,base,locations}=meta;
  const packs=new Map();
  function prefetch(paths){
    const inherited=new Map();
    for(const path of paths){
      const source=locations[path]?locations[path].edition:base;
      if(!source||source===revision)continue;
      if(!inherited.has(source))inherited.set(source,[]);
      inherited.get(source).push(path);
    }
    for(const [source,items]of inherited)edition(source).prefetch?.(items);
  }
  function packedPart(e){
    if(!packs.has(e.object)){
      const bytes=batches?batches.get(e.object):draft?assetBytes(draft.assets.find(a=>a.name===e.object)):released(name,e.object);
      if(contentHash(bytes)!==e.object)throw Error('Invalid edition pack digest');
      if(packs.size>=4)packs.delete(packs.keys().next().value);
      packs.set(e.object,bytes);
    }
    const p=packs.get(e.object).subarray(e.offset,e.offset+e.length);
    return readPart(p,e);
  }
  const read=path=>{
    if(path==='archive/index.json')return json(index);
    if(!Object.hasOwn(locations,path))return edition(base).read(path);
    const e=locations[path],source=e.edition||revision;
    if(source!==revision)return edition(source).read(path);
    if(!e.blocks)return packedPart(e);
    if(!segmented(path))throw Error('Unexpected segmented asset');
    const originals=new Map(),sources=new Map(),reuse=inheritedReads.getStore();
    return assembleManifest(e,id=>{
      if(!originals.has(id)){
        if(id===revision||originals.size)throw Error('Unexpected manifest baseline');
        const key=JSON.stringify([path,id]);
        if(reuse?.has(key)){
          originals.set(id,reuse.get(key));
          return originals.get(id);
        }
        const prior=edition(id);
        if(prior.locations?.[path]?.blocks)throw Error('Nested manifest baseline');
        originals.set(id,prior.decode(prior.index.files[path]));
        if(!prior.draft)reuse?.set(key,originals.get(id));
      }
      return originals.get(id);
    },b=>{
      if(!b.origin)return packedPart(b);
      const key=reuse&&JSON.stringify([path,b.origin,b.object,b.offset,b.length,b.encoding,b.sha256,b.bytes]);
      if(reuse?.has(key))return reuse.get(key);
      if(!sources.has(b.origin))sources.set(b.origin,edition(b.origin));
      const source=sources.get(b.origin),raw=source.packedPart(b);
      // Do not pin a whole pack through a slice. assembleManifest verifies
      // each block and the complete assembled file even on reuse.
      if(reuse&&!source.draft)reuse.set(key,Buffer.from(raw));
      return raw;
    });
  };
  function location(path){
    if(!Object.hasOwn(locations,path))return edition(base).location(path);
    const e=locations[path];
    if(e.edition)return edition(e.edition).location(path);
    if(draft||batches)throw Error('A draft has no public transport');
    if(e.blocks){
      const original=e.blocks.find(b=>b.original)?.original;
      let baseline;
      if(original){
        const prior=edition(original),entry=prior.index.files[path];
        if(entry.encoding!=='identity')throw Error('Unexpected manifest archive encoding');
        baseline=prior.location(entry.stored);
      }
      return {...e,baseline,blocks:e.blocks.map(b=>b.original?b:{...b,tag:b.origin?tag(b.origin):name})};
    }
    return {...e,tag:name};
  }
  return {revision,parent,base,locations,index,read,packedPart,prefetch,location,draft,packed,reviewRecords:meta.reviewRecords,
    decode:entry=>decodeLibraryArchiveBytes(read(entry.stored),entry,{readStored:read})};
}

// Inherit verified locations, never copy unchanged bodies into another release.
export function planEdition(parent,index,resources,reviewRecords=[],readPrior){
  const locations=Object.create(null),needed=new Set();
  for(const entry of Object.values(index.files))for(const item of archiveStoredResources(entry))needed.add(item.stored);
  for(const [path,e] of Object.entries(parent.locations||{})){
    if(needed.has(path))locations[path]=inherit(e,parent.revision);
  }
  const batches=new Map();
  let parts=[],entries=[],size=0;
  const flush=()=>{
    if(!entries.length)return;
    const data=Buffer.concat(parts),object=contentHash(data);
    batches.set(object,data);
    for(const entry of entries)entry.object=object;
    parts=[];entries=[];size=0;
  };
  function pack(body){
    const gzip=gzipSync(body,{level:3}),bytes=gzip.length<body.length?gzip:body;
    if(size+bytes.length>32*1024**2)flush();
    const entry={sha256:contentHash(body),bytes:body.length,encoding:bytes===body?'identity':'gzip',offset:size,length:bytes.length};
    entries.push(entry);parts.push(bytes);size+=bytes.length;
    return entry;
  }
  for(const path of [...resources.keys()].sort()){
    if(!needed.has(path))throw Error('Unreferenced edition resource: '+path);
    const body=resources.get(path);
    if(!Buffer.isBuffer(body)||body.length>128*1024**2)throw Error('Invalid edition resource: '+path);
    const existing=locations[path],sha256=contentHash(body);
    if(existing?.bytes===body.length&&existing.sha256===sha256)continue;
    locations[path]=segmented(path)&&index.files[path]?.encoding==='identity'?
      planManifest(parent,existing,path,body,pack,readPrior,sha256):pack(body);
  }
  flush();
  const manifest={schema:'pando-edition-v1',parent:parent.revision,base:parent.base||parent.revision,locations,index,reviewRecords};
  const packed=gzipSync(json(manifest));
  return {revision:contentHash(packed).slice(0,40),packed,batches,locations};
}

export function editionDescriptor(revision,packed){
  if(!Buffer.isBuffer(packed)||contentHash(packed).slice(0,40)!==checked(revision))throw Error('Edition descriptor hash mismatch');
  const meta=JSON.parse(gunzipSync(packed,{maxOutputLength:128*1024**2}));
  if(meta.schema!=='pando-edition-v1')throw Error('Unknown edition schema');
  return meta;
}

// A workbench process can exit after sealing an edition. Validate every pack
// against the immutable descriptor before making any remote change on restart.
export function verifyPreparedEdition({revision,packed,batches},parent,channel){
  const meta=editionDescriptor(revision,packed);
  if(meta.parent!==checked(parent)||channel!=='work/active'&&!trialName.test(channel)||
      meta.index.verification!==(channel==='work/active'?undefined:channel))
    throw Error('Incorrect prepared edition parent or channel');
  const expected=new Set();
  for(const entry of Object.values(meta.locations)){
    if(entry.edition)continue;
    for(const b of entry.blocks??[entry])if(!b.original&&!b.origin)expected.add(b.object);
  }
  if(batches.size!==expected.size)throw Error('Unexpected prepared edition packs');
  for(const key of expected){
    const bytes=batches.get(key);
    if(!Buffer.isBuffer(bytes)||contentHash(bytes)!==key)throw Error('Invalid prepared edition pack');
  }
  return meta;
}

export function storeEdition(parent,index,resources,reviewRecords=[],readPrior){
  return uploadEdition(planEdition(parent,index,resources,reviewRecords,readPrior));
}

export function uploadEdition({revision,packed,batches}){
  const name=tag(revision);
  const release=list('?per_page=100').find(r=>r.tag_name===name)||
    request('',{tag_name:name,target_commitish:'main',name:'Library edition '+revision,draft:true,make_latest:'false'});
  const put=(name,data)=>{
    const item=release.assets.find(a=>a.name===name);
    if(item){
      if(item.state!=='uploaded'||contentHash(assetBytes(item))!==contentHash(data))throw Error('Incomplete prior edition asset: '+name);
    }else{
      if(!release.draft)throw Error('Cannot change a published edition');
      upload(release.id,name,data);
    }
  };
  for(const [key,value] of batches)put(key,value);
  put('edition.json.gz',packed);
  cache.delete(revision);
  return revision;
}

export function publishEdition(channel,parent,revision){
  const head=channelHead(channel);
  if(head===revision)return revision;
  if(head!==parent)throw Object.assign(Error('PANDO_RETRY_HEAD'),{remoteRevision:head});
  const view=edition(revision);
  if(view.parent!==parent)throw Error('Edition does not directly follow the selected channel');
  const target=destination(channel);
  if(target.id!==hub){
    if(!view.draft||view.index.verification!==channel)throw Error('Expected a dedicated verification draft');
  }else if(view.index.verification||edition(parent).draft)throw Error('Cannot publish an edition based on an unpublished draft');
  if(target.id===hub&&view.draft){
    request('/'+view.draft.id,{draft:false,make_latest:'false'},'PATCH');
    cache.delete(revision);
    if(edition(revision).draft)throw Error('Edition is not public');
  }
  const name=channel.replace('/','-')+'-'+parent;
  try{upload(target.id,name,json({channel,parent,revision}),revision);}
  catch(error){
    const actual=channelHead(channel);
    if(actual!==revision)throw Object.assign(error,{remoteRevision:actual});
  }
  if(channelHead(channel)!==revision)throw Error('Publication link readback failed');
  return revision;
}

export function requireAncestor(base,revision){
  const seen=new Set();
  while(revision!==base){
    if(!revision||seen.has(revision))throw Error('Unexpected edition baseline');
    seen.add(revision);
    revision=edition(revision).parent;
  }
}

// Map objects are immutable. A unique generation name arbitrates pointer updates.
export function mapReleaseStore(){
  function head(){
    const items=list('/'+hub+'/assets?per_page=100').filter(item=>/^map-pointer-[1-9][0-9]*$/.test(item.name));
    const latest=items.sort((a,b)=>Number(b.name.slice(12))-Number(a.name.slice(12)))[0];
    if(!latest)return null;
    const body=assetBytes(latest),pointer=JSON.parse(body);
    if(latest.digest!=='sha256:'+contentHash(body)||latest.name!=='map-pointer-'+pointer.generation)throw Error('Invalid map pointer');
    return {commit:pointer.release,pointer};
  }
  function send(parent,files){
    if(files.has('current.json')){
      const body=files.get('current.json'),pointer=JSON.parse(body),current=head();
      if(current?.commit!==parent||pointer.generation!==(current?.pointer.generation??0)+1)throw Error('Map publication advanced');
      upload(hub,'map-pointer-'+pointer.generation,body,body.toString('utf8'));
      return pointer.release;
    }
    const keys=[...files].map(([key,value])=>[key,contentHash(value)]);
    const id=contentHash(json([parent,keys])).slice(0,40);
    for(const [key,body] of files){
      if(!/^(objects\/[a-f0-9]{64}|map\.json)$/.test(key))throw Error('Invalid map path');
      const name=id+'-'+key.replace('objects/','');
      try{upload(hub,name,body);}
      catch(error){
        const existing=list('/'+hub+'/assets?per_page=100').find(item=>item.name===name);
        if(!existing||!assetBytes(existing).equals(body))throw error;
      }
    }
    return id;
  }
  return {head,send};
}

// An immutable asset name arbitrates the next generation. Labels are hints
// only: validate every link against the remote digest before trusting its end.
export function numberLedger({release=hub,scope='world'}={}){
 if(!Number.isSafeInteger(release)||release<1||!(release===hub?scope==='world':/^verify-[a-f0-9]{32}$/.test(scope)))throw Error('Invalid number ledger');
 const prefix='territory-numbers-'+scope+'-';
 function read(){
  const rows=list('/'+release+'/assets?per_page=100').filter(a=>a.name.startsWith(prefix))
   .sort((a,b)=>Number(a.name.slice(prefix.length))-Number(b.name.slice(prefix.length)));
  let last={generation:0,face:0,edge:0};
  const grants=[];
  for(const item of rows){
   const row=JSON.parse(item.label),data=json(row);
   if(item.state!=='uploaded'||item.digest!=='sha256:'+contentHash(data)||row.scope!==scope||
     row.generation!==last.generation+1||item.name!==prefix+row.generation||
     !['face','edge'].every(k=>Number.isSafeInteger(row[k])&&row[k]>last[k]&&row[k]-last[k]>=row.size)||
     !Number.isSafeInteger(row.size)||row.size<1)throw Error('Invalid territory number ledger');
   grants.push(row);last=row;
  }
  return {last,grants};
 }
 function claim(request,floor,size=100000){
  if(!/^[a-f0-9-]{36}$/.test(request)||!Number.isSafeInteger(size)||size<1)throw Error('Invalid grant request');
  for(let retry=0;retry<8;retry++){
   const {last,grants}=read(),existing=grants.find(r=>r.request===request);
   if(existing)return existing;
   const row={scope,request,generation:last.generation+1,size};
   for(const k of ['face','edge']){
    row[k]=Math.max(last[k],floor[k])+size;
    if(!Number.isSafeInteger(row[k])||row[k]<=last[k])throw Error('Invalid number ceiling');
   }
   const body=json(row);
   try{upload(release,prefix+row.generation,body,body.toString('utf8'));return row;}
   catch(error){
    const check=read().grants[row.generation-1];
    if(!check)throw error;
    if(check.request===request)return check;
   }
  }
  throw Error('Territory reservation contention');
 }
 return {read,claim};
}
