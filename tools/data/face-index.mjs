import {edition as remoteEdition} from './library-editions.mjs';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {territoryStore} from './territory-store.mjs';
import {decodeArchiveEntries} from './library-context.mjs';
import {analyticBandGrid} from '../../scripts/lib/globe-analytic-build.mjs';
import {analyticWorldRoot as root,createAnalyticInputReader} from '../../scripts/lib/globe-analytic-source.mjs';
import {prepareTopology} from '../../scripts/lib/globe-analytic-topology.mjs';
import {readStoredOutline} from '../../scripts/lib/globe-analytic-inspection.mjs';
import {indexedOutlineData,createOutlineLookup} from '../../scripts/lib/globe-analytic-outlines.mjs';
import {outlineCoordinates} from '../../src/geometry/face-outline.js';
import {developmentMapRecords} from '../../scripts/lib/map-build-reuse.mjs';
import {createMapRecordRecipe} from '../../scripts/lib/map-build-recipes.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const cache=developmentMapRecords(process.cwd(),message=>console.error(message));
const reuse=cache.scope(createMapRecordRecipe(path=>Buffer.from(readFileSync(path,'utf8').replaceAll('\r\n','\n')),
 {dependencyCache:cache.scope('verified-module-closure-v1')}));
const kind='analytic-source-index';
process.once('exit',()=>cache.close());
export function openFaceIndex(cwd,revision,progress=()=>{}){
 if(!/^[0-9a-f]{40}$/.test(revision))throw Error('Invalid edition');
 const show=path=>remoteEdition(revision).read(path);
 const receipt=['territories',revision],manifestPath=root+'manifest.json';
 let meta=reuse.get(kind,receipt);
 if(!meta){
  const files=JSON.parse(show('archive/index.json')).files;
  // Historical snapshots keep their own filenames. Resolve the immutable archive by role.
  const manifests=Object.keys(files).filter(p=>p.endsWith('/faces/world/manifest.json'));
  if(manifests.length!==1)throw Error('Expected one archived world topology: '+revision);
  const prefix=manifests[0].slice(0,-'manifest.json'.length);
  const index=Object.fromEntries(Object.entries(files).filter(([p])=>p.startsWith(prefix))
    .map(([p,entry])=>[root+p.slice(prefix.length),entry]));
  const catalog=show(prefix.slice(0,-'faces/world/'.length)+'index.json');
  const {geometryAssets,readIndex}=JSON.parse(catalog);
  const bindings={};
  for(const row of readIndex.records.geometryBindings)if(row.objectRef.domain==='territorial')
   bindings[row.geometryRef.id]??=row;
  const hashes=Object.fromEntries(geometryAssets.map(a=>[a.id,a.contentSha256]));
  meta={index,bindings,hashes,catalog:sha(catalog)};
  reuse.put(kind,receipt,meta);
 }
 const {index,bindings,hashes}=meta,stats={files:0,bytes:0,constructed:0};
 const store=territoryStore(cwd);
 try{
  if(!store.lookup(revision)){
   const pending=store.missing(index);
   const incoming=pending.size?decodeArchiveEntries(cwd,pending,revision):new Map();
   store.install(revision,index,p=>incoming.get(p));
  }
 }catch(error){store.close();throw error;}
 function batch(paths){
  const files=new Map(paths.map(p=>[p,store.read(revision,p)]));
  for(const b of files.values()){stats.files++;stats.bytes+=b.length;}
  return files;
 }
 const spec=index[manifestPath];
 const bytes=batch([manifestPath]).get(manifestPath);
 if(sha(bytes)!==spec.sha256){store.close();throw Error('Invalid world face manifest');}
 const manifest=JSON.parse(bytes);
 const editionReader=()=>createAnalyticInputReader(p=>p===manifestPath?bytes:batch([p]).get(p),batch,null,progress);
 let topology;
 function open(rebuild=false){
  if(!topology||rebuild){
   const read=editionReader();
   read.manifest=manifest;
   const t=prepareTopology(read,reuse,analyticBandGrid,null,progress,{sourceOnly:true,rebuild});
   t.commit();
   if(topology&&!topology.stored)reuse.release(topology.sourceDigest);
   topology={...t,read};
  }
  return topology;
 }
 const geometries=new Map();
 const presentations=manifest.renderIndex&&new Map(manifest.chunks.presentation.map(s=>[s.content,s]));
 function reconstruct(row,ref){
  const owner=row.objectRef.id;
  const data=indexedOutlineData(open(),new Set([owner]));
  const lookup=createOutlineLookup(data,[row]);
  const outline=lookup.boundary(owner,row.geometryRef);
  if(!outline)throw Error('Missing registered boundary '+ref);
  stats.constructed++;
  return {type:'MultiPolygon',coordinates:outlineCoordinates(outline.polygons,lookup.arcs)};
 }
 function original(ref,hash){
  const row=bindings[ref];
  if(!row||hashes[ref]!==hash)throw Error('Unknown registered outline '+ref);
  if(geometries.has(hash))return geometries.get(hash);
  let geometry;
  if(presentations){
   const spec=presentations.get(hash);
   if(!spec)throw Error('Missing stored outline '+ref);
   // Reuse the edition's verified bytes and decoded vertex pages across
   // adjacent outlines. A new reader per shape repeats all shared reads.
   const {read,item}=open();
   read.prepare([spec,...spec.pages.map(i=>manifest.chunks.vertex[i])]);
   geometry=readStoredOutline(read,manifest,spec,i=>item('vertex',i));
  }else geometry=reconstruct(row,ref);
  const raw=JSON.stringify(geometry);
  if(!presentations&&sha(raw)!==hash)throw Error('Territorial projection mismatch '+ref);
  if(geometries.size>=12)geometries.delete(geometries.keys().next().value);
  geometries.set(hash,raw);
  return raw;
 }
 return {open,batch,reserve:store.reserve,manifest,index,original,editionReader,close(){store.close();if(topology&&!topology.stored)reuse.release(topology.sourceDigest);},stats:()=>({...stats,...cache.stats()})};
}
