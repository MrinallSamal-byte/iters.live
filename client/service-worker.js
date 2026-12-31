// ITERasn hub service worker — offline-first caching strategies
const CACHE_VERSION = 'v18-maintenance';
const CACHE_NAME = `iter-core-${CACHE_VERSION}`;
const RUNTIME_CACHE = `iter-runtime-${CACHE_VERSION}`;
const STATIC_CACHE = `iter-static-${CACHE_VERSION}`;
const RUNTIME_MAX_ENTRIES = 200;
const STATIC_MAX_ENTRIES = 80;

// Every path below was verified to exist under client/ and be served by Express:
// '/', '/manifest.json', '/assets/*', '/css/*', '/js/*' all map to client/ files.
const PRECACHE_URLS = [
  '/',
  '/manifest.json',
  '/assets/icon.png',
  '/assets/soa-logo.png',
  '/css/site/tokens.css',
  '/css/site/base.css',
  '/css/site/site.css',
  '/css/site/landing.css',
  '/css/site/chatbot.css',
  '/css/site/studio.css',
  '/css/site/studio-home.css',
  // Post-login CSS (app.css, notification-center.css, universal-profile.css)
  // is deliberately NOT precached: only dashboard/connect pages use it, those
  // pages' HTML is never cached (user-specific, see handleNavigation), and
  // the files runtime-cache on first use via the strategies below.
  '/js/main.js',
  '/js/landing.js',
  '/js/mobile-fixes.js',
  '/js/toast.js',
  '/js/studio.js'
];

const STATIC_ASSET_RE = /\.(css|js|mjs|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/i;

const OFFLINE_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
  '<title>ITERasn hub — Offline</title><style>' +
  'html,body{margin:0;height:100%}' +
  'body{display:flex;align-items:center;justify-content:center;background:#0e2a22;color:#eef3ea;' +
  'font-family:ui-sans-serif,system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}' +
  '.dot{width:10px;height:10px;border-radius:50%;background:#f0bb37;margin:0 auto 18px;animation:pulse 1.6s ease-in-out infinite}' +
  '@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}' +
  'p{font-size:16px;line-height:1.6;margin:0;max-width:30ch}' +
  '</style></head><body><div><div class="dot"></div>' +
  "<p>You are offline, and this page has not been saved on this device yet.</p></div></body></html>";

self.addEventListener('install', (event) => {
  console.log('[SW] Installing service worker...');
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))))
      .then((results) => {
        results.forEach((result, index) => {
          if (result.status === 'rejected') {
            console.warn('[SW] Precache failed for', PRECACHE_URLS[index], result.reason);
          }
        });
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  console.log('[SW] Activating service worker...');
  const currentCaches = [CACHE_NAME, RUNTIME_CACHE, STATIC_CACHE];
  if (self.registration && self.registration.navigationPreload) {
    try {
      const enabled = self.registration.navigationPreload.enable();
      if (enabled && typeof enabled.catch === 'function') enabled.catch(() => {});
    } catch (err) { /* preload unsupported in this engine */ }
  }
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName.startsWith('iter-') && !currentCaches.includes(cacheName)) {
            console.log('[SW] Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
          return null;
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (!event.data || event.data.type !== 'CLEAR_APP_CACHE') {
    return;
  }

  const clearPromise = caches.keys().then((cacheNames) => Promise.all(
    cacheNames
      .filter((cacheName) => cacheName.startsWith('iter-'))
      .map((cacheName) => caches.delete(cacheName))
  ));

  if (typeof event.waitUntil === 'function') {
    event.waitUntil(clearPromise);
  }
});

async function pruneCache(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= max) return;
  await Promise.all(keys.slice(0, keys.length - max).map((key) => cache.delete(key)));
}

async function handleNavigation(request, preloadResponse) {
  try {
    let response = null;
    if (preloadResponse) {
      try { response = await preloadResponse; } catch (err) { response = null; }
    }
    if (!response) response = await fetch(request);
    // Dashboard pages are user-specific; never put them in a shared cache.
    // Production serves them at /r/<encoded> (legacy at /web/<session>), not
    // only /dashboard/, so those forms must be excluded too.
    const pathname = new URL(request.url).pathname;
    const isUserPage = pathname.startsWith('/dashboard/') || pathname.startsWith('/r/') || pathname.startsWith('/web/');
    if (response && response.ok && !isUserPage) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, response.clone())
        .then(() => pruneCache(RUNTIME_CACHE, RUNTIME_MAX_ENTRIES))
        .catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response(OFFLINE_HTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }
}

