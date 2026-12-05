// Интеграция с ядром: PostgreSQL-хранилище, события ядра → реестр, API наблюдателя, RBAC, подмена → обнаружение.
// Нужен PostgreSQL ядра (127.0.0.1:5544, см. docs/CORE_API.md); своя БД reisk_test_dlt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app.mjs';
import { IDS } from '../../src/core/demo.mjs';
import { scanForPii } from '../../src/modules/dlt/record-schema.mjs';

const H = { etrn: 'd'.repeat(63) + '1', upd: 'd'.repeat(63) + '2', weigh: 'd'.repeat(63) + '3' };

let t;
let tok;
let orderId;
const authorized = [];

test.before(async () => {
  t = await startTestApp({ name: 'dlt', modules: ['dlt'] });
  tok = {};
  for (const role of ['observer', 'admin', 'customer', 'carrier']) tok[role] = (await t.login(role)).token;
  t.ctx.events.on('payment.authorized', (p) => authorized.push(p));
});

test.after(async () => {
  await t?.close();
});

test('модуль подключён к ядру: PG-хранилище, ctx.ledger готов, адаптер dlt зарегистрирован', async () => {
  const health = await t.api('GET', '/api/health');
  assert.equal(health.body.ledger, true);
  const st = await t.api('GET', '/api/dlt/status', null, tok.observer);
  assert.equal(st.status, 200);
  assert.equal(st.body.kind, 'local');
  assert.equal(st.body.store, 'pg');
  assert.equal(st.body.observers.length, 1);
  assert.ok(t.ctx.adapters.has('dlt'));
});

test('сквозной рейс через события ядра → блоки → payment.authorized', async () => {
  const customer = await t.db.one('SELECT * FROM users WHERE id = $1', [IDS.userCustomer]);
  const o = await t.ctx.orders.create({
    from_city: 'Екатеринбург', to_city: 'Челябинск', from_address: 'ул. Малышева, 51', freight_kop: 6_000_000,
    downtime_rate_kop_per_hour: 100_000, driver_user_id: IDS.userCarrierIp, carrier_org_id: IDS.orgCarrierIp,
  }, customer);
  orderId = o.id;
  const sys = { role: 'system' };
  for (const to of ['reserved', 'assigned', 'loading', 'in_transit']) await t.ctx.orders.transition(orderId, to, sys);
  await t.ctx.events.emit('telemetry.added', { orderId, type: 'photo', sha256: H.weigh, payload: { photo_kind: 'weigh_photo' }, captured_at: new Date().toISOString() });
  await t.ctx.events.emit('document.signed', { orderId, document: { id: 'doc-etrn', kind: 'etrn', sha256: H.etrn } });
  await t.ctx.orders.patch(orderId, { loading_downtime_minutes: 280, unloading_downtime_minutes: 200, downtime_billable_minutes: 45 });
  await t.ctx.orders.transition(orderId, 'unloaded', sys);
  assert.equal(authorized.length, 0, 'УПД ещё не подписан');
  await t.ctx.events.emit('document.signed', { orderId, document: { id: 'doc-upd', kind: 'upd', sha256: H.upd } });
  assert.equal(authorized.length, 1);
  assert.equal(authorized[0].order_id, orderId);
  assert.equal(authorized[0].amount_kop, 6_075_000); // 60 000 ₽ + 45 мин × 1000 ₽/ч
  assert.equal(authorized[0].idempotency_key, `dlt:auth:${orderId}`);

  const r = await t.api('GET', `/api/dlt/orders/${orderId}`, null, tok.observer);
  assert.equal(r.status, 200);
  assert.equal(r.body.state.status, 'unloaded');
  assert.ok(r.body.state.authorization);
  assert.ok(r.body.blocks.every((b) => b.replica_match === true));
  assert.deepEqual(scanForPii(r.body.blocks.map((b) => b.record)), [], 'в реестре нет ПДн (адрес из заказа не попал)');
  // ядро через прокси ctx.ledger видит те же блоки
  assert.equal((await t.ctx.ledger.listByOrder(orderId)).length, r.body.blocks.length);
});

