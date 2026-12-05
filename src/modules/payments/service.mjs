// Платёжный сервис: ледгер с идемпотентностью, резерв, расчёт, расщепление, автоакцепт, споры, fallback, сверка.
// Работает поверх репозитория (memory | sql) и адаптера банка (mock | tbank | tochka). Время — через now().
import { perr, PaymentError } from './lib/errors.mjs';
import { canonical, sha256, verifyAuditChain } from './lib/canon.mjs';
import { computeReserve, computeTotal, computeSettlement, settlementLegs } from './lib/calc.mjs';
import { createCommissionSource, effectiveCommissionBp, normalizeTariffCode } from './lib/tariffs.mjs';
import { computePenalty, PENALTY_RULES } from './lib/penalties.mjs';
import { validateRecipient, maskAccount, withControlKey } from './lib/recipient.mjs';
import { rubToKop, assertKop } from './lib/money.mjs';
import { BankError, withRetry } from './adapters/bank.mjs';
import { createBankHealth } from './health.mjs';

export const PAYMENT_STATUS_LABELS = {
  new: 'Ожидает резерва',
  reserving: 'Резервирование…',
  reserved: 'Резерв денег',
  awaiting_acceptance: 'Выгружен, ждёт приёмки',
  accepted: 'Принят, к расщеплению',
  settling: 'Расщепление…',
  settled: 'Оплачено',
  settled_manual: 'Оплачено (ручное закрытие)',
  disputed: 'Спор',
  cancelled: 'Отменён, резерв возвращён',
  failed: 'Резерв не прошёл',
};

const PRE_SETTLEMENT = ['new', 'failed', 'reserving', 'reserved', 'awaiting_acceptance', 'accepted'];
const DISPUTABLE = ['reserved', 'awaiting_acceptance', 'accepted'];
const MANUAL_CLOSABLE = ['reserved', 'awaiting_acceptance', 'accepted'];
const HOUR = 3600_000;

// Фиктивные реквизиты ООО-платформы по умолчанию (переопределяются env PAYMENTS_PLATFORM_*).
const DEFAULT_PLATFORM = { legalForm: 'OOO', name: 'ООО «РейсКонтроль» (демо)', inn: '6670000006', bik: '046577964', account: withControlKey('046577964', '40702810000000000777') };

