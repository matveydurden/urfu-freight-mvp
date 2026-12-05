// Фасад для прокси ядра ctx.ledger (src/core/runtime.mjs → createLedgerProxy):
//   ledger.append(record), ledger.listByOrder(orderId), ledger.verify(arg?)
// Другие модули пишут в реестр через ctx.ledger.append(...) в произвольной форме — фасад приводит её к rk.dlt.v1:
//   1) «родная» запись: { kind: 'document'|'status'|…, order_id|orderId, … } — валидируется как есть;
//   2) событие: { type: 'document.signed'|'order.status_changed'|…, orderId, … } — через mapEventToRecords;
//   3) эвристика: есть sha256 + тип документа → document; есть status/to → status.
// Что не удалось привести или что содержит ПДн — отклоняется DltValidationError (422), в реестр не попадает.
import { KIND_SPECS, DltValidationError } from './record-schema.mjs';
import { mapEventToRecords, SUBSCRIBED_EVENTS } from './subscriber.mjs';

export function normalizeForeignRecord(input, { state = null, now }) {
  if (!input || typeof input !== 'object') throw new DltValidationError([{ field: null, code: 'NOT_AN_OBJECT' }]);
  const { orderId, idempotencyKey, idempotency_key, ...rest } = input;
  const key = idempotencyKey ?? idempotency_key ?? null;
  if (KIND_SPECS[rest.kind]) {
    const record = { ...rest, order_id: rest.order_id ?? orderId, at: rest.at ?? now };
    return [{ record, idempotencyKey: key }];
  }
  let eventType = [input.type, input.event, input.kind].find((t) => SUBSCRIBED_EVENTS.includes(t));
  if (!eventType && (input.sha256 || input.doc_hash || input.hash)) eventType = 'document.signed';
  if (!eventType && (input.status || input.to)) eventType = 'order.status_changed';
  let items = eventType ? mapEventToRecords(eventType, input, { state, now }) : [];
  if (!items.length) {
    // Пусто из-за того, что это уже есть в реестре (тот же хэш/статус) — не ошибка, а повтор.
    if (eventType && state && mapEventToRecords(eventType, input, { state: null, now }).length) return [];
    throw new DltValidationError([{ field: 'kind', code: 'UNMAPPABLE_RECORD' }]);
  }
  if (key) items = items.map((x, i) => ({ ...x, idempotencyKey: `${key}:${i}` }));
  return items;
}

export function createCoreFacade(ledger, { clock = () => new Date().toISOString() } = {}) {
  return {
    kind: ledger.kind,
    adapter: ledger,
    async append(input) {
      const orderId = input?.order_id ?? input?.orderId ?? input?.order?.id;
      const state = orderId && ledger.getOrderState ? await ledger.getOrderState(String(orderId)).catch(() => null) : null;
      const items = normalizeForeignRecord(input, { state, now: clock() });
      if (!items.length) return { ok: true, duplicate: true, block: null, blocks: [] };
      const results = [];
      for (const { record, idempotencyKey } of items) results.push(await ledger.append(record, { idempotencyKey }));
      const last = results[results.length - 1];
      return { ok: true, duplicate: results.every((r) => r.duplicate), block: last.block, blocks: results.map((r) => r.block) };
    },
    listByOrder(orderId) {
      return ledger.getHistory(String(orderId));
    },
    async verify(arg) {
      const orderId = arg && typeof arg === 'object' ? arg.order_id ?? arg.orderId : typeof arg === 'string' ? arg : null;
      if (!orderId) return ledger.verifyIntegrity();
      const integrity = await ledger.verifyIntegrity();
      const { result } = await ledger.verifyAndAuthorize({
        order_id: String(orderId),
        presented: arg?.presented ?? null,
        claimed_amount_kop: arg?.claimed_amount_kop ?? arg?.claimedAmountKop ?? null,
        dryRun: true,
      });
      return { ok: integrity.ok && result.ok, integrity_ok: integrity.ok, contract: result };
    },
  };
}
