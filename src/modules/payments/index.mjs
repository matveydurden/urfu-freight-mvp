// Модуль payments (ТЗ 3.5): номинальный счёт, ледгер с идемпотентностью, расщепление, автоакцепт, споры, fallback.
// Подключение к ядру: маршруты /api/payments/*, подписки на события, переходы статусов рейса через ctx.orders.transition.
import { createPaymentsService } from './service.mjs';
import { createMemoryRepo } from './repo/memory.mjs';
import { createSqlRepo } from './repo/sql.mjs';
import { createBankAdapter } from './adapters/index.mjs';
import { validateRecipient } from './lib/recipient.mjs';
import { registerRoutes } from './routes.mjs';
import { fromOrder } from './lib/order.mjs';

export { fromOrder };

const SYSTEM = { id: null, role: 'system' };
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

async function resolvePlatform(ctx, env) {
  if (env.PAYMENTS_PLATFORM_ACCOUNT) {
    return validateRecipient({ legalForm: env.PAYMENTS_PLATFORM_LEGAL_FORM || 'OOO', inn: env.PAYMENTS_PLATFORM_INN, account: env.PAYMENTS_PLATFORM_ACCOUNT, bik: env.PAYMENTS_PLATFORM_BIK, name: env.PAYMENTS_PLATFORM_NAME || 'ООО-платформа' });
  }
  try {
    const org = await ctx.db?.one?.(`SELECT legal_form, inn, bank_account, bank_bik, name FROM organizations WHERE kind='platform' AND bank_account IS NOT NULL ORDER BY created_at LIMIT 1`);
    if (org) return validateRecipient({ legalForm: org.legal_form, inn: org.inn, account: org.bank_account, bik: org.bank_bik, name: org.name });
  } catch (e) {
    ctx.log?.warn('payments: реквизиты платформы не найдены в organizations, используются демо-реквизиты', { error: e.message });
  }
  return undefined; // демо-реквизиты по умолчанию из service.mjs
}