export function createPaymentsService({
  repo,
  bank,
  events = null,
  log = null,
  now = () => Date.now(),
  pricing = null,
  sleep,
  config = {},
} = {}) {
  const cfg = {
    autoAcceptHours: Math.min(48, Math.max(24, Number(config.autoAcceptHours ?? 24))),
    fallbackOutageHours: Number(config.fallbackOutageHours ?? 4),
    requireDltAuth: config.requireDltAuth ?? true,
    platform: config.platform || DEFAULT_PLATFORM,
    leaseMs: config.leaseMs ?? 60_000,
    waitMs: config.waitMs ?? 15_000,
    pollMs: config.pollMs ?? 20,
    retry: { attempts: 4, baseMs: 300, maxMs: 5000, ...(config.retry || {}) },
    settleRetryMinutes: config.settleRetryMinutes ?? 5,
    demurrageRateKopPerHour: config.demurrageRateKopPerHour ?? 100_000,
    healthFailThreshold: config.healthFailThreshold ?? 2,
  };
  const iso = (t = now()) => new Date(t).toISOString();
  const commission = createCommissionSource({ pricing, log });
  const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SYSTEM = { id: 'system', role: 'system' };

  async function emit(type, payload) {
    if (!events?.emit) return;
    try {
      await events.emit(type, payload);
    } catch (e) {
      log?.error(`payments: обработчик события ${type} упал`, { error: e.message });
    }
  }

  const audit = (actor, action, orderId, details = {}) =>
    repo.appendAudit({ at: iso(), actorId: actor?.id ?? null, actorRole: actor?.role ?? null, action, orderId: orderId ?? null, details });

  const health = createBankHealth({
    repo,
    now,
    outageHours: cfg.fallbackOutageHours,
    failThreshold: cfg.healthFailThreshold,
    onAlert: async (a) => {
      await audit(SYSTEM, `bank_alert_${a.level}`, null, a);
      log?.[a.level === 'warning' ? 'warn' : 'error'](`payments: банк недоступен ${a.outageMinutes} мин (${a.level})`);
      await emit('payments.bank_alert', a);
    },
    onChange: async (c) => {
      await audit(SYSTEM, 'bank_status', null, c);
      await emit('payments.bank_status', c);
    },
  });

  // ---------------- идемпотентность ----------------

  function serializeError(e) {
    return { name: e.name, code: e.code || 'ERROR', message: e.message, statusCode: e.statusCode || 500, retryable: Boolean(e.retryable), details: e.details };
  }
  function restoreError(s) {
    const e = s?.name === 'BankError' ? new BankError(s.code, s.message, { retryable: s.retryable }) : new PaymentError(s?.code || 'ERROR', s?.message || 'Ошибка', s?.statusCode || 500, s?.details);
    e.replayed = true;
    return e;
  }

  /**
   * Выполнить операцию ровно один раз на ключ. Повтор с тем же ключом → прежний результат (или прежняя ошибка),
   * параллельный дубль ждёт завершения первого. Тот же ключ с другим запросом → 422.
   */
  async function runIdempotent({ key, operation, orderId = null, request = {} }, fn) {
    if (!key || typeof key !== 'string' || key.length > 200) throw perr('IDEMPOTENCY_KEY_REQUIRED', 'Нужен ключ идемпотентности (до 200 символов)', 400);
    const requestHash = sha256(canonical({ operation, request }));
    const deadline = Date.now() + cfg.waitMs;
    for (;;) {
      // аренда ключа — по настенным часам, не по демо-часам (сдвиг часов в «Показе» не должен освобождать ключи)
      const wall = Date.now();
      const { claimed, record } = await repo.claimIdem({ key, operation, requestHash, orderId, nowIso: new Date(wall).toISOString(), leaseUntilIso: new Date(wall + cfg.leaseMs).toISOString() });
      if (claimed) {
        try {
          const result = await fn();
          await repo.finishIdem(key, { status: 'succeeded', response: result ?? null, nowIso: iso() });
          return { result, replayed: false, key };
        } catch (e) {
          await repo.finishIdem(key, { status: e.retryable ? 'failed_retryable' : 'failed', response: { error: serializeError(e) }, nowIso: iso() });
          throw e;
        }
      }
      if (record.requestHash !== requestHash) {
        throw perr('IDEMPOTENCY_KEY_REUSED', 'Ключ идемпотентности уже использован для другого запроса', 422, { key });
      }
      if (record.status === 'succeeded') return { result: record.response, replayed: true, key };
      if (record.status === 'failed') throw restoreError(record.response?.error);
      if (Date.now() > deadline) throw perr('IN_PROGRESS', 'Операция с этим ключом ещё выполняется, повторите позже', 409, { key });
      await realSleep(cfg.pollMs);
    }
  }

  /** Вызов банка с ретраями (тот же ключ) и учётом здоровья API. */
  async function bankCall(op, args) {
    const res = await withRetry(() => bank[op](args), {
      ...cfg.retry,
      sleep: sleep || realSleep,
      onError: async (e, attempt, retryable) => {
        if (retryable) {
          await health.recordFailure(e).catch(() => {});
          log?.warn(`payments: bank.${op} попытка ${attempt + 1}: ${e.code}`);
        }
      },
    });
    await health.recordSuccess(res?.latencyMs ?? null).catch(() => {});
    return res;
  }

  // ---------------- чтение ----------------

  async function fallbackState() {
    return (await repo.getState('fallback')) || { active: false, history: [] };
  }

  async function getPayment(orderId) {
    const p = await repo.getPayment(String(orderId));
    if (!p) throw perr('PAYMENT_NOT_FOUND', 'Платёж по рейсу не найден', 404, { orderId });
    return p;
  }

  async function view(p, { withLegs = true } = {}) {
    const [legs, penalties, demurrage, disputes, fb] = await Promise.all([
      withLegs ? repo.listLegs(p.orderId) : [],
      withLegs ? repo.listPenalties(p.orderId) : [],
      withLegs ? repo.listDemurrage(p.orderId) : [],
      withLegs ? repo.listDisputes({ orderId: p.orderId }) : [],
      fallbackState(),
    ]);
    let preview = null;
    let previewError = null;
    try {
      // расчёт зафиксирован первой попыткой расщепления — показываем его, а не пересчёт (иначе UI разойдётся с банком)
      if (p.settlement?.planned) throw Object.assign(new Error('frozen'), { frozen: true });
      const bp = effectiveCommissionBp(p.tariffBp, { fallbackActive: fb.active });
      preview = computeSettlement({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop, commissionBp: bp, heldKop: p.heldKop, carrierOverrideKop: p.arbiterDecision?.carrierOverrideKop ?? null });
    } catch (e) {
      if (e.frozen) preview = p.settlement;
      else previewError = e.message;
    }
    return {
      ...p,
      statusLabel: PAYMENT_STATUS_LABELS[p.status] || p.status,
      carrier: p.carrier ? { ...p.carrier, account: maskAccount(p.carrier.account) } : null,
      preview,
      previewError,
      ...(withLegs
        ? {
            legs: legs.map((l) => ({ ...l, recipient: l.recipient?.account ? { ...l.recipient, account: maskAccount(l.recipient.account) } : l.recipient })),
            penalties,
            demurrage,
            disputes,
          }
        : {}),
    };
  }

  // ---------------- регистрация рейса ----------------

  async function resolveCarrier(input) {
    if (!input) return null;
    if (typeof input === 'object') return validateRecipient(input);
    const org = await repo.lookupOrg(String(input));
    if (!org) return null;
    return validateRecipient({ legalForm: org.legalForm, inn: org.inn, account: org.bankAccount, bik: org.bankBik, name: org.name, orgId: org.id });
  }

  async function ensurePayment(orderId, input = {}, actor = SYSTEM) {
    orderId = String(orderId);
    const existing = await repo.getPayment(orderId);
    if (existing) return existing;
    let src = { ...input };
    if (src.freightKop === undefined && src.freightRub === undefined) {
      const o = await repo.lookupOrder(orderId);
      if (!o) throw perr('ORDER_DATA_REQUIRED', 'Нет данных рейса: укажите freightRub и tariff', 400);
      src = { customerId: o.customerOrgId, carrierId: o.carrierOrgId, freightKop: o.freightKop, tariff: o.tariff, commissionBp: o.commissionBp, ...src };
    }
    const freightKop = src.freightKop !== undefined ? assertKop(Number(src.freightKop), 'freightKop') : rubToKop(src.freightRub, 'freightRub');
    if (freightKop <= 0) throw perr('INVALID_AMOUNT', 'Фрахт должен быть больше нуля', 400);
    let tariff = await commission.resolve(normalizeTariffCode(src.tariff || 'start'), { customerId: src.customerId });
    const orderBp = src.commissionBp === undefined || src.commissionBp === null ? null : Number(src.commissionBp);
    if (Number.isInteger(orderBp) && orderBp >= 0 && orderBp <= 10000) tariff = { ...tariff, commissionBp: orderBp, source: 'order' };
    let carrier = null;
    if (src.carrier || src.carrierId) {
      try {
        carrier = await resolveCarrier(src.carrier || src.carrierId);
      } catch (e) {
        if (src.carrier) throw e; // явно переданные реквизиты — сразу ошибка; из БД — проверим при назначении
      }
    }
    const demurrage = await repo.listDemurrage(orderId);
    const t = iso();
    const { created, payment } = await repo.insertPayment({
      orderId,
      customerId: src.customerId ? String(src.customerId) : null,
      carrierId: src.carrierId ? String(src.carrierId) : carrier?.orgId ?? null,
      payerId: String(src.payerId || src.customerId || `customer:${orderId}`),
      tariff: tariff.code,
      tariffBp: tariff.commissionBp,
      tariffSource: tariff.source,
      freightKop,
      demurrageKop: demurrage.reduce((a, d) => a + d.amountKop, 0),
      penaltyKop: 0,
      heldKop: 0,
      status: 'new',
      bank: bank.name,
      carrier,
      settlementRev: 1,
      reserveAttempt: 1,
      attempts: 0,
      createdAt: t,
      updatedAt: t,
    });
    if (created) await audit(actor, 'payment_registered', orderId, { freightKop, tariff: tariff.code, tariffBp: tariff.commissionBp, tariffSource: tariff.source });
    return payment;
  }

  // ---------------- резерв ----------------

  async function reserve(orderId, input = {}, actor = SYSTEM) {
    let p = await ensurePayment(orderId, input, actor);
    orderId = p.orderId;
    if (!['new', 'failed', 'reserving'].includes(p.status)) {
      if (p.status === 'cancelled') throw perr('ORDER_CANCELLED', 'Рейс отменён', 409);
      return { ...(await reserveSummary(p)), alreadyReserved: true };
    }
    const fb = await fallbackState();
    const r = computeReserve({ freightKop: p.freightKop, commissionBp: effectiveCommissionBp(p.tariffBp, { fallbackActive: fb.active }) });
    const key = `reserve:${orderId}:a${p.reserveAttempt}`;
    const { result, replayed } = await runIdempotent(
      { key, operation: 'bank.reserve', orderId, request: { orderId, payerId: p.payerId, holdKop: r.holdKop } },
      async () => {
        const locked = await repo.updatePayment(orderId, { status: 'reserving', updatedAt: iso() }, { expectStatus: ['new', 'failed', 'reserving'] });
        if (!locked) throw perr('CONFLICT', 'Статус платежа изменился, обновите страницу', 409);
        try {
          const res = await bankCall('reserve', { idempotencyKey: key, orderId, payerId: p.payerId, amountKop: r.holdKop });
          const t = iso();
          await repo.upsertLeg({ orderId, kind: 'reserve', amountKop: r.holdKop, recipient: { type: 'nominal', bank: bank.name }, status: 'done', bankOperationId: res.operationId, idempotencyKey: key, createdAt: t, updatedAt: t });
          await repo.updatePayment(orderId, { status: 'reserved', heldKop: r.holdKop, dealId: res.dealId, lastError: null, updatedAt: t }, { expectStatus: 'reserving' });
          await audit(actor, 'reserved', orderId, { key, holdKop: r.holdKop, freightKop: r.freightKop, commissionKop: r.commissionKop, dealId: res.dealId, operationId: res.operationId });
          return { orderId, dealId: res.dealId, operationId: res.operationId, freightKop: r.freightKop, commissionBp: r.commissionBp, commissionKop: r.commissionKop, holdKop: r.holdKop };
        } catch (e) {
          const final = !e.retryable;
          await repo.updatePayment(orderId, { status: final ? 'failed' : 'new', lastError: serializeError(e), ...(final ? { reserveAttempt: p.reserveAttempt + 1 } : {}), updatedAt: iso() }, { expectStatus: 'reserving' });
          await audit(actor, 'reserve_failed', orderId, { key, code: e.code, message: e.message, retryable: Boolean(e.retryable) });
          throw e;
        }
      },
    );
    if (!replayed) await emit('order.reserved', { orderId, amountKop: result.holdKop, holdKop: result.holdKop, freightKop: result.freightKop, commissionKop: result.commissionKop, dealId: result.dealId, bank: bank.name, at: iso() });
    p = await repo.getPayment(orderId);
    return { ...result, status: p.status, replayed };
  }

  async function reserveSummary(p) {
    const leg = (await repo.listLegs(p.orderId)).find((l) => l.kind === 'reserve' && l.status === 'done');
    return { orderId: p.orderId, dealId: p.dealId, operationId: leg?.bankOperationId ?? null, freightKop: p.freightKop, holdKop: p.heldKop, status: p.status };
  }

  // ---------------- реквизиты перевозчика ----------------

  async function setCarrier(orderId, input, actor = SYSTEM) {
    const p = await getPayment(orderId);
    if (!PRE_SETTLEMENT.includes(p.status) && p.status !== 'disputed') throw perr('LOCKED', 'Расчёт уже выполняется или завершён', 409);
    let carrier;
    try {
      carrier = await resolveCarrier(input?.carrier ?? input?.carrierId ?? input);
    } catch (e) {
      await audit(actor, 'carrier_rejected', p.orderId, { code: e.code, message: e.message });
      throw e;
    }
    if (!carrier) throw perr('RECIPIENT_INVALID', 'Перевозчик не найден', 404);
    const upd = await repo.updatePayment(p.orderId, { carrier, carrierId: carrier.orgId || p.carrierId || input?.carrierId || null, updatedAt: iso() });
    await audit(actor, 'carrier_set', p.orderId, { legalForm: carrier.legalForm, account: maskAccount(carrier.account) });
    return upd;
  }

  // ---------------- простой и штрафы ----------------

  function normalizeDemurrage(payload = {}) {
    const orderId = String(payload.orderId ?? payload.order_id ?? '');
    if (!orderId) return null;
    const zone = payload.zone ?? payload.kind ?? payload.stage ?? null;
    const minutes = Math.max(0, Math.round(Number(payload.billableMinutes ?? payload.billable_minutes ?? payload.minutes ?? payload.demurrage_minutes ?? 0)));
    let amountKop = payload.amountKop ?? payload.amount_kop ?? payload.demurrageKop ?? payload.demurrage_kop;
    if (amountKop === undefined && payload.amountRub !== undefined) amountKop = rubToKop(payload.amountRub);
    if (amountKop === undefined) {
      const rate = Number(payload.rateKopPerHour ?? payload.rate_kop_per_hour ?? cfg.demurrageRateKopPerHour);
      amountKop = Number((BigInt(minutes) * BigInt(Math.round(rate)) + 30n) / 60n);
    }
    amountKop = assertKop(Number(amountKop), 'demurrage');
    const accrualId = String(payload.accrualId ?? payload.accrual_id ?? payload.eventId ?? payload.event_id ?? `${orderId}:${zone || 'total'}`);
    return { orderId, accrualId, zone, minutes, amountKop };
  }

  /** Событие driver `demurrage.accrued`: upsert по accrualId, пересчёт суммы простоя в платеже. */
  async function onDemurrage(payload) {
    const d = normalizeDemurrage(payload);
    if (!d) return { ignored: 'no_order' };
    const p = await repo.getPayment(d.orderId);
    if (p && (!PRE_SETTLEMENT.includes(p.status) || p.settlement)) {
      await audit(SYSTEM, 'demurrage_ignored', d.orderId, { ...d, reason: 'расчёт уже зафиксирован' });
      return { ignored: 'settlement_locked' };
    }
    const changed = await repo.upsertDemurrage({ ...d, receivedAt: iso() });
    if (!changed) return { duplicate: true };
    // driver присылает и итог по рейсу (downtimeKop) — он авторитетен; иначе сумма по accrualId
    const sum = (await repo.listDemurrage(d.orderId)).reduce((a, x) => a + x.amountKop, 0);
    const tripTotal = payload.downtimeKop ?? payload.downtime_kop;
    const total = Number.isSafeInteger(tripTotal) && tripTotal >= 0 ? tripTotal : sum;
    if (p) await repo.updatePayment(d.orderId, { demurrageKop: total, updatedAt: iso() }, { expectStatus: PRE_SETTLEMENT });
    await audit(SYSTEM, 'demurrage_accrued', d.orderId, { ...d, totalKop: total });
    return { demurrageKop: total };
  }

  async function addPenalty(orderId, { ruleCode, hours, amountRub, amountKop, note } = {}, actor = SYSTEM) {
    const p = await getPayment(orderId);
    if (!PRE_SETTLEMENT.includes(p.status) || p.settlement) throw perr('LOCKED', 'Расчёт уже зафиксирован — штраф только через спор', 409);
    const pen = computePenalty(ruleCode, { freightKop: p.freightKop, hours, amountKop: amountKop ?? (amountRub !== undefined ? rubToKop(amountRub) : undefined) });
    computeTotal({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop + pen.amountKop }); // штраф > итога → 409
    const row = await repo.addPenalty({ orderId: p.orderId, ruleCode, amountKop: pen.amountKop, note: note ? String(note).slice(0, 500) : null, createdBy: actor.id, createdAt: iso() });
    const sum = (await repo.listPenalties(p.orderId)).reduce((a, x) => a + x.amountKop, 0);
    await repo.updatePayment(p.orderId, { penaltyKop: sum, updatedAt: iso() });
    await audit(actor, 'penalty_added', p.orderId, { ruleCode, amountKop: pen.amountKop, totalPenaltyKop: sum });
    return { penalty: row, penaltyKop: sum };
  }

  // ---------------- выгрузка, акцепт, авторизация DLT ----------------

  async function markUnloaded(orderId, { at } = {}, actor = SYSTEM) {
    const p = await repo.getPayment(String(orderId));
    if (!p) return null;
    const unloadedAt = at ? iso(Date.parse(at)) : iso();
    const autoAcceptAt = iso(Date.parse(unloadedAt) + cfg.autoAcceptHours * HOUR);
    const upd = await repo.updatePayment(p.orderId, { status: 'awaiting_acceptance', unloadedAt, autoAcceptAt, updatedAt: iso() }, { expectStatus: 'reserved' });
    if (!upd) {
      if (p.status === 'disputed' && !p.unloadedAt) await repo.updatePayment(p.orderId, { unloadedAt, autoAcceptAt, updatedAt: iso() });
      return p;
    }
    await audit(actor, 'unloaded', p.orderId, { unloadedAt, autoAcceptAt, autoAcceptHours: cfg.autoAcceptHours });
    return upd;
  }

  async function accept(orderId, { mode = 'customer' } = {}, actor = SYSTEM) {
    const p = await getPayment(orderId);
    if (await repo.getOpenDispute(p.orderId)) throw perr('DISPUTE_OPEN', 'По рейсу открыт спор — приёмка заблокирована', 409);
    const upd = await repo.updatePayment(p.orderId, { status: 'accepted', acceptedAt: iso(), acceptMode: mode, updatedAt: iso() }, { expectStatus: 'awaiting_acceptance' });
    if (!upd) {
      if (['accepted', 'settling', 'settled', 'settled_manual'].includes(p.status)) return { payment: p, alreadyAccepted: true };
      throw perr('INVALID_STATE', `Приёмка невозможна в статусе «${PAYMENT_STATUS_LABELS[p.status]}»`, 409);
    }
    await audit(actor, mode === 'auto' ? 'auto_accepted' : 'accepted', p.orderId, { mode, autoAcceptAt: p.autoAcceptAt });
    await emit('payments.accepted', { orderId: p.orderId, mode, at: upd.acceptedAt });
    const settle = await trySettle(p.orderId).catch((e) => ({ settled: false, error: serializeError(e) }));
    return { payment: await repo.getPayment(p.orderId), settle };
  }

  /** Событие `payment.authorized` (DLT-смарт-контракт): проверка суммы → расщепление. */
  async function onAuthorized(payload = {}) {
    const orderId = String(payload.orderId ?? payload.order_id ?? '');
    const p = orderId && (await repo.getPayment(orderId));
    if (!p) {
      await audit(SYSTEM, 'authorized_unknown_order', orderId || null, { payload: { amount_kop: payload.amount_kop ?? payload.amountKop ?? null } });
      return { ignored: 'unknown_order' };
    }
    if (p.authorizedAt) {
      await audit(SYSTEM, 'authorized_duplicate', p.orderId, {});
      return { duplicate: true, settle: await trySettle(p.orderId).catch((e) => ({ settled: false, error: serializeError(e) })) };
    }
    const dltAmount = payload.amountKop ?? payload.amount_kop ?? null;
    const ours = computeTotal({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop });
    const t = iso();
    const authorizedAmountKop = dltAmount !== null ? Number(dltAmount) : ours.totalKop;
    await repo.updatePayment(p.orderId, { authorizedAt: payload.authorizedAt ?? payload.authorized_at ?? t, authorizedAmountKop, updatedAt: t });
    if (authorizedAmountKop !== ours.totalKop) {
      // Смарт-контракт авторизует рейс один раз (повтор вернёт прежнюю сумму без нового сигнала),
      // поэтому расхождение не ждём «второго сигнала», а отдаём арбитру через спор.
      const r = await holdForMismatch(p.orderId, { dltAmountKop: authorizedAmountKop, ledgerTotalKop: ours.totalKop, breakdown: payload.breakdown ?? null, stage: 'authorization', at: t });
      return { held: true, mismatch: r.mismatch, dispute: r.dispute };
    }
    await audit(SYSTEM, 'authorized', p.orderId, { amountKop: ours.totalKop, source: payload.source || 'dlt' });
    const settle = await trySettle(p.orderId).catch((e) => ({ settled: false, error: serializeError(e) }));
    return { authorized: true, settle };
  }

  /** Сумма, которую платёжный модуль собирается провести (для DLT claimed_amount_kop). */
  async function claimedAmount(orderId) {
    const p = await getPayment(orderId);
    return computeTotal({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop }).totalKop;
  }

  // ---------------- расщепление ----------------

  /** Сумма DLT ≠ ледгер: флаг для сверки, алерт и спор от имени системы — решение принимает арбитр. */
  async function holdForMismatch(orderId, mismatch) {
    await repo.updatePayment(orderId, { authMismatch: mismatch, updatedAt: iso() });
    await audit(SYSTEM, 'authorization_mismatch', orderId, mismatch);
    await emit('payments.alert', { type: 'authorization_mismatch', orderId, ...mismatch });
    const reason = `Сумма к выплате ${(mismatch.ledgerTotalKop / 100).toFixed(2)} ₽ не совпадает с авторизованной смарт-контрактом DLT ${(mismatch.dltAmountKop / 100).toFixed(2)} ₽${mismatch.stage === 'settlement' ? ' (простой/штраф изменились после авторизации)' : ''}`;
    let dispute = null;
    try {
      ({ dispute } = await openDispute(orderId, { reason }, SYSTEM));
    } catch (e) {
      log?.warn(`payments: спор по расхождению DLT не открыт: ${e.message}`);
    }
    return { mismatch, dispute };
  }

  async function trySettle(orderId) {
    const p = await getPayment(orderId);
    if (p.status !== 'accepted') return { settled: false, reason: 'status', status: p.status };
    if (await repo.getOpenDispute(p.orderId)) return { settled: false, reason: 'dispute' };
    if (cfg.requireDltAuth && !p.arbiterDecision) {
      if (!p.authorizedAt) return { settled: false, reason: 'awaiting_dlt' };
      // итог мог измениться после авторизации (простой по закрытой зоне выгрузки, штраф) — платим только авторизованное
      const total = computeTotal({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop }).totalKop;
      if (p.authorizedAmountKop !== null && p.authorizedAmountKop !== undefined && p.authorizedAmountKop !== total) {
        const r = await holdForMismatch(p.orderId, { dltAmountKop: p.authorizedAmountKop, ledgerTotalKop: total, stage: 'settlement', at: iso() });
        return { settled: false, reason: 'auth_mismatch', mismatch: r.mismatch };
      }
    }
    return executeSplit(p);
  }

  function planSettlement(p, fallbackActive) {
    if (p.settlement && p.settlement.rev === p.settlementRev && p.settlement.planned) return p.settlement;
    const s = computeSettlement({
      freightKop: p.freightKop,
      demurrageKop: p.demurrageKop,
      penaltyKop: p.penaltyKop,
      commissionBp: effectiveCommissionBp(p.tariffBp, { fallbackActive }),
      heldKop: p.heldKop,
      carrierOverrideKop: p.arbiterDecision?.carrierOverrideKop ?? null,
    });
    return { ...s, rev: p.settlementRev, planned: true, decision: p.arbiterDecision?.decision ?? null, fallback: Boolean(fallbackActive) };
  }

  async function executeSplit(p0) {
    const orderId = p0.orderId;
    const fb = await fallbackState();
    const plan = planSettlement(p0, fb.active);
    if (plan.carrierKop > 0) {
      try {
        if (!p0.carrier) throw perr('NO_CARRIER', 'Не указаны реквизиты перевозчика (р/с ИП/ООО)', 409);
        validateRecipient(p0.carrier); // повторная проверка перед деньгами: физлица/карты — отказ
      } catch (e) {
        await repo.updatePayment(orderId, { lastError: serializeError(e), nextRetryAt: iso(now() + HOUR), updatedAt: iso() }, { expectStatus: 'accepted' });
        await audit(SYSTEM, 'settle_blocked', orderId, { code: e.code, message: e.message });
        throw e;
      }
    }
    const p = await repo.updatePayment(orderId, { status: 'settling', prevStatus: 'accepted', settlement: plan, updatedAt: iso() }, { expectStatus: 'accepted' });
    if (!p) return { settled: false, reason: 'busy' };
    const rev = plan.rev;
    try {
      await runIdempotent({ key: `confirm:${orderId}`, operation: 'bank.confirm', orderId, request: { dealId: p.dealId } }, () =>
        bankCall('confirm', { idempotencyKey: `confirm:${orderId}`, dealId: p.dealId }),
      );
      if (plan.topUpKop > 0) {
        const tk = `topup:${orderId}:r${rev}`;
        const { result: tr } = await runIdempotent({ key: tk, operation: 'bank.topup', orderId, request: { dealId: p.dealId, amountKop: plan.topUpKop } }, () =>
          bankCall('reserve', { idempotencyKey: tk, orderId, payerId: p.payerId, amountKop: plan.topUpKop, dealId: p.dealId }),
        );
        await repo.upsertLeg({ orderId, kind: 'topup', amountKop: plan.topUpKop, recipient: { type: 'nominal', bank: bank.name }, status: 'done', bankOperationId: tr.operationId, idempotencyKey: tk, createdAt: iso(), updatedAt: iso() });
      }
      const legs = settlementLegs(plan, { carrier: p.carrier, platform: cfg.platform, payer: { type: 'payer', id: p.payerId } });
      const sk = `split:${orderId}:r${rev}`;
      const { result: sr } = await runIdempotent(
        { key: sk, operation: 'bank.split', orderId, request: { dealId: p.dealId, legs: legs.map((l) => ({ kind: l.kind, amountKop: l.amountKop, account: l.recipient?.account || null })) } },
        () => bankCall('split', { idempotencyKey: sk, dealId: p.dealId, legs }),
      );
      return await finalizeSplit(p, plan, legs, sk, sr, 'bank');
    } catch (e) {
      const t = iso();
      const attempts = (p.attempts || 0) + 1;
      // временный сбой — экспоненциальный бэкофф до 60 мин; бизнес-отказ — повтор не раньше чем через сутки
      const backoffMin = e.retryable ? Math.min(60, cfg.settleRetryMinutes * 2 ** Math.min(attempts - 1, 4)) : 24 * 60;
      await repo.updatePayment(orderId, { status: 'accepted', lastError: serializeError(e), attempts, nextRetryAt: iso(now() + backoffMin * 60_000), updatedAt: t }, { expectStatus: 'settling' });
      await audit(SYSTEM, 'settle_failed', orderId, { code: e.code, message: e.message, retryable: Boolean(e.retryable), attempts, nextRetryInMin: backoffMin });
      throw e;
    }
  }

  async function finalizeSplit(p, plan, legs, sk, sr, mode) {
    const orderId = p.orderId;
    const t = iso();
    for (const l of legs) {
      const bl = sr?.legs?.find((x) => x.kind === l.kind);
      await repo.upsertLeg({ orderId, kind: l.kind, amountKop: l.amountKop, recipient: l.recipient, status: 'done', bankOperationId: bl?.operationId ?? sr?.operationId ?? null, idempotencyKey: `${sk}:${l.kind}`, createdAt: t, updatedAt: t });
    }
    const settlement = { ...plan, planned: false };
    const upd = await repo.updatePayment(orderId, { status: 'settled', settlement, settledAt: t, settleMode: mode, heldKop: plan.fundedKop, lastError: null, nextRetryAt: null, updatedAt: t }, { expectStatus: ['settling', 'accepted', 'disputed'] });
    await audit(SYSTEM, 'settled', orderId, { key: sk, operationId: sr?.operationId ?? null, carrierKop: plan.carrierKop, commissionKop: plan.commissionKop, commissionBp: plan.commissionBp, refundKop: plan.refundKop, topUpKop: plan.topUpKop, decision: plan.decision });
    await emit('payment.settled', {
      orderId, mode, totalKop: plan.totalKop, freightKop: plan.freightKop, demurrageKop: plan.demurrageKop, penaltyKop: plan.penaltyKop,
      carrierKop: plan.carrierKop, commissionKop: plan.commissionKop, commissionBp: plan.commissionBp, refundKop: plan.refundKop,
      decision: plan.decision, operationId: sr?.operationId ?? null, at: t,
    });
    return { settled: true, settlement, payment: upd };
  }

  // ---------------- споры ----------------

  async function openDispute(orderId, { reason } = {}, actor = SYSTEM) {
    const text = String(reason ?? '').trim();
    if (text.length < 5) throw perr('REASON_REQUIRED', 'Опишите причину спора (не короче 5 символов)', 400);
    const p = await getPayment(orderId);
    const existing = await repo.getOpenDispute(p.orderId);
    if (existing) return { dispute: existing, alreadyOpen: true };
    const frozen = await repo.updatePayment(p.orderId, { status: 'disputed', prevStatus: p.status, updatedAt: iso() }, { expectStatus: DISPUTABLE });
    if (!frozen) throw perr('INVALID_STATE', `Спор невозможен в статусе «${PAYMENT_STATUS_LABELS[p.status]}»`, 409);
    const { created, dispute } = await repo.openDispute({ orderId: p.orderId, openedBy: actor.id, openedRole: actor.role, reason: text.slice(0, 2000), openedAt: iso() });
    if (created) {
      await audit(actor, 'dispute_opened', p.orderId, { disputeId: dispute.id, prevStatus: p.status });
      await emit('dispute.opened', { orderId: p.orderId, disputeId: dispute.id, openedBy: actor.id, role: actor.role, reason: dispute.reason, frozenKop: p.heldKop, at: dispute.openedAt });
    }
    return { dispute, alreadyOpen: !created };
  }

  /**
   * Решение арбитра: carrier (в пользу перевозчика — итог целиком), customer (в пользу заказчика — полный возврат),
   * partial (перевозчику carrierAmount, остальное заказчику). Комиссия — от суммы перевозчику.
   */
  async function resolveDispute(orderId, { decision, carrierAmountRub, carrierAmountKop, comment } = {}, actor) {
    if (!['carrier', 'customer', 'partial'].includes(decision)) throw perr('INVALID_DECISION', 'Решение: carrier | customer | partial', 400);
    const p = await getPayment(orderId);
    const d = await repo.getOpenDispute(p.orderId);
    if (!d) throw perr('NO_OPEN_DISPUTE', 'Открытого спора по рейсу нет', 404);
    if (p.status !== 'disputed') throw perr('INVALID_STATE', 'Платёж не в статусе спора', 409);
    const total = computeTotal({ freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop }).totalKop;
    let override = null;
    if (decision === 'customer') override = 0;
    if (decision === 'partial') {
      override = carrierAmountKop !== undefined ? assertKop(Number(carrierAmountKop)) : rubToKop(carrierAmountRub, 'carrierAmount');
      if (override <= 0 || override >= total) throw perr('INVALID_DECISION', 'Частичное решение: сумма перевозчику должна быть больше 0 и меньше итога', 400, { totalKop: total });
    }
    // Была ли уже попытка расщепления с неизвестным исходом? Тогда сначала выясняем у банка.
    let rev = p.settlementRev;
    if (p.settlement?.planned) {
      const prevKey = `split:${p.orderId}:r${p.settlement.rev}`;
      const rec = await repo.getIdem(prevKey);
      if (rec && rec.status !== 'failed') {
        const op = await bank.findOperation(prevKey); // при сбое банка — исключение, арбитр повторит позже
        if (op) {
          const legs = settlementLegs(p.settlement, { carrier: p.carrier, platform: cfg.platform, payer: { type: 'payer', id: p.payerId } });
          await repo.resolveDispute(d.id, { decision, carrierAmountKop: override, comment: `${comment || ''} [выплата уже была проведена банком до решения]`.trim(), resolvedBy: actor.id, resolvedAt: iso() });
          await audit(actor, 'dispute_resolved_after_payout', p.orderId, { disputeId: d.id, decision, key: prevKey });
          const r = await finalizeSplit(p, p.settlement, legs, prevKey, op, 'bank');
          return { ...r, warning: 'Банк уже провёл расщепление до решения спора — нужен возврат через претензию' };
        }
      }
      rev = p.settlement.rev + 1;
    }
    const resolved = await repo.resolveDispute(d.id, { decision, carrierAmountKop: override, comment: comment ? String(comment).slice(0, 2000) : null, resolvedBy: actor.id, resolvedAt: iso() });
    if (!resolved) throw perr('CONFLICT', 'Спор уже разрешён', 409);
    const arbiterDecision = { decision, carrierOverrideKop: override, disputeId: d.id, by: actor.id, at: iso() };
    await repo.updatePayment(p.orderId, { status: 'accepted', arbiterDecision, settlementRev: rev, settlement: null, acceptedAt: p.acceptedAt || iso(), acceptMode: 'arbiter', authMismatch: null, nextRetryAt: null, updatedAt: iso() }, { expectStatus: 'disputed' });
    await audit(actor, 'dispute_resolved', p.orderId, { disputeId: d.id, decision, carrierOverrideKop: override, totalKop: total });
    await emit('payments.dispute_resolved', { orderId: p.orderId, disputeId: d.id, decision, carrierKop: override ?? total, at: iso() });
    const settle = await trySettle(p.orderId).catch((e) => ({ settled: false, error: serializeError(e) }));
    return { dispute: resolved, settle, payment: await repo.getPayment(p.orderId) };
  }

  // ---------------- отмена до выезда ----------------

  async function cancel(orderId, { reason } = {}, actor = SYSTEM) {
    const p = await getPayment(orderId);
    if (['new', 'failed'].includes(p.status)) {
      const u = await repo.updatePayment(p.orderId, { status: 'cancelled', updatedAt: iso() }, { expectStatus: ['new', 'failed'] });
      if (u) await audit(actor, 'cancelled', p.orderId, { reason: reason || null, refundKop: 0 });
      return { payment: u || (await repo.getPayment(p.orderId)), refundKop: 0 };
    }
    if (p.status === 'cancelled') return { payment: p, alreadyCancelled: true };
    if (p.status !== 'reserved') throw perr('INVALID_STATE', 'Отмена с возвратом резерва возможна только до выезда (статус «Резерв денег»)', 409);
    const locked = await repo.updatePayment(p.orderId, { status: 'settling', prevStatus: 'reserved', updatedAt: iso() }, { expectStatus: 'reserved' });
    if (!locked) throw perr('CONFLICT', 'Статус платежа изменился', 409);
    const key = `refund:${p.orderId}`;
    try {
      const { result } = await runIdempotent({ key, operation: 'bank.refund', orderId: p.orderId, request: { dealId: p.dealId, amountKop: p.heldKop } }, () =>
        bankCall('refund', { idempotencyKey: key, dealId: p.dealId, amountKop: p.heldKop }),
      );
      const t = iso();
      await repo.upsertLeg({ orderId: p.orderId, kind: 'refund', amountKop: p.heldKop, recipient: { type: 'payer', id: p.payerId }, status: 'done', bankOperationId: result.operationId, idempotencyKey: key, createdAt: t, updatedAt: t });
      const u = await repo.updatePayment(p.orderId, { status: 'cancelled', lastError: null, updatedAt: t }, { expectStatus: 'settling' });
      await audit(actor, 'cancelled', p.orderId, { reason: reason || null, refundKop: p.heldKop, key });
      return { payment: u, refundKop: p.heldKop };
    } catch (e) {
      await repo.updatePayment(p.orderId, { status: 'reserved', lastError: serializeError(e), updatedAt: iso() }, { expectStatus: 'settling' });
      throw e;
    }
  }

  // ---------------- fallback ----------------

  async function setFallback({ active, reason } = {}, actor) {
    const fb = await fallbackState();
    const h = await health.evaluate();
    const t = iso();
    if (active) {
      if (fb.active) return { fallback: fb, health: h, alreadyActive: true };
      const why = String(reason ?? '').trim();
      if (why.length < 5) throw perr('REASON_REQUIRED', 'Укажите причину включения fallback (не короче 5 символов)', 400);
      if (!h.slaBreached) {
        throw perr('FALLBACK_NOT_ALLOWED', `Рубильник доступен при сбое API банка дольше ${cfg.fallbackOutageHours} ч (сейчас: ${h.status === 'down' ? h.outageMinutes + ' мин' : 'банк работает'})`, 409, { health: h });
      }
      const next = { active: true, activatedAt: t, activatedBy: actor.id, activatedByName: actor.name ?? null, activatedRole: actor.role, reason: why, outageMinutes: h.outageMinutes, downSince: h.downSince, commissionBp: 0, history: [{ action: 'on', at: t, by: actor.id, reason: why, outageMinutes: h.outageMinutes }, ...(fb.history || [])].slice(0, 50) };
      await repo.setState('fallback', next);
      await audit(actor, 'fallback_on', null, { reason: why, outageMinutes: h.outageMinutes, downSince: h.downSince, commissionBp: 0 });
      await emit('fallback.triggered', { active: true, by: actor.id, role: actor.role, reason: why, outageMinutes: h.outageMinutes, downSince: h.downSince, commissionBp: 0, at: t });
      return { fallback: next, health: h };
    }
    if (!fb.active) return { fallback: fb, health: h, alreadyInactive: true };
    const next = { ...fb, active: false, deactivatedAt: t, deactivatedBy: actor.id, history: [{ action: 'off', at: t, by: actor.id, reason: reason || null }, ...(fb.history || [])].slice(0, 50) };
    await repo.setState('fallback', next);
    await audit(actor, 'fallback_off', null, { reason: reason || null });
    await emit('payments.fallback_released', { by: actor.id, at: t });
    return { fallback: next, health: h };
  }

  /** Ручное закрытие рейса арбитром в режиме fallback: комиссия 0%, журнал «кто, когда, почему». */
  async function manualClose(orderId, { reason } = {}, actor) {
    const fb = await fallbackState();
    if (!fb.active) throw perr('FALLBACK_INACTIVE', 'Ручное закрытие доступно только при включённом fallback-рубильнике', 409);
    const why = String(reason ?? '').trim();
    if (why.length < 5) throw perr('REASON_REQUIRED', 'Укажите причину ручного закрытия (не короче 5 символов)', 400);
    const p = await getPayment(orderId);
    if (p.status === 'settled_manual') return { payment: p, alreadyClosed: true };
    if (await repo.getOpenDispute(p.orderId)) throw perr('DISPUTE_OPEN', 'Сначала вынесите решение по спору', 409);
    const s = computeSettlement({
      freightKop: p.freightKop, demurrageKop: p.demurrageKop, penaltyKop: p.penaltyKop,
      commissionBp: effectiveCommissionBp(p.tariffBp, { fallbackActive: true }),
      heldKop: p.heldKop, carrierOverrideKop: p.arbiterDecision?.carrierOverrideKop ?? null,
    });
    if (s.carrierKop > 0) {
      if (!p.carrier) throw perr('NO_CARRIER', 'Не указаны реквизиты перевозчика', 409);
      validateRecipient(p.carrier);
    }
    const locked = await repo.updatePayment(p.orderId, { status: 'settling', prevStatus: p.status, updatedAt: iso() }, { expectStatus: MANUAL_CLOSABLE });
    if (!locked) throw perr('INVALID_STATE', `Ручное закрытие невозможно в статусе «${PAYMENT_STATUS_LABELS[p.status]}»`, 409);
    let priorUnknown = false;
    if (p.settlement?.planned) {
      const rec = await repo.getIdem(`split:${p.orderId}:r${p.settlement.rev}`);
      priorUnknown = Boolean(rec && rec.status !== 'failed');
    }
    const t = iso();
    const legs = settlementLegs(s, { carrier: p.carrier, platform: cfg.platform, payer: { type: 'payer', id: p.payerId } });
    for (const l of legs) {
      await repo.upsertLeg({ orderId: p.orderId, kind: l.kind, amountKop: l.amountKop, recipient: l.recipient, status: 'manual', bankOperationId: null, idempotencyKey: `manual:${p.orderId}:${l.kind}`, createdAt: t, updatedAt: t });
    }
    const settlement = { ...s, planned: false, manual: true, fallback: true, rev: p.settlementRev, decision: p.arbiterDecision?.decision ?? null };
    const upd = await repo.updatePayment(p.orderId, { status: 'settled_manual', settlement, settledAt: t, settleMode: 'manual', lastError: null, nextRetryAt: null, updatedAt: t }, { expectStatus: 'settling' });
    const h = await health.status();
    await repo.addManualClosure({ orderId: p.orderId, closedBy: actor.id, closedRole: actor.role, closedAt: t, reason: why, carrierKop: s.carrierKop, commissionKop: s.commissionKop, refundKop: s.refundKop, outageMinutes: h.outageMinutes });
    await audit(actor, 'manual_close', p.orderId, { closedByName: actor.name ?? null, reason: why, carrierKop: s.carrierKop, commissionKop: s.commissionKop, refundKop: s.refundKop, outageMinutes: h.outageMinutes, priorAttemptUnknown: priorUnknown });
    await emit('payment.settled', {
      orderId: p.orderId, mode: 'manual', totalKop: s.totalKop, freightKop: s.freightKop, demurrageKop: s.demurrageKop, penaltyKop: s.penaltyKop,
      carrierKop: s.carrierKop, commissionKop: s.commissionKop, commissionBp: 0, refundKop: s.refundKop, closedBy: actor.id, reason: why, at: t,
    });
    return { payment: upd, settlement, ...(priorUnknown ? { warning: 'Была попытка расщепления через банк с неизвестным исходом — проверить выпиской перед ручной выплатой' } : {}) };
  }

  // ---------------- сверка ----------------

  async function reconcile(actor = SYSTEM) {
    const legs = await repo.listLegs();
    const statement = await bankCall('getStatement', {});
    const byKey = new Map(statement.map((s) => [s.idempotencyKey, s]));
    const referenced = new Set();
    const issues = [];
    for (const l of legs) {
      if (l.status === 'manual') {
        issues.push({ severity: 'info', type: 'manual_unverified', orderId: l.orderId, kind: l.kind, amountKop: l.amountKop, message: 'Ручная выплата (fallback) — сверить по выписке вручную' });
        continue;
      }
      if (l.status !== 'done') continue;
      const m = /^(split:.+:r\d+):(carrier|platform|refund)$/.exec(l.idempotencyKey);
      const opKey = m ? m[1] : l.idempotencyKey;
      referenced.add(opKey);
      const op = byKey.get(opKey);
      if (!op) {
        issues.push({ severity: 'error', type: 'missing_in_bank', orderId: l.orderId, kind: l.kind, key: opKey, amountKop: l.amountKop, message: 'Операция есть в ледгере, но нет в выписке банка' });
        continue;
      }
      const bankAmount = m ? op.legs?.find((x) => x.kind === l.kind)?.amountKop : op.amountKop;
      if (bankAmount !== l.amountKop) issues.push({ severity: 'error', type: 'amount_mismatch', orderId: l.orderId, kind: l.kind, key: opKey, ledgerKop: l.amountKop, bankKop: bankAmount ?? null, message: 'Сумма в ледгере и в выписке банка различается' });
    }
    for (const s of statement) {
      if (['reserve', 'split', 'refund'].includes(s.type) && !referenced.has(s.idempotencyKey)) {
        issues.push({ severity: 'error', type: 'missing_in_ledger', key: s.idempotencyKey, operationId: s.operationId, amountKop: s.amountKop ?? s.legs?.reduce((a, x) => a + x.amountKop, 0) ?? null, message: 'Операция есть в выписке банка, но не отражена в ледгере (например, таймаут без повтора)' });
      }
    }
    const byOrder = new Map();
    for (const l of legs) {
      if (!['done', 'manual'].includes(l.status)) continue;
      const o = byOrder.get(l.orderId) || { in: 0, out: 0 };
      if (['reserve', 'topup'].includes(l.kind)) o.in += l.amountKop;
      else o.out += l.amountKop;
      byOrder.set(l.orderId, o);
    }
    for (const p of await repo.listPayments({ status: ['settled', 'settled_manual', 'cancelled'], limit: 10000 })) {
      const o = byOrder.get(p.orderId) || { in: 0, out: 0 };
      if (o.in !== o.out) issues.push({ severity: 'error', type: 'unbalanced', orderId: p.orderId, inKop: o.in, outKop: o.out, message: 'Сумма выплат не равна сумме резерва и доначислений' });
    }
    for (const p of await repo.listPayments({ limit: 10000 })) {
      if (p.authMismatch) issues.push({ severity: 'warning', type: 'dlt_amount_mismatch', orderId: p.orderId, ...p.authMismatch, message: 'Сумма авторизации DLT не совпала с ледгером' });
    }
    const chain = verifyAuditChain(await repo.allAudit());
    if (!chain.ok) issues.push({ severity: 'error', type: 'audit_chain_broken', brokenAt: chain.brokenAt, message: 'Нарушена цепочка хэшей аудит-журнала' });
    const report = {
      at: iso(), bank: bank.name, ledgerLegs: legs.length, bankOperations: statement.length,
      ok: !issues.some((i) => i.severity === 'error'), errors: issues.filter((i) => i.severity === 'error').length,
      issues, auditChain: chain,
    };
    await repo.setState('last_reconcile', report);
    await audit(actor, 'reconcile', null, { ok: report.ok, errors: report.errors, ledgerLegs: report.ledgerLegs, bankOperations: report.bankOperations });
    return report;
  }

  // ---------------- планировщик ----------------

  /**
   * Восстановление после падения процесса посреди операции: «settling»/«reserving» дольше 15 мин → предыдущий статус.
   * Повтор безопасен — банковские операции идемпотентны по ключу (повтор вернёт уже проведённый результат).
   */
  async function recoverStale(staleMs = 15 * 60_000) {
    const cutoff = iso(now() - staleMs); // updatedAt пишется по часам сервиса
    const out = [];
    for (const p of await repo.listPayments({ status: ['settling', 'reserving'], limit: 1000 })) {
      if (!p.updatedAt || p.updatedAt > cutoff) continue;
      const back = p.status === 'reserving' ? 'new' : p.prevStatus && p.prevStatus !== 'settling' ? p.prevStatus : 'accepted';
      const u = await repo.updatePayment(p.orderId, { status: back, nextRetryAt: null, updatedAt: iso() }, { expectStatus: p.status });
      if (u) {
        out.push(p.orderId);
        await audit(SYSTEM, 'stale_recovered', p.orderId, { from: p.status, to: back });
      }
    }
    return out;
  }

  let ticking = false;
  /** Идемпотентный тик: пинг банка, SLA-алерты, автоакцепт, повтор расщеплений. Параллельный тик пропускается. */
  async function tick({ ping = true } = {}) {
    if (ticking) return { skipped: true };
    ticking = true;
    const out = { at: iso(), autoAccepted: [], settled: [], errors: [] };
    try {
      if (ping) {
        try {
          const r = await bank.ping();
          await health.recordSuccess(r?.latencyMs ?? null);
        } catch (e) {
          if (e.retryable !== false) await health.recordFailure(e);
        }
      }
      out.health = await health.evaluate();
      out.recovered = await recoverStale();
      for (const p of await repo.dueAutoAccept(iso())) {
        try {
          if (await repo.getOpenDispute(p.orderId)) continue;
          const r = await accept(p.orderId, { mode: 'auto' }, SYSTEM);
          if (!r.alreadyAccepted) out.autoAccepted.push(p.orderId);
          if (r.settle?.settled) out.settled.push(p.orderId);
        } catch (e) {
          out.errors.push({ orderId: p.orderId, code: e.code, message: e.message });
        }
      }
      for (const p of await repo.dueRetry(iso())) {
        if (out.settled.includes(p.orderId) || out.autoAccepted.includes(p.orderId)) continue;
        try {
          const r = await trySettle(p.orderId);
          if (r.settled) out.settled.push(p.orderId);
        } catch (e) {
          out.errors.push({ orderId: p.orderId, code: e.code, message: e.message });
        }
      }
      return out;
    } finally {
      ticking = false;
    }
  }

  async function list(filter = {}) {
    const rows = await repo.listPayments(filter);
    return Promise.all(rows.map((p) => view(p, { withLegs: false })));
  }

  return {
    cfg,
    health,
    runIdempotent,
    ensurePayment,
    reserve,
    setCarrier,
    onDemurrage,
    addPenalty,
    markUnloaded,
    accept,
    onAuthorized,
    claimedAmount,
    trySettle,
    openDispute,
    resolveDispute,
    cancel,
    setFallback,
    fallbackState,
    manualClose,
    reconcile,
    tick,
    list,
    get: async (orderId) => view(await getPayment(orderId)),
    raw: getPayment,
    listDisputes: (f) => repo.listDisputes(f),
    listAudit: (f) => repo.listAudit(f),
    verifyAudit: async () => verifyAuditChain(await repo.allAudit()),
    listManualClosures: () => repo.listManualClosures(),
    penaltyRules: () => Object.values(PENALTY_RULES),
    audit,
  };
}
