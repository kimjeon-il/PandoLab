import {readFileSync} from 'node:fs';
import {storeReviewedWorkChanges,prepareReviewedRelease} from './library-store.mjs';

const input=JSON.parse(readFileSync(0,'utf8'));
if(process.argv[2]==='--replay'){
  try{
    const {revision}=await prepareReviewedRelease(input.revision,[input.change]);
    console.log(JSON.stringify({revision}));
  }catch(error){
    if(error.code!=='REVIEW_CONFLICT')throw error;
    console.log(JSON.stringify({conflict:error.message}));
  }
}else console.log(JSON.stringify(await storeReviewedWorkChanges(input)));
