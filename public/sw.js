// Makes the site installable and opens fast. Pages always come from the
// network when online (so updates show right away); built files, which have
// unique names, are cached. Firebase and ESPN requests are never touched.
const CACHE = 'playoffs-v6';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put('./', copy)); } // never keep an error page
      return res;
    }).catch(() => caches.match('./')));
    return;
  }
  // Only built files (unique names) are kept; icons, manifest etc. always come fresh.
  if (!url.pathname.includes('/assets/')) return;
  e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  })));
});
