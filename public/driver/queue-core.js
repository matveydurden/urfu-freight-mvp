// Чистая логика офлайн-очереди водителя. Без IndexedDB, fetch и DOM — только данные,
// поэтому один и тот же файл работает в браузере, в service worker и в node:test.
//
// Элемент очереди:
//   { id (client_event_id, uuid), seq (порядковый номер на устройстве), kind ('status'|'photo'|'gps'|'note'),
//     orderId, payload, capturedAt (мс — момент нажатия/съёмки/замера, НЕ момент отправки),
//     state ('pending'|'sending'|'failed'|'rejected'|'done'), attempts, nextAttemptAt, lastError, sizeBytes }

export const QUEUE_DEFAULTS = Object.freeze({
  maxBatchItems: 50,
  maxBatchBytes: 3 * 1024 * 1024, // запас под лимит тела запроса 5 МБ (base64 фото +33 %)
  baseBackoffMs: 2000,
  maxBackoffMs: 5 * 60 * 1000,
  staleSendingMs: 60 * 1000,
  keepDoneMs: 24 * 60 * 60 * 1000,
});

const ACTIVE = new Set(['pending', 'failed']);

export function createItem({ id, seq, kind, orderId, payload, capturedAt, sizeBytes = 0 }) {
  if (!id) throw new Error('client_event_id обязателен');
  if (!kind) throw new Error('kind обязателен');
  return {
    id,
    seq: Number(seq) || 0,
    kind,
    orderId: orderId ?? null,
    payload: payload ?? {},
    capturedAt: Number(capturedAt) || 0,
    state: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    sizeBytes,
  };
}

/** Добавить элемент; повторный id не дублирует. */
export function enqueue(items, item) {
  if (items.some((x) => x.id === item.id)) return items;
  return [...items, item];
}

/** Элементы в состоянии sending дольше staleMs (страницу закрыли посреди отправки) — снова в pending. */
export function recoverStale(items, now, staleMs = QUEUE_DEFAULTS.staleSendingMs) {
  return items.map((x) => (x.state === 'sending' && now - (x.sendingSince || 0) > staleMs ? { ...x, state: 'pending' } : x));
}

/**
 * Выбор пачки к отправке.
 * Порядок — по seq. Статусы одного рейса строго последовательны: если более ранний статус рейса
 * ещё не доставлен (ждёт повтора или уже в полёте), следующие статусы этого рейса не берутся.
 * Отклонённый сервером статус следующие не блокирует — сервер сам проверит допустимость перехода.
 */
export function pickBatch(items, now, opts = {}) {
  const o = { ...QUEUE_DEFAULTS, ...opts };
  const sorted = [...items].sort((a, b) => a.seq - b.seq);
  const blockedOrders = new Set();
  const batch = [];
  let bytes = 0;
  for (const x of sorted) {
    const isStatus = x.kind === 'status';
    const key = String(x.orderId);
    if (isStatus && blockedOrders.has(key)) continue;
    const eligible = ACTIVE.has(x.state) && (x.nextAttemptAt || 0) <= now;
    if (!eligible) {
      if (isStatus && (ACTIVE.has(x.state) || x.state === 'sending')) blockedOrders.add(key);
      continue;
    }
    const size = x.sizeBytes || 0;
    if (batch.length >= o.maxBatchItems) break;
    if (batch.length > 0 && bytes + size > o.maxBatchBytes) {
      if (isStatus) blockedOrders.add(key);
      continue;
    }
    batch.push(x);
    bytes += size;
  }
  return batch;
}

export function markSending(items, ids, now) {
  const set = new Set(ids);
  return items.map((x) => (set.has(x.id) ? { ...x, state: 'sending', sendingSince: now } : x));
}

/**
 * Классификация ответа сервера на один элемент.
 * status 0 — нет сети/таймаут. Возвращает 'ok' | 'duplicate' | 'rejected' | 'retry' | 'auth'.
 */
