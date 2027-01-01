import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {decodeHydroIndex,decodeHydroMetadata,decodeHydroPack} from '../../src/data/hydro-pack.js';
import {hydroDisplayStages} from '../../src/map/map-display-zoom.js';
import {readGlobeSource} from './globe-source.mjs';
import {createAnalyticPhysicalCatalog} from '../../src/rendering/globe-analytic-physical.js';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=msg=>{throw Error('Analytic physical preparation: '+msg);};
const isPolygon=g=>g?.type==='Polygon'||g?.type==='MultiPolygon';
const polygons=g=>g.type==='Polygon'?[g.coordinates]:g.coordinates;
// Reconstructed land editions share the verified base ring references.
// Only frozen source rings are eligible for the exact analysis cache.
function freezeRawGeometry(g){
 if(!isPolygon(g))fail('invalid physical source geometry');
 for(const polygon of polygons(g)){for(const ring of polygon){if(!Object.isFrozen(ring)){for(const p of ring)Object.freeze(p);Object.freeze(ring);}}Object.freeze(polygon);}
 Object.freeze(g.coordinates);return Object.freeze(g);
}

/** Read authoritative hydro pack geometry exactly once; no mesh/triangles. */
export function readAnalyticBuiltinLakes({hydro,hydroPath,readPinnedData}){
 if(!hydro||typeof hydroPath!=='string'||typeof readPinnedData!=='function')fail('hydro source required');
 const resource=hydroPath.slice(0,hydroPath.lastIndexOf('/')+1)+hydro.container.url;
 const bytes=readPinnedData(resource);
 if(bytes.length!==hydro.container.bytes||sha256(bytes)!==hydro.container.sha256)fail('hydro container integrity');
 function section(spec){
  const {offset,bytes:length,sha256:digest}=spec??{};
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<=0||offset+length>bytes.length)fail('hydro section range');
  const result=bytes.subarray(offset,offset+length);if(sha256(result)!==digest)fail('hydro section integrity');return result;
 }
 const {packSpecs}=decodeHydroIndex(gunzipSync(section(hydro.index)));
 const featureMetadata=decodeHydroMetadata(gunzipSync(section(hydro.metadata.core)));
 const stages=hydroDisplayStages(hydro.stages);
 const shards=new Map(hydro.shards.map(spec=>[spec.id,section(spec)])),lakes=[];
 if(shards.size!==hydro.shards.length)fail('duplicate hydro shard identity');
 for(const pack of packSpecs.values()){
  const shard=shards.get(pack.shard);
  if(!shard||!Number.isSafeInteger(pack.offset)||!Number.isSafeInteger(pack.length)||pack.offset<0||pack.length<=0||pack.offset+pack.length>shard.length)fail('hydro pack range');
  const decoded=decodeHydroPack(gunzipSync(shard.subarray(pack.offset,pack.offset+pack.length)),pack.id,{featureMetadata,stages,includeFeature:row=>row.category==='lake'});
  lakes.push(...decoded);
 }
 return lakes;
}

/** Convert native-selected geometry into source records. Built-in lakes
 * are always included even when timestamp/zoom visibility is false. */
export function physicalRowsFromSelection({landGeometry=null,waters=[],lakes=[]}={}){
 if(!Array.isArray(waters)||!Array.isArray(lakes))fail('invalid selection');
 const rows=[];
 if(landGeometry){if(!isPolygon(landGeometry))fail('invalid land geometry');rows.push({role:'land',id:'neutral-land',geometry:landGeometry});}
 const waterIds=new Set();
 for(const row of waters){
  const id=row?.objectRef?.id,identity=row?.identity;
  if(typeof id!=='string'||!id||!identity||waterIds.has(id))fail('invalid or duplicate water identity');
  if(!isPolygon(row.geometry))fail('invalid dated water geometry '+id);
  waterIds.add(id);
  const provenance=row.assets?.coastlineProvenance;
  rows.push({role:'water',id,geometry:row.geometry,properties:{category:identity.entityKind,layer_id:identity.layerId,name:identity.name,source:provenance?.source||identity.source,source_id:provenance?.sourceId||identity.sourceId||id,physical_water:true}});
 }
 const lakeRows=new Map();
 for(const feature of lakes){
  const id=String(feature?.id??''),p=feature?.properties;
  if(!id||p?.category!=='lake'||!isPolygon(feature.geometry))fail('invalid builtin lake source '+id);
  const minZoom=p.min_zoom;if(typeof minZoom!=='number'||!Number.isFinite(minZoom)||minZoom<0)fail('invalid builtin lake minimum zoom '+id);
  const properties={category:p.category,layer_id:p.layer_id,name:p.name,source:p.source,source_id:p.source_id};
  const old=lakeRows.get(id);
  if(old){
   if(old.minZoom!==minZoom||JSON.stringify(old.properties)!==JSON.stringify(properties))fail('inconsistent builtin lake fragments '+id);
   old.geometry={type:'MultiPolygon',coordinates:[...polygons(old.geometry),...polygons(feature.geometry)]};
  }else lakeRows.set(id,{role:'lake',id,geometry:feature.geometry,minZoom,properties});
 }
 return rows.concat([...lakeRows.values()].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0));
}
function retain(cache,key,value,limit){
 cache.delete(key);cache.set(key,value);while(cache.size>limit)cache.delete(cache.keys().next().value);return value;
}

