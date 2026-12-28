import {encodeInspection,decodeInspection} from '../../src/geometry/territory-pool.js';
import {analyticHierarchyDateBound} from '../../src/rendering/globe-analytic-hierarchy-source.js';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {indexedOutlineData,createOutlineLookup} from './globe-analytic-outlines.mjs';
import {globeTerritoryKey} from '../../src/rendering/globe-mesh.js';
import {outlineCoordinates,indexedCoordinates,inspectionVertex} from '../../src/geometry/face-outline.js';
import {worldFaceRoot} from './globe-analytic-outlines.mjs';
import {createCountryLabelAnchorComputer} from './country-label-anchor.mjs';
import {runInNewContext} from 'node:vm';
import {encodeFaceManifest} from './globe-analytic-source.mjs';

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

export function countryAreaCalculator(d3Source){
 const vm={};runInNewContext(String(d3Source),vm);
 return geometry=>geometry.coordinates.reduce((sum,polygon)=>sum+polygon.reduce((v,ring,i)=>{
  const area=vm.d3.geo.area({type:'Polygon',coordinates:[ring]}),small=Math.min(area,4*Math.PI-area);
  return v+(i?-small:small);
 },0),0);
}

// Bind presentation to the same immutable edit as the signed topology.
// Country names and changes of sovereignty do not change the geometry key.
export function storeFacePresentation({data,index,files,prior,receipts,changed,removalReceipts,d3Source,delta}){
 const path=worldFaceRoot+'manifest.json',manifest=delta?.manifest??JSON.parse(files.get(path));
 if(!manifest.renderIndex)throw Error('Missing face index before presentation save');
 const old=delta?.prior??JSON.parse(prior.get(path)),previous=new Map((old.chunks.presentation??[]).map(s=>[s.content,s]));
 const assets=new Map(index.geometryAssets.map(a=>[JSON.stringify([a.id,a.version]),a]));
 const todo=[],kept=new Map(),missing=new Set(),pending=new Map(),retained=new Set();
 const recipe=digest(['face-presentation-1',sha(d3Source)]);
 const vertices=manifest.chunks.vertex;
 const offsets=[];let count=0;
 for(const s of vertices){offsets.push(count);count+=s.count;}
 function page(id){
  let lo=0,hi=offsets.length;
  while(lo+1<hi){const mid=(lo+hi)>>1;if(offsets[mid]<=id)lo=mid;else hi=mid;}
  return lo;
 }
 for(const row of index.readIndex.records.geometryBindings){
  if(row.objectRef.domain!=='territorial')continue;
  const ref=row.geometryRef,asset=assets.get(JSON.stringify([ref.id,ref.version]));
  if(!asset)throw Error('Missing presentation binding '+ref.id);
  const content=asset.contentSha256,oldSpec=previous.get(content);
  if(kept.has(content)||missing.has(content))continue;
  // Boundary deltas only append to a published vertex pool. No existing
  // presentation can refer to a new slot, even if the tail page grew.
  if(oldSpec&&old.presentationRecipe===recipe&&oldSpec.pages.every(i=>
    offsets[i]===oldSpec.starts[i]&&(vertices[i]?.sha256===old.chunks.vertex[i]?.sha256||
     (delta&&vertices[i]?.count>=old.chunks.vertex[i].count)))){
   const file=worldFaceRoot+oldSpec.file,bytes=prior.get(file);
   if(bytes){
    if(sha(bytes)!==oldSpec.sha256)throw Error('Corrupt stored inspection '+content);
    pending.set(file,bytes);
   }else if(receipts?.[file]?.sha256!==oldSpec.sha256)throw Error('Missing stored inspection '+content);
   kept.set(content,oldSpec);retained.add(file);
  }else{todo.push(row);missing.add(content);}
 }
 if(todo.length){
  const lookup=createOutlineLookup(data,todo,{periods:delta?.periods}),anchor=createCountryLabelAnchorComputer(d3Source),area=countryAreaCalculator(d3Source);
  const ids=delta?.vertexNumbers??new WeakMap();
  if(!delta)data.topology.points.forEach(({xy},i)=>ids.set(xy,i));
  for(const row of todo){
   const ref=row.geometryRef,asset=assets.get(JSON.stringify([ref.id,ref.version]));
   const {geometry,bounds,before}=lookup.boundary(row.objectRef.id,asset);
   const content=digest(geometry);
   if(content!==asset.contentSha256)throw Error('Stored outline differs from catalog '+ref.id);
   const used=new Set(),repairs=[];
   const approved=new Set(manifest.outlineRepairs?.[before]?.append.flat(2)
    .filter(s=>s.length===3&&s[2]===null).map(([x,y])=>JSON.stringify([x,y])));
   const rings=geometry.coordinates.map(p=>p.map(r=>r.slice(0,-1).map(point=>{
    const i=ids.get(point);
    // Explicitly reviewed display patches may contain an inserted point.
    if(i===undefined){
     if(!approved.has(JSON.stringify(point)))throw Error('Unregistered inspection vertex '+ref.id);
     return -repairs.push(point);
    }
    used.add(page(i));return i;
   })));
   const pages=[...used].sort((a,b)=>a-b),starts=Object.fromEntries(pages.map(i=>[i,offsets[i]]));
   const raw=Buffer.from(JSON.stringify({rings,repairs})),bytes=gzipSync(raw,{level:6});
   const file='presentation/'+content+'.json.gz';
   kept.set(content,{file,content,sha256:sha(bytes),size:raw.length,count:rings.length,
    pages,starts,bounds,boxes:boundsOf(geometry.coordinates),area:area(geometry),label:anchor({geometry})??null});
   pending.set(worldFaceRoot+file,bytes);
  }
 }
 manifest.chunks.presentation=[...kept.values()].sort((a,b)=>a.content.localeCompare(b.content));
 manifest.presentationRecipe=recipe;
 for(const s of previous.values()){
  const file=worldFaceRoot+s.file;
  if(pending.has(file)||retained.has(file))removalReceipts.delete(file);
  else{files.delete(file);changed.delete(file);removalReceipts.set(file,{path:file,sha256:s.sha256});}
 }
 pending.set(path,encodeFaceManifest(manifest,delta?.prior));
 for(const [file,bytes] of pending){
  files.set(file,bytes);
  if(!prior.get(file)?.equals(bytes))changed.set(file,bytes);
  else changed.delete(file);
 }
 return todo.length;
}

