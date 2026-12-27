import {bindBuiltinFlags} from './builtin-flag-assets.js';
import { trackPending } from '../runtime/async-request.js';
import {inspectionSource} from './inspection-source.js';
import { createStoredAssetLoader } from './stored-asset-loader.js';
import { createBuiltinProjectSetup } from '../document/project-setup.js';
import { normalizeTemporalInterval } from '../document/temporal.js';
import { builtinGeometryKey as geometryKey, queryMonthEnd, resolveBuiltinWorldGeometry,
  selectBuiltinCountries, selectBuiltinCountryObjects, assembleBuiltinWorld } from './builtin-world-catalog.js';
import { builtinCountryAssets, projectTerritorialIndex, validateBuiltinReadIndex } from './builtin-country-files.js';
import {builtinNormalizedRead,builtinIdentityRegistry,createBuiltinCountryObjectCatalog} from './builtin-country-identity.js';
import { PROJECT_SCHEMA_VERSION } from '../runtime/version-contract.js';

export { selectBuiltinCountries, selectBuiltinCountryObjects, assembleBuiltinWorld, resolveBuiltinWorldGeometry };

// The verified country catalog provides source coverage. The project retains
// every original temporal interval; C++ owns month-end selection.
export function createBuiltinWorldLoader({manifestUrl, manifestSpec, dataRevision, selection, assetRoot, historyBounds,startupAssets=null, fetchFn = globalThis.fetch, cacheStorage = globalThis.caches}) {
  if (!manifestUrl||!manifestSpec?.sha256||!dataRevision)throw new Error('Builtin country catalog integrity metadata is required');
  const base = new URL(manifestUrl, globalThis.location?.href), parse = bytes => JSON.parse(new TextDecoder().decode(bytes));
  const assetOptions = {dataRevision, fetchFn, cacheStorage, resolveUrl:spec => new URL(spec.url, base).href};
  // The mutable catalog belongs to a revision. Content-hashed countries do not:
  // unchanged files must survive a newer catalog/data revision without refetching.
  const catalogs = createStoredAssetLoader(assetOptions);
  const assets = createStoredAssetLoader({...assetOptions, cachePolicy:'immutable'});
  let indexPromise, readMetadata, geometryAssetsByRef, outlines;
  const geometries = new Map(), pending = new Map();
  let retainedSourceBytes = 0;
  const sourceBudget = 16*1024*1024;
  function rememberSource(key,value) {
    const bytes = value.length*2;
    if (geometries.has(key))retainedSourceBytes-=geometries.get(key).length*2;
    geometries.delete(key);
    if(bytes>sourceBudget){return;}
    retainedSourceBytes+=bytes;
    while(retainedSourceBytes>sourceBudget&&geometries.size){const oldest=geometries.keys().next().value;retainedSourceBytes-=geometries.get(oldest).length*2;geometries.delete(oldest);}
    geometries.set(key,value);
  }
  function parseIndex(bytes) {
    const value = projectTerritorialIndex(parse(bytes),selection); builtinCountryAssets(value);
    if (value.template?.schemaVersion!==PROJECT_SCHEMA_VERSION||value.template?.format!=='pandolab-project-state'
        ||Object.hasOwn(value.template,'projectSetup'))throw new Error('Invalid builtin world index');
    const read = validateBuiltinReadIndex(value);
    const freeze = value => {if (value&&typeof value==='object'&&!Object.isFrozen(value)) {for (const child of Object.values(value))freeze(child); Object.freeze(value);}return value;};
    const projected=freeze(builtinNormalizedRead(value,read)); freeze(value.template);
    readMetadata = {...value.template, territorialEntities:projected.identities, timelineRecords:projected.records,
        geometryResources:freeze(value.geometryAssets.map(({id, version, type, contentSha256, decodedBytes}) => ({id, version, type, contentSha256, decodedBytes})))};
    for (const row of value.entities) {
      if (!Array.isArray(row.coverage))throw new Error('Invalid builtin country coverage descriptor');
      for (const interval of row.coverage) {
        if (!interval||!['validFrom','validTo'].every(key => interval[key]===null||typeof interval[key]==='string'&&interval[key].trim()))throw new Error('Invalid builtin country coverage descriptor');
        normalizeTemporalInterval(interval.validFrom, interval.validTo);
      }
    }
    geometryAssetsByRef = new Map(value.geometryAssets.map(asset => [geometryKey(asset), asset]));
    return value;
  }
  async function loadIndex() {
    if (!indexPromise)indexPromise = catalogs.loadAsset({...manifestSpec, url:base.href},'builtin-world','index','국가 자료 목록', parseIndex)
      .then(({value}) => value).catch (error => {indexPromise = null; throw error;});
    return indexPromise;
  }
  async function loadGeometry(asset) {
    const key = asset.id;
    if (geometries.has(key)) {const value=geometries.get(key);geometries.delete(key);geometries.set(key,value);return value;}
    const existing = pending.get(key);
    if (existing)return existing;
    const reading = readGeometry(asset)
      .then(value => {rememberSource(key,value); return value;});
    return trackPending(pending, key, reading);
  }
  async function readGeometry(asset) {
    if(!asset.topology)throw Error('Unified topology required');
    if(!historyBounds?.url)throw Error('Missing signed territorial outlines');
    const inspection=inspectionSource(historyBounds,assets,assetRoot);
    outlines??=inspection.index().then(value=>{
      const refs=new Map();
      for(const [key,revision]of Object.entries(value.bindings)){
        const [,id,version]=JSON.parse(key);
        const slot=JSON.stringify([id,version]);
        if(refs.has(slot)&&refs.get(slot)!==revision)throw Error('Conflicting topology binding '+id);
        refs.set(slot,revision);
      }
      return refs;
    }).catch(error=>{outlines=null;throw error;});
    const refs=await outlines,slot=JSON.stringify([asset.id,asset.version]);
    if(!refs.has(slot))throw Error('Missing topology binding '+asset.id);
    const coordinates=await inspection.coordinates(refs.get(slot));
    return decodeGeometryContent(new TextEncoder().encode(JSON.stringify({type:asset.type,coordinates})),asset);
  }
  async function decodeGeometryContent(buffer, asset) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    const actual = [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2,'0')).join('');
    if (actual!==asset.contentSha256)throw Error('Builtin geometry content hash mismatch: '+asset.id);
    return new TextDecoder('utf-8', {fatal:true}).decode(buffer);
  }
  async function loadGeometryResources(requirements, {isCurrent = () => true} = {}) {
    await loadIndex();
    const rows = await Promise.all(requirements.map(async requirement => {
      if (!isCurrent())throw Object.assign(Error('Builtin geometry request superseded'), {name:'AbortError', cancelled:true});
      const asset = geometryAssetsByRef.get(geometryKey(requirement));
      if (!asset||['type','contentSha256','decodedBytes'].some(key => asset[key]!==requirement[key]))throw Error('Builtin geometry requirement does not match pinned catalog');
      return {id:asset.id, version:asset.version, source:await loadGeometry(asset)};
    }));
    if (!isCurrent())throw Object.assign(Error('Builtin geometry request superseded'), {name:'AbortError', cancelled:true});
    return rows;
  }
  async function loadCoreBytes(receipt,session) {
    if(receipt.catalogSha256!==manifestSpec.sha256||receipt.parts.length!==3)
      throw Error('Core packets do not match the selected territorial catalog');
    const parts=await Promise.all(receipt.parts.map(async spec=>{
      const warmed=await startupAssets?.take(spec);
      if(warmed)return new Uint8Array(warmed);
      const {value}=await assets.loadAsset({...spec,url:new URL(spec.url,assetRoot).href},
        'builtin-world',spec.sha256,'지도 문서',buffer=>new Uint8Array(buffer));
      return value;
    }));
    parts[1]=bindBuiltinFlags(parts[1],receipt.parts[1].sha256);
    parts.push(new TextEncoder().encode(','+JSON.stringify(session).slice(1)));
    const length=parts.reduce((total,part)=>total+part.length,0);
    if(length>64*1024*1024)throw Error('Core document exceeds admission budget');
    const bytes=new Uint8Array(length);
    let offset=0;
    for(const part of parts){bytes.set(part,offset);offset+=part.length;}
    return bytes;
  }
  async function loadProject(month, {isCurrent = () => true} = {}) {
    const assertCurrent = () => {if (!isCurrent())throw Object.assign(new Error('Builtin query superseded'), {name:'AbortError', cancelled:true});};
    assertCurrent();
    await loadIndex(); assertCurrent();
    queryMonthEnd(month);
    const project = {...readMetadata, projectSetup:createBuiltinProjectSetup(month), geometries:[]};
    return {project, fingerprint:`${manifestSpec.sha256}:complete-timeline`};
  }
  async function loadCountryIdentityRegistry(){return builtinIdentityRegistry(await loadIndex());}
  let countryObjectsPromise;
  function loadCountryObjects(){return countryObjectsPromise??=loadIndex().then(createBuiltinCountryObjectCatalog).catch(error=>{countryObjectsPromise=null;throw error;});}
  return Object.freeze({loadIndex, loadProject, loadCoreBytes, loadGeometryResources,loadCountryIdentityRegistry,loadCountryObjects});
}
