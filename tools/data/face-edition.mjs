import {readFileSync} from 'node:fs';
import {prepareFaceEdition,prepareFaceCatalog,facePublicationPaths,publishLibraryRuntime} from './library-store.mjs';

// The workbench supplies the reviewed snapshot on stdin. Do not move the
// public Viewer pin when publishing an authoring edition.
const {base,files,action,source}=JSON.parse(readFileSync(0,'utf8'));
const dir='assets/data/builtin-world/generated/v1/';
if(action==='catalog'){
  const result=await prepareFaceCatalog({base});
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.files.length}));
}else if(action==='prepare'){
  const bytes=new Map(Object.entries(files).map(([name,data])=>[dir+name,Buffer.from(data,'base64')]));
  const result=await prepareFaceEdition({base,files:bytes});
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.files.length}));
}else if(action==='publish'){
  const result=publishLibraryRuntime({prefixes:facePublicationPaths(base,source),expectedRemote:base,sourceRevision:source,
    branch:'work/active',updateAppPin:false});
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.paths.length}));
}else throw Error('Unknown face storage action');
