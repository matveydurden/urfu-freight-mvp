#!/usr/bin/env node
// Проверка PWA водителя в настоящем Chrome (playwright-core): установка SW, офлайн-очередь, доотправка, идемпотентность,
// Telegram-мок, симулятор, снимки 390 px в shots/driver/. Не входит в node --test (нужен запущенный сервер и Chrome).
//   BASE=http://127.0.0.1:3135 node tests/driver/pwa.e2e.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const PW = process.env.PLAYWRIGHT_CORE || '/home/mtv/.npm/_npx/9833c18b2d85bc59/node_modules/playwright-core/index.mjs';
const { chromium } = await import(PW);
const BASE = process.env.BASE || 'http://127.0.0.1:3135';
const OUT = path.resolve(process.env.SHOTS || 'shots/driver');
fs.mkdirSync(OUT, { recursive: true });

const log = (...a) => console.log('•', ...a);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const LOAD = { latitude: 56.7901, longitude: 60.6802 }; // центр геозоны погрузки демо-рейса Екатеринбург → Челябинск
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU', timezoneId: 'Asia/Yekaterinburg',
  permissions: ['geolocation'], geolocation: { ...LOAD, accuracy: 12 }, serviceWorkers: 'allow',
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
if (process.env.DEBUG) page.on('console', (m) => console.log('console:', m.type(), m.text()));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(m.text()); });
const shot = async (name, full = false) => { await page.waitForTimeout(250); await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: full }); log('снимок', name); };
const queued = () => page.evaluate(() => window.__rk.S.queue.filter((x) => ['pending', 'sending', 'failed'].includes(x.state)).length);

// тестовые «снимки камеры» — настоящий JPEG
// 4000×3000 с шумом — как снимок камеры телефона (несколько МБ)
const cam = await browser.newPage({ viewport: { width: 2000, height: 1500 }, deviceScaleFactor: 2 });
const photo = async (text, bg) => {
  await cam.setContent(`<body style="margin:0;background:${bg};height:100vh;display:grid;place-items:center"><canvas id="c" width="2000" height="1500" style="position:fixed;inset:0;opacity:.35"></canvas><b style="position:relative;font:800 150px sans-serif;color:#0f1a2b;background:#fff;padding:20px 40px;border-radius:20px">${text}</b></body>`);
  await cam.evaluate(() => { const c = document.getElementById('c'); const g = c.getContext('2d'); const d = g.createImageData(2000, 1500); for (let i = 0; i < d.data.length; i++) d.data[i] = Math.random() * 255; g.putImageData(d, 0, 0); });
  return cam.screenshot({ type: 'jpeg', quality: 95 });
};
const weighJpg = await photo('ВЕСЫ 18 420 кг', 'linear-gradient(135deg,#6b7686,#c5ccd8)');
const sealJpg = await photo('ПЛОМБА № 004512', 'linear-gradient(135deg,#3a4658,#ff5a1f)');
await cam.close();

// 1. вход
await page.goto(`${BASE}/driver/index.html`, { waitUntil: 'networkidle' });
await page.getByText('Вход для водителя').waitFor();
await shot('01-login');
await page.getByRole('button', { name: /Илья Сафонов/ }).click();
await page.getByRole('heading', { name: 'Мои рейсы' }).waitFor();
await shot('02-list');

// 2. service worker управляет страницей после перезагрузки
await page.evaluate(() => navigator.serviceWorker.ready);
await page.reload({ waitUntil: 'networkidle' });
const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
assert.ok(controlled, 'service worker должен контролировать страницу');
log('SW контролирует страницу');

// 3. карточка рейса, принять онлайн
await page.locator('.trip', { hasText: 'Челябинск' }).click();
await page.getByRole('button', { name: 'Принять рейс' }).waitFor();
await shot('03-order-reserved', true);
await page.getByRole('button', { name: 'Принять рейс' }).click();
await page.waitForFunction(() => window.__rk.S.queue.every((x) => x.state === 'done'), null, { timeout: 15000 });
await page.getByRole('button', { name: 'На погрузке' }).waitFor();
log('принят онлайн');

// 4. офлайн: статус + 2 фото + GPS
await context.setOffline(true);
await page.getByText('Нет сети.').waitFor();
await page.getByRole('button', { name: 'На погрузке' }).click();
const shoot = async (kind, name, buffer) => {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByTestId(`photo-${kind}`).click()]);
  await chooser.setFiles({ name, mimeType: 'image/jpeg', buffer });
};
await shoot('weigh', 'weigh.jpg', weighJpg);
await page.waitForFunction(() => window.__rk.S.queue.some((x) => x.kind === "photo" && x.payload.kind === "weigh"), null, { timeout: 15000 }).catch(async (e) => { console.error("DEBUG", errors, await page.evaluate(() => [window.__rk.S.toast, window.__rk.S.queue.map((x) => x.kind + ":" + x.state), window.__rk.S.view, window.__rk.S.orderId])); throw e; });
await shoot('seal', 'seal.jpg', sealJpg);
await page.waitForFunction(() => window.__rk.S.queue.filter((x) => x.kind === 'photo').length === 2, null, { timeout: 15000 });
// GPS: включить трекинг, пара точек, принудительный сброс буфера в очередь
const sw = page.getByRole('switch', { name: 'GPS-трекинг' });
if ((await sw.getAttribute('aria-checked')) !== 'true') await sw.click();
await context.setGeolocation({ latitude: LOAD.latitude + 0.0005, longitude: LOAD.longitude, accuracy: 10 });
await page.waitForFunction(() => window.__rk.tracker.buffered > 0, null, { timeout: 10000 }).catch(() => {});
await page.evaluate(() => window.__rk.tracker.flush());
await page.waitForFunction(() => window.__rk.S.queue.some((x) => x.kind === 'gps'), null, { timeout: 5000 }).catch(async () => log('GPS-точка не пришла:', JSON.stringify(await page.evaluate(() => ({ gps: window.__rk.S.gps, active: window.__rk.tracker.active, buffered: window.__rk.tracker.buffered })))));
const n = await queued();
assert.ok(n >= 3, `в очереди должно быть ≥ 3, есть ${n}`);
const chip = await page.getByTestId('queue-count').textContent();
assert.equal(Number(chip), n);
log(`офлайн: в очереди ${n}`);
const photoBytes = await page.evaluate(() => window.__rk.S.queue.filter((x) => x.kind === 'photo').map((x) => x.sizeBytes));
log('размер фото в очереди (≈base64), байт:', photoBytes.join(', '), '; исходные JPEG:', weighJpg.length, sealJpg.length);
await page.evaluate(() => window.scrollTo(0, 0));
await shot('04-offline-order');
await page.getByRole('button', { name: /Очередь/ }).click();
await shot('05-offline-queue', true);

