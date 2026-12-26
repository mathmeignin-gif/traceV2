// Appli disponible sans réseau. VERSION est mise à jour par « npm run stamp ».
const VERSION = '3e49c9c6a2';
const SHELL = `trace-${VERSION}`;
const TILES = 'trace-carte';
const MAX_TILES = 1500;
const FILES = [
  './', 'manifest.webmanifest', 'css/app.css', 'vendor/leaflet/leaflet.css', 'vendor/leaflet/leaflet.js',
  'js/app.js', 'js/engine.js', 'js/geo.js', 'js/gpx.js', 'js/live.js', 'js/loops.js', 'js/map.js', 'js/ors.js', 'js/store.js', 'js/theme.js',
  'icons/sprite.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'fonts/anton-latin-400-normal.woff2', 'fonts/anton-latin-ext-400-normal.woff2',
  'fonts/montserrat-latin-500-normal.woff2', 'fonts/montserrat-latin-700-normal.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== TILES) await caches.delete(k);
    await self.clients.claim();
  })());
});

let writes = 0;
async function tile(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  const age = hit ? Date.now() - Date.parse(hit.headers.get('date') ?? 0) : Infinity;
  if (hit && age < 7 * 86400_000) return hit;
  try {
    const res = await fetch(req);
    if (res.ok) {
      await cache.put(req, res.clone());
      if (++writes % 100 === 0) {
        const keys = await cache.keys();
        for (const k of keys.slice(0, Math.max(0, keys.length - MAX_TILES))) await cache.delete(k);
      }
    }
    return res;
  } catch (err) {
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.hostname === 'tile.openstreetmap.org') return e.respondWith(tile(e.request));
  if (url.origin !== location.origin) return;
  e.respondWith(caches.open(SHELL).then(async (c) =>
    (await c.match(e.request.mode === 'navigate' ? './' : e.request, { ignoreSearch: true })) ?? fetch(e.request)));
});