/** Native temporal selection remains authoritative. Source geometry cache is
 * bounded; all builtin lake geometry and its exact root dependencies survive
 * palette-only date/minZoom/hidden changes unchanged. */
export function createGlobeAnalyticPhysicalSource({physical,builtinLakes,hydro,hydroPath,readPinnedData,maxContexts=4,maxGeometryAssets=8}){
 if(!physical||typeof readPinnedData!=='function'||!Number.isSafeInteger(maxContexts)||maxContexts<1||!Number.isSafeInteger(maxGeometryAssets)||maxGeometryAssets<1)fail('invalid source options');
 let lakes=builtinLakes,builtinCatalog;
 const lakeKey=sha256(JSON.stringify(builtinLakes??[hydro,hydroPath]));
 const landContexts=new Map(),waterContexts=new Map(),geometryAssets=new Map(),baseGeometryAssets=new Map();
 let nativeModules;
 async function modules(){
  if(!nativeModules)nativeModules=Promise.all([import('../../src/data/physical-land-patch.js'),import('../../src/data/physical-water-model.js'),import('../../src/document/temporal.js')]);
  return nativeModules;
 }
 async function select(input){
  const [landModel,waterModel,temporal]=await modules();
  const point=temporal.parseTemporal(input,{nullable:false}),day=(point.precision==='month'?temporal.temporalMonthEnd(point):point).canonical;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day))fail('exact day or month required');
  const catalog=physical.waterObjects,{rows:selected,hidden}=waterModel.selectPhysicalWater(catalog,day);
  if(catalog.lakeCache && !builtinLakes && catalog.lakeCache.sha256!==hydro?.container?.sha256)fail('stale lake cache');
  const landSpec=landModel.neutralLandAsset(physical.modernCoast?.asset,physical.neutralLandPeriods,day)??physical.asset;
  const reference=waterModel.physicalWaterReferenceView(hidden);
  const assetKey=spec=>spec??null;
  async function direct(spec,cache=geometryAssets,limit=maxGeometryAssets){
   const key=JSON.stringify(assetKey(spec));if(!spec?.sha256)fail('missing source asset fingerprint');
   if(cache.has(key))return retain(cache,key,cache.get(key),limit);
   const value=freezeRawGeometry(landModel.decodePhysicalResource(spec,readGlobeSource(spec,readPinnedData)));return retain(cache,key,value,limit);
  }
  async function landGeometry(){
   if(!landSpec)return null;
   const key=JSON.stringify(['land',assetKey(landSpec)]);
   if(geometryAssets.has(key))return retain(geometryAssets,key,geometryAssets.get(key),maxGeometryAssets);
   const geometry=await landModel.loadPhysicalLandGeometry(landSpec,{loadGeometry:spec=>direct(spec,baseGeometryAssets,2),loadPatch:async spec=>JSON.parse(new TextDecoder().decode(readGlobeSource(spec,readPinnedData)))});
   return retain(geometryAssets,key,freezeRawGeometry(geometry),maxGeometryAssets);
  }
  const landKey=JSON.stringify(assetKey(landSpec));
  const waterKey=JSON.stringify(selected.map(q=>[q.objectRef,assetKey(q.assets.asset),q.identity,q.assets.coastlineProvenance??null]));
  // Evaluate dates and hiding on every frame, but only open the geometry
  // for a layer whose selected immutable inputs are not already available.
  return {day,keys:{land:sha256(landKey),water:sha256(waterKey),lake:lakeKey},
   activeLake:id=>reference.isActive(id),
   async land(){
    const frame=landContexts.get(landKey)??createAnalyticPhysicalCatalog(physicalRowsFromSelection({landGeometry:await landGeometry()})).frame(day);
    return retain(landContexts,landKey,frame,maxContexts);
   },
   async water(){
    let frame=waterContexts.get(waterKey);
    if(!frame){
     const waters=[];for(const row of selected)waters.push({...row,geometry:await direct(row.assets.asset)});
     frame=createAnalyticPhysicalCatalog(physicalRowsFromSelection({waters})).frame(day);
    }
    return retain(waterContexts,waterKey,frame,maxContexts);
   },
   lake({zoom=Infinity,lakesVisible=true}={}){
    lakes??=readAnalyticBuiltinLakes({hydro,hydroPath,readPinnedData});
    builtinCatalog??=createAnalyticPhysicalCatalog(physicalRowsFromSelection({lakes}));
    const hiddenLakeIds=[...new Set(lakes.map(q=>String(q.id)).filter(id=>!reference.isActive(id)))];
    return builtinCatalog.frame(day,{zoom,lakesVisible,hiddenLakeIds});
   }
  };
 }
 async function frame(input,options){
  const selection=await select(input);
  const land=await selection.land(),water=await selection.water(),builtin=selection.lake(options);
  return Object.freeze({...land,day:selection.day,layers:Object.freeze({land:land.layers.land,water:water.layers.water,lake:builtin.layers.lake}),palette:Object.freeze({land:land.palette.land,water:water.palette.water,lake:builtin.palette.lake})});
 }
 return Object.freeze({frame,select});
}
