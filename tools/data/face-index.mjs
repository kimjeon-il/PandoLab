import {edition as remoteEdition,preparedEditionView,numberLedger,reviewChannel} from './library-editions.mjs';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {editCache} from './face-edit-cache.mjs';
import {territoryStore,restoreTerritory} from './territory-store.mjs';
import {decodeArchiveEntries,defaultRoot} from './library-context.mjs';
import {faceEditionInputs} from './library-store.mjs';
import {analyticBandGrid} from '../../scripts/lib/globe-analytic-build.mjs';
import {analyticWorldRoot as root,createAnalyticInputReader} from '../../scripts/lib/globe-analytic-source.mjs';
import {prepareTopology} from '../../scripts/lib/globe-analytic-topology.mjs';
import {readStoredOutline} from '../../scripts/lib/globe-analytic-inspection.mjs';
import {developmentMapRecords} from '../../scripts/lib/map-build-reuse.mjs';
import {createMapRecordRecipe} from '../../scripts/lib/map-build-recipes.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const cache=developmentMapRecords(process.cwd(),message=>console.error(message));
const reuse=cache.scope(createMapRecordRecipe(path=>Buffer.from(readFileSync(path,'utf8').replaceAll('\r\n','\n')),
 {dependencyCache:cache.scope('verified-module-closure-v1')}));
process.once('exit',()=>cache.close());
export function openFaceIndex(cwd,revision,progress=()=>{},{interactive=false}={}){
 if(!/^[0-9a-f]{40}$/.test(revision))throw Error('Invalid edition');
 const manifestPath=root+'manifest.json';
 const trial=process.env.PANDO_REVIEW_TEST_BRANCH;
 const remote=trial===undefined?null:reviewChannel(trial);
 if(remote&&revision!==remote.base&&remoteEdition(revision).index.verification!==trial)
  throw Error('Edition is outside the selected verification channel');
 const store=territoryStore(remote?cwd+'/.pando-store/'+trial.slice('work/review-race-'.length):cwd,
  {ledger:remote?.ledger??numberLedger()});
 try{
 store.retain(revision);
 let dataRevision=revision,meta=store.catalog(revision);
 if(!meta){
  const plan=store.prepared(revision);
  const local=plan&&preparedEditionView(plan);
  const inputs=local?{parent:local,read:path=>local.decode(local.index.files[path])}:faceEditionInputs(defaultRoot,revision);
  const files=inputs.parent.index.files;
  // Historical snapshots keep their own filenames. Resolve the immutable archive by role.
  const manifests=Object.keys(files).filter(p=>p.endsWith('/faces/world/manifest.json'));
  if(manifests.length!==1)throw Error('Expected one archived world topology: '+revision);
  const prefix=manifests[0].slice(0,-'manifest.json'.length);
  const index=Object.fromEntries(Object.entries(files).filter(([p])=>p.startsWith(prefix))
    .map(([p,entry])=>[root+p.slice(prefix.length),entry]));
  const catalog=inputs.read(prefix.slice(0,-'faces/world/'.length)+'index.json');
  const {geometryAssets,readIndex}=JSON.parse(catalog);
  const bindings={};
  for(const row of readIndex.records.geometryBindings)if(row.objectRef.domain==='territorial')
   bindings[row.geometryRef.id]??=row;
  const hashes=Object.fromEntries(geometryAssets.map(a=>[a.id,a.contentSha256]));
  meta={index,bindings,hashes,catalog:sha(catalog)};
  if(!store.lookup(revision)){
   const existing=interactive&&prefix===root&&store.matchingRevision(index);
   if(existing)dataRevision=existing;
   else if(prefix===root)restoreTerritory(store,revision,remoteEdition);
   else{
   const pending=store.missing(index);
   const incoming=pending.size?decodeArchiveEntries(cwd,pending,revision):new Map();
   store.install(revision,index,p=>incoming.get(p),{expected:null});
   }
  }
  if(dataRevision===revision)store.catalog(revision,meta);
 }
 store.retain(dataRevision);
 if(interactive&&dataRevision!==store.active()&&!store.resident(dataRevision))
  store.materialize(dataRevision,{projection:true});
 const {index,bindings,hashes}=meta,stats={dataRevision,files:0,bytes:0,constructed:0};
 function batch(paths){
  const files=new Map(paths.map(p=>[p,store.read(dataRevision,p)]));
  for(const b of files.values()){stats.files++;stats.bytes+=b.length;}
  return files;
 }
 const spec=index[manifestPath];
 const bytes=batch([manifestPath]).get(manifestPath);
 if(sha(bytes)!==spec.sha256)throw Error('Invalid world face manifest');
 const manifest=JSON.parse(bytes);
 const editionReader=()=>Object.assign(createAnalyticInputReader(p=>p===manifestPath?bytes:batch([p]).get(p),batch,null,progress),{manifest});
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
 const geometries=new Map(),inspection=editionReader();
 const presentations=manifest.renderIndex&&new Map(manifest.chunks.presentation.map(s=>[s.content,s]));
 function original(ref){
  const hash=hashes[ref];
  if(!bindings[ref]||!hash)throw Error('Unknown registered outline '+ref);
  if(geometries.has(hash))return geometries.get(hash);
  const spec=presentations?.get(hash);
  if(!spec)throw Error('Missing stored outline '+ref);
  // An outline binds its own signed vertex pages. Loading it must not
  // open the editing workspace or prepare unrelated topology.
  const raw=JSON.stringify(readStoredOutline(inspection,manifest,spec));
  if(geometries.size>=12)geometries.delete(geometries.keys().next().value);
  geometries.set(hash,raw);
  return raw;
 }
 const drafts=interactive?editCache(store.db,spec.sha256):null;
 return {open,batch,reserve:store.reserve,manifest,index,original,editionReader,drafts,
  checkpoint:()=>store.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get(),
  close(){store.close();if(topology&&!topology.stored)reuse.release(topology.sourceDigest);},stats:()=>({...stats,...cache.stats(),drafts:drafts?.stats})};
 }catch(error){store.close();throw error;}
}
