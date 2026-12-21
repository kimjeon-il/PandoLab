import {readFileSync} from 'node:fs';
import {facePublicationPaths,publishLibraryRuntime} from './library-store.mjs';

const {base,action,source}=JSON.parse(readFileSync(0,'utf8'));
if(action==='publish'){
  const result=publishLibraryRuntime({prefixes:facePublicationPaths(base,source),expectedRemote:base,sourceRevision:source,
    branch:'work/active',connectViewer:true});
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.paths.length}));
}else throw Error('Unknown face storage action');
