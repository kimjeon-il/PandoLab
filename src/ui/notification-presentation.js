import { compactNotificationMessage } from './notification-copy.js';

const presentations = new WeakMap();
const tones = ['working', 'success', 'error', 'info', 'warning'];
const defaultKey = 'operation';

// Readable on mobile without developer tools, bookmarklets or external logging.
export function formatNotificationErrorDetails(error) {
  const rows=[],seen=new Set();
  function append(value,label='',depth=0) {
    if(value==null||depth>3||seen.has(value))return;
    seen.add(value);
    const name=String(value?.name||'Error'),message=String(value?.message??value);
    rows.push(label+name+(value?.code?' ['+value.code+']':'')+': '+message);
    if(typeof value?.stack==='string')rows.push(...value.stack.split('\n').filter(line=>line.trim().startsWith('at ')).slice(0,6));
    for(const key of ['cause','restoreError','cleanupError'])append(value?.[key],key+': ',depth+1);
  }
  append(error);
  return rows.join('\n').slice(0,4000);
}

/** A single document-owned notification surface, including preflight and recovery. */
export function getViewerNotifications(document) {
  let presentation = presentations.get(document);
  if (!presentation) {
    presentation = createNotificationPresentation({
      document,
      getElement: id => document.getElementById(id),
      isMobile: () => /^(mobile|phone)/.test(document.getElementById('viewer')?.dataset.layout || '')
        || document.defaultView?.matchMedia('(max-width: 799px)').matches,
      protectErrorNotices: true,
    });
    presentations.set(document, presentation);
  }
  return presentation;
}

