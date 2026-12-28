import {faceCoordinate} from './face-outline.js';
// Coordinate tags preserve exact rational intersections, including values
// outside Number's integer range. Run deltas are relative to the last vertex.
const fail=()=>{throw Error('Invalid territory pool');};
// Adjacent vertices share high bits. Transpose the eight IEEE bytes after
// XOR with the previous value of the same axis, without changing precision.
function encodeVertices(rows){
 const n=2*rows.length,planes=new Uint8Array(n*8);
 const scratch=new DataView(new ArrayBuffer(8)),prev=new Uint8Array(16);
 const exact=[],text=new TextEncoder();
 let i=0;
 for(const row of rows){
  if(!Array.isArray(row)||row.length!==2)fail();
  for(const value of row){
   const axis=(i&1)*8;
   if(typeof value==='string'){
    const bytes=text.encode(value);
    if(!bytes.length||bytes.length>65535)fail();
    exact.push(i&255,i>>>8&255,i>>>16&255,i>>>24,bytes.length&255,bytes.length>>>8,...bytes);
   }else{
    if(!Number.isFinite(value))fail();
    scratch.setFloat64(0,value,true);
    for(let j=0;j<8;j++){
     const next=scratch.getUint8(j);
     planes[j*n+i]=next^prev[axis+j];prev[axis+j]=next;
    }
   }
   i++;
  }
 }
 if(!exact.length)return planes;
 const result=new Uint8Array(planes.length+exact.length);
 result.set(planes);result.set(exact,planes.length);return result;
}
function decodeVertices(b,rowCount,compact){
 const n=rowCount*2;
 if(n*8>b.length)fail();
 const xy=new Float64Array(n),data=new Uint8Array(xy.buffer),exact=new Map();
 const little=new Uint8Array(new Uint16Array([1]).buffer)[0]===1;
 for(let j=0;j<8;j++){
  let x=0,y=0;
  for(let i=0,p=little?j:7-j;i<n;i+=2,p+=16){
   data[p]=x^=b[j*n+i];data[p+8]=y^=b[j*n+i+1];
  }
 }
 for(let i=0;i<n;i++)if(!Number.isFinite(xy[i]))fail();
 const view=new DataView(b.buffer,b.byteOffset,b.length),decoder=new TextDecoder('utf-8',{fatal:true});
 let last=-1;
 for(let p=n*8;p<b.length;){
  if(p+6>b.length)fail();
  const i=view.getUint32(p,true),len=view.getUint16(p+4,true);p+=6;
  if(i<=last||i>=n||!len||p+len>b.length)fail();
  const v=decoder.decode(b.subarray(p,p+len));p+=len;
  if(!/^-?\d+(?:\/[1-9]\d*)?$/.test(v))fail();
  exact.set(i,v);last=i;
  if(compact)xy[i]=faceCoordinate(v);
 }
 if(compact)return {length:rowCount,xy,exact,byteLength:xy.byteLength+exact.size*64};
 const rows=[];
 for(let i=0;i<n;i+=2)rows.push([exact.get(i)??xy[i],exact.get(i+1)??xy[i+1]]);
 return rows;
}
export function encodePool(rows,kind){
 if(kind==='vertex')return encodeVertices(rows);
 if(kind!=='run'&&kind!=='ring')fail();
 const out=[];
 function integer(x){
  if(!Number.isSafeInteger(x)||x<0||x>0xffffffff)fail();
  while(x>=128){out.push((x&127)|128);x=Math.floor(x/128);}
  out.push(x);
 }
 for(const row of rows){
  integer(row.length);
  let prev=0;
  for(const n of row){
   if(!Number.isSafeInteger(n)||(kind==='run'&&n<0))fail();
   const d=n-prev;integer(d<0?-2*d-1:2*d);prev=n;
  }
 }
 return Uint8Array.from(out);
}
export function decodePool(bytes,{pool,rowCount},compact=false){
 const b=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
 let p=0;
 function integer(){
  let n=0;
  for(let i=0;i<5&&p<b.length;i++){
   const v=b[p++];n+=(v&127)*2**(7*i);
   if(v<128&&n<=0xffffffff)return n;
  }
  fail();
 }
 if(!Number.isSafeInteger(rowCount)||rowCount<=0||rowCount>b.length)fail();
 // Decode directly into a page. Keep exact rational tokens out of the
 // numeric buffer, using the same conversion as the inspection reader.
 if(pool==='vertex')return decodeVertices(b,rowCount,compact);
 const run=compact&&pool==='run';
 const offsets=run?new Uint32Array(rowCount+1):null,refs=run?new Uint32Array(b.length):null;
 let used=0;
 const rows=[];

 for(let i=0;i<rowCount;i++){
  if(pool==='run'||pool==='ring'){
   const n=integer(),row=run?null:[];if(n<2||n>b.length-p)fail();
   let v=0;
   for(let j=0;j<n;j++){
    const d=integer();v+=(d&1)?-(d+1)/2:d/2;
    if((pool==='run'&&v<0)||Math.abs(v)>0xffffffff)fail();
    if(run)refs[used++]=v;else row.push(v);
   }
   if(run)offsets[i+1]=used;else rows.push(row);
  }else fail();
 }
 if(p!==b.length)fail();
 if(run)return {length:rowCount,offsets,refs,byteLength:offsets.byteLength+refs.byteLength};
 return rows;
}

export function encodeInspection({rings,repairs}){
 const header=new TextEncoder().encode(JSON.stringify([rings.map(p=>p.length),repairs]));
 const refs=encodePool(rings.flat(),'ring');
 const out=new Uint8Array(8+header.length+refs.length),view=new DataView(out.buffer);
 view.setUint32(0,0x504c4901);view.setUint32(4,header.length,true);
 out.set(header,8);out.set(refs,8+header.length);return out;
}
export function decodeInspection(bytes){
 const b=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
 const view=new DataView(b.buffer,b.byteOffset,b.length);
 if(b.length<8||view.getUint32(0)!==0x504c4901)fail();
 const end=8+view.getUint32(4,true);
 if(end>=b.length)fail();
 const [sizes,repairs]=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(8,end)));
 if(!Array.isArray(repairs)||!Array.isArray(sizes)||sizes.some(n=>!Number.isSafeInteger(n)||n<1))fail();
 const rows=decodePool(b.subarray(end),{pool:'ring',rowCount:sizes.reduce((a,n)=>a+n,0)});
 let pos=0;
 return {rings:sizes.map(n=>rows.slice(pos,pos+=n)),repairs};
}
