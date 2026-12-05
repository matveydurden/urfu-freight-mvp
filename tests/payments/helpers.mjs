// Общие фикстуры тестов модуля payments (файл не *.test.mjs — раннер его не запускает).
import { createMemoryRepo } from '../../src/modules/payments/repo/memory.mjs';
import { createMockBank } from '../../src/modules/payments/adapters/mock.mjs';
import { createPaymentsService } from '../../src/modules/payments/service.mjs';
import { withControlKey } from '../../src/modules/payments/lib/recipient.mjs';

export const BIK = '046577964';

function innCheck(d, w) {
  return (w.reduce((a, x, i) => a + x * d[i], 0) % 11) % 10;
}
export function makeInn10(base9 = '667000001') {
  const d = base9.split('').map(Number);
  return base9 + innCheck(d, [2, 4, 10, 3, 5, 9, 4, 6, 8]);
}
export function makeInn12(base10 = '6670000012') {
  const d = base10.split('').map(Number);
  d.push(innCheck(d, [7, 2, 4, 10, 3, 5, 9, 4, 6, 8]));
  d.push(innCheck(d, [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]));
  return d.join('');
}

export const CARRIER_OOO = { legalForm: 'OOO', name: 'ООО «Уралтранс» (тест)', inn: makeInn10('667100002'), bik: BIK, account: withControlKey(BIK, '40702810000000001234') };
export const CARRIER_IP = { legalForm: 'IP', name: 'ИП Тестов (тест)', inn: makeInn12('6672000034'), bik: BIK, account: withControlKey(BIK, '40802810000000005678') };

export function makeClock(start = Date.parse('2026-12-01T09:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms), set: (v) => (t = v) };
}

export function makeEnv({ bankOpts = {}, config = {}, pricing = null } = {}) {
  const clock = makeClock();
  const repo = createMemoryRepo();
  const bank = createMockBank({ now: clock.now, latencyMs: 1, ...bankOpts });
  const emitted = [];
  const events = { emit: (type, payload) => emitted.push({ type, payload }) };
  const service = createPaymentsService({
    repo,
    bank,
    events,
    now: clock.now,
    pricing,
    sleep: async () => {},
    config: { requireDltAuth: false, waitMs: 3000, pollMs: 2, retry: { attempts: 4, baseMs: 1 }, ...config },
  });
  const ofType = (t) => emitted.filter((e) => e.type === t);
  return { clock, repo, bank, service, emitted, ofType };
}

export const ADMIN = { id: 'admin-1', role: 'admin' };
export const CUSTOMER = { id: 'cust-user-1', role: 'customer' };
export const CARRIER_USER = { id: 'carrier-user-1', role: 'carrier' };

/** Рейс до статуса «Выгружен, ждёт приёмки». */
export async function toUnloaded(env, orderId = 'ord-1', { freightRub = 100000, tariff = 'start', carrier = CARRIER_OOO } = {}) {
  await env.service.reserve(orderId, { freightRub, tariff, customerId: 'cust-1', carrier }, CUSTOMER);
  await env.service.markUnloaded(orderId, { at: new Date(env.clock.now()).toISOString() });
  return env.service.raw(orderId);
}
