import {waitForStartupPhase} from '../runtime/reliability-core.js';
export async function decodeStoredBuffer(storedBuffer, spec, phase, key, label, signal = null, report = () => {},timeoutMs=60000) {
  signal?.throwIfAborted();
  const startedAt = performance.now();
  let buffer = storedBuffer;
  if (spec.encoding === 'gzip') {
    if (typeof DecompressionStream !== 'function') throw new Error(`이 브라우저는 ${label} 압축 해제를 지원하지 않습니다.`);
    report(phase, `${key}-decode`, `${label}: 압축을 해제하는 중입니다.`);
    buffer=await waitForStartupPhase(async phaseSignal=>{
      const limit=spec.maxDecodedBytes??(Number.isSafeInteger(spec.decodedBytes)&&spec.decodedBytes>0?spec.decodedBytes:undefined);
      if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1))throw Error('Invalid decoded asset limit');
      // Input is already resident and authenticated. Avoid Blob disk/stream
      // scheduling and the second Response/TransformStream copy on mobile.
      const input=new ReadableStream({start(controller){
        controller.enqueue(new Uint8Array(storedBuffer));controller.close();
      }});
      const reader=input.pipeThrough(new DecompressionStream('gzip'),{signal:phaseSignal}).getReader();
      const fixed=Number.isSafeInteger(spec.decodedBytes)&&spec.decodedBytes>0&&spec.decodedBytes===limit?new Uint8Array(limit):null;
      const parts=[];let bytes=0;
      const cancel=()=>{void reader.cancel(phaseSignal.reason).catch(()=>{});};
      phaseSignal.addEventListener('abort',cancel,{once:true});
      try{
        for(;;){
          phaseSignal.throwIfAborted();
          const {done,value}=await reader.read();
          if(done)break;
          if(limit!==undefined&&bytes+value.byteLength>limit)throw Error(`${label} 압축 해제 크기가 허용된 한도를 초과합니다.`);
          if(fixed)fixed.set(value,bytes);else parts.push(value);
          bytes+=value.byteLength;
        }
        phaseSignal.throwIfAborted();
        if(fixed)return bytes===fixed.byteLength?fixed.buffer:fixed.slice(0,bytes).buffer;
        const out=new Uint8Array(bytes);let offset=0;
        for(const part of parts){out.set(part,offset);offset+=part.byteLength;}
        return out.buffer;
      }catch(error){void reader.cancel(error).catch(()=>{});throw error;}
      finally{phaseSignal.removeEventListener('abort',cancel);reader.releaseLock();}
    },{signal,timeoutMs,code:'PL-ASSET-DECODE-TIMEOUT',message:`${label} 압축 해제 응답 시간 초과`});
  }
  signal?.throwIfAborted();
  return {
    buffer,
    decodedBytes: buffer.byteLength,
    decompressMs: performance.now() - startedAt,
  };
}

export function validateAssetLength(result, spec, label) {
  const expected = Number(spec.decodedBytes || 0);
  if (expected <= 0 || result.buffer.byteLength === expected) return;
  if (spec.encoding === 'identity') {
    const normalized = new TextDecoder().decode(result.buffer).replaceAll('\r\n', '\n');
    if (new TextEncoder().encode(normalized).byteLength === expected) return;
  }
  throw new Error(`${label} 압축 해제 크기가 올바르지 않습니다.`);
}
