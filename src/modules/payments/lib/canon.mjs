// Канонический JSON (ключи отсортированы рекурсивно) — для хэшей запросов и цепочки аудита:
// jsonb в PostgreSQL переупорядочивает ключи, поэтому хэш нельзя считать от JSON.stringify как есть.
import crypto from 'node:crypto';

export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const ZERO_HASH = '0'.repeat(64);

/** Хэш записи аудита: sha256(prevHash + canonical(body)). */
export function auditHash(prevHash, e) {
  const body = { at: e.at, actorId: e.actorId ?? null, actorRole: e.actorRole ?? null, action: e.action, orderId: e.orderId ?? null, details: e.details ?? {} };
  return sha256(prevHash + canonical(body));
}

/** Проверка цепочки: { ok, checked, brokenAt } */
export function verifyAuditChain(rows) {
  let prev = ZERO_HASH;
  for (const r of rows) {
    if (r.prevHash !== prev || auditHash(prev, r) !== r.hash) return { ok: false, checked: rows.length, brokenAt: r.id };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, brokenAt: null };
}
