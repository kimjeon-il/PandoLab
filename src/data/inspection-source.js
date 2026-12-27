import {decodePool,decodeInspection} from '../geometry/territory-pool.js';
import {outlineCoordinates,indexedCoordinates,inspectionVertex} from '../geometry/face-outline.js';

const sources=new WeakMap();
const parse=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const limit=32*1024*1024;

// One admitted project receipt owns the in-flight requests and decoded parts.
// The immutable stored-asset cache remains responsible for cross-pin bytes.
export function inspectionSource(asset,loader,base){
 if(sources.has(asset))return sources.get(asset);
 const pending=new Map(),retained=new Map();
 let bytes=0,root;
 function load(spec,kind){
  if(!spec?.url||!spec.sha256)throw Error('Missing inspection '+kind);
  const expected=kind==='vertex'?'assets/data/analytic-source/chunks/'+spec.sha256+'.gz':
   'assets/data/analytic-source/inspection-'+kind+'-'+spec.sha256+(spec.format==='rings'?'.bin.gz':'.json.gz');
  if(kind!=='index'&&spec.url!==expected)
   throw Error('Invalid inspection '+kind+' reference');
  const key=spec.sha256;
  const hit=retained.get(key);
  if(hit){retained.delete(key);retained.set(key,hit);return Promise.resolve(hit.value);}
  if(pending.has(key))return pending.get(key);
  const request=loader.loadAsset({...spec,url:new URL(spec.url,base).href},'history-inspection',kind+'-'+key,'History geometry',spec.pool?b=>decodePool(b,spec):spec.format==='rings'?decodeInspection:parse)
   .then(({value})=>{
    if(kind!=='index'&&spec.decodedBytes<=limit){
     retained.set(key,{value,size:spec.decodedBytes});bytes+=spec.decodedBytes;
     while(bytes>limit){const [id,row]=retained.entries().next().value;bytes-=row.size;retained.delete(id);}
    }
    return value;
   }).finally(()=>pending.delete(key));
  pending.set(key,request);return request;
 }
 function index(){
  return root??=load(asset,'index').then(value=>{
   const supported=value?.schemaVersion===4?Array.isArray(value.vertices):value?.schemaVersion===3?value.cells:value?.schemaVersion===2&&Array.isArray(value.arcs);
   if(!supported||!value.bounds||!value.bindings||!value.outlines)throw Error('Invalid signed inspection catalog');
   return value;
  }).catch(error=>{root=undefined;throw error;});
 }
 async function coordinates(revision){
  const catalog=await index(),spec=catalog.outlines[revision];
  if(!spec)throw Error('Missing inspection outline '+revision);
  // Development globe previews supply their own in-memory signed tables.
  if(catalog.schemaVersion===2)return outlineCoordinates(spec,catalog.arcs);
  if(catalog.schemaVersion===4){
   const shape=await load(spec,'shape'),pages=[];
   let cursor=0;
   await Promise.all(Array.from({length:Math.min(6,spec.pages.length)},async()=>{
    while(cursor<spec.pages.length){
     const slot=cursor++,part=catalog.vertices[spec.pages[slot]];
     const rows=await load(part,'vertex');
     if(rows.length!==part.rowCount)throw Error('Incomplete inspection vertex pool');
     pages[slot]={start:part.start,rows};
    }
   }));
   return indexedCoordinates(shape,inspectionVertex(pages));
  }
  const {paths,polygons}=await load(spec,'shape');
  const cells=new Map();
  for(const [id]of paths)cells.set(id,null);
  const ids=[...cells.keys()];let cursor=0;
  await Promise.all(Array.from({length:Math.min(ids.length,6)},async()=>{
   while(cursor<ids.length){
    const id=ids[cursor++];cells.set(id,await load(catalog.cells[id],'cell'));
   }
  }));
  const arcs=paths.map(([id,key])=>{
   const path=cells.get(id)[key]?.[1];
   if(!Array.isArray(path)||path.length<2)throw Error('Missing shared inspection path');
   return path;
  });
  return outlineCoordinates(polygons,arcs);
 }
 const api={index,coordinates};
 sources.set(asset,api);
 return api;
}
