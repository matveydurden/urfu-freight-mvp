// Модуль 3 ТЗ: исполнение рейса, PWA водителя, офлайн-доотправка, GPS-геозоны и простой, Telegram-уведомления.
import { binary } from '../../core/http.mjs';
import { driverConfig } from './config.mjs';
import { createDriverService, DriverError, PHOTO_KINDS } from './service.mjs';
import { createPgRepo } from './repo/pg-repo.mjs';
import { createTelegramNotifier } from './adapters/telegram.mjs';
import { DRIVER_ACTIONS, STATUS } from './lib/status.mjs';
import { generateTrip } from './sim/trip-sim.mjs';
import { seedDriverDemo } from './seed.mjs';

const ANY = ['customer', 'carrier', 'admin'];

export function wire(ctx, { repo, storage, notifier } = {}) {
  const cfg = driverConfig(ctx.config);
  repo = repo || createPgRepo({ db: ctx.db, orders: ctx.orders });
  storage = storage || ctx.adapters.get('storage');
  notifier = notifier || createTelegramNotifier({ repo, cfg, log: ctx.log, clock: ctx.clock });
  const service = createDriverService({
    repo, events: ctx.events, notifier, storage, clock: ctx.clock, cfg, log: ctx.log,
    canAccessOrder: (u, o) => ctx.auth.canAccessOrder(u, o),
  });
  return { cfg, repo, storage, notifier, service };
}

/** Ошибки сервиса → HTTP с кодом (code) в теле, чтобы офлайн-очередь отличала «повторить» от «отклонено». */
function http(ctx, fn) {
  return async (rq) => {
    try {
      return await fn(rq);
    } catch (e) {
      if (e instanceof DriverError) throw ctx.http.httpError(e.statusCode, e.message, { code: e.code });
      throw e;
    }
  };
}