export function createNotificationPresentation(ports) {
  const notice = ports.getElement('actionStatus');
  const actionButton = ports.getElement('notificationActionBtn');
  const closeButton = ports.getElement('notificationCloseBtn');
  const details = ports.getElement('notificationDebugDetails');
  const debugEnabled = new URLSearchParams(ports.document.defaultView?.location?.search||'').get('debug')==='1';
  const pending = new Map(), dismissed = new Map();
  let current = null, revision = 0, disposed = false;

  function remove(key) {
    const item = pending.get(key);
    if (item) clearTimeout(item.timer);
    pending.delete(key);
  }

  function render() {
    if (!notice) return;
    // Recovery actions remain available even when optional background work
    // publishes a toast. Keep only one visible notification at a time.
    const next = [...pending.values()].sort((a, b) =>
      Number(!!b.action) - Number(!!a.action)
      || Number(b.tone === 'error') - Number(a.tone === 'error')
      || Number(b.key === 'viewer-load') - Number(a.key === 'viewer-load')
      || b.revision - a.revision)[0] || null;
    if (next === current) return;
    current = next;
    // Ordinary toasts are text-only; only actionable/debug notices need a close control.
    if(closeButton)closeButton.hidden=!(next?.action||next?.debugDetails);
    if(details) {
      details.textContent=next?.debugDetails||'';
      details.hidden=!next?.debugDetails;
    }
    notice.classList.remove('ready', ...tones, 'ui-toast', 'ui-snackbar');
    if (!next) {
      notice.classList.add('hidden', 'ready', 'ui-toast');
      notice.removeAttribute('aria-label');
      delete notice.dataset.tooltip;
      if (actionButton) { actionButton.hidden = true; actionButton.textContent = ''; }
      ports.document.body.classList.remove('notification-visible');
      return;
    }
    notice.classList.remove('hidden');
    notice.classList.add(next.tone, next.action ? 'ui-snackbar' : 'ui-toast');
    notice.setAttribute('role', next.tone === 'error' ? 'alert' : 'status');
    notice.setAttribute('aria-label', next.message);
    if (next.visible !== next.message) notice.dataset.tooltip = next.message;
    else delete notice.dataset.tooltip;
    const strong = notice.querySelector('strong');
    if (strong) strong.textContent = next.visible;
    if (actionButton) {
      actionButton.hidden = !next.action;
      actionButton.textContent = next.action?.label || '';
    }
    ports.document.body.classList.add('notification-visible');
  }

  function clearNotification(key = current?.key) {
    if (typeof key !== 'string') return;
    dismissed.delete(key);
    remove(key);
    render();
  }

  function dismiss() {
    if (!current) return;
    const {key, signature, action} = current;
    if (action) dismissed.set(key, signature);
    remove(key);
    render();
  }

  function clearErrorNotification() {
    if (current?.tone === 'error' && !current.action) clearNotification(current.key);
  }

  function setActionStatus(message, tone = 'success', timeout = 3500,
    { forceVisible = false, action = null, key = defaultKey, cause = null } = {}) {
    if (disposed || !notice) return;
    const full = String(message ?? '').replace(/\s+/g, ' ').trim();
    if (!full || !tones.includes(tone)) { clearNotification(key); return; }
    if (key === 'map-preparation' && pending.get('viewer-load')?.action) return;
    if (!action?.label || typeof action.run !== 'function') action = null;
    const debugDetails=debugEnabled&&tone==='error'&&cause!=null?formatNotificationErrorDetails(cause):'';
    const signature = JSON.stringify([full, tone, action?.label || '',debugDetails]);
    if (dismissed.get(key) === signature) return;
    dismissed.delete(key);
    const previous = pending.get(key);
    if (previous?.signature === signature) {
      // A repeated renderer status must not restart a timer or announce again.
      previous.action = action;
      return;
    }
    if (ports.protectErrorNotices && previous?.tone === 'error'
      && tone !== 'error' && !forceVisible && !previous.action) return;
    remove(key);
    const visible = compactNotificationMessage(full, {
      tone, maxLength: ports.isMobile() ? 36 : 64,
    });
    const item = {key, signature, message:full, visible, tone, action, debugDetails, revision:++revision, timer:null};
    pending.set(key, item);
    if (!action) {
      // Toasts always expire; snackbars retain their action until dismissed
      // or the operation owner reports completion.
      const duration = Number.isFinite(timeout) && timeout > 0
        ? Math.max(3000, Math.min(5000, timeout)) : 3500;
      item.timer = setTimeout(() => {
        if (pending.get(key) !== item) return;
        remove(key);
        render();
      }, duration);
    }
    render();
  }

  function isSafeKoreanErrorMessage(error) {
    const message = String(error?.message || '');
    if (!/[가-힣]/.test(message)) return false;
    return !/(Cannot read|undefined|null is not|is not a function|TypeError|ReferenceError|SyntaxError|RangeError|failed\b|\bat\s+\S+\s*\()/i.test(message);
  }

  function reportOperationError(error, fallbackMessage, code, timeout = 4400) {
    console.error(`[${code}]`, error);
    const detail = isSafeKoreanErrorMessage(error) ? String(error.message).trim() : '';
    const fallbackSummary = String(fallbackMessage || '').split(/(?<=[.!?])\s+/u)[0];
    const message = detail ? `${detail} · ${code}` : `${fallbackSummary} · ${code}`;
    setActionStatus(message, 'error', timeout,{cause:error});
    return message;
  }

  function runAction() {
    const item = current;
    if (!item?.action) return;
    clearNotification(item.key);
    Promise.resolve().then(() => item.action.run()).catch(error =>
      reportOperationError(error, '다시 시도하지 못했습니다.', 'PL-NOTIFICATION-ACTION'));
  }

  closeButton?.addEventListener('click', dismiss);
  actionButton?.addEventListener('click', runAction);
  return Object.freeze({clearNotification, clearErrorNotification, setActionStatus, isSafeKoreanErrorMessage, reportOperationError,
    dispose() {
      if (disposed) return;
      disposed = true;
      closeButton?.removeEventListener('click', dismiss);
      actionButton?.removeEventListener('click', runAction);
      for (const key of pending.keys()) remove(key);
      dismissed.clear();
      render();
    },
  });
}
