import '../../runtime/workers/worker-rpc-host.js';
import {createAnalyticViewportWorkerSession} from '../globe-analytic-viewport-worker-session.js';

const rpc=self.PandoLabWorkerRpc;
let session=null,sequence=0;
async function boundedChunk(base,key,spec,{signal}={}){
 if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid analytic chunk key');
 const url=new URL(key+'.gz',base);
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
rpc.install({handlers:{
 'globe.analytic-init':async({chunkBase,...args},ctx)=>{
  const token=++sequence,base=new URL(chunkBase,self.location.href);
  if(base.origin!==self.location.origin||!base.pathname.endsWith('/'))throw Error('Invalid analytic source base');
  const next=await createAnalyticViewportWorkerSession({...args,getChunk:(key,spec,o)=>boundedChunk(base,key,spec,o)});
  if(token!==sequence||ctx.signal.aborted){next.dispose();throw new DOMException('Analytic init superseded','AbortError');}
  session?.dispose();session=next;return {sourceDigest:args.sourceDigest,day:args.day};
 },
 'globe.analytic-viewport':async(args,ctx)=>{
  if(!session)throw Error('Analytic session unavailable');
  const current=session,result=await current.prepare(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==session)throw new DOMException('Analytic session superseded','AbortError');
  return result.status==='ready'?rpc.transferResult(result,[result.slots.buffer]):result;
 },
 'globe.analytic-pick':async(args,ctx)=>{
  if(!session)throw Error('Analytic session unavailable');
  const current=session,result=await current.pick(args,{signal:ctx.signal});ctx.throwIfCancelled();
  if(current!==session)throw new DOMException('Analytic session superseded','AbortError');return result;
 },
 'globe.analytic-dispose':()=>{sequence++;session?.dispose();session=null;return true;}
}});
