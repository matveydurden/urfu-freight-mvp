// In-memory репозиторий платёжного модуля: тот же контракт, что repo/sql.mjs.
// Каждый метод асинхронен (уступает цикл событий, как настоящий I/O), но критическая секция
// «проверить-и-записать» выполняется синхронно — аналог атомарного INSERT … ON CONFLICT / UPDATE … WHERE.
import { auditHash, ZERO_HASH } from '../lib/canon.mjs';

const io = () => new Promise((r) => setImmediate(r));
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const asList = (v) => (v === undefined || v === null ? null : Array.isArray(v) ? v : [v]);

export function createMemoryRepo() {
  const idem = new Map();
  const payments = new Map();
  const legs = new Map(); // idempotencyKey -> leg
  const demurrage = new Map();
  const penalties = [];
  const disputes = [];
  const audit = [];
  const state = new Map();
  const closures = [];
  let legSeq = 0;
  let penSeq = 0;
  let dispSeq = 0;

  return {
    kind: 'memory',

    // ---------- идемпотентность ----------
    async claimIdem({ key, operation, requestHash, orderId = null, nowIso, leaseUntilIso }) {
      await io();
      const cur = idem.get(key);
      if (!cur) {
        const rec = { key, operation, requestHash, orderId, status: 'in_progress', response: null, attempts: 1, lockedUntil: leaseUntilIso, createdAt: nowIso, updatedAt: nowIso };
        idem.set(key, rec);
        return { claimed: true, record: clone(rec) };
      }
      const takeover = cur.requestHash === requestHash && (cur.status === 'failed_retryable' || (cur.status === 'in_progress' && cur.lockedUntil < nowIso));
      if (takeover) {
        Object.assign(cur, { status: 'in_progress', lockedUntil: leaseUntilIso, attempts: cur.attempts + 1, updatedAt: nowIso });
        return { claimed: true, record: clone(cur) };
      }
      return { claimed: false, record: clone(cur) };
    },
    async finishIdem(key, { status, response, nowIso }) {
      await io();
      const cur = idem.get(key);
      if (cur) Object.assign(cur, { status, response: clone(response), updatedAt: nowIso });
    },
    async getIdem(key) {
      await io();
      return clone(idem.get(key)) ?? null;
    },

    // ---------- платежи ----------
    async insertPayment(p) {
      await io();
      if (payments.has(p.orderId)) return { created: false, payment: clone(payments.get(p.orderId)) };
      const row = { version: 1, ...clone(p) };
      payments.set(p.orderId, row);
      return { created: true, payment: clone(row) };
    },
    async getPayment(orderId) {
      await io();
      return clone(payments.get(orderId)) ?? null;
    },
    async updatePayment(orderId, patch, { expectStatus } = {}) {
      await io();
      const cur = payments.get(orderId);
      if (!cur) return null;
      const exp = asList(expectStatus);
      if (exp && !exp.includes(cur.status)) return null;
      Object.assign(cur, clone(patch), { version: cur.version + 1 });
      return clone(cur);
    },
    async listPayments({ status, customerId, carrierId, limit = 200 } = {}) {
      await io();
      const st = asList(status);
      return [...payments.values()]
        .filter((p) => (!st || st.includes(p.status)) && (!customerId || p.customerId === customerId) && (!carrierId || p.carrierId === carrierId))
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
        .slice(0, limit)
        .map(clone);
    },
    async dueAutoAccept(nowIso) {
      await io();
      return [...payments.values()].filter((p) => p.status === 'awaiting_acceptance' && p.autoAcceptAt && p.autoAcceptAt <= nowIso).map(clone);
    },
    async dueRetry(nowIso) {
      await io();
      return [...payments.values()].filter((p) => p.status === 'accepted' && (!p.nextRetryAt || p.nextRetryAt <= nowIso)).map(clone);
    },

    // ---------- ноги ----------
    async upsertLeg(leg) {
      await io();
      const cur = legs.get(leg.idempotencyKey);
      if (cur) {
        Object.assign(cur, clone({ status: leg.status, bankOperationId: leg.bankOperationId ?? cur.bankOperationId, error: leg.error ?? null, updatedAt: leg.updatedAt }));
        return clone(cur);
      }
      const row = { id: ++legSeq, error: null, ...clone(leg) };
      legs.set(leg.idempotencyKey, row);
      return clone(row);
    },
    async listLegs(orderId) {
      await io();
      return [...legs.values()].filter((l) => !orderId || l.orderId === orderId).sort((a, b) => a.id - b.id).map(clone);
    },

    // ---------- простой / штрафы ----------
    async upsertDemurrage(d) {
      await io();
      const cur = demurrage.get(d.accrualId);
      if (cur && cur.amountKop === d.amountKop && cur.minutes === d.minutes) return false;
      demurrage.set(d.accrualId, clone(d));
      return true;
    },
    async listDemurrage(orderId) {
      await io();
      return [...demurrage.values()].filter((d) => d.orderId === orderId).map(clone);
    },
    async addPenalty(p) {
      await io();
      const row = { id: ++penSeq, ...clone(p) };
      penalties.push(row);
      return clone(row);
    },
    async listPenalties(orderId) {
      await io();
      return penalties.filter((p) => p.orderId === orderId).map(clone);
    },

    // ---------- споры ----------
    async openDispute(d) {
      await io();
      const open = disputes.find((x) => x.orderId === d.orderId && x.status === 'open');
      if (open) return { created: false, dispute: clone(open) };
      const row = { id: ++dispSeq, status: 'open', ...clone(d) };
      disputes.push(row);
      return { created: true, dispute: clone(row) };
    },
    async getOpenDispute(orderId) {
      await io();
      return clone(disputes.find((x) => x.orderId === orderId && x.status === 'open')) ?? null;
    },
    async resolveDispute(id, patch) {
      await io();
      const d = disputes.find((x) => x.id === id && x.status === 'open');
      if (!d) return null;
      Object.assign(d, clone(patch), { status: 'resolved' });
      return clone(d);
    },
    async listDisputes({ status, orderId } = {}) {
      await io();
      return disputes.filter((d) => (!status || d.status === status) && (!orderId || d.orderId === orderId)).map(clone).reverse();
    },

    // ---------- аудит (цепочка хэшей) ----------
    async appendAudit(e) {
      await io();
      const prevHash = audit.length ? audit[audit.length - 1].hash : ZERO_HASH;
      const body = { at: e.at, actorId: e.actorId ?? null, actorRole: e.actorRole ?? null, action: e.action, orderId: e.orderId ?? null, details: e.details ?? {} };
      const hash = auditHash(prevHash, body);
      const row = { id: audit.length + 1, ...clone(body), prevHash, hash };
      audit.push(row);
      return clone(row);
    },
    async listAudit({ orderId, limit = 200 } = {}) {
      await io();
      return audit.filter((a) => !orderId || a.orderId === orderId).slice(-limit).reverse().map(clone);
    },
    async allAudit() {
      await io();
      return audit.map(clone);
    },

    // ---------- состояние (fallback, здоровье банка) ----------
    async getState(key) {
      await io();
      return clone(state.get(key)) ?? null;
    },
    async setState(key, value) {
      await io();
      state.set(key, clone(value));
      return clone(value);
    },

    async addManualClosure(c) {
      await io();
      closures.push(clone(c));
      return clone(c);
    },
    async listManualClosures() {
      await io();
      return closures.map(clone).reverse();
    },

    // данные о заказе/перевозчике из таблиц ядра — в памяти их нет
    async lookupOrder() { return null; },
    async lookupOrg() { return null; },
  };
}
