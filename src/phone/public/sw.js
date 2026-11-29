// KoZo on your phone: keeps the app and covers on the phone so it opens offline.
// Never caches the API or sign-in (they change, and carry the account).
const APP = 'kozo-app-v1'
const IMG = 'kozo-img-v1'

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then(c => c.addAll(['/', '/manifest.webmanifest', '/icon-192.png'])).then(() => self.skipWaiting()))
})
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== APP && k !== IMG).map(k => caches.delete(k)))).then(() => self.clients.claim()))
})
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/auth/')) return
  // Covers never change (named by their hash): from the cache once seen.
  if (url.pathname.startsWith('/v1/img/')) {
    e.respondWith(caches.open(IMG).then(async c => (await c.match(e.request)) || fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r })))
    return
  }
  if (url.pathname.startsWith('/v1/')) return
  // The page: the network first (a new version shows at once), the cache when offline.
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); if (r.ok) caches.open(APP).then(c => c.put('/', copy)); return r }).catch(() => caches.match('/')))
    return
  }
  // Built files carry a hash in their name: the cache first.
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => {
    if (r.ok && url.pathname.startsWith('/assets/')) { const copy = r.clone(); caches.open(APP).then(c => c.put(e.request, copy)) }
    return r
  })))
})
