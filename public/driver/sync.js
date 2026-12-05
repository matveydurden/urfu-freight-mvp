// Доотправка офлайн-очереди: общий код страницы и service worker (Background Sync).
// Решения о том, что слать и как трактовать ответы, — в чистом модуле queue-core.js.
import { queueStore, blobStore } from './store.js';
import { recoverStale, pickBatch, markSending, applyResult, classifyResponse, prune, stats } from './queue-core.js';

export const SYNC_URL = '/api/driver/sync';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]+,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function toWire(item) {
  const base = { id: item.id, kind: item.kind, orderId: item.orderId, capturedAt: item.capturedAt, payload: { ...item.payload } };
  if (item.kind === 'photo') {
    const rec = await blobStore.get(item.id);
    if (!rec?.blob) return { ...base, missing: true };
    base.payload.data_base64 = await blobToBase64(rec.blob);
  }
  return base;
}

/** Записать изменённые элементы; удалить — только те, что были в снимке before и исчезли (prune).
 *  Элементы, добавленные в очередь во время отправки, не трогаются. */
async function persistDiff(before, after, { allowRemove = true } = {}) {
  const prev = new Map(before.map((x) => [x.id, x]));
  const changed = after.filter((x) => prev.get(x.id) !== x);
  const keep = new Set(after.map((x) => x.id));
  const removed = allowRemove ? before.filter((x) => !keep.has(x.id)).map((x) => x.id) : [];
  if (changed.length) await queueStore.putMany(changed);
  if (removed.length) await queueStore.remove(removed);
}

let soloMode = false; // после 413 шлём по одному

/**
 * Один проход доотправки (несколько пачек подряд, пока есть что слать).
 * Возвращает { sent, stats, authRequired, error }.
 */
export async function flushQueue({ fetchImpl = fetch, now = () => Date.now(), maxRounds = 8, onProgress } = {}) {
  const run = async () => {
    let sent = 0;
    let authRequired = false;
    let lastError = null;
    for (let round = 0; round < maxRounds; round++) {
      const before = await queueStore.all();
      let items = prune(recoverStale(before, now()), now());
      const batch = pickBatch(items, now(), soloMode ? { maxBatchItems: 1 } : {});
      if (!batch.length) { await persistDiff(before, items); break; }
      items = markSending(items, batch.map((x) => x.id), now());
      await persistDiff(before, items);
      onProgress?.(stats(items));
      const wire = await Promise.all(batch.map(toWire));
      const missing = wire.filter((w) => w.missing);
      for (const m of missing) items = applyResult(items, m.id, 'rejected', now(), { error: 'Файл фото потерян на устройстве' });
      const toSend = wire.filter((w) => !w.missing);
      let res = null;
      let body = null;
      try {
        res = await fetchImpl(SYNC_URL, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: toSend }) });
        body = await res.json().catch(() => ({}));
      } catch (e) {
        lastError = 'Нет связи с сервером';
      }
      if (!res) {
        for (const w of toSend) items = applyResult(items, w.id, 'retry', now(), { error: lastError });
      } else if (res.status === 413 && toSend.length > 1) {
        soloMode = true;
        for (const w of toSend) items = applyResult(items, w.id, 'retry', now(), { error: 'Пакет слишком большой — отправим по одному' });
        items = items.map((x) => (toSend.some((w) => w.id === x.id) ? { ...x, nextAttemptAt: 0 } : x));
      } else if (!res.ok) {
        const kind = classifyResponse(res.status, body);
        if (kind === 'auth') authRequired = true;
        for (const w of toSend) items = applyResult(items, w.id, kind, now(), { error: body?.error || `HTTP ${res.status}` });
        lastError = body?.error || `HTTP ${res.status}`;
      } else {
        const byId = new Map((body.results || []).map((r) => [r.id, r]));
        for (const w of toSend) {
          const r = byId.get(w.id);
          const kind = r ? classifyResponse(r.status, r) : 'retry';
          if (kind === 'auth') authRequired = true;
          items = applyResult(items, w.id, kind, now(), { error: r?.message, serverResult: r?.result });
          if (kind === 'ok' || kind === 'duplicate') sent += 1;
        }
      }
      // фото доставлено — Blob больше не нужен
      const delivered = items.filter((x) => x.state === 'done' && x.kind === 'photo' && batch.some((b) => b.id === x.id));
      for (const d of delivered) await blobStore.delete(d.id).catch(() => {});
      await persistDiff(batch, items.filter((x) => batch.some((b) => b.id === x.id)), { allowRemove: false });
      onProgress?.(stats(items));
      if (!res || authRequired || (!res.ok && res.status !== 413)) break;
    }
    const final = await queueStore.all();
    return { sent, stats: stats(final), authRequired, error: lastError };
  };
  // страница и service worker не должны слать одно и то же одновременно
  if (globalThis.navigator?.locks?.request) return navigator.locks.request('rk-driver-sync', run);
  return run();
}