export default {
  name: 'payments',

  async register(ctx) {
    const env = ctx.config?.raw || process.env;
    const now = () => (ctx.clock ? ctx.clock.nowMs() : Date.now());
    const repo = ctx.db ? createSqlRepo(ctx.db) : createMemoryRepo();
    const bank = createBankAdapter(env, { log: ctx.log, now });
    const pricing = ctx.adapters?.has?.('pricing') ? ctx.adapters.get('pricing') : null;
    const service = createPaymentsService({
      repo,
      bank,
      events: ctx.events,
      log: ctx.log,
      now,
      pricing,
      config: {
        autoAcceptHours: ctx.config?.autoAcceptHours ?? 24,
        fallbackOutageHours: ctx.config?.fallbackOutageHours ?? 4,
        requireDltAuth: bool(env.PAYMENTS_REQUIRE_DLT, true),
        platform: await resolvePlatform(ctx, env),
        demurrageRateKopPerHour: Number(env.PAYMENTS_DEMURRAGE_RATE_KOP || 100_000),
      },
    });
    ctx.payments = service;
    ctx.adapters?.register?.('bank', bank);
    ctx.adapters?.register?.('payments', { claimedAmount: service.claimedAmount, get: service.get, health: () => service.health.status() });

    const getOrder = async (id) => {
      try { return ctx.orders ? await ctx.orders.get(id) : null; } catch { return null; }
    };
    const transitionOrder = async (orderId, to, actor, opts = {}) => {
      if (!ctx.orders) return null;
      try {
        return await ctx.orders.transition(orderId, to, actor, opts);
      } catch (e) {
        ctx.log?.warn(`payments: переход рейса → ${to} не выполнен: ${e.message}`, { orderId });
        await service.audit({ id: 'system', role: 'system' }, 'order_transition_failed', orderId, { to, error: e.message });
        return null;
      }
    };
    const safe = (name, fn) => async (payload, type) => {
      try { await fn(payload || {}, type); } catch (e) { ctx.log?.error(`payments: обработчик ${name}: ${e.message}`, { orderId: payload?.orderId ?? payload?.order_id ?? null }); }
    };

    // ---- входящие события ----
    ctx.events?.on('order.created', safe('order.created', async (p) => {
      const o = p.order || (await getOrder(p.orderId));
      if (o?.freight_kop) await service.ensurePayment(o.id || p.orderId, fromOrder(o));
    }));

    ctx.events?.on('order.status_changed', safe('order.status_changed', async (p) => {
      const orderId = p.orderId || p.order?.id;
      const o = p.order || (await getOrder(orderId));
      if (!orderId || !o) return;
      const pay = await repo.getPayment(String(orderId));
      const actor = p.actor?.role ? { id: p.actor.id ?? null, role: p.actor.role } : SYSTEM;
      switch (p.to) {
        case 'reserved':
          // рейс перевели в «Резерв денег» в обход платёжного модуля — держим деньги на номинальном счёте
          if (!pay || ['new', 'failed'].includes(pay.status)) {
            try {
              await service.reserve(orderId, fromOrder(o), SYSTEM);
            } catch (e) {
              await service.audit(SYSTEM, 'reserve_after_status_failed', orderId, { code: e.code, message: e.message });
              await ctx.events.emit('payments.alert', { type: 'reserve_failed', orderId, code: e.code });
            }
          }
          break;
        case 'assigned':
          if (o.carrier_org_id && pay && !pay.carrier) {
            await service.setCarrier(orderId, { carrierId: o.carrier_org_id }, SYSTEM).catch(() => {});
          }
          break;
        case 'unloaded':
          if (pay && !pay.carrier && o.carrier_org_id) await service.setCarrier(orderId, { carrierId: o.carrier_org_id }, SYSTEM).catch(() => {});
          await service.markUnloaded(orderId, { at: o.unloaded_at ? new Date(o.unloaded_at).toISOString() : undefined }, actor);
          break;
        case 'dispute':
          if (pay && pay.status !== 'disputed') await service.openDispute(orderId, { reason: p.reason || 'Спор открыт в карточке рейса' }, actor);
          break;
        case 'paid':
          // заказчик принял рейс в карточке ядра — это акцепт (деньги уходят только через расщепление)
          if (pay && actor.role !== 'system' && pay.status === 'awaiting_acceptance') await service.accept(orderId, { mode: 'customer' }, actor);
          break;
        case 'cancelled':
          if (pay && ['new', 'failed', 'reserved'].includes(pay.status)) await service.cancel(orderId, { reason: p.reason || 'Рейс отменён' }, actor);
          break;
        default:
      }
    }));

    ctx.events?.on('demurrage.accrued', safe('demurrage.accrued', (p) => service.onDemurrage(p)));
    ctx.events?.on('payment.authorized', safe('payment.authorized', (p) => service.onAuthorized(p)));
    ctx.events?.on('clock.advanced', safe('clock.advanced', () => service.tick()));

    // ---- свои события → статус рейса в ядре ----
    ctx.events?.on('order.reserved', safe('order.reserved', async (p) => {
      const o = await getOrder(p.orderId);
      if (o && o.status === 'created') await transitionOrder(p.orderId, 'reserved', SYSTEM, { expectedStatus: 'created', reason: `Резерв ${(p.holdKop / 100).toFixed(2)} ₽ на номинальном счёте` });
    }));
    ctx.events?.on('payment.settled', safe('payment.settled', async (p) => {
      const o = await getOrder(p.orderId);
      if (!o || ['paid', 'cancelled'].includes(o.status)) return;
      const patch = { total_kop: p.totalKop, penalty_kop: p.penaltyKop, commission_kop: p.commissionKop };
      if (p.mode === 'manual') Object.assign(patch, { closed_manually: true, manual_reason: p.reason });
      if (p.decision === 'customer') {
        const pay = await repo.getPayment(String(p.orderId));
        await transitionOrder(p.orderId, 'cancelled', { id: pay?.arbiterDecision?.by ?? null, role: 'admin' }, { reason: 'Спор решён в пользу заказчика, резерв возвращён', patch: { penalty_kop: p.penaltyKop, commission_kop: 0 } });
        return;
      }
      if (!['unloaded', 'dispute'].includes(o.status)) {
        await service.audit(SYSTEM, 'order_not_ready_for_paid', p.orderId, { orderStatus: o.status });
        return;
      }
      const actor = p.mode === 'manual' ? { id: p.closedBy ?? null, role: 'admin' } : SYSTEM;
      await transitionOrder(p.orderId, 'paid', actor, { reason: p.mode === 'manual' ? `Ручное закрытие (fallback): ${p.reason}` : 'Расщепление через номинальный счёт выполнено', patch });
    }));

    registerRoutes(ctx, { service, repo, bank, getOrder, transitionOrder });
  },

  async start(ctx) {
    const service = ctx.payments;
    if (!service) return;
    const ms = Number((ctx.config?.raw || process.env).PAYMENTS_TICK_MS || 60_000);
    if (ms > 0) {
      this._timer = setInterval(() => service.tick().catch((e) => ctx.log?.error(`payments: тик упал: ${e.message}`)), ms);
      this._timer.unref?.();
    }
  },

  async stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  },
};
