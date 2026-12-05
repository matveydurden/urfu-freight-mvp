// Сервис онбординга: импорт, invite, регистрация с opt-in, проверка ИНН, машины и СТС, модерация.
// Работает поверх ctx ядра (db, auth, events, clock, adapters). HTTP-слой — routes.mjs.
import crypto from 'node:crypto';
import { validateInn } from './inn.mjs';
import { CONSENT_TEXTS, CURRENT_CONSENT_VERSION, consentText, buildConsent, hashIp, sha256Hex } from './consent.mjs';
import { prepareImport, normalizeEmail, legalFormFromName, URFO_REGION_CODES } from './csv.mjs';
import { validateVehicle, sniffStsFile } from './vehicle.mjs';
import { assessKyc } from './kyc.mjs';
import { selectInnProvider, selectStorage } from './adapters/index.mjs';

export const INVITE_TTL_DAYS = 30;

const err = (code, message, extra) => Object.assign(new Error(message), { statusCode: code, extra });

export function maskInn(inn) {
  const s = String(inn || '');
  return s.length >= 10 ? `${s.slice(0, 4)}${'•'.repeat(s.length - 6)}${s.slice(-2)}` : s;
}

export function createOnboardingService(ctx) {
  const { db, config, clock, events, log, adapters } = ctx;
  const env = config.raw || {};
  const salt = env.CONSENT_IP_SALT || (config.env === 'production' ? null : 'dev-only-consent-salt');
  if (!env.CONSENT_IP_SALT) log?.warn?.('onboarding: CONSENT_IP_SALT не задан — используется dev-соль (в бою задать в env)');
  const innProvider = selectInnProvider(env, log);
  const storage = () => selectStorage(env, adapters.get('storage'), log);
  const now = () => clock.now();

  let textsReady = null;
  function ensureConsentTexts() {
    textsReady ||= (async () => {
      for (const v of Object.keys(CONSENT_TEXTS)) {
        const t = consentText(v);
        await db.query(`INSERT INTO onb_consent_texts(version, title, body, sha256) VALUES ($1,$2,$3,$4) ON CONFLICT (version) DO NOTHING`, [t.version, t.title, t.text, t.sha256]);
      }
    })().catch((e) => { textsReady = null; throw e; });
    return textsReady;
  }

  const inviteLink = (token) => `${(config.publicUrl || '').replace(/\/$/, '')}/onboarding/index.html?invite=${token}`;

  async function createInvite(t, orgId, { batchId = null, actorId = null } = {}) {
    const token = crypto.randomBytes(24).toString('base64url');
    await t.query(`INSERT INTO onb_invites(org_id, token_hash, batch_id, created_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [orgId, sha256Hex(token), batchId, actorId, now(), new Date(now().getTime() + INVITE_TTL_DAYS * 86400e3)]);
    return { token, link: inviteLink(token) };
  }

  async function log_(t, orgId, action, { note = null, vehicleId = null, actorId = null } = {}) {
    await t.query(`INSERT INTO onb_moderation_log(org_id, vehicle_id, action, note, actor_id, at) VALUES ($1,$2,$3,$4,$5,$6)`, [orgId, vehicleId, action, note, actorId, now()]);
  }

  const svc = {
    innProvider,
    storage,
    ensureConsentTexts,
    inviteLink,

    meta() {
      return {
        consent: { ...consentText(CURRENT_CONSENT_VERSION) },
        innProvider: { name: innProvider.name, mode: innProvider.mode },
        regions: URFO_REGION_CODES,
      };
    },

    // ---------- проверка ИНН ----------
    async checkInn(rawInn, { orgId = null, actorId = null, kind = 'carrier' } = {}) {
      const v = validateInn(rawInn);
      if (!v.ok) throw err(400, v.error);
      let result;
      try {
        result = await innProvider.lookup(v.inn);
      } catch (e) {
        log?.warn?.(`onboarding: провайдер ${innProvider.name} недоступен: ${e.message}`);
        result = { provider: innProvider.name, inn: v.inn, found: true, status: 'unknown', vat: null, debts_kop: null, notes: [`Провайдер недоступен: ${e.message}`] };
      }
      const kyc = assessKyc(result, { kind });
      await db.query(`INSERT INTO onb_inn_checks(org_id, inn, provider, kyc_status, result, actor_id, checked_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [orgId, v.inn, result.provider, kyc.kyc_status, JSON.stringify({ ...result, kyc }), actorId, now()]);
      if (orgId) {
        await db.query(`UPDATE organizations SET kyc_status=$2, kyc_provider=$3, kyc_checked_at=$4, kyc_result=$5,
            tax_regime=COALESCE($6, tax_regime), ogrn=COALESCE(ogrn, $7), okved_main=COALESCE(okved_main, $8), updated_at=now() WHERE id=$1`,
          [orgId, kyc.kyc_status, result.provider, now(), JSON.stringify({ ...result, kyc }), result.vat || null, result.ogrn || null, result.okved_main || null]);
      }
      return { inn: v.inn, type: v.type, result, kyc };
    },

    // ---------- импорт CSV ----------
    async importCsv({ text, source = 'registry', filename = null, kind = 'carrier' }, actor) {
      if (!['carrier', 'customer'].includes(kind)) throw err(400, 'kind: carrier | customer');
      const prep = prepareImport(text, { source });
      if (prep.error) throw err(400, prep.error);
      return db.tx(async (t) => {
        const batch = await t.one(`INSERT INTO onb_import_batches(source, filename, total, rejected, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [source, filename ? String(filename).slice(0, 200) : null, prep.total, prep.rejected.length, actor?.id || null, now()]);
        const invites = [];
        const existing = [];
        for (const r of prep.accepted) {
          const org = await t.one(`INSERT INTO organizations(kind, legal_form, name, short_name, inn, okved_main, region_code, city, status, kyc_status, catalog_visible, source, contact_phone, contact_email, created_at, updated_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'imported','pending',false,'csv_import',$9,$10,$11,$11) ON CONFLICT (inn) DO NOTHING RETURNING id`,
            [kind, r.legal_form, r.name, r.name.slice(0, 120), r.inn, r.okved_main, r.region_code, r.city, r.contact_phone, r.contact_email, now()]);
          if (!org) { existing.push({ line: r.line, inn: r.inn }); continue; }
          await t.query(`INSERT INTO onb_profiles(org_id, contact_name, import_batch_id) VALUES ($1,$2,$3)`, [org.id, r.contact_name, batch.id]);
          const inv = await createInvite(t, org.id, { batchId: batch.id, actorId: actor?.id });
          await t.query(`UPDATE organizations SET status='invited' WHERE id=$1`, [org.id]);
          invites.push({ org_id: org.id, line: r.line, inn: r.inn, name: r.name, phone: r.contact_phone, email: r.contact_email, link: inv.link, warnings: r.warnings });
        }
        const report = { rejected: prep.rejected, existing };
        await t.query(`UPDATE onb_import_batches SET created=$2, existing=$3, report=$4 WHERE id=$1`, [batch.id, invites.length, existing.length, JSON.stringify(report)]);
        const out = { batch_id: batch.id, source, total: prep.total, created: invites.length, existing: existing.length, rejected: prep.rejected.length, report, invites };
        setImmediate(() => events.emit('onboarding.imported', { batchId: batch.id, created: invites.length, existing: existing.length, rejected: prep.rejected.length }));
        return out;
      });
    },

    async listBatches() {
      return db.many(`SELECT id, source, filename, total, created, existing, rejected, created_at FROM onb_import_batches ORDER BY id DESC LIMIT 50`);
    },

    // ---------- invite ----------
    async findInvite(token, q = db) {
      if (!token || String(token).length < 20) return null;
      return q.one(`SELECT i.*, o.name, o.inn, o.kind, o.region_code, o.city, o.status AS org_status, o.contact_email, o.contact_phone
          FROM onb_invites i JOIN organizations o ON o.id = i.org_id WHERE i.token_hash = $1`, [sha256Hex(token)]);
    },

    async inviteInfo(token) {
      const inv = await svc.findInvite(token);
      if (!inv) throw err(404, 'Приглашение не найдено');
      const reason = inv.used_at ? 'Приглашение уже использовано — войдите по телефону'
        : inv.revoked_at ? 'Приглашение отозвано'
        : new Date(inv.expires_at) < now() ? 'Срок приглашения истёк — запросите новое'
        : !['imported', 'invited'].includes(inv.org_status) ? 'Организация уже зарегистрирована' : null;
      return { valid: !reason, reason, org: { name: inv.name, inn_masked: maskInn(inv.inn), kind: inv.kind, region_code: inv.region_code, city: inv.city }, expires_at: inv.expires_at };
    },

    async reinvite(orgId, actor) {
      return db.tx(async (t) => {
        const o = await t.one('SELECT id, status FROM organizations WHERE id=$1 FOR UPDATE', [orgId]);
        if (!o) throw err(404, 'Организация не найдена');
        if (!['imported', 'invited'].includes(o.status)) throw err(409, 'Организация уже зарегистрирована — приглашение не нужно');
        await t.query('UPDATE onb_invites SET revoked_at=$2 WHERE org_id=$1 AND used_at IS NULL AND revoked_at IS NULL', [orgId, now()]);
        const inv = await createInvite(t, orgId, { actorId: actor?.id });
        await t.query(`UPDATE organizations SET status='invited', updated_at=now() WHERE id=$1`, [orgId]);
        await log_(t, orgId, 'invite_issued', { actorId: actor?.id });
        return { link: inv.link };
      });
    },

    // ---------- регистрация (заказчик / перевозчик) ----------
    /**
     * input: { kind, phone (уже подтверждённый ядром OTP), full_name, email, inn, name, region_code, city, regions[], tariff,
     *          consent: {accepted, version}, invite, vehicle }
     */
    async register(input, { ip, userAgent }) {
      await ensureConsentTexts();
      const kind = input.kind;
      if (!['carrier', 'customer'].includes(kind)) throw err(400, 'Тип регистрации: перевозчик или заказчик');
      const phone = input.phone;
      if (!phone) throw err(400, 'Подтвердите телефон кодом');
      const fullName = String(input.full_name || '').trim();
      if (fullName.length < 3 || fullName.length > 120) throw err(400, 'Укажите ФИО контактного лица');
      if (!salt) throw err(500, 'Не настроена соль хэша IP (CONSENT_IP_SALT)');
      const consentProbe = buildConsent({ orgId: null, accepted: input.consent?.accepted, version: input.consent?.version, ip, userAgent, salt, now: now() });
      if (!consentProbe.ok) throw err(400, consentProbe.error);
      if (await db.one('SELECT 1 FROM users WHERE phone=$1', [phone])) throw err(409, 'Этот телефон уже зарегистрирован — войдите по коду');
      const email = input.email ? normalizeEmail(input.email) : null;
      if (input.email && !email) throw err(400, 'Некорректный e-mail');
      const region = input.region_code ? String(input.region_code) : null;
      if (region && !URFO_REGION_CODES.includes(region)) throw err(400, 'Регион — один из субъектов УрФО');
      let vehicle = null;
      if (kind === 'carrier' && input.vehicle) {
        const vv = validateVehicle({ ...input.vehicle, regions: input.vehicle.regions || input.regions || (region ? [region] : []) });
        if (!vv.ok) throw err(400, vv.errors.join('; '), { errors: vv.errors });
        vehicle = vv.vehicle;
      }
      const tariff = kind === 'customer' ? (input.tariff || 'start') : null;
      if (tariff && !['start', 'business', 'corp'].includes(tariff)) throw err(400, 'Тариф: start | business | corp');

      // организация: по приглашению или по ИНН
      let invite = null;
      let innStr;
      if (input.invite) {
        invite = await svc.findInvite(input.invite);
        const info = invite && (await svc.inviteInfo(input.invite));
        if (!invite || !info.valid) throw err(409, info?.reason || 'Приглашение не найдено');
        if (invite.kind !== kind) throw err(409, 'Приглашение выдано для другого типа участника');
        innStr = invite.inn;
        if (input.inn && validateInn(input.inn).inn !== innStr) throw err(409, 'ИНН не совпадает с приглашением');
      } else {
        const v = validateInn(input.inn);
        if (!v.ok) throw err(400, v.error);
        innStr = v.inn;
      }
      const existing = await db.one('SELECT o.id, o.kind, o.status, (SELECT count(*) FROM users u WHERE u.org_id=o.id)::int AS users FROM organizations o WHERE o.inn=$1', [innStr]);
      if (existing && (existing.users > 0 || !['imported', 'invited'].includes(existing.status))) {
        throw err(409, 'Организация с этим ИНН уже зарегистрирована — войдите или попросите доступ у администратора');
      }
      if (existing && existing.kind !== kind) throw err(409, 'ИНН уже в базе с другим типом участника');

      // автопроверка ИНН до создания: ликвидированных/банкротов не регистрируем
      const check = await svc.checkInn(innStr, { kind });
      if (check.kyc.kyc_status === 'failed') {
        throw err(422, `Автопроверка ИНН не пройдена: ${check.kyc.reasons.join('; ')}`, { kyc: check.kyc });
      }
      const r = check.result;
      const name = (r.name || String(input.name || '').trim() || '').slice(0, 300);
      if (!name) throw err(400, 'Укажите наименование организации / ИП');
      const legalForm = legalFormFromName(name, check.type);
      const autoApprove = kind === 'customer' && check.kyc.kyc_status === 'passed';

      const out = await db.tx(async (t) => {
        const kycJson = JSON.stringify({ ...r, kyc: check.kyc });
        let orgId;
        if (existing) {
          orgId = existing.id;
          await t.query(`UPDATE organizations SET status='active', name=$2, legal_form=$3, region_code=COALESCE($4, region_code), city=COALESCE($5, city),
              tax_regime=COALESCE($6, tax_regime), kyc_status=$7, kyc_provider=$8, kyc_checked_at=$9, kyc_result=$10, ogrn=COALESCE(ogrn,$11), kpp=COALESCE(kpp,$12),
              contact_phone=$13, contact_email=COALESCE($14, contact_email), tariff=COALESCE($15, tariff), updated_at=now() WHERE id=$1`,
            [orgId, name, legalForm, region || r.region_code, input.city || r.city, r.vat, check.kyc.kyc_status, r.provider, now(), kycJson, r.ogrn, r.kpp, phone, email, tariff]);
          await t.query(`INSERT INTO onb_profiles(org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
        } else {
          const o = await t.one(`INSERT INTO organizations(kind, legal_form, name, short_name, inn, kpp, ogrn, okved_main, region_code, city, tax_regime, status,
                kyc_status, kyc_provider, kyc_checked_at, kyc_result, tariff, catalog_visible, source, contact_phone, contact_email, created_at, updated_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active',$12,$13,$14,$15,$16,false,'self_signup',$17,$18,$14,$14) RETURNING id`,
            [kind, legalForm, name, name.slice(0, 120), innStr, r.kpp || null, r.ogrn || null, r.okved_main || null, region || r.region_code || null, input.city || r.city || null,
              r.vat || null, check.kyc.kyc_status, r.provider, now(), kycJson, tariff, phone, email]);
          orgId = o.id;
          await t.query(`INSERT INTO onb_profiles(org_id) VALUES ($1)`, [orgId]);
        }
        await t.query(`UPDATE onb_profiles SET contact_name=$2, moderation_status=$3, moderation_note=$4, moderated_at=$5, updated_at=now() WHERE org_id=$1`,
          [orgId, fullName, autoApprove ? 'approved' : 'pending', autoApprove ? 'Авто: заказчик, автопроверка ИНН пройдена' : null, autoApprove ? now() : null]);
        await t.query(`UPDATE onb_inn_checks SET org_id=$1 WHERE id = (SELECT max(id) FROM onb_inn_checks WHERE inn=$2 AND org_id IS NULL)`, [orgId, innStr]);
        const user = await t.one(`INSERT INTO users(org_id, role, full_name, phone, email, status, consent_at, consent_version, created_at)
            VALUES ($1,$2,$3,$4,$5,'active',$6,$7,$6) RETURNING id`, [orgId, kind, fullName, phone, email, now(), consentProbe.record.text_version]);
        const c = consentProbe.record;
        await t.query(`INSERT INTO onb_consents(org_id, user_id, subject, text_version, text_sha256, ip_hash, user_agent, given_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [orgId, user.id, kind, c.text_version, c.text_sha256, c.ip_hash, c.user_agent, c.given_at]);
        if (invite) await t.query('UPDATE onb_invites SET used_at=$2 WHERE id=$1', [invite.id, now()]);
        let vehicleId = null;
        if (vehicle) {
          const v = await t.one(`INSERT INTO vehicles(org_id, driver_user_id, body_type, length_m, capacity_t, has_koniki, reg_number, sts_number, regions)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [orgId, user.id, vehicle.body_type, vehicle.length_m, vehicle.capacity_t, vehicle.has_koniki, vehicle.reg_number, vehicle.sts_number, vehicle.regions]);
          vehicleId = v.id;
        }
        await log_(t, orgId, invite ? 'registered_by_invite' : 'registered', { actorId: user.id });
        return { orgId, userId: user.id, vehicleId };
      });
      await events.emit('onboarding.registered', { orgId: out.orgId, kind, viaInvite: !!invite, kycStatus: check.kyc.kyc_status });
      await events.emit('onboarding.consent_given', { orgId: out.orgId, version: consentProbe.record.text_version });
      return { ...out, kyc: check.kyc };
    },

    // ---------- профиль ----------
    async profile(orgId, { forAdmin = false } = {}) {
      const o = await db.one(`SELECT o.*, p.moderation_status, p.moderation_note, p.moderated_at, p.contact_name, p.rating
          FROM organizations o LEFT JOIN onb_profiles p ON p.org_id = o.id WHERE o.id = $1`, [orgId]);
      if (!o) throw err(404, 'Организация не найдена');
      const [consents, vehicles, checks, visible, logRows, users] = await Promise.all([
        db.many(`SELECT id, subject, text_version, text_sha256, ip_hash, given_at, revoked_at, revoke_reason FROM onb_consents WHERE org_id=$1 ORDER BY given_at DESC`, [orgId]),
        db.many(`SELECT id, body_type, length_m, capacity_t, has_koniki, reg_number, sts_number, sts_photo_key IS NOT NULL AS has_sts, sts_photo_sha256, regions, verification_status, verification_note, created_at
            FROM vehicles WHERE org_id=$1 ORDER BY created_at`, [orgId]),
        db.many(`SELECT id, provider, kyc_status, result, checked_at FROM onb_inn_checks WHERE org_id=$1 ORDER BY checked_at DESC LIMIT ${forAdmin ? 10 : 1}`, [orgId]),
        db.one('SELECT 1 AS ok FROM onb_catalog_carriers WHERE org_id=$1', [orgId]),
        forAdmin ? db.many('SELECT action, note, vehicle_id, at FROM onb_moderation_log WHERE org_id=$1 ORDER BY at DESC LIMIT 30', [orgId]) : [],
        forAdmin ? db.many('SELECT id, role, full_name, status, created_at FROM users WHERE org_id=$1 ORDER BY created_at', [orgId]) : [],
      ]);
      const active = consents.find((c) => !c.revoked_at) || null;
      const checklist = {
        consent: !!active,
        kyc: o.kyc_status === 'passed' || o.kyc_status === 'manual_review',
        vehicle_with_sts: o.kind !== 'carrier' || vehicles.some((v) => v.has_sts),
        moderation: o.moderation_status === 'approved',
      };
      return {
        org: {
          id: o.id, kind: o.kind, legal_form: o.legal_form, name: o.name, short_name: o.short_name, inn: o.inn, kpp: o.kpp, ogrn: o.ogrn, okved_main: o.okved_main,
          region_code: o.region_code, city: o.city, tax_regime: o.tax_regime, status: o.status, kyc_status: o.kyc_status, kyc_checked_at: o.kyc_checked_at,
          tariff: o.tariff, catalog_visible: o.catalog_visible, source: o.source, contact_phone: o.contact_phone, contact_email: o.contact_email,
          moderation_status: o.moderation_status || 'pending', moderation_note: o.moderation_note, moderated_at: o.moderated_at, contact_name: o.contact_name, rating: o.rating,
        },
        in_catalog: !!visible,
        checklist,
        consent: active ? { version: active.text_version, given_at: active.given_at, text_sha256: active.text_sha256 } : null,
        consents: consents.map((c) => ({ ...c, ip_hash: forAdmin ? c.ip_hash.slice(0, 16) + '…' : undefined })),
        kyc: checks[0] ? { provider: checks[0].provider, checked_at: checks[0].checked_at, ...pickKyc(checks[0].result), kyc_status: checks[0].kyc_status } : null,
        checks: forAdmin ? checks.map((c) => ({ id: c.id, provider: c.provider, kyc_status: c.kyc_status, checked_at: c.checked_at, result: c.result })) : undefined,
        vehicles,
        log: forAdmin ? logRows : undefined,
        users: forAdmin ? users : undefined,
      };
    },

    // ---------- машины и СТС ----------
    async addVehicle(user, input) {
      if (!user.org_id) throw err(409, 'Сначала зарегистрируйте организацию');
      const org = await db.one('SELECT kind, region_code FROM organizations WHERE id=$1', [user.org_id]);
      if (org?.kind !== 'carrier') throw err(403, 'Машины добавляет перевозчик');
      const vv = validateVehicle({ ...input, regions: input.regions?.length ? input.regions : org.region_code ? [org.region_code] : [] });
      if (!vv.ok) throw err(400, vv.errors.join('; '), { errors: vv.errors });
      const bad = vv.vehicle.regions.filter((r) => !URFO_REGION_CODES.includes(r));
      if (bad.length) throw err(400, `Регионы вне УрФО: ${bad.join(', ')}`);
      const v = vv.vehicle;
      const row = await db.one(`INSERT INTO vehicles(org_id, driver_user_id, body_type, length_m, capacity_t, has_koniki, reg_number, sts_number, regions)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, body_type, length_m, capacity_t, has_koniki, reg_number, sts_number, regions, verification_status`,
        [user.org_id, user.id, v.body_type, v.length_m, v.capacity_t, v.has_koniki, v.reg_number, v.sts_number, v.regions]);
      await log_(db, user.org_id, 'vehicle_added', { vehicleId: row.id, actorId: user.id });
      return row;
    },

    async uploadSts(user, vehicleId, buf) {
      const v = await db.one('SELECT id, org_id FROM vehicles WHERE id=$1', [vehicleId]);
      if (!v || (user.role !== 'admin' && v.org_id !== user.org_id)) throw err(404, 'Машина не найдена');
      const sniff = sniffStsFile(buf);
      if (!sniff.ok) throw err(400, sniff.error);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const key = `sts/${v.org_id}/${v.id}-${sha.slice(0, 16)}.${sniff.ext}`;
      const put = await storage().putObject({ key, body: buf, contentType: sniff.mime });
      await db.query(`UPDATE vehicles SET sts_photo_key=$2, sts_photo_sha256=$3, verification_status='pending', verification_note=NULL, updated_at=now() WHERE id=$1`, [v.id, put.key || key, sha]);
      await log_(db, v.org_id, 'sts_uploaded', { vehicleId: v.id, actorId: user.id });
      return { vehicle_id: v.id, key: put.key || key, sha256: sha, size: buf.length, mime: sniff.mime, verification_status: 'pending' };
    },

    async getSts(user, vehicleId) {
      const v = await db.one('SELECT id, org_id, sts_photo_key FROM vehicles WHERE id=$1', [vehicleId]);
      if (!v || (user.role !== 'admin' && v.org_id !== user.org_id)) throw err(404, 'Машина не найдена');
      if (!v.sts_photo_key) throw err(404, 'СТС не загружен');
      const o = await storage().getObject(v.sts_photo_key);
      return { buf: o.body, mime: o.contentType || 'application/octet-stream', name: v.sts_photo_key.split('/').pop() };
    },

    // ---------- согласие 152-ФЗ ----------
    async giveConsent(user, input, { ip, userAgent }) {
      await ensureConsentTexts();
      if (!user.org_id) throw err(409, 'Нет организации');
      const org = await db.one('SELECT kind FROM organizations WHERE id=$1', [user.org_id]);
      const b = buildConsent({ orgId: user.org_id, userId: user.id, accepted: input.accepted, version: input.version, ip, userAgent, salt, now: now() });
      if (!b.ok) throw err(400, b.error);
      const c = b.record;
      await db.tx(async (t) => {
        if (await t.one('SELECT 1 FROM onb_consents WHERE org_id=$1 AND revoked_at IS NULL', [user.org_id])) throw err(409, 'Согласие уже действует');
        await t.query(`INSERT INTO onb_consents(org_id, user_id, subject, text_version, text_sha256, ip_hash, user_agent, given_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [user.org_id, user.id, org.kind === 'customer' ? 'customer' : 'carrier', c.text_version, c.text_sha256, c.ip_hash, c.user_agent, c.given_at]);
        await t.query('UPDATE users SET consent_at=$2, consent_version=$3 WHERE org_id=$1', [user.org_id, c.given_at, c.text_version]);
        // возврат в каталог — только если модерация уже одобрена
        await t.query(`UPDATE organizations o SET catalog_visible = true, updated_at=now() FROM onb_profiles p
            WHERE o.id=$1 AND p.org_id=o.id AND p.moderation_status='approved' AND o.kind='carrier' AND o.status='active'`, [user.org_id]);
        await log_(t, user.org_id, 'consent_given', { actorId: user.id, note: c.text_version });
      });
      await events.emit('onboarding.consent_given', { orgId: user.org_id, version: c.text_version });
      return svc.profile(user.org_id);
    },

    async revokeConsent(user, { reason = null } = {}, { ip }) {
      if (!user.org_id) throw err(409, 'Нет организации');
      if (!salt) throw err(500, 'Не настроена соль хэша IP (CONSENT_IP_SALT)');
      const at = now();
      await db.tx(async (t) => {
        const r = await t.query(`UPDATE onb_consents SET revoked_at=$2, revoke_ip_hash=$3, revoke_reason=$4 WHERE org_id=$1 AND revoked_at IS NULL`,
          [user.org_id, at, hashIp(ip, salt), reason ? String(reason).slice(0, 300) : null]);
        if (!r.rowCount) throw err(409, 'Действующего согласия нет');
        await t.query('UPDATE organizations SET catalog_visible=false, updated_at=now() WHERE id=$1', [user.org_id]);
        await t.query('UPDATE users SET consent_at=NULL WHERE org_id=$1', [user.org_id]);
        await log_(t, user.org_id, 'consent_revoked', { actorId: user.id, note: reason });
      });
      await events.emit('onboarding.consent_revoked', { orgId: user.org_id, at: at.toISOString() });
      return svc.profile(user.org_id);
    },

    // ---------- админ: модерация ----------
    async listProfiles({ status = 'pending', kind = null, q = null } = {}) {
      const where = [];
      const params = [];
      const p = (v) => { params.push(v); return `$${params.length}`; };
      if (status === 'pending') where.push(`o.status='active' AND coalesce(pr.moderation_status,'pending')='pending'`);
      else if (status === 'approved' || status === 'rejected') where.push(`o.status='active' AND pr.moderation_status=${p(status)}`);
      else if (status === 'imported') where.push(`o.status IN ('imported','invited')`);
      else if (status === 'blocked') where.push(`o.status='blocked'`);
      else if (status !== 'all') throw err(400, 'status: pending | approved | rejected | imported | blocked | all');
      where.push(`o.kind IN ('carrier','customer')`);
      if (kind) where.push(`o.kind=${p(kind)}`);
      if (q) where.push(`(o.name ILIKE ${p('%' + q + '%')} OR o.inn LIKE ${p(String(q).replace(/\D/g, '') + '%')})`);
      return db.many(`SELECT o.id, o.kind, o.name, o.inn, o.region_code, o.city, o.status, o.kyc_status, o.catalog_visible, o.source, o.created_at,
            coalesce(pr.moderation_status,'pending') AS moderation_status, pr.moderated_at,
            EXISTS (SELECT 1 FROM onb_consents c WHERE c.org_id=o.id AND c.revoked_at IS NULL) AS has_consent,
            (SELECT count(*) FROM vehicles v WHERE v.org_id=o.id)::int AS vehicles,
            (SELECT count(*) FROM vehicles v WHERE v.org_id=o.id AND v.sts_photo_key IS NOT NULL)::int AS vehicles_with_sts,
            EXISTS (SELECT 1 FROM onb_catalog_carriers cc WHERE cc.org_id=o.id) AS in_catalog
          FROM organizations o LEFT JOIN onb_profiles pr ON pr.org_id=o.id
          WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC LIMIT 300`, params);
    },

    async moderate(orgId, { action, note = null }, actor) {
      if (!['approve', 'reject', 'block', 'unblock'].includes(action)) throw err(400, 'action: approve | reject | block | unblock');
      const res = await db.tx(async (t) => {
        const o = await t.one(`SELECT o.*, p.moderation_status FROM organizations o LEFT JOIN onb_profiles p ON p.org_id=o.id WHERE o.id=$1 FOR UPDATE OF o`, [orgId]);
        if (!o || !['carrier', 'customer'].includes(o.kind)) throw err(404, 'Профиль не найден');
        await t.query('INSERT INTO onb_profiles(org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING', [orgId]);
        const hasConsent = !!(await t.one('SELECT 1 FROM onb_consents WHERE org_id=$1 AND revoked_at IS NULL', [orgId]));
        if (action === 'approve') {
          const problems = [];
          if (o.status !== 'active') problems.push(o.status === 'blocked' ? 'профиль заблокирован' : 'организация ещё не зарегистрировалась по приглашению');
          if (!hasConsent) problems.push('нет действующего согласия 152-ФЗ');
          if (o.kyc_status === 'failed') problems.push('автопроверка ИНН не пройдена');
          if (o.kyc_status === 'pending') problems.push('автопроверка ИНН не выполнена');
          if (o.kind === 'carrier' && !(await t.one('SELECT 1 FROM vehicles WHERE org_id=$1 AND sts_photo_key IS NOT NULL', [orgId]))) problems.push('нет машины с загруженным СТС');
          if (o.kyc_status === 'manual_review' && !note) problems.push('автопроверка требует ручного решения — укажите комментарий');
          if (problems.length) throw err(409, `Нельзя одобрить: ${problems.join('; ')}`, { problems });
          await t.query(`UPDATE onb_profiles SET moderation_status='approved', moderation_note=$2, moderated_at=$3, moderated_by=$4, updated_at=now() WHERE org_id=$1`, [orgId, note, now(), actor.id]);
          if (o.kyc_status === 'manual_review') await t.query(`UPDATE organizations SET kyc_status='passed', kyc_result = kyc_result || $2::jsonb WHERE id=$1`, [orgId, JSON.stringify({ manual_decision: { by: actor.id, at: now(), note } })]);
          await t.query(`UPDATE organizations SET catalog_visible = (kind='carrier'), updated_at=now() WHERE id=$1`, [orgId]);
          await t.query(`UPDATE vehicles SET verification_status='verified', verification_note='Одобрено вместе с профилем', updated_at=now() WHERE org_id=$1 AND sts_photo_key IS NOT NULL AND verification_status='pending'`, [orgId]);
        } else if (action === 'reject') {
          if (!note) throw err(400, 'Укажите причину отказа');
          await t.query(`UPDATE onb_profiles SET moderation_status='rejected', moderation_note=$2, moderated_at=$3, moderated_by=$4, updated_at=now() WHERE org_id=$1`, [orgId, note, now(), actor.id]);
          await t.query('UPDATE organizations SET catalog_visible=false, updated_at=now() WHERE id=$1', [orgId]);
        } else if (action === 'block') {
          await t.query(`UPDATE organizations SET status='blocked', catalog_visible=false, updated_at=now() WHERE id=$1`, [orgId]);
          await t.query(`UPDATE users SET status='blocked' WHERE org_id=$1`, [orgId]);
          await t.query(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE org_id=$1)`, [orgId]);
        } else if (action === 'unblock') {
          if (o.status !== 'blocked') throw err(409, 'Профиль не заблокирован');
          await t.query(`UPDATE organizations SET status='active', updated_at=now() WHERE id=$1`, [orgId]);
          await t.query(`UPDATE users SET status='active' WHERE org_id=$1 AND status='blocked'`, [orgId]);
          await t.query(`UPDATE organizations o SET catalog_visible=true FROM onb_profiles p WHERE o.id=$1 AND p.org_id=o.id AND p.moderation_status='approved' AND o.kind='carrier' AND $2`, [orgId, hasConsent]);
        }
        await log_(t, orgId, action, { note, actorId: actor.id });
        return { kind: o.kind };
      });
      await events.emit('onboarding.moderated', { orgId, action, kind: res.kind });
      return svc.profile(orgId, { forAdmin: true });
    },

    async verifyVehicle(vehicleId, { status, note = null }, actor) {
      if (!['verified', 'rejected'].includes(status)) throw err(400, 'status: verified | rejected');
      const v = await db.one('SELECT id, org_id, sts_photo_key FROM vehicles WHERE id=$1', [vehicleId]);
      if (!v) throw err(404, 'Машина не найдена');
      if (status === 'verified' && !v.sts_photo_key) throw err(409, 'Нельзя подтвердить машину без фото СТС');
      if (status === 'rejected' && !note) throw err(400, 'Укажите причину');
      await db.query(`UPDATE vehicles SET verification_status=$2, verification_note=$3, updated_at=now() WHERE id=$1`, [vehicleId, status, note]);
      await log_(db, v.org_id, `vehicle_${status}`, { vehicleId, note, actorId: actor.id });
      return { id: vehicleId, verification_status: status };
    },
  };
  return svc;
}

function pickKyc(result = {}) {
  return {
    found: result.found,
    name: result.name,
    company_status: result.status,
    vat: result.vat ?? null,
    debts_kop: result.debts_kop ?? null,
    penalties_kop: result.penalties_kop ?? null,
    kyc_status: result.kyc?.kyc_status,
    reasons: result.kyc?.reasons || [],
    warnings: result.kyc?.warnings || [],
    notes: result.notes || [],
  };
}
