import {checkedTransferRange} from '../../geometry/analytic-transfer.js';
import '../../runtime/workers/worker-rpc-host.js';
import {createAnalyticViewportWorkerSession} from '../globe-analytic-viewport-worker-session.js';
import {createPhysicalViewportWorkerSession} from '../globe-analytic-physical-worker-session.js';
import {decodeStoredBuffer,validateAssetLength} from '../../data/asset-decompression.js';

const rpc=self.PandoLabWorkerRpc;
let session=null,sequence=0,physicalSession=null,physicalSequence=0;
async function boundedChunk(base,key,spec,{signal}={}){
 if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid analytic chunk key');
 const url=new URL(key+(spec.packed?'.bin':'.gz'),base);
 if(url.origin!==self.location.origin)throw Error('Cross-origin analytic source refused');
 const response=await fetch(url,{signal,credentials:'same-origin'});
 if(!response.ok||!response.body)throw Error('Analytic source transfer failed '+response.status);
 const declared=response.headers.get('Content-Length');
 if(declared!==null&&Number(declared)!==spec.compressedBytes)throw Error('Analytic source transfer size mismatch');
 const bytes=new Uint8Array(spec.compressedBytes),reader=response.body.getReader();let at=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;if(at+value.byteLength>bytes.byteLength)throw Error('Analytic chunk transfer overflow');bytes.set(value,at);at+=value.byteLength;}}
 finally{await reader.cancel();}
 if(at!==bytes.length)throw Error('Incomplete analytic chunk transfer');return bytes;
}
async function verifiedPhysicalChunk(base,spec,packs,{signal}={}){
 if(!Number.isSafeInteger(spec.compressedBytes)||spec.compressedBytes<1||spec.compressedBytes>3*1024*1024||!Number.isSafeInteger(spec.decodedBytes)||spec.decodedBytes<1||spec.decodedBytes>3*1024*1024)throw Error('Invalid physical source chunk size');
 let bytes;
 if(spec.pack){
  const {sha256,bytes:length,offset}=checkedTransferRange(spec);
  if(!packs.has(sha256)){
   const packed=await boundedChunk(base,sha256,{packed:true,compressedBytes:length},{signal});
   if(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',packed)),n=>n.toString(16).padStart(2,'0')).join('')!==sha256)throw Error('Physical pack digest mismatch');
   if(packs.size>=2)packs.delete(packs.keys().next().value);
   packs.set(sha256,packed);
  }
  bytes=packs.get(sha256).subarray(offset,offset+spec.compressedBytes);
 }else bytes=await boundedChunk(base,spec.sha256,spec,{signal});
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
 if(digest!==spec.sha256)throw Error('Physical source transfer digest mismatch');
 const decoded=await decodeStoredBuffer(bytes,{...spec,encoding:'gzip'},'worker','physical','physical source',signal);
 validateAssetLength(decoded,spec,'physical source');return new Uint8Array(decoded.buffer);
}
function physicalChunkCache(base,maxBytes=48*1024*1024){
 const cache=new Map(),packs=new Map();let total=0;
 return async(spec,o)=>{
  const existing=cache.get(spec.sha256);
  if(existing){cache.delete(spec.sha256);cache.set(spec.sha256,existing);return existing;}
  const b=await verifiedPhysicalChunk(base,spec,packs,o);
  while(cache.size&&total+b.length>maxBytes){const [key,v]=cache.entries().next().value;total-=v.length;cache.delete(key);}
  if(b.length<=maxBytes){cache.set(spec.sha256,b);total+=b.length;}return b;
 };
}

rpc.install({handlers:{
 'globe.analytic-init':async({chunkBase,certified,...args},ctx)=>{
  const token=++sequence,base=new URL(chunkBase,self.location.href);
  if(base.origin!==self.location.origin||!base.pathname.endsWith('/'))throw Error('Invalid analytic source base');
  const certBase=certified?new URL(certified.chunkBase,self.location.href):null;if(certBase&&(certBase.origin!==self.location.origin||!certBase.pathname.endsWith('/')))throw Error('Invalid certified source base');
  const next=await createAnalyticViewportWorkerSession({...args,getChunk:(key,spec,o)=>boundedChunk(base,key,spec,o),...(certified?{certified,getCertifiedPacked:(receipt,kind,o)=>boundedChunk(certBase,receipt.payloadSha256,receipt,o)}:{})});
  if(token!==sequence||ctx.signal.aborted){next.dispose();throw new DOMException('Analytic init superseded','AbortError');}
  session?.dispose();session=next;return {sourceDigest:args.sourceDigest,day:args.day};
 },
 'globe.analytic-viewport':async(args,ctx)=>{
  if(!session)throw Error('Analytic session unavailable');
  const current=session,result=await current.prepare(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==session)throw new DOMException('Analytic session superseded','AbortError');
  return result.status==='ready'?rpc.transferResult(result,[result.slots.buffer]):result;
 },
 'globe.analytic-strokes':async(args,ctx)=>{
  if(!session)throw Error('Analytic session unavailable');
  const current=session,result=await current.strokes(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==session)throw new DOMException('Analytic session superseded','AbortError');
  return rpc.transferResult(result,[result.rgba.buffer]);
 },
 'globe.analytic-pick':async(args,ctx)=>{
  if(!session)throw Error('Analytic session unavailable');
  const current=session,result=await current.pick(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==session)throw new DOMException('Analytic session superseded','AbortError');return result;
 },
 'globe.analytic-dispose':()=>{sequence++;session?.dispose();session=null;return true;},
 'globe.physical-init':async({chunkBase,...args},ctx)=>{
  const token=++physicalSequence,base=new URL(chunkBase,self.location.href);
  if(base.origin!==self.location.origin||!base.pathname.endsWith('/'))throw Error('Invalid physical source base');
  const next=createPhysicalViewportWorkerSession({...args,readVerifiedChunk:physicalChunkCache(base)});
  if(token!==physicalSequence||ctx.signal.aborted){next.dispose();throw new DOMException('Physical init superseded','AbortError');}
  physicalSession?.dispose();physicalSession=next;return {sourceDigest:args.sourceDigest,day:args.day,palette:next.palette({zoom:0})};
 },
 'globe.physical-viewport':async(args,ctx)=>{
  if(!physicalSession)throw Error('Physical session unavailable');const current=physicalSession,result=await current.prepare(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==physicalSession)throw new DOMException('Physical session superseded','AbortError');return result.status==='ready'?rpc.transferResult(result,[result.slots.buffer]):result;
 },
 'globe.physical-pick':async(args,ctx)=>{
  if(!physicalSession)throw Error('Physical session unavailable');const current=physicalSession,result=await current.pick(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==physicalSession)throw new DOMException('Physical session superseded','AbortError');return result;
 },
 'globe.physical-palette':(opts)=>{if(!physicalSession)throw Error('Physical session unavailable');return physicalSession.palette(opts);},
 'globe.physical-dispose':()=>{physicalSequence++;physicalSession?.dispose();physicalSession=null;return true;}
}});
