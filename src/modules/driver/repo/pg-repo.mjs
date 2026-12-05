// PostgreSQL-реализация хранилища модуля driver поверх таблиц ядра (orders, telemetry_events,
// order_documents, users) и своих таблиц из db/migrations/030_driver.sql.
// Идемпотентность: telemetry_events.client_event_id UNIQUE + INSERT … ON CONFLICT DO NOTHING.

const json = (v) => JSON.stringify(v ?? {});

export function createPgRepo({ db, orders }) {
  function make(q, afterCommit) {
    const repo = {
      async getOrder(id) {
        if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
        return q.one('SELECT * FROM orders WHERE id = $1', [id]);
      },
      async listOrdersForUser(user) {
        if (orders?.listForUser) return orders.listForUser(user, { limit: 100 });
        if (user.role === 'admin') return q.many('SELECT * FROM orders WHERE sandbox IS NULL ORDER BY created_at DESC LIMIT 100');
        return q.many('SELECT * FROM orders WHERE (driver_user_id = $1 OR carrier_org_id = $2) AND sandbox IS NULL ORDER BY created_at DESC LIMIT 100', [user.id, user.org_id || null]);
      },
      async insertTelemetry(r) {
        const row = await q.one(
          `INSERT INTO telemetry_events(order_id, user_id, client_event_id, type, captured_at, lat, lon, accuracy_m, payload, storage_key, sha256)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
           ON CONFLICT (client_event_id) DO NOTHING
           RETURNING *`,
          [r.order_id, r.user_id || null, r.client_event_id, r.type, new Date(r.captured_at), r.lat ?? null, r.lon ?? null, r.accuracy_m ?? null, json(r.payload), r.storage_key || null, r.sha256 || null],
        );
        if (row) return { inserted: true, row };
        return { inserted: false, row: await repo.getTelemetry(r.client_event_id) };
      },
      async getTelemetry(id) { return q.one('SELECT * FROM telemetry_events WHERE client_event_id = $1', [id]); },
      async listGps(orderId) {
        const rows = await q.many(
          `SELECT lat, lon, accuracy_m, captured_at, delayed FROM telemetry_events
            WHERE order_id = $1 AND type = 'gps' ORDER BY captured_at, id`,
          [orderId],
        );
        return rows.map((r) => ({ lat: r.lat, lon: r.lon, accuracy: r.accuracy_m ?? undefined, ts: new Date(r.captured_at).getTime(), delayed: r.delayed }));
      },
      async listPhotos(orderId) { return q.many(`SELECT * FROM telemetry_events WHERE order_id = $1 AND type = 'photo' ORDER BY captured_at`, [orderId]); },
      async listTelemetry(orderId, types) {
        return q.many(`SELECT client_event_id, type, captured_at, received_at, payload, sha256 FROM telemetry_events WHERE order_id = $1 AND type = ANY($2) ORDER BY captured_at, id`, [orderId, types]);
      },
      async addDocument(d) {
        await q.query(
          `INSERT INTO order_documents(order_id, kind, title, storage_key, mime, size_bytes, sha256, status, provider, meta, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)`,
          [d.order_id, d.kind, d.title, d.storage_key, d.mime, d.size_bytes, d.sha256, d.status, d.provider, json(d.meta), d.created_by || null],
        );
      },
      async getState(orderId) {
        const r = await q.one('SELECT accepted_at, accepted_by, zones, accrued, recomputed_at FROM driver_order_state WHERE order_id = $1', [orderId]);
        if (!r) return {};
        return { ...r, accepted_at: r.accepted_at ? new Date(r.accepted_at).toISOString() : null };
      },
      async listOpenZoneOrders() {
        const rows = await q.many(`SELECT s.order_id FROM driver_order_state s JOIN orders o ON o.id = s.order_id
          WHERE s.zones @> '[{"inside": true}]'::jsonb AND o.status NOT IN ('paid','cancelled') LIMIT 500`);
        return rows.map((r) => r.order_id);
      },
      async saveState(orderId, s) {
        await q.query(
          `INSERT INTO driver_order_state(order_id, accepted_at, accepted_by, zones, accrued, recomputed_at, updated_at)
           VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6, now())
           ON CONFLICT (order_id) DO UPDATE SET accepted_at = EXCLUDED.accepted_at, accepted_by = EXCLUDED.accepted_by,
             zones = EXCLUDED.zones, accrued = EXCLUDED.accrued, recomputed_at = EXCLUDED.recomputed_at, updated_at = now()`,
          [orderId, s.accepted_at || null, s.accepted_by || null, JSON.stringify(s.zones || []), s.accrued ? JSON.stringify(s.accrued) : null, s.recomputed_at || null],
        );
      },
      async patchOrder(orderId, fields) {
        if (orders?.patch) return orders.patch(orderId, fields, q);
        const keys = Object.keys(fields);
        return q.one(`UPDATE orders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now(), version = version + 1 WHERE id = $1 RETURNING *`, [orderId, ...keys.map((k) => fields[k])]);
      },
      async transition(orderId, to, actor, opts = {}) {
        if (!orders?.transition) throw Object.assign(new Error('Сервис заказов ядра недоступен (ctx.orders)'), { statusCode: 503 });
        return orders.transition(orderId, to, actor, { ...opts, db: q === db ? undefined : q, afterCommit });
      },
      async tx(fn) {
        if (afterCommit) return fn(repo); // уже внутри транзакции
        const after = [];
        const r = await db.tx((t) => fn(make(t, after)));
        for (const f of after) await f();
        return r;
      },
      // Telegram
      async createInvite({ code, userId, expiresAt }) {
        await q.query('INSERT INTO driver_tg_invites(code, user_id, expires_at) VALUES ($1,$2,$3)', [code, userId, expiresAt]);
      },
      async getInvite(code) { return q.one('SELECT * FROM driver_tg_invites WHERE code = $1', [code]); },
      async useInvite(code, chatId) { await q.query('UPDATE driver_tg_invites SET used_at = now(), chat_id = $2 WHERE code = $1', [code, String(chatId)]); },
      async setUserChat(userId, chatId) { await q.query('UPDATE users SET telegram_chat_id = $2 WHERE id = $1', [userId, chatId == null ? null : String(chatId)]); },
      async getUserChat(userId) { return (await q.one('SELECT telegram_chat_id FROM users WHERE id = $1', [userId]))?.telegram_chat_id || null; },
      async getUserByChat(chatId) { return q.one('SELECT id, role, full_name, org_id FROM users WHERE telegram_chat_id = $1', [String(chatId)]); },
      async logNotification(n) {
        await q.query(
          `INSERT INTO driver_notifications(user_id, order_id, chat_id, kind, text, provider, status, error, provider_message_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [n.userId || null, n.orderId || null, n.chatId || null, n.kind || 'info', n.text, n.provider, n.status, n.error || null, n.providerMessageId || null],
        );
      },
      async listNotifications(limit = 100) { return q.many('SELECT * FROM driver_notifications ORDER BY id DESC LIMIT $1', [limit]); },
      // справочник ставок простоя — price_corridors ядра (сначала регион NULL; точная длина, иначе любая по кузову)
      async listRates() {
        return q.many(`SELECT body_type, length_m, region_code, downtime_rate_kop_per_hour FROM price_corridors WHERE active ORDER BY body_type, length_m`);
      },
      async rateFor(bodyType, lengthM) {
        if (!bodyType) return null;
        const r = await q.one(
          `SELECT downtime_rate_kop_per_hour FROM price_corridors WHERE active AND body_type = $1
            ORDER BY (length_m = $2) DESC NULLS LAST, (region_code IS NULL) DESC LIMIT 1`,
          [bodyType, lengthM ?? null],
        );
        return r ? Number(r.downtime_rate_kop_per_hour) : null;
      },
    };
    return repo;
  }
  return make(db, null);
}
