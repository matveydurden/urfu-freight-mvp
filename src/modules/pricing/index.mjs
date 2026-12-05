// Модуль 2 «Региональный каталог и калькулятор „Вилка цены“» (заявка и выбор водителя за ≤ 5 минут).
// Заявка создаётся через POST /api/orders ядра; модуль подключает расчёт маршрута/вилки и проверку
// водителя по каталогу через хук orders.addHook('beforeCreate').
import { createPricingService } from './service.mjs';
import { TARIFFS, breakEvenKop } from './tariffs.mjs';

export default {
  name: 'pricing',
  async register(ctx) {
    const { router, http, orders, auth } = ctx;
    const { httpError, reply } = http;
    const svc = createPricingService(ctx);
    ctx.pricing = svc;
    orders.addHook('beforeCreate', (d, meta) => svc.beforeCreate(d, meta));
    auth.definePermission?.('pricing.corridors.edit', ['admin']);

    // ---------- справочники и калькулятор (публично) ----------
    router.add('GET', '/api/pricing/dictionaries', { public: true }, async () => {
      const d = await svc.dicts();
      return {
        regions: d.regions.map((r) => ({ ...r, cities: d.cities.filter((c) => c.region === r.code) })),
        metals: d.metals.map((m) => ({ ...m, min_length_m: Number(m.min_length_m), coef: Number(m.coef) })),
        bodies: { shalanda: 'Шаланда', tent_top: 'Тент (верхняя загрузка)', tent: 'Тент', bort: 'Бортовой' },
        lengths: [6, 12, 13.6],
        tariffs: Object.values(TARIFFS),
        break_even_kop: { start_business: breakEvenKop('start', 'business'), business_corp: breakEvenKop('business', 'corp') },
        route_provider: { name: svc.router.name, mode: svc.router.mode },
      };
    });
    router.add('POST', '/api/pricing/quote', { public: true }, async (rq) => svc.quote(rq.body || {}));

    // ---------- каталог и подбор (заказчик, админ) ----------
    const cust = { roles: ['customer', 'admin'] };
    router.add('GET', '/api/pricing/catalog', cust, async (rq) => ({ carriers: await svc.catalog(rq.query) }));
    router.add('POST', '/api/pricing/match', cust, async (rq) => svc.match(rq.body || {}, { limit: Math.min(Number(rq.body?.limit) || 10, 50) }));

    router.add('GET', '/api/pricing/orders/:id/candidates', cust, async (rq) => {
      const o = await orders.getForUser(rq.params.id, rq);
      if (!o.metal_type || !o.cargo_weight_t) throw httpError(409, 'В заявке нет металла и веса — подбор недоступен');
      const r = await svc.candidatesForOrder(o);
      return { order_id: o.id, current: { carrier_org_id: o.carrier_org_id, driver_user_id: o.driver_user_id, vehicle_id: o.vehicle_id }, ...r };
    });
    router.add('POST', '/api/pricing/orders/:id/select', { roles: ['customer'] }, async (rq) => {
      const o = await orders.getForUser(rq.params.id, rq);
      const updated = await svc.selectForOrder(o, rq.body || {}, rq.user);
      return { order: orders.view(updated, rq.user) };
    });

    // ---------- справочник ставок (админ правит, заказчик видит) ----------
    router.add('GET', '/api/pricing/corridors', cust, async () => ({ corridors: await svc.corridors() }));
    router.add('PUT', '/api/pricing/corridors/:id', { roles: ['admin'] }, async (rq) => ({ corridor: await svc.updateCorridor(rq.params.id, rq.body || {}, rq.user) }));
    router.add('POST', '/api/pricing/corridors', { roles: ['admin'] }, async (rq) => reply(201, { corridor: await svc.createCorridor(rq.body || {}, rq.user) }));

    // ---------- метрика «заявка за ≤ 5 минут» ----------
    router.add('GET', '/api/pricing/metrics/time-to-order', { roles: ['admin'] }, async (rq) => svc.timeToOrder({ days: Number(rq.query.days) || 30 }));

    ctx.log?.info?.(`pricing: маршрут — ${svc.router.name} (${svc.router.mode})`);
  },
};
