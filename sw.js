// Service worker: makes the game installable and keeps single-player working
// with no connection. Strategy: try the network first (so a new version shows
// up at once), fall back to the saved copy when offline.
// Bump CACHE whenever the file list below changes.
const CACHE = 'sweep-v2-1';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/sweep.css',
  'js/main.js', 'js/app.js', 'js/ui.js', 'js/engine.js', 'js/bots.js', 'js/table.js', 'js/storage.js', 'js/online.js',
  'js/net/transport.js', 'js/net/peer.js', 'js/net/host.js', 'js/net/guest.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png',
];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (FONT_HOSTS.includes(url.hostname)) { // fonts never change: saved copy first
    event.respondWith(caches.open(CACHE).then(async c => (await c.match(req)) || fetch(req).then(res => { c.put(req, res.clone()); return res; })));
    return;
  }
  if (url.origin !== self.location.origin) return; // e.g. the PeerJS library: online play needs the network anyway
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    } catch (e) {
      // offline: the saved file; a link like ?room=ABCD still gets the page itself
      const hit = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) || (req.mode === 'navigate' ? await cache.match('index.html') : null);
      if (hit) return hit;
      throw e;
    }
  })());
});
