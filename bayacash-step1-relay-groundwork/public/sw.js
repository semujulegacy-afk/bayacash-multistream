// public/sw.js
//
// Minimal service worker for Web Push. Registered from dashboard.html when
// a creator enables push notifications (routes/push.js on the backend).
// Payload shape sent by services/pushNotifications.js is a plain object:
// { title, body, url }.

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = { title: 'Bayacash', body: 'You have a new notification.' };
  try {
    if (event.data) payload = event.data.json();
  } catch (err) {
    // Non-JSON payload — fall back to default text above.
  }

  const title = payload.title || 'Bayacash';
  const options = {
    body: payload.body || '',
    icon: '/gifts/gift-1.png',
    badge: '/gifts/gift-1.png',
    data: { url: payload.url || '/dashboard.html' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/dashboard.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes(url) && 'focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
