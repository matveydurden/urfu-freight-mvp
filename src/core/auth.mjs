// Сессии и RBAC. Роль и организация берутся ТОЛЬКО из серверной сессии (cookie rk_session или
// Authorization: Bearer), а не из заголовков клиента. Проверки на уровне объекта — assertOrderAccess.
import crypto from 'node:crypto';
import { httpError, parseCookies } from './http.mjs';

export const ROLES = {
  customer: { label: 'Заказчик', hint: 'Дропшиппер / металлобаза: заявки, резерв денег, подпись ЭТрН/УПД, пакет 115-ФЗ, спор' },
  carrier: { label: 'Перевозчик / водитель', hint: 'ИП / ООО: регистрация 0 ₽, рейсы, фото и GPS офлайн, подпись ЭТрН, выплаты на р/с' },
  admin: { label: 'Админ / арбитр', hint: 'Модерация, вилки цен, споры, ручной fallback при сбое > 4 ч' },
  observer: { label: 'Наблюдатель', hint: 'Банк / страховая: только чтение обезличенного реестра DLT' },
};

/**
 * Матрица прав ядра (модули дополняют своими через auth.definePermission).
 * Сервер проверяет её на каждом запросе: auth.assertCan(rq, 'order.create').
 */
export const PERMISSIONS = {
  'order.create': ['customer'],
  'order.read': ['customer', 'carrier', 'admin'],
  'order.transition': ['customer', 'carrier', 'admin'],
  'order.list_all': ['admin'],
  'dev.clock': ['admin'],
};

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const newToken = () => crypto.randomBytes(32).toString('base64url');

export function createAuth({ db, config, clock }) {
  const perms = { ...PERMISSIONS };

  async function userFromToken(token) {
    if (!token) return null;
    const row = await db.one(
      `SELECT u.*, o.kind AS org_kind, o.name AS org_name, o.short_name AS org_short_name
         FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN organizations o ON o.id = u.org_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [sha256(token)],
    );
    if (!row || row.status === 'blocked') return null;
    return row;
  }

  const auth = {
    ROLES,
    sha256,
    /** Достаёт пользователя из запроса (cookie/Bearer). */
    async authenticate(req) {
      const h = req.headers.authorization || '';
      const bearer = h.startsWith('Bearer ') ? h.slice(7).trim() : null;
      const cookie = parseCookies(req.headers.cookie).rk_session;
      return userFromToken(bearer || cookie);
    },
    /** Создаёт сессию; вернёт { token, cookie } — cookie поставить в Set-Cookie. */
    async createSession(userId) {
      const token = newToken();
      const ttlMs = config.sessionTtlHours * 3600e3;
      await db.query(`INSERT INTO sessions(token_hash, user_id, expires_at) VALUES ($1,$2, now() + ($3 || ' milliseconds')::interval)`, [sha256(token), userId, String(ttlMs)]);
      await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
      const secure = config.tlsCert || (config.publicUrl || '').startsWith('https') ? '; Secure' : '';
      return { token, cookie: `rk_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttlMs / 1000)}${secure}` };
    },
    async destroySession(req) {
      const h = req.headers.authorization || '';
      const token = h.startsWith('Bearer ') ? h.slice(7).trim() : parseCookies(req.headers.cookie).rk_session;
      if (token) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
      return 'rk_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
    },
    requireUser(rq) {
      if (!rq.user) throw httpError(401, 'Требуется вход');
      return rq.user;
    },
    /** auth.requireRole(rq, 'customer', 'admin') */
    requireRole(rq, ...roles) {
      const u = auth.requireUser(rq);
      const flat = roles.flat();
      if (flat.length && !flat.includes(u.role)) throw httpError(403, `Нет прав: действие доступно ролям ${flat.map((r) => ROLES[r]?.label || r).join(', ')}`);
      return u;
    },
    definePermission(action, roles) { perms[action] = roles; },
    can(role, action) { return (perms[action] || []).includes(role); },
    assertCan(rq, action) {
      const u = auth.requireUser(rq);
      if (!auth.can(u.role, action)) throw httpError(403, `Нет прав на действие ${action} для роли «${ROLES[u.role]?.label || u.role}»`);
      return u;
    },
    permissions: () => ({ ...perms }),
    /**
     * Доступ к конкретному рейсу: заказчик — только своей организации; перевозчик — назначенный/предложенный
     * ему рейс; админ — все; наблюдатель — нет (только обезличенный реестр).
     */
    canAccessOrder(user, order) {
      if (!user || !order) return false;
      if (user.role === 'admin') return true;
      if (user.role === 'customer') return order.customer_org_id === user.org_id;
      if (user.role === 'carrier') return order.driver_user_id === user.id || (!!user.org_id && order.carrier_org_id === user.org_id);
      return false;
    },
    assertOrderAccess(rq, order) {
      const u = auth.requireUser(rq);
      if (!order) throw httpError(404, 'Рейс не найден');
      if (!auth.canAccessOrder(u, order)) throw httpError(u.role === 'observer' ? 403 : 404, u.role === 'observer' ? 'Наблюдателю доступен только обезличенный реестр DLT' : 'Рейс не найден');
      return u;
    },
    /** Публичный профиль пользователя для клиента (без лишних ПДн). */
    publicUser(u) {
      if (!u) return null;
      return { id: u.id, role: u.role, roleLabel: ROLES[u.role]?.label, fullName: u.full_name, orgId: u.org_id, orgName: u.org_short_name || u.org_name, orgKind: u.org_kind, isDemo: u.is_demo, consentAt: u.consent_at };
    },
    now: () => clock.now(),
  };
  return auth;
}
