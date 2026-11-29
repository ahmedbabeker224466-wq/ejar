// Mi3aad service worker: shows push notifications and opens their page.
// It caches nothing, so every page always comes fresh from the server.
'use strict';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

// Pages always come from the network; the handler only makes the app installable.
self.addEventListener('fetch', function () {});

self.addEventListener('push', function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  var link = typeof data.link === 'string' && /^\/(?!\/)/.test(data.link) ? data.link : '/notifications';
  event.waitUntil(self.registration.showNotification(data.title || 'ميعاد', {
    body: data.body || '',
    icon: '/img/app-192.png',
    badge: '/img/app-badge-96.png',
    dir: 'rtl',
    lang: 'ar',
    data: { link: link },
  }));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var link = (event.notification.data && event.notification.data.link) || '/notifications';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i += 1) {
      if ('focus' in list[i]) { list[i].navigate(link); return list[i].focus(); }
    }
    return self.clients.openWindow(link);
  }));
});
