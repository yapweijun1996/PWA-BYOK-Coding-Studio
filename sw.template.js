// Service worker: precaches one version of the app shell and serves it, online or offline.
// The values below are filled in at build time by vite.config.mjs.
const INFO = { version: '__APP_VERSION__', build: '__BUILD_ID__' };
const PREFIX = 'byok-studio-';
const CACHE = PREFIX + '__CACHE_HASH__';
// Remembers which cache was last activated. Its name has no PREFIX, so the cleanup never deletes it.
const META = 'byok-meta';
const ACTIVATED = './activated-cache';
const PRECACHE = __PRECACHE__;

const OFFLINE_PAGE = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<title>Offline · Coding Studio</title><body style="font:1rem/1.5 system-ui,sans-serif;padding:2rem;color-scheme:light dark">'
  + '<h1>You are offline</h1><p>This page is not saved on this device. Reconnect and try again.</p>'
  + '<p lang="zh-CN">当前离线，此页面未保存在本设备上。请联网后重试。</p>';

// No skipWaiting here: a new version waits until the page says every tab is idle or the user chooses Update (or every tab has closed).
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const existed = await caches.has(CACHE);
    const cache = await caches.open(CACHE);
    try {
      // Bypass the HTTP cache; one failed file fails the whole install.
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
    } catch (error) {
      if (!existed) await caches.delete(CACHE);
      throw error;
    }
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const meta = await caches.open(META);
    const last = await (await meta.match(ACTIVATED))?.text();
    const others = (await caches.keys()).filter((k) => k.startsWith(PREFIX) && k !== CACHE);
    // Open tabs may still lazy-load files of the version they run, so keep the last activated cache.
    // Without a marker (upgrade from the first worker) that is the oldest one.
    const previous = last && last !== CACHE ? last : others[0];
    await Promise.all(others.filter((k) => k !== previous).map((k) => caches.delete(k)));
    await meta.put(ACTIVATED, new Response(CACHE));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => {
  if (e.data?.type === 'info') e.ports[0]?.postMessage(INFO);
  if (e.data?.type === 'activate') void self.skipWaiting();
});

async function navigation(request) {
  const url = new URL(request.url);
  // Only pages of this build come from the cache, so HTML and assets always belong to the same version.
  const cached = await caches.match(url.origin + url.pathname, { cacheName: CACHE, ignoreSearch: true });
  if (cached) return cached;
  try {
    return await fetch(request);
  } catch {
    return new Response(OFFLINE_PAGE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

async function subresource(request) {
  const url = new URL(request.url);
  const own = await caches.match(request, { cacheName: CACHE });
  if (own) return own;
  // Hashed assets never change, so a copy kept from the previous version is safe to use.
  let response = url.pathname.includes('/assets/') ? await caches.match(request) : undefined;
  response ??= await fetch(request);
  // The project compiler wasm is not precached; keep it on first use so later previews work offline.
  if (response.ok && url.pathname.endsWith('.wasm')) {
    try {
      const cache = await caches.open(CACHE);
      await cache.put(request, response.clone());
    } catch {}
  }
  return response;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Never touch cross-origin traffic (LLM APIs, model lists) or non-GET requests: API keys and streams pass straight through.
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(req.mode === 'navigate' ? navigation(req) : subresource(req));
});
