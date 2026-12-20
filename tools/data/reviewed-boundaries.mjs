import {execFileSync} from 'node:child_process';
import {dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readBuiltinCountry,encodeBuiltinCountries,finalizeBuiltinWorldFiles,sameCountryGeometry} from './builtin-country-bytes.mjs';
import {builtinCountryFileSpecs,builtinGeometryFiles} from '../../src/data/builtin-country-files.js';
import {assertHistoricalCompiledChanges,assertHistoricalDisplayReview} from '../gis/historical-display-review.mjs';

const prefix='assets/data/builtin-world/generated/v1/';
const key=g=>JSON.stringify([g.id,g.version]);
const hash=g=>createHash('sha256').update(JSON.stringify([g.type,g.coordinates])).digest('hex');
const period=(a,b)=>(a.validFrom||'')===b.start&&(a.validTo||'')===b.end;

function conflict(message,cause){
  return Object.assign(Error(message,{cause}),{code:'REVIEW_CONFLICT'});
}

function applyArc(arc,current,approved,id){
  const {PANDO_REVIEW_PYTHON:python,PANDO_REVIEW_MODULE:module}=process.env;
  if(!arc)throw conflict('수정 구간을 다시 확인하세요 · '+id);
  if(!python||!module)throw Error('검수 도구 경로가 필요합니다.');
  const program=`import json,sys,review,editing,shapely as sh
arc,current,approved=json.load(sys.stdin)
g=editing.replay_arc(review,arc,sh.geometry.shape(current),sh.geometry.shape(approved))
print(json.dumps(sh.geometry.mapping(g),allow_nan=False))`;
  try{
    return JSON.parse(execFileSync(python,['-B','-c',program],{cwd:dirname(module),windowsHide:true,
      input:JSON.stringify([arc,current,approved]),maxBuffer:64*1024*1024,stdio:['pipe','pipe','pipe']}));
  }catch(error){
    const detail=error.stderr?.toString().trim().split('\n').at(-1);
    if(!detail?.startsWith('ValueError:'))throw error;
    throw conflict('공유 구간 재적용 실패 · '+id+' · '+detail,error);
  }
}

