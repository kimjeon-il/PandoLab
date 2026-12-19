import {readFileSync} from 'node:fs';
import {storeReviewedWorkChanges} from './library-store.mjs';

const input=JSON.parse(readFileSync(0,'utf8'));
console.log(JSON.stringify(await storeReviewedWorkChanges(input)));
