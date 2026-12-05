// Заготовка боевого адаптера номинального счёта поверх HTTPS/JSON.
// Общая часть: Bearer-токен из env, заголовок Idempotency-Key, таймаут через AbortController,
// маппинг HTTP-ошибок в BankError (5xx → API_DOWN, 429 → RATE_LIMITED, таймаут → TIMEOUT, 4xx → DECLINED).
// ВНИМАНИЕ: пути и форма тел запросов в tbank.mjs / tochka.mjs — НЕ сверены с документацией банков,
// это каркас под интеграцию (см. docs/EXTERNAL.md). Включается только при наличии токена.
import { BankError } from './bank.mjs';

export function createHttpBank({ name, title, baseUrl, token, timeoutMs = 15000, fetchImpl = globalThis.fetch, routes, mapResult }) {
  if (!token) throw new BankError('NOT_CONFIGURED', `${title}: не задан токен API`);
  if (!baseUrl) throw new BankError('NOT_CONFIGURED', `${title}: не задан базовый URL API`);

  async function request(method, path, body, idempotencyKey) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const started = Date.now();
    let res;
    try {
      res = await fetchImpl(new URL(path, baseUrl), {
        method,
        signal: ac.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      if (e.name === 'AbortError') throw new BankError('TIMEOUT', `${title}: таймаут ${timeoutMs} мс`);
      throw new BankError('API_DOWN', `${title}: сеть недоступна (${e.code || e.message})`);
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try { json = await res.json(); } catch { /* пустое тело */ }
    if (res.status >= 500) throw new BankError('API_DOWN', `${title}: HTTP ${res.status}`);
    if (res.status === 429) throw new BankError('RATE_LIMITED', `${title}: HTTP 429`);
    if (res.status === 408) throw new BankError('TIMEOUT', `${title}: HTTP 408`);
    if (res.status === 409) throw new BankError('IDEMPOTENCY_CONFLICT', `${title}: конфликт ключа идемпотентности`);
    if (res.status === 404) throw new BankError('NOT_FOUND', `${title}: не найдено`);
    if (res.status >= 400) {
      const msg = json?.message || json?.error || `HTTP ${res.status}`;
      const code = /insufficient|недостаточно/i.test(msg) ? 'INSUFFICIENT_FUNDS' : /recipient|получател|account/i.test(msg) ? 'INVALID_RECIPIENT' : 'DECLINED';
      throw new BankError(code, `${title}: ${msg}`);
    }
    return { json: json ?? {}, latencyMs: Date.now() - started };
  }

  const run = async (op, args) => {
    const r = routes[op](args);
    const { json, latencyMs } = await request(r.method, r.path, r.body, args?.idempotencyKey);
    return mapResult ? mapResult(op, json, args, latencyMs) : json;
  };

  return {
    name,
    mode: 'live',
    title,
    ping: () => run('ping', {}),
    reserve: (a) => run('reserve', a),
    confirm: (a) => run('confirm', a),
    split: (a) => run('split', a),
    refund: (a) => run('refund', a),
    findOperation: async (idempotencyKey) => {
      try { return await run('findOperation', { idempotencyKey }); } catch (e) { if (e.code === 'NOT_FOUND') return null; throw e; }
    },
    getStatement: (a = {}) => run('getStatement', a),
  };
}
