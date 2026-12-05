// Демо-данные онбординга (DEMO_MODE и тесты). Все организации, люди и номера вымышлены; ИНН — с кодом «00»
// (как у ядра) и верной контрольной суммой. Идемпотентно: повторный запуск ничего не дублирует и не
// «возвращает» отозванные согласия.
import { completeInn } from './inn.mjs';
import { CURRENT_CONSENT_VERSION, consentText, hashIp } from './consent.mjs';

// 1×1 PNG — заглушка фото СТС для демо-машин.
const DEMO_STS_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const ONB_DEMO_IDS = { firstCarrierOrg: id(100101), pendingOrg: id(100107), manualReviewOrg: id(100108) };

// [n, legal_form, name, short, region, city, rating, moderation, kyc, vehicle, phone, contact]
const CARRIERS = [
  [1, 'OOO', 'ООО «Исеть-Тракс» (вымышл.)', 'Исеть-Тракс', '66', 'Екатеринбург', 4.7, 'approved', 'passed', ['shalanda', 13.6, 20, true, ['66', '74', '72']], 'Андрей Шилов'],
  [2, 'IP', 'ИП Ведерников А. В. (вымышл.)', 'ИП Ведерников', '66', 'Каменск-Уральский', 4.4, 'approved', 'passed', ['tent_top', 12, 20, false, ['66', '45']], 'Алексей Ведерников'],
  [3, 'OOO', 'ООО «Магнит-Рейс» (вымышл.)', 'Магнит-Рейс', '74', 'Магнитогорск', 4.9, 'approved', 'passed', ['shalanda', 13.6, 25, true, ['74', '66']], 'Сергей Мухаметов'],
  [4, 'IP', 'ИП Хабибуллин Р. Р. (вымышл.)', 'ИП Хабибуллин', '72', 'Тюмень', 4.2, 'approved', 'passed', ['shalanda', 12, 20, false, ['72', '66', '86']], 'Ринат Хабибуллин'],
  [5, 'OOO', 'ООО «Югра-Металл-Транс» (вымышл.)', 'Югра-Металл-Транс', '86', 'Сургут', 4.6, 'approved', 'passed', ['tent_top', 13.6, 25, false, ['86', '89', '72']], 'Евгений Сафронов'],
  [6, 'IP', 'ИП Пермяков Д. И. (вымышл.)', 'ИП Пермяков', '45', 'Курган', 3.9, 'approved', 'passed', ['shalanda', 6, 10, false, ['45', '66', '74']], 'Денис Пермяков'],
  [7, 'IP', 'ИП Голованов М. Ю. (вымышл.)', 'ИП Голованов', '66', 'Первоуральск', null, 'pending', 'passed', ['shalanda', 12, 20, true, ['66']], 'Максим Голованов'],
  [8, 'OOO', 'ООО «СибирьГрузАвто-Демо» (вымышл.)', 'СибирьГрузАвто', '72', 'Тобольск', null, 'pending', 'manual_review', ['tent_top', 13.6, 25, false, ['72', '86']], 'Олег Ершов'],
];
const INVITED = [
  [9, 'OOO', 'ООО «Шадринск-Логистик» (вымышл.)', '45', 'Шадринск'],
  [10, 'IP', 'ИП Кузнецов С. Н. (вымышл.)', '74', 'Златоуст'],
];

