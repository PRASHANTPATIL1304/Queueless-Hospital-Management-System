/* Firebase Cloud Messaging Service Worker for QueueLess HMS */
self.addEventListener('push', function (event) {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    payload = { notification: { title: 'QueueLess HMS Alert', body: event.data ? event.data.text() : '' } };
  }

  const title = (payload.notification && payload.notification.title) || 'QueueLess HMS';
  const options = {
    body: (payload.notification && payload.notification.body) || 'You have a new queue notification.',
    icon: '/favicon.ico',
    data: payload.data || {}
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});
