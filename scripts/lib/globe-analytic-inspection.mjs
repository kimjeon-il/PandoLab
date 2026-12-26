import {analyticHierarchyDateBound} from '../../src/rendering/globe-analytic-hierarchy-source.js';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {indexedOutlineData,createOutlineLookup} from './globe-analytic-outlines.mjs';
import {globeTerritoryKey} from '../../src/rendering/globe-mesh.js';
import {outlineCoordinates} from '../../src/geometry/face-outline.js';

const sha=b=>createHash('sha256').update(b).digest('hex');
const digest=v=>sha(JSON.stringify(v));
const sorted=o=>Object.fromEntries(Object.entries(o).sort(([a],[b])=>a<b?-1:a>b?1:0));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const base='assets/data/analytic-source/';
const partKind='analytic-inspection-part';
const polygonKey=r=>globeTerritoryKey(r.objectRef.id,r.geometryRef);
function boundsOf(coordinates){
 return coordinates.map(([outer])=>{
  let l=Infinity,r=-Infinity,b=Infinity,t=-Infinity;
  for(const [x,y]of outer){l=Math.min(l,x);r=Math.max(r,x);b=Math.min(b,y);t=Math.max(t,y);}
  return [l,b,r,t];
 });
}

// Public descriptors are immutable. The private root also stores admission
// checks and binding dependencies, never a second copy of the geometry.
export function inspectionGeometry(reuse,sourceDigest){
 const shared=reuse.get(partKind,['lookup',sourceDigest]),cache=new Map();
 function load(spec){
  if(!spec)return;
  if(cache.has(spec.sha256))return cache.get(spec.sha256);
  const bytes=reuse.get(partKind,spec.sha256);
  if(!bytes||sha(bytes)!==spec.sha256)return;
  const data=JSON.parse(gunzipSync(bytes,{maxOutputLength:spec.decodedBytes}));
  if(cache.size>=24)cache.delete(cache.keys().next().value);
  cache.set(spec.sha256,data);
  return data;
 }
 return content=>{
  const lookup=shared?.shapes[content]?shared:reuse.get(partKind,['shape',content]);
  const part=load(lookup?.shapes[content]);
  if(!part)return;
  const paths=part.paths.map(([cell,key])=>load(lookup.cells[cell])?.[key]?.[1]);
  if(paths.some(p=>!p))return;
  const geometry={type:'MultiPolygon',coordinates:outlineCoordinates(part.polygons,paths)};
  if(digest(geometry)===content)return geometry;
 };
}

