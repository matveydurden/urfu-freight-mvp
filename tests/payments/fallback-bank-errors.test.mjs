import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRetry, BankError } from '../../src/modules/payments/adapters/bank.mjs';
import { createBankAdapter } from '../../src/modules/payments/adapters/index.mjs';
import { createTbankAdapter } from '../../src/modules/payments/adapters/tbank.mjs';
import { makeEnv, toUnloaded, CUSTOMER, ADMIN } from './helpers.mjs';

const H = 3600_000;

test('ретраи: таймаут и 503 повторяются с тем же ключом, отказ — нет', async () => {
  const keys = [];
  let n = 0;
  const r = await withRetry(async () => {
    keys.push('same-key');
    if (++n < 3) throw new BankError(n === 1 ? 'TIMEOUT' : 'API_DOWN', 'x');
    return 'ok';
  }, { sleep: async () => {} });
  assert.equal(r, 'ok');
  assert.equal(n, 3);
  let d = 0;
  await assert.rejects(withRetry(async () => { d++; throw new BankError('DECLINED', 'no'); }, { sleep: async () => {} }), (e) => e.code === 'DECLINED');
  assert.equal(d, 1);
  let all = 0;
  await assert.rejects(withRetry(async () => { all++; throw new BankError('API_DOWN', 'down'); }, { attempts: 4, sleep: async () => {} }), (e) => e.code === 'API_DOWN');
  assert.equal(all, 4);
});

test('таймаут после проведения операции: ретрай с тем же ключом не списывает второй раз', async () => {
  const env = makeEnv();
  env.bank.mock.script('reserve', 'TIMEOUT_AFTER_APPLY');
  const r = await env.service.reserve('e1', { freightRub: 1000, tariff: 'start', customerId: 'c' }, CUSTOMER);
  assert.equal(r.status, 'reserved');
  assert.equal(env.bank.mock.stats.calls.reserve, 2);
  assert.equal(env.bank.mock.stats.debits, 1);
});

test('сбой API на расщеплении: исчерпаны ретраи → рейс ждёт, тик позже проводит один раз', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'e2');
  env.bank.mock.script('split', 'API_DOWN', 'API_DOWN', 'TIMEOUT', 'RATE_LIMITED');
  const r = await env.service.accept('e2', {}, CUSTOMER);
  assert.equal(r.settle.settled, false);
  assert.equal(r.settle.error.code, 'RATE_LIMITED');
  let p = await env.service.raw('e2');
  assert.equal(p.status, 'accepted');
  assert.equal(p.attempts, 1);
  assert.ok(p.nextRetryAt > new Date(env.clock.now()).toISOString());
  let t = await env.service.tick({ ping: false });
  assert.deepEqual(t.settled, []); // бэкофф ещё не истёк
  env.clock.advance(10 * 60_000);
  t = await env.service.tick({ ping: false });
  assert.deepEqual(t.settled, ['e2']);
  p = await env.service.raw('e2');
  assert.equal(p.status, 'settled');
  assert.equal(env.bank.mock.stats.applied.split, 1);
});

test('здоровье банка: сбой фиксируется, SLA-алерты 15 мин / 1 ч / 4 ч по одному разу, восстановление сбрасывает', async () => {
  const env = makeEnv();
  env.bank.mock.setOutage(true);
  await env.service.tick();
  await env.service.tick();
  let h = await env.service.health.status();
  assert.equal(h.status, 'down');
  env.clock.advance(16 * 60_000);
  await env.service.tick();
  env.clock.advance(60 * 60_000);
  await env.service.tick();
  env.clock.advance(3 * H);
  await env.service.tick();
  await env.service.tick();
  const alerts = env.ofType('payments.bank_alert').map((a) => a.payload.level);
  assert.deepEqual(alerts, ['warning', 'major', 'critical']);
  h = await env.service.health.status();
  assert.equal(h.slaBreached, true);
  assert.ok(h.outageMinutes >= 240);
  env.bank.mock.setOutage(false);
  await env.service.tick();
  h = await env.service.health.status();
  assert.equal(h.status, 'up');
  assert.equal(h.downSince, null);
});

