// HTTP API модуля payments. Хендлер ядра: async (rq) => объект (200 JSON); ошибки — throw с statusCode.
import { TARIFFS } from './lib/tariffs.mjs';
import { computeReserve } from './lib/calc.mjs';
import { rubToKop } from './lib/money.mjs';
import { perr } from './lib/errors.mjs';
import { PAYMENT_STATUS_LABELS } from './service.mjs';
import { BANK_ERROR_LABELS } from './adapters/bank.mjs';
import { fromOrder } from './lib/order.mjs';

const DISPUTABLE = ['reserved', 'awaiting_acceptance', 'accepted'];

export function registerRoutes(ctx, { service, repo, bank, getOrder, transitionOrder }) {
  const { router } = ctx;
  if (!router) return;
  const ADMIN = { roles: ['admin'] };
  const PARTIES = { roles: ['customer', 'carrier', 'admin'] };
  const actorOf = (rq) => ({ id: rq.user.id, role: rq.user.role, name: rq.user.full_name || null });
  const demo = () => Boolean(ctx.config?.demoMode);

  async function assertAccess(rq, orderId) {
    const u = rq.user;
    if (u.role === 'admin') return;
    const o = await getOrder(orderId);
    if (o) return void ctx.auth.assertOrderAccess(rq, o);
    const p = await repo.getPayment(String(orderId));
    const own = p && ((u.role === 'customer' && p.customerId && p.customerId === u.org_id) || (u.role === 'carrier' && p.carrierId && p.carrierId === u.org_id));
    if (!own) throw perr('PAYMENT_NOT_FOUND', 'Платёж по рейсу не найден', 404);
  }

  /** Идемпотентность API: заголовок Idempotency-Key (на пользователя). Повтор → сохранённый ответ. */
  async function idem(rq, op, orderId, fn) {
    const k = rq.headers?.['idempotency-key'];
    if (!k) return fn();
    const { result, replayed } = await service.runIdempotent(
      { key: `api:${rq.user.id}:${String(k).slice(0, 120)}`, operation: `api.${op}`, orderId, request: { orderId, body: rq.body || {} } },
      fn,
    );
    return replayed && ctx.http?.reply ? ctx.http.reply(200, result, { 'Idempotent-Replayed': 'true' }) : result;
  }

  // ---------- справочники ----------
  router.add('GET', '/api/payments/meta', {}, async () => ({
    bank: { name: bank.name, mode: bank.mode, title: bank.title },
    tariffs: Object.values(TARIFFS),
    penaltyRules: service.penaltyRules(),
    statuses: PAYMENT_STATUS_LABELS,
    bankErrors: BANK_ERROR_LABELS,
    autoAcceptHours: service.cfg.autoAcceptHours,
    fallbackOutageHours: service.cfg.fallbackOutageHours,
    requireDltAuth: service.cfg.requireDltAuth,
    demo: demo(),
  }));

  router.add('GET', '/api/payments/quote', {}, async (rq) => {
    const freightKop = rubToKop(rq.query.freightRub, 'freightRub');
    const t = TARIFFS[rq.query.tariff] || TARIFFS.start;
    const fb = await service.fallbackState();
    return { tariff: t, fallback: fb.active, ...computeReserve({ freightKop, commissionBp: fb.active ? 0 : t.commissionBp }) };
  });

  // ---------- платежи ----------
  router.add('GET', '/api/payments', PARTIES, async (rq) => {
    const u = rq.user;
    const status = rq.query.status ? String(rq.query.status).split(',') : undefined;
    const filter = { status, limit: Math.min(500, Number(rq.query.limit) || 200) };
    if (u.role === 'customer') filter.customerId = u.org_id || '__none__';
    if (u.role === 'carrier') filter.carrierId = u.org_id || '__none__';
    const all = await service.list(filter);
    const items = [];
    for (const it of all) {
      const o = await getOrder(it.orderId);
      // рейсы песочницы «Показа» (orders.sandbox) в рабочие списки не попадают (?sandbox=<id> — показать их)
      if (o && (o.sandbox || null) !== (rq.query.sandbox || null)) continue;
      if (o) it.order = { id: o.id, number: o.number, from: o.from_city, to: o.to_city, status: o.status };
      items.push(it);
    }
    return { items };
  });

  router.add('GET', '/api/payments/orders/:orderId', PARTIES, async (rq) => {
    await assertAccess(rq, rq.params.orderId);
    const p = await repo.getPayment(rq.params.orderId);
    if (!p) {
      const o = await getOrder(rq.params.orderId);
      if (!o) throw perr('PAYMENT_NOT_FOUND', 'Платёж по рейсу не найден', 404);
      // рейс есть, платежа ещё нет — показываем расчёт резерва
      const t = TARIFFS[o.tariff] || TARIFFS.start;
      const bp = Number.isInteger(o.commission_bp) ? o.commission_bp : t.commissionBp;
      return { orderId: o.id, status: 'new', statusLabel: PAYMENT_STATUS_LABELS.new, exists: false, tariff: t.code, quote: computeReserve({ freightKop: Number(o.freight_kop), commissionBp: bp }) };
    }
    return { exists: true, ...(await service.get(rq.params.orderId)) };
  });

  router.add('POST', '/api/payments/orders/:orderId/reserve', { roles: ['customer', 'admin'] }, async (rq) => {
    const orderId = rq.params.orderId;
    await assertAccess(rq, orderId);
    return idem(rq, 'reserve', orderId, async () => {
      const o = await getOrder(orderId);
      let input;
      if (o) input = fromOrder(o); // сумма — только из заказа, не из тела запроса
      else if (rq.user.role === 'admin') input = rq.body || {};
      else throw perr('ORDER_NOT_FOUND', 'Рейс не найден', 404);
      const r = await service.reserve(orderId, input, actorOf(rq));
      return { reserve: r, payment: await service.get(orderId) };
    });
  });

  router.add('POST', '/api/payments/orders/:orderId/carrier', ADMIN, async (rq) => ({
    payment: await service.get((await service.setCarrier(rq.params.orderId, rq.body || {}, actorOf(rq))).orderId),
  }));

  router.add('POST', '/api/payments/orders/:orderId/unloaded', ADMIN, async (rq) => {
    const r = await service.markUnloaded(rq.params.orderId, { at: rq.body?.at }, actorOf(rq));
    if (!r) throw perr('PAYMENT_NOT_FOUND', 'Платёж по рейсу не найден', 404);
    return { payment: await service.get(rq.params.orderId) };
  });

  router.add('POST', '/api/payments/orders/:orderId/accept', { roles: ['customer', 'admin'] }, async (rq) => {
    await assertAccess(rq, rq.params.orderId);
    return idem(rq, 'accept', rq.params.orderId, async () => {
      const r = await service.accept(rq.params.orderId, { mode: rq.user.role === 'admin' ? 'admin' : 'customer' }, actorOf(rq));
      return { settle: r.settle ?? null, alreadyAccepted: Boolean(r.alreadyAccepted), payment: await service.get(rq.params.orderId) };
    });
  });

  router.add('POST', '/api/payments/orders/:orderId/cancel', { roles: ['customer', 'admin'] }, async (rq) => {
    await assertAccess(rq, rq.params.orderId);
    return idem(rq, 'cancel', rq.params.orderId, async () => {
      const o = await getOrder(rq.params.orderId);
      if (o && !['created', 'reserved', 'cancelled'].includes(o.status)) throw perr('INVALID_STATE', 'Отмена с возвратом резерва возможна только до назначения водителя', 409);
      const r = await service.cancel(rq.params.orderId, { reason: rq.body?.reason }, actorOf(rq));
      if (o && o.status !== 'cancelled') await transitionOrder(o.id, 'cancelled', actorOf(rq), { reason: rq.body?.reason || 'Отмена заказчиком, резерв возвращён' });
      return { refundKop: r.refundKop ?? 0, payment: await service.get(rq.params.orderId) };
    });
  });

  router.add('POST', '/api/payments/orders/:orderId/penalties', ADMIN, async (rq) => {
    const r = await service.addPenalty(rq.params.orderId, rq.body || {}, actorOf(rq));
    const p = await service.raw(rq.params.orderId);
    if (ctx.orders?.patch && (await getOrder(rq.params.orderId))) {
      // штраф виден DLT-контракту и карточке рейса: penalty_kop и итог в заказе ядра
      await ctx.orders.patch(rq.params.orderId, { penalty_kop: p.penaltyKop, total_kop: p.freightKop + p.demurrageKop - p.penaltyKop }).catch(() => {});
    }
    return { ...r, payment: await service.get(rq.params.orderId) };
  });

  // ---------- споры ----------
  router.add('POST', '/api/payments/orders/:orderId/dispute', PARTIES, async (rq) => {
    const orderId = rq.params.orderId;
    await assertAccess(rq, orderId);
    return idem(rq, 'dispute', orderId, async () => {
      const reason = String(rq.body?.reason ?? '').trim();
      if (reason.length < 5) throw perr('REASON_REQUIRED', 'Опишите причину спора (не короче 5 символов)', 400);
      const p = await service.raw(orderId);
      if (p.status !== 'disputed' && !DISPUTABLE.includes(p.status)) throw perr('INVALID_STATE', `Спор невозможен в статусе «${PAYMENT_STATUS_LABELS[p.status]}»`, 409);
      const o = await getOrder(orderId);
      if (o && o.status !== 'dispute') {
        // автомат ядра проверит статус и роль; подписка order.status_changed заморозит платёж
        await ctx.orders.transition(orderId, 'dispute', actorOf(rq), { reason });
      }
      const r = await service.openDispute(orderId, { reason }, actorOf(rq));
      return { dispute: r.dispute, payment: await service.get(orderId) };
    });
  });

  router.add('POST', '/api/payments/orders/:orderId/resolve', ADMIN, async (rq) =>
    idem(rq, 'resolve', rq.params.orderId, async () => {
      const r = await service.resolveDispute(rq.params.orderId, rq.body || {}, actorOf(rq));
      return { dispute: r.dispute ?? null, settle: r.settle ?? null, warning: r.warning ?? null, payment: await service.get(rq.params.orderId) };
    }),
  );

  router.add('GET', '/api/payments/disputes', ADMIN, async (rq) => {
    const disputes = await service.listDisputes({ status: rq.query.status || undefined });
    const items = [];
    for (const d of disputes) {
      const p = await repo.getPayment(d.orderId);
      const o = await getOrder(d.orderId);
      items.push({ ...d, payment: p ? await service.get(d.orderId) : null, order: o ? { id: o.id, number: o.number, from: o.from_city, to: o.to_city, status: o.status } : null });
    }
    return { items };
  });

  // ---------- банк, fallback, ручное закрытие ----------
  router.add('GET', '/api/payments/bank', ADMIN, async () => ({
    bank: { name: bank.name, mode: bank.mode, title: bank.title, outage: bank.mock ? bank.mock.outage : undefined },
    health: await service.health.status(),
    fallback: await service.fallbackState(),
  }));

  router.add('POST', '/api/payments/fallback', ADMIN, async (rq) => service.setFallback({ active: Boolean(rq.body?.active), reason: rq.body?.reason }, actorOf(rq)));

  router.add('POST', '/api/payments/orders/:orderId/manual-close', ADMIN, async (rq) =>
    idem(rq, 'manual-close', rq.params.orderId, async () => {
      const r = await service.manualClose(rq.params.orderId, { reason: rq.body?.reason }, actorOf(rq));
      return { warning: r.warning ?? null, alreadyClosed: Boolean(r.alreadyClosed), payment: await service.get(rq.params.orderId) };
    }),
  );

  router.add('GET', '/api/payments/closures', ADMIN, async () => ({ items: await service.listManualClosures() }));

  router.add('POST', '/api/payments/tick', ADMIN, async () => service.tick());

  // ---------- аудит и сверка ----------
  router.add('GET', '/api/payments/audit', ADMIN, async (rq) => ({ items: await service.listAudit({ orderId: rq.query.orderId || undefined, limit: Math.min(1000, Number(rq.query.limit) || 200) }) }));
  router.add('GET', '/api/payments/audit/verify', ADMIN, async () => service.verifyAudit());
  router.add('POST', '/api/payments/reconcile', ADMIN, async (rq) => service.reconcile(actorOf(rq)));
  router.add('GET', '/api/payments/reconcile', ADMIN, async () => (await repo.getState('last_reconcile')) || { at: null, issues: [] });

  // ---------- демо (только мок банка и DEMO_MODE) ----------
  router.add('POST', '/api/payments/mock/outage', ADMIN, async (rq) => {
    if (!bank.mock || !demo()) throw perr('NOT_AVAILABLE', 'Имитация сбоя доступна только с мок-банком в демо-режиме', 403);
    const down = Boolean(rq.body?.down);
    bank.mock.setOutage(down);
    await service.tick();
    if (down) {
      await service.tick(); // второй неудачный пинг — статус «Сбой API»
      const m = Number(rq.body?.backdateMinutes || 0);
      if (m > 0) await service.health.backdate(m);
      await service.health.evaluate();
    }
    await service.audit(actorOf(rq), down ? 'mock_outage_on' : 'mock_outage_off', null, { backdateMinutes: rq.body?.backdateMinutes || 0 });
    return { bank: { name: bank.name, mode: bank.mode, outage: bank.mock.outage }, health: await service.health.status() };
  });

  router.add('POST', '/api/payments/orders/:orderId/mock-authorize', ADMIN, async (rq) => {
    if (!demo()) throw perr('NOT_AVAILABLE', 'Только в демо-режиме', 403);
    const amount = await service.claimedAmount(rq.params.orderId);
    await ctx.events.emit('payment.authorized', { order_id: rq.params.orderId, amount_kop: amount, source: 'demo', authorized_at: new Date(ctx.clock ? ctx.clock.nowMs() : Date.now()).toISOString() });
    return { payment: await service.get(rq.params.orderId) };
  });
}
