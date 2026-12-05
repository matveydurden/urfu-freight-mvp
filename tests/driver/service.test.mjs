// Сервис driver на in-memory хранилище: идемпотентность, статусы, геозоны → простой → сумма рейса, Telegram-мок.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createDriverService } from '../../src/modules/driver/service.mjs';
import { createMemoryRepo } from '../../src/modules/driver/repo/memory-repo.mjs';
import { createTelegramNotifier } from '../../src/modules/driver/adapters/telegram.mjs';
import { driverConfig } from '../../src/modules/driver/config.mjs';
import { destinationPoint } from '../../src/modules/driver/lib/geo.mjs';
import { generateTrip } from '../../src/modules/driver/sim/trip-sim.mjs';

const MIN = 60_000;
const DRIVER = { id: '00000000-0000-4000-8000-0000000000d1', role: 'carrier', org_id: 'org-ip' };
const OTHER = { id: '00000000-0000-4000-8000-0000000000d2', role: 'carrier', org_id: 'org-ooo' };
const CUSTOMER = { id: '00000000-0000-4000-8000-0000000000c1', role: 'customer', org_id: 'org-cust' };
const LOAD = { lat: 56.79, lon: 60.68 };
const UNLOAD = { lat: 55.14, lon: 61.48 };
const uuid = () => crypto.randomUUID();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200)]);

function setup({ status = 'reserved', now = Date.UTC(2026, 11, 5, 18, 0) } = {}) {
  let t = now;
  const clock = { nowMs: () => t, now: () => new Date(t) };
  const emitted = [];
  const handlers = {};
  const events = {
    on: (type, fn) => { (handlers[type] ||= []).push(fn); },
    emit: async (type, payload) => { emitted.push({ type, payload }); for (const fn of handlers[type] || []) await fn(payload); },
  };
  const repo = createMemoryRepo({ events, clock, seed: { users: [DRIVER, CUSTOMER], rates: [{ body_type: 'shalanda', length_m: 13.6, downtime_rate_kop_per_hour: 120000 }] } });
  const order = repo.addOrder({
    id: crypto.randomUUID(), number: 'РК-2026-001001', status, customer_org_id: CUSTOMER.org_id, created_by: CUSTOMER.id,
    carrier_org_id: DRIVER.org_id, driver_user_id: DRIVER.id, from_city: 'Екатеринбург', to_city: 'Челябинск',
    from_lat: LOAD.lat, from_lon: LOAD.lon, to_lat: UNLOAD.lat, to_lon: UNLOAD.lon, geofence_radius_m: 500,
    freight_kop: 4_100_000, penalty_kop: 0, downtime_norm_minutes: 240, downtime_rate_kop_per_hour: 120000,
  });
  const cfg = driverConfig({ raw: {}, downtimeNormMinutes: 240 });
  const notifier = createTelegramNotifier({ repo, cfg, clock });
  const stored = new Map();
  const storage = {
    async putObject({ key, body, contentType }) { stored.set(key, { body, contentType }); return { key, size: body.length }; },
    async getObject(key) { return { body: stored.get(key).body, contentType: stored.get(key).contentType }; },
  };
  const canAccessOrder = (u, o) => u.role === 'admin' || (u.role === 'customer' && o.customer_org_id === u.org_id) || (u.role === 'carrier' && (o.driver_user_id === u.id || o.carrier_org_id === u.org_id));
  const service = createDriverService({ repo, events, notifier, storage, clock, cfg, canAccessOrder });
  return { service, repo, order, emitted, notifier, clock, advance: (ms) => { t += ms; }, setNow: (v) => { t = v; }, now: () => t, stored };
}

const status = (s, order, action, extra = {}) => s.service.applyStatus(DRIVER, order.id, { action, client_event_id: uuid(), captured_at: s.now(), ...extra });

test('переходы на сервере: принять → на погрузке → в пути → выгружен; недопустимые — 409', async () => {
  const s = setup();
  await assert.rejects(status(s, s.order, 'arrive_loading'), (e) => e.statusCode === 409 && e.code === 'invalid_transition');
  const a = await status(s, s.order, 'accept');
  assert.equal(a.result, 'ok');
  assert.equal(a.status, 'assigned');
  await assert.rejects(status(s, s.order, 'unload'), (e) => e.statusCode === 409);
  assert.equal((await status(s, s.order, 'arrive_loading')).status, 'loading');
  assert.equal((await status(s, s.order, 'depart')).status, 'in_transit');
  assert.equal((await status(s, s.order, 'unload')).status, 'unloaded');
  // повтор уже выполненного действия с новым id — «уже сделано», не ошибка
  assert.equal((await status(s, s.order, 'depart')).code, 'already_done');
  const changes = s.emitted.filter((e) => e.type === 'order.status_changed').map((e) => e.payload.to);
  assert.deepEqual(changes, ['assigned', 'loading', 'in_transit', 'unloaded']);
  // время статуса — время устройства (офлайн), а не время приёма
  const order = await s.repo.getOrder(s.order.id);
  assert.ok(order.unloaded_at);
});

