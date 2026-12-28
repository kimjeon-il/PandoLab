import {faceCoordinate} from './face-outline.js';
// Coordinate tags preserve exact rational intersections, including values
// outside Number's integer range. Run deltas are relative to the last vertex.
const fail=()=>{throw Error('Invalid territory pool');};
export function encodePool(rows,kind){
 const out=[],scratch=new DataView(new ArrayBuffer(8)),text=new TextEncoder();
 function integer(x){
  if(!Number.isSafeInteger(x)||x<0||x>0xffffffff)fail();
  while(x>=128){out.push((x&127)|128);x=Math.floor(x/128);}
  out.push(x);
 }
 for(const row of rows){
  if(kind==='run'||kind==='ring'){
   integer(row.length);
   let prev=0;
   for(const n of row){
    if(!Number.isSafeInteger(n)||(kind==='run'&&n<0))fail();
    const d=n-prev;integer(d<0?-2*d-1:2*d);prev=n;
   }
  }else{
   if(kind!=='vertex'||row.length!==2)fail();
   for(const v of row){
    if(typeof v==='string'){
     const b=text.encode(v);integer(b.length);out.push(...b);
    }else{
     if(!Number.isFinite(v))fail();
     out.push(0);scratch.setFloat64(0,v,true);
     for(let i=0;i<8;i++)out.push(scratch.getUint8(i));
    }
   }
  }
 }
 return Uint8Array.from(out);
}
export function decodePool(bytes,{pool,rowCount},compact=false){
 const b=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
 const view=new DataView(b.buffer,b.byteOffset,b.length),decoder=new TextDecoder('utf-8',{fatal:true});
 let p=0;
 function integer(){
  let n=0;
  for(let i=0;i<5&&p<b.length;i++){
   const v=b[p++];n+=(v&127)*2**(7*i);
   if(v<128&&n<=0xffffffff)return n;
  }
  fail();
 }
 function value(){
  const len=integer();
  if(len){
   if(p+len>b.length)fail();
   const str=decoder.decode(b.subarray(p,p+len));p+=len;
   if(!/^-?\d+(?:\/[1-9]\d*)?$/.test(str))fail();
   return str;
  }
  if(p+8>b.length)fail();
  const v=view.getFloat64(p,true);p+=8;if(!Number.isFinite(v))fail();return v;
 }
 if(!Number.isSafeInteger(rowCount)||rowCount<=0||rowCount>b.length)fail();
 // Decode directly into a page. Keep exact rational tokens out of the
 // numeric buffer, using the same conversion as the inspection reader.
 const vertex=compact&&pool==='vertex',run=compact&&pool==='run';
 const xy=vertex?new Float64Array(rowCount*2):null,exact=vertex?new Map():null;
 const offsets=run?new Uint32Array(rowCount+1):null,refs=run?new Uint32Array(b.length):null;
 let used=0;
 const rows=[];

 for(let i=0;i<rowCount;i++){
  if(vertex){
   for(let j=2*i;j<2*i+2;j++){
    const v=value();
    if(typeof v==='string')exact.set(j,v);
    xy[j]=faceCoordinate(v);
   }
  }else if(pool==='vertex')rows.push([value(),value()]);
  else if(pool==='run'||pool==='ring'){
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
 if(vertex)return {length:rowCount,xy,exact,byteLength:xy.byteLength+exact.size*64};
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
