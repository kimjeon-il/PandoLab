import {createPhysicalBandReader} from './globe-analytic-physical-band-reader.js';
export function createAnalyticPhysicalWorkerClient({createRpc,readAdmittedSource}){
 if(typeof createRpc!=='function'||typeof readAdmittedSource!=='function')throw Error('Physical worker ports unavailable');
 const sessions=new Map(),pending=new Map();let acceptedKey=null,desiredKey=null,disposed=false;
 const key=c=>JSON.stringify([c.sourceDigest,c.day,c.generation]);
 function retire(){
  for(const [k,s]of sessions)if(k!==acceptedKey&&k!==desiredKey){sessions.delete(k);s.rpc.stop('physical exact day retired');}
 }
 async function open(c,{signal}={}){
  if(disposed)throw new DOMException('Physical worker disposed','AbortError');signal?.throwIfAborted();
  const k=key(c);desiredKey=k;retire();if(sessions.has(k))return sessions.get(k);
  if(pending.has(k))return pending.get(k);
  const task=(async()=>{
   const args=await readAdmittedSource(c,{signal});signal?.throwIfAborted();
   if(args.sourceDigest!==c.sourceDigest||args.day!==c.day)throw Error('Physical Worker source mismatch');
   // Main thread admits the pinned small palette manifest without reading any
   // raw edge chunks. All geometry compilation remains in the worker.
   const paletteReader=createPhysicalBandReader(args.manifest,args.manifestSha256,()=>{throw Error('Main thread physical geometry forbidden');});
   const rpc=createRpc();
   try{
    const {result:init}=await rpc.request('globe.physical-init',args,{signal});signal?.throwIfAborted();
    if(disposed||desiredKey!==k||init.day!==c.day||init.sourceDigest!==c.sourceDigest)throw new DOMException('Physical Worker init superseded','AbortError');
    const session={key:k,rpc,paletteReader,day:c.day};sessions.set(k,session);return session;
   }catch(e){rpc.stop('physical source init failed');throw e;}
  })().finally(()=>pending.delete(k));
  pending.set(k,task);return task;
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
 return Object.freeze({preparePhysical,open,palette,acceptPhysical(frame){acceptedKey=frame?.sessionKey??null;retire();},dispose(){disposed=true;acceptedKey=desiredKey=null;for(const s of sessions.values())s.rpc.stop('physical worker disposed');sessions.clear();}});
}
