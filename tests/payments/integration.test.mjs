// Интеграция с ядром на реальном PostgreSQL (своя БД reisk_test_payments). Если БД недоступна — тесты пропускаются.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { IDS } from '../../src/core/demo.mjs';

let t = null;
let skip = false;
let tokens = {};

before(async () => {
  try {
    const { startTestApp } = await import('../helpers/app.mjs');
    t = await startTestApp({
      name: 'payments',
      modules: ['payments'],
      config: { raw: { ...process.env, PAYMENTS_REQUIRE_DLT: '0', PAYMENTS_TICK_MS: '0', PAYMENTS_MOCK_LATENCY_MS: '2', PAYMENTS_BANK: 'mock' } },
    });
    tokens = {
      customer: (await t.login('customer')).token,
      admin: (await t.login('admin')).token,
      carrier: (await t.login(IDS.userCarrierIp)).token,
    };
  } catch (e) {
    skip = `PostgreSQL недоступен: ${e.message}`;
  }
});
after(async () => { if (t) await t.close(); });

async function newOrder(freightRub = 100000, tariff = 'business') {
  const r = await t.api('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Челябинск', freightRub, tariff, carrierOrgId: IDS.orgCarrierIp, driverUserId: IDS.userCarrierIp, cargoWeightT: 20, bodyType: 'shalanda', lengthM: 13.6, loadingAt: new Date(Date.now() + 86400e3).toISOString() }, tokens.customer);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.order?.id || r.body.id;
}
async function drive(orderId, ...statuses) {
  for (const to of statuses) {
    const r = await t.api('POST', `/api/orders/${orderId}/transition`, { to }, tokens.carrier);
    assert.equal(r.status, 200, `${to}: ${JSON.stringify(r.body)}`);
  }
}
const order = async (id) => (await t.api('GET', `/api/orders/${id}`, null, tokens.admin)).body.order;

test('резерв через API: параллельные запросы с одним Idempotency-Key — одно списание, рейс в «Резерв денег»', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder();
  const bank = t.ctx.adapters.get('bank');
  const before = bank.mock.stats.debits;
  const rs = await Promise.all(Array.from({ length: 6 }, () => t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer, { 'Idempotency-Key': 'res-' + id })));
  for (const r of rs) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(bank.mock.stats.debits - before, 1);
  assert.equal(rs.filter((r) => r.headers.get('idempotent-replayed') === 'true').length, 5);
  assert.equal(rs[0].body.reserve.holdKop, 10_150_000);
  assert.equal((await order(id)).status, 'reserved');
});

test('гонка на PostgreSQL: параллельные резервы без общего ключа — одно списание', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder(50000, 'start');
  const bank = t.ctx.adapters.get('bank');
  const calls = bank.mock.stats.calls.reserve || 0;
  const rs = await Promise.all(Array.from({ length: 8 }, () => t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer)));
  for (const r of rs) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((bank.mock.stats.calls.reserve || 0) - calls, 1);
  const legs = (await t.db.query('SELECT * FROM payment_legs WHERE order_id=$1', [id])).rows;
  assert.equal(legs.length, 1);
});

test('сквозной рейс: выгрузка → акцепт заказчика → расщепление (Бизнес 1,5%) → «Оплачено»', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder(100000, 'business');
  await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer);
  await drive(id, 'assigned', 'loading', 'in_transit', 'unloaded');
  let p = (await t.api('GET', `/api/payments/orders/${id}`, null, tokens.customer)).body;
  assert.equal(p.status, 'awaiting_acceptance');
  assert.equal(p.carrier.legalForm, 'IP');
  const r = await t.api('POST', `/api/payments/orders/${id}/accept`, {}, tokens.customer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  p = r.body.payment;
  assert.equal(p.status, 'settled');
  assert.equal(p.settlement.commissionKop, 150_000);
  assert.equal(p.settlement.carrierKop, 10_000_000);
  const o = await order(id);
  assert.equal(o.status, 'paid');
  assert.equal(Number(o.commission_kop), 150_000);
  // чужой перевозчик/заказчик не видит платёж
  const other = (await t.login(IDS.userCarrierOoo)).token;
  assert.equal((await t.api('GET', `/api/payments/orders/${id}`, null, other)).status, 404);
});

