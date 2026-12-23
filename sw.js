const CACHE_NAME = 'dompetku-v3-20261223';
const META_CACHE = 'dompetku-meta-v1';
const APP_SHELL = ['./', './index.html', './manifest.json', './icon.svg'];
const TZ = 'Asia/Jakarta';

const getSnapUrl = () => new URL('__reminder_snapshot.json', self.registration.scope).href;

const getWibParts = () => {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const map = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour === '24' ? 0 : map.hour),
    minute: Number(map.minute)
  };
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== META_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('__reminder_snapshot.json')) return;

  const isHtml =
    req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.html');

  if (isHtml) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

// Siap menerima Web Push dari backend (Cloudflare Workers / FCM / OneSignal)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Pengingat Keuangan',
    body: 'Waktunya cek catatan keuangan & jatuh tempo hari ini.',
    tag: 'dompetku-push',
    url: './'
  };
  if (event.data) {
    try {
      payload = Object.assign(payload, event.data.json());
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: './icon.svg',
      badge: './icon.svg',
      tag: payload.tag,
      renotify: true,
      vibrate: [150, 80, 150],
      data: { url: payload.url || './' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || './', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});

// Best-effort background sync harian (Android Chrome PWA)
async function evaluateBackgroundReminders() {
  try {
    const cache = await caches.open(META_CACHE);
    const res = await cache.match(getSnapUrl());
    if (!res) return;
    const snap = await res.json();
    if (!snap || !snap.enabled) return;

    const now = getWibParts();
    const [th, tm] = String(snap.time || '08:00').split(':').map((x) => Number(x) || 0);
    if (now.hour < th || (now.hour === th && now.minute < tm)) return;

    let changed = false;
    const appName = snap.appName || 'DompetKu';
    const greet = snap.nickname ? `Halo ${snap.nickname}, ` : '';

    if (snap.remindBills && snap.lastSentBillsDate !== now.date && Array.isArray(snap.upcoming) && snap.upcoming.length > 0) {
      const top = snap.upcoming.slice(0, 2).map((u) => u.title).join(', ');
      const extra = snap.upcoming.length > 2 ? ` (+${snap.upcoming.length - 2} lainnya)` : '';
      await self.registration.showNotification(`${appName} • Pengingat Jatuh Tempo`, {
        body: `${greet}ada ${snap.upcoming.length} agenda mendekati/lewat jatuh tempo: ${top}${extra}.`,
        icon: './icon.svg',
        badge: './icon.svg',
        tag: 'dompetku-bills',
        renotify: true,
        data: { url: './' }
      });
      snap.lastSentBillsDate = now.date;
      changed = true;
    }

    if (snap.remindDaily && snap.lastSentDailyDate !== now.date) {
      const lastMs = snap.lastTxMs ? Number(snap.lastTxMs) : 0;
      const elapsed = lastMs ? Date.now() - lastMs : Infinity;
      if (elapsed >= 24 * 3600 * 1000) {
        await self.registration.showNotification(`${appName} • Catat Pengeluaran Harian`, {
          body: `${greet}${lastMs ? 'belum ada transaksi tercatat dalam 24 jam terakhir.' : 'yuk mulai catat pemasukan & pengeluaran hari ini.'}`,
          icon: './icon.svg',
          badge: './icon.svg',
          tag: 'dompetku-daily',
          renotify: true,
          data: { url: './' }
        });
        snap.lastSentDailyDate = now.date;
        changed = true;
      }
    }

    if (changed) {
      await cache.put(
        getSnapUrl(),
        new Response(JSON.stringify(snap), { headers: { 'Content-Type': 'application/json' } })
      );
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      clients.forEach((c) =>
        c.postMessage({
          type: 'REMINDER_SENT_SYNC',
          lastSentBillsDate: snap.lastSentBillsDate,
          lastSentDailyDate: snap.lastSentDailyDate
        })
      );
    }
  } catch {}
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'dompetku-daily-check') {
    event.waitUntil(evaluateBackgroundReminders());
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'RUN_REMINDER_CHECK') {
    event.waitUntil(evaluateBackgroundReminders());
  }
});
