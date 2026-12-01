// Service worker: shows push notifications from the house server and opens the app when one is tapped.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let msg = { title: 'ApartmentOS', body: 'Something changed in the flat.' };
  try { if (event.data) msg = { ...msg, ...event.data.json() }; } catch {}
  event.waitUntil(self.registration.showNotification(msg.title, {
    body: msg.body,
    tag: msg.tag,            // same tag replaces the older notification instead of stacking
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: msg.url || '/' },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find(w => new URL(w.url).origin === self.location.origin);
    if (open) { await open.focus(); return; }
    await self.clients.openWindow(url);
  })());
});
