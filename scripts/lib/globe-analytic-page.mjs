import {decodeAnalyticRows,encodeAnalyticRows} from '../../src/geometry/analytic-transfer.js';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
const hash=b=>createHash('sha256').update(b).digest('hex');

export function encodePage(load,codec,reuse,key){
 const kind=codec+'-transfer';
 const cached=reuse?.get(kind,key,valid);
 if(cached){
  if(!valid(cached))throw Error('Invalid cached analytic transfer');
  // Packing adds the offset and siblings for this publication only.
  return {bytes:cached.bytes,spec:{...cached.spec}};
 }
 function valid(row){
  return row?.spec?.codec===codec&&Buffer.isBuffer(row.bytes)&&
   row.bytes.length===row.spec.compressedBytes&&hash(row.bytes)===row.spec.sha256;
 }
 const rows=load();
 const raw=Buffer.from(encodeAnalyticRows(rows,codec)),bytes=gzipSync(raw,{level:6});
 const spec={codec,sha256:hash(bytes),compressedBytes:bytes.length,contentSha256:hash(raw),decodedBytes:raw.length,rowCount:rows.length};
 const decoded=decodeAnalyticRows(raw,spec);
 if(codec==='physical'){
  if(JSON.stringify(decoded)!==JSON.stringify(rows))throw Error('Lossy physical transfer');
 }else{
  const span=({refs,from,to,sourceSha256,ranges,crossings})=>({refs,from,to,sourceSha256,ranges,crossings});
  for(const [i,r]of rows.entries()){
   const want={id:r.id,left:r.left,right:r.right,bands:r.bands,...span(r),variants:r.variants.map(span)};
   if(JSON.stringify(decoded[i])!==JSON.stringify(want))throw Error('Lossy signed arc transfer');
  }
 }
 reuse?.put(kind,key,{spec:{...spec},bytes});
 return {spec,bytes};
}
