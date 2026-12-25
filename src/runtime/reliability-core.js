import { subscribeAbort, forwardAbort, waitForConsumer } from './async-request.js';
const RELIABILITY_ERROR_CATEGORIES = Object.freeze({
  NETWORK: 'NETWORK',
  PARSE: 'PARSE',
  SCHEMA: 'SCHEMA',
  GEOMETRY: 'GEOMETRY',
  RELATION: 'RELATION',
  TRANSACTION: 'TRANSACTION',
  RENDERER: 'RENDERER',
  CACHE: 'CACHE',
  WORKER: 'WORKER',
  STORAGE: 'STORAGE',
  CANCELLED: 'CANCELLED',
  STALE_RESULT: 'STALE_RESULT',
});

const RELIABILITY_SEVERITIES = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
  ERROR: 'error',
  FATAL: 'fatal',
});

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.cancelled === true;
}

export function createOperationalError({
  code = 'PL-INTERNAL-001',
  category = RELIABILITY_ERROR_CATEGORIES.TRANSACTION,
  severity = RELIABILITY_SEVERITIES.ERROR,
  retryable = false,
  userMessage = '',
  technicalMessage = '',
  objectIds = [],
  operationType = '',
  revision = 0,
  cause = null,
} = {}) {
  const error = new Error(technicalMessage || userMessage || code, cause ? { cause } : undefined);
  error.code = code;
  error.category = category;
  error.severity = severity;
  error.retryable = retryable === true;
  error.userMessage = String(userMessage || '');
  error.objectIds = [...new Set((objectIds || []).map(String).filter(Boolean))];
  error.operationType = String(operationType || '');
  error.revision = Number(revision || 0);
  if (cause && !error.cause) error.cause = cause;
  return error;
}

export function isRetryableHttpStatus(status) {
  return [408, 425, 429, 500, 502, 503, 504].includes(Number(status));
}

export function retryDelay(attempt, {
  baseDelay = 400,
  maxDelay = 4000,
  jitter = 0.18,
  random = Math.random,
} = {}) {
  const exponential = Math.min(maxDelay, baseDelay * (2 ** Math.max(0, Number(attempt || 1) - 1)));
  const spread = exponential * Math.max(0, Number(jitter || 0));
  return Math.max(0, Math.round(exponential - spread + random() * spread * 2));
}

export async function delayWithSignal(ms, signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = callback => value => {
      if (settled) return;
      settled = true;
      detach();
      callback(value);
    };
    const onResolve = finish(resolve);
    const onReject = finish(reject);
    const timer = setTimeout(onResolve, Math.max(0, Number(ms || 0)));
    const onAbort = () => {
      clearTimeout(timer);
      onReject(signal.reason || new DOMException('Aborted', 'AbortError'));
    };
    const detach = subscribeAbort(signal, onAbort);
    if (signal?.aborted)onAbort();
  });
}

export async function withRetry(operation, {
  maxAttempts = 3,
  baseDelay = 400,
  maxDelay = 4000,
  jitter = 0.18,
  shouldRetry = () => true,
  signal = null,
  onRetry = () => {},
} = {}) {
  let lastError = null;
  const attempts = Math.max(1, Number(maxAttempts || 1));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    try {
      return await operation({ attempt, signal });
    } catch (error) {
      lastError = error;
      if (isAbortError(error) || attempt >= attempts || !shouldRetry(error, attempt)) throw error;
      const delay = retryDelay(attempt, { baseDelay, maxDelay, jitter });
      onRetry({ attempt, delay, error });
      await delayWithSignal(delay, signal);
    }
  }
  throw lastError;
}

export function isRecoverableLoadError(error) {
  return error?.retryable === true && !isAbortError(error) && !error.restoreError && !error.cleanupError
    && (error.category === RELIABILITY_ERROR_CATEGORIES.NETWORK || String(error.code || '').startsWith('PL-NETWORK-'));
}

// Do not spend download attempts while the browser cannot make useful progress.
// Workers have no document, but can still observe their online/offline state.
export async function waitForRequestAvailability(signal = null, environment = globalThis) {
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
  const target = environment.window || environment, document = environment.document;
  const available = () => document?.visibilityState !== 'hidden' && environment.navigator?.onLine !== false;
  if (available() || typeof target.addEventListener !== 'function') return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      for (const type of ['online', 'focus', 'pageshow']) target.removeEventListener(type, check);
      document?.removeEventListener('visibilitychange', check);
      detachAbort();
    };
    const check = () => { if (available()) { cleanup(); resolve(); } };
    const abort = () => { cleanup(); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
    for (const type of ['online', 'focus', 'pageshow']) target.addEventListener(type, check);
    document?.addEventListener('visibilitychange', check);
    const detachAbort = subscribeAbort(signal, abort);
    if (signal?.aborted) abort(); else check();
  });
}

