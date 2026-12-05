import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, CUSTOMER, CARRIER_OOO } from './helpers.mjs';

test('повтор резерва с тем же ключом возвращает прежний результат и не списывает дважды', async () => {
  const env = makeEnv();
  const a = await env.service.reserve('ord-1', { freightRub: 100000, tariff: 'start', customerId: 'c1' }, CUSTOMER);
  const b = await env.service.reserve('ord-1', { freightRub: 100000, tariff: 'start', customerId: 'c1' }, CUSTOMER);
  assert.equal(a.holdKop, 10_300_000); // 100 000 ₽ + 3%
  assert.equal(b.alreadyReserved, true);
  assert.equal(b.dealId, a.dealId);
  assert.equal(env.bank.mock.stats.debits, 1);
  assert.equal(env.bank.mock.stats.debitedKop, 10_300_000);
  assert.equal(env.ofType('order.reserved').length, 1);
  const p = await env.service.raw('ord-1');
  assert.equal(p.status, 'reserved');
});

test('runIdempotent: повтор по ключу отдаёт сохранённый ответ, функция выполняется один раз', async () => {
  const env = makeEnv();
  let calls = 0;
  const fn = async () => ({ n: ++calls });
  const r1 = await env.service.runIdempotent({ key: 'api:k1', operation: 'x', request: { a: 1 } }, fn);
  const r2 = await env.service.runIdempotent({ key: 'api:k1', operation: 'x', request: { a: 1 } }, fn);
  assert.deepEqual(r1.result, { n: 1 });
  assert.deepEqual(r2.result, { n: 1 });
  assert.equal(r2.replayed, true);
  assert.equal(calls, 1);
});

test('тот же ключ с другим телом запроса → 422 IDEMPOTENCY_KEY_REUSED', async () => {
  const env = makeEnv();
  await env.service.runIdempotent({ key: 'api:k2', operation: 'x', request: { a: 1 } }, async () => 'ok');
  await assert.rejects(
    env.service.runIdempotent({ key: 'api:k2', operation: 'x', request: { a: 2 } }, async () => 'other'),
    (e) => e.code === 'IDEMPOTENCY_KEY_REUSED' && e.statusCode === 422,
  );
});

test('гонка: 20 параллельных резервов — одно списание, даже если банк сам не идемпотентен', async () => {
  const env = makeEnv({ bankOpts: { enforceIdempotency: false, latencyMs: 5 } });
  const input = { freightRub: 250000, tariff: 'business', customerId: 'c1', carrier: CARRIER_OOO };
  const results = await Promise.all(Array.from({ length: 20 }, () => env.service.reserve('ord-race', input, CUSTOMER)));
  assert.equal(env.bank.mock.stats.calls.reserve, 1, 'в банк ушёл ровно один запрос');
  assert.equal(env.bank.mock.stats.debits, 1);
  const dealIds = new Set(results.map((r) => r.dealId));
  assert.equal(dealIds.size, 1);
  assert.equal(env.ofType('order.reserved').length, 1);
  const legs = await env.repo.listLegs('ord-race');
  assert.equal(legs.filter((l) => l.kind === 'reserve').length, 1);
});

test('гонка: параллельные API-запросы с одним Idempotency-Key — один результат', async () => {
  const env = makeEnv({ bankOpts: { enforceIdempotency: false, latencyMs: 5 } });
  let executions = 0;
  const call = () =>
    env.service.runIdempotent({ key: 'api:same', operation: 'api.reserve', request: { orderId: 'o2' } }, async () => {
      executions++;
      return env.service.reserve('o2', { freightRub: 50000, tariff: 'start', customerId: 'c' }, CUSTOMER);
    });
  const rs = await Promise.all([call(), call(), call(), call(), call()]);
  assert.equal(executions, 1);
  assert.equal(new Set(rs.map((r) => r.result.dealId)).size, 1);
  assert.equal(rs.filter((r) => r.replayed).length, 4);
  assert.equal(env.bank.mock.stats.debits, 1);
});

test('гонка расщепления: параллельные trySettle/authorized/тик — одна выплата', async () => {
  const env = makeEnv({ bankOpts: { enforceIdempotency: false, latencyMs: 3 }, config: { requireDltAuth: true } });
  await env.service.reserve('o3', { freightRub: 100000, tariff: 'start', customerId: 'c', carrier: CARRIER_OOO }, CUSTOMER);
  await env.service.markUnloaded('o3');
  await env.service.accept('o3', { mode: 'customer' }, CUSTOMER);
  await Promise.all([
    env.service.onAuthorized({ order_id: 'o3', amount_kop: 10_000_000 }),
    env.service.onAuthorized({ order_id: 'o3', amount_kop: 10_000_000 }),
    env.service.trySettle('o3'),
    env.service.tick({ ping: false }),
  ]);
  assert.equal(env.bank.mock.stats.calls.split, 1);
  assert.equal(env.ofType('payment.settled').length, 1);
  assert.equal((await env.service.raw('o3')).status, 'settled');
});

test('отказ банка (недостаточно средств) не ретраится; новая попытка — новый ключ', async () => {
  const env = makeEnv();
  env.bank.mock.setBalance('c-poor', 1000);
  await assert.rejects(env.service.reserve('o4', { freightRub: 100000, tariff: 'start', customerId: 'c-poor' }, CUSTOMER), (e) => e.code === 'INSUFFICIENT_FUNDS');
  assert.equal(env.bank.mock.stats.calls.reserve, 1);
  let p = await env.service.raw('o4');
  assert.equal(p.status, 'failed');
  assert.equal(p.reserveAttempt, 2);
  env.bank.mock.setBalance('c-poor', 100_000_000);
  const r = await env.service.reserve('o4', {}, CUSTOMER);
  assert.equal(r.status, 'reserved');
  p = await env.service.raw('o4');
  assert.equal(p.heldKop, 10_300_000);
});
