import {parentPort,workerData} from 'node:worker_threads';
import {compileAnalyticVectorBand} from './globe-analytic-vector-band.mjs';
try{parentPort.postMessage(compileAnalyticVectorBand(workerData));}
catch(error){parentPort.postMessage({error:error?.stack??String(error)});}