// A fresh foreground grace period is safer than charging frozen time to an I/O
// deadline. Progress renews the same deadline; old callbacks lose ownership.
export function createForegroundDeadline(callback, milliseconds, environment = globalThis) {
  const target = environment.window || environment, document = environment.document;
  let timer = null, version = 0, disposed = false;
  const clear = () => { version++; if (timer !== null) environment.clearTimeout(timer); timer = null; };
  const renew = () => {
    clear();
    if (disposed || document?.visibilityState === 'hidden') return;
    const current = version;
    timer = environment.setTimeout(() => {
      if (disposed || current !== version || document?.visibilityState === 'hidden') return;
      timer = null;
      callback();
    }, milliseconds);
  };
  document?.addEventListener('visibilitychange', renew);
  document?.addEventListener('resume', renew);
  target.addEventListener?.('pageshow', renew);
  renew();
  return Object.freeze({ renew, dispose() {
    disposed = true; clear();
    document?.removeEventListener('visibilitychange', renew);
    document?.removeEventListener('resume', renew);
    target.removeEventListener?.('pageshow', renew);
  } });
}

// Browser module imports and engine factories are not fetchWithRetry calls.
// Give each mandatory startup phase its own foreground-only deadline and
// retire the consumer on cancellation. An unresponsive dependency cannot
// keep the initial spinner alive or publish its late result.
export async function waitForStartupPhase(operation, {signal=null,timeoutMs=45000,
  code='PL-STARTUP-TIMEOUT',message='지도 초기화 응답 시간 초과',environment=globalThis}={}) {
  const controller=new AbortController();
  const detach=forwardAbort(signal,controller);
  const deadline=createForegroundDeadline(()=>controller.abort(
    Object.assign(new Error(message),{code,name:'TimeoutError'})),timeoutMs,environment);
  try {
    return await waitForConsumer(Promise.resolve().then(()=>{
      controller.signal.throwIfAborted();
      return operation(controller.signal);
    }),controller.signal);
  }finally{deadline.dispose();detach();}
}

export async function fetchWithRetry(input, init = {}, {
  maxAttempts = 3,
  baseDelay = 400,
  maxDelay = 4000,
  jitter = 0.18,
  timeoutMs = 15000,
  signal = init.signal || null,
  retryStatuses = isRetryableHttpStatus,
  onRetry = () => {},
  fetchFn = globalThis.fetch,
  consume = null,
  environment = globalThis,
} = {}) {
  return withRetry(async ({ signal: retrySignal }) => {
    await waitForRequestAvailability(retrySignal, environment);
    const controller = new AbortController();
    let timedOut = false;
    const detach = forwardAbort(retrySignal, controller);
    const deadline = createForegroundDeadline(() => {
      timedOut = true;
      controller.abort(new DOMException('Request timed out', 'TimeoutError'));
    }, Math.max(1000, Number(timeoutMs || 15000)), environment);
    try {
      return await waitForConsumer((async () => {
        controller.signal.throwIfAborted();
        const response = await fetchFn(input, { ...init, signal: controller.signal });
        if (!response.ok && retryStatuses(response.status)) {
          throw Object.assign(createOperationalError({ code: 'PL-NETWORK-HTTP',
            category: RELIABILITY_ERROR_CATEGORIES.NETWORK, retryable: true,
            technicalMessage: `HTTP ${response.status}` }), { httpStatus: response.status });
        }
        // Callers opting into consumption keep cancellation and the deadline
        // alive through the last body byte, not merely until headers arrive.
        const value = consume ? await consume(response, { touch: deadline.renew, signal: controller.signal }) : response;
        controller.signal.throwIfAborted();
        return value;
      })(), controller.signal);
    } catch (error) {
      controller.abort(error);
      if (retrySignal?.aborted) throw retrySignal.reason || new DOMException('Aborted', 'AbortError');
      if (timedOut) {
        throw Object.assign(createOperationalError({ code: 'PL-NETWORK-TIMEOUT',
          category: RELIABILITY_ERROR_CATEGORIES.NETWORK, retryable: true,
          technicalMessage: 'Request timed out', cause: error }), { name: 'TimeoutError' });
      }
      if (error instanceof TypeError) throw createOperationalError({ code: 'PL-NETWORK-001',
        category: RELIABILITY_ERROR_CATEGORIES.NETWORK, retryable: true,
        technicalMessage: error.message, cause: error });
      throw error;
    } finally {
      deadline.dispose();
      detach();
    }
  }, {
    maxAttempts, baseDelay, maxDelay, jitter, signal, onRetry,
    shouldRetry: error => isRecoverableLoadError(error),
  });
}

export function createDiagnosticLog({ limit = 200, now = () => typeof performance !== 'undefined' ? performance.now() : Date.now() } = {}) {
  const events = [];
  function push(event = {}) {
    events.push(Object.freeze({
      timestamp: now(),
      category: String(event.category || 'internal'),
      operation: String(event.operation || ''),
      revision: Number(event.revision || 0),
      objectIds: [...new Set((event.objectIds || []).map(String).filter(Boolean))],
      duration: Number(event.duration || 0),
      result: String(event.result || ''),
      errorCode: String(event.errorCode || ''),
      technicalMessage: String(event.technicalMessage || ''),
      stack: String(event.stack || ''),
      rollback: String(event.rollback || ''),
    }));
    while (events.length > Math.max(1, Number(limit || 200))) events.shift();
    return events[events.length - 1];
  }
  return Object.freeze({
    push,
    snapshot: () => events.slice(),
    clear: () => { events.length = 0; },
  });
}
