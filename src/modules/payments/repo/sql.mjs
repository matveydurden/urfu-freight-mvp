// PostgreSQL-репозиторий платёжного модуля (контракт как у repo/memory.mjs).
// Каждый переход — одна атомарная команда: INSERT … ON CONFLICT DO NOTHING RETURNING / UPDATE … WHERE status = …
// Транзакция (db.tx) нужна только для цепочки хэшей аудита; без неё — последовательная очередь в процессе.
import { auditHash, ZERO_HASH } from '../lib/canon.mjs';

const PAY = {
  orderId: 'order_id', customerId: 'customer_id', carrierId: 'carrier_id', payerId: 'payer_id', tariff: 'tariff',
  tariffBp: 'tariff_bp', tariffSource: 'tariff_source', freightKop: 'freight_kop', demurrageKop: 'demurrage_kop',
  penaltyKop: 'penalty_kop', heldKop: 'held_kop', status: 'status', prevStatus: 'prev_status', bank: 'bank',
  dealId: 'deal_id', carrier: 'carrier', unloadedAt: 'unloaded_at', autoAcceptAt: 'auto_accept_at',
  acceptedAt: 'accepted_at', acceptMode: 'accept_mode', authorizedAt: 'authorized_at',
  authorizedAmountKop: 'authorized_amount_kop', authMismatch: 'auth_mismatch', settlement: 'settlement',
  settlementRev: 'settlement_rev', arbiterDecision: 'arbiter_decision', reserveAttempt: 'reserve_attempt', settledAt: 'settled_at', settleMode: 'settle_mode', lastError: 'last_error',
  attempts: 'attempts', nextRetryAt: 'next_retry_at', createdAt: 'created_at', updatedAt: 'updated_at',
};
const JSON_COLS = new Set(['arbiter_decision', 'carrier', 'auth_mismatch', 'settlement', 'last_error', 'recipient', 'response', 'details', 'value']);
const KOP_COLS = new Set(['freight_kop', 'demurrage_kop', 'penalty_kop', 'held_kop', 'authorized_amount_kop', 'amount_kop', 'carrier_amount_kop', 'carrier_kop', 'commission_kop', 'refund_kop']);

const toCamel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
function rowOut(row) {
  if (!row) return null;
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    let val = v;
    if (v instanceof Date) val = v.toISOString();
    else if (KOP_COLS.has(k) && v !== null) val = Number(v);
    else if (k === 'id' && typeof v === 'string' && /^\d+$/.test(v)) val = Number(v);
    o[toCamel(k)] = val;
  }
  return o;
}
const valIn = (col, v) => (v === undefined ? null : JSON_COLS.has(col) && v !== null ? JSON.stringify(v) : v);

