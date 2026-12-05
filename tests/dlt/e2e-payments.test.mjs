// Сквозной путь с настоящим платёжным модулем: простой по двум точкам (округление по точкам, как у driver)
// и штраф до выгрузки (payments пишет его в orders.patch без события) → PaymentAuthorized с той же суммой,
// что собирается провести payments (claimedAmount) → авторизация в payments без расхождения → приёмка → «Оплачено».
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startTestApp } from '../helpers/app.mjs';
import { IDS } from '../../src/core/demo.mjs';
import { scanForPii } from '../../src/modules/dlt/record-schema.mjs';

const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
let t;
let tok;
const authorized = [];

test.before(async () => {
  t = await startTestApp({
    name: 'dlt_e2e',
    modules: ['dlt', 'payments'],
    config: { raw: { ...process.env, PAYMENTS_REQUIRE_DLT: '1', PAYMENTS_TICK_MS: '0', PAYMENTS_MOCK_LATENCY_MS: '1', PAYMENTS_BANK: 'mock', DLT_BACKFILL: '0' } },
  });
  tok = { customer: (await t.login('customer')).token, admin: (await t.login('admin')).token, carrier: (await t.login(IDS.userCarrierIp)).token };
  t.ctx.events.on('payment.authorized', (p) => authorized.push(p));
});
test.after(async () => t?.close());

// payload — ровно как emit('demurrage.accrued') в src/modules/driver/service.mjs (scope per_zone)
function driverAccrual(order, zone, zoneMinutes, zoneKop, trip) {
  return {
    orderId: order.id, number: order.number, accrualId: `demurrage:${order.id}:${zone}`, event_id: crypto.randomUUID(), zone,
    at: new Date().toISOString(), minutes: zoneMinutes, amountKop: zoneKop, zoneDwellMinutes: 0, deltaKop: zoneKop, correction: false,
    total_minutes: trip.dwell, billable_minutes: trip.billable, loadingMinutes: trip.loading, unloadingMinutes: trip.unloading,
    downtimeKop: trip.kop, free_minutes: 240, normMinutes: 240, demurrage_rate_kop_per_hour: order.downtime_rate_kop_per_hour,
    roundStepMinutes: 15, scope: 'per_zone', freightKop: order.freight_kop, penaltyKop: 0, totalKop: order.freight_kop + trip.kop,
  };
}

test('простой по точкам + штраф → сумма DLT = сумма платёжного модуля → расщепление', async () => {
  const r = await t.api('POST', '/api/orders', {
    fromCity: 'Екатеринбург', toCity: 'Пермь', freightRub: 60000, tariff: 'start', carrierOrgId: IDS.orgCarrierIp, driverUserId: IDS.userCarrierIp,
    cargoWeightT: 20, bodyType: 'shalanda', lengthM: 13.6, downtimeRateKopPerHour: 100001, loadingAt: new Date(Date.now() + 86400e3).toISOString(),
  }, tok.customer);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const order = r.body.order;
  const id = order.id;
  assert.equal((await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tok.customer)).status, 200);
  for (const to of ['assigned', 'loading']) assert.equal((await t.api('POST', `/api/orders/${id}/transition`, { to }, tok.carrier)).status, 200);

  // погрузка: 255 мин в геозоне → 15 мин сверх норматива; 15 × 1000,01 ₽/ч = 25 000,25 → 25 000 коп.
  await t.ctx.orders.patch(id, { loading_downtime_minutes: 255, downtime_billable_minutes: 15, downtime_kop: 25000 });
  await t.ctx.events.emit('demurrage.accrued', driverAccrual(order, 'loading', 15, 25000, { dwell: 255, billable: 15, loading: 255, unloading: 0, kop: 25000 }));
  assert.equal((await t.api('POST', `/api/orders/${id}/transition`, { to: 'in_transit' }, tok.carrier)).status, 200);

  // штраф до выгрузки (payments → orders.patch, без события в шину)
  const pen = await t.api('POST', `/api/payments/orders/${id}/penalties`, { ruleCode: 'docs_late' }, tok.admin);
  assert.equal(pen.status, 200, JSON.stringify(pen.body));
  const penaltyKop = pen.body.payment.penaltyKop ?? (await t.ctx.payments.raw(id)).penaltyKop;
  assert.ok(penaltyKop > 0);

  for (const kind of ['etrn', 'upd', 'weight_photo']) await t.ctx.events.emit('document.signed', { orderId: id, kind, sha256: h(`${id}:${kind}`), fully_signed: true });

  // выгрузка: ещё 15 мин сверх → по точкам 25 000 + 25 000 = 50 000 (по итогу было бы 50 001)
  await t.ctx.orders.patch(id, { unloading_downtime_minutes: 255, downtime_billable_minutes: 30, downtime_kop: 50000 });
  await t.ctx.events.emit('demurrage.accrued', driverAccrual(order, 'unloading', 15, 25000, { dwell: 510, billable: 30, loading: 255, unloading: 255, kop: 50000 }));
  assert.equal((await t.api('POST', `/api/orders/${id}/transition`, { to: 'unloaded' }, tok.carrier)).status, 200);

  const claimed = await t.ctx.adapters.get('payments').claimedAmount(id);
  assert.equal(claimed, 6_000_000 + 50_000 - penaltyKop);
  const mine = authorized.filter((p) => p.order_id === id);
  assert.equal(mine.length, 1, 'PaymentAuthorized ровно один раз');
  assert.equal(mine[0].amount_kop, claimed, 'сумма контракта = сумма платёжного модуля');
  assert.deepEqual(mine[0].breakdown, { freight_kop: 6_000_000, demurrage_kop: 50_000, penalty_kop: penaltyKop, billable_minutes: 30 });

  const p = await t.ctx.payments.raw(id);
  assert.ok(p.authorizedAt, 'payments принял авторизацию');
  assert.equal(p.authMismatch, null);
  const acc = await t.api('POST', `/api/payments/orders/${id}/accept`, {}, tok.customer);
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.equal(acc.body.payment.status, 'settled');
  const st = (await t.api('GET', `/api/dlt/orders/${id}`, null, tok.admin)).body;
  assert.equal(st.state.status, 'paid');
  assert.deepEqual(st.state.billable_by_zone, [15, 15]);
  assert.deepEqual(scanForPii(st.blocks.map((b) => b.record)), []);
  assert.equal((await t.api('GET', '/api/dlt/integrity', null, tok.admin)).body.ok, true);
});
