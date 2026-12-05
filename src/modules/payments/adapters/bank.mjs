// Интерфейс адаптера банка (номинальный счёт платформы, ст. 860.1 ГК РФ) и общие утилиты.
//
// BankAdapter {
//   name: string; mode: 'mock' | 'live';
//   ping() -> { ok: true, latencyMs }                                    // health-check, кидает BankError при сбое
//   reserve({ idempotencyKey, orderId, payerId, amountKop, dealId? })   // резерв (удержание) на номинальном счёте;
//       -> { operationId, dealId, status: 'held', amountKop }           //   с dealId — доначисление в ту же сделку
//   confirm({ idempotencyKey, dealId }) -> { operationId, dealId, status: 'confirmed' }  // подтверждение сделки
//   split({ idempotencyKey, dealId, legs: [{ kind, amountKop, recipient }] })            // расщепление
//       -> { operationId, dealId, status: 'executed', legs: [{ kind, amountKop, operationId }] }
//   refund({ idempotencyKey, dealId, amountKop }) -> { operationId, dealId, status: 'refunded' }  // отмена резерва
//   findOperation(idempotencyKey) -> операция | null                     // выяснить исход после таймаута
//   getStatement({ from?, to? }) -> [{ operationId, idempotencyKey, type, dealId, amountKop, at, legs? }]
// }
// Каждый вызов получает idempotencyKey; повтор с тем же ключом обязан вернуть прежний результат без
// повторного движения денег (банк гарантирует это сам, а модуль — своим ледгером).

export class BankError extends Error {
  /**
   * @param {'TIMEOUT'|'API_DOWN'|'RATE_LIMITED'|'DECLINED'|'INSUFFICIENT_FUNDS'|'INVALID_RECIPIENT'|'IDEMPOTENCY_CONFLICT'|'NOT_FOUND'|'NOT_CONFIGURED'} code
   */
  constructor(code, message, { retryable, details } = {}) {
    super(message);
    this.name = 'BankError';
    this.code = code;
    this.retryable = retryable ?? RETRYABLE.has(code);
    this.outcomeUnknown = code === 'TIMEOUT';
    this.statusCode = this.retryable ? 503 : 422;
    if (details) this.details = details;
    this.extra = { code, retryable: this.retryable };
  }
  toJSON() {
    return { code: this.code, error: this.message, retryable: this.retryable };
  }
}

export const RETRYABLE = new Set(['TIMEOUT', 'API_DOWN', 'RATE_LIMITED']);

export const BANK_ERROR_LABELS = {
  TIMEOUT: 'Таймаут ответа банка',
  API_DOWN: 'API банка недоступно',
  RATE_LIMITED: 'Банк ограничил частоту запросов',
  DECLINED: 'Банк отклонил операцию',
  INSUFFICIENT_FUNDS: 'Недостаточно средств у плательщика',
  INVALID_RECIPIENT: 'Банк отклонил реквизиты получателя',
  IDEMPOTENCY_CONFLICT: 'Ключ идемпотентности уже использован с другими параметрами',
  NOT_FOUND: 'Операция/сделка не найдена в банке',
  NOT_CONFIGURED: 'Банк не настроен',
};

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Повтор только для сетевых/временных ошибок (таймаут, 5xx, 429) с тем же ключом идемпотентности.
 * Бизнес-отказы (недостаточно средств, отказ, неверный получатель) не повторяются.
 */
export async function withRetry(fn, { attempts = 4, baseMs = 300, maxMs = 5000, sleep = defaultSleep, onError } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (e) {
      lastErr = e;
      const retryable = e instanceof BankError ? e.retryable : false;
      await onError?.(e, i, retryable);
      if (!retryable || i === attempts - 1) throw e;
      await sleep(Math.min(maxMs, baseMs * 2 ** i));
    }
  }
  throw lastErr;
}
