// Vibra service worker: app works fully offline after the first visit.
const VERSION = 'vibra-v1.7.2';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/util.js', 'js/db.js', 'js/i18n.js', 'js/player.js', 'js/haptics.js',
  'js/meta.js', 'js/importers.js', 'js/lyrics.js', 'js/transfer.js', 'js/recognize.js',
  'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
const CDN = 'vibra-cdn';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== CDN).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (url.pathname.endsWith('/servers.json')) return; // always fresh from the network
    // network-first for the page itself so updates arrive; cache-first for assets
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then(r => { const c = r.clone(); caches.open(VERSION).then(x => x.put('index.html', c)); return r; })
        .catch(() => caches.match('index.html', { ignoreSearch: true })));
      return;
    }
    // network-first (so a new version is used right away), cache when offline or the network is slow
    e.respondWith(caches.open(VERSION).then(cache => {
      const net = fetch(req, { cache: 'no-cache' }).then(r => { if (r.ok) cache.put(req, r.clone()); return r; });
      const slow = new Promise(res => setTimeout(res, 4000)).then(() => cache.match(req, { ignoreSearch: true }));
      return Promise.race([net.catch(() => cache.match(req, { ignoreSearch: true })), slow.then(h => h || net)])
        .then(r => r || net);
    }));
    return;
  }
  // libraries from CDN (AI model runtime, P2P transfer) — cache so they work offline later
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(caches.open(CDN).then(c => c.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }))));
  }
});
