// Isolated service worker: no fetch handler and no control of the main SillyTavern page.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('push', event => {
  let msg;
  try { msg = event.data?.json(); } catch { return; }
  if (!msg || typeof msg.title !== 'string' || typeof msg.body !== 'string') return;
  event.waitUntil(self.registration.showNotification(msg.title, {
    body: msg.body,
    tag: msg.tag || 'imessage',
    data: { route: msg.route || null },
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const route = event.notification.data?.route || null;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = all.find(c => new URL(c.url).origin === self.location.origin && new URL(c.url).pathname === '/');
    if (existing) {
      try {
        await existing.focus();
        existing.postMessage({ type: 'ISM_PUSH_OPEN', route });
        return;
      } catch { /* fall back to opening the installed web app */ }
    }
    const url = new URL('/', self.location.origin);
    url.hash = 'ism-push=' + encodeURIComponent(JSON.stringify(route));
    await self.clients.openWindow(url.href);
  })());
});