export function createSqlRepo(db) {
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const one = async (sql, params) => rowOut((await db.query(sql, params)).rows[0]);
  const many = async (sql, params) => (await q(sql, params)).map(rowOut);
  let auditQueue = Promise.resolve();

  async function insertAuditWith(runner, e) {
    const last = (await runner.query('SELECT hash FROM payment_audit ORDER BY id DESC LIMIT 1')).rows[0];
    const prevHash = last ? last.hash : ZERO_HASH;
    const body = { at: e.at, actorId: e.actorId ?? null, actorRole: e.actorRole ?? null, action: e.action, orderId: e.orderId ?? null, details: e.details ?? {} };
    const hash = auditHash(prevHash, body);
    const r = await runner.query(
      `INSERT INTO payment_audit (at, actor_id, actor_role, action, order_id, details, prev_hash, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [body.at, body.actorId, body.actorRole, body.action, body.orderId, JSON.stringify(body.details), prevHash, hash],
    );
    const row = rowOut(r.rows[0]);
    row.at = body.at; // сохраняем исходную строку времени — от неё считался хэш
    return row;
  }

  return {
    kind: 'sql',

    async claimIdem({ key, operation, requestHash, orderId = null, nowIso, leaseUntilIso }) {
      const ins = await one(
        `INSERT INTO payment_idempotency (key, operation, request_hash, order_id, status, locked_until, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'in_progress',$5,$6,$6) ON CONFLICT (key) DO NOTHING RETURNING *`,
        [key, operation, requestHash, orderId, leaseUntilIso, nowIso],
      );
      if (ins) return { claimed: true, record: ins };
      const took = await one(
        `UPDATE payment_idempotency SET status='in_progress', locked_until=$3, attempts=attempts+1, updated_at=$4
         WHERE key=$1 AND request_hash=$2 AND (status='failed_retryable' OR (status='in_progress' AND locked_until < $4))
         RETURNING *`,
        [key, requestHash, leaseUntilIso, nowIso],
      );
      if (took) return { claimed: true, record: took };
      return { claimed: false, record: await one('SELECT * FROM payment_idempotency WHERE key=$1', [key]) };
    },
    async finishIdem(key, { status, response, nowIso }) {
      await q('UPDATE payment_idempotency SET status=$2, response=$3, updated_at=$4 WHERE key=$1', [key, status, JSON.stringify(response ?? null), nowIso]);
    },
    getIdem: (key) => one('SELECT * FROM payment_idempotency WHERE key=$1', [key]),

    async insertPayment(p) {
      const cols = Object.keys(p).filter((k) => PAY[k]);
      const sqlCols = cols.map((k) => PAY[k]);
      const row = await one(
        `INSERT INTO payments (${sqlCols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')})
         ON CONFLICT (order_id) DO NOTHING RETURNING *`,
        cols.map((k) => valIn(PAY[k], p[k])),
      );
      if (row) return { created: true, payment: row };
      return { created: false, payment: await one('SELECT * FROM payments WHERE order_id=$1', [p.orderId]) };
    },
    getPayment: (orderId) => one('SELECT * FROM payments WHERE order_id=$1', [orderId]),
    async updatePayment(orderId, patch, { expectStatus } = {}) {
      const cols = Object.keys(patch).filter((k) => PAY[k] && k !== 'orderId');
      const params = [orderId, ...cols.map((k) => valIn(PAY[k], patch[k]))];
      let where = 'order_id=$1';
      if (expectStatus) {
        params.push(Array.isArray(expectStatus) ? expectStatus : [expectStatus]);
        where += ` AND status = ANY($${params.length}::text[])`;
      }
      const set = [...cols.map((k, i) => `${PAY[k]}=$${i + 2}`), 'version=version+1'].join(', ');
      return one(`UPDATE payments SET ${set} WHERE ${where} RETURNING *`, params);
    },
    async listPayments({ status, customerId, carrierId, limit = 200 } = {}) {
      const w = [];
      const p = [];
      if (status) { p.push(Array.isArray(status) ? status : [status]); w.push(`status = ANY($${p.length}::text[])`); }
      if (customerId) { p.push(customerId); w.push(`customer_id=$${p.length}`); }
      if (carrierId) { p.push(carrierId); w.push(`carrier_id=$${p.length}`); }
      p.push(limit);
      return many(`SELECT * FROM payments ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT $${p.length}`, p);
    },
    dueAutoAccept: (nowIso) => many(`SELECT * FROM payments WHERE status='awaiting_acceptance' AND auto_accept_at <= $1 ORDER BY auto_accept_at LIMIT 500`, [nowIso]),
    dueRetry: (nowIso) => many(`SELECT * FROM payments WHERE status='accepted' AND (next_retry_at IS NULL OR next_retry_at <= $1) LIMIT 500`, [nowIso]),

    async upsertLeg(l) {
      return one(
        `INSERT INTO payment_legs (order_id, kind, amount_kop, recipient, status, bank_operation_id, idempotency_key, error, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
         ON CONFLICT (idempotency_key) DO UPDATE SET status=EXCLUDED.status,
           bank_operation_id=COALESCE(EXCLUDED.bank_operation_id, payment_legs.bank_operation_id),
           error=EXCLUDED.error, updated_at=EXCLUDED.updated_at
         RETURNING *`,
        [l.orderId, l.kind, l.amountKop, JSON.stringify(l.recipient ?? null), l.status, l.bankOperationId ?? null, l.idempotencyKey, l.error ?? null, l.updatedAt || l.createdAt],
      );
    },
    listLegs: (orderId) => (orderId ? many('SELECT * FROM payment_legs WHERE order_id=$1 ORDER BY id', [orderId]) : many('SELECT * FROM payment_legs ORDER BY id')),

    async upsertDemurrage(d) {
      const r = await q(
        `INSERT INTO payment_demurrage (accrual_id, order_id, minutes, amount_kop, zone, received_at) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (accrual_id) DO UPDATE SET minutes=EXCLUDED.minutes, amount_kop=EXCLUDED.amount_kop, received_at=EXCLUDED.received_at
           WHERE payment_demurrage.amount_kop <> EXCLUDED.amount_kop OR payment_demurrage.minutes <> EXCLUDED.minutes
         RETURNING accrual_id`,
        [d.accrualId, d.orderId, d.minutes, d.amountKop, d.zone ?? null, d.receivedAt],
      );
      return r.length > 0;
    },
    listDemurrage: (orderId) => many('SELECT * FROM payment_demurrage WHERE order_id=$1 ORDER BY received_at', [orderId]),
    addPenalty: (p) => one(
      `INSERT INTO payment_penalties (order_id, rule_code, amount_kop, note, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [p.orderId, p.ruleCode, p.amountKop, p.note ?? null, p.createdBy ?? null, p.createdAt],
    ),
    listPenalties: (orderId) => many('SELECT * FROM payment_penalties WHERE order_id=$1 ORDER BY id', [orderId]),

    async openDispute(d) {
      const row = await one(
        `INSERT INTO payment_disputes (order_id, status, opened_by, opened_role, reason, opened_at) VALUES ($1,'open',$2,$3,$4,$5)
         ON CONFLICT (order_id) WHERE status='open' DO NOTHING RETURNING *`,
        [d.orderId, d.openedBy ?? null, d.openedRole ?? null, d.reason, d.openedAt],
      );
      if (row) return { created: true, dispute: row };
      return { created: false, dispute: await one(`SELECT * FROM payment_disputes WHERE order_id=$1 AND status='open'`, [d.orderId]) };
    },
    getOpenDispute: (orderId) => one(`SELECT * FROM payment_disputes WHERE order_id=$1 AND status='open'`, [orderId]),
    resolveDispute: (id, p) => one(
      `UPDATE payment_disputes SET status='resolved', decision=$2, carrier_amount_kop=$3, comment=$4, resolved_by=$5, resolved_at=$6
       WHERE id=$1 AND status='open' RETURNING *`,
      [id, p.decision, p.carrierAmountKop ?? null, p.comment ?? null, p.resolvedBy ?? null, p.resolvedAt],
    ),
    async listDisputes({ status, orderId } = {}) {
      const w = [];
      const p = [];
      if (status) { p.push(status); w.push(`status=$${p.length}`); }
      if (orderId) { p.push(orderId); w.push(`order_id=$${p.length}`); }
      return many(`SELECT * FROM payment_disputes ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT 500`, p);
    },

    appendAudit(e) {
      if (typeof db.tx === 'function') {
        return db.tx(async (t) => {
          await t.query('SELECT pg_advisory_xact_lock(50590)');
          return insertAuditWith(t, e);
        });
      }
      const run = auditQueue.then(() => insertAuditWith(db, e));
      auditQueue = run.catch(() => {});
      return run;
    },
    async listAudit({ orderId, limit = 200 } = {}) {
      return orderId
        ? many('SELECT * FROM payment_audit WHERE order_id=$1 ORDER BY id DESC LIMIT $2', [orderId, limit])
        : many('SELECT * FROM payment_audit ORDER BY id DESC LIMIT $1', [limit]);
    },
    async allAudit() {
      // хэш считался от исходной ISO-строки; восстанавливаем её из timestamptz (точность — миллисекунды)
      return many('SELECT * FROM payment_audit ORDER BY id');
    },

    async getState(key) {
      const r = await q('SELECT value FROM payment_state WHERE key=$1', [key]);
      return r[0] ? r[0].value : null;
    },
    async setState(key, value) {
      await q(`INSERT INTO payment_state (key, value, updated_at) VALUES ($1,$2,now())
               ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [key, JSON.stringify(value)]);
      return value;
    },

    addManualClosure: (c) => one(
      `INSERT INTO payment_manual_closures (order_id, closed_by, closed_role, closed_at, reason, carrier_kop, commission_kop, refund_kop, outage_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (order_id) DO NOTHING RETURNING *`,
      [c.orderId, c.closedBy, c.closedRole ?? null, c.closedAt, c.reason, c.carrierKop, c.commissionKop, c.refundKop, c.outageMinutes ?? null],
    ),
    listManualClosures: () => many('SELECT * FROM payment_manual_closures ORDER BY closed_at DESC LIMIT 500'),

    // Чтение таблиц ядра (только SELECT, без FK). Если таблиц ещё нет — null.
    async lookupOrder(orderId) {
      try {
        return await one(
          `SELECT id::text AS id, customer_org_id::text AS customer_org_id, carrier_org_id::text AS carrier_org_id,
                  freight_kop, tariff, commission_bp, status FROM orders WHERE id::text=$1`, [orderId]);
      } catch { return null; }
    },
    async lookupOrg(orgId) {
      try {
        return await one(
          `SELECT id::text AS id, kind, legal_form, inn, bank_account, bank_bik, name, tariff FROM organizations WHERE id::text=$1`, [orgId]);
      } catch { return null; }
    },
  };
}