test('проверка хэша документа: публично, с подтверждением наблюдателя, без ПДн', async () => {
  const r = await t.api('GET', `/api/dlt/verify?sha256=${H.upd.toUpperCase()}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(r.body.matches[0].order_id, orderId);
  assert.equal(r.body.matches[0].doc_type, 'upd');
  assert.equal(r.body.matches[0].observer_confirmations[0].confirmed, true);
  const miss = await t.api('GET', `/api/dlt/verify?sha256=${'0'.repeat(64)}`);
  assert.equal(miss.body.found, false);
  assert.equal((await t.api('GET', '/api/dlt/verify?sha256=zzz')).status, 400);
});

test('RBAC: наблюдатель только читает; заказчик/перевозчик — только свои рейсы', async () => {
  assert.equal((await t.api('GET', '/api/dlt/blocks', null, tok.observer)).status, 200);
  assert.equal((await t.api('GET', '/api/dlt/integrity', null, tok.observer)).status, 200);
  assert.equal((await t.api('GET', '/api/dlt/blocks', null, tok.customer)).status, 403);
  assert.equal((await t.api('GET', '/api/dlt/blocks')).status, 401);
  assert.equal((await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: 'X-1', at: new Date().toISOString(), status: 'paid' }, tok.observer)).status, 403);
  assert.equal((await t.api('POST', `/api/dlt/orders/${orderId}/authorize`, {}, tok.observer)).status, 403);
  assert.equal((await t.api('POST', '/api/dlt/demo/tamper', {}, tok.observer)).status, 403);
  assert.equal((await t.api('GET', `/api/dlt/orders/${orderId}`, null, tok.customer)).status, 200, 'свой рейс');
  assert.equal((await t.api('GET', `/api/dlt/orders/${orderId}`, null, tok.carrier)).status, 200, 'назначенный водитель');
  const ooo = (await t.login(IDS.userCarrierOoo)).token;
  assert.equal((await t.api('GET', `/api/dlt/orders/${orderId}`, null, ooo)).status, 404, 'чужой рейс');
});

test('API записи: отказ на ПДн (422), идемпотентность по ключу', async () => {
  const at = new Date().toISOString();
  const bad = await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: 'ORD-77', at, status: 'paid', driver_name: 'Иванов Иван' }, tok.admin);
  assert.equal(bad.status, 422);
  assert.ok(bad.body.errors.some((e) => e.code === 'PII_FIELD'));
  assert.ok(!JSON.stringify(bad.body).includes('Иванов'), 'значение ПДн не возвращается');
  const plate = await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: 'А123ВС66', at, status: 'paid' }, tok.admin);
  assert.equal(plate.status, 422);
  const a = await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: 'ORD-77', at, status: 'loading', idempotency_key: 'k-77' }, tok.admin);
  const b = await t.api('POST', '/api/dlt/records', { kind: 'status', order_id: 'ORD-77', at, status: 'loading', idempotency_key: 'k-77' }, tok.admin);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.body.duplicate, true);
  assert.equal(b.body.block.index, a.body.block.index);
});

test('ручной вызов контракта: несовпадение хэша → 409 с причиной; повтор успешной — без второго сигнала', async () => {
  const bad = await t.api('POST', `/api/dlt/orders/ORD-77/authorize`, { presented: { etrn: H.etrn } }, tok.admin);
  assert.equal(bad.status, 409);
  assert.ok(bad.body.result.reasons.length > 0);
  const again = await t.api('POST', `/api/dlt/orders/${orderId}/authorize`, { claimed_amount_kop: 6_075_000 }, tok.admin);
  assert.equal(again.status, 200);
  assert.equal(again.body.result.duplicate, true);
  assert.equal(authorized.length, 1);
});

test('БД: dlt_blocks append-only (триггер), подмена через демо → обнаружение → восстановление', async () => {
  await assert.rejects(t.db.query(`UPDATE dlt_blocks SET record = record WHERE node_id = 'platform' AND idx = 1`), /append-only/);
  await assert.rejects(t.db.query(`DELETE FROM dlt_blocks WHERE node_id = 'observer'`), /append-only/);
  const before = await t.api('GET', '/api/dlt/integrity', null, tok.observer);
  assert.equal(before.body.ok, true, JSON.stringify(before.body.platform.issues));
  const tam = await t.api('POST', '/api/dlt/demo/tamper', { index: 2, mode: 'raw' }, tok.admin);
  assert.equal(tam.status, 200);
  const after = await t.api('GET', '/api/dlt/integrity', null, tok.observer);
  assert.equal(after.body.ok, false);
  assert.equal(after.body.tampered, true);
  assert.deepEqual(after.body.divergences.map((d) => d.index), [2]);
  assert.equal(after.body.platform.issues[0].code, 'RECORD_HASH_MISMATCH');
  const ord = await t.api('GET', `/api/dlt/orders/${orderId}`, null, tok.observer);
  assert.equal(ord.body.blocks.find((b) => b.index === 2).replica_match, false, 'карточка рейса подсвечивает подменённый блок');
  const heal = await t.api('POST', '/api/dlt/demo/heal', {}, tok.admin);
  assert.deepEqual(heal.body.fixed, [2]);
  assert.equal(heal.body.integrity.ok, true);
});
