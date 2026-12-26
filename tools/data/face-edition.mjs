import {readFileSync} from 'node:fs';
import {facePublicationPaths,publishLibraryRuntime} from './library-store.mjs';

const {base,action,source}=JSON.parse(readFileSync(0,'utf8'));
if(action!=='publish')throw Error('Unknown face storage action');
const trial=process.env.PANDO_REVIEW_TEST_BRANCH;
if(trial!==undefined&&!/^work\/review-race-[a-z0-9-]+$/.test(trial))throw Error('Invalid review test branch');
try{
  const result=publishLibraryRuntime({prefixes:facePublicationPaths(base,source),expectedRemote:base,sourceRevision:source,
    branch:trial??'work/active',connectViewer:!trial,updateAppPin:!trial});
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.paths.length}));
}catch(error){
  if(error.remoteRevision)process.stdout.write(JSON.stringify({retryBase:error.remoteRevision}));
  else if(error.cause?.code==='EEXIST'&&error.cause.path?.endsWith('.lock'))
    process.stdout.write(JSON.stringify({busy:true}));
  else throw error;
}
