import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, toUnloaded, CUSTOMER, CARRIER_USER, ADMIN, CARRIER_OOO } from './helpers.mjs';

const H = 3600_000;

test('автоакцепт через 24 ч после выгрузки: раньше — нет, после — да, повторный тик ничего не делает', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'a1');
  const p = await env.service.raw('a1');
  assert.equal(Date.parse(p.autoAcceptAt) - Date.parse(p.unloadedAt), 24 * H);
  env.clock.advance(24 * H - 60_000);
  let r = await env.service.tick({ ping: false });
  assert.deepEqual(r.autoAccepted, []);
  assert.equal((await env.service.raw('a1')).status, 'awaiting_acceptance');
  env.clock.advance(60_000);
  r = await env.service.tick({ ping: false });
  assert.deepEqual(r.autoAccepted, ['a1']);
  assert.deepEqual(r.settled, ['a1']);
  const after = await env.service.raw('a1');
  assert.equal(after.status, 'settled');
  assert.equal(after.acceptMode, 'auto');
  r = await env.service.tick({ ping: false });
  assert.deepEqual(r.autoAccepted, []);
  assert.equal(env.bank.mock.stats.calls.split, 1);
  assert.equal(env.ofType('payment.settled').length, 1);
});

test('срок автоакцепта из конфига, ограничен 24–48 ч', async () => {
  for (const [cfgH, expectH] of [[36, 36], [12, 24], [100, 48]]) {
    const env = makeEnv({ config: { autoAcceptHours: cfgH } });
    await toUnloaded(env, 'a2');
    const p = await env.service.raw('a2');
    assert.equal((Date.parse(p.autoAcceptAt) - Date.parse(p.unloadedAt)) / H, expectH);
  }
});

test('параллельные тики не принимают рейс дважды', async () => {
  const env = makeEnv({ bankOpts: { enforceIdempotency: false, latencyMs: 3 } });
  await toUnloaded(env, 'a3');
  env.clock.advance(25 * H);
  const rs = await Promise.all([env.service.tick({ ping: false }), env.service.tick({ ping: false }), env.service.tick({ ping: false })]);
  assert.equal(rs.filter((r) => r.skipped).length, 2);
  assert.equal(env.bank.mock.stats.calls.split, 1);
});

test('открытый спор блокирует автоакцепт и расщепление; событие dispute.opened', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'a4');
  const { dispute } = await env.service.openDispute('a4', { reason: 'Недовес 1,2 т по акту' }, CUSTOMER);
  assert.equal(dispute.status, 'open');
  assert.equal(env.ofType('dispute.opened').length, 1);
  assert.equal(env.ofType('dispute.opened')[0].payload.orderId, 'a4');
  env.clock.advance(72 * H);
  const r = await env.service.tick({ ping: false });
  assert.deepEqual(r.autoAccepted, []);
  assert.equal((await env.service.raw('a4')).status, 'disputed');
  await assert.rejects(env.service.accept('a4', {}, CUSTOMER), (e) => e.code === 'DISPUTE_OPEN');
  const auth = await env.service.onAuthorized({ order_id: 'a4', amount_kop: 10_000_000 });
  assert.equal(auth.settle.settled, false);
  assert.equal(env.bank.mock.stats.calls.split ?? 0, 0);
  // повторное открытие — тот же спор
  const again = await env.service.openDispute('a4', { reason: 'ещё раз' }, CARRIER_USER);
  assert.equal(again.alreadyOpen, true);
  assert.equal(env.ofType('dispute.opened').length, 1);
});

test('решение арбитра в пользу перевозчика: полный итог, комиссия по тарифу', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'd1');
  await env.service.openDispute('d1', { reason: 'Спорная задержка' }, CUSTOMER);
  const r = await env.service.resolveDispute('d1', { decision: 'carrier', comment: 'Задержка по вине склада' }, ADMIN);
  assert.equal(r.settle.settled, true);
  const p = await env.service.raw('d1');
  assert.equal(p.settlement.carrierKop, 10_000_000);
  assert.equal(p.settlement.commissionKop, 300_000);
  assert.equal(p.acceptMode, 'arbiter');
});

test('решение в пользу заказчика: полный возврат резерва, комиссия 0', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'd2');
  await env.service.openDispute('d2', { reason: 'Груз не доставлен' }, CUSTOMER);
  await env.service.resolveDispute('d2', { decision: 'customer' }, ADMIN);
  const p = await env.service.raw('d2');
  assert.equal(p.status, 'settled');
  assert.equal(p.settlement.carrierKop, 0);
  assert.equal(p.settlement.commissionKop, 0);
  assert.equal(p.settlement.refundKop, 10_300_000);
  assert.equal(env.bank.mock.stats.payouts, 0);
});

test('частичное решение: перевозчику 70 000 ₽, комиссия от 70 000, остаток заказчику', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'd3');
  await env.service.openDispute('d3', { reason: 'Повреждение части груза' }, CUSTOMER);
  await assert.rejects(env.service.resolveDispute('d3', { decision: 'partial', carrierAmountRub: 100000 }, ADMIN), (e) => e.code === 'INVALID_DECISION');
  await env.service.resolveDispute('d3', { decision: 'partial', carrierAmountRub: 70000 }, ADMIN);
  const p = await env.service.raw('d3');
  assert.equal(p.settlement.carrierKop, 7_000_000);
  assert.equal(p.settlement.commissionKop, 210_000);
  assert.equal(p.settlement.refundKop, 10_300_000 - 7_210_000);
  const audit = await env.service.listAudit({ orderId: 'd3' });
  assert.ok(audit.some((a) => a.action === 'dispute_resolved' && a.actorId === 'admin-1'));
});

