import {isDeepStrictEqual} from 'node:util';
import {faceManifestHeader} from '../../scripts/lib/globe-analytic-source.mjs';
import {contentHash} from './library-content.mjs';
import {territorialCountryPrefix as sourceDirectory} from './territorial-source-archive.mjs';

export const worldDirectory='assets/data/territories/';
export const worldIndexPath=worldDirectory+'index.json';
const sourceProjection=worldDirectory+'observations/';
const sourceRoot='assets/data/territorial-entities/source/';
const faceDirectory=worldDirectory+'faces/world/';
const manifestPath=faceDirectory+'manifest.json';
const validHash=/^[a-f0-9]{64}$/;

// The world timeline owns dated geometry. A source observation may predate,
// span or be shared by several regimes. Never synthesize source observations
// from display polygons, or replace a reviewed period with a donor's lifetime.
function territoryLinks(index,receipt){
  const previous=new Map(),timelines=new Map(),owners=new Set();
  for(const row of index.sourceIdentities){
    if(previous.has(row.projectEntityId))throw Error('Duplicate territory identity '+row.projectEntityId);
    previous.set(row.projectEntityId,row);
  }
  for(const {id,properties} of index.readIndex.identities){
    if(timelines.has(id))throw Error('Duplicate territory timeline '+id);
    timelines.set(id,properties.metadata?.historicalTimeline);
  }
  const links=index.entities.map(({entityId:id})=>{
    if(owners.has(id)||!timelines.has(id))throw Error('Invalid territory owner '+id);
    owners.add(id);
    const row=previous.get(id),history=timelines.get(id);
    const ids=row?.sourceEntityIds??history?.sourceEntityIds??(history?.entityId===id?[id]:[]);
    if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||
       ids.some(k=>typeof k!=='string'||!/^[a-z][a-z-]*:[\w.-]+$/.test(k)))
      throw Error('Missing or invalid territory provenance '+id);
    if(history?.sourceEntityIds?.length&&!isDeepStrictEqual(new Set(ids),new Set(history.sourceEntityIds)))
      throw Error('Ambiguous territory provenance '+id);
    const originals=[];
    for(const entityId of ids){
      const path=sourceDirectory+entityId.replace(':','-')+'.json';
      const sha256=receipt(path);
      if(sha256===undefined){
        if(row?.originals?.some(o=>o.entityId===entityId))
          throw Error('Missing previously linked territorial source '+entityId);
        continue; // Face-native records have no separate source file.
      }
      if(!validHash.test(sha256))throw Error('Invalid territory source receipt '+entityId);
      originals.push({entityId,sha256});
    }
    return {...row,projectEntityId:id,sourceEntityIds:ids,sourceFeatureIds:row?.sourceFeatureIds??[],originals};
  });
  if(owners.size!==timelines.size)throw Error('Unbound territory timeline');
  return links;
}

export function territoryInput(path){
  return path===worldIndexPath||path.startsWith(sourceDirectory)||path.startsWith(sourceProjection)||
    path.startsWith(sourceRoot+'views/')||path.startsWith(sourceRoot+'lineages/')||path.startsWith(sourceRoot+'snapshots/')||
    path.startsWith(faceDirectory)||path.startsWith(worldDirectory+'countries/')||
    path.startsWith(worldDirectory+'country-parts/');
}

// Only this entry is written for the live territory catalog. The manifest
// binds all shared coordinate chunks; the archive owns original source bytes.
function integrateTerritories(index,receipt){
  const world=receipt(manifestPath);
  if(!validHash.test(world))throw Error('Missing world face manifest');
  const links=territoryLinks(index,receipt);
  if(isDeepStrictEqual(index.sourceIdentities,links)&&index.worldFacesSha256===world)return false;
  index.sourceIdentities=links;
  index.worldFacesSha256=world;
  return true;
}

