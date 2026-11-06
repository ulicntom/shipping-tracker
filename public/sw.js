// Service worker for the installed app.
//
// The dashboard is server-rendered, so "offline" means: keep the last good copy of `/` and show it
// when the network fails or is slow (a Render free-tier cold start takes far longer than anyone
// waits). The page notices it is old (data-rendered-at) and reloads itself once the server answers.
// API calls are never cached: every action needs the live server.
'use strict';

const VERSION = 'v4';
const STATIC_CACHE = `static-${VERSION}`;
const PAGE_CACHE = 'pages'; // not versioned, so an app update keeps the offline copy
const DASHBOARD_TIMEOUT_MS = 4000;
const STATIC_PATHS = ['/app.js', '/style.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png', '/icons/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      // One by one: a failed file (e.g. /app.js before sign-in) must not abort the install
      await Promise.all(STATIC_PATHS.map((path) => cache.add(path).catch(() => {})));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([STATIC_CACHE, PAGE_CACHE]);
      for (const key of await caches.keys()) {
        if (!keep.has(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(dashboard(event));
  } else if (STATIC_PATHS.includes(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event, url.pathname));
  }
});

/** Network first; the cached copy when the network fails, errors, or is slower than the timeout. */
async function dashboard(event) {
  const cache = await caches.open(PAGE_CACHE);
  const network = fetch(event.request).then(async (res) => {
    // Only a real dashboard: never the login redirect (opaqueredirect), a 401 or an error page
    const isPage = res.ok && res.type === 'basic' && (res.headers.get('content-type') || '').startsWith('text/html');
    if (isPage) await cache.put('/', res.clone());
    return res;
  });

  const cached = await cache.match('/');
  if (!cached) return network;

  // The network keeps going after a timeout, so the cache is fresh for the page's own reload
  event.waitUntil(network.catch(() => {}));
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), DASHBOARD_TIMEOUT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    return res && res.status < 500 ? res : cached;
  } catch {
    return cached;
  }
}

async function staleWhileRevalidate(event, path) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(path);
  const network = fetch(event.request).then((res) => {
    if (res.ok) cache.put(path, res.clone());
    return res;
  });
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}
