// PingStack Web Push & Immutable Static Asset Service Worker v2.4
const STATIC_CACHE_PREFIX = 'pingstack-static-';
const STATIC_CACHE_NAME = 'pingstack-static-v1';

/**
 * Strictly allowlist ONLY immutable, content-hashed Next.js static assets under /_next/static/.
 * NEVER cache API responses, authenticated HTML, RSC payloads, Supabase requests, or private pages.
 */
function isCacheableStaticAsset(request) {
  if (!request || request.method !== 'GET') return false;
  if (request.mode === 'navigate') return false;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.startsWith('/_next/static/')) return false;
  if (url.pathname.startsWith('/api/')) return false;
  return true;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cacheNames = await caches.keys();
        await Promise.all(
          cacheNames
            .filter((name) => name.startsWith(STATIC_CACHE_PREFIX) && name !== STATIC_CACHE_NAME)
            .map((name) => caches.delete(name))
        );
      } catch (err) {
        console.warn('[SW] Cache cleanup warning:', err);
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  if (!isCacheableStaticAsset(event.request)) {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const cache = await caches.open(STATIC_CACHE_NAME);
        const cached = await cache.match(event.request);
        if (cached) {
          return cached;
        }

        const networkResponse = await fetch(event.request);
        if (networkResponse && networkResponse.ok && networkResponse.type === 'basic' && networkResponse.status === 200) {
          cache.put(event.request, networkResponse.clone()).catch(() => null);
        }
        return networkResponse;
      } catch {
        return fetch(event.request);
      }
    })()
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) return;

  const handlePush = async () => {
    try {
      let payload = {};
      try {
        payload = event.data.json();
      } catch {
        payload = { title: 'PingStack', body: event.data.text() };
      }

      const title = payload.title || 'PingStack';
      const notifTag = payload.tag || ('whatsapp-inbound-' + (payload.messageId || Date.now()));
      const options = {
        body: payload.body || 'You received a new message.',
        icon: payload.icon || '/icons/icon-192x192.png',
        badge: '/icons/icon-192x192.png',
        tag: notifTag,
        renotify: true,
        data: {
          url: payload.url || '/inbox',
          contactId: payload.contactId,
          tenantId: payload.tenantId,
          timestamp: payload.timestamp || Date.now(),
        },
      };

      const tasks = [];

      // 1. Always display the OS notification banner
      tasks.push(
        self.registration.showNotification(title, options).catch(async (err) => {
          console.error('[SW] showNotification error with full options, retrying fallback:', err);
          return self.registration.showNotification(title, {
            body: payload.body || 'You received a new message.',
            icon: '/icons/icon-192x192.png',
          });
        })
      );

      // 2. Update app icon badge if Badging API is supported
      if (typeof payload.unreadConversationCount === 'number') {
        try {
          if ('setAppBadge' in self.navigator && typeof self.navigator.setAppBadge === 'function') {
            if (payload.unreadConversationCount > 0) {
              tasks.push(self.navigator.setAppBadge(payload.unreadConversationCount).catch(() => null));
            } else {
              tasks.push(self.navigator.clearAppBadge().catch(() => null));
            }
          }
        } catch {
          // Badging API unsupported - safely ignore
        }
      }

      await Promise.all(tasks);
    } catch (err) {
      console.error('[Service Worker] Push event handler error:', err);
    }
  };

  event.waitUntil(handlePush());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = event.notification.data?.url || '/inbox';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // If a PingStack tab is already open, focus and navigate it
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if ('navigate' in client && targetUrl) {
            return client.navigate(targetUrl);
          }
          return;
        }
      }
      // Otherwise open a new window
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