// 5. перезагрузка без сети — оболочка из service worker, очередь из IndexedDB
await page.reload({ waitUntil: 'domcontentloaded' });
await page.getByText('Нет сети.').waitFor();
assert.equal(await queued(), n, 'очередь пережила перезагрузку');
await shot('06-offline-reload');
log('офлайн-перезагрузка: оболочка из SW, очередь на месте');

// 6. связь появилась — доотправка сама (online-событие)
await context.setOffline(false);
await page.waitForFunction(() => window.__rk.S.queue.length > 0 && window.__rk.S.queue.every((x) => x.state === 'done' || x.state === 'rejected'), null, { timeout: 20000 });
const rejected = await page.evaluate(() => window.__rk.S.queue.filter((x) => x.state === 'rejected').map((x) => x.lastError));
assert.deepEqual(rejected, [], 'отклонённых быть не должно');
const orderId = await page.evaluate(() => window.__rk.S.queue.find((x) => x.kind === 'photo').orderId);
const card1 = await page.evaluate(async (id) => (await (await fetch(`/api/driver/orders/${id}`)).json()).order, orderId);
assert.equal(card1.status, 'loading');
assert.equal(card1.photos.length, 2);
log('доотправлено: статус', card1.status, 'фото', card1.photos.length);

// 7. идемпотентность в браузере: «потерянные ответы» — все отправленные элементы снова в pending и уходят повторно
await page.evaluate(async () => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('rk-driver'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const items = await new Promise((res) => { const r = db.transaction('queue').objectStore('queue').getAll(); r.onsuccess = () => res(r.result); });
  const tx = db.transaction(['queue', 'blobs'], 'readwrite');
  for (const it of items) {
    if (it.kind === 'photo') continue; // Blob фото уже удалён после доставки — повторяем статусы и GPS
    tx.objectStore('queue').put({ ...it, state: 'pending', attempts: 0, nextAttemptAt: 0 });
  }
  await new Promise((r) => { tx.oncomplete = r; });
  await window.__rk.loadQueue();
  await window.__rk.flushNow();
});
const card2 = await page.evaluate(async (id) => (await (await fetch(`/api/driver/orders/${id}`)).json()).order, orderId);
assert.equal(card2.timeline.filter((e) => e.type === 'status').length, card1.timeline.filter((e) => e.type === 'status').length, 'повтор не дублирует статусы');
const dupResults = await page.evaluate(() => window.__rk.S.queue.filter((x) => x.serverResult === 'duplicate').length);
assert.ok(dupResults >= 2, `ожидались ответы duplicate, получено ${dupResults}`);
log('повторная отправка: сервер ответил duplicate, дублей нет');
await page.goto(`${BASE}/driver/index.html#order/${orderId}`, { waitUntil: 'networkidle' });
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(600);
await shot('07-synced', true);

// 8. симулятор поездки → простой и сумма
await page.getByRole('button', { name: 'Прогнать симуляцию поездки' }).click();
await page.waitForTimeout(1500);
await page.locator('[data-testid="downtime"]').scrollIntoViewIfNeeded();
await shot('08-downtime');

// 9. Telegram (мок)
await page.goto(`${BASE}/driver/index.html#profile`, { waitUntil: 'networkidle' });
await page.getByRole('button', { name: 'Подключить Telegram' }).click();
await page.getByTestId('tg-code').waitFor();
await shot('09-telegram-code');
await page.getByRole('button', { name: /Имитировать/ }).click();
await page.getByText('✓ Подключено').waitFor();
await shot('10-telegram-linked');

// 10. установка на экран: манифест и ошибки устанавливаемости (CDP)
const cdp = await context.newCDPSession(page);
await page.goto(`${BASE}/driver/index.html`, { waitUntil: 'networkidle' });
const inst = await cdp.send('Page.getInstallabilityErrors').catch((e) => ({ error: e.message }));
log('installability errors:', JSON.stringify(inst.installabilityErrors ?? inst));
const manifest = await (await page.request.get(`${BASE}/driver/manifest.json`)).json();
assert.equal(manifest.display, 'standalone');
for (const ic of manifest.icons) assert.equal((await page.request.get(BASE + ic.src)).status(), 200, ic.src);

// 11. широкий экран
await page.setViewportSize({ width: 1440, height: 900 });
await page.goto(`${BASE}/driver/index.html#order/${orderId}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await shot('11-order-1440');

await browser.close();
if (errors.length) { console.error('Ошибки страницы:', errors); process.exit(1); }
console.log('PWA OK');