export function prepareTerritoryWrite(files,baseline,read,removed=new Map(),catalog){
  const paths=[...files.keys(),...removed.keys()];
  if(!paths.some(territoryInput))return;
  if(removed.has(worldIndexPath)||removed.has(manifestPath))throw Error('Cannot remove the live territory catalog');
  if(catalog&&files.has(worldIndexPath))throw Error('Two simultaneous territory catalog writers');
  const index=catalog?.index??JSON.parse(files.get(worldIndexPath)??read(worldIndexPath));
  const hashes=new WeakMap();
  function receipt(path){
    if(removed.has(path))return;
    if(!files.has(path))return baseline[path]?.sha256;
    const bytes=files.get(path);
    if(!hashes.has(bytes))hashes.set(bytes,contentHash(bytes));
    return hashes.get(bytes);
  }
  if(catalog){
    // Both objects belong to this save. Identity and observation tables
    // cannot be edited in a boundary-only transaction.
    if(index.sourceCatalog!==catalog.previous.sourceCatalog||index.sourceIdentities!==catalog.previous.sourceIdentities)
      throw Error('Unexpected observation edit in a boundary transaction');
    integrateTerritories(index,receipt);
    files.set(worldIndexPath,Buffer.from(JSON.stringify(index)+'\n'));
    paths.push(worldIndexPath);
    assertTerritoryScope(paths,baseline,receipt,path=>files.get(path)??read(path),index,read,catalog.previous);
    // These byte receipts belong to this single synchronous archive write.
    return hashes;
  }
  assertTerritoryScope(paths,baseline,receipt,path=>files.get(path)??read(path),index,read);
  if(integrateTerritories(index,receipt)){
    files.set(worldIndexPath,Buffer.from(JSON.stringify(index)+'\n'));
  }else if(files.has(worldIndexPath)&&receipt(worldIndexPath)===baseline[worldIndexPath]?.sha256){
    files.delete(worldIndexPath);
  }
}

export function assertTerritoryScope(paths,baseline,receipt,read,index,readBaseline,previous){
  const changed=path=>baseline[path]?.sha256!==receipt(path);
  const parts=paths.filter(p=>p.startsWith(faceDirectory)&&p!==manifestPath&&changed(p));
  if(parts.length||changed(manifestPath)){
    if(!changed(manifestPath))throw Error('Changed territorial faces require a matching manifest');
    const manifest=faceManifestHeader(read(manifestPath));
    if(manifest.schemaVersion!==2||manifest.parent!=='world'||!manifest.chunks)
      throw Error('Invalid shared territory manifest');
    const expected=new Map();
    for(const rows of Object.values(manifest.chunks))for(const {file,sha256} of rows)
      expected.set(faceDirectory+file,sha256);
    for(const key of ['decisions','variants','periods'])if(manifest[key])
      expected.set(faceDirectory+key+'.json',manifest[key]);
    for(const [path,sha] of expected)if(!validHash.test(sha)||receipt(path)!==sha)
      throw Error('Territory manifest does not match '+path);
    for(const path of parts)if(receipt(path)!==expected.get(path))
      throw Error('Unregistered territory change '+path);
  }
  const projected=paths.filter(p=>p.startsWith(sourceProjection)&&changed(p));
  const observations=index.sourceCatalog;
  if(!Array.isArray(observations?.entities)||!Array.isArray(observations.views)||
     !Array.isArray(observations.snapshots)||!Array.isArray(observations.lineages))
    throw Error('Missing integrated territory observations');
  if(!changed(worldIndexPath)&&!projected.length)return;
  const prior=(previous??JSON.parse(readBaseline(worldIndexPath))).sourceCatalog;
  const revised=!isDeepStrictEqual(observations,prior);
  if(revised&&!paths.some(p=>p.startsWith(sourceRoot)&&changed(p)))
    throw Error('Territory observations cannot be edited independently');
  const rows=new Map(observations.entities.map(row=>[sourceProjection+row.file,row]));
  if(rows.size!==observations.entities.length)throw Error('Duplicate territory observation');
  for(const path of projected){
    const original=sourceDirectory+path.slice(sourceProjection.length,-3);
    if(!changed(original)||!revised||rows.get(path)?.sha256!==receipt(path))
      throw Error('Territory source projection cannot be edited independently: '+path);
  }
  if(revised)for(const old of prior.entities){
    const path=sourceProjection+old.file;
    if(!rows.has(path)&&receipt(path)!==undefined)throw Error('Unpaired territory observation removal '+path);
  }
  if(revised)for(const [path,row] of rows){
    if(!validHash.test(row.sha256)||receipt(path)!==row.sha256)
      throw Error('Mismatched territory observation '+path);
  }
}

export function assertTerritoryWrite(index,receipt){
  if(index.worldFacesSha256!==receipt(manifestPath)||!validHash.test(index.worldFacesSha256)||
     !isDeepStrictEqual(index.sourceIdentities,territoryLinks(index,receipt)))
    throw Error('Incomplete territory catalog: prepare the source links and shared faces together');
}