test('спор после неудачного расщепления с неизвестным исходом: банк уже провёл — решение не платит второй раз', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'd4');
  // расщепление проходит в банке, но ответ теряется на всех попытках
  env.bank.mock.script('split', 'TIMEOUT_AFTER_APPLY', 'TIMEOUT_AFTER_APPLY', 'TIMEOUT_AFTER_APPLY', 'TIMEOUT_AFTER_APPLY');
  const r = await env.service.accept('d4', {}, CUSTOMER);
  assert.equal(r.settle.settled, false);
  assert.equal((await env.service.raw('d4')).status, 'accepted');
  await env.service.openDispute('d4', { reason: 'Претензия по качеству' }, CUSTOMER);
  const res = await env.service.resolveDispute('d4', { decision: 'customer' }, ADMIN);
  assert.match(res.warning, /уже провёл/);
  assert.equal(env.bank.mock.stats.applied.split, 1);
  assert.equal((await env.service.raw('d4')).status, 'settled');
});

test('DLT: сумма авторизации не совпала с ледгером — без выплаты, спор арбитру, флаг в сверке', async () => {
  const env = makeEnv({ config: { requireDltAuth: true } });
  await toUnloaded(env, 'm1');
  await env.service.accept('m1', {}, CUSTOMER);
  assert.equal((await env.service.raw('m1')).status, 'accepted'); // ждёт DLT
  const r = await env.service.onAuthorized({ order_id: 'm1', amount_kop: 9_999_999 });
  assert.equal(r.held, true);
  assert.equal(env.bank.mock.stats.calls.split ?? 0, 0);
  assert.equal((await env.service.raw('m1')).status, 'disputed');
  assert.match(env.ofType('dispute.opened')[0].payload.reason, /DLT/);
  const rep = await env.service.reconcile(ADMIN);
  assert.ok(rep.issues.some((i) => i.type === 'dlt_amount_mismatch' && i.orderId === 'm1'));
  // повторный сигнал контракта (duplicate) ничего не проводит
  await env.service.onAuthorized({ order_id: 'm1', amount_kop: 10_000_000 });
  assert.equal(env.bank.mock.stats.calls.split ?? 0, 0);
  // арбитр решает по сумме DLT (частично)
  await env.service.resolveDispute('m1', { decision: 'partial', carrierAmountKop: 9_999_999 }, ADMIN);
  const p = await env.service.raw('m1');
  assert.equal(p.status, 'settled');
  assert.equal(p.settlement.carrierKop, 9_999_999);
});

test('DLT: штраф после авторизации меняет итог — расщепление не платит неавторизованную сумму', async () => {
  const env = makeEnv({ config: { requireDltAuth: true } });
  await toUnloaded(env, 'm2');
  const ok = await env.service.onAuthorized({ order_id: 'm2', amount_kop: 10_000_000 });
  assert.equal(ok.authorized, true);
  await env.service.addPenalty('m2', { ruleCode: 'docs_late' }, ADMIN); // −2 000 ₽ после авторизации
  const r = await env.service.accept('m2', {}, CUSTOMER);
  assert.equal(r.settle.settled, false);
  assert.equal(r.settle.reason, 'auth_mismatch');
  assert.equal(env.bank.mock.stats.calls.split ?? 0, 0);
  assert.equal((await env.service.raw('m2')).status, 'disputed');
});

test('DLT: совпавшая сумма → расщепление после приёмки', async () => {
  const env = makeEnv({ config: { requireDltAuth: true } });
  await toUnloaded(env, 'm3');
  await env.service.onAuthorized({ order_id: 'm3', amount_kop: 10_000_000 });
  assert.equal((await env.service.raw('m3')).status, 'awaiting_acceptance'); // авторизация ≠ приёмка
  const r = await env.service.accept('m3', {}, CUSTOMER);
  assert.equal(r.settle.settled, true);
});

test('восстановление: платёж завис в «settling» после падения процесса — тик возвращает и проводит один раз', async () => {
  const env = makeEnv();
  await toUnloaded(env, 'm4');
  // имитация падения: статус settling, расщепление в банке не вызывалось
  await env.repo.updatePayment('m4', { status: 'settling', prevStatus: 'accepted', acceptedAt: new Date(env.clock.now()).toISOString(), updatedAt: new Date(env.clock.now()).toISOString() });
  let t = await env.service.tick({ ping: false });
  assert.deepEqual(t.recovered, []); // ещё не протухло
  env.clock.advance(16 * 60_000);
  t = await env.service.tick({ ping: false });
  assert.deepEqual(t.recovered, ['m4']);
  assert.deepEqual(t.settled, ['m4']);
  assert.equal(env.bank.mock.stats.calls.split, 1);
});

test('отмена до выезда возвращает резерв заказчику', async () => {
  const env = makeEnv();
  await env.service.reserve('c1', { freightRub: 1000, tariff: 'start', customerId: 'cust-x' }, CUSTOMER);
  const before = env.bank.mock.balanceOf('cust-x');
  const r = await env.service.cancel('c1', { reason: 'Перенос отгрузки' }, CUSTOMER);
  assert.equal(r.refundKop, 103_000);
  assert.equal(env.bank.mock.balanceOf('cust-x'), before + 103_000);
  assert.equal((await env.service.raw('c1')).status, 'cancelled');
});
