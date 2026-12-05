import test from 'node:test';
import assert from 'node:assert/strict';
import { calcDemurrage, roundMinutes, amountKopecks, accrualDelta } from '../../src/modules/driver/lib/demurrage.mjs';
import { checkTransition, availableActions, normalizeStatus } from '../../src/modules/driver/lib/status.mjs';

test('порог: ровно 4 ч — 0 ₽, 4 ч 1 мин — первый шаг 15 мин', () => {
  assert.equal(calcDemurrage([{ zone: 'loading', minutes: 240 }]).amountKop, 0);
  const r = calcDemurrage([{ zone: 'loading', minutes: 241 }], { ratePerHourRub: 1000 });
  assert.equal(r.billableMinutes, 15);
  assert.equal(r.amountKop, 25000); // 15 мин × 1000 ₽/ч = 250 ₽
});

test('округление шагами: ceil / floor / nearest', () => {
  assert.equal(roundMinutes(0, 15), 0);
  assert.equal(roundMinutes(15, 15), 15);
  assert.equal(roundMinutes(16, 15), 30);
  assert.equal(roundMinutes(16, 15, 'floor'), 15);
  assert.equal(roundMinutes(22, 15, 'nearest'), 15);
  assert.equal(roundMinutes(23, 15, 'nearest'), 30);
  assert.equal(roundMinutes(7.2, 1), 8);
});

test('копейки: нецелая сумма округляется до копейки', () => {
  assert.equal(amountKopecks(7, 1000), 11667); // 116,666… ₽ → 116,67 ₽
  assert.equal(amountKopecks(60, 1250), 125000);
});

test('норматив на каждую точку (по умолчанию) против общего на рейс', () => {
  const dwells = [{ zone: 'loading', minutes: 300 }, { zone: 'unloading', minutes: 200 }];
  const perZone = calcDemurrage(dwells, { ratePerHourRub: 1200 });
  assert.equal(perZone.billableMinutes, 60); // 300−240, выгрузка в нормативе
  assert.equal(perZone.amountKop, 120000);
  const perTrip = calcDemurrage(dwells, { ratePerHourRub: 1200, scope: 'per_trip' });
  assert.equal(perTrip.billableMinutes, 270); // 500−240 = 260 → 270
  assert.equal(perTrip.amountKop, 540000);
});

test('конфиг норматива: 2 ч', () => {
  assert.equal(calcDemurrage([{ zone: 'loading', minutes: 150 }], { normMinutes: 120, roundStepMinutes: 30 }).billableMinutes, 30);
});

test('дельта начисления: повтор не удваивает, позднее уточнение даёт корректировку', () => {
  const first = calcDemurrage([{ zone: 'loading', minutes: 300 }]);
  assert.deepEqual(accrualDelta(null, first), { deltaKop: 100000, deltaMinutes: 60, changed: true });
  assert.equal(accrualDelta(first, first).changed, false);
  const less = calcDemurrage([{ zone: 'loading', minutes: 280 }]);
  assert.equal(accrualDelta(first, less).deltaKop, -25000); // 40 мин → 45 мин против 60
});

test('переходы статусов: допустимая цепочка водителя', () => {
  let o = { status: 'assigned', acceptedAt: null };
  assert.deepEqual(availableActions(o), ['accept']);
  assert.equal(checkTransition(o, 'arrive_loading').code, 'not_accepted');
  assert.equal(checkTransition(o, 'accept').ok, true);
  o = { ...o, acceptedAt: 1 };
  assert.deepEqual(availableActions(o), ['arrive_loading']);
  assert.equal(checkTransition(o, 'depart').code, 'invalid_transition');
  o = { ...o, status: 'loading' };
  assert.equal(checkTransition(o, 'depart').to, 'in_transit');
  assert.equal(checkTransition(o, 'unload').code, 'invalid_transition');
  o = { ...o, status: 'in_transit' };
  assert.equal(checkTransition(o, 'unload').to, 'unloaded');
});

test('переходы: повтор уже выполненного — already_done, закрытый рейс — closed, неизвестное — ошибка', () => {
  assert.equal(checkTransition({ status: 'in_transit', acceptedAt: 1 }, 'arrive_loading').code, 'already_done');
  assert.equal(checkTransition({ status: 'loading', acceptedAt: 1 }, 'accept').code, 'already_done');
  assert.equal(checkTransition({ status: 'dispute', acceptedAt: 1 }, 'unload').code, 'closed');
  assert.equal(checkTransition({ status: 'created' }, 'accept').code, 'invalid_transition');
  assert.equal(checkTransition({ status: 'cancelled' }, 'accept').code, 'closed');
  assert.equal(checkTransition({ status: 'assigned' }, 'fly').code, 'unknown_action');
});

test('принять из «Резерв денег» — переход в «Водитель назначен» (автомат ядра: carrier)', () => {
  const r = checkTransition({ status: 'reserved', acceptedAt: null }, 'accept');
  assert.deepEqual(r, { ok: true, to: 'assigned', setAccepted: true });
  assert.deepEqual(availableActions({ status: 'reserved' }), ['accept']);
  assert.equal(checkTransition({ status: 'reserved' }, 'arrive_loading').code, 'invalid_transition');
});

test('статусы понимают и коды, и русские метки контракта', () => {
  assert.equal(normalizeStatus('В пути'), 'in_transit');
  assert.equal(normalizeStatus('loading'), 'loading');
  assert.equal(checkTransition({ status: 'На погрузке', acceptedAt: 1 }, 'depart').ok, true);
});
