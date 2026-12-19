import { parseTemporal } from './temporal.js';
import { deviceCurrentMonth } from './calendar-month.js';

// UI intent and optional default-project auto-follow. All actual date changes
// are submitted to the same C++ document cursor by applyMonth; this controller
// never resolves countries, owns a second timeline or identifies map content.
export function createProjectMonthClock({
  initialMonth,
  applyMonth, now = () => new Date(), window = null, document = null,
  canFollow = () => true, canReuseMonth = () => true, initialAutomatic = true, onFollowChange = () => {},
  onCommitted = () => {}, onError = () => {}, onPendingChange = () => {}, coalesceRequests = true,
} = {}) {
  if (typeof applyMonth!=='function')throw new TypeError('A common project timeline operation is required');
  if (typeof canFollow!=='function'||typeof canReuseMonth!=='function'||typeof onFollowChange!=='function'
    ||typeof initialAutomatic!=='boolean'||typeof coalesceRequests!=='boolean')
    throw new TypeError('Invalid project timeline follow policy');
  let automatic = initialAutomatic, committed = null, pendingMonth = null, pendingResult = null;
  let request = 0, disposed = false, timer;
  const setPendingMonth = month => {
    const changed = (pendingMonth===null)!==(month===null);
    pendingMonth = month;
    if (changed)onPendingChange(month!==null);
  };
  const clearPending = () => {request++; pendingResult = null; setPendingMonth(null);};
  const isMonth = value => parseTemporal(value, {nullable:false}).precision==='month';
  const reusable = (month, mode) => month===committed&&canReuseMonth(month, mode);
  async function change(month, mode) {
    if (!isMonth(month))throw new TypeError('A query month is required');
    if (disposed)return false;
    if (mode!=='startup'&&pendingMonth===null&&reusable(month, mode)) {
      if (mode==='follow')setFollow(true, mode);
      return true;
    }
    const ticket = ++request, isCurrent = () => !disposed&&ticket===request;
    setPendingMonth(month);
    let presented = false;
    const commit = () => {
      if (!isCurrent()||presented)return false;
      presented = true;
      const changed = month!==committed;
      committed = month;
      if (mode==='follow'||mode==='manual'&&changed)setFollow(mode==='follow', mode);
      onCommitted(month, {mode});
      return true;
    };
    let applied;
    try {
      applied = coalesceRequests
        ?Promise.resolve().then(() => isCurrent()?applyMonth(month, {isCurrent, commit, mode}):false)
        :applyMonth(month, {isCurrent, commit, mode});
    }catch (error) {applied = Promise.reject(error);}
    const result = Promise.resolve(applied).then(accepted => {
      if (!isCurrent()||accepted===false)return false;
      if (!presented)commit();
      return true;
    }).catch (error => {
      if (!isCurrent()||error?.cancelled||error?.name==='AbortError')return false;
      throw error;
    }).finally(() => {if (isCurrent()) {pendingResult = null; setPendingMonth(null);}});
    if (isCurrent())pendingResult = result;
    return result;
  }
  const setFollow = (value, mode) => {
    if (automatic===value)return;
    automatic = value;
    onFollowChange(value, {mode});
  };
  function refresh() {
    if (!automatic||disposed||!canFollow())return Promise.resolve(false);
    const month = deviceCurrentMonth(now());
    return month===pendingMonth?pendingResult||Promise.resolve(false)
      :pendingMonth!==null||reusable(month,'follow')?Promise.resolve(false):change(month,'follow');
  }
  function schedule() {
    if (!window||disposed)return;
    window.clearTimeout(timer);
    const date = now(), next = new Date(date.getFullYear(), date.getMonth(), date.getDate()+1);
    timer = window.setTimeout(() => {
      refresh().catch (onError); schedule();
    }, Math.max(1, Math.min(next-date, 24*60*60*1000)));
  }
  const wake = () => {if (!document||document.visibilityState!=='hidden')refresh().catch (onError); schedule();};
  window?.addEventListener('focus', wake);
  document?.addEventListener('visibilitychange', wake);
  schedule();
  return Object.freeze({
    month:() => committed,
    isAutomatic:() => automatic, isPending:() => pendingMonth!==null,
    initialize:() => change(initialMonth??deviceCurrentMonth(now()),'startup'),
    followNow:() => change(deviceCurrentMonth(now()),'follow'),
    selectMonth:month => change(month,'manual'),
    refresh,
    cancelPending:clearPending,
    dispose:() => {
      disposed = true; clearPending();
      window?.clearTimeout(timer);
      window?.removeEventListener('focus', wake);
      document?.removeEventListener('visibilitychange', wake);
    },
  });
}
