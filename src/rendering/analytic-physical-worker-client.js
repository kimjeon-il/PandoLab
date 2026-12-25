import {createPhysicalBandReader} from './globe-analytic-physical-band-reader.js';
export function createAnalyticPhysicalWorkerClient({createRpc,readAdmittedSource}){
 if(typeof createRpc!=='function'||typeof readAdmittedSource!=='function')throw Error('Physical worker ports unavailable');
 const sessions=new Map(),pending=new Map();let acceptedKey=null,desiredKey=null,disposed=false,paletteSource=null;
 const key=c=>JSON.stringify([c.sourceDigest,c.day,c.generation]);
 const live=k=>!disposed&&(k===acceptedKey||k===desiredKey),aborted=()=>new DOMException('Physical Worker session superseded','AbortError');
 function retire(){
  for(const [k,s]of sessions)if(!live(k)){sessions.delete(k);s.stop();}
 }
 // The source manifest is an authenticated JSON edition, not a dated
 // projection. Freeze the already verified object before retaining its
 // reader, so identical-object reuse cannot bypass verification on mutation.
 function freezeTree(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freezeTree(child);Object.freeze(value);}return value;}
 function paletteFor(args){
  if(paletteSource?.manifest===args.manifest&&paletteSource.sha===args.manifestSha256)return paletteSource.reader;
  const reader=createPhysicalBandReader(args.manifest,args.manifestSha256,()=>{throw Error('Main thread physical geometry forbidden');});
  freezeTree(args.manifest);paletteSource={manifest:args.manifest,sha:args.manifestSha256,reader};return reader;
 }
 // A verified precompiled frame only needs the immutable physical palette.
 // Defer the exact source worker until a pick or high-detail viewport
 // requires it. Its original source/hash checks still run before any query.
 async function open(c,{signal,lazy=false}={}){
  if(disposed)throw aborted();signal?.throwIfAborted();
  const k=key(c);desiredKey=k;retire();let session=sessions.get(k);
  if(!session){
   let task=pending.get(k);
   if(!task){task=(async()=>{
    const args=await readAdmittedSource(c,{signal});signal?.throwIfAborted();
    if(args.sourceDigest!==c.sourceDigest||args.day!==c.day)throw Error('Physical Worker source mismatch');
    const paletteReader=paletteFor(args);
    // Validate the exact requested day even when no worker is needed yet.
    paletteReader.frame(c.day);
    if(!live(k))throw aborted();
    let worker=null,initializing=null,closed=false;
    const check=()=>{if(closed||!live(k))throw aborted();};
    function ensure(){
     check();
     if(!initializing){
      worker=createRpc();const rpc=worker;
      const job=Promise.resolve().then(async()=>{
       check();const {result:init}=await rpc.request('globe.physical-init',args);
       check();if(init.day!==c.day||init.sourceDigest!==c.sourceDigest)throw Error('Physical Worker init identity mismatch');return rpc;
      }).catch(e=>{if(worker===rpc){worker=null;initializing=null;rpc.stop('physical source init failed');}throw e;});
      initializing=job;
     }
     return initializing;
    }
    const s={key:k,day:c.day,paletteReader,ensure,rpc:{async request(op,args,options={}){options.signal?.throwIfAborted();const rpc=await ensure();options.signal?.throwIfAborted();check();return rpc.request(op,args,options);}},stop(){closed=true;const rpc=worker;worker=null;initializing=null;rpc?.stop('physical exact day retired');}};
    sessions.set(k,s);return s;
   })().finally(()=>pending.delete(k));pending.set(k,task);}
   session=await task;
  }
  signal?.throwIfAborted();if(!live(k))throw aborted();
  if(!lazy){await session.ensure();signal?.throwIfAborted();if(!live(k))throw aborted();}
  return session;
 }
 async function preparePhysical(c,{poseKey,signal}={}){
  const s=await open(c,{signal});signal?.throwIfAborted();
  const args={view:c.camera.view,width:c.width,height:c.height,viewportWidth:c.viewportWidth,viewportHeight:c.viewportHeight,safeInsets:c.safeInsets,poseKey};
  const {result:frame}=await s.rpc.request('globe.physical-viewport',args,{signal,timeoutMs:120000});signal?.throwIfAborted();
  if(frame.status!=='ready')return frame;
  return {...frame,sessionKey:s.key,pick:async(coordinate,{signal}={})=>(await s.rpc.request('globe.physical-pick',{coordinate},{signal})).result};
 }
 function palette(c,{zoom,lakesVisible=true}={}){
  const s=sessions.get(key(c));if(!s)throw Error('Physical palette not admitted');
  return s.paletteReader.frame(c.day,{zoom:Math.max(0,zoom??c.camera?.view?.zoom??0),lakesVisible}).palette;
 }
 return Object.freeze({preparePhysical,open,palette,acceptPhysical(frame){acceptedKey=frame?.sessionKey??null;retire();},dispose(){disposed=true;acceptedKey=desiredKey=null;for(const s of sessions.values())s.stop();sessions.clear();paletteSource=null;}});
}
