// Сервис заявок/рейсов ядра: создание, чтение с учётом прав, переходы статусов по автомату.
// Модули расширяют создание хуками (orders.addHook('beforeCreate', fn)) и слушают события.
import { httpError } from './http.mjs';
import { assertTransition, allowedNext, STATUS_LABELS, STATUS_TIMESTAMP } from './status.mjs';
import { TARIFFS, commissionKop } from './tariffs.mjs';

const ORDER_FIELDS = [
  'from_city', 'from_region', 'from_address', 'from_lat', 'from_lon', 'to_city', 'to_region', 'to_address', 'to_lat', 'to_lon',
  'geofence_radius_m', 'distance_km', 'route_provider', 'metal_type', 'cargo_weight_t', 'body_type', 'length_m', 'need_koniki',
  'loading_at', 'price_min_kop', 'price_max_kop', 'freight_kop', 'tariff', 'commission_bp', 'commission_kop',
  'downtime_norm_minutes', 'downtime_rate_kop_per_hour', 'carrier_org_id', 'driver_user_id', 'vehicle_id', 'draft_started_at', 'sandbox', 'meta',
];

export function createOrders({ db, events, clock, config, auth }) {
  const hooks = { beforeCreate: [], afterCreate: [], beforeTransition: [] };

  async function nextNumber(t) {
    const { n } = await t.one(`SELECT nextval('order_number_seq') AS n`);
    return `РК-${clock.now().getFullYear()}-${String(n).padStart(6, '0')}`;
  }

  const orders = {
    hooks,
    /** orders.addHook('beforeCreate' | 'afterCreate' | 'beforeTransition', async (data, ctx) => data) */
    addHook(name, fn) {
      if (!hooks[name]) throw new Error(`Неизвестный хук ${name}`);
      hooks[name].push(fn);
    },

    async get(id, q = db) {
      if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
      return q.one('SELECT * FROM orders WHERE id = $1', [id]);
    },

    /** Заказ для пользователя: 404/403 если нет доступа. */
    async getForUser(id, rq) {
      const o = await orders.get(id);
      auth.assertOrderAccess(rq, o);
      return o;
    },

    /** Список по правам. filter: { status, sandbox, limit } */
    async listForUser(user, filter = {}) {
      const where = [];
      const params = [];
      const p = (v) => { params.push(v); return `$${params.length}`; };
      if (user.role === 'customer') where.push(`customer_org_id = ${p(user.org_id)}`);
      else if (user.role === 'carrier') where.push(`(driver_user_id = ${p(user.id)} OR carrier_org_id = ${p(user.org_id)})`);
      else if (user.role !== 'admin') throw httpError(403, 'Список рейсов недоступен для этой роли');
      if (filter.sandbox) where.push(`sandbox = ${p(filter.sandbox)}`);
      else where.push('sandbox IS NULL');
      if (filter.status) where.push(`status = ANY(${p(String(filter.status).split(','))})`);
      const limit = Math.min(Number(filter.limit) || 100, 500);
      return db.many(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ${limit}`, params);
    },

    /**
     * Создание заявки. data — поля orders (snake_case). Хуки beforeCreate (модуль pricing: маршрут,
     * вилка, проверка цены; каталог: проверка водителя) могут изменить data или бросить ошибку.
     */
    async create(data, actor) {
      let d = { ...data };
      for (const h of hooks.beforeCreate) d = (await h(d, { actor })) || d;
      if (!d.from_city || !d.to_city) throw httpError(400, 'Укажите города погрузки и выгрузки');
      const freight = Math.round(Number(d.freight_kop));
      if (!Number.isFinite(freight) || freight <= 0) throw httpError(400, 'Укажите ставку (фрахт) больше 0');
      if (d.price_min_kop && d.price_max_kop && (freight < d.price_min_kop || freight > d.price_max_kop) && !d.allow_out_of_corridor) {
        throw httpError(422, 'Ставка вне рекомендованной вилки цены');
      }
      if (d.driver_user_id) {
        const drv = await db.one('SELECT id, org_id, role, status FROM users WHERE id = $1', [d.driver_user_id]);
        if (!drv || drv.role !== 'carrier' || drv.status !== 'active') throw httpError(422, 'Выбранный водитель не найден или не активен');
        d.carrier_org_id = drv.org_id;
        if (d.vehicle_id) {
          const v = await db.one('SELECT org_id, verification_status FROM vehicles WHERE id = $1', [d.vehicle_id]);
          if (!v || v.org_id !== drv.org_id) throw httpError(422, 'Машина не принадлежит перевозчику');
          if (v.verification_status !== 'verified') throw httpError(422, 'Машина не прошла проверку СТС');
        }
      }
      if (!d.tariff && actor.org_id) d.tariff = (await db.one('SELECT tariff FROM organizations WHERE id = $1', [actor.org_id]))?.tariff;
      const tariff = TARIFFS[d.tariff] ? d.tariff : 'start';
      d.tariff = tariff;
      d.commission_bp = TARIFFS[tariff].commissionBp;
      d.commission_kop = commissionKop(freight, d.commission_bp);
      d.freight_kop = freight;
      d.downtime_norm_minutes = d.downtime_norm_minutes ?? config.downtimeNormMinutes;
      if (d.meta && typeof d.meta !== 'string') d.meta = JSON.stringify(d.meta);

      const order = await db.tx(async (t) => {
        const number = await nextNumber(t);
        const cols = ['number', 'customer_org_id', 'created_by', 'status', 'status_changed_at', 'created_at'];
        const vals = [number, actor.org_id, actor.id, 'created', clock.now(), clock.now()];
        for (const f of ORDER_FIELDS) if (d[f] !== undefined && d[f] !== null && d[f] !== '') { cols.push(f); vals.push(d[f]); }
        const o = await t.one(`INSERT INTO orders(${cols.join(',')}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, vals);
        await t.query(`INSERT INTO order_status_history(order_id, from_status, to_status, actor_id, actor_role, reason, at) VALUES ($1,NULL,'created',$2,$3,$4,$5)`, [o.id, actor.id, actor.role, 'Заявка создана', clock.now()]);
        return o;
      });
      for (const h of hooks.afterCreate) await h(order, { actor });
      await events.emit('order.created', { orderId: order.id, order, actor: { id: actor.id, role: actor.role } });
      return order;
    },

    /**
     * Переход статуса по автомату. actor: { id?, role } (role 'system' для внутренних вызовов модулей).
     * opts: { reason, patch: {колонка: значение}, expectedStatus, db: tx-клиент, afterCommit: [] }
     * Если передан opts.db (чужая транзакция) — событие кладётся в opts.afterCommit (массив функций),
     * вызывающий обязан выполнить их после COMMIT; иначе событие отправляется сразу после своей транзакции.
     */
    async transition(orderId, to, actor, opts = {}) {
      const run = async (t) => {
        const o = await t.one('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        if (!o) throw httpError(404, 'Рейс не найден');
        if (opts.expectedStatus && o.status !== opts.expectedStatus) throw httpError(409, `Рейс уже в статусе «${STATUS_LABELS[o.status]}»`);
        assertTransition(o.status, to, actor.role);
        for (const h of hooks.beforeTransition) await h({ order: o, from: o.status, to, actor, opts }, t);
        const now = clock.now();
        const set = { status: to, status_changed_at: now, updated_at: now };
        if (STATUS_TIMESTAMP[to]) set[STATUS_TIMESTAMP[to]] = opts.at || now;
        if (to === 'unloaded') set.auto_accept_at = new Date((opts.at ? new Date(opts.at).getTime() : now.getTime()) + config.autoAcceptHours * 3600e3);
        if (to === 'dispute') set.dispute_open = true;
        if (o.status === 'dispute' && to !== 'dispute') set.dispute_open = false;
        Object.assign(set, opts.patch || {});
        const keys = Object.keys(set);
        const updated = await t.one(
          `UPDATE orders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, version = version + 1 WHERE id = $1 RETURNING *`,
          [orderId, ...keys.map((k) => (set[k] !== null && typeof set[k] === 'object' && !(set[k] instanceof Date) ? JSON.stringify(set[k]) : set[k]))],
        );
        await t.query(`INSERT INTO order_status_history(order_id, from_status, to_status, actor_id, actor_role, reason, at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [orderId, o.status, to, actor.id || null, actor.role, opts.reason || null, now]);
        return { before: o, order: updated };
      };
      const res = opts.db ? await run(opts.db) : await db.tx(run);
      const emit = () => events.emit('order.status_changed', { orderId, order: res.order, from: res.before.status, to, actor: { id: actor.id || null, role: actor.role }, reason: opts.reason || null });
      if (opts.db) { if (Array.isArray(opts.afterCommit)) opts.afterCommit.push(emit); else await emit(); }
      else await emit();
      return res.order;
    },

    /** Обновить поля рейса без смены статуса (модули: простой, документы, штраф). */
    async patch(orderId, fields, q = db) {
      const keys = Object.keys(fields);
      if (!keys.length) return orders.get(orderId, q);
      return q.one(`UPDATE orders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
        [orderId, ...keys.map((k) => (fields[k] !== null && typeof fields[k] === 'object' && !(fields[k] instanceof Date) ? JSON.stringify(fields[k]) : fields[k]))]);
    },

    async history(orderId) {
      return db.many('SELECT from_status, to_status, actor_role, reason, at FROM order_status_history WHERE order_id = $1 ORDER BY id', [orderId]);
    },

    /** Представление рейса для клиента с учётом роли. */
    view(o, user) {
      if (!o) return null;
      const v = { ...o, statusLabel: STATUS_LABELS[o.status], allowedNext: user ? allowedNext(o.status, user.role) : [] };
      if (user?.role === 'carrier') { delete v.commission_kop; delete v.commission_bp; delete v.tariff; delete v.price_min_kop; delete v.price_max_kop; }
      return v;
    },
  };
  return orders;
}
