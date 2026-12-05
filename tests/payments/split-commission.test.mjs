import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeReserve, computeSettlement, computeTotal, settlementLegs } from '../../src/modules/payments/lib/calc.mjs';
import { TARIFFS, createCommissionSource, effectiveCommissionBp } from '../../src/modules/payments/lib/tariffs.mjs';
import { bpOf, rubToKop } from '../../src/modules/payments/lib/money.mjs';
import { computePenalty } from '../../src/modules/payments/lib/penalties.mjs';
import { makeEnv, toUnloaded, CUSTOMER, ADMIN, CARRIER_OOO, CARRIER_IP } from './helpers.mjs';

test('тарифы: Старт 3% без абонплаты, Бизнес 1,5% + 39 000 ₽, Корп 1% + 79 000 ₽', () => {
  assert.equal(TARIFFS.start.commissionBp, 300);
  assert.equal(TARIFFS.start.monthlyFeeKop, 0);
  assert.equal(TARIFFS.business.commissionBp, 150);
  assert.equal(TARIFFS.business.monthlyFeeKop, 3_900_000);
  assert.equal(TARIFFS.corp.commissionBp, 100);
  assert.equal(TARIFFS.corp.monthlyFeeKop, 7_900_000);
});

for (const [code, bp, expectKop] of [['start', 300, 300_000], ['business', 150, 150_000], ['corp', 100, 100_000]]) {
  test(`расщепление по тарифу ${code}: 100 000 ₽ фрахта → комиссия ${expectKop / 100} ₽, перевозчику весь фрахт`, async () => {
    const env = makeEnv();
    await toUnloaded(env, 'o-' + code, { tariff: code });
    await env.service.accept('o-' + code, {}, CUSTOMER);
    const p = await env.service.raw('o-' + code);
    assert.equal(p.status, 'settled');
    assert.equal(p.settlement.commissionBp, bp);
    assert.equal(p.settlement.commissionKop, expectKop);
    assert.equal(p.settlement.carrierKop, 10_000_000);
    assert.equal(p.settlement.refundKop, 0);
    const legs = await env.repo.listLegs('o-' + code);
    const byKind = Object.fromEntries(legs.map((l) => [l.kind, l.amountKop]));
    assert.deepEqual(byKind, { reserve: 10_000_000 + expectKop, carrier: 10_000_000, platform: expectKop });
    assert.equal(legs.find((l) => l.kind === 'platform').recipient.legalForm, 'OOO');
    const ev = env.ofType('payment.settled')[0].payload;
    assert.equal(ev.commissionKop, expectKop);
    assert.equal(ev.carrierKop, 10_000_000);
  });
}

test('комиссия: округление half-up до копейки и граничные значения', () => {
  assert.equal(bpOf(1, 300), 0); // 0,03 коп → 0
  assert.equal(bpOf(17, 300), 1); // 0,51 коп → 1
  assert.equal(bpOf(50, 100), 1); // ровно 0,5 коп → вверх
  assert.equal(bpOf(49, 100), 0);
  assert.equal(bpOf(33_333, 150), 500); // 499,995 → 500
  assert.equal(bpOf(0, 300), 0);
  assert.equal(bpOf(1_000_000_000_000, 300), 30_000_000_000); // 10 млрд ₽ — без потери точности
  assert.throws(() => bpOf(100, 10001), /диапазон/);
  assert.equal(rubToKop('1 234,56'), 123456);
  assert.equal(rubToKop(0.1), 10);
  assert.throws(() => rubToKop('-5'));
  assert.throws(() => rubToKop('1.005'));
});

test('резерв = 100% фрахта + комиссия; минимальный фрахт 1 коп', () => {
  assert.deepEqual(computeReserve({ freightKop: 10_000_000, commissionBp: 300 }), { freightKop: 10_000_000, commissionBp: 300, commissionKop: 300_000, holdKop: 10_300_000 });
  assert.equal(computeReserve({ freightKop: 1, commissionBp: 300 }).holdKop, 1);
  assert.throws(() => computeReserve({ freightKop: 0, commissionBp: 300 }), /больше нуля/);
});

test('итог = фрахт + простой − штраф; штраф больше итога → ошибка (как в DLT-контракте)', () => {
  assert.equal(computeTotal({ freightKop: 100, demurrageKop: 50, penaltyKop: 30 }).totalKop, 120);
  assert.equal(computeTotal({ freightKop: 100, demurrageKop: 0, penaltyKop: 100 }).totalKop, 0);
  assert.throws(() => computeTotal({ freightKop: 100, demurrageKop: 0, penaltyKop: 101 }), (e) => e.code === 'PENALTY_EXCEEDS_AMOUNT');
});

