import {channelHead,reviewChannel} from './library-editions.mjs';
import {territoryStore} from './territory-store.mjs';
import {librarySharedCheckout} from './library-context.mjs';
import {openFaceIndex} from './face-index.mjs';
import {readFileSync} from 'node:fs';
import {facePublicationPaths,publishLibraryRuntime} from './library-store.mjs';

const {base,action,source}=JSON.parse(readFileSync(0,'utf8'));
if(action!=='publish')throw Error('Unknown face storage action');
const trial=process.env.PANDO_REVIEW_TEST_BRANCH;
if(trial!==undefined){
  if(!/^work\/review-race-verify-[a-f0-9]{32}$/.test(trial))throw Error('Invalid review test branch');
  reviewChannel(trial);
}
try{
  const result=publishLibraryRuntime({prefixes:facePublicationPaths(base,source),expectedRemote:base,sourceRevision:source,
    branch:trial??'work/active',connectViewer:!trial,updateAppPin:!trial});
  if(!trial){
    const shared=librarySharedCheckout(),store=territoryStore(shared);
    try{
      const prior=store.active();
      if(!store.lookup(result.revision))openFaceIndex(shared,result.revision).close();
      if(channelHead('work/active')===result.revision)store.published(result.revision,prior);
    }finally{store.close();}
  }
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.paths.length}));
}catch(error){
  if(error.remoteRevision)process.stdout.write(JSON.stringify({retryBase:error.remoteRevision}));
  else throw error;
}
