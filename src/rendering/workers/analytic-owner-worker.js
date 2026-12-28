import '../../runtime/workers/worker-rpc-host.js';
import {compactOwnerPage} from '../analytic-vector-world-loader.js';

const rpc=self.PandoLabWorkerRpc;
const decoder=new TextDecoder('utf-8',{fatal:true});
rpc.install({handlers:{
 'map.owner'({bytes},context){
  context.throwIfCancelled();
  const page=compactOwnerPage(JSON.parse(decoder.decode(bytes)));
  return rpc.transferResult(page,[page.offsets.buffer,page.spans.buffer]);
 }
}});
