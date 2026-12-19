import { subscribeAbort } from '../runtime/async-request.js';
import { createStatelessWorkerLane } from '../runtime/stateless-worker-lane.js';
import { workerAssetUrl } from '../runtime/worker-asset-url.js';

export function createGlobeLabelSdfTasks({
  createWorker = () => new Worker(workerAssetUrl(new URL('./workers/globe-label-sdf-worker.js', import.meta.url)), {type:'module'}),
  scheduler = null,
} = {}) {
  const worker = createStatelessWorkerLane(createWorker, 60_000);
  let disposed = false, active = null, submitted = 0, completed = 0, cancelled = 0;
  let fontReceipt = null;
  function fontRasterState(fontUrl) {
    if (!worker.active || !fontReceipt || fontReceipt.fontUrl!==fontUrl ||
      fontReceipt.owner.stats().crashes!==fontReceipt.crashes)return null;
    return fontReceipt.compatible;
  }
  async function execute(rows, signal, priority, fontUrl, probes) {
    signal?.throwIfAborted();
    if (disposed||active)throw Error('Label SDF worker is unavailable');
    const owner = worker.acquire();
    const job = {owner}; active = job; submitted++;
    const abort = () => {
      if (active!==job)return;
      cancelled++; active = null;
      worker.retire(owner, 'label-sdf-superseded');
      fontReceipt = null;
    };
    const detachAbort = subscribeAbort(signal, abort);
    try {
      const needsProbes = fontUrl && fontRasterState(fontUrl)===null;
      const {result} = await owner.request('globe.label-sdf', {rows, fontUrl, probes:needsProbes?probes:null},
        {transfer:rows.filter(row => row.mask).map(row => row.mask.buffer), priority});
      signal?.throwIfAborted();
      const compatible = fontUrl && Array.isArray(result)
        ?result.find(row => typeof row.workerRasterCompatible==='boolean')?.workerRasterCompatible:null;
      if (typeof compatible==='boolean')
        fontReceipt = {owner,fontUrl,compatible,crashes:owner.stats().crashes};
      completed++;
      return result;
    }catch(error) {
      if (active===job) {
        worker.retire(owner, 'label-sdf-request-failed');
        fontReceipt = null;
      }
      throw error;
    }finally {
      detachAbort(); if (active===job)active = null;
    }
  }
  function run(rows, signal, {priority = 10, fontUrl = null, probes = null} = {}) {
    const task = () => execute(rows, signal, priority, fontUrl, probes);
    return scheduler?scheduler.run({signal, priority, kind:'sdf'}, task):task();
  }
  function dispose() {disposed = true; active = fontReceipt = null; worker.dispose('label-sdf-disposed');}
  return {run, fontRasterState, dispose, stats:() => ({submitted, completed, cancelled, active:!!active})};
}