function presentationBytes(read,spec){
 const bytes=read(worldFaceRoot+spec.file);
 if(!bytes||sha(bytes)!==spec.sha256)throw Error('Invalid stored presentation '+spec.content);
 return bytes;
}

export function readStoredOutline(read,manifest,spec,vertex){
 if(!spec)throw Error('Missing stored outline');
 if(!vertex){
  const parts=spec.pages.map(i=>manifest.chunks.vertex[i]);
  read.prepare([spec,...parts]);
  vertex=inspectionVertex(parts.map((part,k)=>{
   const rows=JSON.parse(read.part(part));
   if(rows.length!==part.count)throw Error('Incomplete stored vertex page');
   return {start:spec.starts[spec.pages[k]],rows};
  }));
 }
 const shape=JSON.parse(gunzipSync(presentationBytes(read,spec),{maxOutputLength:spec.size}));
 const geometry={type:'MultiPolygon',coordinates:indexedCoordinates(shape,vertex)};
 if(digest(geometry)!==spec.content)throw Error('Stored presentation geometry mismatch');
 return geometry;
}

function storedInspection(topology,bindings,allAssets,emit,read,vertices){
 if(!vertices)throw Error('Missing signed vertex transport');
 const specs=new Map(topology.manifest.chunks.presentation.map(s=>[s.content,s]));
 read.prepare?.([...specs.values()]);
 const root={schemaVersion:4,bindings:{},bounds:{},outlines:{},vertices};
 const outlineBoxes=new Map(),anchors=new Map();
 for(const row of bindings){
  if(row.objectRef.domain!=='territorial')continue;
  const ref=row.geometryRef,content=allAssets.get(JSON.stringify([ref.id,ref.version]))?.contentSha256;
  const spec=specs.get(content);
  if(!spec)throw Error('Missing stored presentation '+ref.id);
  root.bindings[polygonKey(row)]=content;
  if(root.outlines[content])continue;
  const original=gunzipSync(presentationBytes(read,spec),{maxOutputLength:spec.size});
  const raw=encodeInspection(JSON.parse(original));
  if(!original.equals(Buffer.from(JSON.stringify(decodeInspection(raw)))))throw Error('Inspection round trip '+content);
  const bytes=gzipSync(raw,{level:9}),sha256=sha(bytes),url=base+'inspection-shape-'+sha256+'.bin.gz';
  emit(url,bytes);
  root.outlines[content]={url,encoding:'gzip',sha256,sourceSha256:spec.sha256,rawSha256:sha(original),
   format:'rings',compressedBytes:bytes.length,decodedBytes:raw.length,pages:spec.pages};
  root.bounds[content]=spec.bounds;
  outlineBoxes.set(content,spec.boxes);anchors.set(content,{area:spec.area,label:spec.label});
 }
 const raw=Buffer.from(JSON.stringify(root)),bytes=gzipSync(raw,{level:6}),sha256=sha(bytes);
 const historyBounds={url:base+'inspection-'+sha256+'.json.gz',sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:raw.length};
 emit(historyBounds.url,bytes);
 const geometries=new Map();
 function geometryFor(content){
  if(!geometries.has(content)){
   const geometry=readStoredOutline(read,topology.manifest,specs.get(content),i=>topology.item('vertex',i));
   if(geometries.size>=16)geometries.delete(geometries.keys().next().value);
   geometries.set(content,geometry);
  }
  return geometries.get(content);
 }
 return {bounds:root,historyBounds,geometryFor,outlineBoxes,anchors};
}

export function buildInspection({topology,bindings,allAssets,mapOwner,reuse,emit,progress,readPinnedData,vertices}){
 if(topology.stored)return storedInspection(topology,bindings,allAssets,emit,readPinnedData,vertices);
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