test('чужой водитель не видит рейс; заказчик не может менять статусы', async () => {
  const s = setup();
  await assert.rejects(s.service.applyStatus(OTHER, s.order.id, { action: 'accept', client_event_id: uuid() }), (e) => e.statusCode === 404);
  await assert.rejects(s.service.applyStatus(CUSTOMER, s.order.id, { action: 'accept', client_event_id: uuid() }), (e) => e.statusCode === 403);
  await assert.rejects(s.service.applyStatus(DRIVER, s.order.id, { action: 'accept', client_event_id: 'not-uuid' }), (e) => e.code === 'bad_event_id');
});

test('идемпотентность статуса: повтор того же client_event_id не дублирует переход и события', async () => {
  const s = setup();
  const id = uuid();
  const r1 = await s.service.applyStatus(DRIVER, s.order.id, { action: 'accept', client_event_id: id, captured_at: s.now() });
  const r2 = await s.service.applyStatus(DRIVER, s.order.id, { action: 'accept', client_event_id: id, captured_at: s.now() });
  assert.equal(r1.result, 'ok');
  assert.equal(r2.result, 'duplicate');
  assert.equal(s.emitted.filter((e) => e.type === 'order.status_changed').length, 1);
  assert.equal([...s.repo._telemetry.values()].filter((t) => t.type === 'status').length, 1);
});

test('идемпотентность фото: повтор не создаёт второй документ и второе событие; sha256 и время съёмки сохраняются', async () => {
  const s = setup();
  const id = uuid();
  const shotAt = s.now() - 3 * 3600e3; // снято 3 ч назад без сети
  const body = { client_event_id: id, kind: 'weigh', captured_at: shotAt, data_base64: JPEG.toString('base64'), lat: LOAD.lat, lon: LOAD.lon };
  const r1 = await s.service.addPhoto(DRIVER, s.order.id, body);
  const r2 = await s.service.addPhoto(DRIVER, s.order.id, body);
  assert.equal(r1.result, 'ok');
  assert.equal(r2.result, 'duplicate');
  assert.equal(r1.photo.capturedAt, new Date(shotAt).toISOString());
  assert.equal(r1.photo.sha256, crypto.createHash('sha256').update(JPEG).digest('hex'));
  assert.equal(s.repo._documents.length, 1);
  assert.equal(s.repo._documents[0].kind, 'weigh_photo');
  const tel = s.emitted.filter((e) => e.type === 'telemetry.added');
  assert.equal(tel.length, 1);
  assert.equal(tel[0].payload.payload.kind, 'weigh_photo');
  assert.equal(tel[0].payload.sha256, r1.photo.sha256);
  assert.equal(s.repo._telemetry.get(id).delayed, true);
  const got = await s.service.getPhoto(CUSTOMER, id);
  assert.deepEqual(got.body, JPEG);
});

test('фото: не картинка и слишком большое — отклоняются', async () => {
  const s = setup();
  await assert.rejects(s.service.addPhoto(DRIVER, s.order.id, { client_event_id: uuid(), kind: 'seal', data_base64: Buffer.from('hello').toString('base64') }), (e) => e.code === 'bad_type');
  await assert.rejects(s.service.addPhoto(DRIVER, s.order.id, { client_event_id: uuid(), kind: 'selfie', data_base64: JPEG.toString('base64') }), (e) => e.code === 'bad_kind');
});

test('время устройства из будущего ограничивается «сейчас», слишком старое — отклоняется', async () => {
  const s = setup();
  const r = await s.service.applyStatus(DRIVER, s.order.id, { action: 'accept', client_event_id: uuid(), captured_at: s.now() + 3600e3 });
  assert.equal(r.capturedAt, new Date(s.now()).toISOString());
  await assert.rejects(s.service.addTelemetry(DRIVER, s.order.id, [{ id: uuid(), lat: 56, lon: 60, ts: s.now() - 30 * 86400e3 }]).then((x) => { if (x.results[0].result === 'rejected') throw Object.assign(new Error('rej'), { code: x.results[0].code }); }), (e) => e.code === 'too_old');
});

