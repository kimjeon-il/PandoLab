import {readFileSync} from 'node:fs';
import {publishFaceEdition} from './library-store.mjs';
import {channelHead,edition,withInheritedManifestReads} from './library-editions.mjs';

const {base,action,source}=JSON.parse(readFileSync(0,'utf8'));
if(!['publish','resumeViewer'].includes(action))throw Error('Unknown face storage action');
const trial=process.env.PANDO_REVIEW_TEST_BRANCH;
if(trial!==undefined){
  if(!/^work\/review-race-verify-[a-f0-9]{32}$/.test(trial))throw Error('Invalid review test branch');
}
try{
  const branch=trial??'work/active',resume=action==='resumeViewer';
  if(resume&&channelHead(branch)!==source)throw Error('Data edition changed before Viewer retry');
  const result=await withInheritedManifestReads(()=>publishFaceEdition({
    base:resume?edition(source).parent:base,source,branch,resume
  }));
  if(!trial&&!result.viewerRevision)throw Error('Missing Viewer publication receipt');
  process.stdout.write(JSON.stringify({revision:result.revision,count:result.paths.length,
    viewerRevision:result.viewerRevision,verification:!!trial}));
}catch(error){
  if(error.remoteRevision)process.stdout.write(JSON.stringify({retryBase:error.remoteRevision}));
  else throw error;
}