export function classifyResponse(httpStatus, body = {}) {
  if (!httpStatus) return 'retry';
  if (httpStatus >= 200 && httpStatus < 300) {
    if (body.result === 'duplicate' || body.duplicate) return 'duplicate';
    if (body.result === 'rejected') return 'rejected';
    if (body.result === 'retry') return 'retry';
    return 'ok';
  }
  if (httpStatus === 409 && (body.code === 'already_done' || body.code === 'duplicate')) return 'duplicate';
  if (httpStatus === 401) return 'auth';
  if (httpStatus === 408 || httpStatus === 425 || httpStatus === 429 || httpStatus >= 500) return 'retry';
  return 'rejected'; // 400/403/404/409/413/422 — повтор того же запроса не поможет
}

export function backoffMs(attempts, opts = {}, rand = () => 0.5) {
  const o = { ...QUEUE_DEFAULTS, ...opts };
  const exp = Math.min(o.maxBackoffMs, o.baseBackoffMs * 2 ** Math.max(0, attempts - 1));
  // ±20 % разброса, чтобы сотня телефонов не ломилась одновременно после восстановления сети
  return Math.round(exp * (0.8 + 0.4 * rand()));
}

/** Применить результат отправки к элементу. */
export function applyResult(items, id, result, now, info = {}, opts = {}, rand) {
  return items.map((x) => {
    if (x.id !== id) return x;
    switch (result) {
      case 'ok':
      case 'duplicate':
        return { ...x, state: 'done', doneAt: now, lastError: null, serverResult: info.serverResult ?? result };
      case 'rejected':
        return { ...x, state: 'rejected', lastError: info.error || 'Отклонено сервером', doneAt: now };
      case 'auth':
        // не теряем и не тратим попытки: ждём повторного входа
        return { ...x, state: 'pending', lastError: info.error || 'Нужно войти заново', nextAttemptAt: 0 };
      case 'retry':
      default: {
        const attempts = x.attempts + 1;
        return { ...x, state: 'failed', attempts, lastError: info.error || 'Нет связи', nextAttemptAt: now + backoffMs(attempts, opts, rand) };
      }
    }
  });
}

/** Сброс задержек: связь появилась — пробуем сразу, не дожидаясь бэкоффа. */
export function retryNow(items) {
  return items.map((x) => (x.state === 'failed' ? { ...x, nextAttemptAt: 0 } : x));
}

export function prune(items, now, keepDoneMs = QUEUE_DEFAULTS.keepDoneMs) {
  return items.filter((x) => !(x.state === 'done' && now - (x.doneAt || 0) > keepDoneMs));
}

export function dismissRejected(items, id) {
  return items.filter((x) => !(x.id === id && x.state === 'rejected'));
}

export function stats(items) {
  const s = { pending: 0, sending: 0, failed: 0, rejected: 0, done: 0, queued: 0, photos: 0, bytes: 0 };
  for (const x of items) {
    s[x.state] = (s[x.state] || 0) + 1;
    if (x.state === 'pending' || x.state === 'sending' || x.state === 'failed') {
      s.queued += 1;
      s.bytes += x.sizeBytes || 0;
      if (x.kind === 'photo') s.photos += 1;
    }
  }
  return s;
}

/**
 * Состояние индикатора синхронизации:
 * 'offline' — нет сети; 'syncing' — идёт отправка; 'queued' — есть очередь, ждём; 'error' — есть отклонённые;
 * 'synced' — всё доставлено.
 */
export function syncState(s, { online, syncing, authRequired } = {}) {
  if (authRequired) return 'auth';
  if (!online) return 'offline';
  if (syncing) return 'syncing';
  if (s.queued > 0) return 'queued';
  if (s.rejected > 0) return 'error';
  return 'synced';
}

export const SYNC_LABELS = Object.freeze({
  offline: 'Нет сети — сохраняем на телефоне',
  syncing: 'Отправляем…',
  queued: 'Ждёт отправки',
  error: 'Есть отклонённые события',
  synced: 'Всё отправлено',
  auth: 'Нужно войти заново',
});
