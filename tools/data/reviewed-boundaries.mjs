import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readBuiltinCountry,encodeBuiltinCountries,finalizeBuiltinWorldFiles} from './builtin-country-bytes.mjs';
import {assertHistoricalCompiledChanges,assertHistoricalDisplayReview} from '../gis/historical-display-review.mjs';

const prefix='assets/data/builtin-world/generated/v1/';
const key=g=>JSON.stringify([g.id,g.version]);
const hash=g=>createHash('sha256').update(JSON.stringify([g.type,g.coordinates])).digest('hex');
const period=(a,b)=>(a.validFrom||'')===b.start&&(a.validTo||'')===b.end;

export function encodeReview({base,changes,shapes,reason,evidence},read){
  if(!changes?.length||!reason?.trim())throw Error('Missing scope or reason');
  const cache=new Map();
  const previous=file=>{
    if(!cache.has(file))cache.set(file,read(prefix+file));
    return cache.get(file);
  };
  const index=JSON.parse(previous('index.json')),next=structuredClone(index);
  const hashes=new Map(index.geometryAssets.map(g=>[key(g),g.contentSha256]));
  const countries=[];
  for(const id of new Set(changes.map(c=>c.id))){
    const before=readBuiltinCountry(index.entities.find(e=>e.entityId===id),index,previous);
    const country=structuredClone(before),meta=country.identity.properties.metadata;
    const timeline=meta.historicalTimeline;
    const bindings=country.timelineRecords.geometryBindings;
    for(const change of changes.filter(c=>c.id===id)){
      const found=bindings.filter(b=>period(b,change)&&hashes.get(key(b.geometryRef))===change.hash);
      if(found.length!==1)throw Error('Changed binding: '+id);
      const binding=found[0],old=key(binding.geometryRef),geojson=shapes[change.hash];
      const digest=hash(geojson),ref={id:'historical-world:'+digest,version:1};
      const sources=country.sourceBindings.filter(s=>key(s.geometryRef)===old&&
        (s.validFrom||'')>=(change.start||'')&&(s.validTo||'9999-12-31')<=(change.end||'9999-12-31'));
      if(!sources.length)throw Error('Missing matching source: '+id);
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
            ...peer,geometrySha256:hash(shapes[geometryKey])
          }));
        }
        if(receipt.geometrySha256!==digest)throw Error('검수 형상과 근거가 다릅니다 · '+id);
        assertHistoricalDisplayReview(id,{...v,validFrom:source.validFrom,validTo:source.validTo,
          geometry:geojson,historicalProvenance:{displayDetailReview:receipt}});
        const provenance=v.historicalProvenance??={};
        const prior=provenance.displayDetailReview;
        if(prior){
          const {compiledDerivatives=[],...original}=prior;
          receipt.compiledDerivatives=[...compiledDerivatives,original];
        }
        provenance.displayDetailReview=receipt;
        provenance.reviewBase={revision:base,contentSha256:change.hash};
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
    const restored=readBuiltinCountry(next.entities.find(e=>e.entityId===country.entityId),next,f=>files.get(f)??previous(f));
    if(!isDeepStrictEqual(country,restored))throw Error('Review readback failed: '+country.entityId);
  }
  return new Map([...files].map(([file,bytes])=>[prefix+file,bytes]));
}
