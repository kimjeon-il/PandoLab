import {verifyCanonicalCell} from './globe-analytic-compiler.js';
// Analytic, dated color raster over the globe's inverse projection. The raster
// is a display cache only; picking always reads exact registered source cells.
const hash=/^[a-f0-9]{64}$/,validDepth=d=>Number.isInteger(d)&&d>=-4&&d<=20;
const step=d=>.25*2**(-d),grid=d=>[Math.round(360/step(d)),Math.round(180/step(d))];
const key=a=>[a.depth,a.x,a.y].join('/'),sameAddress=(a,b)=>a?.depth===b.depth&&a?.x===b.x&&a?.y===b.y;
const wrap=x=>((x+180)%360+360)%360-180,clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const fail=reason=>{throw Error('Analytic raster: '+reason);};
function coordinate(p){if(!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite)||p[1]<-90||p[1]>90)fail('invalid geographic coordinate');return [wrap(p[0]),p[1]];}
export function analyticTileAddress(point,depth=-4){
 if(!validDepth(depth))fail('invalid tile depth');const [x,y]=coordinate(point),[nx,ny]=grid(depth),size=step(depth);
 return Object.freeze({depth,x:clamp(Math.floor((x+180)/size),0,nx-1),y:clamp(Math.floor((y+90)/size),0,ny-1)});
}
// Conservative viewport bounds, wrapping longitude and clamping poles. No
// fixed world-wide eager requests. Large demands fail rather than silently
// choose a less accurate approximation.
export function planAnalyticTileDemand(camera,{rootDepth=-4,maxTiles=4096}={}){
 if(!validDepth(rootDepth)||!Number.isSafeInteger(maxTiles)||maxTiles<1)fail('invalid viewport tile budget');
 const b=camera?.geographicBounds?.();if(!Array.isArray(b)||b.length!==4||!b.every(Number.isFinite)||b[1]>b[3]||b[0]>b[2])fail('invalid viewport bounds');
 const [w,s,e,n]=b,[nx,ny]=grid(rootDepth),size=step(rootDepth),ys=clamp(Math.floor((s+90)/size),0,ny-1),yn=clamp(Math.floor((n+90)/size),0,ny-1);
 const start=Math.floor((w+180)/size),end=Math.floor((e+180)/size),count=Math.min(nx,end-start+1);
 if(count*(yn-ys+1)>maxTiles)fail('viewport tile budget exceeded');
 const out=[];for(let y=ys;y<=yn;y++)for(let i=0;i<count;i++)out.push(Object.freeze({depth:rootDepth,x:((start+i)%nx+nx)%nx,y}));
 return Object.freeze(out);
}
function asRGBA(v,label){if(!Array.isArray(v)||v.length!==4||v.some(x=>!Number.isInteger(x)||x<0||x>255))fail('invalid '+label+' color');return v;}
function chainAt(histories,face,day){const rows=histories?.get?.(face)??histories?.[face]??[];const h=rows.find(p=>p.from<=day&&day<=p.to);return h?.ids??[];}
function paintAt(paints,id){return paints?.get?.(id)??paints?.[id];}
function visibleChain(chain,paints){return chain.filter(id=>{const p=paintAt(paints,id);return p&&p.visible!==false;});}
function ownerResult(sample,{day,histories,paintById}){
 if(sample.kind==='outside')return{owners:[],owner:null,boundary:false};
 const rows=sample.faces.map(face=>({face,chain:visibleChain(chainAt(histories,face,day),paintById)})).filter(x=>x.chain.length);
 const owners=[...new Set(rows.flatMap(x=>[...x.chain].reverse()))];
 if(sample.kind==='boundary')return{owners,owner:null,boundary:true};
 const preferred=rows.find(x=>x.face===sample.face);
 if(preferred)return{owners,owner:preferred.chain.at(-1),boundary:false};
 // A hidden/expired face may reveal an independently active enclosing face.
 // If the remaining active chains are unrelated, source mapping is ambiguous.
 rows.sort((a,b)=>b.chain.length-a.chain.length);
 if(rows.some(x=>!x.chain.every((id,i)=>rows[0].chain[i]===id)))fail('ambiguous active ownership');
 return{owners,owner:rows[0]?.chain.at(-1)??null,boundary:false};
}
const outside=Object.freeze({kind:'outside',face:0,faces:Object.freeze([])});
function sampleResult(r){
 if(r?.kind==='hold')fail(r.reason||'source hold');
 if(!r||!['face','boundary'].includes(r.kind)||!Array.isArray(r.faces)||r.faces.some(x=>!Number.isSafeInteger(x)||x<=0)||new Set(r.faces).size!==r.faces.length||r.kind==='face'&&(!Number.isSafeInteger(r.face)||r.face!==0&&!r.faces.includes(r.face)))fail('invalid exact source query result');
 return Object.freeze({kind:r.kind,face:r.kind==='face'?r.face:0,faces:Object.freeze([...r.faces])});
}
const sampleKey=s=>JSON.stringify([s.kind,s.face,s.faces,s.physical??null]);
const isPromise=x=>x&&typeof x.then==='function';
const yieldTask=()=>new Promise(resolve=>setTimeout(resolve,0));
export function createAnalyticGlobeRaster({loadCell,rootHash=null,loadRoot=null,queryCanonicalCell,loadCertifiedRoot=null,loadDisplaySampler=null,queryPhysicalSample=null,verifyCell=verifyCanonicalCell,rootDepth=-4,maxDepth=20,maxTiles=4096,maxCells=512,maxCacheBytes=32*1024*1024,maxPixels=1024*1024,rowsPerYield=8,yieldFrame=yieldTask}={}){
 if(![loadCell,queryCanonicalCell,verifyCell,yieldFrame].every(x=>typeof x==='function')||typeof rootHash!=='function'&&typeof loadRoot!=='function'||loadCertifiedRoot!==null&&typeof loadCertifiedRoot!=='function'||loadDisplaySampler!==null&&typeof loadDisplaySampler!=='function'||queryPhysicalSample!==null&&typeof queryPhysicalSample!=='function'||!validDepth(rootDepth)||!validDepth(maxDepth)||maxDepth<rootDepth||![maxTiles,maxCells,maxCacheBytes,maxPixels,rowsPerYield].every(x=>Number.isSafeInteger(x)&&x>0))fail('invalid analytic raster configuration');
 let accepted=null,generation=0,disposed=false,cachedBytes=0;
 const cache=new Map(),pending=new Map(),rootDigests=new Map(),uniformSamples=new WeakMap(),certifiedSamples=new WeakMap(),lifetime=new AbortController();
 const preparedFrames=new WeakSet();
 function clearCache(){cache.clear();rootDigests.clear();cachedBytes=0;}
 function assertLive(){if(disposed)throw new DOMException('Raster disposed','AbortError');}
 function request(a,expectedSha256){assertLive();if(!hash.test(expectedSha256??''))fail('missing verified tile digest '+key(a));
   const k=key(a)+':'+expectedSha256,prior=cache.get(k);if(prior){cache.delete(k);cache.set(k,prior);return prior.cell;}
   if(pending.has(k))return pending.get(k);
   const work=Promise.resolve(loadCell(a,{signal:lifetime.signal,expectedSha256})).then(cell=>{
     assertLive();if(cell?.schemaVersion!==1||!sameAddress(a,cell.address)||cell.sha256!==expectedSha256||!cell.payload||!verifyCell(cell))fail('tile identity/hash mismatch '+key(a));
     // Loader verifies actual transport bytes against the digest before
     // returning the cell. This layer verifies the signed address binding.
     const bytes=JSON.stringify(cell).length*2;if(bytes<=maxCacheBytes){while(cache.size&&(cache.size>=maxCells||cachedBytes+bytes>maxCacheBytes)){const [old,r]=cache.entries().next().value;cache.delete(old);cachedBytes-=r.bytes;}cache.set(k,{cell,bytes});cachedBytes+=bytes;}return cell;
   }).finally(()=>pending.delete(k));pending.set(k,work);return work;
 }
 function query(point,{signal}={}){
 const p=coordinate(point);
 function withPhysical(result){if(!queryPhysicalSample)return result;const append=physical=>{signal?.throwIfAborted();if(physical?.kind==='hold')fail(physical.reason||'physical source hold');return Object.freeze({...result,physical});};const physical=queryPhysicalSample(p,{signal});return isPromise(physical)?physical.then(append):append(physical);}
 function descend(a,expected){signal?.throwIfAborted();function inspect(cell){signal?.throwIfAborted();const kind=cell.payload.kind;if(kind!=='branch'){let result=kind==='uniform'?uniformSamples.get(cell):undefined;if(!result){result=sampleResult(queryCanonicalCell(cell,p));if(kind==='uniform')uniformSamples.set(cell,result);}return withPhysical(result);}if(a.depth>=maxDepth)fail('tile subdivision limit');const child=analyticTileAddress(p,a.depth+1),refs=cell.payload.children;if(!Array.isArray(refs))fail('missing tile children');const matching=refs.filter(r=>sameAddress(r.address,child));if(matching.length!==1||!hash.test(matching[0].sha256??''))fail('missing or ambiguous verified tile child');return descend(child,matching[0].sha256);}const cell=request(a,expected);return isPromise(cell)?cell.then(inspect):inspect(cell);}
 const a=analyticTileAddress(p,rootDepth);
 function canonical(){const known=rootHash?.(a)??rootDigests.get(key(a));if(known)return descend(a,known);if(!loadRoot)fail('missing verified root '+key(a));return Promise.resolve(loadRoot(a,{signal:lifetime.signal})).then(cell=>{signal?.throwIfAborted();if(!sameAddress(a,cell?.address)||!hash.test(cell?.sha256??'')||!verifyCell(cell))fail('invalid derived root');rootDigests.set(key(a),cell.sha256);return descend(a,cell.sha256);});}
 if(!loadCertifiedRoot)return canonical();
 const use=root=>{signal?.throwIfAborted();if(!root)return canonical();const q=root.query(p);let result=q&&certifiedSamples.get(q);if(!result){result=sampleResult(q);certifiedSamples.set(q,result);}return withPhysical(result);};
 const root=loadCertifiedRoot(a,{signal});return isPromise(root)?root.then(use):use(root);
 }
 function acceptFrame(frame){
   if(disposed||!preparedFrames.has(frame)||frame.generation!==generation)return false;
   accepted=frame;return true;
 }
 async function prepareViewport(camera,{width,height,viewportWidth=width,viewportHeight=height,isCurrent=()=>true,signal,commit=true}={}){
   const token=++generation;const check=()=>{assertLive();if(signal?.aborted||token!==generation||!isCurrent())throw new DOMException('Viewport superseded','AbortError');};
   try{check();if(![width,height].every(x=>Number.isSafeInteger(x)&&x>0)||width*height>maxPixels||![viewportWidth,viewportHeight].every(x=>Number.isFinite(x)&&x>0)||typeof camera?.screenToGeo!=='function')fail('raster pixel budget or viewport invalid');
     const demand=planAnalyticTileDemand(camera,{rootDepth,maxTiles});
     // Load only cells hit by actual screen samples; the conservative demand
     // list is returned for an external prioritized scheduler if desired.
     const slots=new Uint32Array(width*height),samples=[outside],table=new Map([[sampleKey(outside),0]]),sampleSlots=new WeakMap([[outside,0]]);
     // Group inverse-projected screen samples by source latitude/root. A
     // curved globe scanline can alternate among many bands; sampling in
     // screen order repeatedly evicted and rebuilt the exact source index.
     // Fixed-size typed arrays bound temporary memory independently of geometry.
     const lon=new Float64Array(width*height),lat=new Float64Array(width*height),next=new Int32Array(width*height),groups=new Map();
     for(let y=0;y<height;y++){
       for(let x=0;x<width;x++){
         check();const p=camera.screenToGeo([(x+.5)*viewportWidth/width,(y+.5)*viewportHeight/height]);if(!p)continue;
         const i=y*width+x,a=analyticTileAddress(p,rootDepth),k=key(a);let g=groups.get(k);
         if(!g){g={a,first:-1,last:-1};groups.set(k,g);}
         lon[i]=p[0];lat[i]=p[1];next[i]=-1;if(g.first<0)g.first=i;else next[g.last]=i;g.last=i;
       }
       if((y+1)%rowsPerYield===0){await yieldFrame();check();}
     }
     if(groups.size>maxTiles)fail('actual viewport tile budget exceeded');
     let sinceYield=0;
     for(const g of [...groups.values()].sort((a,b)=>a.a.y-b.a.y||a.a.x-b.a.x)){
       let direct=null;
       if(loadDisplaySampler&&!queryPhysicalSample){
         const certified=loadCertifiedRoot?await loadCertifiedRoot(g.a,{signal}):null;check();
         if(!certified){direct=await loadDisplaySampler(g.a,{signal});check();if(typeof direct!=='function')fail('missing verified display sampler');}
       }
       for(let i=g.first;i>=0;i=next[i]){
         check();const p=[lon[i],lat[i]];let value;
         if(direct){const q=direct(p);if(q.kind==='hold'){const checked=query(p,{signal});if(isPromise(checked))await checked;fail(q.reason);}value=sampleResult(q);}else value=query(p,{signal});
         const r=isPromise(value)?await value:value;check();
         let slot=sampleSlots.get(r);
         if(slot===undefined){const k=sampleKey(r);slot=table.get(k);if(slot===undefined){slot=samples.length;table.set(k,slot);samples.push(r);}sampleSlots.set(r,slot);}
         slots[i]=slot;if(++sinceYield>=width*rowsPerYield){sinceYield=0;await yieldFrame();check();}
       }
     }
     check();const frame=Object.freeze({status:'ready',camera,width,height,viewportWidth,viewportHeight,demand,slots,samples:Object.freeze(samples),generation:token});
     preparedFrames.add(frame);if(commit)acceptFrame(frame);return frame;
   }catch(e){if(e?.name==='AbortError'||token!==generation||!isCurrent())return{status:'superseded'};return{status:'held',reason:e.message};}
 }
 function colorize(frame,style){
   if(frame?.status!=='ready')fail('unaccepted sample frame');
   const background=asRGBA(style.backgroundRGBA??[0,0,0,0],'background'),boundary=asRGBA(style.boundaryRGBA??background,'boundary'),colors=frame.samples.map(s=>{
     const own=ownerResult(s,style);let rgba=own.boundary?boundary:own.owner?asRGBA(paintAt(style.paintById,own.owner).rgba,'owner'):background;
     if(style.composePhysicalSample)rgba=asRGBA(style.composePhysicalSample(s.physical,{...style,rgba,owner:own.owner,boundary:own.boundary,outside:s.kind==='outside'}),'physical composition');return rgba;
   });
   const bytes=new Uint8Array(frame.slots.length*4);for(let i=0;i<frame.slots.length;i++)bytes.set(colors[frame.slots[i]],i*4);return bytes;
 }
 async function pick(point,{coordinate:direct=false,camera=accepted?.camera,signal,isCurrent=()=>true,...style}={}){
   try{assertLive();if(!isCurrent()||signal?.aborted)return{status:'superseded'};const p=direct?point:camera?.screenToGeo?.(point);if(!p)return{status:'ready',coordinate:null,owners:[],owner:null,boundary:false};const r=await query(p,{signal});if(!isCurrent()||signal?.aborted)return{status:'superseded'};
     return{status:'ready',coordinate:p,faces:r.faces,physical:r.physical,...ownerResult(r,style)};
   }catch(e){return{status:e?.name==='AbortError'?'superseded':'held',reason:e.message};}
 }
 return Object.freeze({prepareViewport,acceptFrame,colorize,pick,acceptedFrame:()=>accepted,clearCache,stats:()=>({cached:cache.size,cachedBytes,pending:pending.size}),dispose(){disposed=true;generation++;lifetime.abort();clearCache();accepted=null;}});
}
