// Service worker: precaches the app shell, serves it offline.
// The version and file list below are filled in at build time by vite.config.mjs.
const VERSION = '__VERSION__';
const CACHE = 'byok-studio-' + VERSION;
const PRECACHE = __PRECACHE__;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('byok-studio-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Never touch cross-origin traffic (LLM APIs, model lists) or non-GET requests: API keys and streams pass straight through.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(async () =>
      await caches.match(req, { cacheName: CACHE, ignoreSearch: true })
      ?? await caches.match('./agent-workspace.html', { cacheName: CACHE })));
    return;
  }
  e.respondWith(caches.match(req).then(async (hit) => {
    if (hit) return hit;
    const response = await fetch(req);
    // The project compiler wasm is not precached; cache it on first use so later previews work offline.
    if (response.ok && url.pathname.endsWith('.wasm')) {
      try {
        const cache = await caches.open(CACHE);
        await cache.put(req, response.clone());
      } catch {}
    }
    return response;
  }));
});
