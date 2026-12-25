// Optional, preview-only render derivatives. The vector role table remains
// authoritative for fill and picking. All source geometry and LOD stay intact.
import {compactVectorStrokeChunk,visitVectorStrokeChunks} from './analytic-vector-stroke-rows.js';
import {sha256String} from './globe-analytic-sha256.js';
const req=(ok,m)=>{if(!ok)throw Error('Packed stroke: '+m);},hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x),same=(a,b)=>JSON.stringify(a)===JSON.stringify(b),roles=['territory','land','water','lake'],rootCount=4050,base='assets/data/analytic-source/';
export const PACKED_STROKE_LODS=Object.freeze([{toleranceRoot:.003,maxSpanRoot:.25,cellRoots:8,maxBytes:16*1024*1024},{toleranceRoot:.0017,maxSpanRoot:.2,cellRoots:4,maxBytes:19*1024*1024}].map(Object.freeze));
const limit=28*1024*1024,memberLimit=4*1024*1024,rad=Math.PI/180;
const xyz=(x,y)=>{const l=(x*4-180)*rad,p=(y*4-90)*rad,c=Math.cos(p);return[c*Math.cos(l),c*Math.sin(l),Math.sin(p)];};
const digest=x=>sha256String(JSON.stringify(x));
const byteHash=async b=>Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',b)),v=>v.toString(16).padStart(2,'0')).join('');
const roleBindings=(names,role)=>Object.entries(names[role]??{}).map(([id,v])=>[id,v?.id]).sort((a,b)=>+a[0]-b[0]);
export function packedStrokeFrameIdentity(index,day,physicalNames){
 if(index?.coarseOnly!==true||index.coarseTolerance!==.025||!hex(index.coarseDerivationSha256)||index.roots?.length!==rootCount)return null;
 const ids=Array(rootCount);
 for(const row of index.roots){const {depth,x,y}=row.address??{};if(depth!==-4||!Number.isInteger(x)||!Number.isInteger(y)||x<0||x>=90||y<0||y>=45||ids[y*90+x])return null;
  const active=roles.map(role=>row.roles[role]?.find(r=>r[0]<=day&&day<=r[1])?.[2]);if(!active.every(id=>hex(id)&&index.assets[id]))return null;ids[y*90+x]=active;}
 const bindings=[roleBindings(physicalNames,'water'),roleBindings(physicalNames,'lake')];if(bindings.flat().some(([id,v])=>!Number.isSafeInteger(+id)||typeof v!=='string'))return null;
 return {key:digest([index.sourceDigest,index.archiveSha256,index.physicalSha256,index.coarseDerivationSha256,ids,bindings]),ids,bindingHashes:bindings.map(digest)};
}
export function packedStrokeDependency(frame,root,phase,role){
 const x=root%90,y=Math.floor(root/90),ids=frame.ids,p=(r)=>r<0?null:ids[r][role];
 req(!phase||x===89,'dateline root');
 return digest([root,phase,role,p(root),p(phase?root-89:x?root-1:-1),phase?null:p(y?root-90:-1),role>=2?frame.bindingHashes[role-2]:null,PACKED_STROKE_LODS]);
}
// Construct dictionary independently of arena slot numbering. Compaction
// happens AFTER own and W/S (or dateline) seams are emitted, exactly as in
// the original builder. Physical aliases are already collapsed by world.
export function encodePackedStrokeRole(world,source,role){
 const selected=[];for(let i=0;i<source.length;i+=8)if(source[i+6]===role)for(let j=0;j<8;j++)selected.push(source[i+j]);
 if(!selected.length)return null;
 const rows=Float64Array.from(selected),dict=role===0?world.territory:world.physical,slots=[],keys=new Map(),packed=[],lods=[];
 const ref=s=>{req(dict[s]!==undefined,'source sample');if(!keys.has(s)){keys.set(s,slots.length);slots.push(dict[s]);}return keys.get(s);};
 for(const o of PACKED_STROKE_LODS){const comp=compactVectorStrokeChunk(rows,o),count=comp.length/8,out=new Float32Array(count*8),bounds=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity],pad=Math.max(1e-6,(o.maxSpanRoot*4*rad)**2);
  for(let j=0,i=0;j<comp.length;j+=8,i+=8){const a=xyz(comp[j],comp[j+1]),b=xyz(comp[j+2],comp[j+3]);for(let k=0;k<3;k++){out[i+k]=a[k];out[i+3+k]=b[k];bounds[k]=Math.min(bounds[k],a[k]-pad,b[k]-pad);bounds[k+3]=Math.max(bounds[k+3],a[k]+pad,b[k]+pad);}out[i+6]=ref(comp[j+4]);out[i+7]=ref(comp[j+5]);}
  packed.push(out);lods.push({count,bounds:count?bounds:null});
 }
 const meta={schema:1,role,slots,lods,rawCount:rows.length/8},header=new TextEncoder().encode(JSON.stringify(meta)),offset=4+Math.ceil(header.length/4)*4,raw=new Uint8Array(offset+packed.reduce((n,v)=>n+v.byteLength,0)),view=new DataView(raw.buffer);req(raw.length<=memberLimit,'member budget');
 view.setUint32(0,header.length,true);raw.set(header,4);let at=offset;for(const v of packed)for(const f of v){view.setFloat32(at,f,true);at+=4;}
 return {meta,raw};
}
function checkMeta(m){
 req(m?.schema===1&&Number.isInteger(m.role)&&m.role>=0&&m.role<4&&Array.isArray(m.slots)&&Array.isArray(m.lods)&&m.lods.length===2&&Number.isSafeInteger(m.rawCount)&&m.rawCount>0,'member metadata');
 for(const l of m.lods)req(Number.isSafeInteger(l.count)&&l.count>=0&&(l.count?Array.isArray(l.bounds)&&l.bounds.length===6&&l.bounds.every(Number.isFinite)&&l.bounds.slice(0,3).every((v,i)=>v<=l.bounds[i+3]&&v>=-1.01&&l.bounds[i+3]<=1.01):l.bounds===null),'member extent');
 req(m.slots.length<2**24,'sample limit');
}
export function decodePackedStrokeRole(raw){
 const bytes=raw instanceof Uint8Array?raw:new Uint8Array(raw);req(bytes.length>=8&&bytes.length<=memberLimit,'member bytes');
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length),len=view.getUint32(0,true),offset=4+Math.ceil(len/4)*4;req(len>0&&offset<=bytes.length,'header extent');
 const meta=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(4,4+len)));checkMeta(meta);req(offset+meta.lods.reduce((n,l)=>n+l.count*32,0)===bytes.length,'row extent');
 let at=offset;const lods=meta.lods.map(l=>{const start=at;at+=l.count*32;return{...l,get(i){return view.getFloat32(start+i*4,true);}};});
 return {...meta,lods};
}
export function buildPackedStrokePlan(world,frame,emit,{cached=new Map()}={}){
 req(world.rootCount===rootCount&&world.rootCols===90&&world.rootRows===45,'full world required');const chunks=[];
 const {counts}=visitVectorStrokeChunks(world,(root,rows,phase)=>{
  const refs=[];for(let role=0;role<4;role++){const dep=packedStrokeDependency(frame,root,phase,role);let asset=cached.get(dep);
   if(asset===undefined){const p=encodePackedStrokeRole(world,rows,role);asset=p?emit(p.raw,p.meta):null;cached.set(dep,asset);}
   refs.push(asset?[dep,asset]:null);
  }
  chunks.push({root,phase,refs});
 });
 return {key:frame.key,chunks,counts};
}
export function packedStrokeMemberReceipt(meta){return {role:meta.role,lods:meta.lods.map(l=>l.count),rawCount:meta.rawCount};}
// Runtime index is pinned to separately authenticated source index; no role
// program or dictionary is silently replaced from this optional derivative.
export function validatePackedStrokeIndex(index,expected){
 req(index?.schema===1&&index.mode==='packed-role-strokes-preview-v1'&&same(index.pins,expected)&&same(index.lods,PACKED_STROKE_LODS)&&Array.isArray(index.plans)&&index.plans.length>0&&index.plans.length<=24&&index.assets&&typeof index.assets==='object','index identity');
 const seen=new Set(),refs=new Set(),bounds=new Map();let compressed=0;
 for(const [id,a]of Object.entries(index.assets)){
  req(hex(id)&&a.sha256===id&&hex(a.decodedSha256)&&a.encoding==='gzip'&&a.url===base+'stroke-role-'+id+'.bin.gz'&&Number.isSafeInteger(a.compressedBytes)&&a.compressedBytes>0&&a.compressedBytes<=2*1024*1024&&Number.isSafeInteger(a.decodedBytes)&&a.decodedBytes>0&&a.decodedBytes<=memberLimit,'asset receipt');
  compressed+=a.compressedBytes;req(compressed<=32*1024*1024,'publication budget');
  req(Number.isInteger(a.role)&&a.role>=0&&a.role<4&&a.lods?.length===2&&a.lods.every(v=>Number.isSafeInteger(v)&&v>=0)&&Number.isSafeInteger(a.rawCount)&&a.rawCount>0,'asset shape');
  const b=a.bundle,decoded=b?.memberEncoding==='decoded',size=decoded?a.decodedBytes:a.compressedBytes,extent=b?.decodedBytes;
  req(b&&hex(b.sha256)&&b.url===base+'stroke-bundle-'+b.sha256+(decoded?'.bin.gz':'.bin')&&b.encoding===(decoded?'gzip':'identity')&&Number.isSafeInteger(b.compressedBytes)&&b.compressedBytes>0&&b.compressedBytes<=2*1024*1024&&Number.isSafeInteger(extent)&&extent>0&&extent<=2*1024*1024&&(decoded?hex(b.decodedSha256):b.memberEncoding===undefined&&b.decodedSha256===undefined&&extent===b.compressedBytes)&&Number.isSafeInteger(a.bundleOffset)&&a.bundleOffset>=0&&a.bundleOffset+size<=extent,'bundle receipt');
  let g=bounds.get(b.sha256);if(!g)bounds.set(b.sha256,g={b,r:[]});req(same(g.b,b),'bundle conflict');g.r.push([a.bundleOffset,a.bundleOffset+size]);
 }
 for(const {b,r}of bounds.values()){let at=0;for(const [lo,hi]of r.sort((a,b)=>a[0]-b[0])){req(lo===at,'bundle order/extent');at=hi;}req(at===b.decodedBytes,'bundle extent');}
 for(const p of index.plans){
  req(hex(p.key)&&!seen.has(p.key)&&Array.isArray(p.chunks)&&p.chunks.length<=4095&&Array.isArray(p.counts)&&p.counts.length===4&&p.counts.every(v=>Number.isSafeInteger(v)&&v>=0),'plan receipt');seen.add(p.key);let prior=-1,counts=[0,0,0,0];
  for(const c of p.chunks){req(Number.isInteger(c.root)&&c.root>=0&&c.root<rootCount&&[0,1].includes(c.phase)&&(!c.phase||c.root%90===89)&&c.root*2+c.phase>prior&&c.refs?.length===4,'chunk order');prior=c.root*2+c.phase;for(const [role,r]of c.refs.entries())if(r!==null){req(r?.length===2&&hex(r[0])&&index.assets[r[1]]?.role===role,'role reference');refs.add(r[1]);counts[role]+=index.assets[r[1]].rawCount;}}
  req(same(counts,p.counts),'raw counts');
 }
 req(refs.size===Object.keys(index.assets).length,'unused asset');
 return index;
}
// Prepare a complete final-cell table. Offsets are allocated in original
// root/role order before parallel or out-of-order bundle arrival. Each
// compressed bundle/member is consumed once, no resident decoded cache.
export async function preparePackedStrokePlan(index,frame,world,{context,options,loadBundle,decodeMember,signal,maxWorkingBytes=36*1024*1024}={}){
 if(!world?.certificate||!frame||!(context?.camera?.view?.zoom<5)||!context.coarseAdmitted||typeof loadBundle!=='function'||typeof decodeMember!=='function'||!options?.lods?.length)return null;
 if(!options.lods.every((o,i)=>i<2&&o.toleranceRoot===PACKED_STROKE_LODS[i].toleranceRoot&&o.maxSpanRoot===PACKED_STROKE_LODS[i].maxSpanRoot&&o.cellRoots===PACKED_STROKE_LODS[i].cellRoots&&Number.isFinite(o.maxBytes)&&o.maxBytes>0)||!(options.maxTotalBytes>0))return null;
 const p=index.plans.find(r=>r.key===frame.key);if(!p)return null;
 signal?.throwIfAborted();const states=options.lods.map(o=>({...o,total:0,groups:new Map(),dropped:false})),jobs=new Map();let total=0;
 function drop(s){total-=s.total;s.total=0;s.groups.clear();s.dropped=true;}
 for(const c of p.chunks){for(const [role,r]of c.refs.entries())if(r)req(r[0]===packedStrokeDependency(frame,c.root,c.phase,role),'root/seam identity');
  for(let k=0;k<states.length;k++){const s=states[k];if(s.dropped)continue;const n=c.refs.reduce((sum,r)=>sum+(r?index.assets[r[1]].lods[k]:0),0),bytes=n*36;if(!n)continue;
   if(k===0&&total+bytes>options.maxTotalBytes)for(const f of states.slice(1).reverse())if(!f.dropped&&total+bytes>options.maxTotalBytes)drop(f);
   if(s.total+bytes>s.maxBytes||total+bytes>options.maxTotalBytes){if(k===0)return null;drop(s);continue;}
   s.total+=bytes;total+=bytes;const cell=Math.floor(c.root%90/s.cellRoots)+':'+Math.floor(Math.floor(c.root/90)/s.cellRoots);
   for(const [role,r]of c.refs.entries()){if(!r)continue;const a=index.assets[r[1]],n=a.lods[k];if(!n)continue;const lane=role>=2?role-1:0,key=cell+':'+lane;let g=s.groups.get(key);if(!g)s.groups.set(key,g={size:0,hydroRole:lane?lane+1:0,bounds:[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity]});
    const at=g.size;g.size+=n*9;let targets=jobs.get(r[1]);if(!targets)jobs.set(r[1],targets=[]);targets.push({s,g,at,k});
   }
  }
 }
 req(total<=limit,'total LOD bytes');
 const byBundle=new Map();let peakScratch=0;
 for(const [id,targets]of jobs){if(!targets.some(t=>!t.s.dropped))continue;const a=index.assets[id],key=a.bundle.sha256;let g=byBundle.get(key);if(!g)byBundle.set(key,g={bundle:a.bundle,ids:[],scratch:0});g.ids.push(id);// Outer transport holds bounded compressed input and decoded output
 // (plus their stream/copy scratch) once; each member is only a view.
 // Identity transport retains the original one-member inflate allowance.
 const b=a.bundle,scratch=b.memberEncoding==='decoded'?2*(b.compressedBytes+b.decodedBytes):b.compressedBytes+a.decodedBytes+a.compressedBytes;g.scratch=Math.max(g.scratch,scratch);peakScratch=Math.max(peakScratch,scratch);}
 if(total+peakScratch>maxWorkingBytes)return null;
 for(const s of states)if(!s.dropped)for(const g of s.groups.values())g.rows=new Float32Array(g.size);
 const dicts=[world.territory,world.physical].map(d=>new Map(d.map((v,i)=>[JSON.stringify(v),i])));
 // Only already-admitted required groups. A single lookahead may share
 // this transaction's scratch when the two complete worst-case charges fit.
 // Maintain ordered consumption/validation and await every started transport
 // before the reservation is released, including error or supersession.
 const queue=[...byBundle.values()],controller=new AbortController(),abort=()=>controller.abort(signal.reason);
 signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 let pending=null;const start=g=>{const job=Promise.resolve().then(()=>{controller.signal.throwIfAborted();return loadBundle(g.bundle,controller.signal);});job.catch(()=>{});return job;};
 try{for(let q=0;q<queue.length;q++){
  const {bundle,ids,scratch}=queue[q];controller.signal.throwIfAborted();const current=pending??start(queue[q]);pending=null;
  if(q+1<queue.length&&total+scratch+queue[q+1].scratch<=maxWorkingBytes)pending=start(queue[q+1]);
  const whole=await current;req(whole instanceof ArrayBuffer&&whole.byteLength===bundle.decodedBytes&&await byteHash(whole)===(bundle.decodedSha256??bundle.sha256),'bundle transfer');
  for(const id of ids){signal?.throwIfAborted();const a=index.assets[id];let raw;if(bundle.memberEncoding==='decoded'){raw=new Uint8Array(whole,a.bundleOffset,a.decodedBytes);}else{const packed=new Uint8Array(whole,a.bundleOffset,a.compressedBytes);req(await byteHash(packed)===id,'compressed member');raw=await decodeMember(a,packed,signal);}req(raw?.byteLength===a.decodedBytes&&await byteHash(raw)===a.decodedSha256,'decoded receipt');const m=decodePackedStrokeRole(raw);req(same(packedStrokeMemberReceipt(m),{role:a.role,lods:a.lods,rawCount:a.rawCount}),'member descriptor');
   const refs=m.slots.map(v=>{const r=dicts[m.role===0?0:1].get(JSON.stringify(v));req(r!==undefined,'unbound semantic sample');return r;});
   for(const {s,g,at,k}of jobs.get(id)){if(s.dropped)continue;const l=m.lods[k];for(let j=0,i=at;j<l.count*8;j+=8,i+=9){for(let q=0;q<6;q++){const f=l.get(j+q);req(Number.isFinite(f)&&Math.abs(f)<=1,'endpoint coordinate');g.rows[i+q]=f;}const x=l.get(j+6),y=l.get(j+7);req(Number.isInteger(x)&&Number.isInteger(y)&&refs[x]!==undefined&&refs[y]!==undefined&&refs[x]!==refs[y],'semantic transition');g.rows[i+6]=refs[x];g.rows[i+7]=refs[y];g.rows[i+8]=m.role;}
    for(let q=0;q<3;q++){g.bounds[q]=Math.min(g.bounds[q],l.bounds[q]);g.bounds[q+3]=Math.max(g.bounds[q+3],l.bounds[q+3]);}
   }
  }
 }}finally{controller.abort();signal?.removeEventListener('abort',abort);if(pending)await pending.catch(()=>{});}
 signal?.throwIfAborted();return {lods:states.filter(s=>!s.dropped).map(s=>({cells:[...s.groups].map(([key,g])=>({key,rows:g.rows,bounds:g.bounds,hydro:g.hydroRole>0,hydroRole:g.hydroRole})),counts:p.counts,bytes:s.total,segments:s.total/36,toleranceRoot:s.toleranceRoot,maxSpanRoot:s.maxSpanRoot})),counts:p.counts,bytes:total};
}
