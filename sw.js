/* Offline cache for PayTrack. Bump CACHE when you replace index.html so phones refresh. */
const CACHE = 'paytrack-v15';
const CORE = ['./', './index.html', './manifest.webmanifest', './paytrack-icon.png', './icon-192.png', './icon-512.png',
  './apple-touch-icon.png', './ai-scanner.js', './vendor/fonts.css', './vendor/tailwindcss.js', './vendor/icons.js'];
// PDF libraries used by the Share buttons: saved at install time so sharing a PDF also works offline later (skipped quietly if offline now).
const EXTRA = ['https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE).then(() =>
    Promise.all(EXTRA.map(u => fetch(new Request(u, { mode: 'no-cors' })).then(r => c.put(u, r)).catch(() => {}))))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const same = url.origin === self.location.origin;
  if (req.mode === 'navigate' || (same && url.pathname.endsWith('/index.html'))) {   // pages: newest when online, cached when offline
    e.respondWith(fetch(req).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put('./index.html', c)); return r; })
      .catch(() => caches.match('./index.html').then(r => r || caches.match('./'))));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {            // everything else: cache first (also the PDF libraries once loaded)
    if (r && (r.ok || r.type === 'opaque')) { const c = r.clone(); caches.open(CACHE).then(x => x.put(req, c)); }
    return r;
  })));
});
