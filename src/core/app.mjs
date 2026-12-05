// Сборка приложения: config → db → миграции → сид → модули → HTTP-сервер.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { createLogger } from './log.mjs';
import { createDb, migrate } from './db.mjs';
import { createRouter, httpError, reply, readBody, sendJson, serveStatic, writeReply } from './http.mjs';
import { createAuth, ROLES, sha256 } from './auth.mjs';
import { createEvents, createClock, createAdapters, createLedgerProxy, createLocalStorage, createMockNotify } from './runtime.mjs';
import { createOrders } from './orders.mjs';
import { STATUSES, STATUS_LABELS, TRANSITIONS } from './status.mjs';
import { TARIFFS, BODY_TYPES, LENGTHS, UFO_REGIONS } from './tariffs.mjs';
import { seedDemo } from './demo.mjs';
import { loadModules } from '../modules/index.mjs';

export async function createApp(overrides = {}) {
  const config = loadConfig(overrides.config || {});
  if (!config.demoMode && !config.raw.SESSION_SECRET) throw new Error('SESSION_SECRET обязателен вне демо-режима (DEMO_MODE=0)');
  const log = overrides.log || createLogger(config.logLevel);
  const db = overrides.db || createDb(config.databaseUrl, { log });
  const clock = overrides.clock || createClock();
  const events = createEvents(log);
  const adapters = createAdapters();
  const ledger = createLedgerProxy(log);
  const router = createRouter();
  const auth = createAuth({ db, config, clock });
  const orders = createOrders({ db, events, clock, config, auth });

  adapters.register('storage', createLocalStorage({ dataDir: config.dataDir }));
  adapters.register('notify', createMockNotify());

  const migrationsDir = path.join(config.root, 'db', 'migrations');
  await migrate(db, migrationsDir, log);
  if (config.demoMode || overrides.seed) await seedDemo(db);

  const ctx = { router, db, auth, events, config, adapters, ledger, clock, orders, log, http: { httpError, reply } };
  registerCoreRoutes(ctx);

  const modules = await loadModules(ctx, overrides.modules);
  // модули могли добавить миграции, которые ещё не применены (на случай динамической загрузки)
  await migrate(db, migrationsDir, log);
  if (config.demoMode || overrides.seed) {
    for (const m of modules) if (typeof m.seed === 'function') await m.seed(ctx);
  }
  for (const m of modules) if (typeof m.start === 'function') await m.start(ctx);
  ctx.modules = modules.map((m) => m.name);

  const publicDir = path.join(config.root, 'public');
  const handler = async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url, 'http://localhost');
    const method = (req.method || 'GET').toUpperCase();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, publicDir, url.pathname);
      const m = router.match(method, url.pathname);
      if (!m) throw httpError(404, 'API: маршрут не найден');
      if (m.methodNotAllowed) throw httpError(405, 'Метод не поддерживается');
      const { route, params } = m;
      const user = await auth.authenticate(req);
      const rq = {
        req, res, method, path: url.pathname, params, query: Object.fromEntries(url.searchParams), user, ctx,
        ip: (config.raw.TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress, headers: req.headers,
      };
      const o = route.options;
      if (o.demoOnly && !config.demoMode) throw httpError(404, 'Доступно только в демо-режиме');
      if (!o.public) {
        if (!user) throw httpError(401, 'Требуется вход');
        if (o.roles && o.roles.length && !o.roles.includes(user.role)) {
          throw httpError(403, `Нет прав: доступно ролям ${o.roles.map((r) => ROLES[r]?.label || r).join(', ')}`);
        }
      }
      if (!['GET', 'HEAD'].includes(method)) {
        const raw = await readBody(req, o.maxBody);
        rq.rawBody = raw;
        const ct = String(req.headers['content-type'] || '');
        if (raw.length && (ct.includes('json') || (!ct && raw[0] === 0x7b))) {
          try { rq.body = JSON.parse(raw.toString('utf8')); } catch { throw httpError(400, 'Некорректный JSON'); }
        } else {
          rq.text = raw.toString('utf8');
          rq.body = {};
        }
      } else rq.body = {};
      const out = await route.handler(rq);
      writeReply(res, out);
      log.debug('req', { m: method, p: route.pattern, s: res.statusCode, ms: Date.now() - started, u: user?.id || null });
    } catch (e) {
      const code = e.statusCode || (e.code === '23505' ? 409 : e.code === '23514' || e.code === '22P02' ? 400 : 500);
      if (code >= 500) log.error(`api error ${method} ${url.pathname}`, e);
      sendJson(res, code, { error: code >= 500 && !e.statusCode ? 'Внутренняя ошибка сервера' : e.message, ...(e.extra || {}) });
    }
  };

  const server = config.tlsCert && config.tlsKey
    ? https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey), minVersion: 'TLSv1.3' }, handler)
    : http.createServer(handler);

  const app = {
    ctx, server, config, db,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    async close() {
      for (const m of [...modules].reverse()) if (typeof m.stop === 'function') await m.stop(ctx);
      await new Promise((r) => server.close(() => r()));
      server.closeAllConnections?.();
      if (!overrides.db) await db.close();
    },
  };
  return app;
}

