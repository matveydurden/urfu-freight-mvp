// Банк «Точка», номинальный счёт (API сделок с бенефициарами). Заготовка: пути — плейсхолдеры, сверить с
// документацией Точки при подключении. Env: TOCHKA_API_TOKEN, TOCHKA_API_URL, TOCHKA_NOMINAL_ACCOUNT.
import { createHttpBank } from './http-bank.mjs';

export function createTochkaAdapter(env, opts = {}) {
  const account = env.TOCHKA_NOMINAL_ACCOUNT || '';
  return createHttpBank({
    name: 'tochka',
    title: 'Точка (номинальный счёт)',
    baseUrl: env.TOCHKA_API_URL || 'https://enter.tochka.com/', // TODO: уточнить базовый URL и версию API
    token: env.TOCHKA_API_TOKEN,
    timeoutMs: Number(env.PAYMENTS_BANK_TIMEOUT_MS || 15000),
    fetchImpl: opts.fetchImpl,
    routes: {
      // TODO: все пути ниже — каркас, не проверены по документации Точки.
      ping: () => ({ method: 'GET', path: `nominal/v1/accounts/${account}` }),
      reserve: (a) => ({ method: 'POST', path: 'nominal/v1/deals', body: { account, external_id: a.orderId, deal_id: a.dealId || undefined, payer_id: a.payerId, amount: a.amountKop / 100 } }),
      confirm: (a) => ({ method: 'POST', path: `nominal/v1/deals/${a.dealId}/confirm` }),
      split: (a) => ({ method: 'POST', path: `nominal/v1/deals/${a.dealId}/execute`, body: { recipients: a.legs.map((l) => ({ kind: l.kind, amount: l.amountKop / 100, inn: l.recipient?.inn, account: l.recipient?.account, bik: l.recipient?.bik })) } }),
      refund: (a) => ({ method: 'POST', path: `nominal/v1/deals/${a.dealId}/refund`, body: { amount: a.amountKop / 100 } }),
      findOperation: (a) => ({ method: 'GET', path: `nominal/v1/operations/by-key/${encodeURIComponent(a.idempotencyKey)}` }),
      getStatement: (a) => ({ method: 'GET', path: `nominal/v1/accounts/${account}/statement?from=${a.from || ''}&to=${a.to || ''}` }),
    },
  });
}
