import {createStoredAssetLoader} from './stored-asset-loader.js';

// Image references are carried by the signed property packet. No decoded
// image directory or timeline is retained after the display requests end.
let assets;
export async function loadBuiltinFlag(reference,signal,loader){
 const match=/^pandolab-flag:([a-f0-9]{64})\/([1-9]\d*)\/([1-9]\d*)$/.exec(reference);
 if(!match)throw Error('Invalid flag receipt');
 const [,sha256,stored,decoded]=match;
 if(+stored>64*1024*1024||+decoded>64*1024*1024)throw Error('Flag exceeds document budget');
 const spec={sha256,url:'assets/data/core-read/flags/'+sha256+'.bin.gz',encoding:'gzip',compressedBytes:+stored,decodedBytes:+decoded};
 const source=loader??(assets??=createStoredAssetLoader({
  cachePolicy:'immutable',dataRevision:globalThis.PANDOLAB_BUILD_META.dataRevision,
  resolveUrl:s=>new URL(s.url,document.baseURI).href
 }));
 const {value}=await source.loadAsset(spec,'flag',sha256,'Flag image',bytes=>{
  const url=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(!url.startsWith('data:image/'))throw Error('Invalid flag image');
  return url;
 },signal);
 return value;
}
