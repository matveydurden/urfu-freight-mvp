// Сквозной сценарий онбординга на ядре (своя БД reisk_test_onboarding): импорт CSV → invite → OTP →
// регистрация с opt-in → СТС → модерация → каталог → отзыв согласия → выпадение из каталога.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from '../helpers/app.mjs';
import { completeInn } from '../../src/modules/onboarding/inn.mjs';
import { MOCK_FIXTURES } from '../../src/modules/onboarding/adapters/inn-mock.mjs';
import { CURRENT_CONSENT_VERSION } from '../../src/modules/onboarding/consent.mjs';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const liquidatedInn = Object.entries(MOCK_FIXTURES).find(([, v]) => v.status === 'liquidated')[0];

let t;
let admin;
test.before(async () => {
  t = await startTestApp({ name: 'onboarding', modules: ['onboarding'] });
  admin = (await t.login('admin')).token;
});
test.after(async () => { await t?.close(); });

async function phoneToken(phone) {
  const r1 = await t.api('POST', '/api/auth/otp/request', { phone });
  const r2 = await t.api('POST', '/api/auth/otp/verify', { phone, code: r1.body.devCode });
  assert.equal(r2.body.registered, false);
  return r2.body.phoneToken;
}

const inCatalog = async (orgId) => !!(await t.db.one('SELECT 1 FROM onb_catalog_carriers WHERE org_id=$1', [orgId]));

test('Публичная проверка ИНН: контрольная сумма, мок-провайдер, статус/долги/НДС', async () => {
  const bad = await t.api('POST', '/api/onboarding/inn/check', { inn: '7707083894' });
  assert.equal(bad.status, 400);
  const ok = await t.api('POST', '/api/onboarding/inn/check', { inn: completeInn('667100001') });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.provider, 'mock');
  assert.equal(ok.body.kyc_status, 'passed');
  assert.equal(ok.body.vat, 'vat');
  assert.equal(ok.body.debts_kop, 0);
  const liq = await t.api('POST', '/api/onboarding/inn/check', { inn: liquidatedInn });
  assert.equal(liq.body.kyc_status, 'failed');
});

test('Демо-перевозчики ядра видны в каталоге только с согласием и модерацией', async () => {
  const n = await t.db.one('SELECT count(*)::int AS n FROM onb_catalog_carriers');
  assert.ok(n.n >= 6);
  // приглашённые и ожидающие модерации — не в каталоге
  const hidden = await t.db.one(`SELECT count(*)::int AS n FROM organizations o WHERE o.kind='carrier' AND o.id NOT IN (SELECT org_id FROM onb_catalog_carriers)`);
  assert.ok(hidden.n >= 4);
});