function registerCoreRoutes(ctx) {
  const { router, db, auth, config, clock, orders, adapters } = ctx;

  router.add('GET', '/api/health', { public: true }, async () => {
    await db.query('SELECT 1');
    return { ok: true, time: clock.now().toISOString(), modules: ctx.modules || [], ledger: ctx.ledger.ready };
  });

  router.add('GET', '/api/meta', { public: true }, async () => ({
    statuses: STATUSES.map((s) => ({ code: s, label: STATUS_LABELS[s] })),
    transitions: TRANSITIONS,
    roles: ROLES,
    tariffs: TARIFFS,
    bodyTypes: BODY_TYPES,
    lengths: LENGTHS,
    regions: UFO_REGIONS,
    demoMode: config.demoMode,
    downtimeNormMinutes: config.downtimeNormMinutes,
    autoAcceptHours: config.autoAcceptHours,
    fallbackOutageHours: config.fallbackOutageHours,
    modules: ctx.modules || [],
    clockOffsetMs: clock.offsetMs(),
    now: clock.now().toISOString(),
  }));

  // ---------- вход ----------
  router.add('GET', '/api/auth/demo-users', { public: true, demoOnly: true }, async () => {
    const rows = await db.many(`SELECT u.id, u.role, u.full_name, o.short_name AS org FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.is_demo AND u.status = 'active' ORDER BY array_position(ARRAY['customer','carrier','admin','observer'], u.role), u.full_name`);
    return { users: rows.map((r) => ({ id: r.id, role: r.role, roleLabel: ROLES[r.role].label, fullName: r.full_name, org: r.org })) };
  });

  router.add('POST', '/api/auth/demo-login', { public: true, demoOnly: true }, async (rq) => {
    const { userId, role } = rq.body;
    const u = userId
      ? await db.one('SELECT * FROM users WHERE id = $1 AND is_demo AND status = $2', [userId, 'active'])
      : await db.one('SELECT * FROM users WHERE role = $1 AND is_demo AND status = $2 ORDER BY created_at LIMIT 1', [role, 'active']);
    if (!u) throw httpError(404, 'Демо-пользователь не найден');
    const s = await auth.createSession(u.id);
    const full = await auth.authenticate({ headers: { authorization: `Bearer ${s.token}` } });
    return reply(200, { token: s.token, user: auth.publicUser(full) }, { 'Set-Cookie': s.cookie });
  });

  // Вход по телефону: одноразовый код (мок: в демо-режиме код возвращается в ответе и уходит в уведомления).
  router.add('POST', '/api/auth/otp/request', { public: true }, async (rq) => {
    const phone = normPhone(rq.body.phone);
    if (!phone) throw httpError(400, 'Укажите телефон в формате +7XXXXXXXXXX');
    const code = String(crypto.randomInt(100000, 1000000));
    await db.query(`INSERT INTO otp_codes(phone_hash, code_hash, attempts, expires_at) VALUES ($1,$2,0, now() + interval '10 minutes')
      ON CONFLICT (phone_hash) DO UPDATE SET code_hash = EXCLUDED.code_hash, attempts = 0, expires_at = EXCLUDED.expires_at`, [sha256(phone), sha256(code)]);
    const u = await db.one('SELECT id FROM users WHERE phone = $1', [phone]);
    if (u) await adapters.get('notify').send({ userId: u.id, kind: 'otp', text: `Код входа в РейсКонтроль: ${code}` });
    return { sent: true, ...(config.demoMode ? { devCode: code } : {}) };
  });

  router.add('POST', '/api/auth/otp/verify', { public: true }, async (rq) => {
    const phone = normPhone(rq.body.phone);
    const row = phone && await db.one('SELECT * FROM otp_codes WHERE phone_hash = $1 AND expires_at > now()', [sha256(phone)]);
    if (!row || row.attempts >= 5) throw httpError(401, 'Код истёк или превышено число попыток');
    if (row.code_hash !== sha256(String(rq.body.code || ''))) {
      await db.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone_hash = $1', [row.phone_hash]);
      throw httpError(401, 'Неверный код');
    }
    await db.query('DELETE FROM otp_codes WHERE phone_hash = $1', [row.phone_hash]);
    const u = await db.one(`SELECT * FROM users WHERE phone = $1 AND status <> 'blocked'`, [phone]);
    if (!u) return { verified: true, registered: false, phoneToken: signPhone(phone, config) };
    const s = await auth.createSession(u.id);
    const full = await auth.authenticate({ headers: { authorization: `Bearer ${s.token}` } });
    return reply(200, { verified: true, registered: true, token: s.token, user: auth.publicUser(full) }, { 'Set-Cookie': s.cookie });
  });

  router.add('POST', '/api/auth/logout', { public: true }, async (rq) => reply(200, { ok: true }, { 'Set-Cookie': await auth.destroySession(rq.req) }));
  router.add('GET', '/api/auth/me', { public: true }, async (rq) => ({ user: auth.publicUser(rq.user), permissions: rq.user ? Object.entries(auth.permissions()).filter(([, r]) => r.includes(rq.user.role)).map(([a]) => a) : [] }));

  // ---------- рейсы (ядро) ----------
  router.add('GET', '/api/orders', { roles: ['customer', 'carrier', 'admin'] }, async (rq) => {
    const list = await orders.listForUser(rq.user, rq.query);
    return { orders: list.map((o) => orders.view(o, rq.user)) };
  });

  router.add('POST', '/api/orders', { roles: ['customer'] }, async (rq) => {
    auth.assertCan(rq, 'order.create');
    const o = await orders.create(normalizeOrderInput(rq.body), rq.user);
    return reply(201, { order: orders.view(o, rq.user) });
  });

  router.add('GET', '/api/orders/:id', { roles: ['customer', 'carrier', 'admin'] }, async (rq) => {
    const o = await orders.getForUser(rq.params.id, rq);
    const [history, documents] = await Promise.all([
      orders.history(o.id),
      db.many('SELECT id, kind, title, version, mime, size_bytes, sha256, status, provider, created_at, updated_at, meta FROM order_documents WHERE order_id = $1 ORDER BY created_at', [o.id]),
    ]);
    return { order: orders.view(o, rq.user), history, documents };
  });

  // Универсальный переход статуса (права — автомат статусов + доступ к объекту).
  router.add('POST', '/api/orders/:id/transition', { roles: ['customer', 'carrier', 'admin'] }, async (rq) => {
    const o = await orders.getForUser(rq.params.id, rq);
    if (!rq.body.to) throw httpError(400, 'Укажите целевой статус to');
    const updated = await orders.transition(o.id, rq.body.to, { id: rq.user.id, role: rq.user.role }, { reason: rq.body.reason, expectedStatus: rq.body.expectedStatus });
    return { order: orders.view(updated, rq.user) };
  });

  // ---------- уведомления пользователя (мок-ящик, если не подключён Telegram) ----------
  router.add('GET', '/api/notifications', {}, async (rq) => {
    const n = adapters.get('notify');
    const list = typeof n.outbox === 'function' ? (await n.outbox(rq.user.id)) : [];
    return { notifications: list.filter((m) => m.userId === rq.user.id || rq.user.role === 'admin').slice(-50).reverse() };
  });

  // ---------- часы (демо) ----------
  router.add('GET', '/api/dev/clock', { public: true, demoOnly: true }, async () => ({ now: clock.now().toISOString(), offsetMs: clock.offsetMs() }));
  router.add('POST', '/api/dev/clock', { roles: ['admin'], demoOnly: true }, async (rq) => {
    if (rq.body.reset) clock.reset();
    else clock.advance(Number(rq.body.advanceMinutes || 0) * 60e3);
    await ctx.events.emit('clock.advanced', { offsetMs: clock.offsetMs(), now: clock.now().toISOString() });
    return { now: clock.now().toISOString(), offsetMs: clock.offsetMs() };
  });

  router.add('GET', '/api/dev/events', { roles: ['admin'], demoOnly: true }, async () => ({ events: ctx.events.history().slice(-100) }));
}

