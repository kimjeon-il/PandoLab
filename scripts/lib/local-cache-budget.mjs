import {readFileSync} from 'node:fs';

const limits=JSON.parse(readFileSync(new URL('../../config/local-cache.json',import.meta.url)));
const values=Object.values(limits);
if(values.some(n=>!Number.isSafeInteger(n)||n<=0)||values.reduce((a,b)=>a+b,0)>2048)
  throw Error('Invalid aggregate local cache budget');
export const cacheBytes=Object.freeze(Object.fromEntries(Object.entries(limits).map(([k,n])=>[k,n*1024**2])));
