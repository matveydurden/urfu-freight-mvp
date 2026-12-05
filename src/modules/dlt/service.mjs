// Сервис DLT: связывает реестр (LedgerAdapter), подписчик событий и сигнал PaymentAuthorized.
import { mapEventToRecords, SUBSCRIBED_EVENTS } from './subscriber.mjs';
import { DltValidationError } from './record-schema.mjs';

// События платёжного модуля, после которых стоит повторить авто-авторизацию (в реестр сами не пишутся).
export const RETRY_EVENTS = Object.freeze(['payments.accepted']);

/**
 * @param {object} o
 * @param {(orderId:string) => Promise<number|null>} [o.claimedAmount] сумма, которую собирается провести платёжный модуль
 *        (ctx.adapters.get('payments').claimedAmount) — в авто-режиме сверяется с формулой контракта (AMOUNT_MISMATCH).
 */
export function createDltService({ ledger, events = null, logger = console, autoAuthorize = true, clock = () => new Date().toISOString(), claimedAmount = null, loadOrder = null }) {
  const stats = { received: 0, recorded: 0, duplicates: 0, skipped: 0, rejected_pii_or_schema: 0, errors: 0, authorized: 0, last_errors: [] };
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const noteError = (type, e) => {
    // В лог — только тип события и коды ошибок, никогда не payload (там могут быть ПДн).
    const entry = { at: clock(), event: type, error: e instanceof DltValidationError ? e.errors.map((x) => `${x.field}:${x.code}`).join(',') : String(e.message || e) };
    stats.last_errors.push(entry);
    if (stats.last_errors.length > 20) stats.last_errors.shift();
    logger?.warn?.(`[dlt] ${type}: ${entry.error}`);
  };

  function emit(type, payload) {
    if (!events?.emit) return;
    try {
      const r = events.emit(type, payload);
      if (r && typeof r.catch === 'function') r.catch((e) => noteError(type, e));
    } catch (e) {
      noteError(type, e);
    }
  }

  function signalFrom(result, block) {
    return {
      order_id: result.order_id,
      amount_kop: result.amount_kop,
      amount_rub: result.amount_kop / 100,
      breakdown: result.breakdown,
      doc_hashes: result.signal?.doc_hashes || {},
      contract_version: result.contract_version,
      authorized_at: result.at,
      ledger: ledger.kind,
      block_index: block?.index ?? null,
      block_hash: block?.hash ?? null,
      idempotency_key: `dlt:auth:${result.order_id}`, // для платёжного модуля: защита от двойного списания
    };
  }

  /** Явный вызов смарт-контракта (API / платёжный модуль). Отказ фиксируется в реестре с причинами. */
  async function authorize({ order_id, presented = null, claimed_amount_kop = null }) {
    await syncFromOrder(order_id);
    const { result, block } = await ledger.verifyAndAuthorize({ order_id, presented, claimed_amount_kop });
    // В Fabric сигнал приходит событием chaincode PaymentAuthorized (index.mjs) — здесь не дублируем.
    if (result.ok && !result.duplicate && ledger.kind !== 'fabric') {
      stats.authorized += 1;
      emit('payment.authorized', signalFrom(result, block));
    } else if (!result.ok && block) {
      emit('dlt.authorization_rejected', { order_id, reasons: result.reasons.map((r) => r.code), block_index: block.index, at: result.at });
    }
    return { result, block };
  }

  /**
   * Подтянуть в реестр актуальные условия и простой из строки заказа ядра: платёжный модуль меняет штраф
   * через orders.patch без события, driver — минуты простоя. Только разрешённые поля (mapEventToRecords).
   */
  async function syncFromOrder(orderId) {
    if (!loadOrder || typeof ledger.getOrderState !== 'function') return;
    let order = null;
    try {
      order = await loadOrder(orderId);
    } catch {
      order = null;
    }
    if (!order) return;
    const state = await ledger.getOrderState(orderId);
    if (!state.order_id) return;
    const items = mapEventToRecords('order.status_changed', { orderId, order, to: order.status }, { state, now: clock() })
      .filter((x) => x.record.kind === 'terms' || x.record.kind === 'demurrage');
    for (const { record } of items) {
      try {
        const r = await ledger.append({ ...record, source_event: 'order.status_changed' });
        if (!r.duplicate) stats.recorded += 1;
      } catch (e) {
        noteError('sync', e);
      }
    }
  }

  /** Авто-режим: когда рейс выгружен и всё сходится — авторизуем; если ещё не готово — молча ждём следующих событий. */
  async function maybeAuthorize(orderId) {
    if (!autoAuthorize || typeof ledger.getOrderState !== 'function') return null;
    const state = await ledger.getOrderState(orderId);
    if (state.status !== 'unloaded' || state.authorization) return null;
    await syncFromOrder(orderId);
    let claimed = null;
    if (claimedAmount) {
      try {
        const v = await claimedAmount(orderId);
        claimed = Number.isSafeInteger(v) ? v : null;
      } catch {
        claimed = null; // платёжного модуля нет или по рейсу ещё нет платежа — сверку суммы пропускаем
      }
    }
    if (ledger.kind === 'local') {
      const dry = await ledger.verifyAndAuthorize({ order_id: orderId, claimed_amount_kop: claimed, dryRun: true });
      if (!dry.result.ok) {
        // Всё готово, но суммы платёжного модуля и формулы расходятся — фиксируем отказ (виден наблюдателю и арбитру).
        if (dry.result.reasons.every((r) => r.code === 'AMOUNT_MISMATCH')) {
          // не плодим одинаковые отказы: если последний блок рейса — такой же отказ, повторно не пишем
          const hist = await ledger.getHistory(orderId);
          const last = hist[hist.length - 1]?.record;
          if (last?.kind === 'rejection' && last.reason_codes?.join() === 'AMOUNT_MISMATCH') return dry.result;
          return (await authorize({ order_id: orderId, claimed_amount_kop: claimed })).result;
        }
        return dry.result;
      }
    }
    return (await authorize({ order_id: orderId, claimed_amount_kop: claimed })).result;
  }

  async function handleEvent(type, payload) {
    stats.received += 1;
    return serial(async () => {
      const orderId = payload?.order_id ?? payload?.orderId ?? payload?.order?.id ?? payload?.trip_id ?? null;
      let state = null;
      if (orderId && typeof ledger.getOrderState === 'function') {
        try {
          state = await ledger.getOrderState(String(orderId));
        } catch {
          state = null;
        }
      }
      const items = mapEventToRecords(type, payload, { state, now: clock() });
      if (!items.length) {
        stats.skipped += 1;
        // приёмка/резерв в платёжном модуле — повод перепроверить авторизацию (штраф или сумма могли измениться)
        let authorization = null;
        if (orderId && RETRY_EVENTS.includes(type)) {
          try {
            authorization = await maybeAuthorize(String(orderId));
          } catch (e) {
            stats.errors += 1;
            noteError(type, e);
          }
        }
        return { recorded: [], skipped: true, authorization };
      }
      const recorded = [];
      for (const { record, idempotencyKey } of items) {
        try {
          const r = await ledger.append(record, { idempotencyKey });
          if (r.duplicate) stats.duplicates += 1;
          else stats.recorded += 1;
          recorded.push({ index: r.block?.index ?? null, kind: record.kind, duplicate: r.duplicate });
        } catch (e) {
          if (e instanceof DltValidationError) stats.rejected_pii_or_schema += 1;
          else stats.errors += 1;
          noteError(type, e);
        }
      }
      let authorization = null;
      try {
        authorization = await maybeAuthorize(String(items[0].record.order_id));
      } catch (e) {
        stats.errors += 1;
        noteError(type, e);
      }
      return { recorded, authorization };
    });
  }

  function subscribe(bus = events) {
    if (!bus?.on) return [];
    for (const type of [...SUBSCRIBED_EVENTS, ...RETRY_EVENTS]) {
      bus.on(type, (arg, maybePayload) => {
        // Поддерживаем обе сигнатуры шины: on(type, payload => …) и on(type, ({type, payload}) => …) / (type, payload).
        let payload = arg;
        if (arg && typeof arg === 'object' && arg.type === type && arg.payload && typeof arg.payload === 'object') payload = arg.payload;
        else if (typeof arg === 'string' && maybePayload) payload = maybePayload;
        return handleEvent(type, payload).catch((e) => noteError(type, e));
      });
    }
    return [...SUBSCRIBED_EVENTS, ...RETRY_EVENTS];
  }

  return { ledger, stats, handleEvent, authorize, maybeAuthorize, subscribe };
}
