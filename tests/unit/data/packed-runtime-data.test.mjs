import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {createExternalRuntimeDataFetch} from '../../../src/data/external-runtime-data.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const logical='assets/data/places/manifest.json', original=Buffer.from(JSON.stringify({city:'도시',entries:Array(100).fill('x')})), payload=gzipSync(original), url=logical+'.'+sha(payload)+'.gz';
const meta={packedRuntimeData:{[logical]:{url,sha256:sha(payload),bytes:payload.length,decodedSha256:sha(original),decodedBytes:original.length}}};
test('packed public catalog fetch returns exact original bytes from immutable gzip URL',async()=>{let requested;const fetch=createExternalRuntimeDataFetch({meta,fetchFn:async input=>{requested=String(input);return new Response(payload);}});const response=await fetch('https://example.com/PandoLab/'+logical+'?v=1');assert.equal(new URL(requested).pathname,'/PandoLab/'+url);assert.deepEqual(Buffer.from(await response.arrayBuffer()),original);});

test('rejects wrong decoded bytes even when transport hash matches',async()=>{const altered={packedRuntimeData:{[logical]:{...meta.packedRuntimeData[logical],decodedSha256:'0'.repeat(64)}}};const fetch=createExternalRuntimeDataFetch({meta:altered,fetchFn:async()=>new Response(payload)});await assert.rejects(fetch('https://example.com/PandoLab/'+logical),/hash mismatch/);});
test('rejects corrupted transport and bypasses unrelated runtime paths',async()=>{const broken=Buffer.from(payload);broken[0]^=1;let requested;const fetch=createExternalRuntimeDataFetch({meta,fetchFn:async input=>{requested=String(input);return new Response(broken);}});await assert.rejects(fetch('https://example.com/PandoLab/'+logical),/hash mismatch/);const passthrough='https://example.com/PandoLab/assets/data/land.json';assert.deepEqual(Buffer.from(await (await fetch(passthrough)).arrayBuffer()),broken);assert.equal(requested,passthrough);});
