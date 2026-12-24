// Browser authenticated decoder: only external immutable release pin admits receipts.
import {verifyCanonicalCell,queryCanonicalCell} from './globe-analytic-compiler.js';
import {point,rat,cmp,sub,div,tileBounds,num} from './globe-analytic-rational.js';
const RMAX=4*1024*1024,FMAX=16*1024*1024,MMAX=64*1024*1024;
const FORMAT='source-certified-raster-archive-v1',utf8=new TextDecoder('utf-8',{fatal:true});
const fail=m=>{throw Error('Certified raster reader: '+m)};
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('');
const int=Number.isSafeInteger,positive=n=>int(n)&&n>0,same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),addrKey=a=>a.depth+'/'+a.x+'/'+a.y;
const dateOK=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&d>='0001-01-01'&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
function address(a){if(!a||Object.keys(a).length!==3||!int(a.depth)||!int(a.x)||!int(a.y))fail('invalid address');tileBounds(a);return a;}
function bytesOf(b,max){let v;if(b instanceof Uint8Array)v=b;else if(b instanceof ArrayBuffer)v=new Uint8Array(b);else fail('expected byte array');if(v.byteLength>max)fail('byte budget exceeded');return Uint8Array.from(v);}
function freeze(v){if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;}
function receipt(r,max){if(!r||r.schemaVersion!==1||!hex(r.sourceDigest)||!dateOK(r.day)||!hex(r.canonicalRootSha256)||!hex(r.payloadSha256)||!hex(r.decodedSha256)||!positive(r.compressedBytes)||r.compressedBytes>max+65536||!positive(r.decodedBytes)||r.decodedBytes>max)fail('invalid receipt or size budget');address(r.root);return r;}
async function decodePacked(value,r,max){
 const packed=bytesOf(value,max+65536);if(packed.length!==r.compressedBytes||await hash(packed)!==r.payloadSha256)fail('compressed transfer digest mismatch');
 const out=new Uint8Array(r.decodedBytes),reader=new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();let at=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;if(!value||at+value.byteLength>out.length||at+value.byteLength>max){await reader.cancel();fail('bounded decompression overflow');}out.set(value,at);at+=value.byteLength;}}finally{reader.releaseLock();}
 if(at!==out.length||await hash(out)!==r.decodedSha256)fail('decoded digest mismatch');return out;
}
const pow2=n=>int(n)&&n>=2&&n<=256&&(n&(n-1))===0;
function facesOK(f){return Array.isArray(f)&&f.every((x,i)=>positive(x)&&(!i||f[i-1]<x));}
function resultOK(q){if(!q||typeof q!=='object')return false;if(q.kind==='face')return int(q.face)&&q.face>=0&&facesOK(q.faces)&&(q.face?q.faces.includes(q.face):!q.faces.length)&&(!Object.hasOwn(q,'physicalRole')||['land','datedWater','builtinLake'].includes(q.physicalRole));if(q.kind==='hold')return typeof q.reason==='string'&&!!q.reason;return false;}
async function rasterDecode(raw,r){
 if(raw.length<4)fail('short raster payload');const view=new DataView(raw.buffer,raw.byteOffset,raw.byteLength),len=view.getUint32(0,true);if(!len||len>raw.length-4)fail('bad header extent');
 const h=JSON.parse(utf8.decode(raw.subarray(4,4+len))),codes=raw.subarray(4+len),d=new DataView(codes.buffer,codes.byteOffset,codes.byteLength);
 if(h.schemaVersion!==1||h.format!=='source-certified-dyadic-coverage'||addrKey(address(h.root))!==addrKey(r.root)||!pow2(h.N)||h.root.depth+Math.log2(h.N)>20||codes.length!==h.N*h.N*2||!hex(h.codeSha256)||await hash(codes)!==h.codeSha256||!Array.isArray(h.dict)||h.dict.length<1||h.dict.length>65536||h.dict[0]!==null||h.dict.slice(1).some(q=>!resultOK(q)))fail('invalid raster payload/dictionary');
 const dictKeys=new Set(h.dict.slice(1).map(q=>JSON.stringify(q)));if(dictKeys.size!==h.dict.length-1)fail('duplicate dictionary result');
 const stats={uniform:0,hold:0,fallback:0},used=new Set(),codeAt=i=>{if(!int(i)||i<0||i>=h.N*h.N)fail('raster index out of range');return d.getUint16(i*2,true);};
 for(let i=0;i<h.N*h.N;i++){const id=codeAt(i);if(id>=h.dict.length)fail('raster dictionary index');if(!id)stats.fallback++;else{used.add(id);stats[h.dict[id].kind==='hold'?'hold':'uniform']++;}}
 if(!same(stats,h.stats)||used.size!==h.dict.length-1)fail('raster stats/dictionary mismatch');freeze(h);
 const bounds=tileBounds(h.root),numeric=bounds.map(num),step=(numeric[2]-numeric[0])/h.N;
 function inNum(v,o,end){if(!Number.isFinite(v)||v<o||v>=end)return-1;let i=Math.max(0,Math.min(h.N-1,Math.floor((v-o)/step)));while(v<o+i*step)i--;while(v>=o+(i+1)*step)i++;return i;}
 function inExact(v,o,end){if(cmp(v,o)<0||cmp(v,end)>=0)return-1;const q=div(sub(v,o),div(sub(end,o),rat(h.N)));return Number(q[0]/q[1]);}
 function indexOf(raw){try{if(!Array.isArray(raw)||raw.length!==2)return-1;let x,y;if(raw.every(v=>typeof v==='number')){x=inNum(raw[0],numeric[0],numeric[2]);y=inNum(raw[1],numeric[1],numeric[3]);}else{const p=point(raw);x=inExact(p[0],bounds[0],bounds[2]);y=inExact(p[1],bounds[1],bounds[3]);}return x<0||y<0||x>=h.N||y>=h.N?-1:y*h.N+x;}catch{return-1;}}
 return {header:h,indexOf,codeAt};
}
function contains(a,b){if(a.depth>b.depth)return false;const scale=2**(b.depth-a.depth);return Math.floor(b.x/scale)===a.x&&Math.floor(b.y/scale)===a.y;}
function completeCover(grid,ls){
 if(ls.length===1&&contains(ls[0].address,grid))return true;if(ls.some(l=>!contains(grid,l.address)))return false;
 const keys=new Set(ls.map(l=>addrKey(l.address)));if(keys.size!==ls.length)return false;let area=0n;const unit=1n<<BigInt(2*(20-grid.depth));
 for(const l of ls){let a=l.address;area+=1n<<BigInt(2*(20-a.depth));while(a.depth>grid.depth){a={depth:a.depth-1,x:Math.floor(a.x/2),y:Math.floor(a.y/2)};if(keys.has(addrKey(a)))return false;}}
 return area===unit;
}
function fallbackDecode(raw,f,raster,r){
 const h=JSON.parse(utf8.decode(raw)),N=raster.header.N;
 if(h.schemaVersion!==1||h.format!=='source-certified-raster-vector-fallback'||h.rasterPayloadSha256!==r.payloadSha256||addrKey(address(h.root))!==addrKey(r.root)||N!==raster.header.N||!Array.isArray(h.leaves)||h.leaves.length!==f.leafCount||!Array.isArray(h.rows)||h.rows.length!==f.fallbackCells)fail('invalid fallback payload');
 const ids=new Set(),addresses=new Set();for(const c of h.leaves){if(!verifyCanonicalCell(c)||!['uniform','hold','vector','exact'].includes(c.payload.kind)||c.children.length||ids.has(c.sha256)||addresses.has(addrKey(c.address))||!contains(h.root,c.address))fail('invalid fallback leaf');ids.add(c.sha256);addresses.add(addrKey(c.address));}
 const rows=new Map(),used=new Set(),depth=h.root.depth+Math.log2(N);for(const row of h.rows){if(!Array.isArray(row)||row.length!==2)fail('invalid fallback row');const [i,refs]=row;if(!int(i)||i<0||i>=N*N||raster.codeAt(i)!==0||rows.has(i)||!Array.isArray(refs)||!refs.length||new Set(refs).size!==refs.length||refs.some(n=>!int(n)||n<0||n>=h.leaves.length))fail('invalid fallback grid mapping');const a={depth,x:h.root.x*N+i%N,y:h.root.y*N+Math.floor(i/N)},ls=refs.map(n=>{used.add(n);return h.leaves[n];});if(!completeCover(a,ls))fail('incomplete fallback coverage');rows.set(i,ls);}
 if(rows.size!==raster.header.stats.fallback||used.size!==h.leaves.length)fail('missing or unreferenced fallback leaves');freeze(h);return rows;
}
const held=reason=>({kind:'hold',reason});
export async function createCertifiedRasterReader(manifestBytes,{manifestSha256,sourceDigest,catalogSha256,sourceArchiveSha256,rendererContract,fetchPacked}={}){
 if(![manifestSha256,sourceDigest,catalogSha256,sourceArchiveSha256].every(hex)||rendererContract==null||typeof fetchPacked!=='function')fail('external release pins required');
 const raw=bytesOf(manifestBytes,MMAX);if(await hash(raw)!==manifestSha256)fail('release manifest digest mismatch');
 const m=JSON.parse(utf8.decode(raw));if(m.schemaVersion!==1||m.format!==FORMAT||m.sourceDigest!==sourceDigest||m.catalogSha256!==catalogSha256||m.sourceArchiveSha256!==sourceArchiveSha256||!same(m.rendererContract,rendererContract)||!int(m.rootDepth)||m.rootDepth< -4||m.rootDepth>20||!pow2(m.N)||m.rootDepth+Math.log2(m.N)>20||m.rendererContract.N!==m.N||m.rendererContract.rootDepth!==m.rootDepth||!Array.isArray(m.roots)||!Array.isArray(m.artifacts))fail('release source/catalog mismatch');
 const artifacts=new Map();for(const a of m.artifacts){if(!hex(a.key)||artifacts.has(a.key)||!hex(a.canonicalRootSha256)||!a.raster||!a.fallback||address(a.root).depth!==m.rootDepth)fail('invalid admitted artifact');const common={schemaVersion:1,sourceDigest,day:'0001-01-01',root:a.root,canonicalRootSha256:a.canonicalRootSha256};const r=receipt({...a.raster,...common},RMAX),f=receipt({...a.fallback,...common},FMAX);if(f.rasterPayloadSha256!==r.payloadSha256||!positive(r.canonicalCells)||!int(f.leafCount)||f.leafCount<0||!int(f.fallbackCells)||f.fallbackCells<0||f.fallbackCells>65536||f.leafCount>r.canonicalCells)fail('invalid receipt pair');artifacts.set(a.key,a);}
 const roots=new Map(),used=new Set();
 for(const r of m.roots){const k=addrKey(address(r.address));if(r.address.depth!==m.rootDepth||roots.has(k)||!Array.isArray(r.calendar)||!r.calendar.length)fail('invalid admitted root');
  for(const [i,row] of r.calendar.entries()){if(!dateOK(row.from)||!dateOK(row.to)||row.from>row.to||i&&r.calendar[i-1].to>=row.from||!hex(row.key)||row.artifact!==row.key||!artifacts.has(row.artifact)||addrKey(artifacts.get(row.artifact).root)!==k)fail('invalid admitted calendar');used.add(row.artifact);}roots.set(k,r);}
 if(used.size!==artifacts.size)fail('unreferenced admitted artifact');freeze(m);
 async function load(day,root){
 if(!dateOK(day))fail('invalid query day');const record=roots.get(addrKey(address(root))),row=record?.calendar.find(r=>r.from<=day&&day<=r.to);if(!row)return null;
 const a=artifacts.get(row.artifact),common={schemaVersion:1,sourceDigest,day,root:record.address,canonicalRootSha256:a.canonicalRootSha256};const r=receipt({...a.raster,...common},RMAX),f=receipt({...a.fallback,...common},FMAX);
 if(f.rasterPayloadSha256!==r.payloadSha256||!positive(r.canonicalCells)||!int(f.leafCount)||f.leafCount<0||!int(f.fallbackCells)||f.fallbackCells<0||f.fallbackCells>65536||f.leafCount>r.canonicalCells)fail('receipt pair not admitted');
 freeze(r);freeze(f);const raster=await rasterDecode(await decodePacked(await fetchPacked(r,'raster'),r,RMAX),r);if(raster.header.N!==m.N)fail('raster resolution mismatch');const rows=fallbackDecode(await decodePacked(await fetchPacked(f,'fallback'),f,FMAX),f,raster,r);
 return Object.freeze({header:raster.header,query(rawPoint){const i=raster.indexOf(rawPoint);if(i<0)return held('invalid or outside admitted raster point');const id=raster.codeAt(i);if(id)return raster.header.dict[id];const ls=rows.get(i);if(!ls)return held('missing exact fallback coverage');try{const p=point(rawPoint),c=ls.find(l=>{const b=tileBounds(l.address);return cmp(p[0],b[0])>=0&&cmp(p[0],b[2])<0&&cmp(p[1],b[1])>=0&&cmp(p[1],b[3])<0;});return c?queryCanonicalCell(c,rawPoint):held('missing exact fallback leaf');}catch{return held('invalid exact fallback query');}}});
 }
 return Object.freeze({load});
}