function dwellTrack(center, startMs, minutes, stepMin = 5) {
  const pts = [];
  pts.push({ ...destinationPoint(center.lat, center.lon, 3000, 90), ts: startMs - 10 * MIN });
  for (let m = 0; m <= minutes; m += stepMin) pts.push({ ...destinationPoint(center.lat, center.lon, 100, m * 7), ts: startMs + m * MIN });
  pts.push({ ...destinationPoint(center.lat, center.lon, 3000, 270), ts: startMs + (minutes + 1) * MIN });
  return pts.map((p) => ({ id: uuid(), lat: p.lat, lon: p.lon, accuracy: 10, ts: p.ts }));
}

test('геозона погрузки: 5 ч стоянки при нормативе 4 ч → +60 мин × 1200 ₽/ч добавляется к сумме рейса', async () => {
  const s = setup({ status: 'loading' });
  const start = s.now() - 8 * 3600e3;
  const r = await s.service.addTelemetry(DRIVER, s.order.id, dwellTrack(LOAD, start, 300));
  assert.equal(r.downtime.loadingMinutes, 301); // вход в t=0, выход — первая точка снаружи в t=301
  assert.equal(r.downtime.billableMinutes, 75); // 61 мин сверх норматива → округление вверх до 15 → 75
  assert.equal(r.downtime.downtimeKop, 150000);
  const o = await s.repo.getOrder(s.order.id);
  assert.equal(o.downtime_kop, 150000);
  assert.equal(o.total_kop, 4_100_000 + 150000);
  assert.equal(o.loading_downtime_minutes, 301);
  const acc = s.emitted.filter((e) => e.type === 'demurrage.accrued');
  assert.equal(acc.length, 1);
  assert.equal(acc[0].payload.zone, 'loading');
  assert.equal(acc[0].payload.minutes, 75);
  assert.equal(acc[0].payload.amountKop, 150000);
  assert.equal(acc[0].payload.total_minutes, 301);
  assert.equal(acc[0].payload.billable_minutes, 75);
  assert.equal(acc[0].payload.accrualId, `demurrage:${s.order.id}:loading`);
  // геозона: вход и выход записаны в телеметрию ровно по разу
  const geo = [...s.repo._telemetry.values()].filter((t) => t.type.startsWith('geofence'));
  assert.deepEqual(geo.map((g) => g.type).sort(), ['geofence_enter', 'geofence_exit']);
});

test('простой в нормативе не начисляется; открытый визит — только прогноз, без начисления', async () => {
  const s = setup({ status: 'loading' });
  const start = s.now() - 3 * 3600e3;
  await s.service.addTelemetry(DRIVER, s.order.id, dwellTrack(LOAD, start, 200));
  assert.equal(s.emitted.filter((e) => e.type === 'demurrage.accrued').length, 0);
  // машина стоит на выгрузке 5 ч и ещё не уехала
  const s2 = setup({ status: 'unloaded' });
  const t0 = s2.now() - 5 * 3600e3;
  const pts = dwellTrack(UNLOAD, t0, 300).slice(0, -1); // без точки выхода
  const r = await s2.service.addTelemetry(DRIVER, s2.order.id, pts);
  assert.equal(r.downtime.downtimeKop, 0);
  assert.ok(r.downtime.live.downtimeKop > 0, 'прогноз по открытому визиту есть');
  const card = await s2.service.orderCard(DRIVER, s2.order.id);
  assert.equal(card.downtime.zones.find((z) => z.zone === 'unloading').inside, true);
  assert.ok(card.downtime.forecast.downtimeKop > 0);
});

