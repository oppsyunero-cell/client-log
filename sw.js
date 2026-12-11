// sw.js — the "service worker": keeps a copy of the app's files on the phone
// so the app opens instantly and works with no signal.
//
// Strategy ("stale-while-revalidate"): always open from the saved copy straight away,
// and quietly fetch a fresh copy in the background for next time.
// So after you publish an update, the phone shows it the SECOND time the app is opened.
//
// If you add, rename or remove an app file, update APP_FILES and bump CACHE (v1 -> v2).
// Bump APP_BUILD in js/app.js to the same name (a test checks they match).
// This only affects the app's code. Client data lives in IndexedDB and is never touched here.

const CACHE = 'client-log-v30';
const APP_FILES = [
  './',
  './index.html',
  './css/styles.css',
  './js/app.js',
  './js/db.js',
  './js/backup.js',
  './js/units.js',
  './js/util.js',
  './js/workouts.js',
  './js/timer.js',
  './js/exercises.js',
  './js/push-config.js',
  './js/boot.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' fetches every file fresh from the website (not the browser's short-term copy),
  // so a new version is complete and consistent. Then it takes over, and the app shows "Update ready".
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(APP_FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The app asks which version this is (to offer "Update ready" if it is newer than the page).
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'version?') event.source?.postMessage({ type: 'version', version: CACHE });
});

// How long to wait for the website when the phone has no saved copy of a file.
// Without a limit, a weak signal at the gym left a blank white screen until the app was closed.
const NETWORK_WAIT_MS = 4000;

// Puts back any app file missing from the saved copy (iPhone can clear it), quietly, in the background.
async function refill() {
  const cache = await caches.open(CACHE);
  for (const f of APP_FILES) {
    if (await cache.match(f, { ignoreSearch: true })) continue;
    try {
      const res = await fetch(new Request(f, { cache: 'reload' }));
      if (res.ok && !res.redirected) await cache.put(f, res);
    } catch { /* no signal: try again next time */ }
  }
}

function offlinePage() {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Liftly</title></head>
<body style="margin:0;min-height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:16px;background:#000;color:#fff;font-family:-apple-system,system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box">
<p style="font-size:20px;font-weight:700;margin:0">Liftly couldn’t load</p>
<p style="color:#98989d;margin:0">The signal is too weak to fetch the app right now. Your data is safe on this phone.</p>
<a href="./" style="background:#30d158;color:#000;font-weight:600;text-decoration:none;padding:14px 28px;border-radius:999px">Try again</a>
</body></html>`, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.includes('/tests/')) return;
  const cacheKey = req.mode === 'navigate' ? './index.html' : req;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // Any saved copy will do, even from an older version, rather than waiting on the network.
    const cached = (await cache.match(cacheKey, { ignoreSearch: true }))
      || (await caches.match(cacheKey, { ignoreSearch: true }));
    const fresh = fetch(req)
      .then((res) => {
        if (res.ok && !res.redirected) cache.put(cacheKey, res.clone());
        return res;
      })
      .catch(() => null);
    if (cached) {
      event.waitUntil(fresh);
      return cached;
    }
    // Not saved on the phone: fetch it, but never wait forever.
    event.waitUntil(fresh.then(() => refill()));
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NETWORK_WAIT_MS));
    const res = await Promise.race([fresh, timeout]);
    if (res) return res;
    if (req.mode === 'navigate') return offlinePage();
    return new Response('', { status: 504, statusText: 'Offline' });
  })());
});

// Rest alert from the push service (worker/): show it as a notification.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data?.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Rest over', {
    body: data.body || 'Time for your next set',
    tag: data.tag || 'rest',
    renotify: true,
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
  }));
});

// Tapping the notification opens Liftly (or brings it to the front).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow('./');
  })());
});