test('Импорт CSV (только админ) → invite → регистрация по приглашению с opt-in → модерация → каталог → отзыв', async () => {
  const inn = completeInn('667100901');
  const csv = `ИНН;Наименование;ОКВЭД;Телефон;Регион\n${inn};ООО «Тест-Импорт»;49.41;89120009001;66\n${completeInn('667100902')};ООО «Не перевозчик»;47.11;;66\n123;Ошибка;49.41;;`;
  const cust = (await t.login('customer')).token;
  assert.equal((await t.api('POST', '/api/onboarding/admin/import', { csv }, cust)).status, 403);
  const imp = await t.api('POST', '/api/onboarding/admin/import', { csv, source: 'registry', filename: 'reestr.csv' }, admin);
  assert.equal(imp.status, 201, JSON.stringify(imp.body));
  assert.equal(imp.body.created, 1);
  assert.equal(imp.body.rejected, 2);
  const link = imp.body.invites[0].link;
  const token = new URL(link, 'http://x').searchParams.get('invite');
  const orgId = imp.body.invites[0].org_id;
  assert.equal(await inCatalog(orgId), false, 'импортированный — не в каталоге');

  const info = await t.api('GET', `/api/onboarding/invite/${token}`);
  assert.equal(info.body.valid, true);
  assert.match(info.body.org.inn_masked, /•/);

  const pt = await phoneToken('+79120009001');
  // без галочки согласия — отказ
  const noConsent = await t.api('POST', '/api/onboarding/register', { kind: 'carrier', phoneToken: pt, full_name: 'Тест Импортов', invite: token, consent: { accepted: false } });
  assert.equal(noConsent.status, 400);
  assert.match(noConsent.body.error, /152-ФЗ/);
  const reg = await t.api('POST', '/api/onboarding/register', {
    kind: 'carrier', phoneToken: pt, full_name: 'Тест Импортов', invite: token, region_code: '66',
    consent: { accepted: true, version: CURRENT_CONSENT_VERSION },
    vehicle: { body_type: 'shalanda', length_m: 13.6, capacity_t: 20, has_koniki: true, reg_number: 'А001ВС196', regions: ['66', '74'] },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  assert.equal(reg.body.org_id, orgId);
  assert.ok(reg.headers.get('set-cookie').includes('rk_session='));
  const carrier = reg.body.token;

  // согласие зафиксировано: версия, sha текста, HMAC IP (не сам IP), время
  const c = await t.db.one('SELECT * FROM onb_consents WHERE org_id=$1', [orgId]);
  assert.equal(c.text_version, CURRENT_CONSENT_VERSION);
  assert.match(c.ip_hash, /^[0-9a-f]{64}$/);
  assert.ok(!c.ip_hash.includes('127.0.0.1'));
  assert.ok(c.given_at);
  assert.equal((await t.db.one('SELECT sha256 FROM onb_consent_texts WHERE version=$1', [c.text_version])).sha256, c.text_sha256);

  // повторное использование приглашения запрещено
  assert.equal((await t.api('GET', `/api/onboarding/invite/${token}`)).body.valid, false);

  // модерация без СТС — нельзя
  let mod = await t.api('POST', `/api/onboarding/admin/profiles/${orgId}/moderate`, { action: 'approve' }, admin);
  assert.equal(mod.status, 409);
  assert.match(mod.body.error, /СТС/);

  // загрузка СТС (сигнатура проверяется), чужой не может
  const vehId = reg.body.vehicle_id;
  const html = await t.api('POST', `/api/onboarding/me/vehicles/${vehId}/sts`, { dataBase64: Buffer.from('<html>').toString('base64') }, carrier);
  assert.equal(html.status, 400);
  const otherCarrier = (await t.login('carrier')).token;
  assert.equal((await t.api('POST', `/api/onboarding/me/vehicles/${vehId}/sts`, { dataBase64: JPEG.toString('base64') }, otherCarrier)).status, 404);
  const up = await t.api('POST', `/api/onboarding/me/vehicles/${vehId}/sts`, JPEG, carrier, { 'Content-Type': 'image/jpeg' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.mime, 'image/jpeg');
  const file = await t.api('GET', `/api/onboarding/me/vehicles/${vehId}/sts`, null, admin);
  assert.equal(file.status, 200);
  assert.deepEqual(Buffer.from(file.body), JPEG);

  mod = await t.api('POST', `/api/onboarding/admin/profiles/${orgId}/moderate`, { action: 'approve' }, admin);
  assert.equal(mod.status, 200, JSON.stringify(mod.body));
  assert.equal(mod.body.in_catalog, true);
  assert.equal(mod.body.vehicles[0].verification_status, 'verified');
  assert.equal(await inCatalog(orgId), true);

  // отзыв согласия → немедленно вне каталога, запись не удалена
  const rev = await t.api('POST', '/api/onboarding/me/consent/revoke', { reason: 'тест' }, carrier);
  assert.equal(rev.status, 200, JSON.stringify(rev.body));
  assert.equal(rev.body.in_catalog, false);
  assert.equal(rev.body.consent, null);
  assert.equal(await inCatalog(orgId), false);
  const rows = await t.db.many('SELECT revoked_at, revoke_ip_hash FROM onb_consents WHERE org_id=$1', [orgId]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].revoked_at && rows[0].revoke_ip_hash);
  assert.equal((await t.api('POST', '/api/onboarding/me/consent/revoke', {}, carrier)).status, 409);
  // админ не может вернуть в каталог без согласия
  assert.equal((await t.api('POST', `/api/onboarding/admin/profiles/${orgId}/moderate`, { action: 'approve' }, admin)).status, 409);

  // повторное согласие (новая запись) → снова в каталоге, т.к. модерация одобрена
  const again = await t.api('POST', '/api/onboarding/me/consent', { accepted: true, version: CURRENT_CONSENT_VERSION }, carrier);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.in_catalog, true);
  assert.equal((await t.db.one('SELECT count(*)::int AS n FROM onb_consents WHERE org_id=$1', [orgId])).n, 2);
  assert.equal((await t.api('POST', '/api/onboarding/me/consent', { accepted: true, version: CURRENT_CONSENT_VERSION }, carrier)).status, 409);

  // блокировка → вне каталога, вход закрыт
  const blk = await t.api('POST', `/api/onboarding/admin/profiles/${orgId}/moderate`, { action: 'block' }, admin);
  assert.equal(blk.body.in_catalog, false);
  assert.equal((await t.api('GET', '/api/onboarding/me', null, carrier)).status, 401);
});

test('Самостоятельная регистрация заказчика: автоодобрение при пройденной проверке, ликвидированные — отказ', async () => {
  const pt = await phoneToken('+79120009002');
  const r = await t.api('POST', '/api/onboarding/register', {
    kind: 'customer', phoneToken: pt, full_name: 'Логист Тестов', inn: completeInn('667100003'), name: 'ООО «Металлобаза Тест»', tariff: 'business',
    consent: { accepted: true, version: CURRENT_CONSENT_VERSION },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.profile.org.moderation_status, 'approved');
  assert.equal(r.body.profile.org.tariff, 'business');
  const me = await t.api('GET', '/api/onboarding/me', null, r.body.token);
  assert.equal(me.body.org.kind, 'customer');

  const pt2 = await phoneToken('+79120009003');
  const liq = await t.api('POST', '/api/onboarding/register', { kind: 'carrier', phoneToken: pt2, full_name: 'Иван Тестов', inn: liquidatedInn, consent: { accepted: true, version: CURRENT_CONSENT_VERSION } });
  assert.equal(liq.status, 422);
  assert.match(liq.body.error, /Ликвидирована/);
  // без подтверждённого телефона — нельзя
  assert.equal((await t.api('POST', '/api/onboarding/register', { kind: 'carrier', phoneToken: 'x.y', full_name: 'Иван', inn: completeInn('667100005'), consent: { accepted: true } })).status, 400);
  // тот же ИНН второй раз — конфликт
  const pt3 = await phoneToken('+79120009004');
  assert.equal((await t.api('POST', '/api/onboarding/register', { kind: 'customer', phoneToken: pt3, full_name: 'Второй Логист', inn: completeInn('667100003'), consent: { accepted: true, version: CURRENT_CONSENT_VERSION } })).status, 409);
});

test('Машина: валидация через API и права', async () => {
  const { token } = await t.login('carrier');
  const bad = await t.api('POST', '/api/onboarding/me/vehicles', { body_type: 'shalanda', length_m: 9, capacity_t: 20 }, token);
  assert.equal(bad.status, 400);
  const ok = await t.api('POST', '/api/onboarding/me/vehicles', { body_type: 'tent_top', length_m: 12, capacity_t: 18, regions: ['66'] }, token);
  assert.equal(ok.status, 201);
  assert.equal(ok.body.vehicle.verification_status, 'pending');
  const cust = (await t.login('customer')).token;
  assert.equal((await t.api('POST', '/api/onboarding/me/vehicles', { body_type: 'tent_top', length_m: 12, capacity_t: 18 }, cust)).status, 403);
  // админ: подтверждение машины без СТС запрещено
  assert.equal((await t.api('POST', `/api/onboarding/admin/vehicles/${ok.body.vehicle.id}/verify`, { status: 'verified' }, admin)).status, 409);
  const list = await t.api('GET', '/api/onboarding/admin/profiles?status=pending', null, admin);
  assert.ok(list.body.profiles.length >= 2);
});
