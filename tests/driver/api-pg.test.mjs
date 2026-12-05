// Интеграция с ядром: настоящий PostgreSQL (своя БД reisk_test_driver), HTTP, сессии, автомат статусов ядра.
// Если PostgreSQL недоступен — тест пропускается (логика покрыта in-memory тестами).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { IDS } from '../../src/core/demo.mjs';
import { destinationPoint } from '../../src/modules/driver/lib/geo.mjs';

const BASE_URL = process.env.TEST_DATABASE_BASE || 'postgres://reisk_app@127.0.0.1:5544';
async function pgAvailable() {
  const c = new pg.Client({ connectionString: `${BASE_URL}/postgres`, connectionTimeoutMillis: 1500 });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}

const available = await pgAvailable();
const uuid = () => crypto.randomUUID();
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb]), crypto.randomBytes(1000)]);

test('driver + ядро на PostgreSQL', { skip: !available && 'PostgreSQL недоступен' }, async (t) => {
  const { startTestApp } = await import('../helpers/app.mjs');
  const app = await startTestApp({ name: 'driver', modules: ['driver'] });
  t.after(() => app.close());
  const events = [];
  for (const type of ['telemetry.added', 'demurrage.accrued', 'order.status_changed']) app.ctx.events.on(type, (p) => { events.push({ type, p }); });

  const { token } = await app.login(IDS.userCarrierIp);
  const { token: custToken } = await app.login('customer');
  const { token: otherToken } = await app.login(IDS.userCarrierOoo);

  await t.test('сид: у водителя два демо-рейса в «Резерв денег», ставка простоя из справочника кузова', async () => {
    const r = await app.api('GET', '/api/driver/orders', null, token);
    assert.equal(r.status, 200);
    assert.equal(r.body.orders.length, 2);
    assert.ok(r.body.orders.every((o) => o.status === 'reserved' && o.actions[0].action === 'accept'));
    const row = await app.db.one(`SELECT downtime_rate_kop_per_hour, geofence_radius_m FROM orders WHERE meta->>'seed_key' = 'ekb-chel'`);
    const dir = await app.db.one(`SELECT downtime_rate_kop_per_hour AS r FROM price_corridors WHERE active AND body_type = 'shalanda' ORDER BY (length_m = 13.6) DESC, (region_code IS NULL) DESC LIMIT 1`);
    assert.equal(Number(row.downtime_rate_kop_per_hour), Number(dir.r)); // справочник: price_corridors (шаланда 13,6 м)
    assert.equal(Number(row.geofence_radius_m), 500);
    const other = await app.api('GET', '/api/driver/orders', null, otherToken);
    assert.equal(other.body.orders.length, 0);
  });

  const order = (await app.db.one(`SELECT * FROM orders WHERE meta->>'seed_key' = 'ekb-chel'`));

  await t.test('статусы через автомат ядра + идемпотентность client_event_id', async () => {
    const id = uuid();
    const r1 = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'accept', client_event_id: id, captured_at: Date.now() - 5000 }, token);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.status, 'assigned');
    const r2 = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'accept', client_event_id: id }, token);
    assert.equal(r2.body.result, 'duplicate');
    const bad = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'unload', client_event_id: uuid() }, token);
    assert.equal(bad.status, 409);
    assert.equal(bad.body.code, 'invalid_transition');
    const foreign = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'arrive_loading', client_event_id: uuid() }, otherToken);
    assert.equal(foreign.status, 404);
    const cust = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'arrive_loading', client_event_id: uuid() }, custToken);
    assert.equal(cust.status, 403);
    const hist = await app.db.many('SELECT to_status, actor_role FROM order_status_history WHERE order_id = $1 ORDER BY id', [order.id]);
    assert.deepEqual(hist.map((h) => h.to_status), ['created', 'reserved', 'assigned']);
    assert.equal(events.filter((e) => e.type === 'order.status_changed' && e.p.orderId === order.id && e.p.to === 'assigned').length, 1);
  });

  await t.test('офлайн-пакет /api/driver/sync: статус + фото + GPS; повтор пакета — duplicate', async () => {
    const shotAt = Date.now() - 40 * 60e3;
    const items = [
      { id: uuid(), kind: 'status', orderId: order.id, capturedAt: shotAt - 60e3, payload: { action: 'arrive_loading' } },
      { id: uuid(), kind: 'photo', orderId: order.id, capturedAt: shotAt, payload: { kind: 'weigh', data_base64: JPEG.toString('base64') } },
      { id: uuid(), kind: 'gps', orderId: order.id, capturedAt: shotAt, payload: { points: [{ id: uuid(), lat: 56.79, lon: 60.68, accuracy: 9, ts: shotAt }] } },
    ];
    const r1 = await app.api('POST', '/api/driver/sync', { items }, token);
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body.results.map((x) => x.result), ['ok', 'ok', 'ok']);
    const r2 = await app.api('POST', '/api/driver/sync', { items }, token);
    assert.deepEqual(r2.body.results.map((x) => x.result), ['duplicate', 'duplicate', 'duplicate']);
    const tel = await app.db.many('SELECT type, captured_at, delayed, sha256 FROM telemetry_events WHERE order_id = $1 ORDER BY id', [order.id]);
    const photo = tel.find((x) => x.type === 'photo');
    assert.equal(new Date(photo.captured_at).getTime(), shotAt, 'время съёмки, а не время приёма');
    assert.equal(photo.delayed, true);
    assert.equal(photo.sha256, crypto.createHash('sha256').update(JPEG).digest('hex'));
    const docs = await app.db.many('SELECT kind, sha256 FROM order_documents WHERE order_id = $1', [order.id]);
    assert.deepEqual(docs.map((d) => d.kind), ['weigh_photo']);
    const img = await app.api('GET', `/api/driver/photos/${items[1].id}`, null, custToken);
    assert.equal(img.status, 200);
    assert.deepEqual(img.body, JPEG);
    const o = await app.db.one('SELECT loading_started_at FROM orders WHERE id = $1', [order.id]);
    assert.equal(new Date(o.loading_started_at).getTime(), shotAt - 60e3);
  });

  await t.test('геозона погрузки: стоянка 5 ч → простой в orders и demurrage.accrued', async () => {
    const start = Date.now() - 7 * 3600e3;
    const pts = [];
    for (let m = 0; m <= 300; m += 10) pts.push({ id: uuid(), ...destinationPoint(order.from_lat, order.from_lon, 120, m), accuracy: 12, ts: start + m * 60e3 });
    pts.push({ id: uuid(), ...destinationPoint(order.from_lat, order.from_lon, 5000, 180), accuracy: 12, ts: start + 305 * 60e3 });
    const r = await app.api('POST', `/api/driver/orders/${order.id}/telemetry`, { points: pts }, token);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.accepted, pts.length);
    const o = await app.db.one('SELECT loading_downtime_minutes, downtime_billable_minutes, downtime_kop, total_kop, freight_kop, downtime_rate_kop_per_hour FROM orders WHERE id = $1', [order.id]);
    // закрытый визит 305 мин; точка из пакета sync (~40 мин назад, снова в зоне) открывает второй визит — он не начисляется
    assert.equal(o.loading_downtime_minutes, 305);
    const over = o.loading_downtime_minutes - 240;
    const billable = Math.ceil(over / 15) * 15;
    assert.equal(o.downtime_billable_minutes, billable);
    const expectKop = Math.round((billable * Number(o.downtime_rate_kop_per_hour)) / 60);
    assert.equal(Number(o.downtime_kop), expectKop);
    assert.equal(Number(o.total_kop), Number(o.freight_kop) + expectKop);
    const acc = events.filter((e) => e.type === 'demurrage.accrued' && e.p.orderId === order.id);
    assert.equal(acc.length, 1);
    const again = await app.api('POST', `/api/driver/orders/${order.id}/telemetry`, { points: pts }, token);
    assert.equal(again.body.duplicates, pts.length);
    assert.equal(events.filter((e) => e.type === 'demurrage.accrued' && e.p.orderId === order.id).length, 1);
    const dt = await app.api('GET', `/api/driver/orders/${order.id}/downtime`, null, custToken);
    assert.equal(dt.status, 200);
    assert.equal(dt.body.downtime.zones.find((z) => z.zone === 'loading').closedMinutes, o.loading_downtime_minutes);
    const geo = await app.db.many(`SELECT type FROM telemetry_events WHERE order_id = $1 AND type LIKE 'geofence%' ORDER BY captured_at`, [order.id]);
    assert.deepEqual(geo.map((g) => g.type), ['geofence_enter', 'geofence_exit', 'geofence_enter']); // второй визит открыт точкой из sync
  });

  await t.test('Telegram-мок: invite → /start КОД → users.telegram_chat_id, уведомления пишутся в журнал', async () => {
    const inv = await app.api('POST', '/api/driver/telegram/invite', {}, token);
    assert.equal(inv.status, 200);
    const link = await app.api('POST', '/api/driver/telegram/mock-start', { code: inv.body.code, chatId: '100500' }, token);
    assert.equal(link.body.linked, true);
    const u = await app.db.one('SELECT telegram_chat_id FROM users WHERE id = $1', [IDS.userCarrierIp]);
    assert.equal(u.telegram_chat_id, '100500');
    // следующий статус заказчику не уходит (нет чата), но в журнал попадает; водителю — по событиям других ролей
    await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'depart', client_event_id: uuid() }, token);
    const log = await app.db.many('SELECT kind, status, chat_id FROM driver_notifications ORDER BY id');
    assert.ok(log.some((n) => n.kind === 'link' && n.chat_id === '100500'));
    assert.ok(log.some((n) => n.kind === 'status'));
    const st = await app.api('GET', '/api/driver/telegram/status', null, token);
    assert.equal(st.body.linked, true);
  });

  await t.test('уведомления: назначение (сид: предложен рейс + резерв оплаты) и спор — привязанному водителю', async () => {
    const assigned = await app.db.many(`SELECT text FROM driver_notifications WHERE kind = 'assigned' AND user_id = $1 AND order_id = $2`, [IDS.userCarrierIp, order.id]);
    assert.equal(assigned.length, 2, JSON.stringify(assigned));
    const d = await app.api('POST', `/api/orders/${order.id}/transition`, { to: 'dispute', reason: 'Недовес 300 кг' }, custToken);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const disp = await app.db.many(`SELECT user_id, chat_id, status, text FROM driver_notifications WHERE kind = 'dispute' AND order_id = $1`, [order.id]);
    const toDriver = disp.find((n) => n.user_id === IDS.userCarrierIp);
    assert.equal(toDriver.chat_id, '100500');
    assert.equal(toDriver.status, 'mock');
    assert.match(toDriver.text, /Недовес 300 кг/);
    // после спора действия водителя закрыты
    const r = await app.api('POST', `/api/driver/orders/${order.id}/status`, { action: 'unload', client_event_id: uuid() }, token);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'closed');
  });

  await t.test('статика PWA: manifest, service worker и офлайн-оболочка отдаются ядром', async () => {
    for (const [p, type] of [['/driver/index.html', 'text/html'], ['/driver/manifest.json', 'application/json'], ['/driver/sw.js', 'javascript'], ['/driver/queue-core.js', 'javascript']]) {
      const r = await fetch(app.base + p);
      assert.equal(r.status, 200, p);
      assert.ok((r.headers.get('content-type') || '').includes(type), `${p}: ${r.headers.get('content-type')}`);
    }
  });
});