export function encodeReview({base,changes,shapes,reason,evidence,arc},read,readBatch){
  if(!changes?.length||!reason?.trim())throw Error('Missing scope or reason');
  const cache=new Map();
  const previous=file=>{
    if(!cache.has(file))cache.set(file,read(prefix+file));
    return cache.get(file);
  };
  const index=JSON.parse(previous('index.json')),next=structuredClone(index);
  if(readBatch){
    const owners=new Set(changes.map(change=>change.id));
    const entries=index.entities.filter(entry=>owners.has(entry.entityId));
    const references=new Set(entries.flatMap(entry=>entry.geometryRefs.map(key)));
    const specs=new Map([...entries.flatMap(builtinCountryFileSpecs),
      ...index.geometryAssets.filter(asset=>references.has(key(asset))).flatMap(builtinGeometryFiles)]
      .map(spec=>[spec.file,spec.compressedBytes]));
    let paths=[],bytes=0;
    const flush=()=>{
      if(!paths.length)return;
      const result=readBatch(paths.map(file=>prefix+file));
      for(const file of paths){
        const data=result.get(prefix+file);
        if(!Buffer.isBuffer(data))throw Error('Missing reviewed owner asset: '+file);
        cache.set(file,data);
      }
      paths=[];bytes=0;
    };
    for(const [file,size] of specs){
      if(bytes+size>64*1024*1024)flush();
      paths.push(file);bytes+=size;
    }
    flush();
  }
  const hashes=new Map(index.geometryAssets.map(g=>[key(g),g.contentSha256]));
  const countries=[], originals=new Map(),resolved=new Map(),unchanged=new Set(),sharedGeometries=new Map();
  for(const change of changes){
    const {id}=change;
    if(!originals.has(id)){
      const entity=index.entities.find(e=>e.entityId===id);
      if(!entity)throw conflict('대상 객체가 더 이상 없습니다 · '+id);
      originals.set(id,readBuiltinCountry(entity,index,previous,{sharedGeometries}));
    }
    const country=originals.get(id);
    const found=country.timelineRecords.geometryBindings.filter(b=>period(b,change));
    if(found.length!==1)throw conflict('형상 기간 변경 · '+id);
    const ref=key(found[0].geometryRef);
    const actual=country.geometries.find(g=>key(g)===ref).geojson;
    const desired=shapes[change.hash];
    const geo=hashes.get(ref)===change.hash||hash(desired)===hash(actual)?desired:applyArc(arc,actual,desired,id);
    if(resolved.has(change.hash)&&hash(resolved.get(change.hash))!==hash(geo))
      throw conflict('공유 기간별 판본이 다릅니다 · '+id);
    resolved.set(change.hash,geo);
    if(hash(actual)===hash(geo))unchanged.add(change);
  }
  if(unchanged.size===changes.length)return new Map();
  for(const [id,before] of originals){
    // Existing geometry arrays are immutable. Copy descriptor state and the
    // list of references, not every coordinate in every historical version.
    const {geometries,...descriptor}=before;
    const country={...structuredClone(descriptor),geometries:[...geometries]},meta=country.identity.properties.metadata;
    const timeline=meta.historicalTimeline;
    const bindings=country.timelineRecords.geometryBindings;
    const updates=changes.filter(c=>c.id===id&&!unchanged.has(c));
    if(!updates.length)continue;
    for(const change of updates){
      const binding=bindings.find(b=>period(b,change)),geojson=resolved.get(change.hash);
      const digest=hash(geojson),ref={id:'historical-world:'+digest,version:1};
      const sources=country.sourceBindings.filter(s=>
        (s.validFrom||'')>=(change.start||'')&&(s.validTo||'9999-12-31')<=(change.end||'9999-12-31'));
      if(!sources.length)throw Error('Missing matching source: '+id);
      if(sources.some(source=>!sameCountryGeometry(country,binding.geometryRef,source.geometryRef)))
        throw conflict('Source interval no longer matches the display geometry · '+id);
      for(const source of sources){
        const v=timeline.geometryVersions.find(t=>t.versionId===source.sourceVersionId);
        if(!v)throw Error('Missing source version: '+id);
        const proof=evidence?.[change.key];
        if(!proof)throw Error('표시 승인 근거 필요 · '+id+' '+change.start+' · '+digest);
        const receipt={...proof,entityId:id,versionId:v.versionId,validFrom:source.validFrom??null,
          validTo:source.validTo??null,reason};
        if(receipt.parameters?.operation==='shared-boundary-edit'&&!receipt.geometrySha256){
          receipt.geometrySha256=digest;
          receipt.counterpartVersions=receipt.counterpartVersions.map(({geometryKey,...peer})=>({
            ...peer,geometrySha256:hash(resolved.get(geometryKey))
          }));
        }
        if(receipt.geometrySha256!==digest)throw conflict('검수 형상과 근거가 다릅니다 · '+id);
        assertHistoricalDisplayReview(id,{...v,validFrom:source.validFrom,validTo:source.validTo,
          geometry:geojson,historicalProvenance:{displayDetailReview:receipt}});
        const provenance=v.historicalProvenance??={};
        const prior=provenance.displayDetailReview;
        if(prior){
          const {compiledDerivatives=[],...original}=prior;
          receipt.compiledDerivatives=[...compiledDerivatives,original];
        }
        provenance.displayDetailReview=receipt;
        provenance.reviewBase={revision:base,contentSha256:hashes.get(key(source.geometryRef))??change.hash};
        source.geometryRef=ref;
      }
      binding.geometryRef=ref;
      if(!country.geometries.some(g=>key(g)===key(ref)))country.geometries.push({...ref,geojson});
    }
    timeline.geometryBindings=structuredClone(country.sourceBindings);
    const used=new Set([...bindings,...country.sourceBindings].map(b=>key(b.geometryRef)));
    country.geometries=country.geometries.filter(g=>used.has(key(g)));
    if(!assertHistoricalCompiledChanges(country,before,{readDisplayEvidence:read}))throw Error('No reviewed change');
    countries.push(country);
  }
  const files=encodeBuiltinCountries(next,countries,new Map());
  finalizeBuiltinWorldFiles(next,files,{previousIndex:index,readPreviousGeometry:previous});
  for(const country of countries){
    const restored=readBuiltinCountry(next.entities.find(e=>e.entityId===country.entityId),next,f=>files.get(f)??previous(f),{sharedGeometries});
    if(!isDeepStrictEqual(country,restored))throw Error('Review readback failed: '+country.entityId);
  }
  return new Map([...files].map(([file,bytes])=>[prefix+file,bytes]));
}