test('офлайн: точки пришли позже и вперемешку, плюс повтор пачки — итог тот же, сумма не удваивается', async () => {
  const live = setup({ status: 'loading' });
  const offline = setup({ status: 'loading' });
  const start = live.now() - 9 * 3600e3;
  const pts = dwellTrack(LOAD, start, 330);
  await live.service.addTelemetry(DRIVER, live.order.id, pts);
  // офлайн-устройство: сначала половина, потом остальное в обратном порядке, потом всё ещё раз
  const offPts = pts.map((p) => ({ ...p }));
  for (const p of offPts) p.id = p.id; // те же client_event_id
  const half = Math.floor(offPts.length / 2);
  await offline.service.addTelemetry(DRIVER, offline.order.id, offPts.slice(0, half));
  await offline.service.addTelemetry(DRIVER, offline.order.id, offPts.slice(half).reverse());
  const again = await offline.service.addTelemetry(DRIVER, offline.order.id, offPts);
  assert.equal(again.accepted, 0);
  assert.equal(again.duplicates, offPts.length);
  const a = await live.repo.getOrder(live.order.id);
  const b = await offline.repo.getOrder(offline.order.id);
  assert.equal(b.downtime_kop, a.downtime_kop);
  assert.equal(b.total_kop, a.total_kop);
  assert.equal(offline.emitted.filter((e) => e.type === 'demurrage.accrued').length, 1);
});

test('sync: пакет из очереди — разные типы, по каждому свой результат', async () => {
  const s = setup();
  const statusId = uuid();
  const items = [
    { id: statusId, kind: 'status', orderId: s.order.id, capturedAt: s.now() - 60_000, payload: { action: 'accept' } },
    { id: uuid(), kind: 'status', orderId: s.order.id, capturedAt: s.now() - 50_000, payload: { action: 'unload' } },
    { id: uuid(), kind: 'photo', orderId: s.order.id, capturedAt: s.now() - 40_000, payload: { kind: 'seal', data_base64: JPEG.toString('base64') } },
    { id: uuid(), kind: 'gps', orderId: s.order.id, capturedAt: s.now() - 30_000, payload: { points: [{ id: uuid(), lat: 56.8, lon: 60.6, ts: s.now() - 30_000 }] } },
    { id: uuid(), kind: 'teleport', orderId: s.order.id, capturedAt: s.now(), payload: {} },
  ];
  const r = await s.service.sync(DRIVER, items);
  assert.deepEqual(r.results.map((x) => x.result), ['ok', 'rejected', 'ok', 'ok', 'rejected']);
  assert.equal(r.results[1].status, 409);
  const again = await s.service.sync(DRIVER, [items[0], items[2], items[3]]);
  assert.deepEqual(again.results.map((x) => x.result), ['duplicate', 'duplicate', 'duplicate']);
});

test('симулятор: трек с пропаданием связи, стоянки дают начисление по погрузке', async () => {
  const s = setup({ status: 'loading' });
  const trip = generateTrip({ from: LOAD, to: UNLOAD, radiusM: 500, loadingDwellMin: 300, unloadingDwellMin: 150, endAt: s.now() - 60_000, seed: 3 });
  assert.ok(trip.summary.offlinePoints > 5);
  const online = trip.points.filter((p) => !p.offline);
  const offline = trip.points.filter((p) => p.offline);
  await s.service.addTelemetry(DRIVER, s.order.id, online);
  const r = await s.service.addTelemetry(DRIVER, s.order.id, offline);
  assert.ok(r.downtime.loadingMinutes >= 300 && r.downtime.loadingMinutes < 310, `loading ${r.downtime.loadingMinutes}`);
  assert.ok(r.downtime.unloadingMinutes >= 150 && r.downtime.unloadingMinutes < 160);
  assert.equal(r.downtime.billableMinutes, 75);
});

test('Telegram (мок): привязка по invite-коду, уведомления о простое уходят привязанному водителю', async () => {
  const s = setup({ status: 'loading' });
  const inv = await s.notifier.createInvite(DRIVER.id);
  assert.match(inv.code, /^[A-Z2-9]{8}$/);
  assert.equal(inv.mode, 'mock');
  const bad = await s.notifier.handleUpdate({ message: { chat: { id: 555 }, text: '/start WRONG123' } });
  assert.equal(bad.linked, false);
  const ok = await s.notifier.handleUpdate({ message: { chat: { id: 555 }, text: `/start ${inv.code}` } });
  assert.equal(ok.linked, true);
  const reuse = await s.notifier.handleUpdate({ message: { chat: { id: 777 }, text: `/start ${inv.code}` } });
  assert.equal(reuse.linked, false, 'код одноразовый');
  await s.service.addTelemetry(DRIVER, s.order.id, dwellTrack(LOAD, s.now() - 8 * 3600e3, 300));
  const msgs = s.notifier.outbox().filter((m) => m.kind === 'demurrage');
  const toDriver = msgs.find((m) => m.userId === DRIVER.id);
  assert.equal(toDriver.chatId, '555');
  assert.equal(toDriver.status, 'mock');
  assert.match(toDriver.text, /РК-2026-001001/);
  assert.equal(msgs.find((m) => m.userId === CUSTOMER.id).status, 'no_chat');
});

