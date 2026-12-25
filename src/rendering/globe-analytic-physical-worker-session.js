import {packVectorCell} from './analytic-vector-pack.js';
import {createPhysicalBandReader} from './globe-analytic-physical-band-reader.js';
import {createCanonicalTileCompiler,queryCanonicalCell} from './globe-analytic-compiler.js';
import {analyticTileAddress} from './analytic-globe-raster.js';
import {createGlobeCamera} from './globe-camera.js';
import {tileBounds,num} from './globe-analytic-rational.js';
const ROLES=['land','water','lake'];
const k=a=>[a.depth,a.x,a.y].join('/');
const fail=m=>{throw Error('Physical viewport worker: '+m);};
const waitTask=()=>new Promise(r=>setTimeout(r,0));
function waiter(shared,signal){
 if(!signal)return shared;
 signal.throwIfAborted();return new Promise((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason??new DOMException('Physical waiter cancelled','AbortError'));};
  signal.addEventListener('abort',abort,{once:true});
  Promise.resolve(shared).then(v=>{signal.removeEventListener('abort',abort);resolve(v);},e=>{signal.removeEventListener('abort',abort);reject(e);});
 });
}
export function createPhysicalViewportWorkerSession({manifest,manifestSha256,sourceDigest,day,readVerifiedChunk,rootDepth=-4,options={},maxBandSets=2,maxRoots=128,maxRootBytes=64*1024*1024,maxPixels=1024*1024}={}){
 if(!/^[a-f0-9]{64}$/.test(sourceDigest??'')||!Number.isInteger(rootDepth)||rootDepth< -4||rootDepth>0||![maxBandSets,maxRoots,maxRootBytes,maxPixels].every(n=>Number.isSafeInteger(n)&&n>0))fail('invalid session configuration');
 const reader=createPhysicalBandReader(manifest,manifestSha256,readVerifiedChunk),baseFrame=reader.frame(day),lifetime=new AbortController();
 let disposed=false,generation=0,rootBytes=0;
 const bands=new Map(),roots=new Map(),pendingBands=new Map(),pendingRoots=new Map();
 const live=()=>{if(disposed)throw new DOMException('Physical session disposed','AbortError');};
 async function compilerSet(a,roles=ROLES){
  const [,min,,max]=tileBounds(a).map(num),key=[min,max].join('/');
  // Requests may overlap with exact picking. Finish an in-flight band
  // admission before extending its compiler set with unrequested roles.
  while(pendingBands.has(key))await pendingBands.get(key);
  const compilers=bands.get(key)??{},needed=roles.filter(role=>!Object.hasOwn(compilers,role));
  if(!needed.length){if(bands.has(key)){bands.delete(key);bands.set(key,compilers);}return compilers;}
  const job=(async()=>{
   for(const role of needed){const scope=await reader.readScope(day,role,min,max,{signal:lifetime.signal});live();compilers[role]=createCanonicalTileCompiler(scope,options);}
   if(bands.has(key))bands.delete(key);
   while(bands.size>=maxBandSets){const [old,set]=bands.entries().next().value;for(const c of Object.values(set))c.releaseDate();bands.delete(old);}
   bands.set(key,compilers);return compilers;
  })().finally(()=>pendingBands.delete(key));pendingBands.set(key,job);return job;
 }
 async function cellsFor(a,signal){
  live();signal?.throwIfAborted();const key=k(a),old=roots.get(key);
  if(old){roots.delete(key);roots.set(key,old);return old.cells;}
  if(pendingRoots.has(key))return waiter(pendingRoots.get(key),signal);
  const job=(async()=>{
   const cs=await compilerSet(a);live();const cells={};
   for(const role of ROLES)cells[role]=cs[role].materialize(day,a);
   const bytes=JSON.stringify(cells).length*2;
   if(bytes<=maxRootBytes){while(roots.size&&(roots.size>=maxRoots||rootBytes+bytes>maxRootBytes)){const [old,v]=roots.entries().next().value;rootBytes-=v.bytes;roots.delete(old);}roots.set(key,{cells,bytes});rootBytes+=bytes;}
   return cells;
  })().finally(()=>pendingRoots.delete(key));pendingRoots.set(key,job);return waiter(job,signal);
 }
 function sample(cells,p,direct=false){
  const water=[];let land=false;
  for(const role of ROLES){
   const q=direct?cells[role](p):queryCanonicalCell(cells[role],p);
   if(q.kind==='hold')fail(q.reason??'physical source hold');
   if(!['face','boundary'].includes(q.kind)||!Array.isArray(q.faces))fail('invalid exact physical face result');
   if(role==='land'){land=q.faces.length>0;continue;}
   for(const id of q.faces){const item=baseFrame.palette[role][id];if(!item||typeof item.id!=='string')fail('missing physical palette identity');water.push(item.id);}
  }
  return Object.freeze({land,waters:Object.freeze([...new Set(water)])});
 }
 async function prepare({view,width,height,viewportWidth=width,viewportHeight=height,safeInsets={},poseKey},{signal}={}){
  live();const token=++generation;
  const check=()=>{live();signal?.throwIfAborted();if(token!==generation)throw new DOMException('Physical frame superseded','AbortError');};
  try{
   if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0)||width*height>maxPixels||typeof poseKey!=='string')fail('invalid viewport raster budget');
   const safe=Object.fromEntries(['top','right','bottom','left'].map(x=>[x,Number(safeInsets[x]??0)]));
   if(Object.values(safe).some(n=>!Number.isFinite(n)||n<0)||safe.left+safe.right>=viewportWidth||safe.top+safe.bottom>=viewportHeight)fail('invalid safe insets');
   const camera=createGlobeCamera(view,{width:viewportWidth,height:viewportHeight,...safe}),count=width*height,slots=new Uint32Array(count),lon=new Float64Array(count),lat=new Float64Array(count),next=new Int32Array(count),groups=new Map();
   const samples=[{land:false,waters:[]}],table=new Map([[JSON.stringify(samples[0]),0]]);
   for(let y=0;y<height;y++){
    for(let x=0;x<width;x++){
     check();const p=camera.screenToGeo([(x+.5)*viewportWidth/width,(y+.5)*viewportHeight/height]);if(!p)continue;
     const i=y*width+x,a=analyticTileAddress(p,rootDepth),key=k(a);let g=groups.get(key);
     if(!g){g={a,first:-1,last:-1};groups.set(key,g);}lon[i]=p[0];lat[i]=p[1];next[i]=-1;if(g.first<0)g.first=i;else next[g.last]=i;g.last=i;
    }
    if((y+1)%8===0){await waitTask();check();}
   }
   let n=0;
   for(const g of [...groups.values()].sort((a,b)=>a.a.y-b.a.y||a.a.x-b.a.x)){
    const cs=await compilerSet(g.a);check();const samplers=Object.fromEntries(ROLES.map(role=>[role,cs[role].displaySampler(day)]));check();
    for(let i=g.first;i>=0;i=next[i]){check();const s=sample(samplers,[lon[i],lat[i]],true),key=JSON.stringify(s);let slot=table.get(key);if(slot===undefined){slot=samples.length;table.set(key,slot);samples.push(s);}slots[i]=slot;if(++n>=width*8){n=0;await waitTask();check();}}
   }
   const frame=reader.frame(day,{zoom:Math.max(0,view.zoom),lakesVisible:true});
   return {status:'ready',day,sourceDigest,poseKey,slots,samples,palette:frame.palette};
  }catch(e){return {status:e?.name==='AbortError'?'superseded':'held',reason:e.message};}
 }
 async function pick({coordinate},{signal}={}){
  live();signal?.throwIfAborted();if(!Array.isArray(coordinate)||coordinate.length!==2||!coordinate.every(Number.isFinite)||coordinate[1]<-90||coordinate[1]>90)fail('invalid pick');
  const p=[((coordinate[0]+180)%360+360)%360-180,coordinate[1]],cells=await cellsFor(analyticTileAddress(p,rootDepth),signal);signal?.throwIfAborted();live();
  const s=sample(cells,p);return {status:'ready',ids:s.waters,land:s.land};
 }
 async function vectorRoots({addresses,rolesByAddress,includePalette=true},{signal}={}){
  live();if(typeof includePalette!=='boolean')fail('invalid vector palette demand');if(!Array.isArray(addresses)||addresses.length>4050||addresses.some(a=>!Number.isInteger(a.depth)||a.depth<rootDepth||a.depth>0))fail('invalid vector root demand');
  if(rolesByAddress!==undefined&&(!Array.isArray(rolesByAddress)||rolesByAddress.length!==addresses.length||rolesByAddress.some(roles=>!Array.isArray(roles)||new Set(roles).size!==roles.length||roles.some(role=>!ROLES.includes(role)))))fail('invalid vector role demand');
  const rows=[];let sliceStart=performance.now(),sliceRoots=0;for(const [i,address] of addresses.entries()){
   signal?.throwIfAborted();const wanted=rolesByAddress?.[i]??ROLES,roles={};
   if(wanted.length){const compilers=await compilerSet(address,wanted);for(const role of wanted){const c=compilers[role];signal?.throwIfAborted();try{roles[role]=c.materializeVectorDisplay(day,address);}catch{roles[role]=packVectorCell(await c.materializeAsync(day,address,{signal}));}}}
   rows.push({address,roles});
   if(++sliceRoots>=8||performance.now()-sliceStart>=12){await waitTask();live();signal?.throwIfAborted();sliceRoots=0;sliceStart=performance.now();}
  }
  return {sourceDigest,day,rows,...(includePalette?{palette:baseFrame.palette}:{})};
 }
 return Object.freeze({prepare,pick,vectorRoots,palette:o=>reader.frame(day,o).palette,dispose(){disposed=true;generation++;lifetime.abort();for(const b of bands.values())for(const c of Object.values(b))c.releaseDate();bands.clear();roots.clear();rootBytes=0;}});
}
