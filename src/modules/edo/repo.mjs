// Хранилище метаданных ЭДО. Одна строка order_documents = одна версия документа (kind + version),
// подписи — edo_signatures, журнал оператора — edo_operator_log, служебные флаги — edo_kv.
// Две реализации с одинаковым интерфейсом: SQL (ctx.db.query, PostgreSQL) и in-memory (тесты, dev без БД).
import crypto from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

export function createMemoryRepo({ clock = { now: () => new Date() } } = {}) {
  const docs = new Map();
  const sigs = [];
  const log = [];
  const kv = new Map();
  const now = () => clock.now().toISOString();
  return {
    kind: 'memory',
    async listDocuments(orderId) {
      return [...docs.values()].filter((d) => d.order_id === orderId).sort((a, b) => (a.kind === b.kind ? a.version - b.version : a.kind < b.kind ? -1 : 1)).map(clone);
    },
    async getDocument(id) { return docs.has(id) ? clone(docs.get(id)) : null; },
    async insertDocument(row) {
      if (row.kind !== 'weigh_photo' && [...docs.values()].some((d) => d.order_id === row.order_id && d.kind === row.kind && d.version === row.version)) {
        throw Object.assign(new Error(`Версия ${row.kind} v${row.version} уже существует`), { statusCode: 409 });
      }
      const d = { id: crypto.randomUUID(), meta: {}, status: 'draft', provider: null, provider_doc_id: null, created_by: null, created_at: now(), updated_at: now(), ...clone(row) };
      docs.set(d.id, d);
      return clone(d);
    },
    async updateDocument(id, patch) {
      const d = docs.get(id);
      if (!d) return null;
      Object.assign(d, clone(patch), { updated_at: now() });
      return clone(d);
    },
    async insertSignature(sig) {
      if (sigs.some((s) => s.document_id === sig.document_id && s.step === sig.step)) throw Object.assign(new Error('Этот шаг уже подписан'), { statusCode: 409 });
      const s = { id: crypto.randomUUID(), ...clone(sig) };
      sigs.push(s);
      return clone(s);
    },
    async listSignatures(orderId) { return sigs.filter((s) => s.order_id === orderId).map(clone); },
    async logOperator(entry) { log.push({ id: log.length + 1, at: now(), ...clone(entry) }); },
    async listOperatorLog(orderId) { return log.filter((l) => l.order_id === orderId).map(clone); },
    async getKv(key) { return kv.has(key) ? clone(kv.get(key)) : null; },
    async setKv(key, value) { kv.set(key, clone(value)); },
  };
}

export function createSqlRepo(db) {
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const row = (r) => (r ? { ...r, created_at: r.created_at?.toISOString?.() ?? r.created_at, updated_at: r.updated_at?.toISOString?.() ?? r.updated_at } : null);
  const sigRow = (r) => (r ? { ...r, signed_at: r.signed_at?.toISOString?.() ?? r.signed_at } : null);
  return {
    kind: 'sql',
    async listDocuments(orderId) {
      return (await q('SELECT * FROM order_documents WHERE order_id = $1 ORDER BY kind, version, created_at', [orderId])).map(row);
    },
    async getDocument(id) {
      if (!isUuid(id)) return null;
      return row((await q('SELECT * FROM order_documents WHERE id = $1', [id]))[0]);
    },
    async insertDocument(r) {
      try {
        const rows = await q(
          `INSERT INTO order_documents (order_id, kind, title, version, storage_key, mime, size_bytes, sha256, status, provider, provider_doc_id, meta, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13) RETURNING *`,
          [r.order_id, r.kind, r.title, r.version, r.storage_key, r.mime, r.size_bytes, r.sha256, r.status || 'draft', r.provider || null, r.provider_doc_id || null, JSON.stringify(r.meta || {}), isUuid(r.created_by) ? r.created_by : null],
        );
        return row(rows[0]);
      } catch (e) {
        if (e.code === '23505') throw Object.assign(new Error(`Версия ${r.kind} v${r.version} уже существует`), { statusCode: 409 });
        throw e;
      }
    },
    async updateDocument(id, patch) {
      const sets = [];
      const vals = [];
      for (const [k, v] of Object.entries(patch)) {
        if (!['status', 'meta', 'provider', 'provider_doc_id'].includes(k)) continue;
        vals.push(k === 'meta' ? JSON.stringify(v) : v);
        sets.push(`${k} = $${vals.length}${k === 'meta' ? '::jsonb' : ''}`);
      }
      if (!sets.length) return this.getDocument(id);
      vals.push(id);
      return row((await q(`UPDATE order_documents SET ${sets.join(', ')}, updated_at = now() WHERE id = $${vals.length} RETURNING *`, vals))[0]);
    },
    async insertSignature(s) {
      try {
        const rows = await q(
          `INSERT INTO edo_signatures (document_id, order_id, step, role, user_id, signer_org_id, signed_hash, message, signature, algorithm, certificate, payload, provider, storage_key, operator_status, signed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16) RETURNING *`,
          [s.document_id, s.order_id, s.step, s.role, isUuid(s.user_id) ? s.user_id : null, isUuid(s.signer_org_id) ? s.signer_org_id : null, s.signed_hash, s.message, s.signature, s.algorithm, JSON.stringify(s.certificate || {}), JSON.stringify(s.payload || {}), s.provider, s.storage_key, s.operator_status, s.signed_at],
        );
        return sigRow(rows[0]);
      } catch (e) {
        if (e.code === '23505') throw Object.assign(new Error('Этот шаг уже подписан'), { statusCode: 409 });
        throw e;
      }
    },
    async listSignatures(orderId) {
      return (await q('SELECT * FROM edo_signatures WHERE order_id = $1 ORDER BY signed_at, id', [orderId])).map(sigRow);
    },
    async logOperator(e) {
      await q(
        'INSERT INTO edo_operator_log (order_id, document_id, provider, op, ok, receipts, error) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)',
        [e.order_id, e.document_id || null, e.provider, e.op, !!e.ok, JSON.stringify(e.receipts || []), e.error || null],
      );
    },
    async listOperatorLog(orderId) {
      return (await q('SELECT * FROM edo_operator_log WHERE order_id = $1 ORDER BY id', [orderId])).map((r) => ({ ...r, at: r.at?.toISOString?.() ?? r.at }));
    },
    async getKv(key) {
      return (await q('SELECT value FROM edo_kv WHERE key = $1', [key]))[0]?.value ?? null;
    },
    async setKv(key, value) {
      await q('INSERT INTO edo_kv (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [key, JSON.stringify(value)]);
    },
  };
}