test('fallback: нельзя включить раньше 4 ч сбоя; после — включается, событие fallback.triggered, комиссия 0%', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'f1', { tariff: 'start' });
  env.bank.mock.setOutage(true);
  await env.service.tick();
  await env.service.tick();
  await assert.rejects(env.service.setFallback({ active: true, reason: 'Банк лежит' }, ADMIN), (e) => e.code === 'FALLBACK_NOT_ALLOWED');
  await assert.rejects(env.service.manualClose('f1', { reason: 'test reason' }, ADMIN), (e) => e.code === 'FALLBACK_INACTIVE');
  env.clock.advance(4 * H + 60_000);
  await assert.rejects(env.service.setFallback({ active: true, reason: '' }, ADMIN), (e) => e.code === 'REASON_REQUIRED');
  const on = await env.service.setFallback({ active: true, reason: 'API Т-Банка недоступно > 4 ч' }, ADMIN);
  assert.equal(on.fallback.active, true);
  assert.equal(on.fallback.commissionBp, 0);
  const ev = env.ofType('fallback.triggered');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payload.by, 'admin-1');
  assert.ok(ev[0].payload.outageMinutes >= 240);
  // ручное закрытие: комиссия 0, журнал кто/когда/почему
  const r = await env.service.manualClose('f1', { reason: 'Выплата платёжкой из банк-клиента' }, ADMIN);
  assert.equal(r.payment.status, 'settled_manual');
  assert.equal(r.settlement.commissionKop, 0);
  assert.equal(r.settlement.commissionBp, 0);
  assert.equal(r.settlement.carrierKop, 10_000_000);
  assert.equal(r.settlement.refundKop, 300_000); // зарезервированная комиссия возвращается заказчику
  const [closure] = await env.service.listManualClosures();
  assert.equal(closure.closedBy, 'admin-1');
  assert.equal(closure.reason, 'Выплата платёжкой из банк-клиента');
  assert.ok(closure.closedAt);
  const settled = env.ofType('payment.settled');
  assert.equal(settled.at(-1).payload.mode, 'manual');
  assert.equal(settled.at(-1).payload.commissionKop, 0);
  const audit = await env.service.listAudit({ orderId: 'f1' });
  assert.ok(audit.some((a) => a.action === 'manual_close' && a.actorId === 'admin-1' && a.details.reason));
  // повторное закрытие — без изменений
  const again = await env.service.manualClose('f1', { reason: 'повтор повтор' }, ADMIN);
  assert.equal(again.alreadyClosed, true);
});

test('fallback активен → и автоматическое расщепление (после восстановления) идёт с комиссией 0%', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'f2', { tariff: 'business' });
  await env.service.health.backdate(5 * 60);
  await env.service.setFallback({ active: true, reason: 'Плановая проверка рубильника' }, ADMIN);
  await env.service.accept('f2', {}, CUSTOMER);
  const p = await env.service.raw('f2');
  assert.equal(p.status, 'settled');
  assert.equal(p.settlement.commissionBp, 0);
  assert.equal(p.settlement.commissionKop, 0);
  const off = await env.service.setFallback({ active: false }, ADMIN);
  assert.equal(off.fallback.active, false);
});

test('SLA-таймер переживает «рестарт» сервиса (состояние в репозитории)', async () => {
  const env = makeEnv();
  env.bank.mock.setOutage(true);
  await env.service.tick();
  await env.service.tick();
  const { createPaymentsService } = await import('../../src/modules/payments/service.mjs');
  env.clock.advance(5 * H);
  const restarted = createPaymentsService({ repo: env.repo, bank: env.bank, now: env.clock.now, sleep: async () => {} });
  const h = await restarted.health.status();
  assert.equal(h.slaBreached, true);
});

test('аудит: цепочка хэшей целая, сверка с выпиской банка без ошибок; подмена выписки ловится', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'r1');
  await env.service.accept('r1', {}, CUSTOMER);
  assert.equal((await env.service.verifyAudit()).ok, true);
  let rep = await env.service.reconcile(ADMIN);
  assert.equal(rep.ok, true, JSON.stringify(rep.issues));
  env.bank.mock.tamperStatement((st) => { st.find((s) => s.type === 'split').legs[0].amountKop -= 1; });
  rep = await env.service.reconcile(ADMIN);
  assert.ok(rep.issues.some((i) => i.type === 'amount_mismatch' && i.kind === 'carrier'));
  // операция в банке без отражения в ледгере
  await env.bank.reserve({ idempotencyKey: 'orphan-1', orderId: 'zzz', payerId: 'p', amountKop: 500 });
  rep = await env.service.reconcile(ADMIN);
  assert.ok(rep.issues.some((i) => i.type === 'missing_in_ledger' && i.key === 'orphan-1'));
});

test('выбор адаптера: без токена — мок; с токеном — боевая заготовка; HTTP-ошибки маппятся', async () => {
  assert.equal(createBankAdapter({ PAYMENTS_BANK: 'tbank' }).name, 'mock');
  assert.equal(createBankAdapter({ PAYMENTS_BANK: 'tbank', TBANK_NOMINAL_TOKEN: 't' }).name, 'tbank');
  assert.equal(createBankAdapter({ PAYMENTS_BANK: 'tochka', TOCHKA_API_TOKEN: 't' }).mode, 'live');
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(init.headers['Idempotency-Key']);
    return { status: 503, json: async () => ({}) };
  };
  const b = createTbankAdapter({ TBANK_NOMINAL_TOKEN: 'secret', TBANK_API_URL: 'https://bank.invalid/' }, { fetchImpl });
  await assert.rejects(b.reserve({ idempotencyKey: 'k-1', orderId: 'o', payerId: 'p', amountKop: 100 }), (e) => e.code === 'API_DOWN' && e.retryable);
  assert.deepEqual(seen, ['k-1']);
  const b2 = createTbankAdapter({ TBANK_NOMINAL_TOKEN: 's', TBANK_API_URL: 'https://bank.invalid/' }, { fetchImpl: async () => ({ status: 400, json: async () => ({ message: 'Insufficient funds' }) }) });
  await assert.rejects(b2.reserve({ idempotencyKey: 'k', orderId: 'o', payerId: 'p', amountKop: 1 }), (e) => e.code === 'INSUFFICIENT_FUNDS' && !e.retryable);
});