async function handleApiGet(request) {
  try {
    return await fetch(request);
  } catch (err) {
    return new Response(JSON.stringify({ success: false, offline: true }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}

async function staleWhileRevalidate(request, cacheName = RUNTIME_CACHE, maxEntries = RUNTIME_MAX_ENTRIES) {
  // Match against the given cache only; caches.match() would resolve the
  // oldest matching cache first and serve frozen iter-core copies forever.
  const cached = await caches.open(cacheName).then((cache) => cache.match(request));

  const network = fetch(request).then(async (response) => {
    if (response && response.ok) {
      const cache = await caches.open(cacheName);
      await cache.put(request, response.clone());
      await pruneCache(cacheName, maxEntries);
    }
    return response;
  }).catch(() => null);

  if (cached) {
    network.catch(() => {});
    return cached;
  }

  const fresh = await network;
  if (fresh) return fresh;
  return new Response('', { status: 503, statusText: 'Offline' });
}

async function handleFont(request) {
  // Cache-first for Google Fonts files: gstatic URLs are content-hashed and
  // immutable, so no revalidation is needed. Held in the static cache so
  // image/font churn cannot evict JS/CSS/HTML from the runtime cache.
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && (response.ok || response.type === 'opaque')) {
      cache.put(request, response.clone())
        .then(() => pruneCache(STATIC_CACHE, STATIC_MAX_ENTRIES))
        .catch(() => {});
    }
    return response;
  } catch (err) {
    return new Response('', { status: 503, statusText: 'Offline' });
  }
}

async function handleNetworkFirstAsset(request) {
  // Network-first for same-origin JS/CSS: a freshly deployed file must never
  // be shadowed by yesterday's cached copy alongside new HTML. The cache is
  // only the offline fallback. Stale-while-revalidate was rejected for these:
  // JS/CSS URLs are unversioned and CACHE_VERSION bumps are manual/irregular,
  // while HTML is no-store — SWR would pair fresh HTML with stale JS for one
  // visit per deploy (e.g. re-serving a just-patched script). See perf-sw.md.
  try {
    // Express serves /js and /css with 'public, max-age=3600'; a default fetch
    // would return that HTTP-cached copy for an hour, defeating network-first.
    // 'no-cache' forces revalidation (cheap 304 when unchanged).
    const response = await fetch(request, { cache: 'no-cache' });
    if (response && response.ok) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, response.clone())
        .then(() => pruneCache(RUNTIME_CACHE, RUNTIME_MAX_ENTRIES))
        .catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = await caches.open(RUNTIME_CACHE).then((cache) => cache.match(request))
      || await caches.open(CACHE_NAME).then((cache) => cache.match(request));
    if (cached) return cached;
    return new Response('', { status: 503, statusText: 'Offline' });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept or cache non-GET traffic.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Google Fonts files (immutable hashed URLs): cache-first, static cache.
  if (url.hostname === 'fonts.gstatic.com' && /\.(woff2?|ttf|otf|eot)$/i.test(url.pathname)) {
    event.respondWith(handleFont(request));
    return;
  }

  // Skip cross-origin requests.
  if (url.origin !== location.origin) return;

  // Navigation requests: navigation-preload/network-first, cached match,
  // branded offline page.
  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request, event.preloadResponse));
    return;
  }

  // Same-origin API reads: network-first; responses are never cached.
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(handleApiGet(request));
    return;
  }

  // Same-origin scripts and styles: network-first so freshly deployed files
  // are never served stale (cache is only the offline fallback).
  if (/\.(js|mjs|css)$/i.test(url.pathname)) {
    event.respondWith(handleNetworkFirstAsset(request));
    return;
  }

  // Other static assets (img/fonts): stale-while-revalidate in the static
  // cache, capped separately so they cannot evict runtime JS/CSS/HTML.
  if (STATIC_ASSET_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, STATIC_CACHE, STATIC_MAX_ENTRIES));
  }
});

// Push notifications (only existing icon assets referenced).
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (err) {
      data = {};
    }
  }
  const title = data.title || 'ITERasn hub';
  const options = {
    body: data.body || 'You have a new notification',
    icon: '/assets/icon.png',
    badge: '/assets/icon.png',
    vibrate: [200, 100, 200],
    data: data.url || '/',
    actions: [
      { action: 'open', title: 'Open' },
      { action: 'close', title: 'Close' }
    ]
  };

  event.waitUntil(
    self.registration.showNotification(title, options)
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'close') return;

  const raw = event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data.url
    : event.notification.data;
  let target = '/';
  try {
    const url = new URL(typeof raw === 'string' && raw ? raw : '/', self.location.href);
    if (url.origin === self.location.origin) target = url.pathname + url.search + url.hash;
  } catch (err) { /* keep '/' */ }

  event.waitUntil((async () => {
    // Fall back to opening a new window when an existing window cannot be
    // navigated. `target` is already restricted to this origin above.
    // `clients.openWindow` is the standard API (WindowClient has no
    // openWindow); a client-provided one is used only if it is unavailable.
    const openWindowFallback = async (client) => {
      if (typeof clients.openWindow === 'function') {
        await clients.openWindow(target);
      } else if (client && typeof client.openWindow === 'function') {
        await client.openWindow(target);
      }
    };

    // Focus an existing window instead of spawning a new tab per click.
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (!client || !('focus' in client) || typeof client.focus !== 'function') continue;
      try {
        await client.focus();
      } catch (err) {
        continue; // window closed race — try the next window, then openWindow
      }
      if (typeof client.navigate !== 'function') {
        await openWindowFallback(client);
        return;
      }
      let navigatedClient = null;
      try {
        navigatedClient = await client.navigate(target);
      } catch (err) {
        navigatedClient = null;
      }
      if (navigatedClient) return;
      // navigate() rejected or resolved to undefined (window closed race):
      // the focused window did not move, so open the target afresh.
      await openWindowFallback(client);
      return;
    }
    await openWindowFallback();
  })());
});

console.log('[SW] Service worker loaded');
