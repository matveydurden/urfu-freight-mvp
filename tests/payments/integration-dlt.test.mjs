// Сквозной путь по умолчанию (PAYMENTS_REQUIRE_DLT=1) с настоящим модулем dlt: хэши документов → выгрузка →
// смарт-контракт шлёт payment.authorized → приёмка → расщепление → «Оплачено». Без PostgreSQL — skip.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { IDS } from '../../src/core/demo.mjs';

let t = null;
let skip = false;
let tok = {};
const h = (s) => crypto.createHash('sha256').update(s).digest('hex');

before(async () => {
  try {
    const { startTestApp } = await import('../helpers/app.mjs');
    t = await startTestApp({
      name: 'payments_dlt',
      modules: ['dlt', 'payments'],
      config: { raw: { ...process.env, PAYMENTS_REQUIRE_DLT: '1', PAYMENTS_TICK_MS: '0', PAYMENTS_MOCK_LATENCY_MS: '1', PAYMENTS_BANK: 'mock', DLT_BACKFILL: '0' } },
    });
    tok = { customer: (await t.login('customer')).token, admin: (await t.login('admin')).token, carrier: (await t.login(IDS.userCarrierIp)).token };
  } catch (e) {
    skip = `PostgreSQL недоступен: ${e.message}`;
  }
});
after(async () => { if (t) await t.close(); });

const waitFor = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function tripToUnloaded() {
  const r = await t.api('POST', '/api/orders', { fromCity: 'Екатеринбург', toCity: 'Пермь', freightRub: 120000, tariff: 'start', carrierOrgId: IDS.orgCarrierIp, driverUserId: IDS.userCarrierIp, cargoWeightT: 20, bodyType: 'shalanda', lengthM: 13.6, loadingAt: new Date(Date.now() + 86400e3).toISOString() }, tok.customer);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.order.id;
  assert.equal((await t.api('POST', `/api/payments/orders/${id}/reserve`, {}, tok.customer)).status, 200);
  for (const to of ['assigned', 'loading', 'in_transit']) assert.equal((await t.api('POST', `/api/orders/${id}/transition`, { to }, tok.carrier)).status, 200);
  for (const kind of ['etrn', 'upd', 'weight_photo']) await t.ctx.events.emit('document.signed', { orderId: id, kind, sha256: h(`${id}:${kind}`), at: new Date().toISOString() });
  assert.equal((await t.api('POST', `/api/orders/${id}/transition`, { to: 'unloaded' }, tok.carrier)).status, 200);
  return id;
}

test('настоящий DLT: PaymentAuthorized → приёмка → расщепление → «Оплачено»', async (c) => {
  if (skip) return c.skip(skip);
  const id = await tripToUnloaded();
  const authorized = await waitFor(async () => (await t.ctx.payments.raw(id)).authorizedAt);
  assert.ok(authorized, 'смарт-контракт не прислал payment.authorized');
  const p0 = await t.ctx.payments.raw(id);
  assert.equal(p0.authorizedAmountKop, 12_000_000);
  assert.equal(p0.status, 'awaiting_acceptance');
  const r = await t.api('POST', `/api/payments/orders/${id}/accept`, {}, tok.customer);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.payment.status, 'settled');
  assert.equal(r.body.payment.settlement.commissionKop, 360_000);
  const o = (await t.api('GET', `/api/orders/${id}`, null, tok.admin)).body.order;
  assert.equal(o.status, 'paid');
});

test('настоящий DLT: штраф после авторизации → спор арбитру, денег не уходит', async (c) => {
  if (skip) return c.skip(skip);
  const id = await tripToUnloaded();
  assert.ok(await waitFor(async () => (await t.ctx.payments.raw(id)).authorizedAt));
  const pen = await t.api('POST', `/api/payments/orders/${id}/penalties`, { ruleCode: 'docs_late' }, tok.admin);
  assert.equal(pen.status, 200, JSON.stringify(pen.body));
  const bank = t.ctx.adapters.get('bank');
  const splits = bank.mock.stats.calls.split || 0;
  const r = await t.api('POST', `/api/payments/orders/${id}/accept`, {}, tok.customer);
  assert.equal(r.status, 200);
  assert.equal(r.body.payment.status, 'disputed');
  assert.equal(bank.mock.stats.calls.split || 0, splits);
  const res = await t.api('POST', `/api/payments/orders/${id}/resolve`, { decision: 'carrier', comment: 'Штраф подтверждён' }, tok.admin);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.payment.status, 'settled');
  assert.equal(res.body.payment.settlement.carrierKop, 12_000_000 - 200_000);
});