test('простой сверх резерва → доначисление; штраф → возврат остатка заказчику; сумма ног = списанному', () => {
  const up = computeSettlement({ freightKop: 10_000_000, demurrageKop: 600_000, penaltyKop: 0, commissionBp: 300, heldKop: 10_300_000 });
  assert.equal(up.totalKop, 10_600_000);
  assert.equal(up.commissionKop, 318_000);
  assert.equal(up.topUpKop, 618_000);
  assert.equal(up.refundKop, 0);
  const down = computeSettlement({ freightKop: 10_000_000, demurrageKop: 0, penaltyKop: 200_000, commissionBp: 300, heldKop: 10_300_000 });
  assert.equal(down.carrierKop, 9_800_000);
  assert.equal(down.commissionKop, 294_000);
  assert.equal(down.refundKop, 206_000);
  for (const s of [up, down]) assert.equal(s.carrierKop + s.commissionKop + s.refundKop, s.heldKop + s.topUpKop);
  const legs = settlementLegs(down, { carrier: { a: 1 }, platform: { b: 1 }, payer: { c: 1 } });
  assert.deepEqual(legs.map((l) => l.kind), ['carrier', 'platform', 'refund']);
});

test('инвариант ног на переборе сумм и ставок', () => {
  for (const bp of [0, 100, 150, 300]) {
    for (const freight of [1, 99, 101, 12_345, 10_000_000, 987_654_321]) {
      for (const dem of [0, 1, 55_555]) {
        const held = computeReserve({ freightKop: freight, commissionBp: bp }).holdKop;
        const pen = Math.floor((freight + dem) / 3);
        const s = computeSettlement({ freightKop: freight, demurrageKop: dem, penaltyKop: pen, commissionBp: bp, heldKop: held });
        assert.equal(s.carrierKop + s.commissionKop + s.refundKop, held + s.topUpKop);
        assert.ok(s.refundKop >= 0 && s.topUpKop >= 0);
      }
    }
  }
});

test('сквозной сценарий: простой из события driver + штраф по справочнику → расщепление с доначислением', async () => {
  const env = makeEnv();
  await env.service.reserve('o-d', { freightRub: 100000, tariff: 'start', customerId: 'c1', carrier: CARRIER_IP }, CUSTOMER);
  // простой: 2 события по геозонам, одно повторно (дубль не удваивает)
  await env.service.onDemurrage({ order_id: 'o-d', zone: 'loading', billable_minutes: 120, amount_kop: 200_000 });
  await env.service.onDemurrage({ order_id: 'o-d', zone: 'loading', billable_minutes: 120, amount_kop: 200_000 });
  await env.service.onDemurrage({ orderId: 'o-d', accrualId: 'acc-unl', minutes: 360 }); // по ставке 1000 ₽/ч = 6000 ₽
  await env.service.addPenalty('o-d', { ruleCode: 'docs_late' }, ADMIN); // 2 000 ₽
  await env.service.markUnloaded('o-d');
  await env.service.accept('o-d', {}, CUSTOMER);
  const p = await env.service.raw('o-d');
  assert.equal(p.demurrageKop, 800_000);
  assert.equal(p.penaltyKop, 200_000);
  assert.equal(p.status, 'settled');
  assert.equal(p.settlement.totalKop, 10_600_000);
  assert.equal(p.settlement.commissionKop, 318_000);
  assert.equal(p.settlement.topUpKop, 618_000);
  assert.equal(env.bank.mock.stats.debits, 2); // резерв + доначисление
  assert.equal(env.bank.mock.stats.paidOutKop, 10_600_000 + 318_000);
});

test('штраф: правила справочника и запрет штрафа больше итога', async () => {
  assert.equal(computePenalty('seal_broken', { freightKop: 10_000_000 }).amountKop, 500_000);
  assert.equal(computePenalty('late_loading', { freightKop: 10_000_000, hours: 3 }).amountKop, 150_000);
  assert.equal(computePenalty('late_loading', { freightKop: 1_000_000, hours: 100 }).amountKop, 100_000); // кэп 10%
  assert.throws(() => computePenalty('nope', { freightKop: 1 }), (e) => e.code === 'UNKNOWN_PENALTY_RULE');
  const env = makeEnv();
  await env.service.reserve('o-p', { freightRub: 1000, tariff: 'start', customerId: 'c' }, CUSTOMER);
  await assert.rejects(env.service.addPenalty('o-p', { ruleCode: 'route_deviation' }, ADMIN), (e) => e.code === 'PENALTY_EXCEEDS_AMOUNT');
});

test('комиссия из pricing, если модуль доступен; некорректный ответ → локальный справочник', async () => {
  const good = createCommissionSource({ pricing: { getTariff: async () => ({ commissionBp: 250, monthlyFeeKop: 0 }) } });
  assert.deepEqual(await good.resolve('start'), { code: 'start', title: 'Старт', commissionBp: 250, monthlyFeeKop: 0, source: 'pricing' });
  const bad = createCommissionSource({ pricing: { getTariff: async () => ({ commissionBp: 'x' }) } });
  assert.equal((await bad.resolve('Бизнес')).commissionBp, 150);
  assert.equal((await bad.resolve('Бизнес')).source, 'local');
  const broken = createCommissionSource({ pricing: { getTariff: async () => { throw new Error('down'); } } });
  assert.equal((await broken.resolve('corp')).commissionBp, 100);
  await assert.rejects(good.resolve('vip'), (e) => e.code === 'UNKNOWN_TARIFF');
});

test('fallback → эффективная комиссия 0% через ту же функцию', () => {
  assert.equal(effectiveCommissionBp(300, { fallbackActive: true }), 0);
  assert.equal(effectiveCommissionBp(150, { fallbackActive: false }), 150);
});
