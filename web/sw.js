// Offline cache: the whole app is a handful of static files, so cache them all and serve
// cache-first. Bump VERSION when files change; a new version installs in the background.
const VERSION = 'studio-lights-v41';
const FILES = ['./', './index.html', './app.js', './ui.js', './fx.js', './studio-lights.css', './protocols.js', './smallrig.js', './site.webmanifest', './favicon.svg', './favicon-32.png', './favicon-16.png', './apple-touch-icon.png', './icon-192.png', './logo-on-dark.svg', './logo-on-light.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION && k !== 'studio-lights-fonts').map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Fonts: keep a copy so the app looks the same with no signal.
  if (e.request.method === 'GET' && /^fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.open('studio-lights-fonts').then((c) => c.match(e.request).then((hit) => hit || fetch(e.request).then((r) => { if (r.ok || r.type === 'opaque') c.put(e.request, r.clone()); return r; }))));
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Network first when online (so updates show up), cache when offline.
  e.respondWith(
    // no-cache: always check with the server, so GitHub's 10-minute browser cache can't serve an old build.
    fetch(e.request, { cache: 'no-cache' }).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
  );
});