export function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  const n = d.length === 11 && (d[0] === '7' || d[0] === '8') ? '7' + d.slice(1) : d.length === 10 ? '7' + d : null;
  return n ? '+' + n : null;
}

/** Подписанный токен подтверждённого телефона (для регистрации после OTP), HMAC на секрете из env. */
export function signPhone(phone, config) {
  const secret = config.raw.SESSION_SECRET || 'dev-only-secret';
  const exp = Date.now() + 30 * 60e3;
  const body = Buffer.from(JSON.stringify({ phone, exp })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}
export function verifyPhoneToken(token, config) {
  const secret = config.raw.SESSION_SECRET || 'dev-only-secret';
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  return p.exp > Date.now() ? p.phone : null;
}

const RUB = (v) => (v === undefined || v === null || v === '' ? undefined : Math.round(Number(v) * 100));
/** Принимает camelCase или snake_case; суммы — *_kop (копейки) или *Rub (рубли). */
export function normalizeOrderInput(b = {}) {
  const pick = (...keys) => { for (const k of keys) if (b[k] !== undefined) return b[k]; return undefined; };
  return {
    from_city: pick('from_city', 'fromCity'), from_region: pick('from_region', 'fromRegion'), from_address: pick('from_address', 'fromAddress'),
    from_lat: pick('from_lat', 'fromLat'), from_lon: pick('from_lon', 'fromLon'),
    to_city: pick('to_city', 'toCity'), to_region: pick('to_region', 'toRegion'), to_address: pick('to_address', 'toAddress'),
    to_lat: pick('to_lat', 'toLat'), to_lon: pick('to_lon', 'toLon'),
    distance_km: pick('distance_km', 'distanceKm'), route_provider: pick('route_provider', 'routeProvider'),
    metal_type: pick('metal_type', 'metalType'), cargo_weight_t: pick('cargo_weight_t', 'cargoWeightT', 'weightT'),
    body_type: pick('body_type', 'bodyType'), length_m: pick('length_m', 'lengthM'), need_koniki: !!pick('need_koniki', 'needKoniki'),
    loading_at: pick('loading_at', 'loadingAt'),
    // вилку (price_min/max) считает сервер (хук pricing) — с клиента не принимается, чтобы её нельзя было подменить
    freight_kop: pick('freight_kop', 'freightKop') ?? RUB(pick('freightRub', 'priceRub')),
    tariff: pick('tariff'),
    downtime_rate_kop_per_hour: pick('downtime_rate_kop_per_hour', 'downtimeRateKopPerHour'),
    carrier_org_id: pick('carrier_org_id', 'carrierOrgId'), driver_user_id: pick('driver_user_id', 'driverUserId'), vehicle_id: pick('vehicle_id', 'vehicleId'),
    draft_started_at: pick('draft_started_at', 'draftStartedAt'),
    sandbox: pick('sandbox'),
    meta: pick('meta'),
  };
}
