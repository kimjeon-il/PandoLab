import {decodePool,encodePool} from './territory-pool.js';

// The signed interval, references and crossing records are identical to the
// source. Authoring-only layout, sort order and bounds never enter the Viewer.
const invalid=()=>{throw Error('Invalid analytic transfer page');};
const hex=Array.from({length:256},(_,i)=>i.toString(16).padStart(2,'0'));
export function encodeAnalyticRows(rows,codec){
 const out=[];
 function uint(n){
  if(!Number.isSafeInteger(n)||n<0)invalid();
  while(n>=128){out.push(128+(n%128));n=Math.floor(n/128);}
  out.push(n);
 }
 const signed=n=>uint(n<0?-2*n-1:2*n);
 function list(v){uint(v.length);for(const n of v)signed(n);}
 function digest(h){
  if(!/^[a-f0-9]{64}$/.test(h))invalid();
  for(let j=0;j<64;j+=2)out.push(parseInt(h.slice(j,j+2),16));
 }
 // Every crossing offset is the running leaf count, including at branches.
 function crossings(tree){
  if(!tree?.length||tree.length%7)invalid();
  uint(tree.length/7);
  let offset=0;
  for(let j=0;j<tree.length;j+=7){
   if(tree[j+5]!==offset)invalid();
   for(let k=j;k<j+4;k++)signed(tree[k]-offset);
   uint(tree[j+4]);uint(tree[j+6]);offset+=tree[j+6];
  }
 }
 function span(r){
  list(r.refs);
  for(const date of [r.from,r.to])uint(date==null?0:Number(date.replaceAll('-','')));
  digest(r.sourceSha256);uint(r.ranges.length);
  for(const [band,first,last] of r.ranges){uint(band);uint(first);uint(last-first);}
  crossings(r.crossings);
 }
 for(const row of rows){
  if(codec==='arcs'){
   uint(row.id);uint(row.left);uint(row.right);list(row.bands);span(row);
   uint(row.variants.length);for(const r of row.variants)span(r);
  }else if(codec==='physical'){
   const [id,left,right,hash,points,tree]=row;
   uint(id);uint(left);uint(right);digest(hash);
   const bytes=encodePool(points,'vertex');
   uint(points.length);uint(bytes.length);for(const b of bytes)out.push(b);
   crossings(tree);
  }else invalid();
 }
 return Uint8Array.from(out);
}

export function decodeAnalyticRows(bytes,{rowCount,codec},compact=false){
 const b=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);
 let pos=0;
 function uint(){
  let n=0;
  for(let scale=1;scale<=2**49&&pos<b.length;scale*=128){
   const v=b[pos++];n+=(v&127)*scale;
   if(v<128&&Number.isSafeInteger(n))return n;
  }
  invalid();
 }
 const signed=()=>{const x=uint();return x%2?-(x+1)/2:x/2;};
 function list(){
  const n=uint(),a=[];for(let i=0;i<n;i++)a.push(signed());return a;
 }
 function digest(){
  if(pos+32>b.length)invalid();
  let h='';for(let j=0;j<32;j++)h+=hex[b[pos++]];return h;
 }
 function crossings(){
  const n=uint();
  if(!n||n>(b.length-pos)/6)invalid();
  const tree=new Array(n*7);let offset=0;
  for(let j=0;j<tree.length;j+=7){
   for(let k=j;k<j+4;k++)tree[k]=signed()+offset;
   tree[j+4]=uint();tree[j+5]=offset;tree[j+6]=uint();offset+=tree[j+6];
  }
  return tree;
 }
 function date(){
  const d=uint();if(!d)return null;
  const s=String(d).padStart(8,'0');return s.slice(0,4)+'-'+s.slice(4,6)+'-'+s.slice(6);
 }
 function span(){
  const refs=list(),from=date(),to=date(),sourceSha256=digest(),n=uint(),ranges=[];
  for(let i=0;i<n;i++){
   const band=uint(),start=uint();
   ranges.push([band,start,start+uint()]);
  }
  return {refs,from,to,sourceSha256,ranges,crossings:crossings()};
 }
 if(!Number.isSafeInteger(rowCount)||rowCount<1||rowCount>b.length)invalid();
 const rows=[];
 for(let i=0;i<rowCount;i++){
  const id=uint(),left=uint(),right=uint();
  if(codec==='arcs'){
   const bands=list(),base=span(),n=uint(),variants=[];
   for(let j=0;j<n;j++)variants.push(span());
   rows.push({id,left,right,bands,...base,variants});
  }else if(codec==='physical'){
   const hash=digest(),length=uint(),size=uint(),end=pos+size;
   if(end>b.length)invalid();
   const coords=decodePool(b.subarray(pos,end),{pool:'vertex',rowCount:length},compact);pos=end;
   const points=compact?coords.xy:coords;
   rows.push([id,left,right,hash,points,crossings()]);
  }else invalid();
 }
 if(pos!==b.length)invalid();
 return rows;
}
// Share archive range checks across both the physical and signed readers.
// Callers authenticate a pack once and each member separately.
export function checkedTransferRange(spec){
 const {sha256,bytes,offset}=spec.pack;
 if(!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(bytes)||bytes<1||bytes>4*1024*1024||
     !Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(spec.compressedBytes)||
     spec.compressedBytes<=0||offset+spec.compressedBytes>bytes)invalid();
 return {sha256,bytes,offset};
}
