import {createHash} from 'node:crypto';
import {gzipMapRecord} from './map-record-gzip.mjs';
import {validateBuiltinReadIndex} from '../../src/data/builtin-country-files.js';

import {builtinNormalizedRead} from '../../src/data/builtin-country-identity.js';

// Keep the dated policy in PLT1. Image bytes are an independent immutable
// transfer, verified and decoded only by a visible image consumer.
export function packFlagProperty(value,emit,reuse){
  if(value.policy!=='embedded')return value;
  const url=value.embeddedDataUrl;
  if(typeof url!=='string'||!url.trim()||url.startsWith('pandolab-flag:'))throw Error('Invalid embedded flag');
  if(!url.startsWith('data:image/'))return value;
  const raw=Buffer.from(url);
  const bytes=gzipMapRecord(raw,6,reuse,'core-read-gzip');
  const digest=createHash('sha256').update(bytes).digest('hex');
  emit('assets/data/core-read/flags/'+digest+'.bin.gz',bytes);
  return {...value,embeddedDataUrl:'pandolab-flag:'+digest+'/'+bytes.length+'/'+raw.length};
}

// PLT1. Concatenation order is part of the verified release. No cursor,
// session ID, view state or native pointer belongs to these immutable parts.
export function buildCoreReadPackets(index,catalogSha256,emit,reuse) {
  const {identities,records}=builtinNormalizedRead(index,validateBuiltinReadIndex(index));
  const parts=[];
  function flush(chunks) {
    const raw=Buffer.concat(chunks);
    const bytes=gzipMapRecord(raw,1,reuse,'core-read-gzip');
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const url='assets/data/core-read/'+sha256+'.bin.gz';
    emit(url,bytes);
    parts.push({url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length});
  }
  let chunks=[Buffer.from('PLT1')];
  function word(value) {
    if (!Number.isSafeInteger(value)||value<0||value>0xffffffff)throw Error('Invalid timeline integer');
    const buffer=Buffer.allocUnsafe(4);
    buffer.writeUInt32LE(value);chunks.push(buffer);
  }
  function text(value) {
    if(typeof value!=='string'||!value.isWellFormed())throw Error('Invalid timeline text');
    const bytes=Buffer.from(value);word(bytes.length);chunks.push(bytes);
  }
  function table(rows,extra) {
    word(rows.length);
    for(const row of rows) {
      text(row.id);text(row.objectRef.domain);text(row.objectRef.id);
      for(const date of [row.validFrom,row.validTo]){
        if(date==='')throw Error('Empty timeline endpoint');
        text(date??'');
      }
      extra(row);
    }
  }
  word(records.schemaVersion);
  table(records.lifetimes,()=>{});
  table(records.geometryBindings,row=>{
    text(row.geometryRef.id);word(row.geometryRef.version);
    text(JSON.stringify(row.rendering??{}));
  });
  table(records.parentRelations,row=>{text(row.parentId);text(row.coverageMode);});
  flush(chunks);chunks=[];
  table(records.propertyBindings,row=>{
    text(row.property);
    text(JSON.stringify(row.property==='flag'?packFlagProperty(row.value,emit,reuse):row.value));
  });
  flush(chunks);
  const header={...index.template,geometries:[],
    geometryResources:index.geometryAssets.map(({id,version,type,contentSha256,decodedBytes})=>
      ({id,version,type,contentSha256,decodedBytes})),
    territorialEntities:identities.map(row=>{
      const {metadata}=row.properties;
      if(!metadata?.historicalTimeline)return row;
      // The inspector reads version evidence from the pinned source catalog.
      const history={...metadata.historicalTimeline};
      delete history.geometryVersions;
      return {...row,properties:{...row.properties,metadata:{...metadata,historicalTimeline:history}}};
    })};
  delete header.timelineRecords;
  delete header.documentId;
  if('projectSetup' in header||'mapProjectIdentity' in header)throw Error('Session fields in builtin template');
  flush([Buffer.from(JSON.stringify(header).slice(0,-1))]);
  return {catalogSha256,parts};
}
