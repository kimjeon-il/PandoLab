import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {buildCountrySharedBoundarySegments,serializeCountrySharedBoundarySegments} from '../../src/geometry/boundary-topology.js';
import {filterOpposingBoundaryInteriors} from '../../src/geometry/territorial-internal-boundaries.js';
import {countryGeometrySignature} from '../../src/rendering/country-shared-boundary-cache.js';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function buildCountryBoundarySeed({features,month,catalogSha256,algorithmSha256,labels,computeContacts}){
 const signatures=Object.fromEntries(features.map(f=>[f.id,countryGeometrySignature(f)]));
 const labelAnchors=Object.fromEntries(features.flatMap((feature,i)=>{const point=labels[i]?.coordinate;return Array.isArray(point)&&point.length===2&&point.every(Number.isFinite)?[[feature.id,{signature:signatures[feature.id],coordinates:Array.from(point)}]]:[];}));
 const segments=serializeCountrySharedBoundarySegments(filterOpposingBoundaryInteriors(buildCountrySharedBoundarySegments(features,{computeContacts})));
 const decoded=Buffer.from(JSON.stringify({version:1,quality:'canonical',signatures,segments,labelAnchors})),bytes=gzipSync(decoded,{level:9,mtime:0}),sha256=hash(bytes),url='assets/data/display-boundaries/sha256-'+sha256+'.json.gz';
 return {spec:{url,sha256,encoding:'gzip',compressedBytes:bytes.length,decodedBytes:decoded.length,territorialCatalogSha256:catalogSha256,algorithmSha256,month},labelAnchors,bytes};
}
