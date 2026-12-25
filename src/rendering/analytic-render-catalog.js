import {validateBuiltinReadIndex} from '../data/builtin-country-files.js';
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
// Rendering only needs the immutable owner/regime registry, exact date
// geometry/parent/lifetime bindings and explicit occupation authority. The
// document engine remains the sole source of names, flags, colors and other
// properties. Do not decode the 32MB document catalog a second time just to
// recover this projection on a mobile device.
export function projectAnalyticRenderCatalog(index,catalogSha256){
 if(!hex(catalogSha256))throw Error('Invalid analytic render catalog source hash');
 const read=validateBuiltinReadIndex(index);
 const identities=read.identities.map(({id,type,properties})=>{
  const occupations=properties.metadata?.occupationHistory;
  return {id,type,geometry:null,properties:{entityKind:properties.entityKind,
   metadata:occupations===undefined?{}:{occupationHistory:occupations}}};
 });
 const {lifetimes,geometryBindings,parentRelations,schemaVersion}=read.records;
 const render={...index,readIndex:{schemaVersion:read.schemaVersion,sourceHashes:read.sourceHashes,identities,
  records:{schemaVersion,lifetimes,geometryBindings,parentRelations,propertyBindings:[]}}};
 validateBuiltinReadIndex(render);
 return {schema:1,catalogSha256,index:render};
}
export function readAnalyticRenderCatalog(packet,catalogSha256){
 if(packet?.schema!==1||!hex(catalogSha256)||packet.catalogSha256!==catalogSha256||!packet.index)
  throw Error('Analytic render catalog source identity mismatch');
 const read=validateBuiltinReadIndex(packet.index);
 if(read.records.propertyBindings.length||read.identities.some(i=>Object.keys(i.properties).some(k=>k!=='entityKind'&&k!=='metadata')||
   Object.keys(i.properties.metadata??{}).some(k=>k!=='occupationHistory')))throw Error('Invalid analytic render catalog projection');
 return packet.index;
}
