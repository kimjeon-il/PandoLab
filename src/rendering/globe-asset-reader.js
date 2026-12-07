import { createStoredAssetLoader } from '../data/stored-asset-loader.js';
import { acquireSharedRequest, waitForConsumer } from '../runtime/async-request.js';
import { workerPriority } from '../runtime/worker-admission-queue.js';
import { estimateGlobeWorkingBytes } from './globe-work-scheduler.js';

// Verified packet I/O and deferred-write accounting share a single owner.
export function createGlobeAssetReader({dataRevision, catalogPacks = new Map(), cacheBudget, residency, loadGate, packetTasks, metrics, lifetime, resolveUrl}) {
  let persistenceBytes = 0, persistencePeakBytes = 0, persistenceSkipped = 0;
  const packFlights = new Map(), failedPacks = new Set();
  function reserveDeferredWrite(bytes) {
    // Cache writes may retain the verified source and a Response copy.
    const size = bytes*2;
    if (persistenceBytes+size>cacheBudget.persistenceBytes) {persistenceSkipped++; return null;}
    const release = residency.reserve(size, {kind:'disk-cache-write', optional:true, trimFirst:false});
    if (!release) {persistenceSkipped++; return null;}
    persistenceBytes+=size; persistencePeakBytes = Math.max(persistencePeakBytes, persistenceBytes);
    let ended = false; return () => {if (ended)return; ended = true; persistenceBytes-=size; release();};
  }
  const loader = createStoredAssetLoader({dataRevision, cachePolicy:'immutable', deferCacheWrite:true, reserveDeferredWrite, resolveUrl});
  async function readPackedPage(row, {spec, start, end}, phase, label, signal, priority) {
    if (failedPacks.has(spec.sha256)) return null;
    signal?.throwIfAborted();
    // One network admission per pack, independently of its consumers' decode admissions.
    const {flight, release} = acquireSharedRequest(packFlights, spec.sha256, entry => {
      entry.bytes = loadGate.run({bytes:spec.compressedBytes * 3, priority, signal:entry.controller.signal, kind:'load-catalog-pack'},
        async () => (await loader.loadStoredAsset(spec, phase, spec.sha256, '지도 색인 묶음', bytes => bytes, entry.controller.signal)).value);
    });
    try {
      const packed = await waitForConsumer(flight.bytes, signal);
      const bytes = packed.slice(start, end);
      await loader.validateStoredAsset(bytes, row, label);
      return bytes;
    } catch (error) {
      signal?.throwIfAborted();
      if (!error.memoryPressure && error.name !== 'AbortError') failedPacks.add(spec.sha256);
      return null;
    } finally {
      release();
    }
  }
  async function load(row, kind, {phase = 'startup', label = 'Three.js 지도 자산', signal = lifetime.signal, priority = phase==='startup'?10:0, ...parameters} = {}) {
    const required = workerPriority(priority) >= 10;
    const member = kind === 'spatial-catalog-page' && required ? catalogPacks.get(row.sha256) : null;
    const packed = member ? await readPackedPage(row, member, phase, label, signal, priority) : null;
    return loadGate.run({bytes:estimateGlobeWorkingBytes(row, kind), priority, signal, kind:'load-'+kind}, async({handoff}) => {
      const bytes = packed ?? (await loader.loadStoredAsset(row, phase, row.sha256, label, value => value, signal)).value;
      handoff();
      return metrics.track('three.decode-packet', () => packetTasks.decode(kind, bytes, row, {signal, priority, ...parameters}));
    });
  }
  async function loadTerritorialStroke(row, signal, priority, descriptor) {
    if (!descriptor.sources)return load(row,'stroke', {signal, priority});
    const options={bytes:estimateGlobeWorkingBytes(descriptor.spec,'stroke'),priority,signal,kind:'load-stroke-batch'};
    return loadGate.runBatch(options,descriptor.sources,async({spec},readSignal)=>{
      const result=await loader.loadStoredAsset(spec,'startup',spec.sha256,'역사 국경선',bytes=>bytes,readSignal);
      return {bytes:result.value,spec};
    },inputs=>metrics.track('three.combine-strokes',()=>packetTasks.combineStoredStrokes(inputs,{signal,priority})));
  }
  return Object.freeze({load, loadTerritorialStroke, stats:() => ({
    bytes:persistenceBytes, peakBytes:persistencePeakBytes, skipped:persistenceSkipped,
  })});
}
