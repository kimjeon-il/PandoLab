import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';

export const lsibFile='tools/historical-library/sources/lsib-11.4/boundaries.geojson.gz';
const sha256='de87a3d317b7c18c07a8d16d1299778aaa19fd43a8d7b06a1217ac397cbd4194';
const id='48d9381a-1d05-4575-b181-560e2331f69f';
const path=[[52.58457400000003,41.85702500000008],[52.67963000000003,41.920949000000064],[52.798718000000065,42.00092100000006]];
const a=[52.58457400000003,41.85702499402246],b=[52.79871800000008,42.00092099408643];
const before={KAZ:[b,a],TKM:[a,[52.61132415065289,41.875],b]};
const digests={
  KAZ:['935d020ddf31d4b1a32ae9814fc985e8d354aa84ae7d0dd6c5b381c802f7bf1f','732a7df25397f46dfda63faaf7c094f40ce0f52872c9aba6b408d25fed46e635'],
  TKM:['6e34f7b96abfdbbf6c2892fc04fd955b8c167e7490e21c60889c636cfa474ab7','a4d7d383a0a03f4719a9342022001537820b1beff1be2831cab201b94c7ad12d']
};
export const caspianCorrection={source:lsibFile,sha256,id,from:'2022-01-01',before,path,digests};
export function verifyCaspianSource(bytes){
  if(createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('Unexpected LSIB edition');
  const text=gunzipSync(bytes).toString(),i=text.indexOf(id);
  const feature=JSON.parse(text.slice(text.lastIndexOf('{"type":"Feature"',i),text.indexOf('{"type":"Feature"',i)).trim().replace(/,$/,''));
  const p=feature.properties;
  if(p.ID!==id||p.CC1_GENC3!=='KAZ'||p.CC2_GENC3!=='TKM'||p.STATUS!=='International Boundary'||
     JSON.stringify(feature.geometry.coordinates.slice(2,5))!==JSON.stringify(path))throw Error('LSIB path mismatch');
}
export function correctCaspian(source,owner,digest,modern){
  if(digests[owner]?.[modern?1:0]!==digest)throw Error('Unexpected preimage '+owner);
  const geometry=structuredClone(source),old=before[owner];
  let hits=0;
  for(const polygon of geometry.type==='Polygon'?[geometry.coordinates]:geometry.coordinates)
    for(const ring of polygon){
      const start=ring.findIndex(([x,y])=>x===old[0][0]&&y===old[0][1]);
      if(start<0)continue;
      if(!start||start+old.length>=ring.length||JSON.stringify(ring.slice(start,start+old.length))!==JSON.stringify(old))
        throw Error('Caspian attachment mismatch');
      ring.splice(start,old.length,...(owner==='KAZ'?path.slice().reverse():path));
      hits++;
    }
  if(hits!==1)throw Error('Expected exactly one Caspian frontier');
  return geometry;
}