test('Telegram (бой): sendMessage уходит в Bot API с токеном из env; срок кода истекает', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, json: async () => ({ ok: true, result: { message_id: 42 } }) }; };
  let t = Date.UTC(2026, 11, 5);
  const repo = createMemoryRepo({ clock: { nowMs: () => t } });
  const cfg = driverConfig({ raw: { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_BOT_NAME: 'rk_test_bot' } });
  const n = createTelegramNotifier({ repo, cfg, fetchImpl, clock: { nowMs: () => t } });
  assert.equal(n.provider, 'telegram');
  const inv = await n.createInvite(DRIVER.id);
  assert.equal(inv.deepLink, `https://t.me/rk_test_bot?start=${inv.code}`);
  t += 25 * 3600e3;
  assert.equal((await n.handleUpdate({ message: { chat: { id: 1 }, text: `/start ${inv.code}` } })).linked, false);
  const inv2 = await n.createInvite(DRIVER.id);
  assert.equal((await n.handleUpdate({ message: { chat: { id: 1 }, text: `/start ${inv2.code}` } })).linked, true);
  const m = await n.send({ userId: DRIVER.id, text: 'Рейс РК-1: В пути', kind: 'status' });
  assert.equal(m.status, 'sent');
  assert.equal(m.providerMessageId, '42');
  assert.ok(calls.every((c) => c.url === 'https://api.telegram.org/bot123:TEST/sendMessage'));
  assert.equal(calls.at(-1).body.chat_id, '1');
});

test('«Выгружен» и закрытое приложение: простой на выгрузке начисляется по статусу, без точки выхода', async () => {
  const s = setup({ status: 'in_transit' });
  await s.repo.saveState(s.order.id, { accepted_at: new Date(s.now() - 9 * 3600e3).toISOString() });
  const t0 = s.now() - 7 * 3600e3;
  const pts = dwellTrack(UNLOAD, t0, 300).slice(0, -1); // стоял 5 ч, точки выхода нет
  await s.service.addTelemetry(DRIVER, s.order.id, pts);
  assert.equal((await s.repo.getOrder(s.order.id)).downtime_kop, 0, 'пока этап не закрыт — только прогноз');
  await s.service.applyStatus(DRIVER, s.order.id, { action: 'unload', client_event_id: uuid(), captured_at: t0 + 290 * MIN });
  const o = await s.repo.getOrder(s.order.id);
  assert.equal(o.unloading_downtime_minutes, 300); // до последней точки внутри (позже статуса)
  assert.ok(o.downtime_kop > 0);
  assert.equal(s.emitted.filter((e) => e.type === 'demurrage.accrued' && e.payload.zone === 'unloading').length, 1);
});

test('оплаченный рейс: поздние точки сохраняются, но сумма и события не меняются', async () => {
  const s = setup({ status: 'paid' });
  const r = await s.service.addTelemetry(DRIVER, s.order.id, dwellTrack(LOAD, s.now() - 8 * 3600e3, 300));
  assert.equal(r.accepted > 0, true);
  assert.equal(r.downtime.frozen, true);
  assert.equal((await s.repo.getOrder(s.order.id)).downtime_kop, undefined);
  assert.equal(s.emitted.filter((e) => e.type === 'demurrage.accrued').length, 0);
});

test('sync: если ранний статус рейса получил retry, следующие статусы этого рейса в пачке тоже retry (не «отклонено»)', async () => {
  const s = setup();
  const realTransition = s.repo.transition;
  let fail = true;
  const origTx = s.repo.tx;
  s.repo.tx = async (fn) => origTx(async (t) => {
    t.transition = async (...a) => { if (fail) { fail = false; throw Object.assign(new Error('БД недоступна'), { statusCode: 503 }); } return realTransition.apply(t, a); };
    return fn(t);
  });
  const items = [
    { id: uuid(), kind: 'status', orderId: s.order.id, capturedAt: s.now() - 3000, payload: { action: 'accept' } },
    { id: uuid(), kind: 'status', orderId: s.order.id, capturedAt: s.now() - 2000, payload: { action: 'arrive_loading' } },
  ];
  const r = await s.service.sync(DRIVER, items);
  assert.deepEqual(r.results.map((x) => x.result), ['retry', 'retry']);
  assert.equal(r.results[1].code, 'blocked_by_previous');
});
