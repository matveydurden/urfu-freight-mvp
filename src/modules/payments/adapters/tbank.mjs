// Т-Банк, номинальный счёт / «Безопасная сделка». Заготовка: пути — плейсхолдеры, сверить с документацией
// банка при подключении (договор номинального счёта, доступ к API выдаёт банк). Env: TBANK_NOMINAL_TOKEN,
// TBANK_API_URL, TBANK_NOMINAL_ACCOUNT.
import { createHttpBank } from './http-bank.mjs';

export function createTbankAdapter(env, opts = {}) {
  const account = env.TBANK_NOMINAL_ACCOUNT || '';
  return createHttpBank({
    name: 'tbank',
    title: 'Т-Банк (номинальный счёт)',
    baseUrl: env.TBANK_API_URL || 'https://business.tbank.ru/openapi/', // TODO: уточнить базовый URL
    token: env.TBANK_NOMINAL_TOKEN,
    timeoutMs: Number(env.PAYMENTS_BANK_TIMEOUT_MS || 15000),
    fetchImpl: opts.fetchImpl,
    routes: {
      // TODO: все пути ниже — каркас, не проверены по документации Т-Банка.
      ping: () => ({ method: 'GET', path: 'api/v1/nominal-accounts/' + account + '/balance' }),
      reserve: (a) => ({ method: 'POST', path: 'api/v1/nominal-accounts/' + account + '/deals', body: { externalId: a.orderId, dealId: a.dealId || undefined, payerId: a.payerId, amount: a.amountKop / 100 } }),
      confirm: (a) => ({ method: 'POST', path: `api/v1/nominal-accounts/${account}/deals/${a.dealId}/confirm` }),
      split: (a) => ({ method: 'POST', path: `api/v1/nominal-accounts/${account}/deals/${a.dealId}/payouts`, body: { recipients: a.legs.map((l) => ({ type: l.kind, amount: l.amountKop / 100, inn: l.recipient?.inn, account: l.recipient?.account, bik: l.recipient?.bik })) } }),
      refund: (a) => ({ method: 'POST', path: `api/v1/nominal-accounts/${account}/deals/${a.dealId}/refund`, body: { amount: a.amountKop / 100 } }),
      findOperation: (a) => ({ method: 'GET', path: `api/v1/nominal-accounts/${account}/operations?idempotencyKey=${encodeURIComponent(a.idempotencyKey)}` }),
      getStatement: (a) => ({ method: 'GET', path: `api/v1/nominal-accounts/${account}/statement?from=${a.from || ''}&to=${a.to || ''}` }),
    },
  });
}
