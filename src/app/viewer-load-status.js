import { getViewerNotifications } from '../ui/notification-presentation.js';

/** Keep the first-map status visible while startup owns the pending load. */
export function presentViewerLoadStatus(element, message, {error = false, retry = null, loading = false, cause = null} = {}) {
  element.textContent = message;
  element.hidden = error || !loading;
  const notifications = getViewerNotifications(element.ownerDocument);
  const key = 'viewer-load';
  if (error) {
    // Startup recovery owns retry for this failure, not the renderer detail notice.
    notifications.clearNotification('map-preparation');
    const action = retry ? {label:'다시 시도', run:retry}
      : {label:'새로고침', run:() => element.ownerDocument.defaultView.location.reload()};
    notifications.setActionStatus(message, 'error', 0, {key, action, cause, forceVisible:true});
  } else {
    notifications.clearNotification(key);
  }
}