export default {
  name: 'driver',

  async register(ctx) {
    const { router, events, adapters } = ctx;
    const w = wire(ctx);
    const { cfg, repo, notifier, service } = w;
    ctx.driver = service; // для других модулей/тестов (необязательно)

    // Telegram заменяет мок уведомлений ядра (интерфейс тот же: send({userId,text,orderId,kind}), outbox()).
    adapters.register('notify', notifier);
    adapters.register('telegram', notifier);

    // Ставка простоя из справочника (price_corridors.downtime_rate_kop_per_hour), если её не задали заявке.
    ctx.orders?.addHook?.('beforeCreate', async (d) => {
      if (d.downtime_rate_kop_per_hour == null || d.downtime_rate_kop_per_hour === '') {
        const rate = await repo.rateFor(d.body_type, d.length_m).catch(() => null);
        d.downtime_rate_kop_per_hour = rate ?? cfg.defaultRateKopPerHour;
      }
      if (d.geofence_radius_m == null) d.geofence_radius_m = cfg.defaultRadiusM;
      return d;
    });

    // ---------- PWA водителя ----------
    router.add('GET', '/api/driver/config', {}, async (rq) => ({
      user: { id: rq.user.id, role: rq.user.role, fullName: rq.user.full_name, org: rq.user.org_short_name || rq.user.org_name, telegramLinked: Boolean(rq.user.telegram_chat_id) },
      normMinutes: cfg.normMinutes,
      roundStepMinutes: cfg.roundStepMinutes,
      scope: cfg.scope,
      defaultRadiusM: cfg.defaultRadiusM,
      maxPhotoBytes: cfg.maxPhotoBytes,
      photoKinds: Object.fromEntries(Object.entries(PHOTO_KINDS).map(([k, v]) => [k, v.label])),
      actions: Object.fromEntries(Object.entries(DRIVER_ACTIONS).map(([k, v]) => [k, v.label])),
      statuses: STATUS,
      telegram: { mode: notifier.provider, botName: cfg.telegramBotName },
      demoMode: ctx.config.demoMode,
      serverTime: ctx.clock.now().toISOString(),
    }));

    router.add('GET', '/api/driver/orders', { roles: ['carrier', 'admin'] }, http(ctx, async (rq) => ({ orders: await service.listOrders(rq.user), serverTime: ctx.clock.now().toISOString() })));
    router.add('GET', '/api/driver/orders/:id', { roles: ANY }, http(ctx, async (rq) => ({ order: await service.orderCard(rq.user, rq.params.id) })));
    router.add('POST', '/api/driver/orders/:id/status', { roles: ['carrier'] }, http(ctx, async (rq) => service.applyStatus(rq.user, rq.params.id, rq.body)));
    router.add('POST', '/api/driver/orders/:id/photos', { roles: ['carrier'], maxBody: 8 * 1024 * 1024 }, http(ctx, async (rq) => service.addPhoto(rq.user, rq.params.id, rq.body)));
    router.add('POST', '/api/driver/orders/:id/telemetry', { roles: ['carrier'], maxBody: 4 * 1024 * 1024 }, http(ctx, async (rq) => service.addTelemetry(rq.user, rq.params.id, rq.body.points)));
    router.add('POST', '/api/driver/sync', { roles: ['carrier'], maxBody: 12 * 1024 * 1024 }, http(ctx, async (rq) => service.sync(rq.user, rq.body.items)));

    // ---------- для заказчика/админа/других модулей ----------
    router.add('GET', '/api/driver/orders/:id/downtime', { roles: ANY }, http(ctx, async (rq) => {
      const card = await service.orderCard(rq.user, rq.params.id);
      return { orderId: card.id, number: card.number, downtime: card.downtime };
    }));
    router.add('GET', '/api/driver/orders/:id/track', { roles: ANY }, http(ctx, async (rq) => service.track(rq.user, rq.params.id)));
    router.add('GET', '/api/driver/photos/:id', { roles: ANY }, http(ctx, async (rq) => {
      const p = await service.getPhoto(rq.user, rq.params.id);
      return binary(p.body, { type: p.type, headers: { 'Cache-Control': 'private, max-age=86400', ETag: `"${p.sha256}"` } });
    }));
    router.add('POST', '/api/driver/orders/:id/recompute', { roles: ['admin'] }, http(ctx, async (rq) => {
      const o = await repo.getOrder(rq.params.id);
      if (!o) throw ctx.http.httpError(404, 'Рейс не найден');
      return { downtime: await service.recomputeDowntime(o.id) };
    }));
    router.add('GET', '/api/driver/rates', {}, async () => ({ rates: await repo.listRates(), defaultRateKopPerHour: cfg.defaultRateKopPerHour, normMinutes: cfg.normMinutes, roundStepMinutes: cfg.roundStepMinutes, roundMode: cfg.roundMode, scope: cfg.scope }));

    // ---------- Telegram ----------
    router.add('POST', '/api/driver/telegram/invite', {}, async (rq) => notifier.createInvite(rq.user.id));
    router.add('GET', '/api/driver/telegram/status', {}, async (rq) => ({ linked: Boolean(await repo.getUserChat(rq.user.id)), mode: notifier.provider, botName: cfg.telegramBotName }));
    router.add('POST', '/api/driver/telegram/unlink', {}, async (rq) => { await repo.setUserChat(rq.user.id, null); return { linked: false }; });
    router.add('POST', '/api/driver/telegram/webhook', { public: true, maxBody: 1024 * 1024 }, async (rq) => {
      if (cfg.telegramWebhookSecret && rq.headers['x-telegram-bot-api-secret-token'] !== cfg.telegramWebhookSecret) throw ctx.http.httpError(403, 'bad secret');
      if (notifier.real && !cfg.telegramWebhookSecret) throw ctx.http.httpError(403, 'TELEGRAM_WEBHOOK_SECRET не задан');
      const r = await notifier.handleUpdate(rq.body);
      return { ok: true, linked: r.linked };
    });
    // Мок входящего сообщения боту (демо без настоящего Telegram): «я отправил боту /start КОД».
    router.add('POST', '/api/driver/telegram/mock-start', { demoOnly: true }, async (rq) => {
      const chatId = rq.body.chatId || `mock-${rq.user.id.slice(0, 8)}`;
      return notifier.handleUpdate({ update_id: Date.now(), message: { chat: { id: chatId }, text: `/start ${String(rq.body.code || '').trim()}` } });
    });
    router.add('GET', '/api/driver/notifications', {}, async (rq) => {
      const list = await repo.listNotifications(200);
      return { notifications: list.filter((n) => rq.user.role === 'admin' || (n.user_id || n.userId) === rq.user.id).slice(0, 50) };
    });

    // ---------- симулятор поездки (демо) ----------
    router.add('POST', '/api/driver/demo/simulate', { roles: ['carrier', 'admin'], demoOnly: true }, http(ctx, async (rq) => {
      const order = await repo.getOrder(rq.params?.id || rq.body.orderId);
      if (!order || !ctx.auth.canAccessOrder(rq.user, order)) throw ctx.http.httpError(404, 'Рейс не найден');
      const trip = generateTrip({
        from: { lat: Number(order.from_lat), lon: Number(order.from_lon) },
        to: { lat: Number(order.to_lat), lon: Number(order.to_lon) },
        radiusM: Number(order.geofence_radius_m) || cfg.defaultRadiusM,
        loadingDwellMin: Number(rq.body.loadingDwellMin ?? 300),
        unloadingDwellMin: Number(rq.body.unloadingDwellMin ?? 150),
        endAt: ctx.clock.nowMs() - 60_000,
        seed: rq.body.seed ?? 7,
      });
      // как телефон: точки «без сети» придут одной пачкой после восстановления связи
      const driverUser = rq.user.role === 'carrier' ? rq.user : { id: order.driver_user_id, role: 'carrier', org_id: order.carrier_org_id };
      const online = trip.points.filter((p) => !p.offline);
      const offline = trip.points.filter((p) => p.offline);
      const r1 = await service.addTelemetry(driverUser, order.id, online);
      const r2 = offline.length ? await service.addTelemetry(driverUser, order.id, offline) : { accepted: 0 };
      return { points: trip.points.length, offlinePoints: offline.length, accepted: r1.accepted + r2.accepted, downtime: r2.downtime || r1.downtime, summary: trip.summary };
    }));

    // ---------- подписки ----------
    const recentDisputes = new Map();
    events.on('order.status_changed', async (p) => {
      const o = p.order || (await repo.getOrder(p.orderId));
      if (!o) return;
      // принятие через общий эндпоинт ядра (POST /api/orders/:id/transition) тоже считается «Принять»
      if (p.to === 'assigned' && p.actor?.role === 'carrier') {
        const st = await repo.getState(o.id);
        if (!st.accepted_at) await repo.saveState(o.id, { ...st, accepted_at: ctx.clock.now().toISOString(), accepted_by: p.actor.id });
      }
      const label = STATUS[p.to] || p.to;
      if (p.to === 'reserved' && o.driver_user_id) {
        await service.notify(o.driver_user_id, { orderId: o.id, kind: 'assigned', text: `Новый рейс ${o.number}: ${o.from_city} → ${o.to_city}. Оплата зарезервирована — примите рейс в приложении водителя.` });
      } else if (p.to === 'dispute') {
        recentDisputes.set(o.id, Date.now());
        const text = `По рейсу ${o.number} открыт спор${p.reason ? `: ${p.reason}` : ''}. Арбитр свяжется с вами.`;
        await service.notify(o.driver_user_id, { orderId: o.id, kind: 'dispute', text });
        await service.notify(o.created_by, { orderId: o.id, kind: 'dispute', text });
      } else if (p.actor?.role === 'carrier') {
        await service.notify(o.created_by, { orderId: o.id, kind: 'status', text: `Рейс ${o.number}: ${label}` });
      } else if (o.driver_user_id && p.actor?.id !== o.driver_user_id) {
        await service.notify(o.driver_user_id, { orderId: o.id, kind: p.to === 'assigned' ? 'assigned' : 'status', text: `Рейс ${o.number}: ${label}` });
      }
    });
    // сдвиг часов в демо и переходы, сделанные не через driver (например «Выгружен» админом) — пересчёт открытых зон
    events.on('clock.advanced', async () => { await service.recomputeOpen(); });
    events.on('order.status_changed', async (p) => {
      if ((p.to === 'in_transit' || p.to === 'unloaded') && p.actor?.role !== 'carrier') await service.recomputeDowntime(p.orderId).catch(() => {});
    });
    events.on('order.created', async (p) => {
      const o = p.order;
      if (o?.driver_user_id) await service.notify(o.driver_user_id, { orderId: o.id, kind: 'assigned', text: `Вам предложен рейс ${o.number}: ${o.from_city} → ${o.to_city}. Ждём резерв оплаты заказчиком.` });
    });
    events.on('dispute.opened', async (p) => {
      const orderId = p.orderId || p.order?.id;
      if (!orderId || Date.now() - (recentDisputes.get(orderId) || 0) < 10 * 60e3) return;
      recentDisputes.set(orderId, Date.now());
      const o = await repo.getOrder(orderId);
      if (!o) return;
      const text = `По рейсу ${o.number} открыт спор${p.reason ? `: ${p.reason}` : ''}.`;
      await service.notify(o.driver_user_id, { orderId: o.id, kind: 'dispute', text });
      await service.notify(o.created_by, { orderId: o.id, kind: 'dispute', text });
    });
  },

  async seed(ctx) {
    if (ctx.config.raw.DRIVER_SEED_DEMO === '0') return;
    await seedDriverDemo(ctx);
  },

  async start(ctx) {
    const cfg = driverConfig(ctx.config);
    const n = ctx.adapters.has('telegram') ? ctx.adapters.get('telegram') : null;
    if (n && cfg.telegramPolling) n.startPolling();
    // открытые визиты: автозакрытие, когда этап закрыт статусом, а точек в зоне давно нет
    if (ctx.driver && cfg.recomputeEveryMs > 0) {
      this._timer = setInterval(() => ctx.driver.recomputeOpen().catch(() => {}), cfg.recomputeEveryMs);
      this._timer.unref?.();
    }
  },

  async stop(ctx) {
    const n = ctx.adapters.has('telegram') ? ctx.adapters.get('telegram') : null;
    n?.stopPolling?.();
    if (this._timer) clearInterval(this._timer);
  },
};
