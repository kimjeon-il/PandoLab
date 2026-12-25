import {createHash}from'node:crypto';
import {gzipSync,gunzipSync}from'node:zlib';
import {decodeVectorRoleProgram,encodeVectorRoleProgram}from'../../src/rendering/analytic-vector-world.js';
import {generalizeVectorRoleProgram,HISTORIC_ROLE_COARSE_TOLERANCE}from'../../src/rendering/analytic-vector-role-lod.js';
const sha=b=>createHash('sha256').update(b).digest('hex'),hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s),base='assets/data/analytic-source/';
// Derived role programs are immutable too. Cache by exact program content
// and the actual LOD formula, never by country or calendar date. Publication
// independently verifies the derivation against the exact source.
export function historicCoarseRoleAsset({exact,read,formulaDigest,reuse}){
 if(!hex(exact?.sha256)||!hex(exact.decodedSha256)||!hex(formulaDigest))throw Error('Invalid historical coarse role input');
 const key=sha(Buffer.from(JSON.stringify(['historic-coarse-role-v1',formulaDigest,HISTORIC_ROLE_COARSE_TOLERANCE,exact.sha256]))),cached=reuse?.get('historical-role-coarse-v1',key),bytes=cached&&hex(cached.sha256)?reuse?.get('historical-role-coarse-content-v1',cached.sha256):null;
 if(bytes instanceof Uint8Array&&sha(bytes)===cached.sha256&&cached.url===base+'role-program-'+cached.sha256+'.bin.gz'&&cached.encoding==='gzip'&&cached.compressedBytes===bytes.byteLength&&Number.isSafeInteger(cached.decodedBytes)&&cached.decodedBytes>0&&hex(cached.decodedSha256))return{descriptor:cached,bytes:Buffer.from(bytes),reused:true};
 const packed=read(exact.url);if(packed.byteLength!==exact.compressedBytes||sha(packed)!==exact.sha256)throw Error('Historical role LOD source transfer receipt');
 const raw=gunzipSync(packed,{maxOutputLength:exact.decodedBytes});if(raw.length!==exact.decodedBytes||sha(raw)!==exact.decodedSha256)throw Error('Historical role LOD source receipt');
 const low=Buffer.from(encodeVectorRoleProgram(generalizeVectorRoleProgram(decodeVectorRoleProgram(raw)))),stored=gzipSync(low,{level:6,mtime:0}),cid=sha(stored),descriptor={url:base+'role-program-'+cid+'.bin.gz',sha256:cid,decodedSha256:sha(low),encoding:'gzip',compressedBytes:stored.length,decodedBytes:low.length};
 const prior=reuse?.get('historical-role-coarse-content-v1',cid);if(!(prior instanceof Uint8Array)||sha(prior)!==cid)reuse?.put('historical-role-coarse-content-v1',cid,stored);
 reuse?.put('historical-role-coarse-v1',key,descriptor);return{descriptor,bytes:stored,reused:false};
}