test('спор: заказчик открывает → рейс «Спор», автоакцепт заблокирован → арбитр частично → «Оплачено»', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder(100000, 'start');
  await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer);
  await drive(id, 'assigned', 'loading', 'in_transit', 'unloaded');
  const d = await t.api('POST', `/api/payments/orders/${id}/dispute`, { reason: 'Недовес по весовой 1,1 т' }, tokens.customer);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.payment.status, 'disputed');
  assert.equal((await order(id)).status, 'dispute');
  t.ctx.clock.advance(49 * 3600e3);
  const tick = await t.api('POST', '/api/payments/tick', {}, tokens.admin);
  assert.ok(!tick.body.autoAccepted.includes(id));
  const list = await t.api('GET', '/api/payments/disputes?status=open', null, tokens.admin);
  assert.ok(list.body.items.some((x) => x.orderId === id));
  assert.equal((await t.api('POST', `/api/payments/orders/${id}/resolve`, { decision: 'partial', carrierAmountRub: 90000 }, tokens.customer)).status, 403);
  const res = await t.api('POST', `/api/payments/orders/${id}/resolve`, { decision: 'partial', carrierAmountRub: 90000, comment: 'Недовес подтверждён' }, tokens.admin);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.payment.status, 'settled');
  assert.equal(res.body.payment.settlement.carrierKop, 9_000_000);
  assert.equal(res.body.payment.settlement.commissionKop, 270_000);
  assert.equal((await order(id)).status, 'paid');
  t.ctx.clock.reset();
});

test('fallback: имитация сбоя > 4 ч → рубильник → ручное закрытие с комиссией 0% и журналом', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder(100000, 'start');
  await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer);
  await drive(id, 'assigned', 'loading', 'in_transit', 'unloaded');
  const early = await t.api('POST', '/api/payments/mock/outage', { down: true }, tokens.admin);
  assert.equal(early.body.health.status, 'down');
  const denied = await t.api('POST', '/api/payments/fallback', { active: true, reason: 'Банк недоступен' }, tokens.admin);
  assert.equal(denied.status, 409);
  assert.equal(denied.body.code, 'FALLBACK_NOT_ALLOWED');
  await t.api('POST', '/api/payments/mock/outage', { down: true, backdateMinutes: 250 }, tokens.admin);
  const on = await t.api('POST', '/api/payments/fallback', { active: true, reason: 'API банка недоступно более 4 ч' }, tokens.admin);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.fallback.active, true);
  const mc = await t.api('POST', `/api/payments/orders/${id}/manual-close`, { reason: 'Выплата платёжным поручением из банк-клиента' }, tokens.admin);
  assert.equal(mc.status, 200, JSON.stringify(mc.body));
  assert.equal(mc.body.payment.status, 'settled_manual');
  assert.equal(mc.body.payment.settlement.commissionKop, 0);
  const o = await order(id);
  assert.equal(o.status, 'paid');
  assert.equal(o.closed_manually, true);
  const closures = await t.api('GET', '/api/payments/closures', null, tokens.admin);
  const cl = closures.body.items.find((x) => x.orderId === id);
  assert.equal(cl.closedBy, IDS.userAdmin);
  assert.match(cl.reason, /платёжным/);
  await t.api('POST', '/api/payments/mock/outage', { down: false }, tokens.admin);
  await t.api('POST', '/api/payments/fallback', { active: false }, tokens.admin);
});

test('аудит на PostgreSQL: цепочка хэшей целая, сверка ледгера с выпиской без ошибок', async (c) => {
  if (skip) return c.skip(skip);
  const v = await t.api('GET', '/api/payments/audit/verify', null, tokens.admin);
  assert.equal(v.body.ok, true, JSON.stringify(v.body));
  assert.ok(v.body.checked > 5);
  const rec = await t.api('POST', '/api/payments/reconcile', {}, tokens.admin);
  assert.equal(rec.status, 200);
  assert.equal(rec.body.errors, 0, JSON.stringify(rec.body.issues.filter((i) => i.severity === 'error')));
  assert.equal((await t.api('GET', '/api/payments/audit', null, tokens.customer)).status, 403);
});

test('выплата на карту физлица через API — 422 RECIPIENT_FORBIDDEN', async (c) => {
  if (skip) return c.skip(skip);
  const id = await newOrder(10000, 'start');
  await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tokens.customer);
  const r = await t.api('POST', `/api/payments/orders/${id}/carrier`, { carrier: { legalForm: 'IP', inn: '500100732259', account: '4276380012345679', bik: '040000999' } }, tokens.admin);
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'RECIPIENT_FORBIDDEN');
});
