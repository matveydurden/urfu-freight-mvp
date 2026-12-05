// HTTP-маршруты онбординга. Права: публичные (регистрация, invite, проверка ИНН), перевозчик/заказчик (свой профиль),
// админ (импорт, модерация). Обработчики получают rq ядра: { params, query, body, rawBody, user, ip, headers }.
import { binary } from '../../core/http.mjs';
import { verifyPhoneToken } from '../../core/app.mjs';
import { STS_MAX_BYTES } from './vehicle.mjs';

/** Простое ограничение частоты для публичных маршрутов (окно 1 мин, в памяти процесса). */
export function createRateLimiter(limitPerMin) {
  const hits = new Map();
  return (key) => {
    const t = Date.now();
    const w = hits.get(key);
    if (!w || t - w.start > 60e3) { hits.set(key, { start: t, n: 1 }); return true; }
    w.n += 1;
    if (hits.size > 10000) hits.clear();
    return w.n <= limitPerMin;
  };
}

export function registerOnboardingRoutes(ctx, svc) {
  const { router, http, auth } = ctx;
  const { httpError, reply } = http;
  const limitInn = createRateLimiter(30);
  const limitReg = createRateLimiter(10);
  const guard = (lim, rq) => { if (!lim(rq.ip || 'x')) throw httpError(429, 'Слишком много запросов — повторите через минуту'); };
  const ua = (rq) => rq.headers?.['user-agent'] || null;

  // ---------- публичные ----------
  router.add('GET', '/api/onboarding/meta', { public: true }, async () => svc.meta());

  router.add('POST', '/api/onboarding/inn/check', { public: true }, async (rq) => {
    guard(limitInn, rq);
    const r = await svc.checkInn(rq.body.inn, { kind: rq.body.kind === 'customer' ? 'customer' : 'carrier', actorId: rq.user?.id || null });
    const x = r.result;
    return {
      inn: r.inn, type: r.type, provider: x.provider, found: x.found, name: x.name || null, company_status: x.status || null,
      region_code: x.region_code || null, city: x.city || null, vat: x.vat ?? null, debts_kop: x.debts_kop ?? null, penalties_kop: x.penalties_kop ?? null,
      okved_main: x.okved_main || null, kyc_status: r.kyc.kyc_status, reasons: r.kyc.reasons, warnings: r.kyc.warnings, notes: x.notes || [],
    };
  });

  router.add('GET', '/api/onboarding/invite/:token', { public: true }, async (rq) => {
    guard(limitInn, rq);
    return svc.inviteInfo(rq.params.token);
  });

  router.add('POST', '/api/onboarding/register', { public: true }, async (rq) => {
    guard(limitReg, rq);
    const b = rq.body || {};
    const phone = verifyPhoneToken(b.phoneToken, ctx.config);
    if (!phone) throw httpError(400, 'Подтвердите телефон кодом (токен подтверждения отсутствует или истёк)');
    const r = await svc.register({ ...b, phone }, { ip: rq.ip, userAgent: ua(rq) });
    const s = await auth.createSession(r.userId);
    return reply(201, { token: s.token, org_id: r.orgId, user_id: r.userId, vehicle_id: r.vehicleId, kyc: r.kyc, profile: await svc.profile(r.orgId) }, { 'Set-Cookie': s.cookie });
  });

  // ---------- свой профиль ----------
  const own = { roles: ['carrier', 'customer'] };
  router.add('GET', '/api/onboarding/me', own, async (rq) => {
    if (!rq.user.org_id) throw httpError(404, 'Профиль организации не найден');
    return svc.profile(rq.user.org_id);
  });
  router.add('POST', '/api/onboarding/me/vehicles', { roles: ['carrier'] }, async (rq) => reply(201, { vehicle: await svc.addVehicle(rq.user, rq.body) }));
  router.add('POST', '/api/onboarding/me/vehicles/:id/sts', { roles: ['carrier', 'admin'], maxBody: Math.ceil(STS_MAX_BYTES * 1.4) + 4096 }, async (rq) => {
    const ct = String(rq.headers['content-type'] || '');
    let buf;
    if (/^(image\/|application\/pdf|application\/octet-stream)/.test(ct)) buf = rq.rawBody;
    else if (rq.body?.dataBase64) buf = Buffer.from(String(rq.body.dataBase64).replace(/^data:[^,]+,/, ''), 'base64');
    if (!buf || !buf.length) throw httpError(400, 'Пришлите файл СТС: тело image/jpeg|png|webp|pdf или JSON { dataBase64 }');
    return reply(201, await svc.uploadSts(rq.user, rq.params.id, buf));
  });
  router.add('GET', '/api/onboarding/me/vehicles/:id/sts', { roles: ['carrier', 'admin'] }, async (rq) => {
    const f = await svc.getSts(rq.user, rq.params.id);
    return binary(f.buf, { type: f.mime, headers: { 'Cache-Control': 'private, no-store', 'Content-Disposition': `inline; filename="${f.name}"` } });
  });
  router.add('POST', '/api/onboarding/me/consent', own, async (rq) => svc.giveConsent(rq.user, rq.body, { ip: rq.ip, userAgent: ua(rq) }));
  router.add('POST', '/api/onboarding/me/consent/revoke', own, async (rq) => svc.revokeConsent(rq.user, rq.body, { ip: rq.ip }));

  // ---------- админ ----------
  const admin = { roles: ['admin'] };
  router.add('POST', '/api/onboarding/admin/import', { roles: ['admin'], maxBody: 10 * 1024 * 1024 }, async (rq) => {
    const text = rq.body?.csv ?? rq.text;
    if (!text) throw httpError(400, 'Пришлите CSV: JSON { csv, source, filename } или тело text/csv');
    const source = rq.body?.source || rq.query.source || 'registry';
    const kind = rq.body?.kind || rq.query.kind || 'carrier';
    return reply(201, await svc.importCsv({ text, source, kind, filename: rq.body?.filename || rq.query.filename }, rq.user));
  });
  router.add('GET', '/api/onboarding/admin/batches', admin, async () => ({ batches: await svc.listBatches() }));
  router.add('GET', '/api/onboarding/admin/profiles', admin, async (rq) => ({ profiles: await svc.listProfiles(rq.query) }));
  router.add('GET', '/api/onboarding/admin/profiles/:id', admin, async (rq) => svc.profile(rq.params.id, { forAdmin: true }));
  router.add('POST', '/api/onboarding/admin/profiles/:id/moderate', admin, async (rq) => svc.moderate(rq.params.id, rq.body, rq.user));
  router.add('POST', '/api/onboarding/admin/profiles/:id/recheck', admin, async (rq) => {
    const o = await ctx.db.one('SELECT inn, kind FROM organizations WHERE id=$1', [rq.params.id]);
    if (!o) throw httpError(404, 'Организация не найдена');
    await svc.checkInn(o.inn, { orgId: rq.params.id, actorId: rq.user.id, kind: o.kind });
    return svc.profile(rq.params.id, { forAdmin: true });
  });
  router.add('POST', '/api/onboarding/admin/profiles/:id/invite', admin, async (rq) => svc.reinvite(rq.params.id, rq.user));
  router.add('POST', '/api/onboarding/admin/vehicles/:id/verify', admin, async (rq) => svc.verifyVehicle(rq.params.id, rq.body, rq.user));
}