export function buildInspection({topology,bindings,allAssets,mapOwner,reuse,emit,progress,singleContent}){
 const {manifest,base:state,prior}=topology;
 const owner=id=>mapOwner?mapOwner(id):id;
 const dirty=new Set(),affected=new Map();
 for(const [raw,windows]of topology.windows){
  const id=owner(raw);
  if(!affected.has(id))affected.set(id,[]);
  affected.get(id).push(...windows.values());
 }
 const old=state.inspection;
 const assets=new Map(),parsed=new Map(),geometries=new Map();
 function read(spec){
  if(!assets.has(spec.url)){
   const b=reuse?.get(partKind,spec.sha256);
   if(!b||b.length!==spec.compressedBytes||sha(b)!==spec.sha256)return;
   assets.set(spec.url,b);
  }
  return assets.get(spec.url);
 }
 function load(spec){
  if(!parsed.has(spec.url)){
   const raw=gunzipSync(read(spec),{maxOutputLength:spec.decodedBytes});
   if(raw.length!==spec.decodedBytes)throw Error('Invalid inspection part length');
   parsed.set(spec.url,JSON.parse(raw));
  }
  return parsed.get(spec.url);
 }
 function put(kind,value){
  const raw=Buffer.from(JSON.stringify(value)),bytes=gzipSync(raw,{level:6,mtime:0}),sha256=sha(bytes);
  const url=base+kind+'-'+sha256+'.json.gz';
  if(!assets.has(url))reuse?.put(partKind,sha256,bytes);
  assets.set(url,bytes);
  return {url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
 }
 const previous=old&&Object.values(old.cells).every(read)&&Object.values(old.records).every(r=>read(r.spec))?old:null;
 const aliases={};
 for(const raw of Object.keys(state.ownerKeys)){
  const id=owner(raw);
  if(id!==raw)aliases[raw]=id;
  const before=previous?.aliases[raw]??raw;
  if(id!==before){dirty.add(id);dirty.add(before);}
 }
 if(!same(prior?.manifest.displayCoalescences,manifest.displayCoalescences)){
  for(const m of [prior?.manifest,manifest])for(const r of m?.displayCoalescences??[])dirty.add(owner(r.owner));
 }
 const next={},records={},todo=[],catalog={},signatures={};
 for(const row of bindings){
  const key=polygonKey(row);
  (signatures[key]??=[]).push([row.validFrom,row.validTo]);
 }
 for(const row of bindings){
  const key=polygonKey(row),ref=row.geometryRef;
  const asset=allAssets.get(JSON.stringify([ref.id,ref.version]));
  if(!asset)throw Error('Missing inspection geometry '+key);
  const revision=previous?.bindings[key],r=previous?.records[revision];
  const relevant=affected.get(row.objectRef.id)?.some(([from,to])=>signatures[key].some(([start,end])=>{
   const lo=analyticHierarchyDateBound(start),hi=analyticHierarchyDateBound(end,true);
   return from<=hi&&lo<=to&&(!topology.dates||topology.dates.some(([a,b])=>a<=hi&&lo<=b&&a<=to&&from<=b));
  }));
  if(!r||relevant||dirty.has(row.objectRef.id)||!same(previous.signatures[key],signatures[key])||
    !same(prior.manifest.outlineRepairs?.[r.before],manifest.outlineRepairs?.[r.before])){
   todo.push(row);continue;
  }
  if(asset.contentSha256!==r.content)throw Error('Analytic outline geometry identity mismatch '+key);
  next[key]=revision;records[revision]=r;
 }
 const wanted=new Set(todo.map(r=>r.objectRef.id));
 const tiers=todo.length?createOutlineLookup(indexedOutlineData(topology,wanted,mapOwner),todo):null;
 const cells={...previous?.cells},edits=new Map(),keys=new Map();
 function edit(cell){
  if(!edits.has(cell))edits.set(cell,cells[cell]?load(cells[cell]):{});
  return edits.get(cell);
 }
 function adjust(part,step){
  for(const [cell,key]of part.paths){
   const table=edit(cell),item=table[key];
   if(!item)throw Error('Missing shared inspection edge');
   item[0]+=step;
   if(item[0]===0)delete table[key];
  }
 }
 function shared(id){
  if(keys.has(id))return keys.get(id);
  const path=tiers.arcs[id-1],key=digest(path),[x,y]=path[0];
  const cell=Math.floor((x+180)/15)+25*Math.floor((y+90)/15);
  const table=edit(cell);
  table[key]??=[0,path];
  const value=[cell,key];keys.set(id,value);return value;
 }
 let built=0;
 for(const row of todo){
  const key=polygonKey(row),ref=row.geometryRef;
  const asset=allAssets.get(JSON.stringify([ref.id,ref.version]));
  const outline=tiers.boundary(row.objectRef.id,asset);
  if(!outline)throw Error('Missing inspection outline '+key);
  const {revision,polygons,bounds,before}=outline;
  next[key]=revision;
  if(!records[revision]){
   const geometry={type:'MultiPolygon',coordinates:outlineCoordinates(polygons,tiers.arcs)};
   const content=digest(geometry);
   if(content!==asset.contentSha256)throw Error('Analytic outline geometry identity mismatch '+key);
   const paths=[],slots=new Map();
   const refs=polygons.map(p=>p.map(r=>r.map(ref=>{
    const id=Math.abs(ref);
    if(!slots.has(id))slots.set(id,paths.push(shared(id)));
    return Math.sign(ref)*slots.get(id);
   })));
   const part={paths,polygons:refs};
   adjust(part,1);
   const spec=put('inspection-shape',part);
   records[revision]={spec,before,bounds,content,boxes:boundsOf(geometry.coordinates)};
   built++;
  }
  if(records[revision].content!==asset.contentSha256)throw Error('Conflicting inspection asset '+key);
 }
 for(const [revision,r]of Object.entries(previous?.records??{})){
  if(!records[revision]||records[revision]!==r)adjust(load(r.spec),-1);
 }
 for(const [cell,table]of edits){
  if(!Object.keys(table).length){delete cells[cell];continue;}
  cells[cell]=put('inspection-cell',sorted(table));
 }
 const boxes=new Map(),bounds={};
 for(const [revision,r]of Object.entries(records)){
  catalog[revision]=r.spec;bounds[revision]=r.bounds;boxes.set(revision,r.boxes);
 }
 const root={schemaVersion:3,bindings:sorted(next),bounds:sorted(bounds),outlines:sorted(catalog),cells};
 for(const spec of [...Object.values(catalog),...Object.values(cells)])emit(spec.url,read(spec));
 const historyBounds=put('inspection',root);
 emit(historyBounds.url,read(historyBounds));
 state.inspection={signatures,aliases,bindings:next,records,cells};
 // Only publish references to parts already written and verified. The editor
 // also checks the reconstructed geometry against the selected catalog.
 if(reuse?.local)reuse.put(partKind,singleContent?['shape',singleContent]:['lookup',topology.sourceDigest],{
  cells,shapes:Object.fromEntries(Object.values(records).map(r=>[r.content,r.spec]))
 });
 progress('analytic signed outlines built '+built+' reused '+(Object.keys(records).length-built)+' cells updated '+edits.size);
 function geometryFor(revision){
  if(!geometries.has(revision)){
   const part=load(records[revision].spec);
   const paths=part.paths.map(([cell,key])=>load(cells[cell])[key][1]);
   const coordinates=outlineCoordinates(part.polygons,paths);
   geometries.set(revision,{type:'MultiPolygon',coordinates});
   if(geometries.size>16)geometries.delete(geometries.keys().next().value);
  }
  return geometries.get(revision);
 }
 return {bounds:root,historyBounds,geometryFor,outlineBoxes:boxes};
}