export async function seedOnboarding(ctx, svc) {
  const { db, config } = ctx;
  await svc.ensureConsentTexts();
  const salt = config.raw?.CONSENT_IP_SALT || 'dev-only-consent-salt';
  const t = consentText(CURRENT_CONSENT_VERSION);
  const ipHash = hashIp('seed', salt);
  const consent = (orgId, userId, subject) => db.query(
    `INSERT INTO onb_consents(org_id, user_id, subject, text_version, text_sha256, ip_hash, user_agent)
     SELECT $1,$2,$3,$4,$5,$6,'seed' WHERE NOT EXISTS (SELECT 1 FROM onb_consents WHERE org_id=$1)`,
    [orgId, userId, subject, t.version, t.sha256, ipHash]);

  // Демо-организации ядра: в каталог только с согласием и модерацией (152-ФЗ)
  const core = await db.many(`SELECT o.id, o.kind, (SELECT u.id FROM users u WHERE u.org_id=o.id ORDER BY u.created_at LIMIT 1) AS user_id
      FROM organizations o WHERE o.source='seed' AND o.kind IN ('carrier','customer')`);
  for (const o of core) {
    const rating = o.kind === 'carrier' ? (o.id.endsWith('20') ? 4.8 : 4.5) : null;
    await db.query(`INSERT INTO onb_profiles(org_id, moderation_status, moderation_note, moderated_at, rating) VALUES ($1,'approved','Демо-данные ядра', now(), $2) ON CONFLICT (org_id) DO NOTHING`, [o.id, rating]);
    await consent(o.id, o.user_id, o.kind);
  }

  const storage = svc.storage();
  for (const [n, lf, name, short, region, city, rating, moderation, kyc, veh, contact] of CARRIERS) {
    const orgId = id(100100 + n);
    const userId = id(100200 + n);
    const vehId = id(100300 + n);
    const inn = lf === 'IP' ? completeInn(`00${region}10${String(n).padStart(4, '0')}`) : completeInn(`00${region}10${String(n).padStart(3, '0')}`);
    const approved = moderation === 'approved';
    const created = await db.one(`INSERT INTO organizations(id, kind, legal_form, name, short_name, inn, okved_main, region_code, city, tax_regime, status, kyc_status, kyc_provider, kyc_checked_at,
          kyc_result, catalog_visible, source, contact_phone)
        VALUES ($1,'carrier',$2,$3,$4,$5,'49.41',$6,$7,$8,'active',$9,'mock',now(),$10,$11,'self_signup',$12) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [orgId, lf, name, short, inn, region, city, lf === 'IP' ? 'no_vat' : 'vat', kyc,
        JSON.stringify({ provider: 'mock', found: true, status: 'active', debts_kop: kyc === 'manual_review' ? 34_780_000 : 0, notes: ['Демо'] }), approved, `+7900000${String(3000 + n)}`]);
    if (!created) continue;
    await db.query(`INSERT INTO onb_profiles(org_id, moderation_status, moderation_note, moderated_at, contact_name, rating) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id) DO NOTHING`,
      [orgId, moderation, approved ? 'Демо: проверен' : null, approved ? new Date() : null, contact, rating]);
    await db.query(`INSERT INTO users(id, org_id, role, full_name, phone, status, consent_at, consent_version) VALUES ($1,$2,'carrier',$3,$4,'active', now(), $5) ON CONFLICT (id) DO NOTHING`,
      [userId, orgId, `${contact} (вымышл.)`, `+7900000${String(3000 + n)}`, t.version]);
    const [body, len, cap, koniki, regions] = veh;
    const key = `sts/${orgId}/${vehId}-demo.png`;
    await storage.putObject({ key, body: DEMO_STS_PNG, contentType: 'image/png' });
    await db.query(`INSERT INTO vehicles(id, org_id, driver_user_id, body_type, length_m, capacity_t, has_koniki, reg_number, regions, sts_photo_key, verification_status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
      [vehId, orgId, userId, body, len, cap, koniki, `А${String(n).padStart(3, '0')}АА${region === '66' ? '196' : region === '74' ? '174' : region}`, regions, key, approved ? 'verified' : 'pending']);
    await consent(orgId, userId, 'carrier');
  }

  for (const [n, lf, name, region, city] of INVITED) {
    const orgId = id(100100 + n);
    const inn = lf === 'IP' ? completeInn(`00${region}10${String(n).padStart(4, '0')}`) : completeInn(`00${region}10${String(n).padStart(3, '0')}`);
    const created = await db.one(`INSERT INTO organizations(id, kind, legal_form, name, short_name, inn, okved_main, region_code, city, status, catalog_visible, source)
        VALUES ($1,'carrier',$2,$3,$3,$4,'49.41',$5,$6,'invited',false,'csv_import') ON CONFLICT (id) DO NOTHING RETURNING id`, [orgId, lf, name, inn, region, city]);
    if (created) await db.query(`INSERT INTO onb_profiles(org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
  }
}
