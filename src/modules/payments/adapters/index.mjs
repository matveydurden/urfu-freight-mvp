// Выбор адаптера банка по env: PAYMENTS_BANK=mock|tbank|tochka (по умолчанию mock).
// Боевой режим включается только при наличии токена; без токена — мок с предупреждением в лог.
import { createMockBank } from './mock.mjs';
import { createTbankAdapter } from './tbank.mjs';
import { createTochkaAdapter } from './tochka.mjs';

export function createBankAdapter(env = {}, { log, now } = {}) {
  const want = String(env.PAYMENTS_BANK || 'mock').toLowerCase();
  if (want === 'tbank' && env.TBANK_NOMINAL_TOKEN) return createTbankAdapter(env);
  if (want === 'tochka' && env.TOCHKA_API_TOKEN) return createTochkaAdapter(env);
  if (want !== 'mock') log?.warn(`payments: PAYMENTS_BANK=${want}, но токен не задан — используется мок банка`);
  return createMockBank({ now, latencyMs: Number(env.PAYMENTS_MOCK_LATENCY_MS || 40) });
}
