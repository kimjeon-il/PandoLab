import {createAnalyticBandCellLoader} from './analytic-band-cell-loader.js';
import {createAnalyticGlobeRaster,analyticTileAddress} from './analytic-globe-raster.js';
import {createGlobeCamera} from './globe-camera.js';
import {rasterizeAnalyticSourceStrokes} from './analytic-source-strokes.js';
import {queryCanonicalCell} from './globe-analytic-compiler.js';

const fail=m=>{throw Error('Analytic viewport worker: '+m);};
export async function createAnalyticViewportWorkerSession(args){
 const loader=await createAnalyticBandCellLoader(args),rootDepth=args.rootDepth??-4;
 const raster=createAnalyticGlobeRaster({rootDepth,loadRoot:loader.loadRoot,loadCell:loader.loadCell,queryCanonicalCell});
 let generation=0,closed=false;
 function live(){if(closed)throw new DOMException('Viewport worker closed','AbortError');}
 async function prepare({view,width,height,viewportWidth=width,viewportHeight=height,safeInsets={}},{signal}={}){
  live();const token=++generation;
  const safe=Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(safeInsets[k]??0)]));
  if(Object.values(safe).some(n=>!Number.isFinite(n)||n<0)||safe.left+safe.right>=viewportWidth||safe.top+safe.bottom>=viewportHeight)fail('invalid viewport safe insets');
  const camera=createGlobeCamera(view,{width:viewportWidth,height:viewportHeight,...safe});
  const frame=await raster.prepareViewport(camera,{width,height,viewportWidth,viewportHeight,signal,isCurrent:()=>!closed&&token===generation,commit:false});
  if(frame.status!=='ready')return frame;
  const ids=[...new Set(frame.samples.flatMap(s=>s.faces))].sort((a,b)=>a-b);
  const histories=ids.map(face=>[face,[{from:args.day,to:args.day,ids:loader.ownerIds(face)}]]);
  // Camera contains functions; only scalar inputs and transferable samples
  // leave the worker. Ownership is source-pinned to this exact session day.
  return {status:'ready',day:args.day,sourceDigest:args.sourceDigest,width,height,viewportWidth,viewportHeight,safeInsets:safe,slots:frame.slots,samples:frame.samples,histories};
 }
 async function pick({coordinate},{signal}={}){
  live();if(!Array.isArray(coordinate)||coordinate.length!==2||!coordinate.every(Number.isFinite)||coordinate[1]<-90||coordinate[1]>90)fail('invalid pick');
  coordinate=[((coordinate[0]+180)%360+360)%360-180,coordinate[1]];
  const a=analyticTileAddress(coordinate,rootDepth),root=await loader.loadRoot(a,{signal});
  signal?.throwIfAborted();live();const hit=queryCanonicalCell(root,coordinate);
  if(hit.kind==='hold')return hit;
  return {...hit,owners:hit.faces.map(face=>[face,loader.ownerIds(face)])};
 }
 async function strokes({view,width,height,viewportWidth=width,viewportHeight=height,safeInsets={},paint,styles},{signal}={}){
  live();const token=generation;
  const camera=createGlobeCamera(view,{width:viewportWidth,height:viewportHeight,...Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(safeInsets[k]??0)]))});
  const result=await rasterizeAnalyticSourceStrokes({camera,day:args.day,width,height,viewportWidth,viewportHeight,paint,styles,bands:args.manifest.bands.map(b=>b.bounds),readScope:loader.readStrokeScope,signal});signal?.throwIfAborted();live();
  if(token!==generation)throw new DOMException('Stroke pose superseded','AbortError');
  return {...result,day:args.day,sourceDigest:args.sourceDigest};
 }
 return Object.freeze({prepare,pick,strokes,dispose(){closed=true;generation++;raster.dispose();loader.clear();}});
}
