// Service worker PWA водителя (module worker, scope /driver/).
//  - офлайн-оболочка: index.html, скрипты, стили, шрифты, иконки — в кэше; навигация без сети отдаёт оболочку;
//  - API не кэшируется здесь: данные рейсов кэширует приложение в IndexedDB, события лежат в очереди;
//  - Background Sync (тег rk-driver-sync): доотправка очереди даже после закрытия вкладки (Chrome/Android).
import { flushQueue } from './sync.js';

const VERSION = 'rk-driver-v3';
const SHELL = [
  '/driver/index.html',
  '/driver/app.js',
  '/driver/styles.css',
  '/driver/queue-core.js',
  '/driver/store.js',
  '/driver/sync.js',
  '/driver/gps.js',
  '/driver/photo.js',
  '/driver/manifest.json',
  '/driver/icons/icon-192.png',
  '/driver/icons/icon-512.png',
  '/driver/icons/icon.svg',
  '/fonts.css',
  '/fonts/Onest-cyrillic.woff2',
  '/fonts/Onest-latin.woff2',
  '/fonts/JetBrainsMono-cyrillic.woff2',
  '/fonts/JetBrainsMono-latin.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('rk-driver-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function staleWhileRevalidate(request, fallbackUrl) {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(request, { ignoreSearch: true }) || (fallbackUrl && await cache.match(fallbackUrl));
  const network = fetch(request).then((res) => {
    if (res.ok && res.type === 'basic') cache.put(fallbackUrl && request.mode === 'navigate' ? fallbackUrl : request, res.clone());
    return res;
  }).catch(() => null);
  return cached || (await network) || new Response('Нет сети', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // сеть; офлайн-логика — в приложении
  if (event.request.mode === 'navigate' && url.pathname.startsWith('/driver')) {
    event.respondWith(staleWhileRevalidate(event.request, '/driver/index.html'));
    return;
  }
  if (url.pathname.startsWith('/driver/') || url.pathname.startsWith('/fonts')) {
    event.respondWith(staleWhileRevalidate(event.request));
  }
});

async function broadcast(msg) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage(msg);
}

async function runSync(source) {
  const r = await flushQueue({ onProgress: (stats) => broadcast({ type: 'sync-progress', stats, source }) });
  await broadcast({ type: 'synced', source, ...r });
  // Background Sync повторит событие, если промис отклонён: просим повтор, пока очередь не пуста и сеть недоступна
  if (r.stats.queued > 0 && r.error && source === 'background-sync') throw new Error(r.error);
  return r;
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'rk-driver-sync') event.waitUntil(runSync('background-sync'));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'flush') event.waitUntil(runSync('message').catch(() => {}));
});
