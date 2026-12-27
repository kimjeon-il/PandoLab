// The read-only Viewer keeps image bytes at the presentation boundary.
// The document still owns every flag policy, lifetime and selected value.
// Keys belong to an immutable PLT1 property packet, never a project cursor.
const prefix='pandolab-flag:';
const packets=new Map();
export function resolveBuiltinFlag(value){
 if(typeof value!=='string'||!value.startsWith(prefix))return value;
 const url=packets.get(value.slice(prefix.length,prefix.length+64))?.images.get(value);
 if(!url)throw Error('Unbound builtin flag reference');
 return url;
}
export function bindBuiltinFlags(bytes,sha256){
 if(!/^[a-f0-9]{64}$/.test(sha256))throw Error('Invalid flag packet identity');
 const prior=packets.get(sha256);
 if(prior)return prior.packet;
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
 const count=view.getUint32(0,true),decoder=new TextDecoder('utf-8',{fatal:true}),encoder=new TextEncoder();
 const images=new Map(),parts=[];
 let p=4,begin=0;
 function next(){
  const start=p+4;
  p=start+view.getUint32(p,true);
  if(p>bytes.length)throw Error('Truncated PLT1 property');
  return bytes.subarray(start,p);
 }
 for(let i=0;i<count;i++){
  // ID, object domain, object ID and two validity endpoints.
  for(let j=0;j<5;j++)next();
  const property=decoder.decode(next()),offset=p,raw=next();
  if(property!=='flag')continue;
  const flag=JSON.parse(decoder.decode(raw));
  if(flag.policy!=='embedded')continue;
  const url=flag.embeddedDataUrl;
  if(typeof url!=='string'||!url.trim()||url.startsWith(prefix))throw Error('Invalid embedded flag');
  const key=prefix+sha256+'/'+i;
  images.set(key,url);
  const data=encoder.encode(JSON.stringify({...flag,embeddedDataUrl:key}));
  const length=new Uint8Array(4);
  new DataView(length.buffer).setUint32(0,data.length,true);
  parts.push(bytes.subarray(begin,offset),length,data);
  begin=p;
 }
 if(p!==bytes.length)throw Error('Trailing PLT1 property bytes');
 if(!images.size)return bytes;
 parts.push(bytes.subarray(begin));
 const packet=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0));
 let offset=0;
 for(const part of parts){packet.set(part,offset);offset+=part.length;}
 packets.set(sha256,{images,packet});
 return packet;
}
