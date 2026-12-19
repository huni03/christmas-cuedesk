const CACHE_NAME = 'cuedesk-v8';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './demo-audio.js',
  './script-preset.js',
  './storage.js',
  './audio-engine.js',
  './app.js',
  './manifest.webmanifest',
  './audio/sfx_ddiyong.mp3',
  './audio/sfx_wind.mp3',
  './audio/sfx_ttadan.mp3',
  './audio/error_act1_xmas.mp3',
  './audio/error_act2_xmas.mp3',
  './audio/error_act4_short.mp3',
  './audio/clue_1_open.mp3',
  './audio/clue_next_open.mp3',
  './audio/page_move.mp3',
  './audio/error_analysis_done.mp3',
  './audio/found_jesus.mp3'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // local downloader API: never cache

  // Audio range requests (seeking / start-time): network first, cached slice when offline
  const rangeHeader = req.headers.get('range');
  if (rangeHeader) {
    event.respondWith(
      fetch(req).catch(async () => {
        const cached = await caches.match(url.href.split('#')[0]);
        if (!cached) return Response.error();
        const buf = await cached.arrayBuffer();
        const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader) || [];
        const size = buf.byteLength;
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (!m[1] && m[2]) {
          start = Math.max(0, size - Number(m[2]));
          end = size - 1;
        }
        return new Response(buf.slice(start, end + 1), {
          status: 206,
          headers: {
            'Content-Type': cached.headers.get('Content-Type') || 'audio/mpeg',
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Content-Length': String(end - start + 1),
            'Accept-Ranges': 'bytes'
          }
        });
      })
    );
    return;
  }

  // Network-first for HTML and app code so edits show up immediately when online
  const isHtml = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');
  const isAppCode = /\.(js|css|json|webmanifest)$/i.test(url.pathname);
  if (isHtml || isAppCode) {
    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => caches.match(req).then((c) => c || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
