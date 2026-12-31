import {encodeInspection,decodeInspection,encodePool,decodePool} from '../../src/geometry/territory-pool.js';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';

const hash=b=>createHash('sha256').update(b).digest('hex');
export function validTransfer(record){
 return Buffer.isBuffer(record?.bytes)&&record.bytes.length===record.compressedBytes&&hash(record.bytes)===record.sha256;
}
function compress(raw,level){
 const bytes=gzipSync(raw,{level});
 return {bytes,sha256:hash(bytes),compressedBytes:bytes.length,contentSha256:hash(raw),decodedBytes:raw.length};
}
export function inspectionTransfer(input,size){
 const original=gunzipSync(input,{maxOutputLength:size});
 if(original.length!==size)throw Error('Incorrect stored inspection size');
 const raw=encodeInspection(JSON.parse(original));
 if(!original.equals(Buffer.from(JSON.stringify(decodeInspection(raw)))))throw Error('Inspection round trip failed');
 return {...compress(raw,9),rawSha256:hash(original)};
}
export function poolTransfer(data,pool,record,reuse){
 reuse?.observe?.('pool-transfer',record.file,record.sha256);
 const key=[pool,record.sha256,record.count];
 const cached=reuse?.get('pool-transfer',key,validTransfer);
 if(cached&&validTransfer(cached))return cached;
 const raw=Buffer.from(encodePool(data,pool));
 if(data.length!==record.count||JSON.stringify(decodePool(raw,{pool,rowCount:record.count}))!==JSON.stringify(data))
  throw Error('Lossy coordinate transport');
 const value=compress(raw,6);
 reuse?.put('pool-transfer',key,value);
 return value;
}
