// In-memory реализация хранилища модуля driver: для node:test и автономного стенда.
// Повторяет семантику PostgreSQL ядра: UNIQUE(client_event_id), автомат статусов ядра, транзакция с afterCommit.
import { checkTransition as coreCheck, STATUS_TIMESTAMP } from '../../../core/status.mjs';

export function createMemoryRepo({ events, clock, seed = {} } = {}) {
  const now = () => (clock?.nowMs ? clock.nowMs() : Date.now());
  const orders = new Map((seed.orders || []).map((o) => [o.id, { ...o }]));
  const telemetry = new Map(); // client_event_id -> row
  const state = new Map();
  const documents = [];
  const history = [];
  const users = new Map((seed.users || []).map((u) => [u.id, { ...u }]));
  const invites = new Map();
  const rates = new Map((seed.rates || []).map((r, i) => [i, { ...r }]));
  const notifications = [];
  let seq = 0;

  const clone = (x) => (x == null ? x : structuredClone(x));

  function makeRepo(afterCommit) {
    const repo = {
      async getOrder(id) { return clone(orders.get(id) || null); },
      async listOrdersForUser(user) {
        return [...orders.values()]
          .filter((o) => user.role === 'admin' || o.driver_user_id === user.id || (user.org_id && o.carrier_org_id === user.org_id))
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .map(clone);
      },
      async insertTelemetry(row) {
        if (telemetry.has(row.client_event_id)) return { inserted: false, row: clone(telemetry.get(row.client_event_id)) };
        const r = {
          id: ++seq,
          ...row,
          captured_at: new Date(row.captured_at).toISOString(),
          received_at: new Date(now()).toISOString(),
          payload: JSON.parse(JSON.stringify(row.payload || {})),
        };
        r.delayed = Date.parse(r.received_at) - Date.parse(r.captured_at) > 60000;
        telemetry.set(r.client_event_id, r);
        return { inserted: true, row: clone(r) };
      },
      async getTelemetry(id) { return clone(telemetry.get(id) || null); },
      async listGps(orderId) {
        return [...telemetry.values()]
          .filter((t) => t.order_id === orderId && t.type === 'gps')
          .map((t) => ({ lat: t.lat, lon: t.lon, accuracy: t.accuracy_m ?? undefined, ts: Date.parse(t.captured_at), delayed: t.delayed }))
          .sort((a, b) => a.ts - b.ts);
      },
      async listPhotos(orderId) { return [...telemetry.values()].filter((t) => t.order_id === orderId && t.type === 'photo').sort((a, b) => a.captured_at.localeCompare(b.captured_at)).map(clone); },
      async listTelemetry(orderId, types) {
        return [...telemetry.values()].filter((t) => t.order_id === orderId && (!types || types.includes(t.type))).sort((a, b) => a.captured_at.localeCompare(b.captured_at)).map(clone);
      },
      async addDocument(doc) { documents.push({ id: `doc-${documents.length + 1}`, ...doc }); },
      async getState(orderId) { return clone(state.get(orderId) || {}); },
      async listOpenZoneOrders() {
        return [...state.entries()].filter(([id, st]) => (st.zones || []).some((z) => z.inside) && !['paid', 'cancelled'].includes(orders.get(id)?.status)).map(([id]) => id);
      },
      async saveState(orderId, s) { state.set(orderId, clone(s)); },
      async patchOrder(orderId, fields) {
        const o = orders.get(orderId);
        Object.assign(o, fields, { updated_at: new Date(now()).toISOString(), version: (o.version || 1) + 1 });
        return clone(o);
      },
      async transition(orderId, to, actor, opts = {}) {
        const o = orders.get(orderId);
        if (!o) throw Object.assign(new Error('Рейс не найден'), { statusCode: 404 });
        if (opts.expectedStatus && o.status !== opts.expectedStatus) throw Object.assign(new Error('Статус уже изменился'), { statusCode: 409 });
        const c = coreCheck(o.status, to, actor.role);
        if (!c.ok) throw Object.assign(new Error(c.error), { statusCode: c.code });
        const from = o.status;
        o.status = to;
        o.status_changed_at = new Date(now()).toISOString();
        if (STATUS_TIMESTAMP[to]) o[STATUS_TIMESTAMP[to]] = new Date(opts.at || now()).toISOString();
        history.push({ order_id: orderId, from_status: from, to_status: to, actor_role: actor.role, reason: opts.reason, at: o.status_changed_at });
        const emitFn = () => events?.emit('order.status_changed', { orderId, order: clone(o), from, to, actor: { id: actor.id || null, role: actor.role }, reason: opts.reason || null });
        if (afterCommit) afterCommit.push(emitFn); else await emitFn();
        return clone(o);
      },
      async tx(fn) {
        const after = [];
        // «транзакция» в памяти: однопоточно, откат не нужен для сценариев тестов (ошибки бросаются до изменений)
        const r = await fn(makeRepo(after));
        for (const f of after) await f();
        return r;
      },
      // Telegram
      async createInvite({ code, userId, expiresAt }) { invites.set(code, { code, user_id: userId, expires_at: expiresAt, used_at: null, chat_id: null }); },
      async getInvite(code) { return clone(invites.get(code) || null); },
      async useInvite(code, chatId) { const i = invites.get(code); i.used_at = new Date(now()).toISOString(); i.chat_id = String(chatId); },
      async setUserChat(userId, chatId) { const u = users.get(userId) || { id: userId }; u.telegram_chat_id = chatId == null ? null : String(chatId); users.set(userId, u); },
      async getUserChat(userId) { return users.get(userId)?.telegram_chat_id || null; },
      async getUserByChat(chatId) { return clone([...users.values()].find((u) => u.telegram_chat_id === String(chatId)) || null); },
      async logNotification(n) { notifications.push({ id: notifications.length + 1, ...n }); if (notifications.length > 1000) notifications.shift(); },
      async listNotifications(limit = 100) { return notifications.slice(-limit).reverse().map(clone); },
      // справочник ставок простоя
      async listRates() { return [...rates.values()].map(clone); },
      async rateFor(bodyType, lengthM) {
        const list = [...rates.values()].filter((r) => r.body_type === bodyType);
        const r = list.find((x) => Number(x.length_m) === Number(lengthM)) || list[0];
        return r ? Number(r.downtime_rate_kop_per_hour) : null;
      },
      // для тестов/стенда
      _orders: orders, _telemetry: telemetry, _documents: documents, _history: history, _users: users, _state: state,
      addOrder(o) { orders.set(o.id, { version: 1, created_at: new Date(now()).toISOString(), ...o }); return clone(orders.get(o.id)); },
    };
    return repo;
  }
  return makeRepo(null);
}
