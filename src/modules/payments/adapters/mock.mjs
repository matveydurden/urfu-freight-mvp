// Мок номинального счёта с реалистичным поведением: сделки, удержание, подтверждение, расщепление,
// возврат, отказы, таймауты (в т.ч. «операция прошла, ответ потерян»), сбой API и идемпотентность по ключу.
// Сценарии сбоев задаются скриптом (детерминированно), без случайностей.
import crypto from 'node:crypto';
import { BankError } from './bank.mjs';

const wait = (ms) => new Promise((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r)));
const fp = (obj) => crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');

/**
 * @param {object} [o]
 * @param {() => number} [o.now]
 * @param {number} [o.latencyMs]                задержка ответа (по умолчанию 2 мс — реальная асинхронность)
 * @param {number} [o.defaultBalanceKop]        баланс плательщика по умолчанию
 * @param {Record<string, number>} [o.balances] балансы конкретных плательщиков
 * @param {boolean} [o.enforceIdempotency]      false — «банк без идемпотентности» (для теста, что ледгер защищает сам)
 */
export function createMockBank(o = {}) {
  const now = o.now || (() => Date.now());
  const latencyMs = o.latencyMs ?? 2;
  const enforce = o.enforceIdempotency !== false;
  const defaultBalance = o.defaultBalanceKop ?? 50_000_000_000; // 500 млн ₽
  const balances = new Map(Object.entries(o.balances || {}));
  const deals = new Map();
  const ops = new Map(); // idempotencyKey -> { fingerprint, result, op }
  const statement = [];
  const scripts = { '*': [] };
  let outage = false;
  let seq = 0;
  const stats = { calls: {}, applied: {}, debits: 0, debitedKop: 0, payouts: 0, paidOutKop: 0, refunds: 0 };

  const nextId = (p) => `${p}-${String(++seq).padStart(6, '0')}`;
  const balanceOf = (payerId) => (balances.has(payerId) ? balances.get(payerId) : defaultBalance);

  function takeScript(op) {
    const q = scripts[op]?.length ? scripts[op] : scripts['*'];
    return q.length ? q.shift() : null;
  }

  async function call(op, idempotencyKey, payload, apply) {
    stats.calls[op] = (stats.calls[op] || 0) + 1;
    await wait(latencyMs);
    if (outage) throw new BankError('API_DOWN', 'Мок: API банка недоступно (имитация сбоя)');
    const step = takeScript(op);
    if (step === 'API_DOWN') throw new BankError('API_DOWN', 'Мок: 503 Service Unavailable');
    if (step === 'RATE_LIMITED') throw new BankError('RATE_LIMITED', 'Мок: 429 Too Many Requests');
    if (step === 'TIMEOUT') throw new BankError('TIMEOUT', 'Мок: таймаут, операция не дошла до банка');
    if (step === 'DECLINED') throw new BankError('DECLINED', 'Мок: операция отклонена банком');
    if (step === 'INSUFFICIENT_FUNDS') throw new BankError('INSUFFICIENT_FUNDS', 'Мок: недостаточно средств');
    if (op === 'ping') return { ok: true, latencyMs };

    const f = fp({ op, payload });
    if (enforce && ops.has(idempotencyKey)) {
      const prev = ops.get(idempotencyKey);
      if (prev.fingerprint !== f) throw new BankError('IDEMPOTENCY_CONFLICT', 'Мок: ключ использован с другими параметрами');
      if (step === 'TIMEOUT_AFTER_APPLY') throw new BankError('TIMEOUT', 'Мок: таймаут ответа');
      return { ...prev.result, replayed: true };
    }
    const result = apply();
    if (enforce) ops.set(idempotencyKey, { fingerprint: f, result, op });
    statement.push({ ...result, type: op, idempotencyKey, at: new Date(now()).toISOString() });
    stats.applied[op] = (stats.applied[op] || 0) + 1;
    if (step === 'TIMEOUT_AFTER_APPLY') throw new BankError('TIMEOUT', 'Мок: операция проведена, но ответ не получен (таймаут)');
    return result;
  }

  const getDeal = (dealId) => {
    const d = deals.get(dealId);
    if (!d) throw new BankError('NOT_FOUND', `Мок: сделка ${dealId} не найдена`);
    return d;
  };
  const available = (d) => d.heldKop - d.paidOutKop - d.refundedKop;

  const bank = {
    name: 'mock',
    mode: 'mock',
    title: 'Мок номинального счёта',

    ping: () => call('ping', null, null, null),

    reserve: ({ idempotencyKey, orderId, payerId, amountKop, dealId = null }) =>
      call('reserve', idempotencyKey, { orderId, payerId, amountKop, dealId }, () => {
        if (!Number.isSafeInteger(amountKop) || amountKop <= 0) throw new BankError('DECLINED', 'Мок: некорректная сумма');
        const bal = balanceOf(payerId);
        if (bal < amountKop) throw new BankError('INSUFFICIENT_FUNDS', 'Мок: на счёте плательщика недостаточно средств');
        let d = dealId ? getDeal(dealId) : null;
        if (!d) {
          d = { dealId: nextId('deal'), orderId, payerId, heldKop: 0, paidOutKop: 0, refundedKop: 0, status: 'held' };
          deals.set(d.dealId, d);
        }
        if (d.status === 'closed') throw new BankError('DECLINED', 'Мок: сделка закрыта');
        balances.set(payerId, bal - amountKop);
        d.heldKop += amountKop;
        stats.debits += 1;
        stats.debitedKop += amountKop;
        return { operationId: nextId('op'), dealId: d.dealId, status: 'held', amountKop };
      }),

    confirm: ({ idempotencyKey, dealId }) =>
      call('confirm', idempotencyKey, { dealId }, () => {
        const d = getDeal(dealId);
        if (d.status === 'closed') throw new BankError('DECLINED', 'Мок: сделка закрыта');
        d.status = 'confirmed';
        return { operationId: nextId('op'), dealId, status: 'confirmed' };
      }),

    split: ({ idempotencyKey, dealId, legs }) =>
      call('split', idempotencyKey, { dealId, legs: legs.map((l) => ({ kind: l.kind, amountKop: l.amountKop, account: l.recipient?.account || null })) }, () => {
        const d = getDeal(dealId);
        if (d.status !== 'confirmed') throw new BankError('DECLINED', 'Мок: сделка не подтверждена — расщепление невозможно');
        for (const l of legs) {
          const acc = String(l.recipient?.account || '');
          if (l.kind !== 'refund' && (/^(40817|40820)/.test(acc) || !/^\d{20}$/.test(acc))) {
            throw new BankError('INVALID_RECIPIENT', 'Мок: получатель должен иметь расчётный счёт юрлица/ИП');
          }
        }
        const sum = legs.reduce((a, l) => a + l.amountKop, 0);
        if (sum > available(d)) throw new BankError('DECLINED', 'Мок: сумма расщепления больше остатка сделки');
        const out = [];
        for (const l of legs) {
          if (l.kind === 'refund') {
            balances.set(d.payerId, balanceOf(d.payerId) + l.amountKop);
            d.refundedKop += l.amountKop;
            stats.refunds += 1;
          } else {
            d.paidOutKop += l.amountKop;
            stats.payouts += 1;
            stats.paidOutKop += l.amountKop;
          }
          out.push({ kind: l.kind, amountKop: l.amountKop, operationId: nextId('op') });
        }
        if (available(d) === 0) d.status = 'closed';
        return { operationId: nextId('op'), dealId, status: 'executed', legs: out };
      }),

    refund: ({ idempotencyKey, dealId, amountKop }) =>
      call('refund', idempotencyKey, { dealId, amountKop }, () => {
        const d = getDeal(dealId);
        if (amountKop > available(d)) throw new BankError('DECLINED', 'Мок: сумма возврата больше остатка');
        balances.set(d.payerId, balanceOf(d.payerId) + amountKop);
        d.refundedKop += amountKop;
        if (available(d) === 0) d.status = 'closed';
        stats.refunds += 1;
        return { operationId: nextId('op'), dealId, status: 'refunded', amountKop };
      }),

    async findOperation(idempotencyKey) {
      await wait(latencyMs);
      if (outage) throw new BankError('API_DOWN', 'Мок: API банка недоступно');
      const r = ops.get(idempotencyKey);
      return r ? { ...r.result, type: r.op, idempotencyKey } : null;
    },

    async getStatement({ from, to } = {}) {
      await wait(latencyMs);
      if (outage) throw new BankError('API_DOWN', 'Мок: API банка недоступно');
      return statement.filter((s) => (!from || s.at >= from) && (!to || s.at <= to)).map((s) => ({ ...s }));
    },

    // --- управление моком (тесты и демо) ---
    mock: {
      script(op, ...steps) { (scripts[op] ||= []).push(...steps); },
      clearScripts() { for (const k of Object.keys(scripts)) scripts[k] = []; },
      setOutage(v) { outage = Boolean(v); },
      get outage() { return outage; },
      setBalance(payerId, kop) { balances.set(payerId, kop); },
      balanceOf,
      deal: (id) => (deals.has(id) ? { ...deals.get(id) } : null),
      deals: () => [...deals.values()].map((d) => ({ ...d })),
      stats,
      /** Тест сверки: «потерять» операцию в выписке банка или исказить сумму. */
      tamperStatement(fn) { fn(statement); },
    },
  };
  return bank;
}
