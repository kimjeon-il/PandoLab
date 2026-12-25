import {createCertifiedViewportPort} from './analytic-certified-viewport-port.js';
import {createAnalyticBandCellLoader} from './analytic-band-cell-loader.js';
import {createAnalyticGlobeRaster,analyticTileAddress,planAnalyticTileDemand} from './analytic-globe-raster.js';
import {createGlobeCamera} from './globe-camera.js';
import {rasterizeAnalyticSourceStrokes} from './analytic-source-strokes.js';
import {queryCanonicalCell} from './globe-analytic-compiler.js';

const fail=m=>{throw Error('Analytic viewport worker: '+m);};
// A finer root is only a demand partition. It never changes the admitted
// source band or exact compiler constraints. Keep the manifest base as floor.
export function chooseAdaptiveRootDepth(camera,baseDepth,{maxRootDemand=16}={}){
 if(!Number.isInteger(baseDepth)||baseDepth< -4||baseDepth>0||!Number.isSafeInteger(maxRootDemand)||maxRootDemand<1||maxRootDemand>4096)fail('invalid adaptive root configuration');
 for(let depth=0;depth>baseDepth;depth--){try{planAnalyticTileDemand(camera,{rootDepth:depth,maxTiles:maxRootDemand});return depth;}catch(e){if(e.message!=='Analytic raster: viewport tile budget exceeded')throw e;}}
 return baseDepth;
}
export async function createAnalyticViewportWorkerSession(args){
 const loader=await createAnalyticBandCellLoader(args),rootDepth=args.rootDepth??-4;
 let certified;try{certified=await createCertifiedViewportPort({certified:args.certified,sourceDigest:args.sourceDigest,catalogSha256:args.catalogSha256,sourceArchiveSha256:args.manifestSha256,day:args.day,compilerOptions:args.options??{},rootDepth,getCertifiedPacked:args.getCertifiedPacked,ensureOwnerScope:loader.ensureOwnerScope,ownerIds:loader.ownerIds});}catch(error){loader.clear();throw error;}
 const adaptive=args.adaptiveRootDepth===true;
 let raster=null,rasterDepth=null,lastPreparedDepth=rootDepth,generation=0,closed=false;
 function rasterFor(depth){if(rasterDepth!==depth){raster?.dispose();const port=loader.portForDepth(depth);raster=createAnalyticGlobeRaster({rootDepth:depth,...port,queryCanonicalCell,loadCertifiedRoot:certified?.loadCertifiedRoot??null});rasterDepth=depth;}return raster;}
 function live(){if(closed)throw new DOMException('Viewport worker closed','AbortError');}
 async function prepare({view,width,height,viewportWidth=width,viewportHeight=height,safeInsets={}},{signal}={}){
  live();const token=++generation;
  const safe=Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(safeInsets[k]??0)]));
  if(Object.values(safe).some(n=>!Number.isFinite(n)||n<0)||safe.left+safe.right>=viewportWidth||safe.top+safe.bottom>=viewportHeight)fail('invalid viewport safe insets');
  const camera=createGlobeCamera(view,{width:viewportWidth,height:viewportHeight,...safe});
  const depth=adaptive?chooseAdaptiveRootDepth(camera,rootDepth):rootDepth;
  const frame=await rasterFor(depth).prepareViewport(camera,{width,height,viewportWidth,viewportHeight,signal,isCurrent:()=>!closed&&token===generation,commit:false});
  if(frame.status!=='ready')return frame;
  lastPreparedDepth=depth;
  const ids=[...new Set(frame.samples.flatMap(s=>s.faces))].sort((a,b)=>a-b);
  const histories=ids.map(face=>[face,[{from:args.day,to:args.day,ids:loader.ownerIds(face)}]]);
  // Camera contains functions; only scalar inputs and transferable samples
  // leave the worker. Ownership is source-pinned to this exact session day.
  return {status:'ready',day:args.day,sourceDigest:args.sourceDigest,rootDepth:depth,width,height,viewportWidth,viewportHeight,safeInsets:safe,slots:frame.slots,samples:frame.samples,histories};
 }
 async function pick({coordinate,rootDepth:requestedDepth=lastPreparedDepth},{signal}={}){
  live();if(!Array.isArray(coordinate)||coordinate.length!==2||!coordinate.every(Number.isFinite)||coordinate[1]<-90||coordinate[1]>90)fail('invalid pick');
  coordinate=[((coordinate[0]+180)%360+360)%360-180,coordinate[1]];
  if(!Number.isInteger(requestedDepth)||requestedDepth<rootDepth||requestedDepth>0||!adaptive&&requestedDepth!==rootDepth)fail('invalid pick root depth');
  const a=analyticTileAddress(coordinate,requestedDepth),prebuilt=certified?await certified.loadCertifiedRoot(a,{signal}):null;
  const root=prebuilt?null:await loader.portForDepth(requestedDepth).loadRoot(a,{signal});signal?.throwIfAborted();live();const hit=prebuilt?prebuilt.query(coordinate):queryCanonicalCell(root,coordinate);
  if(hit.kind==='hold')return hit;
  return {...hit,owners:hit.faces.map(face=>[face,loader.ownerIds(face)])};
 }
 async function strokes({view,width,height,viewportWidth=width,viewportHeight=height,safeInsets={},paint,styles},{signal}={}){
  live();const token=generation;
  const camera=createGlobeCamera(view,{width:viewportWidth,height:viewportHeight,...Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(safeInsets[k]??0)]))});
  const result=await rasterizeAnalyticSourceStrokes({camera,day:args.day,width,height,viewportWidth,viewportHeight,paint,styles,bands:args.manifest.bands.map(b=>b.bounds).reverse(),readScope:loader.readStrokeScope,signal});signal?.throwIfAborted();live();
  if(token!==generation)throw new DOMException('Stroke pose superseded','AbortError');
  return {...result,day:args.day,sourceDigest:args.sourceDigest};
 }
 async function vectorRoots({addresses},{signal}={}){
  live();if(!Array.isArray(addresses)||addresses.length>4050)fail('invalid vector root demand');
  const rows=[],faces=new Set();let sliceStart=performance.now(),sliceRoots=0;for(const a of addresses){
   signal?.throwIfAborted();const pack=await loader.loadVectorPack(a,{signal});rows.push({address:a,pack});for(const v of pack.samples)for(const f of v.faces)faces.add(f);
   // Yield after a bounded CPU slice, not after every cheap uniform root.
   // A costly synchronous root still yields immediately after completing.
   if(++sliceRoots>=8||performance.now()-sliceStart>=12){await new Promise(resolve=>setTimeout(resolve,0));live();signal?.throwIfAborted();sliceRoots=0;sliceStart=performance.now();}
  }
  return {day:args.day,sourceDigest:args.sourceDigest,rows,histories:[...faces].map(f=>[f,loader.ownerIds(f)])};
 }
 return Object.freeze({prepare,pick,strokes,vectorRoots,dispose(){closed=true;generation++;raster?.dispose();certified?.dispose();loader.clear();}});
}
